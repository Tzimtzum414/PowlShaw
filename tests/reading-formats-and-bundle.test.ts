import { createHash } from "node:crypto";
import { expect, it, vi, afterEach, beforeEach, describe } from "vitest";
import sharp from "../apps/web/node_modules/sharp";
import { zipSync } from "../apps/web/node_modules/fflate";
import { readingMediaBundleManifest } from "@powlshaw/contracts";
import { splitComic } from "../apps/web/src/lib/server/comic-splitter";
import { splitMobi } from "../apps/web/src/lib/server/mobi-splitter";
import { splitEpubWithCover } from "../apps/web/src/lib/server/epub-splitter";
import { detectMime, validateUpload } from "../apps/web/src/server/uploads/validation";
import { createP2Database, seedReadingBook, seedUser } from "./helpers/p2-db";
import { createSession } from "../apps/web/src/server/auth/session-store";
import { runUploadJobGc } from "../apps/web/src/server/uploads/gc";
import { processUploadJob } from "../apps/web/src/server/uploads/pipeline";
import { getUploadJob } from "../apps/web/src/server/uploads/lease";
import {
  resolveReadingBookMetas,
  saveReadingBookMetaInTransaction,
} from "../apps/web/src/server/reading/meta";
import { setStorageProvider, type StorageProvider } from "../apps/web/src/server/storage";
import { POST as submit } from "../apps/web/src/app/api/mobile/reading/submit/route";
import { POST as complete } from "../apps/web/src/app/api/mobile/reading/submit/complete/route";
import { POST as withdraw } from "../apps/web/src/app/api/mobile/reading/withdraw/route";
import { POST as bundle } from "../apps/web/src/app/api/mobile/reading/media-bundle/route";
import { POST as book } from "../apps/web/src/app/api/mobile/reading/book/route";
import { POST as presign } from "../apps/web/src/app/api/desk/uploads/presign/route";
import { POST as chunk } from "../apps/web/src/app/api/desk/uploads/chunk/route";
import { POST as commit } from "../apps/web/src/app/api/desk/uploads/commit/route";
import { loadReadingWorkbench } from "../apps/web/src/server/reading/workbench";
import {
  listPublicReadingBooks,
  loadReadingBookOverview,
} from "../apps/web/src/server/reading/queries";

vi.mock("server-only", () => ({}));
vi.mock("../packages/db/src/client", async (original) => ({
  ...(await original<typeof import("../packages/db/src/client")>()),
  getDatabase: async () => ({ client: db }),
}));
vi.mock("next/server", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  after: vi.fn(),
}));
const png = await sharp({ create: { width: 12, height: 16, channels: 3, background: "white" } })
  .png()
  .toBuffer();
const comic = (n: number) =>
  zipSync(Object.fromEntries(Array.from({ length: n }, (_, i) => [i + ".png", png])));
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const mimeType = "application/vnd.comicbook+zip";
it("sorts comic pages numerically, ignores junk and rejects bombs, empty archives and 601 pages", () => {
  const bytes = zipSync({
    "10.png": png,
    "2.png": png,
    ".ignore.png": png,
    "__MACOSX/1.png": png,
    "x.png": Buffer.from("invalid"),
    "a.svg": Buffer.from("<svg/>"),
  });
  const result = splitComic(bytes);
  expect(result.chapters.map((c) => c.images[0]?.href)).toEqual(["2.png", "10.png"]);
  expect(Buffer.from(result.cover)).toEqual(png);
  expect(result.chapters[0]?.html).toContain('src="page-1"');
  for (const expectedMime of [mimeType, "application/zip"])
    expect(validateUpload({ purpose: "reading_book", bytes, expectedMime }).mime).toBe(
      expectedMime,
    );
  expect(() =>
    validateUpload({ purpose: "work_media", bytes, expectedMime: "application/zip" }),
  ).toThrow();
  expect(() => splitComic(zipSync({ "x.png": new Uint8Array(1000000) }))).toThrow(/ratio/);
  expect(() => splitComic(zipSync({ "x.txt": png }))).toThrow();
  expect(() => splitComic(comic(601))).toThrow(/600/);
});
it("preserves a fixed EPUB raster in a local SVG wrapper", async () => {
  const bytes = zipSync({
    "book.opf": Buffer.from(
      '<package><metadata><meta property="rendition:layout">pre-paginated</meta></metadata><manifest><item id="p" href="page.xhtml" media-type="application/xhtml+xml"/><item id="i" href="art.png" media-type="image/png"/></manifest><spine><itemref idref="p"/></spine></package>',
    ),
    "page.xhtml": Buffer.from('<body><svg><image xlink:href="art.png"/></svg></body>'),
    "art.png": png,
  });
  expect(detectMime(bytes)).toBe("application/epub+zip");
  const result = await splitEpubWithCover(bytes);
  expect(result.isFixedLayout).toBe(true);
  expect(result.chapters[0]?.images[0]?.src).toBe("art.png");
  expect(result.chapters[0]?.html).not.toContain("<svg");
});
function palmDb(...records: Buffer[]) {
  const header = Buffer.alloc(78 + 8 * records.length);
  header.write("BOOKMOBI", 60);
  header.writeUInt16BE(records.length, 76);
  let offset = header.length;
  records.forEach((r, i) => {
    header.writeUInt32BE(offset, 78 + i * 8);
    offset += r.length;
  });
  return Buffer.concat([header, ...records]);
}
function mobiHeader(compression: number, version = 6) {
  const h = Buffer.alloc(340);
  h.writeUInt16BE(compression, 0);
  h.writeUInt16BE(1, 8);
  h.write("MOBI", 16);
  h.writeUInt32BE(228, 20);
  h.writeUInt32BE(65001, 28);
  h.writeUInt32BE(version, 36);
  h.writeUInt32BE(2, 108);
  h.writeUInt32BE(64, 128);
  h.write("EXTH", 244);
  h.writeUInt32BE(60, 248);
  h.writeUInt32BE(4, 252);
  [100, 503, 201, 121].forEach((id, i) => {
    h.writeUInt32BE(id, 256 + i * 12);
    h.writeUInt32BE(12, 260 + i * 12);
  });
  h.write("John", 264);
  h.write("Book", 276);
  return h;
}
it("decodes PalmDOC overlapping references, strips trailers, reads EXTH, rejects DRM", () => {
  const h = mobiHeader(2);
  h.writeUInt16BE(3, 242);
  const bytes = palmDb(
    h,
    Buffer.concat([
      Buffer.from("<h1>abc"),
      Buffer.from([128, 24]),
      Buffer.from('</h1><img recindex="00001"/><script>bad()</script><mbp:pagebreak/>next'),
      Buffer.from([0, 129]),
    ]),
    png,
  );
  const parsed = splitMobi(bytes);
  expect(parsed).toMatchObject({ title: "Book", author: "John", cover: png });
  expect(parsed.chapters).toHaveLength(2);
  expect(parsed.chapters[0]?.title).toBe("abcabc");
  expect(parsed.chapters[0]?.html).toContain("mobi-img-1");
  expect(parsed.chapters[0]?.html).not.toContain("bad()");
  h.writeUInt16BE(1, 12);
  expect(() => splitMobi(palmDb(h, Buffer.from("text")))).toThrow(
    expect.objectContaining({ code: "drm_encrypted" }),
  );
});
it("selects dual KF8 content and resolves Kindle base32 embeds", () => {
  const h = mobiHeader(1);
  h.writeUInt32BE(3, 300);
  const bytes = palmDb(
    h,
    Buffer.from("old"),
    png,
    Buffer.from("BOUNDARY"),
    mobiHeader(1, 8),
    Buffer.from('<h1>Fresh</h1><img src="kindle:embed:0001?mime=image/png"/>'),
  );
  for (const expectedMime of ["application/x-mobipocket-ebook", "application/vnd.amazon.ebook"])
    expect(validateUpload({ purpose: "reading_book", bytes, expectedMime }).mime).toBe(
      expectedMime,
    );
  const result = splitMobi(bytes);
  expect(result.isKf8).toBe(true);
  expect(result.chapters[0]?.title).toBe("Fresh");
  expect(result.chapters[0]?.images[0]?.bytes).toEqual(png);
});
it("splits KF8 FDST markup flows and decodes legacy Windows and Chinese text", () => {
  const h = mobiHeader(1, 8);
  h.writeUInt32BE(2, 192);
  const flow = Buffer.from("<p>One</p><p>Two</p>");
  const table = Buffer.alloc(28);
  table.write("FDST");
  [12, 2, 0, 10, 10, 20].forEach((v, i) => table.writeUInt32BE(v, 4 + i * 4));
  const result = splitMobi(palmDb(h, flow, table));
  expect(result.chapters.map((c) => c.html)).toEqual(["<p>One</p>", "<p>Two</p>"]);
  const legacy = mobiHeader(1);
  for (const [code, bytes, text] of [
    [1252, [99, 97, 102, 233], "café"],
    [54936, [0xd6, 0xd0, 0xce, 0xc4], "中文"],
  ] as const) {
    legacy.writeUInt32BE(code, 28);
    expect(splitMobi(palmDb(legacy, Buffer.from(bytes))).chapters[0]?.html).toContain(text);
  }
});
it("decodes HUFF/CDIC and rejects recursive dictionaries", () => {
  const h = mobiHeader(17480);
  h.writeUInt32BE(2, 112);
  h.writeUInt32BE(2, 116);
  const table = Buffer.alloc(1300);
  table.write("HUFF");
  table.writeUInt32BE(16, 8);
  table.writeUInt32BE(1040, 12);
  table.writeUInt32BE(136, 16);
  const d = Buffer.alloc(23);
  d.write("CDIC");
  d.writeUInt32BE(16, 4);
  d.writeUInt32BE(1, 8);
  d.writeUInt16BE(2, 16);
  d.writeUInt16BE(32771, 18);
  d.write("abc", 20);
  const parse = () => splitMobi(palmDb(h, Buffer.alloc(1), table, d));
  expect(parse().chapters[0]?.html).toContain("abc");
  d.writeUInt16BE(1, 18);
  d[20] = 0;
  expect(parse).toThrow();
});
let db: Awaited<ReturnType<typeof createP2Database>>["client"];
describe("checkpointed ingestion and media bundles", () => {
  const stage = new Map<string, Uint8Array>(),
    media = new Map<string, Uint8Array>();
  const store: StorageProvider = {
    mode: "r2",
    async signGetUrl() {
      return "";
    },
    async signPutUrl(_, key) {
      return "https://r2.test/" + key;
    },
    async signHeadUrl() {
      return "";
    },
    async putObject(bucket, key, body) {
      const data = body instanceof Uint8Array ? body : new Uint8Array(body);
      (bucket === "staging" ? stage : media).set(key, data);
      return { bucket, key, byteSize: data.length, sha256: sha(data) };
    },
    async getObject(bucket, key) {
      return (bucket === "staging" ? stage : media).get(key) ?? null;
    },
    async headObject(bucket, key) {
      const bytes = (bucket === "staging" ? stage : media).get(key);
      return bytes ? { byteSize: bytes.length } : null;
    },
    async deleteObject(bucket, key) {
      (bucket === "staging" ? stage : media).delete(key);
    },
  };
  let token: string;
  const request = (data: unknown) =>
    new Request("https://powlshaw.com/api/mobile/reading/", {
      method: "POST",
      headers: { authorization: "Bearer " + token },
      body: JSON.stringify(data),
    });
  beforeEach(async () => {
    db = (await createP2Database()).client;
    await seedUser(db, { id: "reader", role: "admin" });
    token = (
      await createSession(db, "reader", new Date(), undefined, {
        kind: "device",
        deviceLabel: "reader",
        devicePlatform: "windows",
        appVersion: "3.2.0",
      })
    ).token;
    setStorageProvider(store);
  });
  afterEach(() => {
    db.close();
    stage.clear();
    media.clear();
    setStorageProvider(undefined);
  });
  async function start(n: number) {
    const bytes = comic(n);
    const res = await submit(
      request({
        operationId: "new",
        title: "Comic",
        bookAuthor: "Art",
        status: "active",
        copyrightBasis: "public_domain",
        copyrightAcknowledged: true,
        mimeType,
        byteLength: bytes.length,
        filename: "comic.cbz",
      }),
    );
    const { data } = await res.json();
    expect(res.status).toBe(200);
    const { bookId, jobId, slug } = data;
    const job = await getUploadJob(db, jobId);
    stage.set(job!.stagingKey + ".part.000", bytes);
    const next = async (cursor = 0) => {
      const result = await complete(
        request({ operationId: "commit", bookId, jobId, totalChunks: 1, cursor }),
      );
      const body = await result.json();
      expect(result.status, JSON.stringify(body)).toBe(200);
      return body.data;
    };
    return { bookId, jobId, slug, next };
  }
  it("writes and resolves book metadata in batches with a single timestamp", async () => {
    await saveReadingBookMetaInTransaction(db, "item", "reader", {
      sourceFormat: "FIXED_EPUB",
      presentation: "fixed",
    });
    const row = (await db.execute("SELECT * FROM site_settings WHERE key='reading.meta.item'"))
      .rows[0]!;
    expect(JSON.parse(String(row["value_json"])).updatedAt).toEqual(row["updated_at"]);
    expect(row["updated_by_id"]).toBe("reader");
    const result = await resolveReadingBookMetas(db, ["item", "unknown", "item"]);
    expect(result.size).toBe(1);
    expect(result.get("item")?.presentation).toBe("fixed");
  });
  it("yields without publication, replays cursors and publishes all pages and assets atomically", async () => {
    const { jobId, bookId, slug, next } = await start(55);
    const first = await next();
    expect(first).toMatchObject({
      status: "processing",
      processedCount: 18,
      totalCount: 55,
      nextCursor: 18,
    });
    expect(await next()).toEqual(first);
    expect([...stage.keys()].some((k) => k.endsWith(".manifest.json"))).toBe(true);
    const job = await getUploadJob(db, jobId);
    expect(JSON.parse(job!.progressJson!).readingGuard).toEqual({
      expectedBookSlug: slug,
      allowOverwrite: false,
    });
    expect((await db.execute("SELECT * FROM reading_chapters")).rows).toHaveLength(0);
    expect((await db.execute("SELECT * FROM media_assets")).rows).toHaveLength(0);
    expect((await resolveReadingBookMetas(db, [bookId])).size).toBe(0);
    expect((await next(18)).nextCursor).toBe(36);
    expect((await next(36)).nextCursor).toBe(54);
    const done = await next(54);
    expect(done).toMatchObject({
      status: "active",
      sourceFormat: "CBZ",
      presentation: "comic",
      totalChapters: 55,
    });
    expect((await getUploadJob(db, jobId))?.attemptCount).toBe(1);
    expect(stage.size).toBe(0);
    for (const table of [
      "media_assets",
      "search_documents",
      "search_documents_fts",
      "reading_chapters",
    ])
      expect((await db.execute("SELECT count(*) AS n FROM " + table)).rows[0]?.["n"]).toBe(55);
    expect((await listPublicReadingBooks(db))[0]?.presentation).toBe("comic");
    expect((await loadReadingBookOverview(db, slug))?.book.sourceFormat).toBe("CBZ");
    const room = await loadReadingWorkbench(db, "reader", slug, 1);
    expect(room.ok && room.workbench.book.presentation).toBe("comic");
    for (const kind of ["manifest", "bundle"]) {
      const result = await book(
        request({ bookSlug: slug, kind, ...(kind === "bundle" ? { contentRevision: 1 } : {}) }),
      );
      expect((await result.json()).data).toMatchObject({
        kind,
        presentation: "comic",
        sourceFormat: "CBZ",
      });
    }
  }, 20000);
  it("cleans pending parts, image groups, cover and uncommitted media on withdrawal", async () => {
    const { bookId, next } = await start(19);
    await next();
    const result = await withdraw(request({ bookId, operationId: "withdraw" }));
    expect(result.status).toBe(200);
    expect(stage.size).toBe(0);
    expect(media.size).toBe(0);
  });
  it("expires abandoned checkpoints and protects live processing leases", async () => {
    const { jobId, next } = await start(19);
    await next();
    await db.execute("UPDATE upload_jobs SET expires_at='2000-01-01'");
    await runUploadJobGc({ client: db, provider: store });
    expect((await getUploadJob(db, jobId))?.status).toBe("processing");
    await db.execute("UPDATE upload_jobs SET processing_started_at='2000-01-01'");
    await runUploadJobGc({ client: db, provider: store });
    expect(await getUploadJob(db, jobId)).toBeNull();
    expect(stage.size).toBe(0);
    expect(media.size).toBe(0);
  });
  it("rechecks the original overwrite guard on resume and cleans the failed job", async () => {
    const { jobId, next } = await start(19);
    await next();
    await db.execute("UPDATE reading_books SET total_chapters=1");
    const result = await processUploadJob(jobId, { client: db, storage: store, cursor: 18 });
    expect(result).toMatchObject({
      status: "failed",
      error: expect.stringContaining("book_already_has_chapters"),
    });
    expect(stage.size).toBe(0);
    expect(media.size).toBe(0);
  });
  it("frames WebP media, accounts for manifest overhead, and revokes live access", async () => {
    const { slug, next } = await start(3);
    expect((await next()).totalChapters).toBe(3);
    const rows = (await db.execute("SELECT * FROM media_assets ORDER BY chapter_index")).rows;
    const refs = rows.map((row) => String(row["file_name"]));
    const payload = { bookSlug: slug, mediaRefs: [...refs, "absent.webp"], maxBytes: 3670016 };
    const get = async () => {
      const res = await bundle(request(payload));
      expect(res.headers.get("cache-control")).toBe("private, no-store");
      expect(res.headers.get("content-type")).toBe("application/octet-stream");
      const bytes = Buffer.from(await res.arrayBuffer());
      expect(bytes.length).toBeLessThanOrEqual(payload.maxBytes);
      const end = 4 + bytes.readUInt32BE();
      const manifest = readingMediaBundleManifest.parse(JSON.parse(bytes.toString("utf8", 4, end)));
      for (const item of manifest.items) {
        const raw = bytes.subarray(end + item.offset, end + item.offset + item.length);
        expect(sha(raw)).toBe(item.sha256);
      }
      return manifest;
    };
    const full = await get();
    expect(full.items.map((i) => i.mediaRef)).toEqual(refs);
    expect(full.missing).toEqual(["absent.webp"]);
    await db.execute("UPDATE media_assets SET byte_size=1835008");
    for (const row of rows) media.set(String(row["storage_key"]), Buffer.alloc(1835008));
    const cut = await get();
    expect(cut.items).toHaveLength(1);
    expect(cut.remaining).toHaveLength(2);
    await db.execute("UPDATE reading_books SET status='taken_down'");
    expect((await bundle(request(payload))).status).toBe(404);
  });
  it("authenticates desk upload, verifies chunk hashes and commits through the same pipeline", async () => {
    const id = await seedReadingBook(db, {
      slug: "desk",
      uploadedById: "reader",
      accessMode: "enrolled_only",
    });
    const stress = process.env["PS_LARGE_READING_TEST"] === "1";
    const page = stress
      ? await sharp({ create: { width: 256, height: 225, channels: 3, background: "white" } })
          .png({ compressionLevel: 0 })
          .toBuffer()
      : png;
    const pages = stress ? 600 : 19;
    const entries = Object.fromEntries(Array.from({ length: pages }, (_, i) => [i + ".png", page]));
    if (stress) {
      // Fill exactly 100 MiB using a non-image entry. No checked-in binary fixture.
      const empty = zipSync({ ...entries, pad: new Uint8Array() }, { level: 0 });
      entries["pad"] = Buffer.alloc(100 * 1024 * 1024 - empty.length);
    }
    const bytes = zipSync(entries, { level: 0 });
    if (stress) expect(bytes.length).toBe(100 * 1024 * 1024);
    const cookie = "ps_session=" + (await createSession(db, "reader")).token;
    const post = (path: string, body: unknown) =>
      new Request("https://powlshaw.com/api/desk/uploads/" + path, {
        method: "POST",
        headers: { cookie },
        body: body instanceof Uint8Array ? Buffer.from(body) : JSON.stringify(body),
      });
    const response = await presign(
      post("presign", {
        purpose: "reading_book",
        targetEntityId: id,
        expectedBookSlug: "desk",
        mimeType,
        byteLength: bytes.length,
      }),
    );
    const issued = await response.json();
    const totalChunks = stress ? 50 : 1;
    expect(issued).toMatchObject({
      transport: "same_origin_chunked",
      chunkSizeBytes: 2097152,
      totalChunks,
    });
    const send = (index: number, part: Uint8Array, digest = sha(part)) =>
      chunk(
        post(
          "chunk?jobId=" +
            issued.jobId +
            "&totalChunks=" +
            totalChunks +
            "&chunkIndex=" +
            index +
            "&chunkSha256=" +
            digest,
          part,
        ),
      );
    for (let i = 0; i < totalChunks; i++) {
      const part = bytes.subarray(i * 2097152, (i + 1) * 2097152);
      if (i === 0) expect((await send(i, part, "0".repeat(64))).status).toBe(400);
      expect((await send(i, part)).status).toBe(200);
      if (i === 0) expect((await send(i, part)).status).toBe(200);
    }
    const step = async (cursor: number) =>
      (await commit(post("commit", { jobId: issued.jobId, totalChunks, cursor }))).json();
    let state = await step(0);
    expect(state).toMatchObject({ status: "processing", nextCursor: 18 });
    for (let i = 0; i < pages && state.status === "processing"; i++)
      state = await step(state.nextCursor);
    expect(state.status).toBe("committed");
    expect(
      (await db.execute("SELECT total_chapters FROM reading_books")).rows[0]?.["total_chapters"],
    ).toBe(pages);
    expect(stage.size).toBe(0);
  }, 60000);
});

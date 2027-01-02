import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  READING_SEMANTICS_VERSION,
  projectReadingChapter,
  readingBookOutput,
  readingDownloadChapterSchema,
  readingStatusOutput,
  type ReadingChapterSemanticsV3,
} from "@powlshaw/contracts";
import { POST as book } from "../apps/web/src/app/api/mobile/reading/book/route";
import { POST as status } from "../apps/web/src/app/api/mobile/reading/status/route";
import { createSession } from "../apps/web/src/server/auth/session-store";
import { takeDownReadingBook } from "../apps/web/src/server/reading/admin";
import {
  buildReadingChapterSnapshot,
  publishedSemantics,
  readingSnapshotVersions,
  saveReadingSnapshotsInTransaction,
} from "../apps/web/src/server/reading/chapter-snapshots";
import { loadReadingWorkbench } from "../apps/web/src/server/reading/workbench";
import fixtures from "./fixtures/reader-v310.json";
import { createMarginBubble } from "../apps/web/src/server/reading/bubbles";
import { enrollReadingBook } from "../apps/web/src/server/reading/enroll";
import { saveReadingBookMetaInTransaction } from "../apps/web/src/server/reading/meta";
import { createP2Database, seedReadingBook, seedUser } from "./helpers/p2-db";

vi.mock("server-only", () => ({}));
vi.mock("../packages/db/src/client", async (original) => ({
  ...(await original<typeof import("../packages/db/src/client")>()),
  getDatabase: async () => ({ client: db }),
}));
vi.mock("../apps/web/src/server/reading/revocation-push", async (original) => ({
  ...(await original<typeof import("../apps/web/src/server/reading/revocation-push")>()),
  issueSubscription: async () => null,
  pushRevocation: vi.fn(),
}));

const bookSlug = "sea";
const bookRef = "harbour";
const current = { bookSlug, contentRevision: 1 };
const negotiated = { ...current, semanticsVersion: READING_SEMANTICS_VERSION };
const firstImage = "/api/private/media/books/harbour/first.webp";
const secondImage = "/api/private/media/books/harbour/map.webp";
const prose = `<p>𠮷野的港口<img src="${firstImage}" alt="注一" />潮起</p>
  <figure><img src="${secondImage}" alt="旧海图" width="240" height="96" /></figure>
  <p><img src="${firstImage}" alt="印记" />未标页码的正文</p>
  <p>字<img src="${firstImage}" alt="𠮷" />式<img src="${secondImage}" alt="a+b=c" /></p>`;
const { E07, E09 } = fixtures.cases;
const anchor = { type: "image", occurrence: 0, offsetUtf16: 6, label: "注一" } as const;
const definitionLocation = {
  chapterKey: "chapter-1",
  chapterIndex: 0,
  startParagraphIndex: 4,
  endParagraphIndex: 4,
  startUtf16: 0,
  endUtf16: E07.input.cached.annotationBodies.fn1.body.length,
};
const backlinks = [
  { refId: "r1", chapterKey: "chapter-1", chapterIndex: 0, paragraphIndex: 0, anchor },
];
const semanticData: ReadingChapterSemanticsV3 = {
  ...readingSnapshotVersions,
  version: READING_SEMANTICS_VERSION,
  semanticGeneration: 4,
  inlineRefs: [
    {
      id: "r1",
      channel: "annotation",
      kind: "footnote",
      definitionId: "fn1",
      paragraphIndex: 0,
      anchor,
    },
  ],
  annotationBodies: {
    fn1: { ...E07.input.cached.annotationBodies.fn1, definitionLocation, backlinks },
  },
  indexEntries: [
    {
      id: "ports",
      term: E09.input.term,
      pages: E09.input.pages.map((p) => ({
        ...p,
        target: { ...p.target, type: "text" as const },
      })),
    },
  ],
  imageOccurrences: [
    {
      classifierVersion: readingSnapshotVersions.classifierVersion,
      occurrence: 0,
      mediaRef: "first.webp",
      semantic: "note-marker",
      action: "annotation",
      targetRefId: "r1",
      paragraphIndex: 0,
      offsetUtf16: 6,
    },
    {
      classifierVersion: readingSnapshotVersions.classifierVersion,
      occurrence: 1,
      mediaRef: "map.webp",
      semantic: "illustration",
      action: "zoom",
      paragraphIndex: 1,
    },
    {
      classifierVersion: readingSnapshotVersions.classifierVersion,
      occurrence: 2,
      mediaRef: "first.webp",
      semantic: "ornament",
      action: "none",
      paragraphIndex: 2,
    },
    {
      classifierVersion: readingSnapshotVersions.classifierVersion,
      occurrence: 3,
      mediaRef: "first.webp",
      semantic: "glyph",
      action: "none",
      paragraphIndex: 3,
      offsetUtf16: 1,
    },
    {
      classifierVersion: readingSnapshotVersions.classifierVersion,
      occurrence: 4,
      mediaRef: "map.webp",
      semantic: "formula",
      action: "zoom",
      paragraphIndex: 3,
      offsetUtf16: 2,
    },
  ],
};
const note = "我的整章私记";
const shared = "公开讨论的整章批注";
let db: Awaited<ReturnType<typeof createP2Database>>["client"];
let member: string;
let outsider: string;

async function device(user: string) {
  await seedUser(db, { id: user });
  const session = await createSession(db, user, new Date(), undefined, {
    kind: "device",
    devicePlatform: "windows",
    deviceLabel: "reader",
    appVersion: "3.10.0",
  });
  return session.token;
}

function request(path: string, body: unknown, token = member, v3 = true) {
  return new Request(`https://powlshaw.com/api/mobile/reading/${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(v3 ? { "X-PowlShaw-Client-Api": "v3" } : {}),
    },
    body: JSON.stringify(body),
  });
}

async function download(input: object, token = member) {
  const response = await book(request("book", input, token));
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  const payload = await response.json();
  expect(payload).toMatchObject({ version: "v3", ok: true });
  return readingBookOutput.parse(payload.data);
}

async function denied(input: object, token: string, code: number) {
  const response = await book(request("book", input, token));
  expect(response.status).toBe(code);
  const payload = await response.json();
  expect(payload.ok).toBe(false);
  expect(payload).not.toHaveProperty("data");
  expect(JSON.stringify(payload)).not.toMatch(
    /港口|整章私记|first\.webp|未标页码|旧海图|原书注释|第二章原注|backlinks/u,
  );
  return payload.error.code;
}

async function state() {
  const response = await status(request("status", { books: [{ bookRef, revision: 1 }] }));
  expect(response.status).toBe(200);
  return readingStatusOutput.parse((await response.json()).data).books[0];
}

const chapter = { ...negotiated, kind: "chapter", chapterIndex: 1 };
const bundle = { ...negotiated, kind: "bundle" };

describe("v3.10 reading/book", () => {
  beforeEach(async () => {
    db = (await createP2Database()).client;
    member = await device("reader-a");
    outsider = await device("reader-b");
    await seedReadingBook(db, {
      id: bookRef,
      slug: bookSlug,
      uploadedById: "reader-a",
      accessMode: "enrolled_only",
    });
    await db.execute("UPDATE reading_books SET total_chapters=2");
    await db.execute({
      sql: `INSERT INTO reading_chapters(id,book_id,chapter_index,title,sanitized_html,word_count) VALUES
        ('a',?,1,'第一章',?,16),('b',?,2,'注释','<aside>第二章原注</aside>',5)`,
      args: [bookRef, prose, bookRef],
    });
    await saveReadingSnapshotsInTransaction(
      db,
      [
        [
          "a",
          {
            ...readingSnapshotVersions,
            chapterIndex: 1,
            sourceFormat: "EPUB",
            htmlSha256: createHash("sha256").update(prose).digest("hex"),
            semantics: semanticData,
            media: semanticData.imageOccurrences.map(({ mediaRef, occurrence }) => ({
              mediaRef,
              order: occurrence,
              width: 240,
              height: 96,
            })),
          },
        ],
      ],
      "2027-01-01T00:00:00Z",
    );
    await saveReadingBookMetaInTransaction(db, bookRef, "reader-a", {
      sourceFormat: "EPUB",
      presentation: "prose",
    });
    expect((await enrollReadingBook(db, "reader-a", { bookSlug, authorSlug: null })).ok).toBe(true);
  });
  afterEach(() => db.close());

  it("excludes historical chapters retained for annotations after a shorter reupload", async () => {
    expect(
      (
        await createMarginBubble(db, "reader-a", {
          targetType: "book_chapter",
          targetRef: "b",
          authorSlug: null,
          visibility: "private_self",
          quoteExact: "",
          quotePrefix: "",
          quoteSuffix: "",
          paragraphIndex: -1,
          charOffsetStart: 0,
          charOffsetEnd: 0,
          noteText: note,
        })
      ).ok,
    ).toBe(true);
    await db.execute("UPDATE reading_books SET total_chapters=1");
    for (const options of [current, negotiated]) {
      await denied({ ...options, kind: "chapter", chapterIndex: 2 }, member, 404);
      const result = await download({ ...options, kind: "bundle", maxChapters: 1 });
      expect(result).toMatchObject({ chapters: [{ chapterIndex: 1 }], nextChapterIndex: null });
      expect(
        (await db.execute("SELECT note_text FROM margin_bubbles WHERE target_id='b'")).rows[0]?.[
          "note_text"
        ],
      ).toBe(note);
    }
  });

  it("also bounds the legacy manifest and chapter requests after a shorter reupload", async () => {
    await db.execute("UPDATE reading_books SET total_chapters=1");
    await db.execute("UPDATE reading_chapters SET sanitized_html='' WHERE chapter_index=2");
    const manifest = await book(request("book", { bookSlug }, member, false));
    expect(manifest.status).toBe(200);
    expect(await manifest.json()).toMatchObject({ chapters: [{ chapterIndex: 1 }] });
    const retired = await book(request("book", { bookSlug, chapterIndex: 2 }, member, false));
    expect(retired.status).toBe(404);
  });

  it("accepts legacy gaps but rejects conflicting explicit generations across them", async () => {
    const page = await download(bundle);
    if (page.kind !== "bundle") throw new Error("Expected a bundle");
    const [ready, legacy] = page.chapters;
    const withGeneration = (semanticGeneration: number) => ({
      ...ready,
      chapterIndex: 3,
      semantics: { ...semanticData, semanticGeneration },
    });
    const mixed = { ...page, totalChapters: 3, chapters: [ready, legacy, withGeneration(4)] };
    expect(readingBookOutput.parse(mixed)).toStrictEqual(mixed);
    expect(
      readingBookOutput.safeParse({ ...mixed, chapters: [ready, legacy, withGeneration(5)] })
        .success,
    ).toBe(false);
    expect(
      readingBookOutput.safeParse({ ...mixed, chapters: [ready, legacy, withGeneration(0)] })
        .success,
    ).toBe(false);
  });

  it("matches every chapter field after pagination and media rewriting, including repeated occurrences", async () => {
    const first = await download({ ...bundle, maxChapters: 1 });
    expect(first).toMatchObject({ kind: "bundle", totalChapters: 2, nextChapterIndex: 2 });
    if (first.kind !== "bundle") throw new Error("Expected a bundle");
    const last = await download({ ...bundle, fromChapterIndex: first.nextChapterIndex });
    if (last.kind !== "bundle") throw new Error("Expected a bundle");
    expect(last.nextChapterIndex).toBeNull();
    const rows = [...first.chapters, ...last.chapters];
    expect(rows.map((row) => row.chapterIndex)).toEqual([1, 2]);
    expect(rows[0]!.mediaRefs).toEqual(["first.webp", "map.webp"]);
    expect(rows[0]!.semantics).toStrictEqual(semanticData);
    expect(rows[1]).not.toHaveProperty("semantics");
    const web = await loadReadingWorkbench(db, "reader-a", bookSlug, 1);
    expect(web).toMatchObject({
      ok: true,
      workbench: {
        currentChapter: {
          sanitizedHtml: prose,
          semanticsStatus: "ready",
          semantics: semanticData,
        },
      },
    });
    expect(rows[1]!.mediaRefs).toEqual([]);
    const mobile = (file: string) => `/api/mobile/reading/media?bookSlug=sea&amp;mediaRef=${file}`;
    expect(rows[0]!.sanitizedHtml).toBe(
      prose
        .replaceAll(firstImage, mobile("first.webp"))
        .replaceAll(secondImage, mobile("map.webp")),
    );
    expect(rows[1]!.sanitizedHtml).toContain("第二章原注");
    if (!web.ok) throw new Error("Missing Web chapter");
    const projection = projectReadingChapter(web.workbench.currentChapter);
    expect(projection?.originalNotes).toMatchObject([
      {
        status: "resolved",
        definitionLocation,
        backlinks,
        definition: E07.input.cached.annotationBodies.fn1,
      },
    ]);
    expect(rows[0]!.sanitizedHtml).not.toContain(E07.input.cached.annotationBodies.fn1.body);
    expect(projectReadingChapter(rows[0]!)).toStrictEqual(projection);
    for (const row of rows) {
      const single = await download({ ...chapter, chapterIndex: row.chapterIndex });
      if (single.kind !== "chapter") throw new Error("Expected a chapter");
      expect(projectReadingChapter(single)).toStrictEqual(projectReadingChapter(row));
      expect(single).toStrictEqual({
        ...row,
        kind: "chapter",
        bookRef,
        contentRevision: 1,
        coverMediaRef: null,
        sourceFormat: "EPUB",
        presentation: "prose",
        bubbleCount: 0,
      });
    }
  });

  it("shifts both definition endpoints and dense image occurrences on chapter merge", async () => {
    const { reindexReadingSnapshots } =
      await import("../apps/web/src/server/reading/chapter-snapshots/reindex");
    const slot = { order: 0, mediaRef: "map.webp", width: 10, height: 20 };
    const left = buildReadingChapterSnapshot({ index: 1, html: prose }, "TXT", [slot])!;
    // A failed conversion before this image left a gap in the input order.
    left.media[0]!.order = 2;
    const right = buildReadingChapterSnapshot({ index: 2, html: "<p>注</p>" }, "TXT", [slot])!;
    right.semantics.annotationBodies = {
      n: {
        id: "n",
        kind: "endnote",
        body: "注",
        definitionLocation: {
          chapterKey: "chapter-2",
          chapterIndex: 1,
          startParagraphIndex: 0,
          endParagraphIndex: 1,
          startUtf16: 1,
          endUtf16: 2,
        },
      },
    };
    const prev = {
      id: "a",
      chapterIndex: 1,
      sanitizedHtml: prose,
      snapshotJson: JSON.stringify(left),
    };
    const target = {
      id: "b",
      chapterIndex: 2,
      sanitizedHtml: "<p>注</p>",
      snapshotJson: JSON.stringify(right),
    };
    await reindexReadingSnapshots(
      db,
      [prev, target],
      new Map([
        [1, 1],
        [2, 1],
      ]),
      new Date().toISOString(),
      {
        prev,
        target,
        mergedHtml: prose + target.sanitizedHtml,
        paraOffset: 4,
      },
    );
    const raw = (
      await db.execute("SELECT value_json FROM site_settings WHERE key='reading.semantics.a'")
    ).rows[0]!;
    const merged = JSON.parse(String(raw["value_json"])).semantics as ReadingChapterSemanticsV3;
    expect(merged.annotationBodies["n"]?.definitionLocation).toMatchObject({
      chapterKey: "chapter-1",
      chapterIndex: 0,
      startParagraphIndex: 4,
      endParagraphIndex: 5,
      startUtf16: 1,
      endUtf16: 2,
    });
    expect(merged.imageOccurrences.map((image) => image.occurrence)).toEqual([0, 1]);
  });

  it("publishes one generation for unchanged and rebuilt chapters on both routes", async () => {
    const { createReadingRebuildQueue } =
      await import("../apps/web/src/server/reading/reading-rebuild");
    const queue = createReadingRebuildQueue(db, async ({ chapterIndex }) =>
      buildReadingChapterSnapshot(
        { index: chapterIndex, html: "<aside>第二章原注</aside>" },
        "TXT",
        [],
      ),
    );
    expect(await queue.enqueue(bookRef)).toMatchObject({ rebuilt: 1 });
    const first = await download(chapter);
    const batch = await download(bundle);
    if (first.kind !== "chapter" || batch.kind !== "bundle") throw new Error("Expected chapters");
    const generation = first.semantics!.semanticGeneration!;
    expect(generation).toBeGreaterThan(semanticData.semanticGeneration!);
    expect(batch.chapters.map((item) => item.semantics?.semanticGeneration)).toEqual([
      generation,
      generation,
    ]);
    expect(first.contentRevision).toBe(1);
  });

  it("advances the whole book on each committed batch without dropping the pending tail", async () => {
    const { createReadingRebuildQueue } =
      await import("../apps/web/src/server/reading/reading-rebuild");
    await db.execute("UPDATE reading_books SET total_chapters=5");
    for (let index = 3; index <= 5; index++) {
      await db.execute({
        sql: `INSERT INTO reading_chapters(id,book_id,chapter_index,title,sanitized_html,word_count)
              VALUES(?,?,?,'续章','<p>潮声</p>',2)`,
        args: [String(index), bookRef, index],
      });
    }
    const generations = async () => {
      const result = await download(bundle);
      if (result.kind !== "bundle") throw new Error("Expected a bundle");
      return result.chapters.map((item) => item.semantics?.semanticGeneration);
    };
    let during: (number | undefined)[] = [];
    const queue = createReadingRebuildQueue(db, async ({ chapterIndex }) => {
      if (chapterIndex === 5) during = await generations();
      const html = chapterIndex === 2 ? "<aside>第二章原注</aside>" : "<p>潮声</p>";
      return buildReadingChapterSnapshot({ index: chapterIndex, html }, "TXT", []);
    });
    expect(await queue.enqueue(bookRef)).toMatchObject({ status: "rebuilt", rebuilt: 4 });
    const first = during[0]!;
    expect(first).toBeGreaterThan(semanticData.semanticGeneration!);
    expect(during).toEqual([first, first, first, first, undefined]);
    const after = await generations();
    expect(after[0]).toBeGreaterThan(first);
    expect(after).toEqual(Array(5).fill(after[0]));
  });

  it("rebases matching nested index and candidate stamps while leaving stale ones stale", () => {
    const candidate = {
      id: "east",
      label: "东岸",
      previewKind: "definition" as const,
      target: semanticData.indexEntries[0]!.pages[0]!.target!,
      semanticGeneration: 4,
      backlinks: [{ ...backlinks[0]!, semanticGeneration: 4 }],
    };
    const page = {
      printedPageLabel: "12",
      semanticGeneration: 4,
      candidates: [candidate, { ...candidate, id: "west", semanticGeneration: 3 }],
    };
    const subentry = { id: "east-bank", term: "东岸", pages: [page] };
    const data = publishedSemantics(
      {
        ...semanticData,
        indexEntries: [{ ...semanticData.indexEntries[0]!, subentries: [subentry] }],
        annotationBodies: {
          fn1: { ...semanticData.annotationBodies.fn1!, candidates: [candidate] },
        },
      },
      "7",
    );
    expect(data.indexEntries[0]?.subentries?.[0]?.pages[0]).toMatchObject({
      semanticGeneration: 7,
      candidates: [
        { semanticGeneration: 7, backlinks: [{ semanticGeneration: 7 }] },
        { semanticGeneration: 3 },
      ],
    });
    expect(data.annotationBodies.fn1?.candidates?.[0]?.semanticGeneration).toBe(7);
    expect(candidate.semanticGeneration).toBe(4);
  });

  it("ignores a stale snapshot in both paths without replacing the revised prose", async () => {
    await db.execute("UPDATE reading_chapters SET sanitized_html='<p>改版正文</p>' WHERE id='a'");
    const single = await download(chapter);
    const batch = await download(bundle);
    if (batch.kind !== "bundle") throw new Error("Expected a bundle");
    for (const item of [single, batch.chapters[0]]) {
      expect(item).toMatchObject({ sanitizedHtml: "<p>改版正文</p>", mediaRefs: [] });
      expect(item).not.toHaveProperty("semantics");
    }
  });

  it("keeps old strict clients working without negotiation and accepts old metadata-free responses", async () => {
    const legacy = await download({ ...current, kind: "chapter", chapterIndex: 1 });
    const page = await download({ ...current, kind: "bundle" });
    expect(legacy).not.toHaveProperty("semantics");
    if (page.kind !== "bundle") throw new Error("Expected a bundle");
    if (legacy.kind !== "chapter") throw new Error("Expected a chapter");
    expect(legacy.mediaRefs).toEqual(["first.webp", "map.webp"]);
    expect(legacy.sanitizedHtml).toBe(page.chapters[0]!.sanitizedHtml);
    expect(projectReadingChapter(legacy)).toBeNull();
    expect(JSON.stringify([legacy, page])).not.toMatch(
      /annotationBodies|semanticGeneration|imageOccurrences|targetRefId|definitionLocation|backlinks/u,
    );
    for (const item of page.chapters) expect(item).not.toHaveProperty("semantics");
    const old = { chapterIndex: 1, title: "旧版", sanitizedHtml: "<p>旧正文</p>", mediaRefs: [] };
    for (const payload of [
      { kind: "chapter", bookRef, contentRevision: 1, bubbleCount: 0, ...old },
      {
        kind: "bundle",
        bookRef,
        contentRevision: 1,
        totalChapters: 1,
        chapters: [old],
        nextChapterIndex: null,
      },
    ])
      expect(readingBookOutput.parse(payload)).toStrictEqual(payload);
  });

  it.each([
    ["wrong role", { semantic: "glyph", action: "none" }],
    ["wrong binding", { targetRefId: "missing-ref" }],
  ] as const)(
    "drops only the unusable snapshot on %s for Web, chapter and bundle",
    async (_, change) => {
      const invalid = {
        ...semanticData,
        imageOccurrences: [
          { ...semanticData.imageOccurrences[0], ...change },
          ...semanticData.imageOccurrences.slice(1),
        ],
      };
      const update = await db.execute({
        sql: "UPDATE site_settings SET value_json=json_set(value_json,'$.semantics',json(?)) WHERE key='reading.semantics.a'",
        args: [JSON.stringify(invalid)],
      });
      expect(update.rowsAffected).toBe(1);
      const web = await loadReadingWorkbench(db, "reader-a", bookSlug, 1);
      expect(web).toMatchObject({
        ok: true,
        workbench: { currentChapter: { sanitizedHtml: prose, semanticsStatus: "pending_rebuild" } },
      });
      if (!web.ok) throw new Error("Expected readable legacy prose");
      const single = await download(chapter);
      const batch = await download(bundle);
      if (single.kind !== "chapter" || batch.kind !== "bundle") throw new Error("Wrong payload");
      expect(single.sanitizedHtml).toBe(batch.chapters[0]!.sanitizedHtml);
      expect(single.sanitizedHtml).toContain("𠮷野的港口");
      expect(single.mediaRefs).toEqual(["first.webp", "map.webp"]);
      const webChapter = web.workbench.currentChapter;
      expect(webChapter).not.toHaveProperty("semantics");
      expect(projectReadingChapter(webChapter)).toEqual({
        chapterIndex: 1,
        semanticsStatus: "pending_rebuild",
        originalNotes: [],
        imageOccurrences: [],
        indexEntries: [],
      });
      for (const item of [single, batch.chapters[0]!]) {
        expect(item).not.toHaveProperty("semantics");
        expect(projectReadingChapter(item)).toBeNull();
      }
    },
  );

  it("round-trips chapter content, both index targets and the note in the native SQLite schema", async () => {
    const page = await download(bundle);
    if (page.kind !== "bundle") throw new Error("Expected a bundle");
    const item = page.chapters[0]!;
    const cache = new DatabaseSync(":memory:");
    try {
      // Use the native schema, including the actual contentless FTS deletion trigger.
      const schema = (name: string) =>
        readFileSync(
          new URL(`../apps/client/src-tauri/crates/ps_db/src/${name}.sql`, import.meta.url),
          "utf8",
        );
      cache.exec("PRAGMA foreign_keys=ON");
      cache.exec(
        schema("base")
          .replaceAll("@scope", "acct:reader")
          .replaceAll("@in", "NOT")
          .replaceAll("@channel", "CHECK(channel <> 'byos')"),
      );
      cache.exec(`ALTER TABLE local_books ADD COLUMN remote_revision INTEGER DEFAULT 1;
        ALTER TABLE local_books ADD COLUMN installed_revision INTEGER GENERATED ALWAYS AS (content_revision) VIRTUAL;
        ${schema("v3")}
        ALTER TABLE epub_notes ADD COLUMN kind TEXT;
        ALTER TABLE epub_notes ADD COLUMN target_chapter INTEGER;
        ALTER TABLE epub_notes ADD COLUMN target_paragraph INTEGER;
        ALTER TABLE epub_notes ADD COLUMN unanchored INTEGER;
        CREATE VIRTUAL TABLE chapter_fts USING fts5(body);
        ${schema("v4")}
        ${schema("semantics")}
        ${schema("v5")}`);
      cache
        .prepare(
          "INSERT INTO local_books(id, source_kind, stable_identity, title, format, created_at) VALUES(?,'reading_book',?,'海港','EPUB',1)",
        )
        .run(bookRef, bookSlug);
      cache
        .prepare(
          `INSERT INTO spine_items(id,book_id,ordinal,kind,href,fts_rowid,html_blob,content_codec)
        VALUES('s',?,0,'chapter','s',1,?,'deflate_v1')`,
        )
        .run(bookRef, deflateRawSync(item.sanitizedHtml));
      cache
        .prepare(
          "INSERT INTO epub_definitions(book_id,generation,definition_id,document_key,kind,body_text) VALUES(?,4,'fn1','s','footnote',?)",
        )
        .run(bookRef, item.semantics!.annotationBodies["fn1"]!.body);
      cache
        .prepare("INSERT INTO marks(id,book_id,kind,note,updated_at) VALUES('mine',?,'note',?,1)")
        .run(bookRef, E07.input.cached.ownNote);
      const insertImage = cache.prepare(
        "INSERT INTO spine_images(spine_id,ordinal,href) VALUES('s',?,?)",
      );
      item.mediaRefs.forEach((href, i) => insertImage.run(i, href));
      // The native schema stores a layout kind separately from the semantic role.
      const insertSlot = cache.prepare(`INSERT INTO spine_image_slots
        (spine_id,occurrence,image_ordinal,paragraph_index,offset_utf16,kind) VALUES('s',?,?,?,?,?)`);
      for (const image of item.semantics!.imageOccurrences) {
        const kind =
          image.semantic === "note-marker"
            ? "note-icon"
            : image.semantic === "ornament"
              ? "inline"
              : image.semantic;
        insertSlot.run(
          image.occurrence,
          item.mediaRefs.indexOf(image.mediaRef),
          image.paragraphIndex,
          image.offsetUtf16 ?? null,
          kind,
        );
      }
      expect(
        cache
          .prepare(
            `SELECT href,kind FROM spine_image_slots s JOIN spine_images i
        ON i.spine_id=s.spine_id AND i.ordinal=s.image_ordinal ORDER BY s.occurrence`,
          )
          .all(),
      ).toEqual([
        { href: "first.webp", kind: "note-icon" },
        { href: "map.webp", kind: "illustration" },
        { href: "first.webp", kind: "inline" },
        { href: "first.webp", kind: "glyph" },
        { href: "map.webp", kind: "formula" },
      ]);
      const ref = item.semantics!.inlineRefs[0]!;
      if (ref.channel !== "annotation" || ref.anchor.type !== "image")
        throw new Error("Missing note icon");
      const icon = item.semantics!.imageOccurrences.find((slot) => slot.targetRefId === ref.id)!;
      cache
        .prepare(
          `INSERT INTO epub_links
         (book_id,generation,link_id,spine_id,chapter_index,paragraph_index,ordinal,channel,kind,
          definition_id,source_kind,image_occurrence,label,target_document_key)
         VALUES(?,4,?,'s',0,?,0,?,?,?,'image',?,?,'s')`,
        )
        .run(
          bookRef,
          ref.id,
          ref.paragraphIndex,
          ref.channel,
          ref.kind,
          ref.definitionId,
          ref.anchor.occurrence,
          ref.anchor.label,
        );
      expect(
        cache
          .prepare(
            `SELECT l.image_occurrence,l.label,d.body_text FROM epub_links l
        JOIN epub_definitions d USING(book_id,generation,definition_id)`,
          )
          .all(),
      ).toEqual([
        {
          image_occurrence: icon.occurrence,
          label: "注一",
          body_text: E07.input.cached.annotationBodies.fn1.body,
        },
      ]);
      const index = item.semantics!.indexEntries[0]!;
      const insertIndex = cache.prepare(`INSERT INTO epub_index_entries
        (book_id,generation,entry_id,chapter_index,term,printed_label,target_chapter_key,target_chapter,
         target_paragraph,target_offset_utf16,context_excerpt) VALUES(?,4,?,0,?,?,?,?,?,?,?)`);
      for (const pageRef of index.pages) {
        const target = pageRef.target;
        if (target?.type !== "text") throw new Error("Missing index target");
        insertIndex.run(
          bookRef,
          pageRef.definitionId!,
          index.term,
          pageRef.printedPageLabel,
          target.chapterKey,
          target.chapterIndex,
          target.paragraphIndex,
          target.startUtf16,
          target.exact!,
        );
      }
      const destinations = cache
        .prepare(
          `SELECT target_chapter_key,context_excerpt
        FROM epub_index_entries WHERE book_id=? AND term=? AND printed_label='12'
        ORDER BY target_chapter`,
        )
        .all(bookRef, index.term);
      expect(destinations.map((d) => d["target_chapter_key"])).toEqual(E09.expected.sources);
      expect(destinations.map((d) => d["context_excerpt"])).toEqual(E09.expected.excerpts);
      cache.exec(`INSERT INTO fts_map(id,spine_id,paragraph) VALUES(1,'s',0);
        INSERT INTO chapter_fts(rowid,body) VALUES(1,'𠮷野的港口')`);
      const row = cache.prepare("SELECT html_blob FROM spine_items WHERE id='s'").get()!;
      expect(inflateRawSync(row["html_blob"] as Uint8Array).toString()).toBe(item.sanitizedHtml);
      expect(cache.prepare("SELECT body_text FROM epub_definitions").get()?.["body_text"]).toBe(
        E07.input.cached.annotationBodies.fn1.body,
      );
      expect(
        cache.prepare("SELECT rowid FROM chapter_fts WHERE chapter_fts MATCH '野的港'").all(),
      ).toHaveLength(1);
      const admin = await seedUser(db, { role: "admin" });
      expect(await takeDownReadingBook(db, admin, bookSlug)).toMatchObject({ ok: true });
      const signal = await state();
      expect(signal).toMatchObject({ bookRef, revision: 2, status: "taken_down", canRead: false });
      for (const input of [
        chapter,
        bundle,
        { ...current, kind: "chapter", chapterIndex: 1 },
        { ...current, kind: "bundle" },
      ]) {
        expect(await denied(input, member, 404)).toBe("not_found");
      }
      // Native ps_db::partitions_and_purge covers file removal and quote scrubbing.
      cache.prepare("DELETE FROM local_books WHERE id=?").run(signal!.bookRef);
      for (const table of [
        "local_books",
        "spine_items",
        "spine_images",
        "spine_image_slots",
        "epub_definitions",
        "epub_links",
        "epub_index_entries",
        "fts_map",
        "chapter_fts",
      ]) {
        expect(cache.prepare(`SELECT 1 FROM ${table}`).all(), table).toHaveLength(0);
      }
      expect(cache.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(cache.prepare("SELECT book_id,quote,note,visibility FROM marks").all()).toEqual([
        {
          book_id: null,
          quote: null,
          note: E07.expected.remaining.ownNote,
          visibility: "private_self",
        },
      ]);
    } finally {
      cache.close();
    }
  });

  it("rejects duplicate occurrences and media not in this chapter", () => {
    const row = {
      chapterIndex: 1,
      title: "港口",
      sanitizedHtml: prose,
      mediaRefs: ["first.webp", "map.webp"],
      semantics: semanticData,
    };
    expect(readingDownloadChapterSchema.safeParse(row).success).toBe(true);
    expect(
      readingDownloadChapterSchema.safeParse({ ...row, mediaRefs: ["first.webp"] }).success,
    ).toBe(false);
    expect(
      readingDownloadChapterSchema.safeParse({
        ...row,
        semantics: {
          ...semanticData,
          imageOccurrences: [...semanticData.imageOccurrences, semanticData.imageOccurrences[0]],
        },
      }).success,
    ).toBe(false);
  });

  it("rejects stale editions, denies anonymous and unregistered readers, and keeps existing access after soft deletion", async () => {
    for (const input of [chapter, bundle]) {
      await denied(input, "", 401);
      await denied(input, outsider, 404);
      expect(await denied({ ...input, contentRevision: 2 }, member, 409)).toBe("revision_conflict");
    }
    await db.execute("UPDATE reading_books SET deleted_at='2027-01-01'");
    expect(await state()).toMatchObject({ status: "active", softDeleted: true, canRead: true });
    for (const input of [chapter, bundle]) {
      const readable = JSON.stringify(await download(input));
      expect(readable).toContain("未标页码的正文");
      expect(readable).toContain(E07.input.cached.annotationBodies.fn1.body);
      await denied(input, outsider, 404);
    }
    await db.execute("UPDATE reading_books SET status='taken_down', content_revision=2");
    expect(await state()).toStrictEqual({
      bookRef,
      revision: 2,
      status: "taken_down",
      canRead: false,
    });
    for (const input of [chapter, bundle]) {
      expect(await denied(input, member, 404)).toBe("not_found");
      await denied({ ...input, contentRevision: 2 }, member, 404);
    }
  });

  it("does not merge personal notes into the book and only exposes shared chapter notes to the legacy route", async () => {
    expect((await enrollReadingBook(db, "reader-b", { bookSlug, authorSlug: null })).ok).toBe(true);
    for (const visibility of ["private_self", "co_reading_shared"] as const) {
      const result = await createMarginBubble(db, "reader-a", {
        targetType: "book_chapter",
        targetRef: "a",
        authorSlug: null,
        visibility,
        quoteExact: "",
        quotePrefix: "",
        quoteSuffix: "",
        paragraphIndex: -1,
        charOffsetStart: 0,
        charOffsetEnd: 0,
        noteText: visibility === "private_self" ? note : shared,
      });
      expect(result.ok).toBe(true);
    }
    for (const token of [member, outsider]) {
      const single = await download(chapter, token);
      expect(single).toMatchObject({ bubbleCount: 1 });
      const batch = await download(bundle, token);
      for (const value of [single, batch]) {
        expect(JSON.stringify(value)).not.toContain(note);
        expect(JSON.stringify(value)).not.toContain(shared);
      }
      const legacy = await book(request("book", { bookSlug, chapterIndex: 1 }, token, false));
      expect(legacy.status).toBe(200);
      const old = await legacy.json();
      expect(old).toMatchObject({
        html: prose,
        sharedBubbles: [{ paragraphIndex: -1, body: shared }],
      });
      expect(JSON.stringify(old)).not.toContain(note);
    }
  });
});

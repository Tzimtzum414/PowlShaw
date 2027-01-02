import { createHash } from "node:crypto";
import { splitComic } from "../../lib/server/comic-splitter.ts";
import { splitEpubWithCover, type EpubChapter } from "../../lib/server/epub-splitter.ts";
import { splitMobi } from "../../lib/server/mobi-splitter.ts";
import { splitTextBook } from "../../lib/server/text-book-splitter.ts";
import { canManageReading } from "../auth/management.ts";
import { enforceActionRateLimit } from "../auth/rate-limit.ts";
import type { LibsqlClient } from "../db/index.ts";
import { getStorageProvider } from "../storage/index.ts";
import { readReadingSource } from "../uploads/reading-chunks.ts";
import { MAX_READING_BOOK_BYTES, validateUpload } from "../uploads/validation.ts";
import {
  inspectChapterSnapshot,
  readingOriginalSql,
  sourceRequiredMessage,
} from "./chapter-semantics.ts";
import { epubSnapshotBuilder } from "./chapter-snapshots/epub.ts";
import {
  advanceReadingGeneration,
  buildReadingChapterSnapshot,
  readingChapterSnapshotSql,
  readingSnapshotVersions,
  readReadingChapterSnapshot,
  saveReadingSnapshotsInTransaction,
  type ReadingChapterSnapshot,
  type SnapshotMedia,
} from "./chapter-snapshots/index.ts";
import { resolveReadingBookMetas, type ReadingBookMeta } from "./meta.ts";
import {
  readingBodySql,
  readingLiveSql,
  readingOverviewSql,
  readingPublicSql,
} from "./permissions.ts";

export { readingSnapshotVersions as readingRebuildVersions };

export type ReadingRebuildSource = (request: {
  readonly bookId: string;
  readonly contentRevision: number;
  readonly chapterId: string;
  readonly chapterIndex: number;
}) => Promise<ReadingChapterSnapshot | null>;

const messages = {
  current: "排版与注释已是最新。",
  rebuilt: "排版与注释已更新。",
  source_required: sourceRequiredMessage,
  unavailable: "书目不可用，已停止重新解析。",
  revision_changed: "书目版本已更新，请刷新后重试。",
  retryable: "部分章节未能更新，已保留原内容和笔记。请重试。",
  newer_version: "本书包含新版数据，请更新后再试。",
  deferred: "队列已满，请稍后重试。",
  rate_limited: "本书刚刚请求过重新解析，请稍后再试。",
  unresolved: "未能定位全部原注，已保留原内容和笔记。",
} as const;

type Status = keyof typeof messages;
export interface ReadingRebuildResult {
  readonly status: Status;
  readonly message: string;
  readonly rebuilt: number;
  readonly missing: number;
  readonly retryAfterSeconds?: number;
}

type Reader = Pick<LibsqlClient, "execute">;
const batchSize = 4;

type Edition = {
  bookId: string;
  contentRevision: number;
  totalChapters: number;
  actorId: string;
  sourceJobId?: string;
};

function result(status: Status, rebuilt = 0, missing = 0): ReadingRebuildResult {
  return { status, message: messages[status], rebuilt, missing };
}

// A concluded read-only visitor may read the book, but cannot start a write.
// Supplying a transient original follows the stricter desk upload policy.
async function target(reader: Reader, slug: string, actorId: string, sourceJobId?: string) {
  if (sourceJobId && !(await canManageReading(reader, actorId))) return "forbidden";
  const { rows } = await reader.execute({
    sql: `SELECT b.id,b.content_revision,b.total_chapters,
                 (${readingBodySql()} AND enr.id IS NOT NULL) AS enrolled
            FROM reading_books b JOIN users viewer ON viewer.id=?
            LEFT JOIN reading_enrollments enr ON enr.book_id=b.id AND enr.user_id=viewer.id
           WHERE b.slug=? AND ${sourceJobId ? readingPublicSql() : readingOverviewSql()} LIMIT 1`,
    args: [actorId, slug],
  });
  const row = rows[0];
  if (!row) return "not_found";
  if (!sourceJobId && !Number(row["enrolled"])) return "not_enrolled";
  return {
    actorId,
    bookId: String(row["id"]),
    contentRevision: Number(row["content_revision"]),
    totalChapters: Number(row["total_chapters"]),
    ...(sourceJobId && { sourceJobId }),
  } satisfies Edition;
}

// No storage key, MIME type or book identifier comes from the request body.
async function findOriginal(reader: Reader, edition: Edition) {
  const { bookId, sourceJobId, actorId } = edition;
  const { rows } = await reader.execute(
    sourceJobId
      ? {
          sql: `SELECT staging_key AS storage_key,expected_mime AS mime_type,declared_bytes AS byte_size
            FROM upload_jobs WHERE id=? AND uploader_user_id=? AND purpose='reading_book'
             AND target_entity_id=? AND status='pending_upload' AND expires_at>?
             AND declared_bytes<=max_bytes`,
          args: [sourceJobId, actorId, bookId, new Date().toISOString()],
        }
      : {
          sql: `SELECT a.storage_key,a.mime_type,a.byte_size,a.sha256
            FROM reading_books b JOIN media_assets a ON ${readingOriginalSql}
           WHERE b.id=? AND b.content_revision=? AND ${readingLiveSql} LIMIT 2`,
          args: [bookId, edition.contentRevision],
        },
  );
  const row = rows[0];
  if (rows.length !== 1 || !row) return null;
  const size = Number(row["byte_size"]);
  const key = String(row["storage_key"]);
  if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_READING_BOOK_BYTES) return null;
  if (sourceJobId && key !== `uploads/${actorId}/${sourceJobId}`) return null;
  return { key, size, mime: String(row["mime_type"]), sha256: row["sha256"] };
}

type Original = NonNullable<Awaited<ReturnType<typeof findOriginal>>>;

async function originalBytes(original: Original, staged: boolean) {
  const storage = getStorageProvider();
  const { key, size, sha256 } = original;
  if (staged) {
    const read = await readReadingSource(storage, { stagingKey: key, declaredBytes: size });
    return read.ok ? read.bytes : null;
  }
  if ((await storage.headObject("media", key))?.byteSize !== size) return null;
  const bytes = await storage.getObject("media", key);
  if (!bytes || bytes.length !== size) return null;
  if (createHash("sha256").update(bytes).digest("hex") !== sha256)
    throw new Error("Reading original changed");
  return bytes;
}

async function splitOriginal(
  bytes: Uint8Array,
  expectedMime: string,
): Promise<{
  chapters: EpubChapter[];
  format: ReadingBookMeta["sourceFormat"];
}> {
  const { mime } = validateUpload({ purpose: "reading_book", expectedMime, bytes });
  switch (mime) {
    case "application/epub+zip": {
      const { chapters, isFixedLayout } = await splitEpubWithCover(bytes);
      return { chapters, format: isFixedLayout ? "FIXED_EPUB" : "EPUB" };
    }
    case "application/vnd.comicbook+zip":
    case "application/zip":
      return {
        chapters: splitComic(bytes).chapters,
        format: mime === "application/zip" ? "ZIP" : "CBZ",
      };
    case "application/x-mobipocket-ebook":
    case "application/vnd.amazon.ebook":
      return {
        chapters: splitMobi(bytes).chapters,
        format: mime === "application/vnd.amazon.ebook" ? "AZW3" : "MOBI",
      };
    case "text/plain":
    case "text/markdown": {
      const isMarkdown = mime === "text/markdown";
      return { chapters: splitTextBook(bytes, { isMarkdown }), format: isMarkdown ? "MD" : "TXT" };
    }
    default:
      throw new Error("Unsupported reading original");
  }
}

// Ingestion rewrites only the image URL and intrinsic size. Reuse those exact
// published bindings by occurrence. Do not guess across dropped or moved images.
function bindImages(bookId: string, chapter: EpubChapter, published: string): SnapshotMedia[] {
  const tags = published.match(/<img\b[^>]*>/giu) ?? [];
  const media: SnapshotMedia[] = [];
  const prefix = `/api/private/media/books/${encodeURIComponent(bookId)}/`;
  const html = chapter.html.replace(/<img\b[^>]*>/giu, (tag) => {
    const current = tags[media.length];
    const src = current?.match(/\ssrc="([^"]+)"/iu)?.[1];
    const size = current?.match(/ width="(\d+)" height="(\d+)" \/>$/u);
    if (!src?.startsWith(prefix) || !size) throw new Error("Missing published image");
    const mediaRef = src.slice(prefix.length);
    if (!/^[\da-f-]+\.webp$/iu.test(mediaRef)) throw new Error("Invalid published image");
    media.push({ order: media.length, mediaRef, width: Number(size[1]), height: Number(size[2]) });
    return tag
      .replace(/\bsrc\s*=\s*(?:"[^"]*"|'[^']*'|([^\s>]+))/iu, `src="${src}"`)
      .replace(/\s(?:width|height)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/giu, "")
      .replace(/\s*\/?>$/u, size[0]);
  });
  if (html !== published || tags.length !== media.length)
    throw new Error("Reading edition mismatch");
  chapter.html = html;
  return media;
}

// Validate the entire edition before publishing even its first page. Notes
// and backlinks can refer to any chapter. Never parse under a database lock.
async function parseOriginal(reader: Reader, edition: Edition, original: Original) {
  const bytes = await originalBytes(original, !!edition.sourceJobId);
  if (!bytes) return null;
  const { chapters, format } = await splitOriginal(bytes, original.mime);
  const { bookId, contentRevision, totalChapters } = edition;
  const meta = (await resolveReadingBookMetas(reader, [bookId])).get(bookId);
  if (chapters.length !== totalChapters || (meta && meta.sourceFormat !== format))
    throw new Error("Reading source mismatch");
  const media = new Map<number, SnapshotMedia[]>();
  for (let offset = 0; offset < totalChapters; offset += batchSize) {
    const { rows } = await reader.execute({
      sql: `SELECT c.chapter_index,c.sanitized_html,c.title
              FROM reading_books b JOIN reading_chapters c ON c.book_id=b.id
             WHERE b.id=? AND b.content_revision=? AND ${readingLiveSql}
               AND c.chapter_index>? AND c.chapter_index<=b.total_chapters
             ORDER BY c.chapter_index LIMIT ?`,
      args: [bookId, contentRevision, offset, batchSize],
    });
    if (rows.length !== Math.min(batchSize, totalChapters - offset))
      throw new Error("Reading edition changed");
    for (const row of rows) {
      const index = Number(row["chapter_index"]);
      const chapter = chapters[index - 1];
      if (!chapter || chapter.index !== index) throw new Error("Reading chapter mismatch");
      chapter.title = String(row["title"]);
      media.set(index, bindImages(bookId, chapter, String(row["sanitized_html"])));
      chapter.images = [];
    }
  }
  const populate = epubSnapshotBuilder(chapters, media);
  return (index: number) => {
    const chapter = chapters[index - 1];
    return chapter
      ? buildReadingChapterSnapshot(chapter, format, media.get(index)!, populate)
      : null;
  };
}

async function page(reader: Reader, bookId: string, after: number) {
  const { rows } = await reader.execute({
    sql: `SELECT b.content_revision,c.id,c.chapter_index,c.sanitized_html,
                 ${readingChapterSnapshotSql} AS snapshot_json
            FROM reading_books b
            LEFT JOIN reading_chapters c ON c.book_id=b.id AND c.chapter_index>?
                 AND c.chapter_index<=b.total_chapters
           WHERE b.id=? AND ${readingLiveSql}
           ORDER BY c.chapter_index LIMIT ?`,
    args: [after, bookId, batchSize],
  });
  if (!rows.length) return null;
  return {
    revision: Number(rows[0]!["content_revision"]),
    chapters: rows
      .filter((row) => row["id"] != null)
      .map((row) => ({
        id: String(row["id"]),
        index: Number(row["chapter_index"]),
        html: String(row["sanitized_html"]),
        raw: row["snapshot_json"],
      })),
  };
}

type Page = NonNullable<Awaited<ReturnType<typeof page>>>;
type RebuildStop = "unavailable" | "revision_changed";
type RebuildGuard = {
  contentRevision: number;
  verify: (reader: Reader) => Promise<RebuildStop | null>;
};

// Only derived records can change. Keep content_revision, reader coordinates,
// bubbles and notes intact. Never parse an archive under a database lock.
async function publish(
  client: LibsqlClient,
  bookId: string,
  after: number,
  before: Page,
  updates: Map<string, ReadingChapterSnapshot>,
  guard?: RebuildGuard,
) {
  const tx = await client.transaction("write");
  // Preserve the reason observed inside the transaction across rollback.
  async function abort(reason: RebuildStop) {
    await tx.rollback();
    return reason;
  }
  try {
    const live = await page(tx, bookId, after);
    if (!live) return abort("unavailable");
    const stop = await guard?.verify(tx);
    if (stop) return abort(stop);
    if (live.revision !== before.revision) return abort("revision_changed");
    const writes = new Map<string, ReadingChapterSnapshot>();
    for (const chapter of before.chapters) {
      const value = updates.get(chapter.id);
      if (!value) continue;
      const now = live.chapters.find((item) => item.id === chapter.id);
      if (!now || now.index !== chapter.index || now.html !== chapter.html) {
        return abort("revision_changed");
      }
      if (now.raw !== chapter.raw) {
        // A concurrent worker may have already committed this chapter.
        if (readReadingChapterSnapshot(now.raw, now.index, now.html).snapshot) continue;
        return abort("revision_changed");
      }
      writes.set(chapter.id, value);
    }
    if (writes.size) {
      const timestamp = new Date().toISOString();
      await saveReadingSnapshotsInTransaction(tx, writes, timestamp);
      await advanceReadingGeneration(tx, bookId, timestamp);
    }
    await tx.commit();
    return writes.size;
  } catch (error) {
    await tx.rollback().catch(() => undefined);
    throw error;
  }
}

async function rebuild(
  client: LibsqlClient,
  bookId: string,
  source: ReadingRebuildSource,
  guard?: RebuildGuard,
) {
  let rebuilt = 0;
  let missing = 0;
  let after = 0;
  let revision = guard?.contentRevision;
  let future = false;
  let unresolved = false;
  const finish = (status: Status) => result(status, rebuilt, missing);
  for (let retries = 0; ;) {
    try {
      const before = await page(client, bookId, after);
      if (!before) return finish("unavailable");
      revision ??= before.revision;
      if (revision !== before.revision) return finish("revision_changed");
      const updates = new Map<string, ReadingChapterSnapshot>();
      let absent = 0;
      for (const { id, index, html, raw } of before.chapters) {
        if (!html.trim()) continue;
        const previous = inspectChapterSnapshot(raw, index, html);
        if (previous.newer) {
          future = true;
          continue;
        }
        if (!previous.needsRebuild) continue;
        const candidate = await source({
          bookId,
          contentRevision: revision,
          chapterId: id,
          chapterIndex: index,
        });
        if (!candidate) {
          absent++;
          continue;
        }
        const { snapshot, needsRebuild } = inspectChapterSnapshot(
          JSON.stringify(candidate),
          index,
          html,
        );
        if (!snapshot) throw new Error("Rebuild source does not match the chapter");
        if (needsRebuild) {
          unresolved = true;
          if (previous.snapshot) continue;
        }
        updates.set(id, snapshot);
      }
      if (updates.size) {
        const written = await publish(client, bookId, after, before, updates, guard);
        if (typeof written !== "number") return finish(written);
        rebuilt += written;
      }
      missing += absent;
      if (before.chapters.length < batchSize) break;
      after = before.chapters[before.chapters.length - 1]!.index;
      retries = 0;
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (retries >= 2 || (code !== "SQLITE_BUSY" && code !== "SQLITE_LOCKED")) {
        return finish("retryable");
      }
      await new Promise((resolve) => setTimeout(resolve, 40 * ++retries));
    }
  }
  if (missing) return finish("source_required");
  if (future) return finish("newer_version");
  if (unresolved) return finish("unresolved");
  return finish(rebuilt ? "rebuilt" : "current");
}

// The source resolver is private to a request. Share only the queue and the
// public result of an in-flight job across requests for the same database.
type Queue = {
  active: Map<string, Promise<ReadingRebuildResult>>;
  tail: Promise<void>;
};
const queues = new WeakMap<LibsqlClient, Queue>();

export function createReadingRebuildQueue(client: LibsqlClient, source: ReadingRebuildSource) {
  const queue: Queue = queues.get(client) ?? { active: new Map(), tail: Promise.resolve() };
  queues.set(client, queue);
  function enqueue(bookId: string, guard?: RebuildGuard): Promise<ReadingRebuildResult> {
    const key = JSON.stringify([bookId, guard?.contentRevision]);
    const pending = queue.active.get(key);
    if (pending) return pending;
    if (queue.active.size >= 32) return Promise.resolve(result("deferred"));
    const job = queue.tail
      .then(async () => {
        if (guard) {
          const stop = await guard.verify(client);
          if (stop) return result(stop);
          // Atomic across serverless instances. A new edition gets its own window.
          const limit = await enforceActionRateLimit(client, {
            scopeKey: `reading_rebuild:${key}`,
            actionType: "reading_rebuild",
            limit: 1,
            windowMs: 60_000,
          });
          if (!limit.allowed)
            return { ...result("rate_limited"), retryAfterSeconds: limit.retryAfterSeconds };
        }
        return rebuild(client, bookId, source, guard);
      })
      .catch(() => result("retryable"))
      .finally(() => queue.active.delete(key));
    queue.active.set(key, job);
    queue.tail = job.then(() => undefined);
    return job;
  }
  return { enqueue };
}

type RebuildResponse =
  | (ReadingRebuildResult & { readonly contentRevision: number })
  | {
      readonly error: "not_found" | "not_enrolled" | "forbidden" | "revision_changed";
      readonly message?: never;
    };

export async function requestReadingRebuild(
  client: LibsqlClient,
  actorId: string,
  slug: string,
  input: {
    chapterIndex?: number | undefined;
    contentRevision?: number | undefined;
    sourceJobId?: string | undefined;
  } = {},
): Promise<RebuildResponse> {
  const edition = await target(client, slug, actorId, input.sourceJobId);
  if (typeof edition === "string") return { error: edition } as const;
  const { bookId, contentRevision } = edition;
  // The trigger belongs to the current edition. Rebuild at book scope because
  // the corresponding definition or backlink can be in another chapter.
  if (input.contentRevision !== undefined && input.contentRevision !== contentRevision)
    return { error: "revision_changed" } as const;
  if (input.chapterIndex !== undefined && input.chapterIndex > edition.totalChapters)
    return { error: "not_found" } as const;
  // Validate an explicit job before it can join another caller's in-flight
  // request. Defer legacy media lookup until after deduplication and throttling.
  let original = input.sourceJobId ? await findOriginal(client, edition) : undefined;
  if (input.sourceJobId && !original) return { error: "not_found" } as const;

  // Parse at most once, only if the queue actually encounters a repairable
  // chapter. Discard the bytes after this request. No upload is committed.
  let parsed: ReturnType<typeof parseOriginal> | undefined;
  const queue = createReadingRebuildQueue(client, async ({ chapterIndex }) => {
    if (original === undefined) original = await findOriginal(client, edition);
    if (!original) return null;
    parsed ??= parseOriginal(client, edition, original);
    return (await parsed)?.(chapterIndex) ?? null;
  });
  const checkEdition = async (reader: Reader): Promise<RebuildStop | null> => {
    const live = await target(reader, slug, actorId, input.sourceJobId);
    if (typeof live === "string" || live.bookId !== bookId) return "unavailable";
    if (live.contentRevision !== contentRevision || live.totalChapters !== edition.totalChapters)
      return "revision_changed";
    return null;
  };
  const outcome = await queue.enqueue(bookId, {
    contentRevision,
    async verify(reader) {
      const stop = await checkEdition(reader);
      if (stop || !original) return stop;
      const now = await findOriginal(reader, edition);
      if (
        now?.key !== original.key ||
        now.size !== original.size ||
        now.mime !== original.mime ||
        now.sha256 !== original.sha256
      )
        return "revision_changed";
      return null;
    },
  });
  if (outcome.status === "unavailable") return { error: "not_found" };
  if (
    outcome.status === "revision_changed" ||
    outcome.status === "retryable" ||
    outcome.status === "source_required"
  ) {
    // Parsing and source lookup can race replacement without reaching publish.
    // Recheck each caller's access before disclosing a shared job's conflict.
    const stop = await checkEdition(client);
    if (stop === "unavailable") return { error: "not_found" };
    if (stop === "revision_changed" || outcome.status === "revision_changed")
      return { error: "revision_changed" };
  }
  return { ...outcome, contentRevision };
}

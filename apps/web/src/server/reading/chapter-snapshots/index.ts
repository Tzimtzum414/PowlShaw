import { createHash } from "node:crypto";
import {
  READER_CLASSIFIER_VERSION,
  READER_CONTENT_VERSION,
  READER_SEMANTIC_VERSION,
  READING_SEMANTICS_VERSION,
  readerSemanticVersionsSchema,
  readingChapterSemanticsSchema,
  readingSourceFormat,
  z,
  type ReaderAnnotationBody,
  type ReadingChapterSemanticsV3,
} from "@powlshaw/contracts";
import type { EpubChapter } from "../../../lib/server/epub-splitter.ts";
import type { LibsqlClient } from "../../db/index.ts";
import type { ReadingBookMeta } from "../meta.ts";
import { epubSnapshotBuilder } from "./epub.ts";

// The wire format and the book's content_revision are independent of these versions.
export const readingSnapshotVersions = {
  contentVersion: READER_CONTENT_VERSION,
  semanticVersion: READER_SEMANTIC_VERSION,
  classifierVersion: READER_CLASSIFIER_VERSION,
} as const;

const prefix = "reading.semantics.";
const generationPrefix = "reading.generation.";

// A rebuild publishes one page at a time without changing content_revision.
// Read the book-wide generation in the same statement as the chapter so a
// previously unchanged first page cannot authorize a stale download suffix.
export const readingGenerationSql = `(SELECT value_json FROM site_settings WHERE key='${generationPrefix}' || b.id)`;

export async function advanceReadingGeneration(tx: Writer, bookId: string, timestamp: string) {
  await tx.execute({
    sql: `INSERT INTO site_settings(key,value_json,updated_at) VALUES(?,?,?)
          ON CONFLICT(key) DO UPDATE SET
            value_json=CAST(MAX(CAST(value_json AS INTEGER)+1,CAST(excluded.value_json AS INTEGER)) AS TEXT),
            updated_at=excluded.updated_at`,
    args: [generationPrefix + bookId, String(Date.parse(timestamp)), timestamp],
  });
}

// Only rebase matching stamps on the freshly parsed DTO. Stale references
// stay stale, and stored snapshots remain independent of pagination order.
export function publishedSemantics(data: ReadingChapterSemanticsV3, raw: unknown) {
  const next = Number(raw);
  if (!Number.isSafeInteger(next) || next <= 0) return data;
  const previous = data.semanticGeneration;
  type Stamped = Pick<ReaderAnnotationBody, "semanticGeneration" | "backlinks" | "candidates">;
  function rebase<T extends Stamped>(item: T): T {
    return {
      ...item,
      ...(previous !== undefined &&
        item.semanticGeneration === previous && {
          semanticGeneration: next,
        }),
      ...(item.backlinks && { backlinks: item.backlinks.map(rebase) }),
      ...(item.candidates && { candidates: item.candidates.map(rebase) }),
    };
  }
  type IndexEntry = ReadingChapterSemanticsV3["indexEntries"][number];
  function rebaseEntry(entry: IndexEntry): IndexEntry {
    return {
      ...entry,
      pages: entry.pages.map(rebase),
      ...(entry.subentries && { subentries: entry.subentries.map(rebaseEntry) }),
    };
  }
  return {
    ...data,
    semanticGeneration: next,
    inlineRefs: data.inlineRefs.map((ref) => ({
      ...rebase(ref),
      ...(ref.generation !== undefined && ref.generation === previous && { generation: next }),
    })),
    annotationBodies: Object.fromEntries(
      Object.entries(data.annotationBodies).map(([id, body]) => [id, rebase(body)]),
    ),
    indexEntries: data.indexEntries.map(rebaseEntry),
  };
}
type Writer = Pick<LibsqlClient, "execute">;

// Order in the sanitized input is stable even if conversion drops one image.
// Only the surviving private file name and verified dimensions cross staging.
const media = z.object({
  order: z.int().nonnegative(),
  mediaRef: z.string().min(1),
  width: z.int().positive(),
  height: z.int().positive(),
});
export type SnapshotMedia = z.infer<typeof media>;
const snapshot = readerSemanticVersionsSchema
  .extend({
    sourceFormat: readingSourceFormat,
    chapterIndex: z.int().positive(),
    htmlSha256: z.string(),
    semantics: readingChapterSemanticsSchema,
    media: z.array(media),
  })
  .refine(({ semantics, media }) => {
    const refs = new Set(media.map((image) => image.mediaRef));
    return semantics.imageOccurrences.every((image) => refs.has(image.mediaRef));
  });
export type ReadingChapterSnapshot = z.infer<typeof snapshot>;

export function digest(html: string) {
  return createHash("sha256").update(html).digest("hex");
}

function basicSemantics(images: SnapshotMedia[]): ReadingChapterSemanticsV3 {
  return {
    ...readingSnapshotVersions,
    version: READING_SEMANTICS_VERSION,
    semanticGeneration: 1,
    inlineRefs: [],
    annotationBodies: {},
    indexEntries: [],
    imageOccurrences: images.map(({ order, ...image }) => ({
      ...image,
      occurrence: order,
      paragraphIndex: 0,
      semantic: "illustration",
      action: "zoom",
      placement: "block",
      classifierVersion: READER_CLASSIFIER_VERSION,
    })),
  };
}

export function buildReadingChapterSnapshot(
  chapter: Pick<EpubChapter, "index" | "html" | "semantics">,
  format: ReadingBookMeta["sourceFormat"],
  images: SnapshotMedia[],
  populate = epubSnapshotBuilder([chapter], new Map([[chapter.index, images]])),
): ReadingChapterSnapshot | null {
  // A pre-upgrade EPUB manifest has already lost the original link targets.
  // Never promote an empty reconstruction to a current snapshot.
  if (!chapter.semantics && (format === "EPUB" || format === "FIXED_EPUB")) return null;
  const empty = basicSemantics(images);
  const semantics = chapter.semantics ? populate(chapter, empty) : empty;
  const result = snapshot.safeParse({
    ...readingSnapshotVersions,
    sourceFormat: format,
    chapterIndex: chapter.index,
    htmlSha256: digest(chapter.html),
    semantics,
    media: images,
  });
  return result.success ? result.data : null;
}

/** Select only alongside an authorized chapter (alias c), never on the public book summary. */
export const readingChapterSnapshotSql = `(SELECT value_json FROM site_settings WHERE key='${prefix}' || c.id)`;

export function readReadingChapterSnapshot(raw: unknown, chapterIndex: number, html: string) {
  if (typeof raw === "string" && html.trim()) {
    try {
      const result = snapshot.safeParse(JSON.parse(raw));
      if (
        result.success &&
        result.data.chapterIndex === chapterIndex &&
        result.data.htmlSha256 === digest(html)
      ) {
        return { status: "ready", snapshot: result.data } as const;
      }
    } catch {
      // A damaged side record must not block the sanitized legacy body.
    }
  }
  return { status: "pending_rebuild", snapshot: null } as const;
}

/** Never send the note bodies to the admin chapter list. */
export const readingSnapshotReadySql = `EXISTS (
  SELECT 1 FROM site_settings s WHERE s.key='${prefix}' || c.id AND
  CASE WHEN json_valid(s.value_json) THEN
    c.sanitized_html <> '' AND json_extract(s.value_json,'$.chapterIndex') = c.chapter_index AND
    json_type(s.value_json,'$.semantics.inlineRefs') = 'array' AND
    json_type(s.value_json,'$.semantics.annotationBodies') = 'object' AND
    json_extract(s.value_json,'$.semantics.version') = ${READING_SEMANTICS_VERSION} AND
    json_extract(s.value_json,'$.contentVersion') = ${readingSnapshotVersions.contentVersion} AND
    json_extract(s.value_json,'$.semanticVersion') = ${readingSnapshotVersions.semanticVersion} AND
    json_extract(s.value_json,'$.classifierVersion') = ${readingSnapshotVersions.classifierVersion}
  ELSE 0 END)`;

/** Use the actual ids from UPSERT RETURNING, including on chapter replacement. */
export async function saveReadingSnapshotsInTransaction(
  tx: Writer,
  updates: Iterable<readonly [string, ReadingChapterSnapshot | null]>,
  timestamp: string,
) {
  const removed: string[] = [];
  const batch: string[] = [];
  let size = 0;
  async function flush() {
    await tx.execute({
      sql: `INSERT INTO site_settings(key,value_json,updated_at)
            SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]'),?
              FROM json_each(?) WHERE 1
            ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at`,
      args: [timestamp, "[" + batch.join(",") + "]"],
    });
    batch.length = 0;
    size = 0;
  }
  for (const [id, value] of updates) {
    if (!value) {
      removed.push(prefix + id);
      continue;
    }
    const row = JSON.stringify([prefix + id, value]);
    const bytes = Buffer.byteLength(row) + 1;
    if (batch.length && size + bytes > 500_000) await flush();
    batch.push(row);
    size += bytes;
  }
  if (batch.length) await flush();
  if (removed.length) {
    await tx.execute({
      sql: "DELETE FROM site_settings WHERE key IN (SELECT value FROM json_each(?))",
      args: [JSON.stringify(removed)],
    });
  }
}

// Includes blank retired rows retained as anchors for historical bubbles.
export async function retireReadingSnapshotsInTransaction(
  tx: Writer,
  bookId: string,
  count: number,
) {
  await tx.execute({
    sql: `DELETE FROM site_settings WHERE key IN (
            SELECT '${prefix}' || id FROM reading_chapters WHERE book_id=? AND chapter_index>?)`,
    args: [bookId, count],
  });
}

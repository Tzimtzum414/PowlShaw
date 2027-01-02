import { randomUUID } from "node:crypto";
import { cacheTag, CHAPTER_NOTE_PARAGRAPH_INDEX, rebindTextAnchor } from "@powlshaw/contracts";
import { extractVisibleText } from "../../../../../packages/contracts/src/algorithms/word-count";
import type { LibsqlClient } from "../../../../../packages/db/src/client";
import {
  decodeHtmlEntities,
  epubWordCount,
  type EpubChapter,
} from "../../lib/server/epub-splitter";
import { ingestion, prepareReadingStep, discardReadingUpload } from "./reading-ingest";
import { cleanupReadingStage, readReadingSource } from "./reading-chunks";
import { saveReadingBookMetaInTransaction } from "../reading/meta";
import { epubSnapshotBuilder } from "../reading/chapter-snapshots/epub";
import {
  buildReadingChapterSnapshot,
  retireReadingSnapshotsInTransaction,
  saveReadingSnapshotsInTransaction,
  type ReadingChapterSnapshot,
  type SnapshotMedia,
} from "../reading/chapter-snapshots";
import { beginBookReset, finishBookReset } from "../reading/book-reset";
import { readingPublicSql } from "../reading/permissions";
import { mergePendingTagsInTransaction } from "../cache/pending-tags";
import { indexImportedChapters } from "../search/documents";
import type { StorageProvider } from "../storage/types";
import { randomMediaFileName } from "../storage/types";
import { processImage } from "./image";
import { claimUploadJob, failUploadJob, getUploadJob, type UploadJobRow } from "./lease";
import { assertZipSafe, inspectZip, UploadValidationError, validateUpload } from "./validation";
import { replaceReadingCoverInTransaction } from "../reading/covers";

export type OwnerType = "work" | "reading_book" | "private_drawer";

export function ownerTypeForPurpose(purpose: string): OwnerType {
  switch (purpose) {
    case "reading_book":
      return "reading_book";
    case "reviews_xlsx":
      return "private_drawer";
    default:
      return "work";
  }
}

const EXTENSION_BY_MIME: Record<string, string> = {
  "image/webp": "webp",
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "application/pdf": "pdf",
  "application/epub+zip": "epub",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/zip": "zip",
};

export interface ProcessDeps {
  client: LibsqlClient;
  storage: StorageProvider;
  now?: () => Date;
  pro?: boolean;
  totalChunks?: number | undefined;
  fileSha256?: string | undefined;
  cursor?: number | undefined;
}

export type ProcessOutcome =
  | { status: "incomplete"; jobId: string; error: "chunks_incomplete" | "checksum_mismatch" }
  | {
      status: "processing";
      jobId: string;
      bookId: string;
      processedCount: number;
      totalCount: number;
      nextCursor: number;
    }
  | { status: "committed"; jobId: string; fence: number; mediaAssetId: string; storageKey: string }
  | { status: "fenced_out"; jobId: string }
  | { status: "busy"; jobId: string; reason: string }
  | { status: "failed"; jobId: string; error: string };

/**
 * 01 §4 R4 — claim (fencing) → validate → transform → fenced commit.
 * Every terminal write is conditional on attempt_count = :mine.
 */
export async function processUploadJob(jobId: string, deps: ProcessDeps): Promise<ProcessOutcome> {
  const now = deps.now ?? (() => new Date());
  const pending = await getUploadJob(deps.client, jobId);
  let source: Uint8Array | undefined;
  if (pending?.purpose === "reading_book") {
    const step = ingestion(pending.progressJson);
    if (
      step &&
      pending.status === "processing" &&
      deps.cursor !== undefined &&
      deps.cursor < step.processedCount
    ) {
      return {
        status: "processing",
        jobId,
        bookId: pending.targetEntityId!,
        processedCount: step.processedCount,
        totalCount: step.totalCount,
        nextCursor: step.processedCount,
      };
    }
    if (pending.status === "pending_upload") {
      const assembled = await readReadingSource(
        deps.storage,
        pending,
        deps.totalChunks,
        deps.fileSha256,
      );
      if (!assembled.ok) return { status: "incomplete", jobId, error: assembled.code };
      source = assembled.bytes;
    }
  }
  const claim = await claimUploadJob(deps.client, jobId, now());
  if (!claim.claimed) {
    return claim.reason === "not_found"
      ? { status: "busy", jobId, reason: "not_found" }
      : { status: "busy", jobId, reason: claim.reason };
  }
  const fence = claim.attemptCount;

  const job = await getUploadJob(deps.client, jobId);
  if (!job) return { status: "busy", jobId, reason: "not_found" };

  let writtenKey: string | null = null;
  try {
    if (job.purpose === "reading_book" && !source && !ingestion(job.progressJson)) {
      // A worker may have expired after claiming its first batch.
      const recovered = await readReadingSource(
        deps.storage,
        job,
        deps.totalChunks,
        deps.fileSha256,
      );
      if (!recovered.ok) throw new UploadValidationError(recovered.code, recovered.code);
      source = recovered.bytes;
    }
    if (job.purpose === "reading_book" && ingestion(job.progressJson))
      return await commitReadingBook({
        deps,
        job,
        fence,
        staged: null,
        mime: job.expectedMime,
        timestamp: now().toISOString(),
      });
    const staged = source ?? (await deps.storage.getObject("staging", job.stagingKey));
    if (!staged) throw new UploadValidationError("staging_missing", "staged object not found");
    if (staged.byteLength !== job.declaredBytes) {
      throw new UploadValidationError(
        "length_mismatch",
        `declared ${job.declaredBytes} bytes but staged ${staged.byteLength}`,
      );
    }

    const validation = validateUpload({
      purpose: job.purpose,
      expectedMime: job.expectedMime,
      bytes: staged,
      declaredBytes: job.declaredBytes,
      maxBytes: job.maxBytes,
      ...(deps.pro === undefined ? {} : { pro: deps.pro }),
    });

    let outputBytes = staged;
    let outputMime: string = validation.mime;
    let isBright = 0;

    if (job.purpose === "reading_book") {
      return await commitReadingBook({
        deps,
        job,
        fence,
        staged,
        mime: validation.mime,
        timestamp: now().toISOString(),
      });
    }
    if (validation.mime === "application/zip") {
      throw new UploadValidationError("mime_mismatch", "unlabelled ZIP archives are not accepted");
    }

    if (validation.mime.startsWith("image/")) {
      const processed = await processImage(staged);
      outputBytes = processed.bytes;
      outputMime = processed.mime;
      isBright = processed.isBright ? 1 : 0;
    } else if (
      validation.mime ===
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ||
      validation.mime === "application/epub+zip" ||
      validation.mime === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    ) {
      assertZipSafe(inspectZip(staged));
    }

    const extension = EXTENSION_BY_MIME[outputMime] ?? "bin";
    const fileName = randomMediaFileName(extension);
    const ownerType = ownerTypeForPurpose(job.purpose);
    const storageKey = `cas/${ownerType}/${fence}/${fileName}`;
    const stored = await deps.storage.putObject("media", storageKey, outputBytes, {
      contentType: outputMime,
    });
    writtenKey = storageKey;

    const mediaAssetId = randomUUID();
    const timestamp = now().toISOString();
    const resultJson = JSON.stringify({
      mediaAssetId,
      storageKey,
      mime: outputMime,
      byteSize: stored.byteSize,
      isBright,
      fileName,
    });

    const tx = await deps.client.transaction("write");
    let transitioned = false;
    try {
      const update = await tx.execute({
        sql: `UPDATE upload_jobs
                 SET status = 'committed', result_json = ?, error_message = NULL, updated_at = ?
               WHERE id = ? AND status = 'processing' AND attempt_count = ?`,
        args: [resultJson, timestamp, jobId, fence],
      });
      if (update.rowsAffected !== 1) {
        await tx.rollback();
        await deps.storage.deleteObject("media", storageKey).catch(() => undefined);
        writtenKey = null;
        return { status: "fenced_out", jobId };
      }
      await tx.execute({
        sql: `INSERT INTO media_assets
                (id, owner_type, owner_id, file_name, storage_key, mime_type, byte_size, sha256,
                 scope, chapter_index, is_bright, status, uploaded_by_user_id, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 'active', ?, ?, ?)`,
        args: [
          mediaAssetId,
          ownerType,
          job.targetEntityId ?? job.uploaderUserId ?? "unassigned",
          fileName,
          storageKey,
          outputMime,
          stored.byteSize,
          stored.sha256,
          job.purpose === "work_docx" || job.purpose === "work_pdf" ? "draft_only" : "published",
          isBright,
          job.uploaderUserId,
          timestamp,
          timestamp,
        ],
      });
      await tx.commit();
      transitioned = true;
    } catch (error) {
      await tx.rollback().catch(() => undefined);
      throw error;
    }

    if (!transitioned) return { status: "fenced_out", jobId };
    await deps.storage.deleteObject("staging", job.stagingKey).catch(() => undefined);
    return { status: "committed", jobId, fence, mediaAssetId, storageKey };
  } catch (error) {
    const message = error instanceof Error ? error.message : "upload processing failed";
    if (writtenKey) await deps.storage.deleteObject("media", writtenKey).catch(() => undefined);
    const failed = await failUploadJob(deps.client, jobId, fence, message, now()).catch(
      () => false,
    );
    // Only the worker that won the terminal transition may delete the staging
    // object; a fenced-out worker must not destroy the new worker's input.
    if (failed && job.purpose === "reading_book") await discardReadingUpload(deps.storage, job);
    else if (failed) {
      await deps.storage.deleteObject("staging", job.stagingKey).catch(() => undefined);
    }
    return { status: "failed", jobId, error: message };
  }
}

interface StoredChapterImage {
  url: string;
  mediaRef: string;
  width: number;
  height: number;
}

const IMG_TAG = /<img\b[^>]*>/giu;
const SRC_ATTR = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/iu;

/**
 * Points sanitized `<img>` tags at the URLs minted for this upload and stamps
 * the intrinsic dimensions sharp reported. Dimensions are rendered as
 * `width`/`height` attributes (EPUB content has no CSS constraint), which keeps
 * CLS at zero without touching the frozen `media_assets` contract.
 */
function rewriteImageSources(
  html: string,
  images: Map<string, StoredChapterImage>,
  media: SnapshotMedia[],
): string {
  let order = 0;
  return html.replace(IMG_TAG, (tag) => {
    const sourceOrder = order++;
    const src = SRC_ATTR.exec(tag);
    if (!src) return "";
    const raw = src[1] ?? src[2] ?? src[3] ?? "";
    const stored = images.get(decodeHtmlEntities(raw));
    // Never emit an unprocessed relative illustration or unverified dimensions.
    if (!stored) return "";
    let next = tag.replace(src[0], `src="${stored.url}"`);
    if (stored.width && stored.height) {
      media.push({
        order: sourceOrder,
        mediaRef: stored.mediaRef,
        width: stored.width,
        height: stored.height,
      });
      next = next
        .replace(/\s(?:width|height)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/giu, "")
        .replace(/\s*\/?>$/u, "");
      next += ` width="${stored.width}" height="${stored.height}" />`;
    }
    return next;
  });
}

interface ReadingUploadGuard {
  expectedBookSlug?: string;
  allowOverwrite?: boolean;
}

function parseReadingUploadGuard(progressJson: string | null): ReadingUploadGuard {
  if (!progressJson) return {};
  try {
    const parsed = JSON.parse(progressJson) as { readingGuard?: unknown } | null;
    const raw = parsed?.readingGuard;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const record = raw as Record<string, unknown>;
    return {
      ...(typeof record["expectedBookSlug"] === "string" && record["expectedBookSlug"].length > 0
        ? { expectedBookSlug: record["expectedBookSlug"] }
        : {}),
      ...(typeof record["allowOverwrite"] === "boolean"
        ? { allowOverwrite: record["allowOverwrite"] }
        : {}),
    };
  } catch {
    return {};
  }
}

async function loadImportableReadingBook(
  client: Pick<ProcessDeps["client"], "execute">,
  bookId: string,
  guard: ReadingUploadGuard = {},
): Promise<{ unopened: boolean; bookSlug: string; hasChapters: boolean }> {
  const book = await client.execute({
    sql: `SELECT b.slug, b.status, b.deleted_at, b.access_mode, b.copyright_basis, b.total_chapters,
                 ${readingPublicSql()} AS importable,
                 EXISTS (SELECT 1 FROM reading_chapters c WHERE c.book_id = b.id) AS has_chapters,
                 EXISTS (SELECT 1 FROM reading_enrollments e WHERE e.book_id = b.id) AS has_enrollment
            FROM reading_books b WHERE b.id = ?`,
    args: [bookId],
  });
  const bookRow = book.rows[0];
  if (!bookRow) {
    throw new UploadValidationError("target_missing", "reading book not found");
  }
  // D07/D75 — a taken-down or soft-deleted book keeps its chapters and media untouched: the
  // rejection must happen before any write or storage deletion below.
  if (!bookRow["importable"]) {
    // `UploadValidationError` carries (code, message); its code is a free-form
    // string and the presign route maps `target_not_found` to 404.
    throw new UploadValidationError("target_not_found", "Reading book is taken down");
  }
  const bookSlug = String(bookRow["slug"]);
  if (guard.expectedBookSlug && bookSlug !== guard.expectedBookSlug) {
    throw new UploadValidationError(
      "target_mismatch",
      `target_mismatch: expected ${guard.expectedBookSlug}, found ${bookSlug}`,
    );
  }
  const hasChapters =
    Number(bookRow["total_chapters"] ?? 0) > 0 || Number(bookRow["has_chapters"] ?? 0) === 1;
  if (guard.allowOverwrite === false && hasChapters) {
    throw new UploadValidationError(
      "book_already_has_chapters",
      "book_already_has_chapters: book already has chapters and overwrite was not confirmed",
    );
  }
  const copyrightBasis = String(bookRow["copyright_basis"] ?? "");
  if (
    copyrightBasis !== "public_domain" &&
    copyrightBasis !== "licensed" &&
    copyrightBasis !== "club_internal_study"
  ) {
    throw new UploadValidationError(
      "copyright_basis_invalid",
      "reading book copyright_basis is not publishable",
    );
  }
  return {
    bookSlug,
    hasChapters,
    unopened:
      bookRow.status === "recruiting" &&
      bookRow.access_mode === "enrolled_only" &&
      Number(bookRow.has_enrollment) === 0,
  };
}

async function rebindUnopenedBookNotes(
  tx: Pick<ProcessDeps["client"], "execute">,
  bookId: string,
  chapters: readonly EpubChapter[],
  chapterIds: ReadonlyMap<number, string>,
): Promise<void> {
  const retired = await tx.execute({
    sql: `SELECT mb.id, mb.quote_exact, mb.quote_prefix, mb.quote_suffix
            FROM reading_chapters ch JOIN margin_bubbles mb
              ON mb.target_type = 'book_chapter' AND mb.target_id = ch.id
           WHERE ch.book_id = ? AND ch.chapter_index > ? AND mb.paragraph_index <> ?`,
    args: [bookId, chapters.length, CHAPTER_NOTE_PARAGRAPH_INDEX],
  });
  if (retired.rows.length === 0) return;

  const candidates = chapters.map((chapter) => {
    const text = extractVisibleText(chapter.html, "anchor");
    return { id: chapterIds.get(chapter.index), text, compact: text.replace(/\s+/gu, "") };
  });
  const moves: [string, string][] = [];
  for (const row of retired.rows) {
    const exact = String(row.quote_exact).trim();
    const quote = exact.replace(/\s+/gu, "");
    if (!quote) continue;
    const matches = candidates.filter((chapter) => chapter.compact.includes(quote));
    const match = matches[0];
    if (matches.length !== 1 || !match?.id) continue;
    const result = rebindTextAnchor([match.text], {
      paragraphIndex: 0,
      start: -1,
      end: -1,
      exact,
      prefix: String(row.quote_prefix),
      suffix: String(row.quote_suffix),
    });
    if (result.status === "exact" || result.status === "context") {
      moves.push([String(row.id), match.id]);
    }
  }
  if (moves.length === 0) return;
  await tx.execute({
    sql: `UPDATE margin_bubbles AS mb SET target_id = json_extract(move.value, '$[1]')
            FROM json_each(?) move
           WHERE mb.id = json_extract(move.value, '$[0]') AND mb.target_type = 'book_chapter'`,
    args: [JSON.stringify(moves)],
  });
}

/** 07 §4 R2 / D75 — split and sanitize a book; its original package is never persisted. */
async function commitReadingBook(input: {
  deps: ProcessDeps;
  job: UploadJobRow;
  fence: number;
  staged: Uint8Array | null;
  mime: string;
  timestamp: string;
}): Promise<ProcessOutcome> {
  const { deps, job, fence, staged, mime, timestamp } = input;
  const bookId = job.targetEntityId;
  if (!bookId) {
    throw new UploadValidationError("missing_target", "reading_book upload requires a book id");
  }
  const guard = parseReadingUploadGuard(job.progressJson);
  await loadImportableReadingBook(deps.client, bookId, guard);
  const written: string[] = [];
  let previousStorageKeys: string[] = [];
  let discardedCoverKey: string | null = null;
  let packs = 0;
  let mediaAssetId = "",
    firstKey = "";
  try {
    const { manifest, state } = await prepareReadingStep(
      deps.storage,
      job,
      fence,
      staged,
      mime,
      written,
    );
    packs = state.packCount;
    const { processedCount, totalCount } = state;
    if (processedCount < totalCount) {
      const stamp = (deps.now?.() ?? new Date()).toISOString();
      const progress = JSON.stringify({
        ...JSON.parse(job.progressJson ?? "{}"),
        ingest: { ...state, ready: 1 },
      });
      const saved = await deps.client.execute({
        sql: `UPDATE upload_jobs SET progress_json=?,processing_started_at=?,updated_at=?
 WHERE id=? AND status='processing' AND attempt_count=?`,
        args: [progress, stamp, stamp, job.id, fence],
      });
      if (saved.rowsAffected !== 1) {
        const latest = await getUploadJob(deps.client, job.id);
        if (latest?.status === "failed") await cleanupReadingStage(deps.storage, job, packs);
        await Promise.allSettled(written.map((key) => deps.storage.deleteObject("media", key)));
        return { status: "fenced_out", jobId: job.id };
      }
      return {
        status: "processing",
        jobId: job.id,
        bookId,
        processedCount,
        totalCount,
        nextCursor: processedCount,
      };
    }
    const { chapters, meta, sources } = manifest;
    const assets = state.assets.filter((asset) => asset !== null);
    mediaAssetId = assets[0]?.id ?? "";
    firstKey = assets[0]?.storageKey ?? "";
    const pendingCover = state.cover;
    const rendered = new Map<number, Map<string, StoredChapterImage>>();
    state.assets.forEach((asset, i) => {
      if (!asset) return;
      const images = rendered.get(asset.chapterIndex) ?? new Map<string, StoredChapterImage>();
      const image = {
        url: `/api/private/media/books/${encodeURIComponent(bookId)}/${asset.fileName}`,
        mediaRef: asset.fileName,
        width: asset.width,
        height: asset.height,
      };
      for (const src of sources[i]!.srcs) images.set(src, image);
      rendered.set(asset.chapterIndex, images);
    });
    // Bind the snapshot to the exact published HTML, after image conversion
    // and before opening the write transaction. Never put notes in result_json.
    const chapterMedia = new Map<number, SnapshotMedia[]>();
    for (const chapter of chapters) {
      const media: SnapshotMedia[] = [];
      chapter.html = rewriteImageSources(
        chapter.html,
        rendered.get(chapter.index) ?? new Map(),
        media,
      );
      chapterMedia.set(chapter.index, media);
    }
    const populate = epubSnapshotBuilder(chapters, chapterMedia);
    const snapshots = new Map<number, ReadingChapterSnapshot | null>();
    for (const chapter of chapters) {
      snapshots.set(
        chapter.index,
        buildReadingChapterSnapshot(
          chapter,
          meta.sourceFormat,
          chapterMedia.get(chapter.index)!,
          populate,
        ),
      );
    }

    const first = assets[0];
    const resultJson = JSON.stringify({
      mediaAssetId: first?.id ?? "",
      storageKey: first?.storageKey ?? "",
      mime,
      byteSize: 0,
      isBright: 0,
      fileName: "",
      chapters: chapters.length,
      ...meta,
    });

    const tx = await deps.client.transaction("write");
    try {
      const update = await tx.execute({
        sql: `UPDATE upload_jobs
                 SET status = 'committed', result_json = ?, error_message = NULL, updated_at = ?,progress_json=json_remove(progress_json,'$.ingest')
               WHERE id = ? AND status = 'processing' AND attempt_count = ?`,
        args: [resultJson, timestamp, job.id, fence],
      });
      if (update.rowsAffected !== 1) {
        await tx.rollback();
        await Promise.all(
          written.map((key) => deps.storage.deleteObject("media", key).catch(() => undefined)),
        );
        return { status: "fenced_out", jobId: job.id };
      }
      // Storage writes may take time; use the status and inventory under the write lock.
      const { unopened, bookSlug, hasChapters } = await loadImportableReadingBook(
        tx,
        bookId,
        guard,
      );
      if (hasChapters) await beginBookReset(tx, bookId);
      const previousAssets = await tx.execute({
        sql: "SELECT storage_key FROM media_assets WHERE owner_type = 'reading_book' AND owner_id = ?",
        args: [bookId],
      });
      previousStorageKeys = previousAssets.rows.map((row) => String(row.storage_key));

      // Retire every previous asset row, including legacy whole-package
      // originals that carried no chapter index.
      await tx.execute({
        sql: "DELETE FROM media_assets WHERE owner_type = 'reading_book' AND owner_id = ?",
        args: [bookId],
      });
      if (assets.length)
        await tx.execute({
          sql: `INSERT INTO media_assets
 (id,owner_type,owner_id,file_name,storage_key,mime_type,byte_size,sha256,scope,chapter_index,is_bright,status,uploaded_by_user_id,created_at,updated_at)
 SELECT json_extract(value,'$.id'),'reading_book',?,json_extract(value,'$.fileName'),json_extract(value,'$.storageKey'),'image/webp',
 json_extract(value,'$.byteSize'),json_extract(value,'$.sha256'),'published',json_extract(value,'$.chapterIndex'),json_extract(value,'$.isBright'),'active',?,?,?
 FROM json_each(?)`,
          args: [bookId, job.uploaderUserId, timestamp, timestamp, JSON.stringify(assets)],
        });
      if (pendingCover) {
        discardedCoverKey = await replaceReadingCoverInTransaction(tx, bookId, job.uploaderUserId, {
          ...pendingCover,
          source: "auto",
        });
      }
      const chapterIds = new Map<number, string>();
      for (let start = 0; start < chapters.length;) {
        const rows = [];
        let size = 0;
        while (start < chapters.length && size < 500000) {
          const chapter = chapters[start++]!;
          rows.push([
            randomUUID(),
            chapter.index,
            chapter.title,
            chapter.html,
            epubWordCount(chapter.html),
          ]);
          size += chapter.html.length;
        }
        const saved = await tx.execute({
          sql: `INSERT INTO reading_chapters(id,book_id,chapter_index,title,sanitized_html,word_count)
 SELECT json_extract(value,'$[0]'),?,json_extract(value,'$[1]'),json_extract(value,'$[2]'),json_extract(value,'$[3]'),json_extract(value,'$[4]')
 FROM json_each(?) WHERE 1
 ON CONFLICT(book_id,chapter_index) DO UPDATE SET title=excluded.title,sanitized_html=excluded.sanitized_html,word_count=excluded.word_count
 RETURNING id,chapter_index`,
          args: [bookId, JSON.stringify(rows)],
        });
        const updates = saved.rows.map((row) => {
          const index = Number(row["chapter_index"]);
          const id = String(row["id"]);
          chapterIds.set(index, id);
          return [id, snapshots.get(index) ?? null] as const;
        });
        await saveReadingSnapshotsInTransaction(tx, updates, timestamp);
      }
      await saveReadingBookMetaInTransaction(tx, bookId, job.uploaderUserId, meta);

      // Only a still-closed recruiting book with no enrollments has no reader
      // frontier to preserve when reattaching a legacy exact quote.
      if (unopened) await rebindUnopenedBookNotes(tx, bookId, chapters, chapterIds);

      const retiredSearchRows = `SELECT sd.rowid FROM search_documents sd
        JOIN reading_chapters ch ON ch.id = sd.entity_id
        WHERE sd.doc_type = 'book_chapter' AND ch.book_id = ? AND ch.chapter_index > ?`;
      for (const table of ["search_documents_fts", "search_documents"]) {
        await tx.execute({
          sql: `DELETE FROM ${table} WHERE rowid IN (${retiredSearchRows})`,
          args: [bookId, chapters.length],
        });
      }

      // Keep chapter notes and valid historical anchors at their original index.
      // In a never-opened book, a detached legacy excerpt without a usable span
      // still keeps its note row, but does not create an empty chapter entry.
      if (hasChapters) await retireReadingSnapshotsInTransaction(tx, bookId, chapters.length);
      await tx.execute({
        sql: `DELETE FROM reading_chapters WHERE book_id = ? AND chapter_index > ?
               AND NOT EXISTS (SELECT 1 FROM margin_bubbles m
                  WHERE m.target_type = 'book_chapter' AND m.target_id = reading_chapters.id
                    AND (? = 0 OR m.paragraph_index = ? OR m.char_offset_end > m.char_offset_start))`,
        args: [bookId, chapters.length, unopened ? 1 : 0, CHAPTER_NOTE_PARAGRAPH_INDEX],
      });
      await tx.execute({
        sql: "UPDATE reading_chapters SET sanitized_html = '', word_count = 0 WHERE book_id = ? AND chapter_index > ?",
        args: [bookId, chapters.length],
      });
      await indexImportedChapters(
        tx as unknown as Parameters<typeof indexImportedChapters>[0],
        bookId,
        chapters,
        chapterIds,
        timestamp,
      );
      await tx.execute({
        sql: "UPDATE reading_books SET total_chapters = ? WHERE id = ?",
        args: [chapters.length, bookId],
      });
      if (chapters.length > 0) {
        // Re-uploading a shorter edition must never strand enrolled readers past total_chapters,
        // which would otherwise make every subsequent progress sync fail with 400 invalid_input.
        await tx.execute({
          sql: `UPDATE reading_enrollments
                   SET last_chapter_index = ?
                 WHERE book_id = ? AND last_chapter_index > ?`,
          args: [chapters.length, bookId, chapters.length],
        });
      }
      if (hasChapters) await finishBookReset(tx, bookId, timestamp);
      await mergePendingTagsInTransaction(
        tx,
        [cacheTag.reading(bookSlug), cacheTag.readingIndex()],
        new Date(timestamp),
      );
      await tx.commit();
    } catch (error) {
      await tx.rollback().catch(() => undefined);
      throw error;
    }

    // The commit is the point of no return; the previous blobs are unlinked
    // best-effort so a storage hiccup cannot undo a successful re-upload.
    await Promise.all(
      previousStorageKeys.map((key) =>
        deps.storage.deleteObject("media", key).catch(() => undefined),
      ),
    );
    if (discardedCoverKey) {
      await deps.storage.deleteObject("media", discardedCoverKey).catch(() => undefined);
    }
  } catch (error) {
    await Promise.all(
      written.map((key) => deps.storage.deleteObject("media", key).catch(() => undefined)),
    );
    throw error;
  }

  await cleanupReadingStage(deps.storage, job, packs);
  return {
    status: "committed",
    jobId: job.id,
    fence,
    mediaAssetId,
    storageKey: firstKey,
  };
}

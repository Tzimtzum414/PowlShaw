import { resolveReadingBookMetas } from "./meta";
import { writeReadingChunk, expectedChunkCount } from "../uploads/reading-chunks";
import { discardReadingUpload } from "../uploads/reading-ingest";
import { randomUUID } from "node:crypto";
import {
  cacheTag,
  MEMBER_SUBMIT_CHUNK_BYTES,
  readingSubmitChunkInput,
  readingSubmitCompleteInput,
  readingSubmitInput,
  readingWithdrawInput,
  type MobileV3Request,
} from "@powlshaw/contracts";
import { withWriteTransaction } from "../auth/identity.ts";
import { hasGrant } from "../auth/management.ts";
import { enforceActionRateLimit } from "../auth/rate-limit.ts";
import type { SessionActor } from "../auth/session";
import { mergePendingTagsInTransaction } from "../cache/pending-tags.ts";
import type { LibsqlClient } from "../db/index.ts";
import type { StorageProvider } from "../storage/types";
import { createUploadJob } from "../uploads/jobs.ts";
import { getUploadJob } from "../uploads/lease.ts";
import { processUploadJob } from "../uploads/pipeline.ts";
import { beginBookRemoval, finishBookReset } from "./book-reset.ts";
import { readingPublicSql } from "./permissions.ts";

type Actor = Pick<SessionActor, "id" | "status">;
type Submission = MobileV3Request<"POST reading/submit">;
const expiresInSeconds = 15 * 60;

// The mobile transport requires operationId. Direct server callers don't need a receipt.
const submitFields = readingSubmitInput.partial({ operationId: true });
const completeFields = readingSubmitCompleteInput.partial({ operationId: true });
const withdrawFields = readingWithdrawInput.partial({ operationId: true });

const forbidden = { ok: false, code: "forbidden", status: 403 } as const;
const missing = { ok: false, code: "not_found", status: 404 } as const;
const invalid = { ok: false, code: "invalid_input", status: 400 } as const;
const conflict = { ok: false, code: "conflict", status: 409 } as const;

function memberSlug(title: string, bookId: string) {
  const prefix = title
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 64)
    .replace(/^-+|-+$/g, "");
  return `m-${prefix || "book-" + bookId.slice(0, 8)}-${bookId.slice(-6)}`;
}

async function presign(
  storage: StorageProvider,
  job: { jobId: string; stagingKey: string },
  bookId: string,
  slug: string,
  file: Pick<Submission, "byteLength" | "mimeType">,
) {
  const uploadUrl = await storage.signPutUrl("staging", job.stagingKey, {
    contentLength: file.byteLength,
    contentType: file.mimeType,
    expiresInSeconds,
  });
  return {
    ok: true,
    bookId,
    slug,
    jobId: job.jobId,
    uploadUrl,
    method: "PUT",
    headers: { "Content-Type": file.mimeType },
    expiresInSeconds,
    transport: "same_origin_chunked",
    chunkSizeBytes: MEMBER_SUBMIT_CHUNK_BYTES,
    totalChunks: expectedChunkCount(file.byteLength),
  } as const;
}

export async function submitMemberReadingBook(
  client: LibsqlClient,
  storage: StorageProvider,
  actor: Actor,
  input: unknown,
) {
  if (!actor?.id || actor.status !== "active") return forbidden;
  const parsed = submitFields.safeParse(input);
  if (!parsed.success) return invalid;
  const fields = parsed.data;
  const now = new Date();
  const limit = await enforceActionRateLimit(client, {
    actionType: "member_reading_submit",
    scopeKey: "member_reading_submit:" + actor.id,
    limit: 3,
    windowMs: 24 * 60 * 60 * 1000,
    now,
  });
  if (!limit.allowed)
    return {
      ok: false,
      code: "rate_limited",
      status: 429,
      retryAfterSeconds: limit.retryAfterSeconds,
    } as const;

  const bookId = randomUUID();
  const slug = memberSlug(fields.title, bookId);
  const stamp = now.toISOString();
  return withWriteTransaction(client, async (tx) => {
    await tx.execute({
      sql: `INSERT INTO reading_books
              (id, slug, title, book_author, intro_markdown, schedule_weeks_json, status,
               access_mode, copyright_basis, copyright_note, total_chapters, uploaded_by_id, created_at)
            VALUES (?, ?, ?, ?, ?, '[]', ?, 'enrolled_only', ?, '', 0, ?, ?)`,
      args: [
        bookId,
        slug,
        fields.title,
        fields.bookAuthor,
        fields.introMarkdown ?? "",
        fields.status,
        fields.copyrightBasis,
        actor.id,
        stamp,
      ],
    });
    await tx.execute({
      sql: `INSERT INTO reading_enrollments
              (id, book_id, user_id, author_id, last_chapter_index, last_scroll_paragraph,
               current_chapter_index, current_scroll_paragraph, current_scroll_ratio, last_read_at,
               completed_chapters_json, spoiler_lock_enabled, enrolled_at, updated_at)
            VALUES (?, ?, ?, NULL, 1, 0, 1, 0, 0, '', '[]', 0, ?, ?)`,
      args: [randomUUID(), bookId, actor.id, stamp, stamp],
    });
    const job = await createUploadJob(tx, {
      uploaderUserId: actor.id,
      purpose: "reading_book",
      targetEntityId: bookId,
      expectedMime: fields.mimeType,
      declaredBytes: fields.byteLength,
      progressJson: JSON.stringify({
        readingGuard: { expectedBookSlug: slug, allowOverwrite: false },
      }),
      now,
    });
    return presign(storage, job, bookId, slug, fields);
  });
}

// A receipt stores only references. Never persist a signed PUT URL or replay one after withdrawal.
export async function renewMemberReadingUpload(
  client: LibsqlClient,
  storage: StorageProvider,
  actor: Actor,
  input: Submission,
  jobId: string,
) {
  if (!actor?.id || actor.status !== "active") return forbidden;
  const result = await client.execute({
    sql: `SELECT b.id, b.slug, j.staging_key FROM upload_jobs j
            JOIN reading_books b ON b.id = j.target_entity_id
           WHERE j.id = ? AND j.uploader_user_id = ? AND j.purpose = 'reading_book'
             AND j.status = 'pending_upload' AND j.expires_at > ?
             AND b.uploaded_by_id = ? AND b.total_chapters = 0 AND ${readingPublicSql()}
             AND NOT EXISTS (SELECT 1 FROM reading_chapters c WHERE c.book_id = b.id)`,
    args: [jobId, actor.id, new Date().toISOString(), actor.id],
  });
  const row = result.rows[0];
  if (!row) return conflict;
  return presign(
    storage,
    { jobId, stagingKey: String(row["staging_key"]) },
    String(row["id"]),
    String(row["slug"]),
    input,
  );
}

/**
 * China domestic no-VPN direct-connect chunk upload.
 * Accepts raw binary chunks (<= 2 MiB, safely under Vercel Hobby 4.5 MiB body limit)
 * and persists idempotent staging part objects (`<stagingKey>.part.NNN`) in R2.
 */
export async function uploadMemberReadingChunk(
  client: LibsqlClient,
  storage: StorageProvider,
  actor: Actor,
  input: unknown,
) {
  if (!actor?.id || actor.status !== "active") return forbidden;
  const parsed = readingSubmitChunkInput.safeParse(input);
  if (!parsed.success) return invalid;
  const { bookId, jobId, chunkIndex, totalChunks } = parsed.data;
  if (chunkIndex >= totalChunks) return invalid;

  const job = await getUploadJob(client, jobId);
  if (
    !job ||
    job.uploaderUserId !== actor.id ||
    job.purpose !== "reading_book" ||
    job.targetEntityId !== bookId
  )
    return missing;
  if (job.status !== "pending_upload") return conflict;
  if (!(Date.parse(job.expiresAt) > Date.now())) {
    return { ok: false, code: "upload_expired", status: 410 } as const;
  }

  const book = await findBook(client, bookId);
  if (!book) return missing;
  if (book["uploaded_by_id"] !== actor.id && !(await hasGrant(client, actor.id, "reading")))
    return forbidden;
  if (Number(book["total_chapters"]) !== 0 || Number(book["has_chapters"]) !== 0) return conflict;
  return writeReadingChunk(storage, job, parsed.data);
}

async function findBook(client: Pick<LibsqlClient, "execute">, bookId: string) {
  const result = await client.execute({
    sql: `SELECT b.slug, b.total_chapters, b.uploaded_by_id,
                 EXISTS (SELECT 1 FROM reading_chapters c WHERE c.book_id = b.id) AS has_chapters
            FROM reading_books b WHERE b.id = ? AND ${readingPublicSql()}`,
    args: [bookId],
  });
  return result.rows[0];
}

async function softDelete(
  tx: Pick<LibsqlClient, "execute">,
  bookId: string,
  slug: string,
  unfinishedOnly: boolean,
) {
  const now = new Date();
  if (!unfinishedOnly) await beginBookRemoval(tx, bookId);
  const result = await tx.execute({
    sql: `UPDATE reading_books AS b SET deleted_at = ?, deleted_from_status = status
           WHERE b.id = ? AND b.slug = ? AND ${readingPublicSql()}
             ${
               unfinishedOnly
                 ? `AND b.total_chapters = 0
               AND NOT EXISTS (SELECT 1 FROM reading_chapters c WHERE c.book_id = b.id)`
                 : ""
             }`,
    args: [now.toISOString(), bookId, slug],
  });
  if (result.rowsAffected !== 1) {
    if (unfinishedOnly) return missing;
    throw new Error("Reading book changed during withdrawal");
  }
  if (!unfinishedOnly) await finishBookReset(tx, bookId, now.toISOString());
  await mergePendingTagsInTransaction(
    tx,
    [cacheTag.reading(slug), cacheTag.readingIndex(), cacheTag.searchFacets()],
    now,
  );
  return { ok: true, bookId, slug, withdrawn: true } as const;
}

export async function completeMemberReadingSubmit(
  client: LibsqlClient,
  storage: StorageProvider,
  actor: Actor,
  input: unknown,
) {
  if (!actor?.id || actor.status !== "active") return forbidden;
  const parsed = completeFields.safeParse(input);
  if (!parsed.success) return invalid;
  const { bookId, jobId, totalChunks, fileSha256 } = parsed.data;
  const job = await getUploadJob(client, jobId);
  if (
    !job ||
    job.uploaderUserId !== actor.id ||
    job.purpose !== "reading_book" ||
    job.targetEntityId !== bookId
  )
    return missing;
  const book = await findBook(client, bookId);
  if (!book) return missing;
  if (book["uploaded_by_id"] !== actor.id && !(await hasGrant(client, actor.id, "reading")))
    return forbidden;
  if (Number(book["total_chapters"]) !== 0 || Number(book["has_chapters"]) !== 0) return conflict;

  const outcome = await processUploadJob(jobId, {
    client,
    storage,
    totalChunks,
    fileSha256,
    cursor: parsed.data.cursor,
  });
  if (outcome.status === "incomplete")
    return { ok: false, code: outcome.error, status: 400 } as const;
  if (outcome.status === "processing") return { ok: true, ...outcome } as const;
  if (outcome.status === "failed") {
    // A competing job may have finished between processing and cleanup.
    await withWriteTransaction(client, (tx) => softDelete(tx, bookId, String(book["slug"]), true));
    return { ok: false, code: "upload_failed", status: 422 } as const;
  }
  if (outcome.status !== "committed") return conflict;
  const committed = await readCommittedMemberBook(client, actor, { bookId, jobId });
  return committed ? ({ ok: true, ...committed } as const) : missing;
}

// A completion retry can recover the result even if the connection dropped during commit.
export async function readCommittedMemberBook(
  client: LibsqlClient,
  actor: Actor,
  { bookId, jobId }: { bookId: string; jobId: string },
) {
  if (!actor?.id || actor.status !== "active") return null;
  const result = await client.execute({
    sql: `SELECT b.slug, b.title, b.book_author, b.status, b.total_chapters, b.uploaded_by_id
            FROM reading_books b JOIN upload_jobs j ON j.target_entity_id = b.id
           WHERE b.id = ? AND j.id = ? AND j.uploader_user_id = ?
             AND j.purpose = 'reading_book' AND j.status = 'committed'
             AND b.total_chapters > 0 AND ${readingPublicSql()}`,
    args: [bookId, jobId, actor.id],
  });
  const committed = result.rows[0];
  if (!committed) return null;
  if (committed["uploaded_by_id"] !== actor.id && !(await hasGrant(client, actor.id, "reading")))
    return null;
  return {
    bookId,
    ...(await resolveReadingBookMetas(client, [bookId])).get(bookId),
    slug: String(committed["slug"]),
    title: String(committed["title"]),
    bookAuthor: String(committed["book_author"]),
    status: String(committed["status"]),
    totalChapters: Number(committed["total_chapters"]),
  } as const;
}

export async function withdrawMemberReadingBook(
  client: LibsqlClient,
  actor: Actor,
  input: unknown,
  storage?: StorageProvider,
  afterCommit?: Array<() => Promise<void>>,
) {
  if (!actor?.id || actor.status !== "active") return forbidden;
  const parsed = withdrawFields.safeParse(input);
  if (!parsed.success) return invalid;
  const { bookId } = parsed.data;
  let pendingJobs: Array<{
    stagingKey: string;
    declaredBytes: number;
    progressJson: string | null;
  }> = [];
  const outcome = await withWriteTransaction(client, async (tx) => {
    const book = await findBook(tx, bookId);
    if (!book) return missing;
    if (book["uploaded_by_id"] !== actor.id && !(await hasGrant(tx, actor.id, "reading")))
      return forbidden;
    if (storage) {
      const jobs = await tx.execute({
        sql: `SELECT staging_key, declared_bytes,progress_json FROM upload_jobs
               WHERE target_entity_id = ? AND purpose = 'reading_book' AND status IN ('pending_upload','processing')`,
        args: [bookId],
      });
      pendingJobs = jobs.rows.map((r) => ({
        stagingKey: String(r["staging_key"]),
        progressJson: typeof r["progress_json"] === "string" ? r["progress_json"] : null,
        declaredBytes: Number(r["declared_bytes"] ?? 0),
      }));
      await tx.execute({
        sql: `UPDATE upload_jobs SET status = 'failed', updated_at = ?
               WHERE target_entity_id = ? AND purpose = 'reading_book' AND status IN ('pending_upload','processing')`,
        args: [new Date().toISOString(), bookId],
      });
    }
    return softDelete(tx, bookId, String(book["slug"]), false);
  });
  if (storage && outcome.ok && pendingJobs.length > 0) {
    const cleanup = async () => {
      await Promise.allSettled(pendingJobs.map((j) => discardReadingUpload(storage, j)));
    };
    if (afterCommit) afterCommit.push(cleanup);
    else await cleanup();
  }
  return outcome;
}

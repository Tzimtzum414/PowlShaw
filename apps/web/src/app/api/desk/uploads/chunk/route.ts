import { readBytes } from "../../../../../server/http/request-body";
import { MEMBER_SUBMIT_CHUNK_BYTES } from "@powlshaw/contracts";
import { getDatabase } from "../../../../../server/db";
import { resolveActor as getSession } from "../../../../../server/auth/session";
import { privateJson } from "../../../../../server/http/private-response";
import { getStorageProvider } from "../../../../../server/storage";
import { authorizeUploadTarget } from "../../../../../server/uploads/authorize";
import { getUploadJob } from "../../../../../server/uploads/lease";
import { writeReadingChunk } from "../../../../../server/uploads/reading-chunks";

export async function POST(request: Request) {
  const params = new URL(request.url).searchParams;
  const jobId = params.get("jobId") ?? "";
  if (!jobId || jobId.length > 128) return privateJson({ error: "invalid_input" }, 400);
  const { client } = await getDatabase();
  const actor = await getSession(client, request);
  if (!actor) return privateJson({ error: "unauthorized" }, 401);
  const job = await getUploadJob(client, jobId);
  if (
    !job ||
    job.purpose !== "reading_book" ||
    !job.targetEntityId ||
    job.uploaderUserId !== actor.id
  )
    return privateJson({ error: "not_found" }, 404);
  const access = await authorizeUploadTarget(client, actor, "reading_book", job.targetEntityId);
  if (!access.ok) return privateJson({ error: access.reason }, 403);
  if (job.status !== "pending_upload") return privateJson({ error: "conflict" }, 409);
  if (!(Date.parse(job.expiresAt) > Date.now()))
    return privateJson({ error: "upload_expired" }, 410);
  const bytes = await readBytes(request, MEMBER_SUBMIT_CHUNK_BYTES).catch(() => null);
  if (!bytes) return privateJson({ error: "payload_too_large" }, 413);
  const result = await writeReadingChunk(getStorageProvider(), job, {
    jobId,
    bookId: params.get("bookId") ?? job.targetEntityId,
    chunkIndex: Number(params.get("chunkIndex") ?? -1),
    totalChunks: Number(params.get("totalChunks")),
    chunkSha256: params.get("chunkSha256"),
    bytes,
  });
  return result.ok ? privateJson(result) : privateJson({ error: result.code }, result.status);
}

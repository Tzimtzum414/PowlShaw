import { readJson } from "../../../../../server/http/request-body";
import { after } from "next/server";
import { drainPendingTagQueue } from "../../../../../server/cache/drain";
import { getDatabase } from "../../../../../server/db";
import { privateJson } from "../../../../../server/http/private-response";
import { resolveActor } from "../../../../../server/auth/session";
import { getStorageProvider } from "../../../../../server/storage";
import { authorizeUploadTarget } from "../../../../../server/uploads/authorize";
import { getUploadJob } from "../../../../../server/uploads/lease";
import { processUploadJob } from "../../../../../server/uploads/pipeline";

/** Reading imports run one bounded step per request. Other jobs retain background processing. */
export async function POST(request: Request): Promise<Response> {
  const handle = await getDatabase();
  const actor = await resolveActor(handle.client, request);
  if (!actor) return privateJson({ error: "unauthorized" }, 401);

  let body: Record<string, unknown>;
  try {
    body = (await readJson(request)) as Record<string, unknown>;
  } catch {
    return privateJson({ error: "invalid_json" }, 400);
  }
  const jobId = typeof body?.["jobId"] === "string" ? body["jobId"] : "";
  if (!jobId || jobId.length > 128) return privateJson({ error: "invalid_request" }, 400);

  const job = await getUploadJob(handle.client, jobId);
  if (!job) return privateJson({ error: "not_found" }, 404);
  if (job.uploaderUserId !== actor.id && actor.role !== "admin") {
    return privateJson({ error: "forbidden" }, 403);
  }
  if (job.status === "committed" && job.purpose === "reading_book")
    return privateJson({ jobId, status: job.status });
  if (job.status === "committed" || job.status === "failed") {
    return privateJson({ error: "already_terminal", status: job.status }, 409);
  }
  // Re-check at commit time: authorisation may have changed since presign.
  const authorization = await authorizeUploadTarget(
    handle.client,
    actor,
    job.purpose as Parameters<typeof authorizeUploadTarget>[2],
    job.targetEntityId,
  );
  if (!authorization.ok) {
    const status =
      authorization.reason === "target_required"
        ? 400
        : authorization.reason === "target_not_found"
          ? 404
          : 403;
    return privateJson({ error: authorization.reason }, status);
  }

  const storage = getStorageProvider();
  if (job.purpose === "reading_book") {
    const totalChunks = body["totalChunks"],
      cursor = body["cursor"];
    if (
      (totalChunks !== undefined &&
        (!Number.isSafeInteger(totalChunks) ||
          Number(totalChunks) < 1 ||
          Number(totalChunks) > 50)) ||
      (cursor !== undefined && (!Number.isSafeInteger(cursor) || Number(cursor) < 0))
    )
      return privateJson({ error: "invalid_request" }, 400);
    const result = await processUploadJob(jobId, {
      client: handle.client,
      storage,
      totalChunks: totalChunks as number | undefined,
      cursor: cursor as number | undefined,
    });
    if (result.status === "committed") {
      after(async () => {
        await drainPendingTagQueue();
      });
      return privateJson({ jobId, status: result.status });
    }
    if (result.status === "processing") return privateJson(result, 202);
    if (result.status === "incomplete") return privateJson(result, 400);
    if (result.status === "failed") return privateJson(result, 422);
    return privateJson({ error: "busy" }, 409);
  }
  const run = async (): Promise<void> => {
    await processUploadJob(jobId, { client: handle.client, storage });
  };
  try {
    after(run);
  } catch {
    void run();
  }
  return privateJson({ jobId, status: "processing" }, 202);
}

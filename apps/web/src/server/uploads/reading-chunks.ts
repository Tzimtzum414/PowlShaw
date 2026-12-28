import { createHash } from "node:crypto";
import { MEMBER_SUBMIT_CHUNK_BYTES, readingSubmitChunkInput } from "@powlshaw/contracts";
import type { StorageProvider } from "../storage/types";
import type { UploadJobRow } from "./lease";

const MAX_CHUNKS = 50;
export const expectedChunkCount = (size: number) => Math.ceil(size / MEMBER_SUBMIT_CHUNK_BYTES);
const partKey = (key: string, i: number) => key + ".part." + String(i).padStart(3, "0");
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
type Source = Pick<UploadJobRow, "declaredBytes" | "stagingKey">;

export async function writeReadingChunk(
  storage: StorageProvider,
  job: UploadJobRow,
  input: unknown,
) {
  const parsed = readingSubmitChunkInput.safeParse(input);
  const invalid = { ok: false, code: "invalid_input", status: 400 } as const;
  if (!parsed.success) return invalid;
  const { chunkIndex, totalChunks, chunkSha256, bytes, jobId, bookId } = parsed.data;
  if (
    job.purpose !== "reading_book" ||
    job.id !== jobId ||
    job.targetEntityId !== bookId ||
    job.status !== "pending_upload" ||
    totalChunks !== expectedChunkCount(job.declaredBytes) ||
    chunkIndex >= totalChunks ||
    bytes.length !==
      Math.min(
        MEMBER_SUBMIT_CHUNK_BYTES,
        job.declaredBytes - chunkIndex * MEMBER_SUBMIT_CHUNK_BYTES,
      )
  )
    return invalid;
  if (hash(bytes) !== chunkSha256)
    return { ok: false, code: "checksum_mismatch", status: 400 } as const;
  const key = partKey(job.stagingKey, chunkIndex);
  if (await storage.headObject("staging", key)) {
    const prior = await storage.getObject("staging", key);
    if (!prior || hash(prior) !== chunkSha256)
      return { ok: false, code: "conflict", status: 409 } as const;
  } else
    await storage.putObject("staging", key, bytes, {
      contentType: "application/octet-stream",
      contentLength: bytes.length,
    });
  return { ok: true, jobId, chunkIndex, receivedBytes: bytes.length, sha256: chunkSha256 } as const;
}

export async function readReadingSource(
  storage: StorageProvider,
  job: Source,
  totalChunks?: number,
  fileSha256?: string,
) {
  const count = expectedChunkCount(job.declaredBytes);
  const incomplete = { ok: false, code: "chunks_incomplete", status: 400 } as const;
  if (count > MAX_CHUNKS || count < 1 || (totalChunks !== undefined && totalChunks !== count))
    return incomplete;
  let bytes: Uint8Array;
  if ((await storage.headObject("staging", job.stagingKey))?.byteSize === job.declaredBytes) {
    const direct = await storage.getObject("staging", job.stagingKey);
    if (!direct || direct.length !== job.declaredBytes) return incomplete;
    bytes = direct;
  } else {
    bytes = new Uint8Array(job.declaredBytes);
    for (let i = 0; i < count; i += 3) {
      const parts = await Promise.all(
        Array.from({ length: Math.min(count - i, 3) }, (_, j) =>
          storage.getObject("staging", partKey(job.stagingKey, i + j)),
        ),
      );
      for (const [j, part] of parts.entries()) {
        const offset = (i + j) * MEMBER_SUBMIT_CHUNK_BYTES;
        if (!part || part.length !== Math.min(bytes.length - offset, MEMBER_SUBMIT_CHUNK_BYTES))
          return incomplete;
        bytes.set(part, offset);
      }
    }
  }
  if (fileSha256 && hash(bytes) !== fileSha256)
    return { ok: false, code: "checksum_mismatch", status: 400 } as const;
  return { ok: true, bytes } as const;
}

export async function cleanupReadingStage(
  storage: StorageProvider,
  job: Source,
  packCount = 0,
  strict = false,
) {
  const keys = [job.stagingKey, job.stagingKey + ".manifest.json"];
  for (let i = 0; i < Math.min(MAX_CHUNKS, expectedChunkCount(job.declaredBytes)); i++)
    keys.push(partKey(job.stagingKey, i));
  for (let i = 0; i < Math.min(packCount, 2000); i++) keys.push(packKey(job.stagingKey, i));
  for (let i = 0; i < keys.length; i += 10) {
    const results = await Promise.allSettled(
      keys.slice(i, i + 10).map((key) => storage.deleteObject("staging", key)),
    );
    if (strict) for (const result of results) if (result.status === "rejected") throw result.reason;
  }
}
export const packKey = (key: string, index: number) => key + ".images." + index;

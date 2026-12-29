/** Reject a large declaration immediately, but enforce the budget on actual bytes too. */
export class PayloadTooLarge extends Error {}

export const MOBILE_BODY_BYTES = 5 * 1024 * 1024 + 16 * 1024;
const DEFAULT_JSON_BYTES = 256 * 1024;

export async function readBytes(request: Request, limit: number): Promise<Uint8Array<ArrayBuffer>> {
  if (Number(request.headers.get("content-length")) > limit) {
    void request.body?.cancel().catch(() => undefined);
    throw new PayloadTooLarge();
  }
  const reader = request.body?.getReader();
  let bytes = new Uint8Array(0);
  if (!reader) return bytes;
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return bytes.subarray(0, size);
      const next = size + value.byteLength;
      if (next > limit) {
        void reader.cancel().catch(() => undefined);
        throw new PayloadTooLarge();
      }
      // Bound allocation even for many tiny chunks or a small view on a large buffer.
      if (next > bytes.length) {
        const grown = new Uint8Array(Math.min(limit, Math.max(next, bytes.length * 2)));
        grown.set(bytes);
        bytes = grown;
      }
      bytes.set(value, size);
      size = next;
    }
  } finally {
    reader.releaseLock();
  }
}

export async function readText(request: Request, limit = DEFAULT_JSON_BYTES) {
  return new TextDecoder("utf-8", { fatal: true }).decode(await readBytes(request, limit));
}

export async function readJson(request: Request, limit = DEFAULT_JSON_BYTES): Promise<unknown> {
  return JSON.parse(await readText(request, limit));
}

export async function readForm(request: Request, limit: number) {
  const bytes = await readBytes(request, limit);
  return new Response(bytes, {
    headers: { "content-type": request.headers.get("content-type") ?? "" },
  }).formData();
}

// Legacy reading clients omit the version header. Sniff and validate the same
// parsed body without teeing a stream or keeping a second copy of the upload.
const mobileInputs = new WeakMap<Request, Promise<unknown>>();
export function readMobileJson(request: Request) {
  let pending = mobileInputs.get(request);
  if (!pending) {
    pending = readJson(request, MOBILE_BODY_BYTES);
    mobileInputs.set(request, pending);
  }
  return pending;
}

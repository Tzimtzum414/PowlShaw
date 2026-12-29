import { burstLimit } from "../../../../../../server/http/burst";
import {
  exchangeOneDriveOAuthToken,
  OneDriveOAuthError,
  oneDriveOAuthFailure,
  oneDriveOAuthHeaders,
} from "../../../../../../server/mobile/onedrive-oauth";

const limitExchange = burstLimit(30);
const MAX_GRANT_BYTES = 16 * 1024;

async function readGrant(request: Request): Promise<unknown> {
  const reader = request.body?.getReader();
  if (!reader) throw new OneDriveOAuthError("invalid_input");
  const bytes = new Uint8Array(MAX_GRANT_BYTES);
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > bytes.length - size) {
        void reader.cancel().catch(() => undefined);
        throw new OneDriveOAuthError("payload_too_large");
      }
      bytes.set(value, size);
      size += value.byteLength;
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)));
  } catch (error) {
    if (error instanceof OneDriveOAuthError) throw error;
    throw new OneDriveOAuthError("invalid_input");
  } finally {
    reader.releaseLock();
  }
}

export async function POST(request: Request): Promise<Response> {
  if (request.headers.has("cookie") && request.headers.has("authorization"))
    return oneDriveOAuthFailure("unauthorized");
  const retry = limitExchange(request.headers);
  if (retry) return oneDriveOAuthFailure("rate_limited", retry);
  // No site session is involved. The proxy handles browser origins.
  try {
    const input = await readGrant(request);
    // Native v3 already reads Graph /me in its mandatory connection check.
    const includeProfile = !request.headers.get("user-agent")?.startsWith("PowlShawClient/3.");
    const { accessToken, refreshToken, expiresIn, accountEmail, accountName } =
      await exchangeOneDriveOAuthToken(input, fetch, { includeProfile });
    return Response.json(
      {
        version: "v3",
        ok: true,
        data: { accessToken, refreshToken, expiresIn, accountEmail, accountName },
      },
      { headers: oneDriveOAuthHeaders() },
    );
  } catch (error) {
    return error instanceof OneDriveOAuthError
      ? oneDriveOAuthFailure(error.code, error.retryAfterSec)
      : oneDriveOAuthFailure("onedrive_unavailable");
  }
}

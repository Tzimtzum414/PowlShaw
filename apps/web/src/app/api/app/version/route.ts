import { createHash } from "node:crypto";
import { connection, NextResponse } from "next/server";
import { fetchLatestAppRelease, type AppVersionPayload } from "../../../../lib/server/app-release";

export type { AppVersionPayload };

function matchesIfNoneMatch(header: string | null | undefined, etag: string): boolean {
  if (!header) return false;
  // A wildcard applies to the whole header. A quoted opaque tag can itself contain ",*,".
  if (header.trim() === "*") return true;
  const strong = etag.slice(2);
  return header.split(",").some((candidate) => {
    const tag = candidate.trim();
    return tag === etag || tag === strong;
  });
}

export async function GET(request?: Request): Promise<Response> {
  await connection();
  let fresh = false;
  if (request?.url) {
    try {
      const searchParams = new URL(request.url).searchParams;
      fresh = searchParams.get("refresh") === "1" || searchParams.get("fresh") === "1";
    } catch {
      fresh = false;
    }
  }
  const payload = await fetchLatestAppRelease(fresh, { publicRefresh: fresh });
  const json = JSON.stringify(payload);
  const digest = createHash("sha256").update(json).digest("hex").slice(0, 16);
  const etag = `W/"${digest}"`;
  const notModified = !fresh && matchesIfNoneMatch(request?.headers.get("if-none-match"), etag);
  return new NextResponse(notModified ? null : json, {
    status: notModified ? 304 : 200,
    headers: {
      etag,
      "content-type": "application/json",
      "cache-control":
        fresh || payload.source === "fallback"
          ? "no-store, max-age=0"
          : "public, max-age=120, s-maxage=600, stale-while-revalidate=3600",
    },
  });
}

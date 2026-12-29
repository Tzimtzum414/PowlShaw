import { burstLimit } from "../../../server/http/burst";
import { NextResponse } from "next/server";
import { checkHealthFromSingleton, type HealthReport } from "../../../server/health";
import { applyPrivateNoStore } from "../../../server/proxy/internal-signature";

/**
 * Health probes are operational data, not a public cache entry: a stale `ok`
 * served from an edge cache would hide an outage. The response body carries only
 * fixed check names and states — never an exception message, which can expose
 * connection strings or internal file paths.
 */
function healthHeaders(): Headers {
  const headers = applyPrivateNoStore(new Headers());
  headers.set("content-type", "application/json");
  return headers;
}

export function healthResponse(report: HealthReport): NextResponse {
  return new NextResponse(JSON.stringify(report), {
    status: report.status === "ok" ? 200 : 503,
    headers: healthHeaders(),
  });
}

const limitHealth = burstLimit(60);
export async function GET(request?: Request): Promise<NextResponse> {
  const retry = limitHealth(request?.headers ?? new Headers());
  if (retry) {
    const headers = healthHeaders();
    headers.set("retry-after", String(retry));
    return NextResponse.json({ error: "rate_limited" }, { status: 429, headers });
  }
  try {
    const report = await checkHealthFromSingleton();
    return healthResponse(report);
  } catch {
    const report: HealthReport = {
      status: "degraded",
      checks: { database: "failed", foreignKeys: "failed", segmenter: "failed" },
      checkedAt: new Date().toISOString(),
    };
    return healthResponse(report);
  }
}

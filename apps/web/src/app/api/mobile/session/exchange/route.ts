import { burstLimit } from "../../../../../server/http/burst";
import { readJson } from "../../../../../server/http/request-body";
import { getDatabase } from "../../../../../server/db";
import { exchangeCode, invalidInput, unauthorized } from "../../../../../server/mobile/session";
import { privateJson } from "../../../../../server/http/private-response";

const limitExchange = burstLimit(20);
export async function POST(request: Request) {
  if (request.headers.has("authorization") || request.headers.has("cookie")) return unauthorized();
  const body = await readJson(request, 16 * 1024).catch(() => null);
  if (
    !body ||
    typeof body !== "object" ||
    !("code" in body) ||
    typeof body.code !== "string" ||
    !/^[A-Za-z0-9_-]{43}$/.test(body.code)
  )
    return invalidInput();
  const retry = limitExchange(request.headers);
  if (retry) return privateJson({ error: "rate_limited" }, 429, { "retry-after": String(retry) });
  const { client } = await getDatabase();
  const session = await exchangeCode(client, body.code);
  return session ? privateJson(session) : unauthorized();
}

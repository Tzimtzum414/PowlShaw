import { readJson, PayloadTooLarge } from "../http/request-body";
import { unstable_rethrow } from "next/navigation";
import { connection } from "next/server";
import type { BoxQuery } from "@powlshaw/contracts";
import { getDatabase, type LibsqlClient } from "../db";
import { loadAskboxPage } from "../askbox/page";
import { runAskboxAction } from "../askbox/actions";
import { listAskboxWorksByScope } from "../askbox/targets";
import { mobileGzipPrivateJson, mobileJson } from "./anthology";
import { withDevice } from "./session";

function fail(status: number, code: string) {
  return mobileJson(
    {
      version: "v3",
      ok: false,
      error: { code, message: code, retryable: status === 429 || status >= 500 },
    },
    status,
  );
}

function optionalParam(params: URLSearchParams, key: string, maxLen = 200): string | undefined {
  const raw = params.get(key)?.trim();
  if (!raw) return undefined;
  return raw.slice(0, maxLen);
}

function optionalPositiveInt(params: URLSearchParams, key: string): number | undefined {
  const raw = params.get(key);
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 1 && n <= 100000 ? n : undefined;
}

function parseBoxQuery(request: Request): BoxQuery {
  const params = new URL(request.url).searchParams;
  const tabRaw = params.get("tab");
  const tab =
    tabRaw === "public" || tabRaw === "received" || tabRaw === "sent" ? tabRaw : undefined;
  const filterRaw = params.get("filter");
  const filter =
    filterRaw === "pending" ||
    filterRaw === "answered" ||
    filterRaw === "archived" ||
    filterRaw === "all"
      ? filterRaw
      : undefined;
  const modeRaw = params.get("mode");
  const mode = modeRaw === "work" || modeRaw === "person" ? modeRaw : undefined;
  const hasQ = params.has("q");
  return {
    tab,
    filter,
    mode,
    work: optionalParam(params, "work"),
    event: optionalParam(params, "event"),
    profile: optionalParam(params, "profile"),
    ref: optionalParam(params, "ref"),
    item: optionalParam(params, "item"),
    q: hasQ ? (params.get("q") ?? "").slice(0, 120) : undefined,
    page: optionalPositiveInt(params, "page"),
    searchPage: optionalPositiveInt(params, "searchPage"),
  };
}

async function withOptionalDevice(
  request: Request,
  handle: (db: LibsqlClient, userId: string | null) => Promise<Response>,
): Promise<Response> {
  if ("nextUrl" in request) await connection();
  try {
    if (!request.headers.has("authorization")) {
      const db = (await getDatabase()).client;
      return await handle(db, null);
    }
    const response = await withDevice(request, (db, userId) => handle(db, userId));
    return response.status === 401 ? fail(401, "unauthorized") : response;
  } catch (error) {
    unstable_rethrow(error);
    console.error("mobile_askbox", error instanceof Error ? error.name : "error");
    return fail(500, "internal_error");
  }
}

export async function askboxPageV3(request: Request): Promise<Response> {
  if (request.headers.has("authorization") && request.headers.has("cookie"))
    return fail(401, "unauthorized");
  if (request.url.length > 8192) return fail(400, "invalid_input");
  const query = parseBoxQuery(request);
  if ((query.tab === "received" || query.tab === "sent") && !request.headers.has("authorization"))
    return fail(401, "unauthorized");
  return withOptionalDevice(request, async (db, userId) => {
    if ((query.tab === "received" || query.tab === "sent") && !userId) {
      return fail(401, "unauthorized");
    }
    const data = await loadAskboxPage(db, userId, query);
    return mobileGzipPrivateJson({ version: "v3", ok: true, data }, request);
  });
}

export async function askboxWorksV3(request: Request): Promise<Response> {
  if (request.headers.has("cookie") && request.headers.has("authorization")) {
    return fail(401, "unauthorized");
  }
  const params = new URL(request.url).searchParams;
  const scope = params.get("scope")?.trim() ?? "";
  const eventSlug = params.get("event")?.trim() ?? "";
  if (scope !== "event" && scope !== "standalone") {
    return fail(400, "invalid_input");
  }
  if (scope === "event" && (!eventSlug || eventSlug.length > 200)) {
    return fail(400, "invalid_input");
  }
  return withOptionalDevice(request, async (db, userId) => {
    const works = await listAskboxWorksByScope(
      db,
      userId,
      scope === "event" ? { kind: "event", eventSlug } : { kind: "standalone" },
    );
    return mobileGzipPrivateJson({ version: "v3", ok: true, data: { works } }, request);
  });
}

export async function askboxActionV3(request: Request): Promise<Response> {
  if ("nextUrl" in request) await connection();
  try {
    const response = await withDevice(request, async (db, userId) => {
      let body: unknown;
      try {
        body = await readJson(request);
      } catch (error) {
        if (error instanceof PayloadTooLarge) return fail(413, "payload_too_large");
        return fail(400, "invalid_input");
      }
      const result = await runAskboxAction(db, userId, body);
      if (!result.ok) {
        const status =
          result.code === "unauthorized"
            ? 401
            : result.code === "forbidden"
              ? 403
              : result.code === "conflict" || result.code === "changed"
                ? 409
                : result.code === "rate_limited"
                  ? 429
                  : result.code === "unavailable"
                    ? 404
                    : 400;
        return fail(status, result.code);
      }
      return mobileJson({ version: "v3", ok: true, data: result });
    });
    return response.status === 401 ? fail(401, "unauthorized") : response;
  } catch (error) {
    unstable_rethrow(error);
    console.error("mobile_askbox_action", error instanceof Error ? error.name : "error");
    return fail(500, "internal_error");
  }
}

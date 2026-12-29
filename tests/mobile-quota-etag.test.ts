import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  matchesWeakEtag,
  mobileJson,
  mobilePrivateConditionalJson,
  mobilePublicJson,
} from "../apps/web/src/server/mobile/anthology";

const payload = { title: "\u5171\u8bfb", revision: 1 };
const vary = "Authorization, Cookie, Accept-Encoding";

function request(method: string, tag?: string): Request {
  const headers = new Headers();
  if (tag !== undefined) headers.set("If-None-Match", tag);
  return new Request("https://mobile.invalid/", { method, headers });
}

function expectPrivate(response: Response): void {
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  expect(response.headers.get("Vary")).toBe(vary);
  expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
}

describe("private conditional JSON", () => {
  const raw = JSON.stringify(payload);
  const digest = createHash("sha256").update(raw, "utf8").digest("hex").slice(0, 16);
  const tag = 'W/"' + digest + '"';

  it("hashes the exact UTF-8 response bytes and preserves the headers on 304", async () => {
    const first = mobilePrivateConditionalJson(payload, request("GET"));
    expect(first.status).toBe(200);
    expect(await first.text()).toBe(raw);
    const hit = mobilePrivateConditionalJson(payload, request("GET", tag));
    expect(hit.status).toBe(304);
    expect(hit.body).toBeNull();
    expect(await hit.text()).toBe("");
    for (const response of [first, hit]) {
      expectPrivate(response);
      expect(response.headers.get("ETag")).toBe(tag);
      expect(response.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    }
  });

  it("returns the new representation on a mismatch or change of account data", async () => {
    const miss = mobilePrivateConditionalJson(payload, request("GET", 'W/"other"'));
    expect(miss.status).toBe(200);
    expect(await miss.json()).toEqual(payload);
    const changed = { ...payload, revision: 2 };
    const next = mobilePrivateConditionalJson(changed, request("GET", tag));
    expect(next.status).toBe(200);
    expect(next.headers.get("ETag")).not.toBe(tag);
    expect(await next.json()).toEqual(changed);
  });

  it("matches a strong tag across mixed-case header names and combined field lines", () => {
    const req = request("GET");
    req.headers.append("if-none-match", '"old,tag"');
    req.headers.append("iF-NoNe-MaTcH", tag.slice(2));
    const hit = mobilePrivateConditionalJson(payload, req);
    expect(hit.status).toBe(304);
    expect(hit.body).toBeNull();
    expectPrivate(hit);
  });

  it("only treats a standalone asterisk as a wildcard", () => {
    expect(matchesWeakEtag('W/"a,b", "other"', '"a,b"')).toBe(true);
    expect(matchesWeakEtag('"old", *', tag)).toBe(false);
    expect(matchesWeakEtag('W/"Case"', '"case"')).toBe(false);
    const req = request("GET", '"old,*,tag"');
    expect(mobilePrivateConditionalJson(payload, req).status).toBe(200);
    expect(mobilePublicJson(payload, 180, 1800, req).status).toBe(200);
    expect(mobilePrivateConditionalJson(payload, request("GET", "*")).status).toBe(304);
  });

  it("sends the updated page when a takedown removes the last item", async () => {
    const first = mobilePrivateConditionalJson({ items: [payload] }, request("GET"));
    const previous = first.headers.get("ETag")!;
    const current = { items: [] };
    const next = mobilePrivateConditionalJson(current, request("GET", previous));
    expectPrivate(next);
    expect(next.status).toBe(200);
    expect(next.headers.get("ETag")).not.toBe(previous);
    expect(await next.json()).toEqual(current);
  });

  it("only allows revalidation on successful GET requests", async () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "HEAD"]) {
      for (const validator of [tag, "*"]) {
        const response = mobilePrivateConditionalJson(payload, request(method, validator));
        expectPrivate(response);
        expect(response.status).toBe(200);
        expect(await response.text()).toBe(raw);
      }
    }
    for (const status of [201, 400, 401, 403, 404, 500]) {
      const response = mobilePrivateConditionalJson(payload, request("GET", "*"), status);
      expectPrivate(response);
      expect(response.status).toBe(status);
      expect(await response.text()).toBe(raw);
    }
    for (const status of [204, 205]) {
      const response = mobilePrivateConditionalJson(null, request("GET", "*"), status);
      expectPrivate(response);
      expect(response.status).toBe(status);
      expect(response.body).toBeNull();
    }
    expect(mobilePrivateConditionalJson(payload).status).toBe(200);
  });

  it("keeps ordinary private JSON free of validators", () => {
    const response = mobileJson(payload);
    expectPrivate(response);
    expect(response.headers.has("ETag")).toBe(false);
  });
});

describe("anonymous public JSON", () => {
  it("falls back to private JSON for credentials and non-GET requests", () => {
    const authorized = request("GET", "*");
    authorized.headers.set("Authorization", "");
    const session = request("GET", "*");
    session.headers.set("Cookie", "");
    for (const req of [authorized, session, request("POST", "*"), request("PUT", "*")]) {
      const response = mobilePublicJson(payload, 180, 1800, req);
      expectPrivate(response);
      expect(response.status).toBe(200);
      expect(response.headers.has("ETag")).toBe(false);
    }
  });

  it("accepts weak, strong, list and wildcard validators", async () => {
    const first = mobilePublicJson(payload, 180, 1800, request("GET"));
    expect(first.status).toBe(200);
    expect(first.headers.get("Cache-Control")).toBe(
      "public, max-age=0, s-maxage=180, stale-while-revalidate=1800",
    );
    expect(first.headers.get("Vary")).toBe(vary);
    const tag = first.headers.get("ETag")!;
    expect(tag).toMatch(/^W\/"[0-9a-f]{16}"$/);
    const strong = tag.slice(2);
    expect(matchesWeakEtag(tag, strong)).toBe(true);
    expect(matchesWeakEtag(null, tag)).toBe(false);
    for (const value of [tag, strong, 'W/"other", ' + strong + ', "last"', "*"]) {
      const response = mobilePublicJson(payload, 180, 1800, request("GET", value));
      expect(response.status).toBe(304);
      expect(response.headers.get("ETag")).toBe(tag);
      expect(await response.text()).toBe("");
    }
    const miss = mobilePublicJson(payload, 180, 1800, request("GET", '"old", W/"other"'));
    expect(miss.status).toBe(200);
    expect(await miss.json()).toEqual(payload);
  });
});

function source(file: string): string {
  return readFileSync(new URL("../apps/web/src/server/mobile/" + file, import.meta.url), "utf8");
}

function hasOrderedAggregate(sql: string): boolean {
  const start = /\b(?:avg|count|group_concat|jsonb?_group_\w+|max|min|string_agg|sum|total)\s*\(/gi;
  for (const match of sql.matchAll(start)) {
    let depth = 1;
    const rest = sql.slice(match.index + match[0].length);
    for (const [token] of rest.matchAll(/\(|\)|\border\s+by\b/gi)) {
      if (token === "(") depth++;
      else if (token === ")") {
        if (--depth === 0) break;
      } else if (depth === 1) return true;
    }
  }
  return false;
}

function routeIds(code: string): string[] {
  return Array.from(code.matchAll(/"[A-Z]+ [^"]+"/g), (match) => match[0].slice(1, -1));
}

describe("mobile v3 route invariants", () => {
  const reading = source("v3-auth-reading.ts");
  const circle = source("v3-circle-powlshaw.ts");

  it("allows window ordering and rejects ordering inside SQL aggregates", () => {
    expect(hasOrderedAggregate("json_group_array(json_object('x', x) ORDER BY y)")).toBe(true);
    expect(hasOrderedAggregate("GROUP_CONCAT(name ORDER BY id)")).toBe(true);
    expect(hasOrderedAggregate("count(*) OVER (ORDER BY x)")).toBe(false);
    expect(hasOrderedAggregate("SELECT count(*) FROM t GROUP BY x ORDER BY x")).toBe(false);
    for (const code of [reading, circle]) {
      expect(hasOrderedAggregate(code)).toBe(false);
      expect(code).not.toMatch(/reviewer_user_id/i);
    }
  });

  it("checks ownership for private bubble threads and notification excerpts", () => {
    expect(reading).toContain('if (b.visibility === "private_self" && !b.isMine) continue;');
    expect(circle).toContain("mb.visibility<>'private_self' OR mb.user_id=n.recipient_user_id");
    expect(circle).toContain("m.visibility='co_reading_shared'");
  });

  it("keeps status, book, media and all mutations outside the conditional read list", () => {
    const list = reading.match(/const conditionalReads = new Set<RouteId>\(\[([\s\S]*?)\]\)/)?.[1];
    expect(routeIds(list ?? "")).toEqual([
      "GET profile/get",
      "GET reading/lobby",
      "GET reading/overview",
      "GET reading/matrix",
      "GET reading/bubbles",
      "GET reading/essays",
      "GET reading/essays/detail",
      "GET session/devices",
    ]);
    expect(reading.match(/mobilePrivateConditionalJson\(/g)).toHaveLength(1);
    expect(reading).toContain("if (conditionalReads.has(id)) return mobilePrivateConditionalJson(");
    expect(reading.match(/X-PowlShaw-Poll-Hint/g)).toHaveLength(1);
    expect(reading).toContain('id === "POST reading/status" && "data" in result');
    expect(reading).toContain("return { books, subscription };");
    expect(reading).toContain('"Cache-Control": "private, no-store"');
    expect(reading).toContain('Vary: "Authorization, Cookie, Accept-Encoding"');
    expect(reading).not.toMatch(/mobilePublicJson|s-maxage/);
    expect(reading).toContain(
      '"X-PowlShaw-Poll-Hint": result.data.subscription === null ? "300" : "0"',
    );
    expect(reading).toMatch(/if \(rows\.some\(.+has_pending.+\) await retryRevocations\(/);
  });

  it("only shares the three credential-free discovery routes", () => {
    const [guard, privateReads] = circle
      .slice(circle.indexOf("const publicRoute"), circle.indexOf("return mobileJson(output)"))
      .split("return mobilePublicJson(output, 180, 1800, request)");
    expect(circle.match(/mobilePublicJson\(/g)).toHaveLength(1);
    expect(circle.match(/mobilePrivateConditionalJson\(/g)).toHaveLength(1);
    expect(routeIds(guard ?? "")).toEqual([
      "GET powlshaw/bulletins",
      "GET powlshaw/library/catalog",
      "GET powlshaw/library/work",
    ]);
    expect(routeIds(privateReads ?? "")).toEqual([
      "GET powlshaw/salon/list",
      "GET powlshaw/salon/detail",
      "GET circle/feed",
      "GET inbox/list",
      "GET inbox/summary",
    ]);
    const check = guard?.replace(/\s+/g, " ");
    expect(check).toContain('publicRoute && request.method === "GET" && !request.headers.has');
    expect(check).toContain(
      '!request.headers.has("authorization") && !request.headers.has("cookie")',
    );
    expect(privateReads).toMatch(/if \(\s*publicRoute \|\|/);
    expect(privateReads).toContain("return mobilePrivateConditionalJson(output, request)");
    expect(circle).not.toMatch(/s-maxage|public, max-age/);
  });
});

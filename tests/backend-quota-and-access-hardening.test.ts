import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { NextRequest } from "../apps/web/node_modules/next/server";
import { proxy } from "../apps/web/src/proxy";
import { POST as grant } from "../apps/web/src/app/api/mobile/byos/gdrive/token/route";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { keyedBurstLimit, burstLimit } from "../apps/web/src/server/http/burst";
import {
  readBytes,
  readText,
  readJson,
  readForm,
  readMobileJson,
  PayloadTooLarge,
} from "../apps/web/src/server/http/request-body";
import { isReadingSlug } from "../apps/web/src/server/reading/permissions";
import { isMediaSegment } from "../apps/web/src/server/media/access";
import { parseSearchFilter } from "../apps/web/src/server/queries/search-directory";
import { rssResponse } from "../apps/web/src/server/seo/feed";
import { GET as cover } from "../apps/web/src/app/api/media/reading-covers/[slug]/route";
import { GET as avatar } from "../apps/web/src/app/api/media/avatars/[slug]/[file]/route";
import { GET as rss } from "../apps/web/src/app/api/inbox/rss/[token]/route";
import { GET as preview } from "../apps/web/src/app/api/works/[slug]/preview/route";
import { GET as og } from "../apps/web/src/app/api/og/route";
import { POST as login } from "../apps/web/src/app/api/auth/login/route";
import { POST as exchange } from "../apps/web/src/app/api/mobile/session/exchange/route";
import { GET as catalog } from "../apps/web/src/app/api/mobile/powlshaw/library/catalog/route";
import { POST as readingStatus } from "../apps/web/src/app/api/mobile/reading/status/route";
import { GET as askbox } from "../apps/web/src/app/api/mobile/askbox/page/route";
import { GET as health } from "../apps/web/src/app/api/health/route";
import { GET as search } from "../apps/web/src/app/api/search/route";

const mocks = vi.hoisted(() => ({
  open: vi.fn(async () => ({ client: { execute: async () => ({ rows: [] }) } })),
  avatarKey: vi.fn<() => Promise<string | null>>(),
  getObject: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("../apps/web/src/server/db", () => ({ getDatabase: mocks.open }));
vi.mock("../apps/web/src/server/auth/account-profile", async (original) => ({
  ...(await original<typeof import("../apps/web/src/server/auth/account-profile")>()),
  getPublicAccountAvatarKey: mocks.avatarKey,
}));
vi.mock("../apps/web/src/server/storage", () => ({
  getStorageProvider: () => ({ getObject: mocks.getObject }),
}));
vi.mock("@/server/db", () => ({ getDatabase: mocks.open }));
vi.mock("@/server/reviews/queries", () => ({ loadReviewEvent: async () => null }));
vi.mock("@/server/events/queries", () => ({}));
vi.mock("@/server/auth/session", () => ({}));
vi.mock("@/server/reviews/write", () => ({}));
vi.mock("@/lib/server/xlsx-bridge", () => ({}));
vi.mock("@/lib/ui/site-copy-server", () => ({
  getResolvedSiteCopyCached: async () => ({ errors: { notFoundTitle: "missing" } }),
}));
vi.mock("@/lib/ui/rate-limit-notice", () => ({
  formatRetryAfterMessage: (n: number) => String(n),
}));
vi.mock("@/app/(editorial)/reviews/_data", () => ({}));
const webRequire = createRequire(new URL("../apps/web/package.json", import.meta.url));
vi.doMock(webRequire.resolve("next/headers"), () => ({
  headers: async () => new Headers(),
  cookies: async () => new Map(),
}));
const { exportReaderWorkbookAction, loadMoreReviewGroupsAction } =
  await import("../apps/web/src/app/(editorial)/reviews/[eventSlug]/actions");

const origin = "https://powlshaw.com";
const api = "apps/web/src/app/api";
const context = <T>(params: T) => ({ params: Promise.resolve(params) });
const post = (body: string, headers: Record<string, string> = {}) =>
  new Request(origin, { method: "POST", body, headers });
beforeEach(() => vi.clearAllMocks());

describe("byte limits", () => {
  it("counts UTF-8 bytes, rejects a lying length, cancels and unlocks a chunked body", async () => {
    const body = JSON.stringify({ name: "书" });
    const size = Buffer.byteLength(body);
    expect(await readJson(post(body), size)).toEqual({ name: "书" });
    await expect(readText(post(body, { "content-length": "1" }), size - 1)).rejects.toBeInstanceOf(
      PayloadTooLarge,
    );
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(c) {
          c.enqueue(new Uint8Array(10));
        },
        cancel,
      },
      { highWaterMark: 0 },
    );
    const init = { method: "POST", body: stream, duplex: "half" } as const;
    await expect(readBytes(new Request(origin, init), 12)).rejects.toBeInstanceOf(PayloadTooLarge);
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
    await expect(readForm(post("x", { "content-length": "999" }), 12)).rejects.toBeInstanceOf(
      PayloadTooLarge,
    );
  });
  it("reads legacy mobile JSON just once and rejects large auth requests before opening Turso", async () => {
    const req = post('{"kind":"manifest"}');
    expect(await readMobileJson(req)).toBe(await readMobileJson(req));
    expect((await login(post("{}".padEnd(16385)))).status).toBe(400);
    expect((await exchange(post('{"code":"bad/code"}'))).status).toBe(400);
    expect(
      (
        await readingStatus(
          post("{}", { authorization: "Bearer candidate", "content-length": "9000000" }),
        )
      ).status,
    ).toBe(413);
    expect(mocks.open).not.toHaveBeenCalled();
  });
  it("keeps raw body materialization out of handlers and the mobile dispatchers", () => {
    for (const root of [api, "apps/web/src/server/mobile"]) {
      for (const path of readdirSync(root, { recursive: true, encoding: "utf8" }).filter((x) =>
        x.endsWith(".ts"),
      )) {
        expect(readFileSync(join(root, path), "utf8"), path).not.toMatch(
          /\b(?:req|request)\s*\.\s*(?:json|arrayBuffer|formData|text|clone)\s*\(/,
        );
      }
    }
  });
});

describe("early input and authentication gates", () => {
  it("rejects mixed credentials across all mobile HTTP exports, including legacy and OAuth", async () => {
    const root = join(api, "mobile");
    const routes = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((x) =>
      x.endsWith("route.ts"),
    );
    expect(routes.length).toBeGreaterThanOrEqual(62);
    for (const route of routes) {
      const handlers = await import(
        "../apps/web/src/app/api/mobile/" + route.replaceAll("\\", "/")
      );
      for (const method of ["GET", "POST", "PATCH", "DELETE", "PUT"]) {
        if (!handlers[method]) continue;
        for (const version of ["v3", ""]) {
          const request = new Request(origin, {
            method,
            headers: {
              "X-PowlShaw-Client-Api": version,
              cookie: "ps_session=web",
              authorization: "Bearer device",
            },
          });
          const response = await handlers[method](request);
          expect(response.status, route + " " + method + " " + version).toBe(401);
          expect(response.headers.get("cache-control"), route).toContain("no-store");
        }
      }
    }
    expect(mocks.open).not.toHaveBeenCalled();
  });
  it("bounds query cardinality, deep offsets, titles and public lookups", async () => {
    const filter = parseSearchFilter(
      new URLSearchParams({
        page: "99999999",
        q: "x".repeat(300),
        editions: Array.from({ length: 100 }, (_, i) => i + 1).join(","),
      }),
    );
    expect(filter.page).toBe(10000);
    expect(filter.query).toHaveLength(200);
    expect(filter.editions).toHaveLength(50);
    expect((await catalog(new Request(origin + "?limit=999999"))).status).toBe(400);
    expect((await askbox(new Request(origin + "?tab=received"))).status).toBe(401);
    expect((await askbox(new Request(origin + "?q=" + "x".repeat(8192)))).status).toBe(400);
    const req = new Request(origin);
    expect((await rss(req, context({ token: "bad" }))).status).toBe(404);
    for (const slug of ["../x", "x".repeat(81), "x/y", "%2f"]) {
      expect(isReadingSlug(slug)).toBe(false);
      expect((await cover(req, context({ slug }))).status).toBe(404);
      expect((await preview(req, context({ slug }))).status).toBe(404);
      expect(
        (await avatar(req, context({ slug, file: "a".repeat(64) + "-512.webp" }))).status,
      ).toBe(404);
    }
    for (const segment of ["..", "%2f", "a/b", "a\\b", "bad\0name", "x".repeat(256)])
      expect(isMediaSegment(segment)).toBe(false);
    expect(isMediaSegment("a.webp")).toBe(true);
    expect(mocks.open).not.toHaveBeenCalled();
  });
  it("keeps malformed or flooded OG URLs off the database and out of shared caches", async () => {
    for (const suffix of ["&slug=extra", "&v=x", "&x=extra", "&v=" + "1".repeat(2100)]) {
      const result = await og(new Request(origin + "?type=work&slug=demo" + suffix));
      expect(result.headers.get("cache-control")).toContain("no-store");
      expect(result.headers.has("CDN-Cache-Control")).toBe(false);
    }
    expect(mocks.open).not.toHaveBeenCalled();
    for (let i = 0; i < 31; i++) await og(new Request(origin + "?type=work&slug=demo"));
    expect(mocks.open).toHaveBeenCalledTimes(30);
  });
});

describe("cache validation and CPU budgets", () => {
  it("stops repeated health probes before another database call and caps oversized searches", async () => {
    expect((await search(new Request(origin + "?q=" + "a".repeat(8192)))).status).toBe(400);
    expect(mocks.open).not.toHaveBeenCalled();
    for (let i = 0; i < 60; i++) await health(new Request(origin));
    const count = mocks.open.mock.calls.length;
    const response = await health(new Request(origin));
    expect(response.status).toBe(429);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(mocks.open).toHaveBeenCalledTimes(count);
  });
  it("keeps budgets ahead of expensive imports and export generation", () => {
    for (const [file, guard, work] of [
      ["desk/editor", "limitDocx(actor.id)", "await importDocxToHtml("],
      ["desk/editor", "limitPreview(actor.id)", "= scopeWorkskinCss("],
      ["desk/curator", "limitWorkbook(staff.actor.id)", "await buildReviewWorkbook("],
      ["desk/curator", "limitWorkbook(staff.actor.id)", "await parseReviewWorkbook("],
      ["search", "limitAnthologies(await headers())", "return loadAnthologyBundle("],
      [
        "reviews/[eventSlug]",
        "limitReviewPages(await headers())",
        "await loadPaginatedReviewWorkGroups(",
      ],
    ] as const) {
      const code = readFileSync(join("apps/web/src/app/(editorial)", file, "actions.ts"), "utf8");
      const target = code.indexOf(work);
      expect(target, work).toBeGreaterThan(0);
      expect(code.slice(code.lastIndexOf("export async function", target), target), work).toContain(
        guard,
      );
    }
  });
  it("stops heavy crawler traffic on discovery pages while leaving normal readers alone", async () => {
    for (const path of ["/salon/folios", "/reviews/legacy-4", "/askbox"]) {
      for (const ua of ["Mozilla/5.0 (compatible; MJ12bot/v1.4.8)", "SemrushBot/7"]) {
        const result = await proxy(
          new NextRequest(origin + path, { headers: { "user-agent": ua } }),
        );
        expect(result.status).toBe(403);
        expect(result.headers.get("cache-control")).toContain("no-store");
      }
    }
    const reader = await proxy(
      new NextRequest(origin + "/salon/folios", { headers: { "user-agent": "Mozilla/5.0" } }),
    );
    expect(reader.status).toBe(200);
  });
  it("bounds live grant attempts without trusting arbitrary IP headers", async () => {
    for (let i = 0; i < 30; i++) {
      const result = await grant(post("{", { "x-forwarded-for": "192.0.2." + i }));
      expect(result.status).toBe(400);
    }
    const rejected = await grant(post("{"));
    expect(rejected.status).toBe(429);
    expect(Number(rejected.headers.get("retry-after"))).toBeGreaterThan(0);
  });
  it("answers matching public validators without sending the feed or fetching R2 and rechecks avatar ownership", async () => {
    const feed = rssResponse("feed");
    const conditional = (etag: string) =>
      new Request(origin, { headers: { "if-none-match": etag } });
    const hit = rssResponse("feed", 200, conditional(feed.headers.get("etag")!));
    expect(hit.status).toBe(304);
    expect(hit.body).toBeNull();
    expect(rssResponse("changed", 200, conditional(feed.headers.get("etag")!)).status).toBe(200);
    const hash = "b".repeat(64);
    const file = hash + "-192.webp";
    const params = context({ slug: "reader", file });
    mocks.avatarKey
      .mockResolvedValueOnce("avatars/" + hash + "/512/" + "a".repeat(36) + ".webp")
      .mockResolvedValueOnce(null);
    const request = conditional('"' + file + '"');
    expect((await avatar(request, params)).status).toBe(304);
    expect((await avatar(request, params)).status).toBe(404);
    expect(mocks.getObject).not.toHaveBeenCalled();
  });
  it("separates staff accounts and collapses untrusted IP headers, with a fixed expiry", () => {
    const take = keyedBurstLimit(1);
    expect([take("staff", 0), take("staff", 1), take("other", 2), take("staff", 60000)]).toEqual([
      0, 60, 0, 0,
    ]);
    const check = burstLimit(1);
    expect(check(new Headers(), 0)).toBe(0);
    expect(check(new Headers({ "x-forwarded-for": "203.0.113.4" }), 59000)).toBe(1);
  });
  it("rejects invalid review inputs and throttles repeated anonymous exports before querying", async () => {
    const options = { eventSlug: "demo", trackSlug: "tea", offset: 100001 };
    expect(await loadMoreReviewGroupsAction(options)).toMatchObject({
      ok: false,
      error: { code: "invalid_input" },
    });
    expect(await exportReaderWorkbookAction("demo", "../track")).toMatchObject({
      ok: false,
      error: { code: "invalid_input" },
    });
    expect(mocks.open).not.toHaveBeenCalled();
    for (let i = 0; i < 4; i++)
      expect(await exportReaderWorkbookAction("demo")).toMatchObject({
        ok: false,
        error: { code: "not_found" },
      });
    expect(await exportReaderWorkbookAction("demo")).toMatchObject({
      ok: false,
      error: { code: "rate_limited" },
    });
    expect(mocks.open).toHaveBeenCalledTimes(4);
  });
});

import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CACHE_TAGS } from "@powlshaw/contracts";
import { NextRequest } from "../apps/web/node_modules/next/server";
import { unstable_doesMiddlewareMatch } from "../apps/web/node_modules/next/experimental/testing/server";
import { getDatabase } from "../packages/db/src/client";
import { config, proxy } from "../apps/web/src/proxy";
import {
  createP2Database,
  isoAt,
  seedEvent,
  seedReadingBook,
  seedReview,
  seedSubmission,
  seedTrack,
  seedUser,
  seedWork,
} from "./helpers/p2-db";

vi.mock("server-only", () => ({}));
vi.mock("../packages/db/src/client", async (original) => ({
  ...(await original<typeof import("../packages/db/src/client")>()),
  getDatabase: vi.fn(),
}));
vi.mock("@/server/db", () => import("../packages/db/src/client"));
vi.mock("@/server/auth/management", () => import("../apps/web/src/server/auth/management"));
vi.mock("@/server/reviews/queries", () => import("../apps/web/src/server/reviews/queries"));
vi.mock("@/app/(editorial)/_lib/events-data", () => ({ loadEventPublicAskbox: async () => [] }));

const webRequire = createRequire(new URL("../apps/web/package.json", import.meta.url));
const cacheLife = vi.fn();
const cacheTag = vi.fn();
vi.doMock(webRequire.resolve("next/cache"), () => ({ cacheLife, cacheTag }));
vi.doMock(webRequire.resolve("next/server"), async (original) => ({
  ...(await original<typeof import("../apps/web/node_modules/next/server")>()),
  connection: async () => {},
}));
const { loadReviewEventPageBundle, loadPaginatedReviewWorkGroups, REVIEWS_PAGE_BATCH_SIZE } =
  await import("../apps/web/src/app/(editorial)/reviews/_data");

afterEach(() => {
  vi.mocked(getDatabase).mockReset();
  vi.clearAllMocks();
});

it("keeps minute revalidation out of web cache scopes", () => {
  const root = "apps/web/src";
  const files = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((file) =>
    /\.[cm]?[jt]sx?$/.test(file),
  );
  expect(files.length).toBeGreaterThan(0);
  expect(
    files.filter((file) =>
      /\bcacheLife\s*\(\s*["'`]minutes["'`]\s*\)/.test(readFileSync(join(root, file), "utf8")),
    ),
  ).toEqual([]);
});

const origin = "https://powlshaw.com";
const matches = (url: string) => unstable_doesMiddlewareMatch({ config, url });
const mobileRoutes = readdirSync("apps/web/src/app/api/mobile", {
  recursive: true,
  encoding: "utf8",
})
  .map((path) => path.replaceAll("\\", "/"))
  .filter((path) => path.endsWith("/route.ts"))
  .map((path) => path.slice(0, -"/route.ts".length));
const deviceRoutes = mobileRoutes.filter(
  (route) => route !== "session/code" && !route.startsWith("byos/"),
);

describe("proxy boundaries", () => {
  it("excludes public probes, feeds and device handlers while preserving cookie routes", () => {
    expect(deviceRoutes).toContain("reading/lobby");
    for (const path of [
      "/api/app/version",
      "/api/health",
      "/api/feed/authors/foo",
      ...deviceRoutes.map((route) => "/api/mobile/" + route),
    ]) {
      expect(matches(path), path).toBe(false);
    }
    for (const path of [
      "/api/mobile/session/code",
      "/api/mobile/byos/gdrive/start",
      "/api/mobile/byos/gdrive/callback",
      "/api/mobile/byos/gdrive/token",
      "/api/mobile/session/metadata",
      "/api/mobile/session/me/settings",
      "/api/feedback",
      "/api/mobile/reading-list",
      "/desk",
      "/works/foo",
      "/reading/book",
      "/reviews/event",
    ]) {
      expect(matches(path), path).toBe(true);
    }
  });

  it("does not open the DB for anonymous public pages and still strips internal headers", async () => {
    for (const path of [
      "/",
      "/home",
      "/events/current",
      "/powlshaw/current",
      "/reviews",
      "/reading",
      "/works",
      "/authors/foo",
      "/salon",
      "/search",
      "/past/2026",
      "/wander",
      "/askbox",
    ]) {
      const response = await proxy(
        new NextRequest(origin + path, {
          headers: { "x-ps-internal-user": "spoof", cookie: "theme=dark" },
        }),
      );
      expect(response.status, path).toBe(200);
      expect(response.headers.get("x-middleware-request-x-ps-internal-user")).toBeNull();
      if (path.startsWith("/past/"))
        expect(response.headers.get("x-robots-tag")).toContain("noindex");
    }
    expect(getDatabase).not.toHaveBeenCalled();
    const desk = await proxy(new NextRequest(origin + "/desk"));
    expect(desk.status).toBe(307);
    expect(desk.headers.get("location")).toContain("/login?next=%2Fdesk");
  });

  it("still consults the database for every slug lookup and session and preserves setup failures", async () => {
    vi.mocked(getDatabase).mockRejectedValue(new Error("unavailable"));
    for (const path of [
      "/events/foo",
      "/powlshaw/9",
      "/reviews/foo",
      "/past/post/foo",
      "/salon/threads/foo",
      "/works/foo",
      "/reading/foo",
      "/reading/foo/essays",
      "/home",
    ]) {
      const response = await proxy(
        new NextRequest(
          origin + path,
          path === "/home" ? { headers: { cookie: "ps_session=token" } } : {},
        ),
      );
      expect(response.status, path).toBe(503);
      expect(getDatabase).toHaveBeenCalledTimes(1);
      vi.mocked(getDatabase).mockClear();
    }
  });

  it("checks book takedowns and restricted works even for cookie-free requests", async () => {
    const db = await createP2Database();
    vi.mocked(getDatabase).mockResolvedValue(db);
    try {
      const uploadedById = await seedUser(db.client);
      await seedReadingBook(db.client, { uploadedById, slug: "sample", status: "active" });
      await seedWork(db.client, { slug: "restricted", visibility: "members_only" });
      const request = (path: string) => proxy(new NextRequest(origin + path));
      expect((await request("/reading/sample")).status).toBe(200);
      await db.client.execute("UPDATE reading_books SET status='taken_down' WHERE slug='sample'");
      for (const path of ["/reading/sample", "/reading/sample/essays", "/works/restricted"]) {
        expect((await request(path)).status, path).toBe(403);
      }
    } finally {
      db.client.close();
    }
  });

  it("rejects mixed credentials at every device handler, including optional public reads, before DB access", async () => {
    const headers = {
      cookie: "ps_session=web",
      authorization: "Bearer device",
      "X-PowlShaw-Client-Api": "v3",
    };
    for (const route of deviceRoutes) {
      const handlers = await vi.importActual<
        Record<string, (request: Request) => Promise<Response>>
      >("../apps/web/src/app/api/mobile/" + route + "/route.ts");
      const methods = Object.keys(handlers).filter((key) =>
        /^(GET|POST|PUT|PATCH|DELETE)$/.test(key),
      );
      expect(methods.length, route).toBeGreaterThan(0);
      for (const method of methods) {
        const response = await handlers[method]!(
          new Request(origin + "/api/mobile/" + route, { method, headers }),
        );
        expect(response.status, method + " " + route).toBe(401);
        if (
          [
            "reading/lobby",
            "reading/overview",
            "reading/essays",
            "reading/essays/detail",
            "powlshaw/bulletins",
            "askbox/page",
            "askbox/works",
          ].includes(route)
        ) {
          expect(await response.json()).toMatchObject({ error: { code: "unauthorized" } });
        }
      }
    }
    expect(getDatabase).not.toHaveBeenCalled();
  });
});

it("keeps a contiguous first batch, cross-page citations and a separate viewer-aware deep link", async () => {
  const db = await createP2Database();
  vi.mocked(getDatabase).mockResolvedValue(db);
  const { client } = db;
  try {
    expect(REVIEWS_PAGE_BATCH_SIZE).toBe(30);
    const eventSlug = "large-archive";
    const eventId = await seedEvent(client, { slug: eventSlug, status: "archived" });
    const trackId = await seedTrack(client, { eventId, slug: "main" });
    const actor = { id: await seedUser(client), role: "member" } as const;
    for (let i = 1; i <= 32; i++) {
      const workId = await seedWork(client, {
        slug: "work-" + i,
        initialPublishedAt: isoAt(i * 1000),
      });
      const submissionId = await seedSubmission(client, { eventId, trackId, workId });
      await seedReview(client, {
        id: "review-" + i,
        eventId,
        trackId,
        submissionId,
        reviewerUserId: actor.id,
      });
    }
    await seedReview(client, { eventId, trackId, submissionId: null });
    await client.execute(
      "INSERT INTO review_citations VALUES ('cite','review-32','review-1','excerpt','','',0,'2026-01-01')",
    );
    const execute = vi.spyOn(client, "execute");
    const bodyReads = () =>
      execute.mock.calls.filter(([statement]) =>
        JSON.stringify(statement).includes("r.body_markdown, r.body_html"),
      );
    const first = await loadReviewEventPageBundle({
      eventSlug,
      initialWorkSlug: "work-30",
      actor: null,
    });
    expect(first).toMatchObject({ hasMoreGroups: true, totalWorksInTrack: 32, pinnedGroup: null });
    expect(first?.view.workGroups).toHaveLength(REVIEWS_PAGE_BATCH_SIZE);
    expect(first?.view.teaRoomReviews).toHaveLength(1);
    expect(first?.view.workGroups[0]?.reviews[0]?.incomingCitations[0]?.fromWorkSlug).toBe(
      "work-32",
    );
    expect(bodyReads()).toHaveLength(1);
    expect(cacheLife).toHaveBeenCalledWith("days");
    expect(cacheTag).toHaveBeenCalledWith(
      CACHE_TAGS.event(eventSlug),
      CACHE_TAGS.reviewsIndex(),
      CACHE_TAGS.publicProfiles(),
    );
    expect(cacheTag).toHaveBeenCalledWith(CACHE_TAGS.reviews(eventId));

    execute.mockClear();
    const publicLink = await loadReviewEventPageBundle({
      eventSlug,
      initialWorkSlug: "work-31",
      actor: null,
    });
    expect(publicLink?.pinnedGroup?.work).toMatchObject({ workSlug: "work-31" });
    expect(publicLink?.view.workGroups).toHaveLength(REVIEWS_PAGE_BATCH_SIZE);
    expect(bodyReads()).toHaveLength(2);

    execute.mockClear();
    const linked = await loadReviewEventPageBundle({
      eventSlug,
      initialWorkSlug: "work-32",
      actor,
    });
    expect(linked?.view.workGroups).toHaveLength(REVIEWS_PAGE_BATCH_SIZE);
    expect(linked?.pinnedGroup?.work).toMatchObject({ workSlug: "work-32", indexLabel: "32" });
    expect(linked?.pinnedGroup?.reviews[0]?.outgoingCitations[0]?.targetWorkSlug).toBe("work-1");
    expect(linked?.viewerReviewedWorkSlugs).toContain("work-32");
    expect(linked?.viewerReviewedWorkSlugs).not.toContain("work-31");
    expect(bodyReads()).toHaveLength(2);
    const more = await loadPaginatedReviewWorkGroups({
      eventSlug,
      trackSlug: "main",
      offset: REVIEWS_PAGE_BATCH_SIZE,
    });
    expect(more.groups).toMatchObject([
      { work: { indexLabel: "31", workSlug: "work-31" } },
      { work: { indexLabel: "32", workSlug: "work-32" } },
    ]);
    expect(more.matrixRows.map((row) => row.rowKey)).toEqual(
      more.groups.map((group) => group.groupKey),
    );
    expect(more.hasMore).toBe(false);

    await client.execute("UPDATE events SET status='review'");
    const missing = await loadReviewEventPageBundle({
      eventSlug,
      initialWorkSlug: "missing",
      actor: null,
    });
    expect(missing?.pinnedGroup).toBeNull();
    expect(cacheLife).toHaveBeenLastCalledWith("hours");

    await client.execute("UPDATE works SET visibility='draft' WHERE slug IN ('work-31','work-32')");
    execute.mockClear();
    const complete = await loadReviewEventPageBundle({
      eventSlug,
      initialWorkSlug: "work-32",
      actor,
    });
    expect(complete).toMatchObject({
      hasMoreGroups: false,
      totalWorksInTrack: 30,
      pinnedGroup: null,
    });
    expect(bodyReads()).toHaveLength(1);
  } finally {
    client.close();
  }
});

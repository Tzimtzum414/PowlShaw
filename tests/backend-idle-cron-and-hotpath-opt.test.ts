import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CACHE_TAGS } from "@powlshaw/contracts";
import type { LibsqlClient } from "../packages/db/src/client";
import { runEventsTick } from "../apps/web/src/server/events/cron";
import {
  drainPendingTags,
  loadPendingTags,
  mergePendingTags,
  PENDING_TAGS_BULK_KEY,
  PENDING_TAGS_CONFIRM_DELAY_MS,
  PENDING_TAGS_CORRUPT_KEY,
  PENDING_TAGS_KEY,
} from "../apps/web/src/server/cache/pending-tags";
import { sweepPendingRevocations } from "../apps/web/src/server/reading/revocation-push";
import { listAskboxWorkCatalog } from "../apps/web/src/server/askbox/targets";
import * as clock from "../apps/web/src/server/queries/literary-clock";
import { GET } from "../apps/web/src/app/api/literary-clock/route";
import {
  createP2Database,
  isoAt,
  readSiteSetting,
  seedEvent,
  seedSubmission,
  seedTrack,
  seedWork,
} from "./helpers/p2-db";

function statementSql(statement: string | { readonly sql: string }) {
  return typeof statement === "string" ? statement : statement.sql;
}

function observe(client: LibsqlClient) {
  const execute = vi.spyOn(client, "execute");
  const transaction = vi.spyOn(client, "transaction");
  const statements = () => execute.mock.calls.map(([statement]) => statementSql(statement));
  return {
    statements,
    transactions() {
      const begins = statements().filter((sql) => /^\s*BEGIN\b/i.test(sql));
      return Math.max(begins.length, transaction.mock.calls.length);
    },
    expectIdle() {
      expect(statements()).toEqual([expect.stringMatching(/^\s*SELECT\b/i)]);
      expect(transaction).not.toHaveBeenCalled();
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  clock.resetLiteraryClockCorpusCache();
});

describe("scheduled work and finder queries", () => {
  let client: LibsqlClient;
  beforeEach(async () => {
    client = (await createP2Database()).client;
  });
  afterEach(() => {
    client.close();
  });

  const now = new Date(isoAt());
  async function setting(key: string, raw: string) {
    await client.execute({
      sql: "INSERT INTO site_settings(key, value_json, updated_at) VALUES (?, ?, ?)",
      args: [key, raw, "2001-01-01"],
    });
  }

  it("skips the write lock for future, already notified and inactive deadlines", async () => {
    await seedEvent(client, { slug: "future", reviewDeadlineAt: isoAt(86400000) });
    await seedEvent(client, { slug: "past", reviewDeadlineAt: isoAt(-86400000) });
    await seedEvent(client, { status: "archived", reviewDeadlineAt: isoAt(-86400000) });
    await client.execute("UPDATE events SET cron_notified_flags=2 WHERE slug='past'");
    const reads = observe(client);
    expect(await runEventsTick(client, { now })).toEqual({
      ok: true,
      writingReminders: 0,
      reviewReminders: 0,
      releasedSealedWorks: 0,
      reindexedWorks: 0,
      cacheTags: [],
    });
    reads.expectIdle();
  });

  it("commits each due phase once and registers the event in the same transaction", async () => {
    await seedEvent(client, { slug: "due", status: "review", reviewDeadlineAt: isoAt(-86400000) });
    await client.execute("UPDATE events SET writing_deadline_at=review_deadline_at");
    const reads = observe(client);
    expect(await runEventsTick(client, { now })).toMatchObject({
      writingReminders: 1,
      reviewReminders: 1,
      cacheTags: [CACHE_TAGS.event("due")],
    });
    expect(await loadPendingTags(client)).toEqual([CACHE_TAGS.event("due")]);
    expect(await runEventsTick(client, { now })).toMatchObject({
      writingReminders: 0,
      reviewReminders: 0,
    });
    expect(reads.transactions()).toBe(1);
  });

  it("reindexes even with no event rows and persists the corresponding tags", async () => {
    const id = await seedWork(client, {
      slug: "stale",
      visibility: "published",
      needsSearchReindex: 1,
      contentUpdatedAt: isoAt(),
    });
    const reads = observe(client);
    const result = await runEventsTick(client, { now });
    expect(result.reindexedWorks).toBe(1);
    expect(reads.transactions()).toBe(1);
    expect(result.cacheTags).toContain(CACHE_TAGS.work("stale"));
    expect(await loadPendingTags(client)).toEqual(result.cacheTags);
    const docs = await client.execute({
      sql: "SELECT visibility_scope FROM search_documents WHERE entity_id=? AND doc_type='work'",
      args: [id],
    });
    expect(docs.rows[0]?.["visibility_scope"]).toBe("public");
    expect((await runEventsTick(client, { now })).reindexedWorks).toBe(0);
    expect(reads.transactions()).toBe(1);
  });

  it("returns an empty drain from a single snapshot", async () => {
    const reads = observe(client);
    const revalidate = vi.fn();
    expect(await drainPendingTags(client, revalidate)).toEqual({
      revalidated: [],
      remaining: [],
      conflicts: 0,
      corrupt: false,
      batches: 0,
      dispatched: [],
      deferred: [],
      failed: [],
      bulkRemaining: 0,
    });
    expect(revalidate).not.toHaveBeenCalled();
    reads.expectIdle();
  });

  it("skips bulk promotion, confirms after the delay and replays exactly once", async () => {
    const tags = [CACHE_TAGS.home()];
    await mergePendingTags(client, tags, now);
    const reads = observe(client);
    const revalidate = vi.fn();
    const drain = (date: Date) => drainPendingTags(client, revalidate, 3, date);
    expect((await drain(now)).dispatched).toEqual(tags);
    expect(reads.transactions()).toBe(1);
    expect((await drain(now)).deferred).toEqual(tags);
    const later = new Date(isoAt(PENDING_TAGS_CONFIRM_DELAY_MS + 1));
    expect(await drain(later)).toMatchObject({ revalidated: tags, remaining: [] });
    expect((await drain(later)).revalidated).toEqual(tags);
    vi.clearAllMocks();
    expect((await drain(later)).revalidated).toEqual([]);
    expect(revalidate).not.toHaveBeenCalled();
    reads.expectIdle();
  });

  it("promotes both legacy and chunked overflow without dropping either", async () => {
    await setting(PENDING_TAGS_BULK_KEY, JSON.stringify([CACHE_TAGS.author("one")]));
    await setting(PENDING_TAGS_BULK_KEY + ":chunk:0000", JSON.stringify([CACHE_TAGS.home()]));
    const expected = [CACHE_TAGS.home(), CACHE_TAGS.author("one")];
    expect(await drainPendingTags(client, vi.fn())).toMatchObject({
      dispatched: expected,
      remaining: expected,
      bulkRemaining: 0,
    });
  });

  it("quarantines malformed JSON even if there are no valid tags", async () => {
    await setting(PENDING_TAGS_KEY, "{broken");
    const revalidate = vi.fn();
    expect(await drainPendingTags(client, revalidate)).toMatchObject({
      corrupt: true,
      remaining: [],
    });
    expect(revalidate).not.toHaveBeenCalled();
    expect(await readSiteSetting(client, PENDING_TAGS_CORRUPT_KEY)).toMatchObject({
      raw: "{broken",
    });
  });

  it("retries when registration changes the initial snapshot during dispatch", async () => {
    await mergePendingTags(client, [CACHE_TAGS.home()]);
    const dispatch = vi.fn().mockImplementationOnce(async () => {
      await mergePendingTags(client, [CACHE_TAGS.feed()]);
    });
    const result = await drainPendingTags(client, dispatch);
    expect(result.conflicts).toBeGreaterThan(0);
    expect(result.remaining).toEqual([CACHE_TAGS.home(), CACHE_TAGS.feed()]);
  });

  const prefix = "mobile.revocation.";
  const cursor = "cleanup.revocation_cursor";
  it.each([false, true])("uses one idle sweep read with saved prefix %s", async (saved) => {
    if (saved) await setting(cursor, JSON.stringify(prefix));
    const reads = observe(client);
    const send = vi.fn();
    expect((await sweepPendingRevocations(client, { send })).scanned).toBe(0);
    reads.expectIdle();
    expect(send).not.toHaveBeenCalled();
  });

  it("resets a stale cursor with one read and one write, then stays idle", async () => {
    await setting(cursor, JSON.stringify(prefix + "gone"));
    const reads = observe(client);
    const send = vi.fn();
    expect((await sweepPendingRevocations(client, { send })).scanned).toBe(0);
    expect(reads.statements()).toEqual([
      expect.stringMatching(/^SELECT\b/i),
      expect.stringMatching(/^INSERT INTO site_settings\b/i),
    ]);
    expect(reads.transactions()).toBe(0);
    expect(send).not.toHaveBeenCalled();
    expect(await readSiteSetting(client, cursor)).toBe(prefix);

    vi.clearAllMocks();
    expect((await sweepPendingRevocations(client, { send })).scanned).toBe(0);
    reads.expectIdle();
    expect(send).not.toHaveBeenCalled();
  });

  it("resumes after the cursor and wraps to the first remaining book", async () => {
    await setting(cursor, JSON.stringify(prefix + "a"));
    for (const bookRef of ["a", "b", "c"]) {
      const event = { bookRef, status: "taken_down", revision: 1 };
      await setting(prefix + bookRef, JSON.stringify(event));
    }
    const seen: string[] = [];
    const send = async (body: string) => {
      seen.push((JSON.parse(body) as { bookRef: string }).bookRef);
      return Response.json({ applied: true });
    };
    for (const next of [prefix + "b", prefix, prefix]) {
      expect(await sweepPendingRevocations(client, { limit: 1, send })).toMatchObject({
        scanned: 1,
        acknowledged: 1,
      });
      expect(await readSiteSetting(client, cursor)).toBe(next);
    }
    expect(seen).toEqual(["b", "c", "a"]);
  });

  it("groups visible submissions and counts only genuinely standalone works", async () => {
    const eventId = await seedEvent(client, { slug: "live" });
    const trackId = await seedTrack(client, { eventId });
    await seedEvent(client, { slug: "empty" });
    const removed = await seedEvent(client, { slug: "removed" });
    const removedTrack = await seedTrack(client, { eventId: removed });
    for (const visibility of ["published", "members_only", "draft"] as const) {
      const workId = await seedWork(client, { visibility });
      await seedSubmission(client, { eventId, trackId, workId });
      await seedWork(client, { visibility });
    }
    await seedSubmission(client, {
      eventId,
      trackId,
      workId: await seedWork(client),
      advancementStatus: "withdrawn",
    });
    await seedSubmission(client, {
      eventId: removed,
      trackId: removedTrack,
      workId: await seedWork(client),
    });
    await client.execute("UPDATE events SET taken_down_at=created_at WHERE slug='removed'");
    const reads = observe(client);
    for (const actor of [null, "member"]) {
      const { events, standaloneCount } = await listAskboxWorkCatalog(client, actor);
      expect(Object.fromEntries(events.map((e) => [e.slug, e.workCount]))).toEqual({
        live: actor ? 2 : 1,
        empty: 0,
      });
      expect(standaloneCount).toBe(actor ? 4 : 3);
    }
    expect(reads.statements().filter((sql) => /GROUP BY es\.event_id/i.test(sql))).toHaveLength(2);
  });
});

// Serve a virtual corpus so resets can replace it without touching the production data.
const fixture = vi.hoisted(() => ({ path: "virtual-clock.json", json: "[]" }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    existsSync: (path: string) => path === fixture.path || fs.existsSync(path),
    readFileSync: (path: string, encoding?: BufferEncoding) =>
      path === fixture.path ? fixture.json : fs.readFileSync(path, encoding),
  };
});

describe("literary clock", () => {
  const catalog = {
    publishedSlugs: ["public", "blocked", "hidden"],
    excludedWorkIds: ["blocked-id", "hidden"],
  };
  const cloneCatalog = (source = catalog) => JSON.parse(JSON.stringify(source)) as typeof catalog;
  const base = "public, s-maxage=60, stale-while-revalidate=300";
  const extended = "public, s-maxage=1800, stale-while-revalidate=3600";
  const request = (query = "") => GET(new Request("http://localhost/api/literary-clock" + query));

  beforeEach(() => {
    vi.stubEnv(clock.CLOCK_CORPUS_ENV, fixture.path);
    fixture.json = JSON.stringify([
      { workSlug: "public", workId: "public-id", minutes: 570, matched: "first" },
      { workSlug: "blocked", workId: "blocked-id", minutes: 570 },
      { workSlug: "hidden", minutes: 570 },
      { workSlug: "unpublished", minutes: 570 },
    ]);
  });

  it("extends only the two CDN headers for a successful explicit minute", async () => {
    vi.spyOn(clock, "getPublishedClockCatalog").mockResolvedValue(catalog);
    const fixed = await request("?hhmm=0930");
    expect(fixed.headers.get("cache-control")).toBe(base);
    expect(fixed.headers.get("cdn-cache-control")).toBe(extended);
    expect(fixed.headers.get("vercel-cdn-cache-control")).toBe(extended);
    const current = await request();
    expect(current.headers.get("cache-control")).toBe(base);
    expect(current.headers.has("cdn-cache-control")).toBe(false);
    expect(current.headers.has("vercel-cdn-cache-control")).toBe(false);
  });

  it("does not extend error fallbacks or invalid minutes", async () => {
    vi.spyOn(clock, "getPublishedClockCatalog").mockRejectedValue(new Error("offline"));
    const fallback = await request("?hhmm=0930");
    expect(fallback.headers.get("cache-control")).toBe(base);
    const invalid = await request("?hhmm=2460");
    expect(invalid.status).toBe(400);
    for (const response of [fallback, invalid]) {
      expect(response.headers.has("cdn-cache-control")).toBe(false);
      expect(response.headers.has("vercel-cdn-cache-control")).toBe(false);
    }
  });

  it("reuses filtering by catalog identity and invalidates on a corpus reset", async () => {
    const slugs = vi.fn(() => catalog.publishedSlugs);
    const tracked = {
      get publishedSlugs() {
        return slugs();
      },
      excludedWorkIds: catalog.excludedWorkIds,
    };
    const load = () => clock.loadLiteraryClock(null, "0930", tracked);
    const first = await load();
    expect(first.map((quote) => quote.workSlug)).toEqual(["public", null, null]);
    expect(await load()).toEqual(first);
    expect(slugs).toHaveBeenCalledTimes(1);
    const other = await clock.loadLiteraryClock(null, "0930", {
      ...catalog,
      publishedSlugs: [],
    });
    expect(other.every((quote) => quote.workSlug === null)).toBe(true);
    fixture.json = JSON.stringify([{ workSlug: "public", minutes: 570, matched: "second" }]);
    clock.resetLiteraryClockCorpusCache();
    expect((await load())[0]?.matchedTimePhrase).toBe("second");
    expect(slugs).toHaveBeenCalledTimes(2);
  });

  it("shares indexed entries across deserializations until either visibility list changes", () => {
    const first = cloneCatalog();
    const second = cloneCatalog();
    const entries = clock.getPublishedClockEntries(first);
    expect(entries.map((entry) => entry.workSlug)).toEqual(["public"]);
    expect(second).not.toBe(first);
    expect(clock.getPublishedClockEntries(second)).toBe(entries);

    // Mutating the source arrays must not change the stored comparison snapshot.
    first.publishedSlugs[0] = "absent";
    expect(clock.getPublishedClockEntries(cloneCatalog(first))).toEqual([]);
    expect(clock.getPublishedClockEntries(first)).toEqual([]);
    expect(clock.getPublishedClockEntries(second)).toBe(entries);
    second.publishedSlugs.shift();
    Object.freeze(second.publishedSlugs);
    Object.freeze(second.excludedWorkIds);
    expect(clock.getPublishedClockEntries(second)).toEqual([]);

    const restored = cloneCatalog();
    expect(clock.getPublishedClockEntries(restored)).toEqual(entries);
    restored.excludedWorkIds.push("public-id");
    expect(clock.getPublishedClockEntries(cloneCatalog(restored))).toEqual([]);
    expect(clock.getPublishedClockEntries(restored)).toEqual([]);
  });

  it("drops both catalog caches and the old index when the corpus changes", async () => {
    const first = cloneCatalog();
    const entries = clock.getPublishedClockEntries(first);
    expect(clock.getPublishedClockEntries(cloneCatalog())).toBe(entries);
    fixture.json = JSON.stringify([{ workSlug: "public", minutes: 780, matched: "new" }]);
    clock.resetLiteraryClockCorpusCache();

    const updated = clock.getPublishedClockEntries(first);
    expect(updated).not.toBe(entries);
    expect(clock.getPublishedClockEntries(cloneCatalog())).toBe(updated);
    const early = await clock.loadLiteraryClock(null, "0930", cloneCatalog());
    expect(early.every((quote) => quote.workSlug === null)).toBe(true);
    const current = await clock.loadLiteraryClock(null, "1300", cloneCatalog());
    expect(current[0]?.matchedTimePhrase).toBe("new");
    expect(current).toEqual(
      clock.selectClockQuotes(clock.readLiteraryClockCorpus(), {
        minutes: 780,
        requestedLabel: "1300",
      }),
    );
  });

  it("uses Shanghai time when there is no explicit minute", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-01T01:30:00Z"));
      const quotes = await clock.loadLiteraryClock(null, null, catalog);
      expect(quotes[0]?.workSlug).toBe("public");
    } finally {
      vi.useRealTimers();
    }
  });

  it("matches the direct selector at midnight, window edges and fallback tiers", async () => {
    const rows = [
      { workSlug: "late", minutes: 1435 },
      { workSlug: "shift", minutes: 730, twelveHour: true },
      { workSlug: "hour", minutes: 55, precision: "shichen" },
      { workSlug: "period", minutes: 150, precision: "period" },
      { workSlug: "previous", minutes: -2885 },
      { workSlug: "next", minutes: 2890 },
    ];
    fixture.json = JSON.stringify(rows);
    const visible = { publishedSlugs: rows.map((row) => row.workSlug), excludedWorkIds: [] };
    vi.spyOn(Math, "random").mockReturnValue(0.4);
    for (const hhmm of ["2359", "0010", "0011", "0030", "0200", "1200", "1700"]) {
      const expected = clock.selectClockQuotes(clock.readLiteraryClockCorpus(), {
        minutes: clock.parseClockMinutes(hhmm)!,
        requestedLabel: hhmm,
      });
      expect(await clock.loadLiteraryClock(null, hhmm, visible)).toEqual(expected);
    }
  });
});

it("pins guest-only loaders to hours and their invalidation tags", () => {
  const scopes = [
    [
      "app/(editorial)/_lib/events-data.ts",
      "loadEventPublicAskboxCached",
      ["event(eventSlug)", "eventsIndex()", "publicProfiles()", "home()"],
    ],
    [
      "app/(editorial)/salon/folios/page.tsx",
      "getPublicFolioCollectionPreviewCached",
      ["salon()", 'salon("folios")', 'salon("threads")', "publicProfiles()", "home()"],
    ],
    [
      "app/(editorial)/askbox/_screen.tsx",
      "getGuestAskboxWorkCatalogCached",
      ["eventsIndex()", "home()", "searchFacets()"],
    ],
    [
      "app/(editorial)/askbox/_screen.tsx",
      "getGuestAskboxPeopleDirectoryCached",
      ["publicProfiles()", "home()", "searchFacets()"],
    ],
  ] as const;
  for (const [file, name, tags] of scopes) {
    const source = readFileSync("apps/web/src/" + file, "utf8");
    const start = source.indexOf(`async function ${name}(`);
    expect(start).toBeGreaterThanOrEqual(0);
    const scope = source.slice(start, source.indexOf("\n}", start));
    expect(scope).toContain('"use cache"');
    expect(scope).toContain('cacheLife("hours")');
    expect(scope).not.toContain('cacheLife("minutes")');
    expect(scope).toContain("cacheTag(");
    for (const tag of tags) expect(scope).toContain("CACHE_TAGS." + tag);
  }
});

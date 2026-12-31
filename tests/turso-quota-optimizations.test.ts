import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { countNetWords, extractReviewExcerpt, extractVisibleText } from "@powlshaw/contracts";
import { loadPrologueData } from "../apps/web/src/server/queries/prologue";
import { loadSalonFoliosView, parseSalonFoliosQuery } from "../apps/web/src/server/salon/folios";
import { loadWorkReadingView } from "../apps/web/src/server/works/reading";
import { buildWorkWriteTags } from "../apps/web/src/server/works/write-cache";
import { isDefaultAskboxListing, loadAskboxPage } from "../apps/web/src/server/askbox/page";
import {
  sanitizeCompiledCss,
  sanitizeReadingCss,
  scopeWorkskinCss,
} from "../apps/web/src/lib/server/workskin-sandbox";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { getReviewEventView, getReviewsIndexView } from "../apps/web/src/server/reviews/queries";
import { computeAdjacentNavigation, loadWorkBySlug } from "../apps/web/src/server/works/adjacent";
import {
  createP2Database,
  seedUser,
  seedAuthor,
  seedEvent,
  seedTrack,
  seedReview,
  seedSubmission,
  seedSalonPost,
  seedSiteSetting,
  seedWork,
  seedWorkAuthor,
} from "./helpers/p2-db";
import { loadAllPublicBulletins, loadHomePageData } from "../apps/web/src/server/queries/home";
import { loadWorksFeed } from "../apps/web/src/server/seo/feed";
import { loadAuthorProfile } from "../apps/web/src/server/auth/author-profile";
import { searchPublicGroups } from "../apps/web/src/server/queries/search";

vi.mock("server-only", () => ({}));
vi.mock("@/server/db", () => ({ getDatabase: async () => ({ client }) }));
vi.mock("@/server/auth/session", () => ({}));
vi.mock("@/server/http/percent-decode", () => import("../apps/web/src/server/http/percent-decode"));
vi.mock("@/server/works/ids", () => import("../apps/web/src/server/works/ids"));
vi.mock("@/server/works/manuscript-access", () => ({}));
vi.mock("@/server/works/reading", () => ({ loadWorkReadingView: vi.fn() }));

let client: Awaited<ReturnType<typeof createP2Database>>["client"];
beforeEach(async () => {
  client = (await createP2Database()).client;
});
afterEach(() => {
  vi.restoreAllMocks();
  client.close();
});
async function plan(sql: string) {
  return (
    await client.execute({
      sql: "EXPLAIN QUERY PLAN " + sql,
      args: Array(sql.match(/\?/g)?.length ?? 0).fill(null),
    })
  ).rows
    .map((row) => row["detail"])
    .join("\n");
}
function trace() {
  const spy = vi.spyOn(client, "execute");
  return (pattern: RegExp) =>
    spy.mock.calls
      .map(([q]: [string | { sql: string }, ...unknown[]]) => (typeof q === "string" ? q : q.sql))
      .filter((q) => !q.startsWith("EXPLAIN") && pattern.test(q));
}
it("reads all prologue settings once and keeps ordinary work writes off the gate", async () => {
  await seedSiteSetting(client, "prologue.audio_asset_key", "/audio/prologue/theme.mp3");
  await seedSiteSetting(client, "prologue.epigraph_pool", ["one", "two"]);
  const queries = trace();
  expect(await loadPrologueData(client)).toMatchObject({
    epigraphPool: ["one", "two"],
    audioAssetKey: "/audio/prologue/theme.mp3",
  });
  const settings = queries(/FROM site_settings/);
  expect(settings).toHaveLength(1);
  expect(await plan(settings[0]!)).toContain("SEARCH site_settings");
  const tags = buildWorkWriteTags({ workSlug: "sample" });
  expect(tags).toContain("home");
  expect(tags).not.toContain("prologue");
});

it("skips both chronicle queries only in the web home projection", async () => {
  await seedEvent(client, { category: "special_event", status: "archived" });
  const queries = trace();
  const chronicle = /SELECT edition_number, title, created_at|GROUP BY event_year/;
  const now = Date.UTC(2026, 11, 1);
  const web = await loadHomePageData(client, now, { includeChronicle: false });
  expect(queries(chronicle)).toHaveLength(0);
  const full = await loadHomePageData(client, now);
  expect(queries(chronicle)).toHaveLength(2);
  expect(full.chronicleSpecialYears).toHaveLength(1);
  expect(web).toEqual({ ...full, chronicleEditions: [], chronicleSpecialYears: [] });
});

it("infers folio existence from visible results and bounds empty-page probes", async () => {
  await seedWork(client, { slug: "folio", visibility: "published" });
  await client.execute("UPDATE works SET folio_listed = 1");
  const queries = trace();
  const probes = /SELECT (?:1|COUNT\(\*\) AS total) FROM works w WHERE w.folio_listed/;
  const full = await loadSalonFoliosView(client, null, parseSalonFoliosQuery());
  expect(full.entries).toHaveLength(1);
  expect(full.hasAny).toBe(true);
  expect(queries(probes)).toHaveLength(0);
  const empty = await loadSalonFoliosView(client, null, parseSalonFoliosQuery({ motif: "other" }));
  expect(empty.entries).toHaveLength(0);
  expect(empty.hasAny).toBe(true);
  expect(queries(probes)).toEqual([expect.stringMatching(/^SELECT 1 .*LIMIT 1$/)]);
});

it("loads only public metadata and claimed pen names without reading the body", async () => {
  const webRequire = createRequire(new URL("../apps/web/package.json", import.meta.url));
  vi.doMock(webRequire.resolve("next/cache"), () => ({ cacheLife: vi.fn(), cacheTag: vi.fn() }));
  const { loadWorkMetadata } = await import("../apps/web/src/app/(book)/works/_loader");
  const workId = await seedWork(client, {
    slug: "paper",
    subtitleHook: "hook",
    allowRobotsIndex: 1,
  });
  const userId = await seedUser(client);
  const signed = await seedAuthor(client, { displayName: "Signed", claimedByUserId: userId });
  const unclaimed = await seedAuthor(client, { displayName: "Unclaimed" });
  await seedWorkAuthor(client, { workId, authorId: signed });
  await seedWorkAuthor(client, { workId, authorId: unclaimed, role: "coauthor", sortOrder: 1 });
  await seedWork(client, { slug: "restricted", visibility: "members_only" });
  const queries = trace();
  expect(await loadWorkMetadata("%70aper")).toEqual({
    title: "paper",
    description: "hook",
    authors: [{ name: "Signed" }],
    allowRobotsIndex: true,
  });
  expect(await loadWorkMetadata("restricted")).toBeNull();
  expect(await loadWorkMetadata("bad%")).toBeNull();
  const reads = queries(/SELECT/);
  expect(reads).toHaveLength(2);
  for (const sql of reads)
    expect(sql).not.toMatch(/\*|content_html|comments|work_marks|salon_posts/);
});

it("shares even a missing primary event and filters narrow salon backlinks in SQL", async () => {
  const workId = await seedWork(client, { slug: "essay", visibility: "published" });
  const userId = await seedUser(client);
  for (const visibility of ["public", "members_only"] as const) {
    await seedSalonPost(client, {
      userId,
      visibility,
      referencedWorkIds: [workId],
      bodyHtml: "",
      bodyMarkdown: "fallback",
    });
  }
  const queries = trace();
  const guest = await loadWorkReadingView(client, { slug: "essay", viewer: null });
  expect(guest?.backlinks.totalSalonEchoCount).toBe(1);
  expect(guest?.backlinks.salonEchoes[0]?.excerpt).toBe("fallback");
  expect(queries(/FROM event_submissions es\s+JOIN events e/)).toHaveLength(1);
  const sql = queries(/FROM salon_posts/)[0]!;
  expect(sql).not.toMatch(/SELECT\s+\*|source_ref_json/);
  expect(sql).toContain("visibility = 'public'");
  expect(sql).toContain("(source_work_id = ? OR referenced_work_ids_json LIKE ?)");
  const member = await loadWorkReadingView(client, {
    slug: "essay",
    viewer: { id: userId, status: "active" },
  });
  expect(member?.backlinks.totalSalonEchoCount).toBe(2);
});

it("bypasses PostCSS for empty authored and compiled styles", async () => {
  const webRequire = createRequire(new URL("../apps/web/package.json", import.meta.url));
  const parser = vi.spyOn(webRequire("postcss"), "parse");
  const options = { workId: "id", workSlug: "essay" };
  expect(scopeWorkskinCss("  ", options)).toEqual({ css: "", warnings: [] });
  expect(sanitizeCompiledCss("", options)).toBe("");
  expect(await sanitizeReadingCss("  ", options)).toBe("");
  expect(parser).not.toHaveBeenCalled();
  const css = ".work-skin-canvas .ws-note { color: red }";
  expect(await sanitizeReadingCss(css, options)).toContain(".ws-note");
  const compiled = scopeWorkskinCss(".note { color: red }", options).css;
  expect(parser).toHaveBeenCalled();
  expect(await sanitizeReadingCss(compiled, options)).toBe(sanitizeCompiledCss(compiled, options));
});

it("keeps targeted Askbox pages out of the default listing and resolves an event once", async () => {
  expect(isDefaultAskboxListing({ mode: "work" })).toBe(true);
  for (const input of [
    { q: "" },
    { page: 2 },
    { event: "event" },
    { ref: "question" },
    { tab: "sent" as const },
  ]) {
    expect(isDefaultAskboxListing(input)).toBe(false);
  }
  await seedEvent(client, { slug: "event" });
  const queries = trace();
  await loadAskboxPage(client, null, { event: "event" });
  expect(queries(/SELECT id,slug,title FROM events WHERE slug/)).toHaveLength(1);
  const sql = queries(/JOIN eligible x/)[0]!;
  expect(sql).not.toMatch(/i\.\*|answer_markdown/);
  expect(sql).toContain("CASE WHEN i.is_anonymous=0 THEN i.sender_user_id END");
});

it("streams home and RSS from the recent publication index and comments from the live date index", async () => {
  const queries = trace();
  await loadHomePageData(client);
  await loadWorksFeed(client, "https://example.com");
  const works = queries(/FROM works w.*\s+WHERE w.visibility = 'published'/);
  expect(works).toHaveLength(2);
  for (const sql of works) {
    const explain = await plan(sql);
    expect(explain).toContain("idx_works_recent_public");
    expect(explain).not.toContain("TEMP B-TREE");
  }
  const comments = await plan(queries(/FROM comments c\s/)[0]!);
  expect(comments).toMatch(
    /SCAN c USING INDEX idx_comments_created_live[\s\S]*SEARCH w USING INDEX/,
  );
});
it("uses indexed reviewer and historical judge branches for projection and invalidation", async () => {
  const id = await seedUser(client);
  await client.execute({
    sql: "UPDATE users SET public_profile_slug='profile' WHERE id=?",
    args: [id],
  });
  await seedAuthor(client, { claimedByUserId: id });
  const queries = trace();
  await loadAuthorProfile(client, "profile");
  const reviews = queries(/FROM reviews\s/);
  expect(reviews).toHaveLength(2);
  for (const sql of reviews) {
    const explain = await plan(sql);
    expect(sql).toContain("UNION ALL");
    expect(explain).toContain("idx_reviews_reviewer_live");
    expect(explain).toContain("idx_event_judges_author");
    expect(explain).toContain("idx_reviews_judge_live");
  }
});
it("materializes one event vote aggregation without correlated review counts", async () => {
  const source = readFileSync("apps/web/src/app/(editorial)/desk/curator/_data.ts", "utf8");
  const sql = source.match(/WITH vote_stats AS [^\x60]+/)?.[0];
  expect(sql).toBeDefined();
  const explain = await plan(sql!);
  expect(explain).toContain("MATERIALIZE vote_stats");
  expect(explain).toContain("idx_reviews_event_live");
  expect(explain).not.toContain("CORRELATED");
});
it("drives all four JSON lookups from the array into an indexed work probe", async () => {
  const sources = [
    "app/(editorial)/desk/_data.ts",
    "app/api/desk/claims/route.ts",
    "server/salon/collections.ts",
  ]
    .map((f) => readFileSync("apps/web/src/" + f, "utf8"))
    .join("\n");
  const joins =
    sources.match(/FROM json_each\([^)]+\) j CROSS JOIN works w ON w\.(?:slug|id)=j.value/g) ?? [];
  expect(joins).toHaveLength(4);
  for (const join of joins)
    expect(
      await plan(
        "SELECT w.title " +
          join.replace("c.target_work_ids_json", "?") +
          " WHERE w.visibility IN ('published','members_only') ORDER BY j.key",
      ),
    ).toMatch(/SCAN j VIRTUAL TABLE[\s\S]*SEARCH w USING INDEX/);
});
it("scans literal tokens once per request and skips unrelated groups for mentions", async () => {
  const queries = trace();
  await searchPublicGroups(client, null, "!");
  expect(queries(/FROM search_documents_fts/)).toHaveLength(1);
  const n = queries(/FROM search_documents /).length;
  await searchPublicGroups(client, null, "!", 5, "works");
  expect(queries(/FROM search_documents /)).toHaveLength(n + 1);
});
it("orders published bulletins with stable safe anchors, recognizes older version headings and omits private fields", async () => {
  const actor = await seedUser(client);
  for (const [id, pinned, date, detail] of [
    ["bulletin-site-changelog", 1, "2026-01-01", null],
    ["private-a", 0, "2026-02-01", null],
    ["private-b", 0, "2026-02-01", '<h3 class="v"> V2.0</h3>'],
    ["future", 1, "2027-01-01", null],
  ] as const) {
    await client.execute({
      sql: "INSERT INTO bulletins (id,body_md,body_html,detail_html,author_user_id,is_pinned,published_at,created_at) VALUES (?,'','text',?,?,?,?,?)",
      args: [id, detail, actor, pinned, date, date],
    });
  }
  const rows = await loadAllPublicBulletins(client, "2026-02-01");
  expect(rows.map((r) => r.anchorId)).toEqual([
    "site-changelog",
    ...["private-b", "private-a"].map(
      (id) => "b-" + createHash("sha256").update(id).digest("hex").slice(0, 10),
    ),
  ]);
  expect(rows.map((r) => r.isChangelog)).toEqual([true, true, false]);
  expect(rows[0]).toEqual({
    anchorId: "site-changelog",
    isPinned: true,
    isChangelog: true,
    bodyHtml: "text",
    detailHtml: null,
    publishedAt: "2026-01-01",
  });
  expect(JSON.stringify(rows)).not.toMatch(/private-|author_user_id/);
  expect(JSON.stringify(rows)).not.toContain(actor);
});
it("wraps standalone neighbors with bounded indexed slug probes", async () => {
  for (const slug of ["aa", "bb", "cc"]) await seedWork(client, { slug, visibility: "published" });
  const queries = trace();
  const nav = await computeAdjacentNavigation(client, {
    work: (await loadWorkBySlug(client, "aa"))!,
    viewerMember: null,
  });
  expect(nav.prevWork?.slug).toBe("cc");
  expect(nav.nextWork?.slug).toBe("bb");
  const probes = queries(/ORDER BY slug (DESC|ASC)/);
  expect(probes).toHaveLength(3);
  for (const probe of probes) {
    const explain = await plan(probe);
    expect(explain).toContain("SEARCH works USING INDEX works_slug_unique");
    expect(explain).not.toContain("TEMP B-TREE");
  }
});
it("materializes overview works once and fetches only page and target bodies with global numbering", async () => {
  const eventId = await seedEvent(client, { slug: "event", status: "review" });
  const trackId = await seedTrack(client, { eventId, slug: "track" });
  for (const slug of ["aa", "bb", "cc"]) {
    const workId = await seedWork(client, { id: slug, slug, visibility: "published" });
    const submissionId = await seedSubmission(client, { eventId, trackId, workId });
    await seedReview(client, {
      eventId,
      trackId,
      submissionId,
      bodyMarkdown: slug + " &lt;word&gt; <details>hidden</details>",
    });
  }
  const queries = trace();
  await getReviewsIndexView(client);
  expect(await plan(queries(/WITH visible_works/)[0]!)).toContain("MATERIALIZE visible_works");
  const view = await getReviewEventView(client, {
    eventSlug: "event",
    trackSlug: "track",
    page: { offset: 1, limit: 1, target: "cc" },
  });
  expect(view?.totalWorksInTrack).toBe(3);
  expect(
    view?.workGroups.map((g) => [
      g.work.kind === "work" ? g.work.indexLabel : null,
      g.reviews.length,
    ]),
  ).toEqual([
    ["2", 1],
    ["3", 1],
  ]);
  const body = "bb &lt;word&gt; <details>hidden</details>";
  const excerpt = extractReviewExcerpt(extractVisibleText(body, "count"));
  expect(view?.workGroups[0]?.reviews[0]).toMatchObject({
    excerpt60To85: excerpt,
    netWordCount: countNetWords(body),
  });
  expect(Object.values(view!.matrixRows[0]!.cellsByReviewerKey)[0]?.excerpt85).toBe(excerpt);
  expect(queries(/r.body_markdown/)[0]).toContain("r.submission_id IN");
});

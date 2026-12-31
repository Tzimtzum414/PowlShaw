import "server-only";
import { canPlanEvents } from "@/server/auth/management";

import { cacheLife, cacheTag } from "next/cache";
import { connection } from "next/server";
import { CACHE_TAGS, type ReviewEventViewDto, type ReviewWorkGroupDto } from "@powlshaw/contracts";
import {
  loadEventPublicAskbox,
  type EventPublicAskboxEntry,
} from "@/app/(editorial)/_lib/events-data";
import { getDatabase } from "@/server/db";
import {
  getReviewEventView,
  getReviewsIndexView,
  loadReviewWorkspace,
  projectReviewEventView,
  type ReviewWorkspace,
  type ReviewsIndexView,
} from "@/server/reviews/queries";

export const REVIEWS_PAGE_BATCH_SIZE = 30;

/**
 * Round 6 data migration moved three archived fifth-edition friendship works into
 * the main edition's `友谊赛` track. Their old review bookmarks still arrive with
 * `legacy-5-friendship`, so only these exact works are re-pointed; every other
 * archived bookmark keeps its own event (the star-girl work still lives there).
 */
export const LEGACY_FRIENDSHIP_REVIEW_ALIAS = {
  eventSlug: "legacy-5-friendship",
  archivedTrackSlug: "legacy-5-friendship-special",
  targetEventSlug: "legacy-5",
  targetTrackSlug: "legacy-5-friendship",
  workSlugs: ["legacy-5-79c23dff", "legacy-5-b6e0d944", "legacy-5-33132594"],
} as const;

export interface ReviewDeepLinkAlias {
  readonly eventSlug: string;
  readonly trackSlug: string;
  readonly workSlug: string;
}

/** Pure matcher; the caller still has to confirm the target in the public projection. */
export function resolveLegacyFriendshipAlias(input: {
  readonly eventSlug: string;
  readonly workSlug?: string | null | undefined;
  readonly trackSlug?: string | null | undefined;
}): ReviewDeepLinkAlias | null {
  if (input.eventSlug !== LEGACY_FRIENDSHIP_REVIEW_ALIAS.eventSlug) return null;
  const workSlug = input.workSlug ?? "";
  if (!LEGACY_FRIENDSHIP_REVIEW_ALIAS.workSlugs.some((slug) => slug === workSlug)) return null;
  const trackSlug = input.trackSlug ?? null;
  if (
    trackSlug !== null &&
    trackSlug.length > 0 &&
    trackSlug !== LEGACY_FRIENDSHIP_REVIEW_ALIAS.archivedTrackSlug
  ) {
    return null;
  }
  return {
    eventSlug: LEGACY_FRIENDSHIP_REVIEW_ALIAS.targetEventSlug,
    trackSlug: LEGACY_FRIENDSHIP_REVIEW_ALIAS.targetTrackSlug,
    workSlug,
  };
}

export function reviewWorkspaceKey(input: {
  readonly eventSlug: string;
  readonly trackSlug: string;
  readonly workSlug?: string | undefined;
}): string {
  return [input.eventSlug, input.trackSlug, input.workSlug ?? ""].join(":");
}

export interface ReviewEventPageBundle {
  readonly view: ReviewEventViewDto;
  readonly totalWorksInTrack: number;
  readonly hasMoreGroups: boolean;
  /**
   * The deep-linked target when it sits past the continuous first batch. It is
   * deliberately kept out of `view.workGroups`: the client derives its next
   * `offset` from the rendered batch, so an injected group would shift the cursor.
   */
  readonly pinnedGroup: ReviewWorkGroupDto | null;
  readonly canPlanEvents: boolean;
  readonly viewerOwnAuthors: readonly {
    readonly slug: string;
    readonly displayName: string;
  }[];
  readonly viewerReviewedWorkSlugs: readonly string[];
  readonly askboxItems: readonly EventPublicAskboxEntry[];
}

async function getReviewsIndexCached(): Promise<ReviewsIndexView> {
  "use cache";
  cacheLife("hours");
  cacheTag(
    CACHE_TAGS.reviewsIndex(),
    CACHE_TAGS.eventsIndex(),
    CACHE_TAGS.publicProfiles(),
    "works-index",
    "home",
  );
  const handle = await getDatabase();
  return getReviewsIndexView(handle.client);
}

export async function loadReviewsOverviewData(): Promise<ReviewsIndexView> {
  await connection();
  return getReviewsIndexCached();
}

function tagReviewWorkspace(eventSlug: string, eventId?: string) {
  try {
    cacheTag(CACHE_TAGS.event(eventSlug), CACHE_TAGS.reviewsIndex(), CACHE_TAGS.publicProfiles());
  } catch {
    cacheTag(CACHE_TAGS.reviewsIndex(), CACHE_TAGS.publicProfiles());
  }
  if (typeof eventId === "string" && eventId.length > 0) {
    try {
      cacheTag(CACHE_TAGS.reviews(eventId));
    } catch {
      // Ignore invalid legacy id formats
    }
  }
}

async function loadGuestReviewWorkspaceCached(eventSlug: string) {
  "use cache";
  const { client } = await getDatabase();
  const workspace = await loadReviewWorkspace(client, eventSlug);
  if (workspace?.event.status === "archived") cacheLife("days");
  else cacheLife("hours");
  tagReviewWorkspace(eventSlug, workspace?.eventId);
  return workspace;
}

async function loadPublicReviewEventViewCached(
  workspace: ReviewWorkspace,
  trackSlug?: string,
): ReturnType<typeof getReviewEventView> {
  "use cache";
  tagReviewWorkspace(workspace.event.slug, workspace.eventId);
  const { client } = await getDatabase();
  const view = await projectReviewEventView(client, workspace, {
    ...(trackSlug ? { trackSlug } : {}),
    page: { offset: 0, limit: REVIEWS_PAGE_BATCH_SIZE },
  });
  if (view?.event.status === "archived") cacheLife("days");
  else cacheLife("hours");
  return view;
}

async function loadGuestReviewEventView(eventSlug: string, requested?: string) {
  const workspace = await loadGuestReviewWorkspaceCached(eventSlug);
  if (!workspace) return null;
  const trackSlug = workspace.tracks.find((track) => track.slug === requested)?.slug;
  return loadPublicReviewEventViewCached(workspace, trackSlug);
}

export async function loadPaginatedReviewWorkGroups(options: {
  readonly eventSlug: string;
  readonly trackSlug: string;
  readonly offset: number;
  readonly limit?: number;
  readonly actorId?: string | undefined;
  /** Trusted Core view already proved an active viewer; otherwise the same row is re-checked. */
  readonly viewerIsActive?: boolean | undefined;
  /** Locate this work inside the already-published, already-ordered track set. */
  readonly targetWorkSlug?: string | undefined;
  /** Fetch only the located target; the continuous batch stays empty. */
  readonly targetOnly?: boolean | undefined;
}): Promise<{
  readonly groups: readonly ReviewWorkGroupDto[];
  readonly matrixRows: ReviewEventViewDto["matrixRows"];
  readonly totalWorks: number;
  readonly hasMore: boolean;
  readonly targetGroup: ReviewWorkGroupDto | null;
}> {
  const handle = await getDatabase();
  const client = handle.client;
  const limit = options.targetOnly
    ? 0
    : Math.max(1, Math.min(options.limit ?? REVIEWS_PAGE_BATCH_SIZE, 60));
  // Core owns visibility, identity and ordering, including all continuation pages.
  const view = await getReviewEventView(client, {
    eventSlug: options.eventSlug,
    trackSlug: options.trackSlug,
    page: { offset: options.offset, limit, target: options.targetWorkSlug },
    ...(options.actorId ? { actorId: options.actorId } : {}),
  });
  const all = view?.activeTrackSlug === options.trackSlug ? view.workGroups : [];
  const totalWorks =
    view?.activeTrackSlug === options.trackSlug ? (view.totalWorksInTrack ?? 0) : 0;
  const groups = all.filter(
    (g) =>
      g.work.kind === "work" &&
      Number(g.work.indexLabel) > options.offset &&
      Number(g.work.indexLabel) <= options.offset + limit,
  );
  const target = all.find(
    (g) => g.work.kind === "work" && g.work.workSlug === options.targetWorkSlug,
  );
  const groupKeys = new Set(groups.map((group) => group.groupKey));
  return {
    groups,
    matrixRows: view?.matrixRows.filter((row) => groupKeys.has(row.rowKey)) ?? [],
    totalWorks,
    hasMore: !options.targetOnly && options.offset + groups.length < totalWorks,
    targetGroup: target && !groups.includes(target) ? target : null,
  };
}

/**
 * Confirms an aliased deep link through the very same public projection used to
 * render the receiving page: same event, same track, not withdrawn, published,
 * every credit revealed, judged with the caller's actual viewer context. A link
 * parameter never upgrades into a read grant.
 */
export async function confirmReviewDeepLinkTarget(input: {
  readonly eventSlug: string;
  readonly trackSlug: string;
  readonly workSlug: string;
  readonly actorId?: string | undefined;
}): Promise<boolean> {
  const handle = await getDatabase();
  const view = await getReviewEventView(handle.client, {
    eventSlug: input.eventSlug,
    trackSlug: input.trackSlug,
    page: { offset: 0, limit: 0, target: input.workSlug },
    ...(input.actorId === undefined ? {} : { actorId: input.actorId }),
  });
  if (view === null) return false;
  // Presence in the already-qualified public projection is the whole check: no body,
  // no `reveal` parameter and no wider read is needed to decide the destination.
  return view.workGroups.some(
    (group) => group.work.kind === "work" && group.work.workSlug === input.workSlug,
  );
}

export async function loadReviewEventPageBundle(options: {
  readonly eventSlug: string;
  readonly trackSlug?: string | undefined;
  /** Resolve off-page links separately to keep the first batch cacheable. */
  readonly initialWorkSlug?: string | undefined;
  readonly actor: { readonly id: string; readonly role: "member" | "curator" | "admin" } | null;
}): Promise<ReviewEventPageBundle | null> {
  await connection();
  const member =
    options.actor === null ? null : { actor: options.actor, client: (await getDatabase()).client };

  const view = member
    ? await getReviewEventView(member.client, {
        eventSlug: options.eventSlug,
        actorId: member.actor.id,
        page: { offset: 0, limit: REVIEWS_PAGE_BATCH_SIZE },
        ...(options.trackSlug ? { trackSlug: options.trackSlug } : {}),
      })
    : await loadGuestReviewEventView(options.eventSlug, options.trackSlug);

  if (!view) return null;

  const totalWorksInTrack = view.totalWorksInTrack ?? view.workGroups.length;
  const hasMoreGroups = totalWorksInTrack > view.workGroups.length;
  const { initialWorkSlug } = options;
  const [planner, askboxItems, viewerAux, pinned] = await Promise.all([
    member ? canPlanEvents(member.client, member.actor.id) : false,
    member
      ? loadEventPublicAskbox(member.client, options.eventSlug, "member")
      : loadEventPublicAskbox(null, options.eventSlug, "guest"),
    member
      ? member.client.execute({
          sql: "SELECT slug, display_name FROM authors WHERE claimed_by_user_id = ? ORDER BY created_at ASC",
          args: [member.actor.id],
        })
      : null,
    hasMoreGroups &&
    initialWorkSlug &&
    !view.workGroups.some(
      (group) => group.work.kind === "work" && group.work.workSlug === initialWorkSlug,
    )
      ? loadPaginatedReviewWorkGroups({
          eventSlug: options.eventSlug,
          trackSlug: view.activeTrackSlug,
          actorId: options.actor?.id,
          offset: 0,
          targetOnly: true,
          targetWorkSlug: initialWorkSlug,
        })
      : null,
  ]);
  const pinnedGroup = pinned?.targetGroup ?? null;

  const viewerOwnAuthors = viewerAux
    ? viewerAux.rows.map((r) => ({
        slug: String(r["slug"] ?? ""),
        displayName: String(r["display_name"] ?? ""),
      }))
    : [];

  const authored = new Set(view.viewerState?.myAuthoredReviewRefs);
  const visibleGroups = pinnedGroup ? [...view.workGroups, pinnedGroup] : view.workGroups;
  const viewerReviewedWorkSlugs = visibleGroups.flatMap((group) =>
    group.work.kind === "work" && group.reviews.some((r) => authored.has(r.reviewRef))
      ? [group.work.workSlug]
      : [],
  );

  return {
    view,
    totalWorksInTrack,
    hasMoreGroups,
    pinnedGroup,
    canPlanEvents: planner,
    viewerOwnAuthors,
    viewerReviewedWorkSlugs,
    askboxItems,
  };
}

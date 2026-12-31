/**
 * 04 §3.2 — four-way silent intertextual backlinks at the foot of `/works/[slug]`.
 *
 * V6.0 freezes the 50-table schema without `anthologies` / `anthology_entries`,
 * so the only real "volume" a work can belong to is an event edition
 * (`event_submissions` → `events`). The four-way block therefore returns:
 *
 * 1. `volume` — the latest event edition this work was submitted to
 *    (powlshaw main → `/powlshaw/<edition_number>`, special event →
 *    `/events/<slug>`),
 * 2. `eventReviews` — non-deleted judge reviews of this work in that same event,
 * 3. `salonEchoes` — salon posts that reference the work (automatic
 *    `referenced_work_ids_json` mention or explicit `source_work_id`), and
 * 4. the reader's own marks, assembled by `reading.ts` (`markSummary`).
 *
 * Audience rules: `salon_posts.visibility = 'members_only'` is stripped for
 * guests before the cap is applied, and `totalSalonEchoCount` counts only rows
 * the current audience can open. `events` has no visibility column in the
 * frozen schema, so a volume title/edition number is public event metadata and
 * never discloses a members-only work.
 */
import {
  type EventCategory,
  type SalonChannel,
  type SalonPostRow,
  type WorkBacklinksDto,
  type WorkRow,
} from "@powlshaw/contracts";

import type { LibsqlClient } from "../db/index.ts";
import {
  isActiveViewer,
  isoDay,
  plainText,
  sha256Hex,
  loadPrimaryEvent,
  type PrimaryWorkEvent,
  type WorksViewer,
} from "./adjacent.ts";

const SALON_ECHO_CAP = 6;
const SALON_EXCERPT_MAX = 120;

export interface ComputeBacklinksOptions {
  readonly primaryEvent?: PrimaryWorkEvent | null;
  readonly work: WorkRow;
  /** `null` for guests; only `status === "active"` counts as a member. */
  readonly viewerMember: WorksViewer | null;
}

function readReferencedWorkIds(raw: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((value): value is string => typeof value === "string" && value.length > 0);
}

function volumeHref(category: EventCategory, slug: string, editionNumber: number | null): string {
  if (category === "powlshaw_main" && editionNumber !== null) return `/powlshaw/${editionNumber}`;
  return `/events/${slug}`;
}

async function countEventReviews(
  client: LibsqlClient,
  eventId: string,
  workId: string,
): Promise<number> {
  const result = await client.execute({
    sql: `SELECT COUNT(*) AS total
            FROM reviews r
            JOIN event_submissions es ON es.id = r.submission_id
           WHERE r.event_id = ?
             AND es.work_id = ? AND es.event_id = r.event_id AND es.track_id = r.track_id AND es.advancement_status <> 'withdrawn'
             AND r.deleted_at IS NULL`,
    args: [eventId, workId],
  });
  const row = result.rows[0];
  return row === undefined ? 0 : Number(row.total ?? 0) || 0;
}

type SalonEchoCandidate = Pick<
  SalonPostRow,
  | "id"
  | "channel"
  | "title"
  | "display_name"
  | "created_at"
  | "last_activity_at"
  | "source_work_id"
  | "referenced_work_ids_json"
  | "body_html"
>;

function salonHref(channel: SalonChannel, postId: string): string {
  return channel === "threads" ? `/salon/threads/${postId}` : `/salon/notes#note-${postId}`;
}

function excerptOf(html: string): string {
  const text = plainText(html);
  const chars = Array.from(text);
  if (chars.length <= SALON_EXCERPT_MAX) return text;
  return `${chars
    .slice(0, SALON_EXCERPT_MAX - 2)
    .join("")
    .trimEnd()}……`;
}

async function loadSalonEchoes(
  client: LibsqlClient,
  work: WorkRow,
  viewer: WorksViewer | null,
): Promise<{ echoes: WorkBacklinksDto["salonEchoes"]; total: number }> {
  const result = await client.execute({
    sql: `SELECT id, channel, title, display_name, created_at, last_activity_at,
                 source_work_id, referenced_work_ids_json,
                 COALESCE(NULLIF(body_html, ''), body_markdown) AS body_html
            FROM salon_posts
           WHERE deleted_at IS NULL
             ${isActiveViewer(viewer) ? "" : "AND visibility = 'public'"}
             AND (source_work_id = ? OR referenced_work_ids_json LIKE ?)`,
    args: [work.id, `%${work.id}%`],
  });

  // LIKE is only a prefilter. Check exact ids before counting or applying the cap.
  const candidates = (result.rows as unknown as SalonEchoCandidate[]).filter(
    (post) =>
      post.source_work_id === work.id ||
      readReferencedWorkIds(post.referenced_work_ids_json).includes(work.id),
  );
  candidates.sort((left, right) => {
    if (left.last_activity_at !== right.last_activity_at)
      return left.last_activity_at > right.last_activity_at ? -1 : 1;
    if (left.id !== right.id) return left.id > right.id ? -1 : 1;
    return 0;
  });

  const echoes = candidates.slice(0, SALON_ECHO_CAP).map((post) => ({
    postRef: `s-${sha256Hex(`salon:${post.id}`).slice(0, 16)}`,
    channel: post.channel,
    title: post.title === null ? null : plainText(post.title) || null,
    excerpt: excerptOf(post.body_html),
    displayName: post.display_name,
    href: salonHref(post.channel, post.id),
    dateLabel: isoDay(post.created_at) ?? "",
  }));
  return { echoes, total: candidates.length };
}

/**
 * Compute the four-way backlink block. Never throws for malformed JSON: a
 * corrupt `referenced_work_ids_json` simply contributes no echoes.
 */
export async function computeBacklinks(
  client: LibsqlClient,
  options: ComputeBacklinksOptions,
): Promise<WorkBacklinksDto> {
  const { work, viewerMember } = options;
  const volume =
    options.primaryEvent === undefined
      ? await loadPrimaryEvent(client, work.id)
      : options.primaryEvent;
  const [eventReviewsCount, salon] = await Promise.all([
    volume === null ? Promise.resolve(0) : countEventReviews(client, volume.eventId, work.id),
    loadSalonEchoes(client, work, viewerMember),
  ]);

  return {
    volume:
      volume === null
        ? null
        : {
            category: volume.category,
            slug: volume.slug,
            title: volume.title,
            href: volume.currentRound
              ? "/powlshaw/current?e=" + encodeURIComponent(volume.slug)
              : volumeHref(volume.category, volume.slug, volume.editionNumber),
          },
    eventReviews:
      volume === null
        ? null
        : {
            count: eventReviewsCount,
            href: `/reviews/${volume.slug}#work-${work.slug}`,
          },
    salonEchoes: salon.echoes,
    totalSalonEchoCount: salon.total,
  };
}

import { z } from "@powlshaw/contracts";
import { resolveActor as getSession } from "../../../../../server/auth/session";
import { getDatabase } from "../../../../../server/db";
import { privateJson } from "../../../../../server/http/private-response";
import { readText } from "../../../../../server/http/request-body";
import { isReadingSlug } from "../../../../../server/reading/permissions";
import { requestReadingRebuild } from "../../../../../server/reading/reading-rebuild";

// An empty POST asks for a repair using the server's copy. A reading manager
// may reference their own pending upload, never a path, URL or replacement body.
const input = z.strictObject({
  chapterIndex: z.int().positive().optional(),
  contentRevision: z.int().positive().optional(),
  sourceJobId: z.uuid().optional(),
});

export async function POST(
  request: Request,
  context: { params: Promise<{ slug: string }> },
): Promise<Response> {
  const { slug } = await context.params;
  if (!isReadingSlug(slug)) return privateJson({ error: "not_found" }, 404);
  const { client } = await getDatabase();
  const actor = await getSession(client, request);
  if (!actor) return privateJson({ error: "unauthorized" }, 401);
  if (new URL(request.url).search || request.headers.get("sec-fetch-site") === "cross-site")
    return privateJson({ error: "invalid_input" }, 400);

  const body = await readText(request, 1024)
    .then((text) => input.parse(text.trim() ? JSON.parse(text) : {}))
    .catch(() => null);
  if (!body) return privateJson({ error: "invalid_input" }, 400);

  const result = await requestReadingRebuild(client, actor.id, slug, body);
  if ("error" in result) {
    const status = { not_found: 404, not_enrolled: 403, forbidden: 403, revision_changed: 409 };
    return privateJson(result, status[result.error]);
  }
  switch (result.status) {
    case "unavailable":
      return privateJson({ error: "not_found" }, 404);
    case "rate_limited":
      return privateJson(result, 429, { "retry-after": String(result.retryAfterSeconds) });
    case "deferred":
    case "retryable":
      return privateJson(result, 503);
    case "source_required":
    case "newer_version":
      return privateJson(result, 409);
    default:
      return privateJson(result);
  }
}

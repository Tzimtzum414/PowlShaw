/**
 * P5.3 — owner-only withdrawal. A bubble with another member's reply becomes
 * the `[批注已撤回]` placeholder so the thread keeps its context (07 §R4).
 */
import { isReadingSlug } from "../../../../../../server/reading/permissions";
import { authenticateRequest } from "../../../../../../server/auth/session-store";
import { getDatabase } from "../../../../../../server/db";
import { privateJson } from "../../../../../../server/http/private-response";
import { withdrawMarginBubble } from "../../../../../../server/reading/bubbles";
import { schedulePendingTagDrain } from "../../../../../../server/cache/drain";

export async function DELETE(
  request: Request,
  context: { params: Promise<{ slug: string; bubbleId: string }> },
): Promise<Response> {
  const { slug, bubbleId } = await context.params;
  if (!isReadingSlug(slug) || !bubbleId || bubbleId.length > 128)
    return privateJson({ error: "not_found" }, 404);
  const handle = await getDatabase();
  const { actor } = await authenticateRequest(handle.client, request);
  if (actor === null) return privateJson({ error: "unauthorized" }, 401);

  const outcome = await withdrawMarginBubble(handle.client, actor.id, bubbleId);
  if (!outcome.ok) {
    const retryAfter = outcome.retryAfterSeconds;
    return privateJson(
      { error: outcome.code },
      outcome.status,
      retryAfter === undefined ? undefined : { "retry-after": String(retryAfter) },
    );
  }
  schedulePendingTagDrain();
  return privateJson({ ok: true, placeholder: outcome.placeholder }, 200);
}

/**
 * P5.3 — 〔妙批〕/〔同感〕 reaction toggle (07 §3.3). Both directions are
 * idempotent on the `uniq_bubble_reaction` key.
 */
import { isReadingSlug } from "../../../../../../../server/reading/permissions";
import { readJson } from "../../../../../../../server/http/request-body";
import { toggleBubbleReactionInputSchema } from "@powlshaw/contracts";

import { authenticateRequest } from "../../../../../../../server/auth/session-store";
import { getDatabase } from "../../../../../../../server/db";
import { privateJson } from "../../../../../../../server/http/private-response";
import { toggleMarginBubbleReaction } from "../../../../../../../server/reading/bubbles";

export async function POST(
  request: Request,
  context: { params: Promise<{ slug: string; bubbleId: string }> },
): Promise<Response> {
  const { slug, bubbleId } = await context.params;
  if (!isReadingSlug(slug) || !bubbleId || bubbleId.length > 128)
    return privateJson({ error: "not_found" }, 404);
  const handle = await getDatabase();
  const { actor } = await authenticateRequest(handle.client, request);
  if (actor === null) return privateJson({ error: "unauthorized" }, 401);

  let raw: unknown;
  try {
    raw = await readJson(request);
  } catch {
    return privateJson({ error: "invalid_json" }, 400);
  }
  const record =
    typeof raw === "object" && raw !== null && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const parsed = toggleBubbleReactionInputSchema.safeParse({ ...record, bubbleRef: bubbleId });
  if (!parsed.success) return privateJson({ error: "invalid_input" }, 400);

  const outcome = await toggleMarginBubbleReaction(handle.client, actor.id, parsed.data);
  if (!outcome.ok) {
    const retryAfter = outcome.retryAfterSeconds;
    return privateJson(
      { error: outcome.code },
      outcome.status,
      retryAfter === undefined ? undefined : { "retry-after": String(retryAfter) },
    );
  }
  return privateJson(
    {
      ok: true,
      cleverCount: outcome.cleverCount,
      agreeCount: outcome.agreeCount,
      myClever: outcome.kind === "clever" ? outcome.active : null,
      myAgree: outcome.kind === "agree" ? outcome.active : null,
    },
    200,
  );
}

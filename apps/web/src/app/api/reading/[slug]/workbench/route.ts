/**
 * P5.2/P5.3 — `GET /api/reading/[slug]/workbench?chapter=N` (`07 §3.3`).
 *
 * One authenticated, `no-store` payload for the single-column reading room:
 * spoiler-masked TOC, current chapter, viewer enrollment and the visible bubbles.
 */
import { isReadingSlug } from "../../../../../server/reading/permissions";
import { NextResponse } from "next/server";
import { getDatabase } from "../../../../../server/db";
import { applySessionCookies, authenticateRequest } from "../../../../../server/auth/session-store";
import { privateJsonHeaders, privateJson } from "../../../../../server/http/private-response";
import { loadReadingWorkbench } from "../../../../../server/reading/workbench";

import { readingBodySql } from "../../../../../server/reading/permissions";

// Check an open excerpt without reloading chapter text, annotations or the TOC.
export async function HEAD(request: Request, context: { params: Promise<{ slug: string }> }) {
  const { slug } = await context.params;
  if (!isReadingSlug(slug)) return privateJson({ error: "not_found" }, 404);
  const { client } = await getDatabase();
  const { actor } = await authenticateRequest(client, request);
  const allowed =
    actor &&
    (
      await client.execute({
        sql: `SELECT 1 FROM reading_books b JOIN users viewer ON viewer.id=?
   LEFT JOIN reading_enrollments enr ON enr.book_id=b.id AND enr.user_id=viewer.id
   WHERE b.slug=? AND ${readingBodySql()} LIMIT 1`,
        args: [actor.id, slug],
      })
    ).rows.length > 0;
  return new Response(null, { status: allowed ? 204 : 404, headers: privateJsonHeaders() });
}

const STATUS_BY_REASON: Record<string, number> = {
  not_found: 404,
  login_required: 401,
  not_enrolled: 403,
  invalid_input: 400,
};

function respond(
  payload: unknown,
  status: number,
  token: string | null,
  sessionExpiresAt: Date | null,
): Response {
  const response = new NextResponse(JSON.stringify(payload), {
    status,
    headers: privateJsonHeaders({ "content-type": "application/json" }),
  });
  if (token !== null && sessionExpiresAt !== null) {
    applySessionCookies(response, token, sessionExpiresAt);
  }
  return response;
}

export async function GET(
  request: Request,
  context: { params: Promise<{ slug: string }> },
): Promise<Response> {
  const { slug } = await context.params;
  if (!isReadingSlug(slug)) return privateJson({ error: "not_found" }, 404);
  const handle = await getDatabase();
  const { token, actor, sessionExpiresAt } = await authenticateRequest(handle.client, request);
  if (!actor) return respond({ error: "unauthorized" }, 401, null, null);

  const rawChapter = new URL(request.url).searchParams.get("chapter");
  let chapterIndex: number | null = null;
  if (rawChapter !== null) {
    const value = Number(rawChapter);
    if (!Number.isInteger(value) || value < 1)
      return respond({ error: "invalid_input" }, 400, token, sessionExpiresAt);
    chapterIndex = value;
  }

  const result = await loadReadingWorkbench(handle.client, actor.id, slug, chapterIndex);
  if (!result.ok) {
    return respond(
      { error: result.reason },
      STATUS_BY_REASON[result.reason] ?? 400,
      token,
      sessionExpiresAt,
    );
  }
  return respond(result.workbench, 200, token, sessionExpiresAt);
}

import { resolveWanderQuote } from "@powlshaw/contracts";
import { getDatabase } from "../../../../../server/db";
import { isPublicWorkSlug } from "../../../../../server/works/ids";

import { burstLimit } from "../../../../../server/http/burst";

const limitQuotes = burstLimit(120);

export async function GET(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const headers = { "Cache-Control": "no-store" };
  const unavailable = () => Response.json({ status: "unavailable" }, { headers });
  if (request.url.length > 1536 || !isPublicWorkSlug(slug)) return unavailable();
  const query = new URL(request.url).searchParams;
  if (query.size > 6 || query.toString().length > 256) return unavailable();
  const chapter = query.get("ch");
  const integer = (key: string) => {
    const values = query.getAll(key);
    const raw = values[0] ?? "";
    return values.length === 1 && /^\d{1,10}$/.test(raw) ? Number(raw) : NaN;
  };
  const ref = {
    textVersion: integer("tv"),
    paragraphIndex: integer("p"),
    offsetStart: integer("s"),
    offsetEnd: integer("e"),
  };
  const version = integer("rev");
  if (
    query.size !== (chapter === null ? 5 : 6) ||
    query.getAll("ch").length > 1 ||
    (chapter !== null && !/^[a-z0-9-]{1,80}$/.test(chapter)) ||
    !Number.isSafeInteger(version) ||
    version < 1 ||
    version > 2147483647 ||
    ref.paragraphIndex > 2147483647 ||
    ref.offsetEnd > 2147483647 ||
    ref.offsetEnd <= ref.offsetStart ||
    ref.offsetEnd - ref.offsetStart > 280 ||
    ref.textVersion !== 1 ||
    !Object.values(ref).every(Number.isSafeInteger) ||
    limitQuotes(request.headers)
  )
    return unavailable();
  const { client } = await getDatabase();
  const { rows } = await client.execute(
    chapter === null
      ? {
          sql: "SELECT content_html FROM works WHERE slug=? AND visibility='published' AND version=? LIMIT 1",
          args: [slug, version],
        }
      : {
          sql: "SELECT c.content_html FROM works w JOIN work_chapters c ON c.work_id=w.id WHERE w.slug=? AND w.visibility='published' AND c.slug=? AND c.visibility='published' AND c.version=? LIMIT 1",
          args: [slug, chapter, version],
        },
  );
  const html = rows[0]?.["content_html"];
  const quoteText = typeof html === "string" ? resolveWanderQuote(html, ref) : null;
  return quoteText === null
    ? unavailable()
    : Response.json({ status: "ok", quoteText }, { headers });
}

/**
 * 09 §3 R3 — `GET /api/og?type=work|event|author&slug=…`.
 *
 * Public titles are cacheable for a day (callers append `?v=<hash>`); sealed,
 * members-only and missing requests share one unpersonalised sheet with
 * `private, no-store`. Rendering, font failure and unexpected errors all end in
 * a valid PNG — this route must never answer 500.
 */
import { burstLimit } from "../../../server/http/burst";
import { isPublicWorkSlug } from "../../../server/works/ids";
import { getDatabase } from "../../../server/db";
import { withPrivateNoStore } from "../../../server/http/private-response";
import {
  buildOgModel,
  OG_CACHE_CONTROL_PUBLIC,
  OG_CDN_CACHE_CONTROL,
  OG_FALLBACK_PNG,
  ogParamsFromSearch,
  resolveOgRequest,
} from "../../../server/seo/og";
import { renderOgPng } from "../../../server/seo/og-render";

function pngResponse(png: Uint8Array, headers: Headers): Response {
  return new Response(new Uint8Array(png).buffer as ArrayBuffer, { status: 200, headers });
}

const limitOg = burstLimit(30);
let genericSheet: Promise<Uint8Array> | undefined;

// Share only the constant artwork. Never memoize a visibility decision or a title.
async function genericResponse(): Promise<Response> {
  genericSheet ??= renderOgPng(buildOgModel("generic"), null).catch(() => {
    genericSheet = undefined;
    return OG_FALLBACK_PNG;
  });
  return pngResponse(await genericSheet, baseHeaders(false));
}

function validQuery(params: URLSearchParams) {
  if (
    params.size > 3 ||
    params.getAll("type").length !== 1 ||
    params.getAll("slug").length + params.getAll("id").length !== 1 ||
    params.size !== (params.has("v") ? 3 : 2)
  )
    return false;
  if (params.has("v") && !/^[a-f0-9]{16}$/.test(params.get("v")!)) return false;
  const type = params.get("type");
  const slug = params.get("slug") ?? params.get("id")!;
  if (type === "work") {
    if (isPublicWorkSlug(slug)) return true;
    // Old underscored identifiers can only receive the generic image. They
    // must never become public work lookups.
    if (/^[a-z0-9][a-z0-9-]*(?:_[a-z0-9-]+)+$/.test(slug) && slug.length <= 80) return "generic";
    return false;
  }
  if (type === "author") return /^[a-z0-9_-]{2,120}$/.test(slug);
  return type === "event" && /^[\p{L}\p{N}_-]{1,128}$/u.test(slug);
}

function baseHeaders(isPublic: boolean, versioned = false): Headers {
  const headers = new Headers({
    "Content-Type": "image/png",
    "Cache-Control": isPublic ? OG_CACHE_CONTROL_PUBLIC : "private, no-store",
  });
  if (!isPublic) return withPrivateNoStore(headers);
  // Keep the existing browser policy for mutable, unversioned image URLs.
  if (versioned) headers.set("Cache-Control", OG_CDN_CACHE_CONTROL);
  headers.set("CDN-Cache-Control", OG_CDN_CACHE_CONTROL);
  return headers;
}

export async function GET(request: Request): Promise<Response> {
  const fallback = () => pngResponse(OG_FALLBACK_PNG, baseHeaders(false));
  if (request.url.length > 2048) return fallback();
  const params = new URL(request.url).searchParams;
  const query = validQuery(params);
  if (!query || limitOg(request.headers)) return fallback();
  if (query === "generic") return genericResponse();

  try {
    const handle = await getDatabase();
    const resolution = await resolveOgRequest(handle.client, ogParamsFromSearch(params));
    if (resolution.kind !== "public") return genericResponse();
    if (params.has("v") && params.get("v") !== resolution.cacheKey) return fallback();
    const model = buildOgModel("public", resolution.title, resolution.subtitle);
    const png = await renderOgPng(model, null);
    return pngResponse(png, baseHeaders(true, params.has("v")));
  } catch {
    // Any failure (bad slug, satori crash, unreadable font) is the generic sheet.
    return fallback();
  }
}

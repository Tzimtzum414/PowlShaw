import type { MetadataRoute } from "next";

export const AI_TRAINING_USER_AGENTS = [
  "GPTBot",
  "CCBot",
  "ClaudeBot",
  "Google-Extended",
  "Bytespider",
  "Amazonbot",
  "Meta-ExternalAgent",
] as const;

export const SCRAPER_AND_SEO_USER_AGENTS = [
  "SemrushBot",
  "Reflectionbot",
  "AhrefsBot",
  "MJ12bot",
  "DotBot",
  "BLEXBot",
  "DataForSeoBot",
  "PetalBot",
  "PerplexityBot",
  "OAI-SearchBot",
  "Barkrowler",
  "SeznamBot",
  "YandexBot",
  "Sogou",
  "YisouSpider",
  "360Spider",
] as const;

function resolveSiteOrigin(): string {
  const raw = process.env.NEXT_PUBLIC_SITE_URL;
  if (raw) {
    try {
      const url = new URL(raw);
      if (url.protocol === "https:" || url.protocol === "http:") {
        return url.origin;
      }
    } catch {
      // Fall back to canonical placeholder origin when unconfigured locally.
    }
  }
  return "https://powlshaw.com";
}

export default function robots(): MetadataRoute.Robots {
  const origin = resolveSiteOrigin();
  return {
    rules: [
      {
        userAgent: "*",
        allow: "/",
        disallow: [
          "/api/",
          "/desk/",
          "/inbox",
          "/_forbidden",
          "/reviews/",
          "/askbox",
          "/past/",
          "/reading/",
          "/salon/",
          "/search",
          "/wander",
        ],
      },
      {
        userAgent: [...AI_TRAINING_USER_AGENTS],
        disallow: "/",
      },
      {
        userAgent: [...SCRAPER_AND_SEO_USER_AGENTS],
        disallow: "/",
      },
    ],
    sitemap: `${origin}/sitemap.xml`,
  };
}

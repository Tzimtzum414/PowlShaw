"use server";

import { burstLimit } from "../../../server/http/burst";
import { headers } from "next/headers";
import type { AnthologyBundleDto } from "@powlshaw/contracts";
import { getDatabase } from "@/server/db";
import { loadAnthologyBundle } from "@/server/queries/anthology";

const limitAnthologies = burstLimit(8);

/**
 * Fetches verified public works for the client `订书机` anthology bindery (`09 §3 R2`).
 * Non-public / unpublished / missing slugs are stripped server-side into `skippedSlugs`.
 */
export async function fetchAnthologyBundleAction(
  slugs: readonly string[],
): Promise<AnthologyBundleDto> {
  if (limitAnthologies(await headers())) throw new Error("rate_limited");
  const sanitizedSlugs = Array.isArray(slugs)
    ? slugs
        .slice(0, 100)
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim())
        .filter((item) => item.length > 0 && item.length <= 128)
    : [];
  const handle = await getDatabase();
  return loadAnthologyBundle(handle.client, sanitizedSlugs);
}

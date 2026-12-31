import type { Metadata } from "next";
import { cacheLife, cacheTag } from "next/cache";
import { CACHE_TAGS } from "@powlshaw/contracts";
import { getDatabase } from "@/server/db";
import { folioCollectionPreview } from "@/server/salon/collections";
import { connection } from "next/server";
import { loadSalonViewerContext } from "@/app/(editorial)/salon/_data";
import { SalonFoliosBoard } from "@/components/salon/SalonFoliosBoard";
import {
  getSalonFoliosView,
  parseSalonFoliosQuery,
  type SalonFoliosSearchParams,
} from "@/server/salon/folios";
import { getResolvedSiteCopyCached } from "@/lib/ui/site-copy-server";

export const instant = false;

const FOLIOS_COLLECTIONS_PREVIEW_LIMIT = 4;

async function getPublicFolioCollectionPreviewCached(limit: number) {
  "use cache";
  cacheLife("hours");
  cacheTag(
    CACHE_TAGS.salon(),
    CACHE_TAGS.salon("folios"),
    CACHE_TAGS.salon("threads"),
    CACHE_TAGS.publicProfiles(),
    CACHE_TAGS.home(),
  );
  const { client } = await getDatabase();
  return folioCollectionPreview(client, false, limit);
}

export async function generateMetadata(): Promise<Metadata> {
  const copy = await getResolvedSiteCopyCached();
  return {
    title: `${copy.pages.salon.foliosHeading} · ${copy.pages.salon.title}`,
    description: copy.pages.salon.foliosLead,
    robots: { index: false, follow: false },
  };
}

interface SalonFoliosPageProps {
  readonly searchParams: Promise<{
    readonly view?: string | string[];
    readonly scope?: string | string[];
    readonly mode?: string | string[];
    readonly motif?: string | string[];
    readonly sort?: string | string[];
    readonly q?: string | string[];
    readonly cursor?: string | string[];
  }>;
}

function firstParam(value: string | string[] | undefined): string | undefined {
  if (typeof value === "string" && value.trim().length > 0) return value.trim();
  if (Array.isArray(value) && typeof value[0] === "string" && value[0].trim().length > 0) {
    return value[0].trim();
  }
  return undefined;
}

async function SalonFoliosStream({ searchParams }: Readonly<SalonFoliosPageProps>) {
  const sp = await searchParams;
  const raw: SalonFoliosSearchParams = {
    view: firstParam(sp.view),
    scope: firstParam(sp.scope),
    mode: firstParam(sp.mode),
    motif: firstParam(sp.motif),
    sort: firstParam(sp.sort),
    q: firstParam(sp.q),
    cursor: firstParam(sp.cursor),
  };
  const query = parseSalonFoliosQuery(raw);
  const viewer = await loadSalonViewerContext();
  const [view, { items: collections, total: totalCollections }] = await Promise.all([
    getSalonFoliosView(viewer.actor, query),
    viewer.actor === null
      ? getPublicFolioCollectionPreviewCached(FOLIOS_COLLECTIONS_PREVIEW_LIMIT)
      : getDatabase().then(({ client }) =>
          folioCollectionPreview(client, true, FOLIOS_COLLECTIONS_PREVIEW_LIMIT),
        ),
  ]);
  return (
    <SalonFoliosBoard
      collections={collections}
      totalCollections={totalCollections}
      canPin={viewer.canPin}
      view={view}
      query={query}
    />
  );
}

/**
 * `/salon/folios` 展厅 FOLIOS（设计稿 §2.1）。
 * 成员视图走 `<Suspense>` 动态边界；guest 视图的缓存与标签在 `getSalonFoliosView` 内声明。
 */
export default async function SalonFoliosPage({ searchParams }: Readonly<SalonFoliosPageProps>) {
  await connection();
  return <SalonFoliosStream searchParams={searchParams} />;
}

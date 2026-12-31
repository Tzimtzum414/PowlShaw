import { CACHE_TAGS, isCacheTag } from "@powlshaw/contracts";
import { cacheLife, cacheTag } from "next/cache";
import { Askbox } from "@/components/askbox/Askbox";
import { boxRoute, type BoxParams } from "@/components/askbox/box-route";
import { RoomHeading } from "@/components/editorial/RoomHeading";
import { getResolvedExtraCopyCached } from "@/lib/ui/site-copy-server";
import {
  askboxFinderDirectory,
  isDefaultAskboxListing,
  loadAskboxPage,
  loadGuestAskboxListing,
} from "@/server/askbox/page";
import { listAskboxPens, listAskboxPeople, listAskboxWorkCatalog } from "@/server/askbox/targets";
import { getDatabase } from "@/server/db";
import { getOptionalServerActor } from "../desk/_data";

export type SearchProps = { searchParams: Promise<BoxParams> };
type ScreenProps = SearchProps & { params?: Promise<{ profileSlug: string } | { ref: string }> };

async function getGuestAskboxListingCached() {
  "use cache";
  cacheLife("hours");
  cacheTag(
    CACHE_TAGS.publicProfiles(),
    CACHE_TAGS.eventsIndex(),
    CACHE_TAGS.home(),
    CACHE_TAGS.feed(),
    CACHE_TAGS.searchFacets(),
  );
  const { client } = await getDatabase();
  const tags = new Set<string>();
  const listing = await loadGuestAskboxListing(client, (row) => {
    if (row.work_slug && isCacheTag(`work:${row.work_slug}`))
      tags.add(CACHE_TAGS.work(row.work_slug));
    if (row.event_slug && isCacheTag(`event:${row.event_slug}`))
      tags.add(CACHE_TAGS.event(row.event_slug));
    if (row.target_event_id && isCacheTag(`reviews:${row.target_event_id}`))
      tags.add(CACHE_TAGS.reviews(row.target_event_id));
  });
  if (tags.size) cacheTag(...tags);
  return listing;
}

async function getGuestAskboxWorkCatalogCached() {
  "use cache";
  cacheLife("hours");
  cacheTag(CACHE_TAGS.eventsIndex(), CACHE_TAGS.home(), CACHE_TAGS.searchFacets());
  const { client } = await getDatabase();
  return { workCatalog: await listAskboxWorkCatalog(client, null) };
}

async function getGuestAskboxPeopleDirectoryCached() {
  "use cache";
  cacheLife("hours");
  cacheTag(CACHE_TAGS.publicProfiles(), CACHE_TAGS.home(), CACHE_TAGS.searchFacets());
  const { client } = await getDatabase();
  const [peopleDirectory, penDirectory] = await Promise.all([
    listAskboxPeople(client, null),
    listAskboxPens(client, null),
  ]);
  return { peopleDirectory, penDirectory };
}

export async function AskboxScreen({ params, searchParams }: ScreenProps) {
  const [actor, query, target, copy] = await Promise.all([
    getOptionalServerActor(),
    searchParams,
    params,
    getResolvedExtraCopyCached("askbox"),
  ]);
  const { talk, settings, ...input } = boxRoute(query, target);
  const directory = actor === null ? askboxFinderDirectory(input) : null;
  const cacheListing =
    actor === null &&
    !target &&
    !query["cursor"] &&
    !query["item"] &&
    !query["ref"] &&
    isDefaultAskboxListing(input);
  const [{ client }, prefetched, listing] = await Promise.all([
    getDatabase(),
    directory === "works"
      ? getGuestAskboxWorkCatalogCached()
      : directory === "people"
        ? getGuestAskboxPeopleDirectoryCached()
        : undefined,
    cacheListing ? getGuestAskboxListingCached() : undefined,
  ]);
  const page = await loadAskboxPage(client, actor?.id ?? null, input, { ...prefetched, listing });
  return (
    <div className="flex flex-col gap-4 pb-8">
      <RoomHeading title={copy.title} eyebrow={copy.eyebrow} id="askbox-page-heading" />
      <Askbox
        key={page.viewer?.person.slug ?? "visitor"}
        page={page}
        route={{ ...input, talk, settings }}
      />
    </div>
  );
}

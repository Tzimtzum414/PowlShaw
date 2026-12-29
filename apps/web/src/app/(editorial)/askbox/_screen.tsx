import { CACHE_TAGS } from "@powlshaw/contracts";
import { cacheLife, cacheTag } from "next/cache";
import { Askbox } from "@/components/askbox/Askbox";
import { boxRoute, type BoxParams } from "@/components/askbox/box-route";
import { RoomHeading } from "@/components/editorial/RoomHeading";
import { getResolvedExtraCopyCached } from "@/lib/ui/site-copy-server";
import { askboxFinderDirectory, loadAskboxPage } from "@/server/askbox/page";
import { listAskboxPens, listAskboxPeople, listAskboxWorkCatalog } from "@/server/askbox/targets";
import { getDatabase } from "@/server/db";
import { getOptionalServerActor } from "../desk/_data";

export type SearchProps = { searchParams: Promise<BoxParams> };
type ScreenProps = SearchProps & { params?: Promise<{ profileSlug: string } | { ref: string }> };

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
  const [{ client }, prefetched] = await Promise.all([
    getDatabase(),
    directory === "works"
      ? getGuestAskboxWorkCatalogCached()
      : directory === "people"
        ? getGuestAskboxPeopleDirectoryCached()
        : undefined,
  ]);
  const page = await loadAskboxPage(client, actor?.id ?? null, input, prefetched);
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

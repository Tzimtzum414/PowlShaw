import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { WorkReadingClient } from "@/components/book/WorkReadingClient";
import { loadWorkMetadata, resolveWorkReadingPageBundle } from "../_loader";

export const instant = false;

export async function generateMetadata({
  params,
}: Readonly<{ params: Promise<{ slug: string }> }>): Promise<Metadata> {
  const { slug } = await params;
  const meta = await loadWorkMetadata(slug);
  if (!meta) {
    return { robots: { index: false, follow: false } };
  }
  return {
    title: meta.title,
    description: meta.description,
    authors: meta.authors,
    robots: { index: meta.allowRobotsIndex, follow: meta.allowRobotsIndex },
  };
}

export default async function WorkPage({
  params,
}: Readonly<{ params: Promise<{ slug: string }> }>) {
  const { slug } = await params;
  const bundle = await resolveWorkReadingPageBundle(slug);
  if (!bundle) {
    notFound();
  }
  return (
    <WorkReadingClient
      view={bundle.view}
      canQuoteToPublicNotes={bundle.canQuoteToPublicNotes}
      editWorkHref={bundle.editWorkHref}
      isMemberRestrictedWork={bundle.isMemberRestrictedWork}
      viewerAccountScope={bundle.viewerAccountScope}
    />
  );
}

import {
  normalizePublisherMode,
  type ReaderTypographyV2,
  type TypographyOverride,
} from "@powlshaw/contracts";
import type { ReaderChapter, ReaderTypographyPrefs } from "@/ports/types";
import { resolveChapterTypography } from "./typographyResolver";
export { publisherMessages } from "./publisherMessages";
export {
  embeddedFaceKey,
  type EmbeddedFace,
  type PublisherRun,
  type PublisherParagraph,
} from "./typographyResolver";

export type PublisherMode = ReaderTypographyV2["font"]["publisherMode"];
export function publisherMode(
  prefs: Pick<ReaderTypographyPrefs, "typographyV2" | "fontKey" | "usePublisherStyles">,
) {
  return normalizePublisherMode(
    prefs.typographyV2?.font?.publisherMode ?? (prefs.usePublisherStyles ? "preserve" : "smart"),
  );
}

// Compatibility for canvases that still mount uniform paragraphs separately.
export function uniformSemantics(chapter: ReaderChapter) {
  return resolveChapterTypography(chapter, "uniform").paragraphs;
}

export function publisherPresentation(
  chapter: ReaderChapter,
  mode: PublisherMode,
  edits?: TypographyOverride,
) {
  const layout = chapter.publisher?.layout;
  if (
    normalizePublisherMode(mode) === "uniform" &&
    !layout?.canvas &&
    !layout?.fixedFlow &&
    layout?.presentation !== "fixed"
  )
    return null;
  const result = resolveChapterTypography(chapter, mode, edits);
  return result.invalidPublisher ? null : result;
}

import {
  readingChapterSemanticsSchema,
  type ReaderInlineAnchor,
  type ReadingChapterSemanticsV3,
} from "@powlshaw/contracts";
import type { EpubChapter } from "../../../lib/server/epub-splitter.ts";
import type { SnapshotMedia } from "./index.ts";
import { stagedAnnotations } from "./staged.ts";

type Chapter = Pick<EpubChapter, "index" | "html" | "semantics">;

// Use the position of each sanitized img, never its basename. The same file
// may occur as an illustration and as a note marker in the same chapter.
export function epubSnapshotBuilder(
  chapters: readonly Chapter[],
  media: ReadonlyMap<number, SnapshotMedia[]>,
) {
  const slots = new Map(
    chapters.map(({ index }) => [
      index,
      new Map(media.get(index)?.map((item) => [item.order, item])),
    ]),
  );
  function anchorFor(index: number, anchor: ReaderInlineAnchor): ReaderInlineAnchor {
    if (anchor.type !== "image" || slots.get(index)?.has(anchor.occurrence)) return anchor;
    // A failed prose image still has a real note and a source offset.
    return { type: "point", label: anchor.label, offsetUtf16: anchor.offsetUtf16 ?? 0 };
  }

  // Keep the splitter's private v1 staging format stable across resumed jobs.
  // Already projected V3 manifests can be rebound without re-parsing HTML.
  const staged = stagedAnnotations(chapters, media);
  return (chapter: Chapter, empty: ReadingChapterSemanticsV3): ReadingChapterSemanticsV3 | null => {
    if (
      chapter.semantics &&
      typeof chapter.semantics === "object" &&
      "references" in chapter.semantics
    )
      return staged(chapter.index, empty);
    const parsed = readingChapterSemanticsSchema.safeParse(chapter.semantics);
    if (!parsed.success) return null;
    const source = parsed.data;
    return {
      ...source,
      imageOccurrences: source.imageOccurrences.flatMap((image) => {
        const slot = slots.get(chapter.index)?.get(image.occurrence);
        if (!slot) return [];
        const { mediaRef, width, height } = slot;
        return [{ ...image, mediaRef, width, height }];
      }),
      inlineRefs: source.inlineRefs.map((ref) => ({
        ...ref,
        anchor: anchorFor(chapter.index, ref.anchor),
      })),
      // Resumed checkpoints no longer share object identity between copies of a definition.
      annotationBodies: Object.fromEntries(
        Object.entries(source.annotationBodies).map(([id, body]) => [
          id,
          {
            ...body,
            backlinks: body.backlinks?.map((link) => ({
              ...link,
              anchor: anchorFor(link.chapterIndex + 1, link.anchor),
            })),
          },
        ]),
      ),
    };
  };
}

import type { ReaderChapter } from "@/ports/types";
import { resolveReaderTitle, type ReaderTitleContext } from "./readerTitles";
import { richChapter, type RichChapter } from "./rich-text";

export type ChapterTitleDecision =
  | { display: "none" }
  | { display: "existing_heading"; headingParagraphIndex: number; headingLevel: number }
  | { display: "synthetic_toc"; title: string };

function normalized(text: string) {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s\p{P}\p{Cf}]+/gu, "");
}

export function resolveChapterTitleDisplay(
  chapter: ReaderChapter,
  bookTitle: string,
  rich?: RichChapter | null,
  context?: ReaderTitleContext,
): ChapterTitleDecision {
  const none = { display: "none" } as const;
  const meta = chapter.titleMetadata;
  if (meta?.display === "none") return none;
  const layout = chapter.publisher?.layout;
  const first = chapter.paragraphs.find((p) => p.text.trim());
  if (!first) return none;
  const index = meta?.display === "existing_heading" ? meta.headingParagraphIndex : first.index;
  if (index == null) return none;
  function headingLevel(at: number, markup?: RichChapter | null) {
    const row = layout?.paragraphs[at];
    const style = row?.styleId ? chapter.publisher?.manifest.styles[row.styleId] : undefined;
    const level = row?.headingLevel ?? style?.headingLevel ?? markup?.get(at)?.level;
    if (level) return level;
    // A generic heading role only identifies the chapter title at the opening.
    return at === index && (row?.role === "heading" || style?.semanticRole === "heading") ? 1 : 0;
  }
  if (meta?.display === "existing_heading") {
    if (!chapter.paragraphs.some((p) => p.index === index && p.text.trim())) return none;
    return {
      display: "existing_heading",
      headingParagraphIndex: index,
      headingLevel: meta.headingLevel ?? (headingLevel(index) || 1),
    };
  }
  const markup = rich === undefined ? richChapter(chapter) : rich;
  const level = headingLevel(index, markup);
  if (level)
    return { display: "existing_heading", headingParagraphIndex: index, headingLevel: level };
  if (
    layout?.presentation === "fixed" ||
    layout?.canvas ||
    layout?.fixedFlow ||
    first.imageKind === "fixed-page" ||
    first.hasHeimu ||
    first.text.includes("[黑幕]")
  )
    return none;
  const title = resolveReaderTitle({ ...context, chapter, surface: "body" });
  if (!title) return none;
  const key = normalized(title);
  const opening = normalized(first.text);
  if (
    !key ||
    key === normalized(bookTitle) ||
    (opening && (opening.includes(key) || key.includes(opening)))
  )
    return none;
  // An epigraph or a credit can precede the real h1.
  if (layout || markup) {
    const heading = chapter.paragraphs.find(
      (p) => headingLevel(p.index, markup) === 1 && p.text.trim(),
    );
    if (heading)
      return { display: "existing_heading", headingParagraphIndex: heading.index, headingLevel: 1 };
  }
  // When HTML could not be aligned, avoid guessing which paragraph owns its h1.
  if (/<h1(?:\s|>)/iu.test(chapter.html)) return none;
  return { display: "synthetic_toc", title };
}

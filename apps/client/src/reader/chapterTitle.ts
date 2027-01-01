import type { ReaderChapter } from "@/ports/types";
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
): ChapterTitleDecision {
  const none = { display: "none" } as const;
  const meta = chapter.titleMetadata;
  if (meta?.display === "none") return none;
  const layout = chapter.publisher?.layout;
  const first = chapter.paragraphs.find((p) => p.text.trim());
  if (!first) return none;
  const index = meta?.display === "existing_heading" ? meta.headingParagraphIndex : first.index;
  if (index == null) return none;
  const row = layout?.paragraphs[index];
  const style = row?.styleId ? chapter.publisher?.manifest.styles[row.styleId] : undefined;
  const publisherLevel = row?.headingLevel ?? style?.headingLevel;
  if (meta?.display === "existing_heading") {
    if (!chapter.paragraphs.some((p) => p.index === index && p.text.trim())) return none;
    return {
      display: "existing_heading",
      headingParagraphIndex: index,
      headingLevel: meta.headingLevel ?? publisherLevel ?? 1,
    };
  }
  const markup = rich === undefined ? richChapter(chapter) : rich;
  const level =
    publisherLevel ??
    (markup?.get(index)?.level ||
      (row?.role === "heading" || style?.semanticRole === "heading" ? 1 : 0));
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
  const title = (meta?.independentTitle ?? meta?.navigationTitle ?? chapter.title).trim();
  if (title.includes("[黑幕]") || /\.(?:x?html?|xml)(?:[?#].*)?$/iu.test(title)) return none;
  const key = normalized(title);
  const opening = normalized(first.text);
  if (
    !key ||
    key === normalized(bookTitle) ||
    (opening && (opening.includes(key) || key.includes(opening)))
  )
    return none;
  return { display: "synthetic_toc", title };
}

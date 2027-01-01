import {
  isGraphemeRange,
  mergeHighlightSlices,
  snapGraphemeStart,
  snapGraphemeEnd,
} from "@powlshaw/reader-core";
import type { MarkSpan, ReaderHighlightMark, ReaderParagraph, ReaderChapter } from "@/ports/types";

export const skipSource =
  "[data-ps-skip], rt, rp, .reader-orig-hidden, .inline-note-trigger, .inline-note-popover, .reader-inline-bubble";

function skipped(node: Node) {
  return node.nodeType === 1 && (node as Element).matches(skipSource);
}

function sourceText(node: Node): string {
  if (skipped(node)) return "";
  if (node.nodeType === 3) return node.nodeValue ?? "";
  return Array.from(node.childNodes, sourceText).join("");
}

/** Canonical offsets count the source text only, including text inside nested marks. */
export function offsetInParagraph(source: HTMLElement, target: Node, offset: number) {
  if (!source.contains(target)) return null;
  let count = 0;
  const visit = (node: Node): boolean => {
    if (node.nodeType === 3) {
      const size = (node as Text).length;
      count += node === target ? Math.min(size, offset) : size;
      return node === target;
    }
    if (skipped(node)) return node.contains(target);
    for (let i = 0; i < node.childNodes.length; i++) {
      if (node === target && offset === i) return true;
      if (visit(node.childNodes[i]!)) return true;
    }
    return node === target;
  };
  return visit(source) ? count : null;
}

/** Range.intersectsNode handles gaps between children, even for nested groups.
 * Compare against the stored paragraph before trusting a single DOM offset. */
export function readSourceRange(root: HTMLElement, range: Range, lines: Paragraphs) {
  const common = range.commonAncestorContainer;
  if (!common || !root.contains(common)) return null;
  const element = common.nodeType === 1 ? (common as HTMLElement) : common.parentElement;
  if (!element || element.closest(skipSource)) return null;
  const selector = "[data-para-index]";
  const direct = element.closest<HTMLElement>(selector);
  const candidates = direct ? [direct] : element.querySelectorAll<HTMLElement>(selector);
  const spans: MarkSpan[] = [];
  let fixed = false;
  let firstFlow: Element | null = null;
  let previous = -1;
  for (const source of candidates) {
    if (!range.intersectsNode(source) || source.closest(skipSource)) continue;
    if (
      !root.contains(source) ||
      source.closest('.ps-heimu:not([data-revealed="true"]), [data-revealed="false"]')
    )
      return null;
    const raw = source.dataset.paraIndex;
    const index = Number(raw);
    const line = lines.get(index);
    if (!line || raw !== String(index) || index <= previous || sourceText(source) !== line.text)
      return null;
    previous = index;
    const start = source.contains(range.startContainer)
      ? offsetInParagraph(source, range.startContainer, range.startOffset)
      : 0;
    const end = source.contains(range.endContainer)
      ? offsetInParagraph(source, range.endContainer, range.endOffset)
      : line.text.length;
    if (start === null || end === null || end < start) return null;
    if (start === end) continue;
    const flow = source.closest(".publisher-flow");
    if (!spans.length) firstFlow = flow;
    else if (flow !== firstFlow || (!flow && source.closest(".publisher-canvas"))) fixed = true;
    spans.push({ paragraphIndex: index, startUtf16: start, endUtf16: end });
  }
  // A real heading contains a source span. Only a synthetic heading is offset-free.
  const headingSelector = ".reader-chapter-title";
  const heading = direct
    ? null
    : (element.closest<HTMLElement>(headingSelector) ??
      element.querySelector<HTMLElement>(headingSelector));
  let title = "";
  if (
    heading &&
    !heading.closest(skipSource) &&
    !heading.querySelector(selector) &&
    range.intersectsNode(heading)
  ) {
    const text = sourceText(heading);
    const start = heading.contains(range.startContainer)
      ? offsetInParagraph(heading, range.startContainer, range.startOffset)
      : 0;
    const end = heading.contains(range.endContainer)
      ? offsetInParagraph(heading, range.endContainer, range.endOffset)
      : text.length;
    if (start !== null && end !== null && end > start)
      title = text.slice(snapGraphemeEnd(text, start), snapGraphemeStart(text, end)).trim();
  }
  return spans.length || title ? { spans, title, excerptOnly: fixed || !!title } : null;
}

type Line = Pick<ReaderParagraph, "index" | "text" | "hasHeimu">;
type Paragraphs = ReadonlyMap<number, Line>;
const paragraphMaps = new WeakMap<readonly Line[], Paragraphs>();
const emptyLines: Paragraphs = new Map();

// Hydration replaces the immutable array. Only canonical data belongs here,
// never the current reveal state of a manual spoiler.
export function paragraphMap(paragraphs: readonly Line[] | undefined): Paragraphs {
  if (!paragraphs?.length) return emptyLines;
  const known = paragraphMaps.get(paragraphs);
  if (known) return known;
  const lines = new Map<number, Line>();
  for (const paragraph of paragraphs) lines.set(paragraph.index, paragraph);
  paragraphMaps.set(paragraphs, lines);
  return lines;
}

type TextPart = MarkSpan & { text: string };
function partOf(span: MarkSpan, paragraphs: Paragraphs): TextPart | null {
  const { paragraphIndex, startUtf16, endUtf16 } = span;
  const para = paragraphs.get(paragraphIndex);
  if (
    !para ||
    !Number.isSafeInteger(startUtf16) ||
    !Number.isSafeInteger(endUtf16) ||
    startUtf16 < 0 ||
    endUtf16 > para.text.length ||
    startUtf16 >= endUtf16 ||
    !isGraphemeRange(para.text, startUtf16, endUtf16)
  )
    return null;
  return { paragraphIndex, startUtf16, endUtf16, text: para.text.slice(startUtf16, endUtf16) };
}

/** A browser can put a selection handle between the parts of a single grapheme.
 * Expand to whole characters and trim only the two outside edges. */
export function selectionText(paragraphs: Paragraphs, ranges: readonly MarkSpan[]) {
  const parts: TextPart[] = [];
  for (const range of ranges) {
    const { paragraphIndex, startUtf16, endUtf16 } = range;
    const para = paragraphs.get(paragraphIndex);
    if (
      !para ||
      !Number.isSafeInteger(startUtf16) ||
      !Number.isSafeInteger(endUtf16) ||
      startUtf16 < 0 ||
      endUtf16 < startUtf16 ||
      endUtf16 > para.text.length
    )
      return null;
    if (startUtf16 === endUtf16) continue;
    const part = partOf(
      {
        paragraphIndex,
        startUtf16: snapGraphemeEnd(para.text, startUtf16),
        endUtf16: snapGraphemeStart(para.text, endUtf16),
      },
      paragraphs,
    );
    if (!part || paragraphIndex <= (parts.at(-1)?.paragraphIndex ?? -1)) return null;
    parts.push(part);
  }
  const from = parts.findIndex((p) => !!p.text.trim());
  let to = parts.length;
  while (to > 0 && !parts[to - 1]!.text.trim()) to--;
  if (from < 0) return null;
  const visible = parts.slice(from, to);
  const first = visible[0]!,
    last = visible.at(-1)!;
  const left = paragraphs.get(first.paragraphIndex)!.text,
    right = paragraphs.get(last.paragraphIndex)!.text;
  const start = snapGraphemeEnd(
    left,
    first.startUtf16 + first.text.length - first.text.trimStart().length,
  );
  const end = snapGraphemeStart(right, last.startUtf16 + last.text.trimEnd().length);
  const spans = visible.map(({ paragraphIndex, startUtf16, endUtf16 }, i) => ({
    paragraphIndex,
    startUtf16: i === 0 ? start : startUtf16,
    endUtf16: i === visible.length - 1 ? end : endUtf16,
  }));
  const exact = spans.map((s) => partOf(s, paragraphs)!.text).join("\n");
  return {
    ...spans[0]!,
    exact,
    prefix: left.slice(snapGraphemeStart(left, start - 24, start), start),
    suffix: right.slice(end, snapGraphemeEnd(right, end + 24, end)),
    ...(spans.length > 1 && { spans }),
  };
}

export function validMarkRange(mark: ReaderHighlightMark, text: string) {
  const { startUtf16: start, endUtf16: end } = mark;
  return start < end && isGraphemeRange(text, start, end) && text.slice(start, end) === mark.exact;
}

export function verifiedSpans(
  mark: Partial<MarkSpan> & { spans?: readonly MarkSpan[]; exact?: string },
  lines: Paragraphs,
) {
  if (!Array.isArray(mark.spans) || mark.spans.length < 2 || mark.spans.length > lines.size)
    return null;
  const parts: TextPart[] = [];
  for (const span of mark.spans) {
    if (!span || span.paragraphIndex <= (parts.at(-1)?.paragraphIndex ?? -1)) break;
    const part = partOf(span, lines);
    if (!part) break;
    parts.push(part);
  }
  const first = parts[0];
  if (
    !first ||
    first.paragraphIndex !== mark.paragraphIndex ||
    first.startUtf16 !== mark.startUtf16 ||
    first.endUtf16 !== mark.endUtf16 ||
    parts.length !== mark.spans.length ||
    parts.map((p) => p.text).join("\n") !== mark.exact
  )
    return null;

  return parts;
}

/** Manual [黑幕] is a live UI state. Check every participating paragraph. */
export function readerSpansRevealed(
  root: HTMLElement,
  chapter: Pick<ReaderChapter, "paragraphs">,
  location: Pick<MarkSpan, "paragraphIndex"> & { spans?: readonly MarkSpan[] | undefined },
) {
  if (location.paragraphIndex === -1 && !location.spans?.length) return true;
  const spans = location.spans?.length ? location.spans : [location];
  let lines: Paragraphs | undefined;
  for (const { paragraphIndex: index } of spans) {
    if (index === -1) continue;
    lines ??= paragraphMap(chapter.paragraphs);
    const paragraph = lines.get(index);
    if (!paragraph) return false;
    if (!paragraph.hasHeimu) continue;
    const selector = `[data-para-index="${index}"]`;
    const source =
      typeof root.querySelectorAll === "function"
        ? Array.from(root.querySelectorAll<HTMLElement>(selector)).find(
            (node) => !node.closest?.(skipSource),
          )
        : root.querySelector<HTMLElement>(selector);
    if (source?.closest<HTMLElement>(".ps-heimu")?.dataset.revealed !== "true") return false;
  }
  return true;
}

export type PaintedMark = ReaderHighlightMark & { readonly original?: ReaderHighlightMark };
export function projectMarks(
  chapter: ReaderChapter,
  marks: readonly ReaderHighlightMark[],
): PaintedMark[] {
  if (!marks.length) return [];
  let lines: Paragraphs | undefined;
  const out: PaintedMark[] = [];
  for (const mark of marks) {
    if (
      mark.anchorState !== "attached" ||
      (mark.chapterKey ? mark.chapterKey !== chapter.key : mark.chapterIndex !== chapter.index)
    )
      continue;
    lines ??= paragraphMap(chapter.paragraphs);
    if (!mark.spans) {
      const p = lines.get(mark.paragraphIndex);
      if (p && validMarkRange(mark, p.text)) out.push(mark);
      continue;
    }
    const parts = verifiedSpans(mark, lines);
    if (!parts) continue;
    for (const { text, ...span } of parts)
      out.push({ ...mark, ...span, exact: text, original: mark });
  }
  return out;
}

export function originalMark(mark: PaintedMark) {
  return mark.original ?? mark;
}

interface VisualSlice {
  readonly start: number;
  readonly end: number;
  readonly text: string;
  readonly primary?: {
    readonly color: string;
    readonly customColor?: `#${string}`;
    readonly style: string;
  };
  readonly marks: readonly ReaderHighlightMark[];
}

/** Painting needs the top colour only. Materialize the full stack on a hit. */
export function sliceParagraphWithMarks(
  text: string,
  marks: readonly PaintedMark[],
): readonly VisualSlice[] {
  const byId = new Map<string, ReaderHighlightMark>();
  const ranges = marks
    .filter((m) => validMarkRange(m, text))
    .map((m) => {
      byId.set(m.id, originalMark(m));
      return {
        id: m.id,
        startUtf16: m.startUtf16,
        endUtf16: m.endUtf16,
        color: m.color,
        ...(m.customColor && { customColor: m.customColor }),
        style: m.style,
        hasNote: !!m.note.trim(),
        createdAt: Date.parse(m.createdAt) || 0,
      };
    });
  const result: VisualSlice[] = [];
  let cursor = 0;
  const plain = (end: number) =>
    result.push({ start: cursor, end, text: text.slice(cursor, end), marks: [] });
  for (const slice of mergeHighlightSlices(ranges)) {
    if (slice.startUtf16 > cursor) plain(slice.startUtf16);
    result.push({
      start: slice.startUtf16,
      end: slice.endUtf16,
      text: text.slice(slice.startUtf16, slice.endUtf16),
      primary: {
        color: slice.primaryColor,
        ...(slice.primaryCustomColor && { customColor: slice.primaryCustomColor }),
        style: slice.primaryStyle,
      },
      get marks() {
        return slice.markIds.map((id) => byId.get(id)!);
      },
    });
    cursor = slice.endUtf16;
  }
  if (cursor < text.length || !result.length) plain(text.length);
  return result;
}

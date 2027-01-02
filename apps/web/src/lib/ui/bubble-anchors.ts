/**
 * W3C Dual-Selector Text Anchor Rebinding & Non-Destructive Dotted Highlights (`07 §4 R1`, `D75`).
 *
 * - Shares one prose projection across paragraph indexing, UTF-16 anchors, excerpts and highlights.
 * - Delegates rebinding strictly to frozen `@powlshaw/contracts` `rebindTextAnchor`.
 * - Applies `1px dotted` underlines via CSS Custom Highlight API (`::highlight(ps-bubble-quote)`)
 *   with zero DOM mutation and zero line-height jitter.
 */

import { excerptAnnotation } from "@powlshaw/reader-core";
import {
  rebindTextAnchor,
  type MarginBubbleViewDto,
  type TextAnchorResult,
} from "@powlshaw/contracts";

export const BUBBLE_QUOTE_HIGHLIGHT = "ps-bubble-quote";
export const BUBBLE_QUOTE_ACTIVE_HIGHLIGHT = "ps-bubble-quote-active";

const LEGACY_PARAGRAPH_SELECTOR = "p, blockquote, li, h2, h3, pre";
const CHAPTER_PARAGRAPH_SELECTOR = LEGACY_PARAGRAPH_SELECTOR + ", h5";

// The offline shelf also uses the chapter class for cached works. Only the
// reading room opts in to the chapter rules, never a marker inside work prose.
function isReadingChapter(proseEl?: HTMLElement): boolean {
  if (!proseEl?.matches(".ps-reading-chapter-prose")) return false;
  const shell = proseEl.closest("[data-shell]");
  return !shell || shell.matches('[data-shell="book"][data-zone="core"]');
}

export interface ReboundParagraphBubble {
  readonly bubble: MarginBubbleViewDto;
  readonly paragraphIndex: number;
  readonly start: number;
  readonly end: number;
  readonly status: "exact" | "context" | "fuzzy";
}

export interface ReboundChapterBubbles {
  readonly readingChapter?: true;
  readonly paragraphs: readonly HTMLElement[];
  readonly chapterNotes: readonly MarginBubbleViewDto[];
  readonly anchored: readonly ReboundParagraphBubble[];
  readonly byParagraph: ReadonlyMap<number, readonly ReboundParagraphBubble[]>;
  readonly orphaned: readonly MarginBubbleViewDto[];
}

export interface CapturedSelectionAnchor {
  readonly paragraphIndex: number;
  readonly charOffsetStart: number;
  readonly charOffsetEnd: number;
  readonly quoteExact: string;
  readonly quotePrefix: string;
  readonly quoteSuffix: string;
}

export interface CapturedProseSelection {
  /** Full selected prose text preserving paragraph breaks (`\n\n`) and `<br>` line breaks (`\n`). */
  readonly quoteText: string;
  /** Single-line collapsed summary text for compact float-bar previews. */
  readonly previewText: string;
  /** Number of non-empty paragraph blocks spanned by this selection (`>= 1`). */
  readonly paragraphCount: number;
  /** Unicode code-point count of `quoteText`. */
  readonly charCount: number;
  /** True when the selection spans more than one paragraph block. */
  readonly isMultiParagraph: boolean;
  /**
   * Best-effort single-paragraph W3C dual-selector anchor for margin bubbles / private highlights.
   * For cross-paragraph selections, anchors cleanly to the selected portion within the starting
   * canonical paragraph so margin actions degrade gracefully without breaking excerpt sharing.
   */
  readonly bubbleAnchor: CapturedSelectionAnchor | null;
  readonly excerptAnchors?: readonly CapturedSelectionAnchor[];
}

export function selectionAnnotation(
  selection: CapturedProseSelection,
  bubbles: readonly MarginBubbleViewDto[],
) {
  const anchors =
    selection.excerptAnchors ?? (selection.bubbleAnchor ? [selection.bubbleAnchor] : []);
  for (const bubble of bubbles) {
    const a = bubble.anchor;
    if (
      !a.exact ||
      bubble.isChapterNote ||
      !anchors.some(
        (s) =>
          s.paragraphIndex === a.paragraphIndex &&
          s.charOffsetStart <= a.start &&
          s.charOffsetEnd >= a.end &&
          s.quoteExact.slice(a.start - s.charOffsetStart, a.end - s.charOffsetStart) === a.exact,
      )
    )
      continue;
    const note = excerptAnnotation(bubble);
    if (note) return note;
  }
  return {};
}

interface TextSegment {
  readonly node: Text;
  readonly start: number;
  readonly end: number;
}

// Keep the pre-separation rules intact for checking saved UTF-16 positions.
function ignoredByLegacyAnchor(el: Element): boolean {
  return (
    /^(?:rt|rp|sup)$/i.test(el.tagName) ||
    el.getAttribute("data-bubble-ui") === "true" ||
    el.getAttribute("aria-hidden") === "true"
  );
}

function ignoredByLegacySelection(el: Element): boolean {
  return (
    ignoredByLegacyAnchor(el) ||
    /^(?:button|input|textarea|select|summary)$/i.test(el.tagName) ||
    el.getAttribute("data-selection-float-bar") === "true"
  );
}

function ignoredByLegacyExcerpt(el: Element): boolean {
  return ignoredByLegacyAnchor(el) || /^(?:script|style|button)$/i.test(el.tagName);
}

// Only explicit note semantics count. An ordinary link, aside, numbered list or a
// revealed .ps-block-heimu (role="button") can carry real, addressable prose.
const NON_PROSE_ATTRIBUTES = [
  "hidden",
  "data-ps-skip",
  "data-reader-ui",
  "data-decoration",
  "data-ps-decoration",
  "data-note-marker",
  "data-note-ref",
  "data-noteref",
  "data-footnote-ref",
  "data-footnote-backref",
  "data-footnote",
  "data-footnotes",
  "data-sidenote",
  "data-sidenote-id",
  "data-ps-sidenote-id",
  "data-endnote",
  "data-endnotes",
  "data-original-note",
  "data-original-notes",
  "data-note-modal",
  "data-reading-note-ref",
  "data-reading-note-body",
  "data-reading-note-dialog",
  "data-reading-endnotes",
  "data-ps-noteref",
  "data-ps-note-ref",
  "data-ps-note-marker",
  "data-ps-footnote-ref",
  "data-ps-footnote",
  "data-ps-endnotes",
  "data-ps-original-note",
  "data-bubble-count",
  "data-bubble-badge",
];

function isNonProse(el: Element): boolean {
  if (ignoredByLegacySelection(el) || /^(?:dialog|script|style)$/i.test(el.tagName)) return true;
  if (el.hasAttributes?.() === false) return false;
  return (
    el.getAttribute("aria-modal") === "true" ||
    /(?:^|\s)(?:dialog|alertdialog|doc-noteref|doc-footnote|doc-endnotes?|doc-backlink)(?:\s|$)/i.test(
      el.getAttribute("role") ?? "",
    ) ||
    /(?:^|\s)(?:footnotes|endnotes|ps-data-footnote|ps-data-sidenote)(?:\s|$)/.test(
      el.getAttribute("class") ?? "",
    ) ||
    /(?:^|\s)(?:noteref|footnotes?|endnotes?|rearnotes?)(?:\s|$)/i.test(
      el.getAttribute("epub:type") ?? "",
    ) ||
    /^(?:noteref|footnote|endnote|sidenote|decoration)$/.test(
      el.getAttribute("data-text-role") ?? "",
    ) ||
    NON_PROSE_ATTRIBUTES.some((name) => el.getAttribute(name) !== null)
  );
}

function insideNonProse(node: Node, stopAt?: HTMLElement, ignore = isNonProse): boolean {
  let el = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  while (el && el !== stopAt) {
    if (ignore(el)) return true;
    el = el.parentElement;
  }
  return false;
}

// A marker can be wrapped in its own <p>. Preserve existing empty and image
// paragraphs, which may still be used as reading positions or bookmarks.
function containsOnlyNonProse(block: HTMLElement): boolean {
  let skipped = false;
  function hasContent(root: Element): boolean {
    for (let node = root.firstChild; node; node = node.nextSibling) {
      if (node.nodeType === Node.TEXT_NODE && node.nodeValue?.trim()) return true;
      if (node.nodeType !== Node.ELEMENT_NODE) continue;
      const el = node as Element;
      if (isNonProse(el)) skipped = true;
      else if (/^(?:img|svg|math|video|audio)$/i.test(el.tagName) || hasContent(el)) return true;
    }
    return false;
  }
  return !hasContent(block) && skipped;
}

function indexParagraphs(proseEl: HTMLElement, readingChapter: boolean) {
  const selector = readingChapter ? CHAPTER_PARAGRAPH_SELECTOR : LEGACY_PARAGRAPH_SELECTOR;
  const raw = Array.from(proseEl.querySelectorAll<HTMLElement>(selector));
  // Keep outermost text blocks so nested `p` inside `blockquote`/`li` do not double-count.
  const blocks = raw.filter((el) => {
    if (el.closest('[data-bubble-ui="true"]')) return false;
    let parent = el.parentElement;
    while (parent && parent !== proseEl) {
      if (parent.matches(selector)) return false;
      parent = parent.parentElement;
    }
    return true;
  });
  if (!readingChapter) return { paragraphs: blocks };
  // Saved positions predate both the removal of note blocks and the addition of h5.
  const original = blocks.filter((el) => el.localName !== "h5");
  const paragraphs = blocks.filter(
    (el) => !insideNonProse(el, proseEl) && !containsOnlyNonProse(el),
  );
  return { original, paragraphs };
}

export function collectProseParagraphs(proseEl: HTMLElement): HTMLElement[] {
  return indexParagraphs(proseEl, isReadingChapter(proseEl)).paragraphs;
}

function collectNormalizedSegments(
  blockEl: HTMLElement,
  ignore: (el: Element) => boolean,
): {
  readonly text: string;
  readonly segments: readonly TextSegment[];
} {
  const walker = document.createTreeWalker(blockEl, NodeFilter.SHOW_TEXT);
  const segments: TextSegment[] = [];
  let cursor = 0;
  let current = walker.nextNode();
  while (current) {
    const textNode = current as Text;
    if (textNode.data.length > 0 && !insideNonProse(textNode, blockEl, ignore)) {
      const len = textNode.data.length;
      segments.push({ node: textNode, start: cursor, end: cursor + len });
      cursor += len;
    }
    current = walker.nextNode();
  }
  const text = segments.map((s) => s.node.data).join("");
  return { text, segments };
}

/**
 * Maps an offset inside whitespace-collapsed text back to the raw concatenated segment text.
 */
function buildCollapsedMapping(rawText: string): {
  readonly collapsed: string;
  readonly rawStartByCollapsed: readonly number[];
} {
  let collapsed = "";
  const rawStartByCollapsed: number[] = [];
  let inWs = false;
  for (let i = 0; i < rawText.length; i += 1) {
    const ch = rawText[i] ?? "";
    if (/\s/u.test(ch)) {
      if (!inWs) {
        collapsed += " ";
        rawStartByCollapsed.push(i);
        inWs = true;
      }
    } else {
      collapsed += ch;
      rawStartByCollapsed.push(i);
      inWs = false;
    }
  }
  rawStartByCollapsed.push(rawText.length);
  return { collapsed, rawStartByCollapsed };
}

/**
 * An older selection may have counted a note marker or a whole note paragraph.
 * Translate only a verified old position on a surviving paragraph. Never search
 * note text for candidates, guess a new paragraph, or mutate the saved quote.
 */
function projectLegacyAnchor(
  block: HTMLElement,
  paragraphIndex: number,
  anchor: MarginBubbleViewDto["anchor"],
) {
  const { text, segments } = collectNormalizedSegments(block, ignoredByLegacyAnchor);
  const { collapsed, rawStartByCollapsed } = buildCollapsedMapping(text);
  const start = rawStartByCollapsed[anchor.start];
  const end = rawStartByCollapsed[anchor.end];
  if (
    start === undefined ||
    end === undefined ||
    end <= start ||
    collapsed.slice(anchor.start, anchor.end) !== anchor.exact.replace(/\s+/gu, " ")
  )
    return null;

  let rawStart = start;
  let rawEnd = end;
  let prose = "";
  for (const seg of segments) {
    if (insideNonProse(seg.node, block)) {
      rawStart -= Math.max(0, Math.min(seg.end, start) - seg.start);
      rawEnd -= Math.max(0, Math.min(seg.end, end) - seg.start);
    } else {
      prose += seg.node.data;
    }
  }
  const projected = anchorFromRawOffsets(prose, paragraphIndex, rawStart, rawEnd);
  if (!projected) return null;
  return {
    paragraphIndex,
    start: projected.charOffsetStart,
    end: projected.charOffsetEnd,
    exact: projected.quoteExact,
    prefix: projected.quotePrefix,
    suffix: projected.quoteSuffix,
  };
}

export function rebindChapterBubbles(
  proseEl: HTMLElement,
  bubbles: readonly MarginBubbleViewDto[],
): ReboundChapterBubbles {
  const readingChapter = isReadingChapter(proseEl);
  const { original, paragraphs } = indexParagraphs(proseEl, readingChapter);
  const ignore = readingChapter ? isNonProse : ignoredByLegacyAnchor;
  const paragraphTexts = paragraphs.map((el) =>
    collectNormalizedSegments(el, ignore).text.replace(/\s+/gu, " "),
  );

  const chapterNotes: MarginBubbleViewDto[] = [];
  const anchored: ReboundParagraphBubble[] = [];
  const byParagraph = new Map<number, ReboundParagraphBubble[]>();
  const orphaned: MarginBubbleViewDto[] = [];

  for (const bubble of bubbles) {
    if (bubble.isChapterNote) {
      chapterNotes.push(bubble);
      continue;
    }
    const { anchor } = bubble;
    const block = original?.[anchor.paragraphIndex];
    let candidate = anchor;
    // Current coordinates win. Only check a legacy position before falling
    // back to the contract's context / fuzzy search on clean paragraphs.
    if (
      block &&
      paragraphTexts[anchor.paragraphIndex]?.slice(anchor.start, anchor.end) !== anchor.exact
    ) {
      const index = paragraphs.indexOf(block);
      if (index >= 0) candidate = projectLegacyAnchor(block, index, anchor) ?? anchor;
    }
    const result: TextAnchorResult = rebindTextAnchor(paragraphTexts, candidate, "bubble");
    if (result.status === "chapter_note") {
      chapterNotes.push(bubble);
    } else if (
      result.status === "exact" ||
      result.status === "context" ||
      result.status === "fuzzy"
    ) {
      const bound: ReboundParagraphBubble = {
        bubble,
        paragraphIndex: result.paragraphIndex,
        start: result.start,
        end: result.end,
        status: result.status,
      };
      anchored.push(bound);
      const bucket = byParagraph.get(result.paragraphIndex);
      if (bucket) bucket.push(bound);
      else byParagraph.set(result.paragraphIndex, [bound]);
    } else {
      orphaned.push(bubble);
    }
  }

  return {
    ...(readingChapter && { readingChapter }),
    paragraphs,
    chapterNotes,
    anchored,
    byParagraph,
    orphaned,
  };
}

export function clearBubbleQuoteHighlights(): void {
  if (typeof window === "undefined") return;
  const registry = (CSS as unknown as { highlights?: Map<string, Highlight> }).highlights;
  if (!registry) return;
  registry.delete(BUBBLE_QUOTE_HIGHLIGHT);
  registry.delete(BUBBLE_QUOTE_ACTIVE_HIGHLIGHT);
}

export function applyBubbleQuoteHighlights(
  rebound: ReboundChapterBubbles,
  activeBubbleRef: string | null,
): void {
  clearBubbleQuoteHighlights();
  if (typeof window === "undefined" || rebound.anchored.length === 0) return;

  const registry = (CSS as unknown as { highlights?: Map<string, Highlight> }).highlights;
  const HighlightCtor = (globalThis as unknown as { Highlight?: typeof Highlight }).Highlight;
  if (!registry || !HighlightCtor) return;

  const baseRanges: Range[] = [];
  const activeRanges: Range[] = [];

  for (const [index, items] of rebound.byParagraph) {
    const paraEl = rebound.paragraphs[index];
    if (!paraEl) continue;
    const { text, segments } = collectNormalizedSegments(
      paraEl,
      rebound.readingChapter ? isNonProse : ignoredByLegacyAnchor,
    );
    const { rawStartByCollapsed } = buildCollapsedMapping(text);
    for (const item of items) {
      const start = rawStartByCollapsed[item.start];
      const end = rawStartByCollapsed[item.end];
      if (start === undefined || end === undefined || end <= start) continue;
      const ranges = item.bubble.bubbleRef === activeBubbleRef ? activeRanges : baseRanges;
      // Split only chapter highlights around excluded markers. Works keep one continuous range.
      let range: Range | undefined;
      for (const seg of segments) {
        if (seg.start >= end) break;
        if (seg.end <= start) continue;
        if (!range || rebound.readingChapter) {
          range = new Range();
          range.setStart(seg.node, Math.max(0, start - seg.start));
        }
        if (!rebound.readingChapter && seg.end < end) continue;
        range.setEnd(seg.node, Math.min(end, seg.end) - seg.start);
        ranges.push(range);
      }
    }
  }

  if (baseRanges.length > 0) {
    registry.set(BUBBLE_QUOTE_HIGHLIGHT, new HighlightCtor(...baseRanges));
  }
  if (activeRanges.length > 0) {
    registry.set(BUBBLE_QUOTE_ACTIVE_HIGHLIGHT, new HighlightCtor(...activeRanges));
  }
}

const PROSE_SELECTION_MAX_CHARS = 6000;
const BLOCK_ELEMENT_TAGS = new Set([
  "p",
  "div",
  "blockquote",
  "li",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "pre",
  "tr",
  "section",
  "article",
  "figure",
  "figcaption",
  "dt",
  "dd",
  "hr",
]);

function serializeFragmentToProseText(
  root: Node,
  ignore: (el: Element) => boolean,
  inPre = false,
): string {
  let out = "";
  for (let child = root.firstChild; child !== null; child = child.nextSibling) {
    if (child.nodeType === Node.TEXT_NODE) {
      const raw = child.nodeValue ?? "";
      if (!raw) continue;
      if (inPre) {
        out += raw.replace(/\r\n?/g, "\n");
      } else {
        out += raw.replace(/[\t\r\n]+/g, " ").replace(/ {2,}/g, " ");
      }
      continue;
    }
    if (child.nodeType !== Node.ELEMENT_NODE) continue;
    const el = child as HTMLElement;
    const tag = el.tagName.toLowerCase();
    if (ignore(el)) continue;
    if (tag === "br") {
      out += "\n";
      continue;
    }
    if (tag === "hr") {
      out += "\n\n";
      continue;
    }
    const isBlock = BLOCK_ELEMENT_TAGS.has(tag);
    if (isBlock && out.length > 0 && !out.endsWith("\n\n")) {
      out += out.endsWith("\n") ? "\n" : "\n\n";
    }
    out += serializeFragmentToProseText(el, ignore, inPre || tag === "pre");
    if (isBlock && out.length > 0 && !out.endsWith("\n\n")) {
      out += out.endsWith("\n") ? "\n" : "\n\n";
    }
  }
  return out;
}

export function extractCleanTextFromRange(range: Range, proseEl?: HTMLElement): string {
  // cloneContents omits shared wrappers. Two distinct markers can enclose valid prose.
  const hidden = '.ps-block-heimu:not([data-revealed="true"])';
  const ancestor = range.commonAncestorContainer;
  const element =
    ancestor?.nodeType === Node.ELEMENT_NODE ? (ancestor as Element) : ancestor?.parentElement;
  const frag = range.cloneContents();
  if (element?.closest(hidden) || frag.querySelector?.(hidden)) return "";
  const readingChapter = isReadingChapter(proseEl);
  if (readingChapter && element && insideNonProse(element, proseEl)) return "";
  const raw = serializeFragmentToProseText(
    frag,
    readingChapter ? isNonProse : ignoredByLegacyExcerpt,
  );
  return raw
    .replace(/[ \t]*\n[ \t]*/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Returns true when DOM ranges `a` and `b` have a non-empty intersection.
 * Per W3C DOM `a.compareBoundaryPoints(how, b)`:
 * - `Range.START_TO_END` compares `a.end` against `b.start` (`<= 0` => `a` ends at/before `b` starts).
 * - `Range.END_TO_START` compares `a.start` against `b.end` (`>= 0` => `a` starts at/after `b` ends).
 */
export function rangesOverlap(a: Range, b: Range): boolean {
  if (a.compareBoundaryPoints(Range.START_TO_END, b) <= 0) return false;
  if (a.compareBoundaryPoints(Range.END_TO_START, b) >= 0) return false;
  return true;
}

export function clipRangeToContainer(rawRange: Range, container: HTMLElement): Range | null {
  const containerRange = document.createRange();
  containerRange.selectNodeContents(container);
  try {
    if (!rangesOverlap(rawRange, containerRange)) return null;

    const clipped = document.createRange();
    if (rawRange.compareBoundaryPoints(Range.START_TO_START, containerRange) < 0) {
      clipped.setStart(containerRange.startContainer, containerRange.startOffset);
    } else {
      clipped.setStart(rawRange.startContainer, rawRange.startOffset);
    }
    if (rawRange.compareBoundaryPoints(Range.END_TO_END, containerRange) > 0) {
      clipped.setEnd(containerRange.endContainer, containerRange.endOffset);
    } else {
      clipped.setEnd(rawRange.endContainer, rawRange.endOffset);
    }
    return clipped.collapsed ? null : clipped;
  } catch {
    return null;
  }
}

function extractAnchorFromParagraphRange(
  hostEl: HTMLElement,
  paragraphIndex: number,
  subRange: Range,
  ignore: (el: Element) => boolean,
): CapturedSelectionAnchor | null {
  const { text, segments } = collectNormalizedSegments(hostEl, ignore);
  if (segments.length === 0) return null;

  let rawStart = -1;
  let rawEnd = -1;

  for (const seg of segments) {
    const segRange = document.createRange();
    segRange.selectNodeContents(seg.node);
    let overlaps = false;
    try {
      overlaps = rangesOverlap(subRange, segRange);
    } catch {
      continue;
    }
    if (!overlaps) continue;

    const localStart =
      subRange.startContainer === seg.node
        ? Math.max(0, Math.min(subRange.startOffset, seg.node.data.length))
        : 0;
    const localEnd =
      subRange.endContainer === seg.node
        ? Math.max(0, Math.min(subRange.endOffset, seg.node.data.length))
        : seg.node.data.length;

    if (localEnd <= localStart) continue;
    if (rawStart < 0) rawStart = seg.start + localStart;
    rawEnd = seg.start + localEnd;
  }

  return anchorFromRawOffsets(text, paragraphIndex, rawStart, rawEnd);
}

function anchorFromRawOffsets(
  text: string,
  paragraphIndex: number,
  rawStart: number,
  rawEnd: number,
): CapturedSelectionAnchor | null {
  if (rawStart < 0 || rawEnd <= rawStart) return null;

  const { collapsed, rawStartByCollapsed } = buildCollapsedMapping(text);
  let collapsedStart = 0;
  let collapsedEnd = collapsed.length;

  for (let i = 0; i < rawStartByCollapsed.length - 1; i += 1) {
    const r = rawStartByCollapsed[i] ?? 0;
    if (r <= rawStart) collapsedStart = i;
    else break;
  }
  for (let i = collapsedStart; i < rawStartByCollapsed.length; i += 1) {
    const r = rawStartByCollapsed[i] ?? text.length;
    if (r >= rawEnd) {
      collapsedEnd = i;
      break;
    }
  }

  // Trim leading/trailing whitespace within collapsed slice while keeping offsets aligned.
  while (collapsedStart < collapsedEnd && /\s/u.test(collapsed[collapsedStart] ?? "")) {
    collapsedStart += 1;
  }
  while (collapsedEnd > collapsedStart && /\s/u.test(collapsed[collapsedEnd - 1] ?? "")) {
    collapsedEnd -= 1;
  }

  const exact = collapsed.slice(collapsedStart, collapsedEnd);
  if (exact.length < 2 || exact.length > 1000) return null;

  return {
    paragraphIndex,
    charOffsetStart: collapsedStart,
    charOffsetEnd: collapsedEnd,
    quoteExact: exact,
    quotePrefix: collapsed.slice(Math.max(0, collapsedStart - 24), collapsedStart),
    quoteSuffix: collapsed.slice(collapsedEnd, collapsedEnd + 24),
  };
}

/**
 * Extracts a live prose selection snapshot from `proseEl` that works seamlessly across:
 * - multi-paragraph selections (preserving `\n\n` paragraph breaks and `<br>` `\n` line breaks),
 * - triple-click selections whose end lands at the next sibling boundary,
 * - prose containing `<rt>`, `<sup>`, `[data-bubble-ui]`, `<div>`, poetry `<br>`, or custom workskin layouts.
 * Also computes a best-effort single-paragraph `bubbleAnchor` on the starting canonical paragraph.
 */
export function extractProseSelection(proseEl: HTMLElement): CapturedProseSelection | null {
  if (typeof window === "undefined") return null;
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;

  const rawRange = selection.getRangeAt(0);
  const clipped = clipRangeToContainer(rawRange, proseEl);
  if (!clipped) return null;

  const readingChapter = isReadingChapter(proseEl);
  if (
    !readingChapter &&
    insideNonProse(clipped.startContainer, proseEl, ignoredByLegacySelection) &&
    insideNonProse(clipped.endContainer, proseEl, ignoredByLegacySelection)
  )
    return null;

  const quoteText = extractCleanTextFromRange(clipped, proseEl);
  const charCount = Array.from(quoteText).length;
  if (charCount < 2 || charCount > PROSE_SELECTION_MAX_CHARS) return null;

  const { paragraphs } = indexParagraphs(proseEl, readingChapter);
  const ignore = readingChapter ? isNonProse : ignoredByLegacyAnchor;
  let bubbleAnchor: CapturedSelectionAnchor | null = null;
  const excerptAnchors: CapturedSelectionAnchor[] = [];
  let spannedCanonicalCount = 0;

  for (let i = 0; i < paragraphs.length; i += 1) {
    const p = paragraphs[i];
    if (!p) continue;
    const pClip = clipRangeToContainer(clipped, p);
    if (!pClip) continue;
    const anchor = extractAnchorFromParagraphRange(p, i, pClip, ignore);
    // A selection can start in a trailing marker without touching any prose here.
    if (readingChapter && !anchor && !extractCleanTextFromRange(pClip, proseEl)) continue;
    spannedCanonicalCount += 1;
    if (anchor) {
      bubbleAnchor ??= anchor;
      excerptAnchors.push(anchor);
    }
  }

  const textParagraphCount = quoteText
    .split(/\n{2,}/u)
    .map((block) => block.trim())
    .filter(Boolean).length;
  const paragraphCount = Math.max(1, textParagraphCount, spannedCanonicalCount);

  return {
    quoteText,
    previewText: quoteText.replace(/\s+/gu, " ").trim(),
    paragraphCount,
    charCount,
    isMultiParagraph: paragraphCount > 1,
    bubbleAnchor,
    excerptAnchors,
  };
}

/**
 * Extracts a W3C dual-selector anchor (`paragraphIndex`, `charOffsetStart/End`, `quoteExact`,
 * `quotePrefix <= 24`, `quoteSuffix <= 24`) from the live browser `Selection` inside `proseEl`.
 */
export function extractSelectionAnchor(proseEl: HTMLElement): CapturedSelectionAnchor | null {
  return extractProseSelection(proseEl)?.bubbleAnchor ?? null;
}

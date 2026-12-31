import { paragraphMap, verifiedSpans } from "./mark-ranges";
import type { ReaderColumns } from "@powlshaw/contracts";
import type { ReaderTypographyPrefs, ReaderChapter } from "@/ports/types";
import type { MarkSpan } from "@/ports/types";
export interface ReaderPosition {
  chapterIndex: number;
  chapterFraction?: number;
  chapterKey?: string;
  paragraphIndex?: number;
  startUtf16?: number;
  viewportRatio?: number;
  page?: number;
  scrollOffset?: number;
  landing?: "chapter-end";
  followStrip?: boolean;
  atEnd?: boolean;
  /** 打开书时自动回到的位置；只轻提示那一句，不当作跳转来标整段。 */
  resumed?: boolean;
}

export type ReaderLocation = {
  readonly chapterIndex: number;
  readonly chapterKey?: string;
  readonly paragraphIndex?: number;
  readonly startUtf16?: number;
  readonly endUtf16?: number;
  readonly exact?: string;
  readonly matchTerm?: string;
  readonly spans?: readonly MarkSpan[];
  readonly status?: string;
  readonly resumed?: boolean;
};

/** A persisted note locator. Every field is part of the identity of the quote. */
export interface ReaderNoteLocation {
  readonly chapterKey: string;
  readonly paragraphIndex: number;
  readonly startUtf16: number;
  readonly endUtf16: number;
  readonly exact: string;
  readonly spans?: readonly MarkSpan[];
}

type ReaderNoteLocationInput = Omit<ReaderNoteLocation, "spans"> & {
  readonly spans?: readonly MarkSpan[];
};

export function buildReaderNoteLocation(input: ReaderNoteLocationInput): ReaderNoteLocation {
  return {
    chapterKey: input.chapterKey,
    paragraphIndex: input.paragraphIndex,
    startUtf16: input.startUtf16,
    endUtf16: input.endUtf16,
    exact: input.exact,
    ...(input.spans?.length ? { spans: input.spans.map((span) => ({ ...span })) } : {}),
  };
}

type Chapter = { index: number; key: string };
type NoteChapter = Chapter & {
  paragraphs?: readonly { index: number; text: string }[];
};
type Mark = Required<
  Pick<ReaderPosition, "chapterKey" | "chapterIndex" | "paragraphIndex" | "startUtf16">
> & {
  anchorState: "attached" | "needs_relocation" | "detached";
  spans?: readonly MarkSpan[];
  exact?: string;
  endUtf16?: number;
};

export function readerColumns(prefs: ReaderTypographyPrefs): ReaderColumns {
  return prefs.typographyV2?.layout?.columns ?? (prefs.twoColumnDesktop ? "double" : "single");
}

export function isStandaloneImage(chapter: Pick<ReaderChapter, "paragraphs">) {
  const [first] = chapter.paragraphs;
  return (
    chapter.paragraphs.length === 1 &&
    !!first?.imageUrl &&
    !first.text.trim() &&
    !first.footnotes?.length
  );
}

// Width is the frame content box after safe areas, page margins and any pinned pane.
export function canUseReaderSpread(
  width: number,
  columns: ReaderColumns,
  fontSize: number,
  gap: number,
  annotationWidth = 0,
) {
  if (columns === "single" || !(fontSize > 0)) return false;
  const minimum =
    columns === "double" ? Math.max(260, 15 * fontSize) : Math.max(320, 18 * fontSize);
  return (width - gap) / 2 - annotationWidth >= minimum;
}

export function measureReaderSpread(
  frame: HTMLElement,
  content: HTMLElement,
  mode: ReaderColumns,
  paged: boolean,
  gap: number,
  width?: number,
) {
  const manual = mode === "double";
  const eligible = paged && mode !== "single" && !frame.hasAttribute("data-full-image");
  const changeManual = frame.hasAttribute("data-manual-spread") !== manual;
  const wasNarrow = frame.hasAttribute("data-columns-narrow");
  let probing = false;
  let spread = false;
  if (eligible) {
    const available = width ?? frame.clientWidth;
    const fontSize = parseFloat(getComputedStyle(content).fontSize);
    const bubble = content.querySelector<HTMLElement>(".reader-inline-bubble");
    const reserved = bubble
      ? bubble.offsetWidth + (parseFloat(getComputedStyle(bubble).marginInlineStart) || 0)
      : 0;
    probing = canUseReaderSpread(available, mode, fontSize, gap, reserved);
    if (probing) {
      // The single-column cap is different. Only a transition needs a write
      // before this read of the actual spread cap in the reader or library.
      if (changeManual) frame.toggleAttribute("data-manual-spread", manual);
      if (frame.dataset.spread !== "true") frame.dataset.spread = "true";
      const measured = Math.min(available, frame.clientWidth, content.clientWidth ?? available);
      spread = canUseReaderSpread(measured, mode, fontSize, gap, reserved);
    }
  }
  if (changeManual && !probing) frame.toggleAttribute("data-manual-spread", manual);
  if (!spread && frame.dataset.spread !== undefined) delete frame.dataset.spread;
  const narrow = eligible && manual && !spread;
  if (wasNarrow !== narrow) frame.toggleAttribute("data-columns-narrow", narrow);
  if (frame.dataset.balanced !== undefined) delete frame.dataset.balanced;
  return spread;
}

export type NoteJumpTarget =
  | { kind: "detached"; position: null }
  | { kind: "chapter"; position: ReaderPosition; notice?: string }
  | { kind: "sentence"; position: ReaderPosition };

function matchesParagraph(mark: Mark, chapter: NoteChapter) {
  const { paragraphIndex, startUtf16, endUtf16, exact } = mark;
  if (!Number.isSafeInteger(paragraphIndex) || paragraphIndex < 0) return false;
  if (!Number.isSafeInteger(startUtf16) || startUtf16 < 0) return false;
  if (mark.spans) return !!verifiedSpans(mark, paragraphMap(chapter.paragraphs));
  // Legacy position-only callers have neither a quote nor chapter text.
  if (!chapter.paragraphs) return exact === undefined && endUtf16 === undefined;
  const text = paragraphMap(chapter.paragraphs).get(paragraphIndex)?.text;
  if (text === undefined || startUtf16 >= text.length) return false;
  if (
    endUtf16 !== undefined &&
    (!Number.isSafeInteger(endUtf16) || endUtf16 <= startUtf16 || endUtf16 > text.length)
  )
    return false;
  if (exact === undefined) return true;
  return (
    exact.length > 0 &&
    (endUtf16 === undefined || endUtf16 === startUtf16 + exact.length) &&
    text.startsWith(exact, startUtf16)
  );
}

/** Re-check a saved locator against the hydrated chapter before using it. */
export function validateReaderNoteLocation(
  location: ReaderNoteLocation,
  chapter: NoteChapter,
): ReaderNoteLocation | null {
  const lines = paragraphMap(chapter.paragraphs);
  if (location.spans) {
    const parts = verifiedSpans(location, lines);
    if (!parts) return null;
    const first = parts[0]!;
    return buildReaderNoteLocation({
      ...location,
      paragraphIndex: first.paragraphIndex,
      startUtf16: first.startUtf16,
      endUtf16: first.endUtf16,
      exact: parts.map((part) => part.text).join("\n"),
      spans: location.spans,
    });
  }
  const paragraph = lines.get(location.paragraphIndex);
  if (
    !paragraph ||
    !Number.isSafeInteger(location.startUtf16) ||
    !Number.isSafeInteger(location.endUtf16) ||
    location.startUtf16 < 0 ||
    location.endUtf16 <= location.startUtf16 ||
    location.endUtf16 > paragraph.text.length ||
    paragraph.text.slice(location.startUtf16, location.endUtf16) !== location.exact
  )
    return null;
  return buildReaderNoteLocation(location);
}

/** Resolve only within the book selected by ID. Titles are never identifiers. */
export function resolveNoteJumpTarget(
  mark: Mark,
  chapters: readonly NoteChapter[],
): NoteJumpTarget {
  if (mark.anchorState === "detached") return { kind: "detached", position: null };
  const keyed = mark.chapterKey && chapters.find((ch) => ch.key === mark.chapterKey);
  const chapter = keyed || chapters.find((ch) => ch.index === mark.chapterIndex);
  if (!chapter) return { kind: "detached", position: null };
  const position = { chapterKey: chapter.key, chapterIndex: chapter.index };
  if (mark.anchorState === "needs_relocation" || (mark.chapterKey && !keyed))
    return { kind: "chapter", position, notice: "原文位置已变化" };
  if (mark.paragraphIndex === -1)
    return { kind: "chapter", position: { ...position, paragraphIndex: -1 } };
  if (!matchesParagraph(mark, chapter))
    return { kind: "chapter", position, notice: "原文位置已变化" };
  return {
    kind: "sentence",
    position: { ...position, paragraphIndex: mark.paragraphIndex, startUtf16: mark.startUtf16 },
  };
}

export interface ReadingAnchor extends ReaderPosition {
  chapterKey: string;
  paragraphIndex: number;
  startUtf16: number;
  viewportRatio: number;
}

type Clip = Pick<DOMRect, "left" | "right" | "top" | "bottom" | "height" | "width">;
function firstVisible(rects: DOMRectList, box: Clip) {
  for (const rect of rects) {
    if (
      rect.width > 0 &&
      rect.height > 0 &&
      rect.right > box.left &&
      rect.left < box.right &&
      rect.bottom > box.top &&
      rect.top < box.bottom
    )
      return rect;
  }
  return null;
}

type TextRun = { node: Text; startUtf16: number; endUtf16: number };
type ParagraphTextIndex = { runs: TextRun[] };
type FrameIndex = {
  ordered: HTMLElement[];
  byIndex: Map<number, number>;
  text: WeakMap<HTMLElement, ParagraphTextIndex>;
  inFlow: boolean;
  observer?: MutationObserver;
};
const frameIndexes = new WeakMap<HTMLElement, FrameIndex>();

function dropFrameIndex(container: HTMLElement) {
  frameIndexes.get(container)?.observer?.disconnect();
  frameIndexes.delete(container);
}

function isSkippedNode(node: Node | null): boolean {
  if (!node) return false;
  const el = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  return Boolean(el?.closest?.("[data-ps-skip]"));
}

function hasRelevantMutations(records: readonly MutationRecord[]): boolean {
  for (const record of records) {
    if (isSkippedNode(record.target)) continue;
    if (record.type === "childList") {
      let relevant = false;
      for (const n of record.addedNodes) {
        if (!isSkippedNode(n)) {
          relevant = true;
          break;
        }
      }
      if (!relevant) {
        for (const n of record.removedNodes) {
          if (!isSkippedNode(n)) {
            relevant = true;
            break;
          }
        }
      }
      if (!relevant) continue;
    }
    return true;
  }
  return false;
}

function frameIndex(container: HTMLElement) {
  const known = frameIndexes.get(container);
  // React can replace marks and restore a position in the same layout pass,
  // before the mutation observer's callback has run.
  if (known && !hasRelevantMutations(known.observer?.takeRecords() ?? [])) return known;
  if (known) dropFrameIndex(container);
  const index: FrameIndex = {
    ordered: [],
    byIndex: new Map(),
    text: new WeakMap<HTMLElement, ParagraphTextIndex>(),
    inFlow: !container.querySelector?.(
      ".publisher-canvas, .publisher-flow, [data-publisher-vertical]",
    ),
  };
  for (const source of container.querySelectorAll<HTMLElement>("[data-para-index]")) {
    const id = Number(source.dataset.paraIndex);
    if (!source.dataset.paraIndex || !Number.isInteger(id) || id < 0) continue;
    if (!index.byIndex.has(id)) index.byIndex.set(id, index.ordered.length);
    index.ordered.push(source);
    if (source.style?.position === "absolute" || source.style?.position === "fixed")
      index.inFlow = false;
  }
  if (typeof MutationObserver !== "undefined") {
    index.observer = new MutationObserver((records) => {
      if (hasRelevantMutations(records)) dropFrameIndex(container);
    });
    index.observer.observe(container, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["data-para-index", "data-ps-skip", "data-publisher-vertical"],
    });
  }
  frameIndexes.set(container, index);
  return index;
}

function textRuns(index: FrameIndex, source: HTMLElement) {
  const known = index.text.get(source);
  if (known) return known.runs;
  const walker = source.ownerDocument.createTreeWalker(source, NodeFilter.SHOW_TEXT);
  const runs: TextRun[] = [];
  let startUtf16 = 0;
  for (let next = walker.nextNode(); next; next = walker.nextNode()) {
    const node = next as Text;
    if (!node.length || node.parentElement?.closest("[data-ps-skip]")) continue;
    const endUtf16 = startUtf16 + node.length;
    runs.push({ node, startUtf16, endUtf16 });
    startUtf16 = endUtf16;
  }
  index.text.set(source, { runs });
  return runs;
}

// A paragraph may wrap across pages and contain several marked text nodes.
// Searching prefixes keeps the predicate monotone even across column breaks.
function firstCharacter(index: FrameIndex, source: HTMLElement, box: Clip) {
  const range = source.ownerDocument.createRange();
  for (const { node, startUtf16 } of textRuns(index, source)) {
    const text = node.data;
    range.selectNodeContents(node);
    if (text.length && firstVisible(range.getClientRects(), box)) {
      let lo = 0,
        hi = text.length;
      while (lo + 1 < hi) {
        const mid = (lo + hi) >>> 1;
        range.setEnd(node, mid);
        if (firstVisible(range.getClientRects(), box)) hi = mid;
        else lo = mid;
      }
      // Range offsets are UTF-16. Never store the trailing half of a surrogate pair.
      if (lo > 0 && text.charCodeAt(lo) >= 0xdc00 && text.charCodeAt(lo) <= 0xdfff) lo--;
      while (lo < text.length && /\s/u.test(text[lo]!)) lo++;
      if (lo < text.length) {
        range.setStart(node, lo);
        range.setEnd(node, lo + 1);
        const rect = firstVisible(range.getClientRects(), box);
        if (rect) {
          // A mark boundary can also split the pair between two text nodes.
          const split = lo === 0 && startUtf16 > 0 && /[\udc00-\udfff]/u.test(text[0]!);
          return { rect, startUtf16: startUtf16 + lo - Number(split) };
        }
      }
    }
  }
  return null;
}

type Axis = "paged" | "scroll" | "vertical";

// Normalize all three flows to increasing coordinates. Probe bounds live and
// reuse them only during this search, never across a scroll or a reflow.
function* intersectingFlow<T extends Element>(
  nodes: ArrayLike<T>,
  axis: Axis,
  start: number,
  end: number,
  hint?: number,
) {
  const bounds = new Map<number, { leading: number; trailing: number } | null>();
  function read(i: number) {
    const cached = bounds.get(i);
    if (cached !== undefined) return cached;
    const node = nodes[i]!;
    const rect = node.getBoundingClientRect?.() ?? node.getClientRects()[0];
    if (!rect || rect.width === 0 || rect.height === 0) {
      bounds.set(i, null);
      return null;
    }
    const leading = axis === "scroll" ? rect.top : axis === "vertical" ? -rect.right : rect.left;
    const trailing =
      axis === "scroll" ? rect.bottom : axis === "vertical" ? -rect.left : rect.right;
    const interval = trailing > leading ? { leading, trailing } : null;
    bounds.set(i, interval);
    return interval;
  }

  let lo = 0;
  let hi = nodes.length;
  let lower = -Infinity;
  let upper = Infinity;
  // Very short groups can be checked directly even when their coordinates
  // are out of order (for example, a title and a positioned illustration).
  let ordered = nodes.length > 8;
  while (ordered && lo < hi) {
    // The last capture is only a first probe. Search earlier sources too
    // whenever that probe has not already scrolled out of view.
    const mid = hint ?? (lo + hi) >>> 1;
    hint = undefined;
    const probe = read(mid);
    if (!probe || probe.trailing < lower || probe.trailing > upper) {
      // Hidden boxes or reversed edges invalidate the ordered-flow assumption.
      ordered = false;
      lo = 0;
      break;
    }
    if (probe.trailing <= start) {
      lower = probe.trailing;
      lo = mid + 1;
    } else {
      upper = probe.trailing;
      hi = mid;
    }
  }
  // A binary miss can skip a later out-of-order block. Verify in DOM order
  // before reporting an empty page, reusing all bounds already probed.
  if (ordered && (lo === nodes.length || (read(lo)?.leading ?? Infinity) >= end)) {
    ordered = false;
    lo = 0;
  }
  for (let i = lo; i < nodes.length; i++) {
    const interval = read(i);
    if (!interval) {
      ordered = false;
      continue;
    }
    if (interval.leading >= end) {
      // An isolated positioned child can lie beyond the page while the
      // following in-flow child still belongs to it.
      if (ordered && i + 1 < nodes.length) {
        const next = read(i + 1);
        if (next && next.leading >= interval.leading) break;
        ordered = false;
      }
      continue;
    }
    if (interval.trailing > start) yield nodes[i]!;
  }
}

export function pageBlocks(container: Element, left: number, right: number): Element[] | null {
  return Array.from(intersectingFlow(container.children, "paged", left + 0.5, right - 0.5));
}

function* anchorCandidates(index: FrameIndex, box: Clip, axis: Axis, previous?: ReaderPosition) {
  if (!index.inFlow) {
    yield* index.ordered;
    return;
  }
  // Search the flattened sources, including direct blocks and paragraphs
  // inside a single wrapper. A stale observer or prior anchor cannot win.
  const start = axis === "scroll" ? box.top : axis === "vertical" ? -box.right : box.left + 0.5;
  const end = axis === "scroll" ? box.bottom : axis === "vertical" ? -box.left : box.right - 0.5;
  const checked = new Set<HTMLElement>();
  const hint =
    previous?.paragraphIndex === undefined ? undefined : index.byIndex.get(previous.paragraphIndex);
  for (const source of intersectingFlow(index.ordered, axis, start, end, hint)) {
    checked.add(source);
    yield source;
  }
  // A miss is not proof that a fragmented or out-of-flow chapter is empty.
  for (const source of index.ordered) if (!checked.has(source)) yield source;
}

export function captureReadingAnchor(
  container: HTMLElement,
  chapter: Chapter | { chapterIndex: number; chapterKey: string },
  pagination?: { track: HTMLElement; page: number; stride: number },
  previous?: ReaderPosition,
): ReadingAnchor | null {
  const vertical = container.dataset.mode === "vertical";
  // A centered paged track can be narrower than the frame. Its measure clips adjacent pages.
  const clip =
    container.dataset.mode === "paged" ? container.querySelector(".reader-measure") : null;
  const { left, top, width, height } = (clip ?? container).getBoundingClientRect();
  // Escape, backgrounding or a bookmark can arrive during a drag or animation.
  // Measure against the destination column in the track's current coordinates.
  const x = pagination
    ? pagination.track.getBoundingClientRect().left + pagination.page * pagination.stride
    : left;
  const box = { left: x, right: x + width, top, bottom: top + height, width, height };
  if (!box.width || !box.height) return null;
  // The observer can still describe the old spread during a drag, a key
  // burst or an immediate bookmark. Read the destination columns directly.
  const index = frameIndex(container);
  const axis =
    pagination || container.dataset.mode === "paged" ? "paged" : vertical ? "vertical" : "scroll";
  for (const source of anchorCandidates(index, box, axis, previous)) {
    const paragraphIndex = Number(source.dataset.paraIndex);
    if (!firstVisible(source.getClientRects(), box)) continue;
    const hit = firstCharacter(index, source, box);
    if (!hit) continue;
    const ratio = vertical
      ? (box.right - hit.rect.right) / box.width
      : (hit.rect.top - box.top) / box.height;
    return {
      chapterIndex: "index" in chapter ? chapter.index : chapter.chapterIndex,
      chapterKey: "key" in chapter ? chapter.key : chapter.chapterKey,
      paragraphIndex,
      startUtf16: hit.startUtf16,
      viewportRatio: Math.max(0, Math.min(1, ratio)),
    };
  }
  return null;
}

function positionRect(container: HTMLElement, { paragraphIndex, startUtf16 }: ReaderPosition) {
  if (paragraphIndex === undefined || paragraphIndex < 0 || !Number.isInteger(paragraphIndex))
    return null;
  const index = frameIndex(container);
  const ordinal = index.byIndex.get(paragraphIndex);
  if (ordinal === undefined) return null;
  const source = index.ordered[ordinal]!;
  if (startUtf16 !== undefined && Number.isInteger(startUtf16) && startUtf16 >= 0) {
    const runs = textRuns(index, source);
    let lo = 0;
    let hi = runs.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (runs[mid]!.endUtf16 <= startUtf16) lo = mid + 1;
      else hi = mid;
    }
    const run = runs[lo];
    if (run) {
      const range = container.ownerDocument.createRange();
      const offset = startUtf16 - run.startUtf16;
      range.setStart(run.node, offset);
      range.setEnd(run.node, offset + 1);
      const rect = range.getClientRects()[0];
      if (rect?.height && rect.width) return rect;
    }
  }
  return source.getClientRects()[0] ?? null;
}

/** Called with final column geometry. Subtracting the track cancels its current translation. */
export function placeReaderPosition(
  container: HTMLElement,
  position: ReaderPosition,
  pagination?: { track: HTMLElement; stride: number },
) {
  if (position.atEnd) {
    if (pagination) return Number.MAX_SAFE_INTEGER;
    if (container.dataset.mode === "vertical") container.scrollLeft = -container.scrollWidth;
    else container.scrollTop = container.scrollHeight;
    return 0;
  }
  const rect = positionRect(container, position);
  if (pagination) {
    if (!rect) return position.paragraphIndex === undefined ? (position.page ?? 0) : 0;
    const x = rect.left - pagination.track.getBoundingClientRect().left;
    return Math.floor((x + 1) / pagination.stride);
  }
  const box = container.getBoundingClientRect();
  const ratio = position.viewportRatio;
  const fallback = position.paragraphIndex === undefined ? (position.scrollOffset ?? 0) : 0;
  if (container.dataset.mode === "vertical") {
    container.scrollLeft = rect
      ? container.scrollLeft +
        rect.right -
        box.right +
        (ratio === undefined ? 12 : ratio * box.width)
      : fallback;
  } else {
    container.scrollTop = rect
      ? container.scrollTop + rect.top - box.top - (ratio === undefined ? 16 : ratio * box.height)
      : fallback;
  }
  return 0;
}

// A paged frame owns its transform in React. Route imperative jumps through that same
// layout pass so that folios, margin dots and the next turn stay in sync.
const frames = new WeakMap<
  HTMLElement,
  {
    apply: (position: ReaderPosition) => boolean;
    retain?: () => void;
  }
>();

export function bindReaderFrame(
  container: HTMLElement,
  apply: (position: ReaderPosition) => boolean,
  retain?: () => void,
) {
  frames.set(container, { apply, ...(retain && { retain }) });
  return () => {
    dropFrameIndex(container);
    return frames.delete(container);
  };
}

// The EPUB upgrader can merge a row of glyphs into the surrounding text.
// Keep the old character's viewport ratio even if paragraph indices shifted.
export function relocateReadingAnchor(
  point: ReaderPosition,
  before: ReaderChapter["paragraphs"],
  after: ReaderChapter["paragraphs"],
): ReaderPosition | null {
  const index = point.paragraphIndex;
  if (index === undefined || index < 0 || point.landing || point.atEnd) return point;
  const old = before.find((p) => p.index === index);
  const same = after.find((p) => p.index === index);
  if (!old?.text || same?.text === old.text) return same ? point : null;
  const offset = point.startUtf16 ?? 0;
  const start = Math.max(0, offset - 24);
  const sample = old.text.slice(start, offset + 40);
  let best: ReaderPosition | null = null;
  let distance = Infinity;
  for (const p of after) {
    if (Math.abs(p.index - index) >= distance) continue;
    const match = p.text.indexOf(sample);
    if (match < 0) continue;
    distance = Math.abs(p.index - index);
    best = { ...point, paragraphIndex: p.index, startUtf16: match + offset - start };
  }
  // With no surviving text or paragraph, keep the current scroll/page offset.
  return best ?? (same ? point : null);
}

// A reflow is not a jump. Let the layout owner keep its original character
// instead of replacing it with the start of a temporary, narrower page.
export function retainReadingAnchor(container: HTMLElement) {
  frames.get(container)?.retain?.();
}

export function restoreReadingAnchor(container: HTMLElement, anchor: ReaderPosition | null) {
  if (!anchor) return false;
  const frame = frames.get(container);
  if (frame) return frame.apply(anchor);
  if (container.dataset.mode === "paged") return false;
  placeReaderPosition(container, anchor);
  return true;
}

/** Same-chapter jump. The caller owns cross-chapter navigation and explicit history. */
export function jumpToReaderLocation(container: HTMLElement, position: ReaderPosition) {
  return restoreReadingAnchor(container, {
    ...position,
    viewportRatio: position.viewportRatio ?? 0.2,
  });
}

export function resolveLocation(
  location: ReaderLocation,
  chapters: readonly NoteChapter[],
): NoteJumpTarget {
  const {
    status,
    chapterIndex,
    chapterKey = "",
    paragraphIndex = -1,
    startUtf16 = 0,
    matchTerm,
  } = location;
  let targetChapterIndex = chapterIndex;
  let targetChapterKey = chapterKey;
  let targetParagraphIndex = paragraphIndex;
  let targetStartUtf16 = startUtf16;
  let targetEndUtf16 = location.endUtf16;
  let exact = location.exact;
  if (location.spans) {
    const chapter =
      (chapterKey && chapters.find((c) => c.key === chapterKey)) ||
      chapters.find((c) => c.index === chapterIndex);
    if (!chapter) return { kind: "detached", position: null };
    const parts = verifiedSpans(
      { ...location, exact: location.exact ?? "" },
      paragraphMap(chapter.paragraphs),
    );
    if (!parts) {
      return {
        kind: "chapter",
        position: { chapterKey: chapter.key, chapterIndex: chapter.index },
        notice: "原文位置已变化",
      };
    }
    const first = parts[0]!;
    targetChapterIndex = chapter.index;
    targetChapterKey = chapter.key;
    targetParagraphIndex = first.paragraphIndex;
    targetStartUtf16 = first.startUtf16;
    targetEndUtf16 = first.endUtf16;
    exact = first.text;
    // The jump target is the first participating span. The complete location
    // has already been checked above, so no later span can be stale here.
  }
  const anchor = resolveNoteJumpTarget(
    {
      chapterIndex: targetChapterIndex,
      chapterKey: targetChapterKey,
      paragraphIndex: targetParagraphIndex,
      startUtf16: targetStartUtf16,
      ...(exact !== undefined && { exact }),
      ...(targetEndUtf16 !== undefined && { endUtf16: targetEndUtf16 }),
      anchorState: status === "detached" || status === "needs_relocation" ? status : "attached",
    },
    chapters,
  );
  if (!matchTerm || anchor.kind !== "sentence") return anchor;
  const chapter = chapters.find((c) => c.index === anchor.position.chapterIndex);
  const text = paragraphMap(chapter?.paragraphs).get(targetParagraphIndex)?.text;
  const pattern = new RegExp(matchTerm.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu");
  const offset = text === undefined ? undefined : pattern.exec(text)?.index;
  return offset === undefined
    ? anchor
    : { ...anchor, position: { ...anchor.position, startUtf16: offset } };
}

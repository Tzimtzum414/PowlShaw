import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import {
  offsetInParagraph,
  originalMark,
  readerSpansRevealed,
  selectionText,
  verifiedSpans,
  type PaintedMark,
} from "./mark-ranges";
import { isGraphemeRange, excerptAnnotation, safeExcerptText } from "@powlshaw/reader-core";
import type { ReaderChapter, ReaderHighlightMark, MarkSpan, ReaderParagraph } from "@/ports/types";
import type { ShareRequest } from "./readerShare";
import { getClientPort, desktopOs, isTauriRuntime, nativePlatform } from "@/ports/client-port";
import { segmentInlineFootnotes, verifiedFootnotes, isNoteMarker } from "./InlineNote";
import type { ExcerptSourceAccess } from "./ExcerptAndLightbox";
import type { UnifiedReaderViewProps } from "./UnifiedReaderView";
import { ReaderOverlayHost } from "./ReaderOverlayHost";
import type { SelectionMenuStatus } from "@/ports/client-port";
import { MarkColorPicker } from "./MarkColorPicker";
import { SelectionDock } from "./SelectionDock";
import { BUBBLE_BODY_MAX_LENGTH, NoteQuickEditor, noteCapabilities } from "./NoteQuickEditor";

// Each native reader exposes one switch for the whole WebView. Only its current owner
// may restore ActionMode, even if a previous reader unmounts after a handoff.
let selectionMenuOwner: HTMLElement | null = null;
type MenuReporter = NonNullable<UnifiedReaderViewProps["onSelectionMenuSuppressed"]>;
type MenuRequest = { suppressed: boolean; notify: MenuReporter; generation: number };
let menuGeneration = 0;
let confirmedSuppression: boolean | undefined;
let inFlightMenu: MenuRequest | null = null;
let desiredMenu: MenuRequest | null = null;

function requestSuppression(suppressed: boolean, notify: MenuReporter, force = false) {
  if (force) {
    menuGeneration++;
    confirmedSuppression = undefined;
  }
  const matches = (request: MenuRequest | null) =>
    request?.generation === menuGeneration && request.suppressed === suppressed;
  if (matches(desiredMenu)) return;
  // A → B → A while A is in flight cancels B. The last confirmed value
  // alone cannot prove that an in-flight enable won't require a release.
  if (matches(inFlightMenu) || (!inFlightMenu && confirmedSuppression === suppressed)) {
    desiredMenu = null;
    return;
  }
  desiredMenu = { suppressed, notify, generation: menuGeneration };
  if (!inFlightMenu) void syncSelectionMenu();
}

async function syncSelectionMenu() {
  while (desiredMenu) {
    const request: MenuRequest = desiredMenu;
    desiredMenu = null;
    inFlightMenu = request;
    confirmedSuppression = undefined;
    try {
      let installed = false;
      const diagnose = (status: SelectionMenuStatus) => {
        installed =
          status.installed &&
          !status.pending &&
          !status.error &&
          status.enabled === request.suppressed;
      };
      await request.notify(request.suppressed, diagnose);
      if (installed && request.generation === menuGeneration)
        confirmedSuppression = request.suppressed;
    } catch {
      // Unknown until the next event. Do not retry a failed bridge in a loop.
    } finally {
      inFlightMenu = null;
    }
  }
}

export function useReaderSelectionMenu(
  root: RefObject<HTMLElement | null>,
  report: UnifiedReaderViewProps["onSelectionMenuSuppressed"],
  overlayOpen: boolean,
) {
  const enabled = !!report && !overlayOpen;
  const currentReporter = useEffectEvent(() => report);
  useLayoutEffect(() => {
    const reader = root.current;
    // Keep the release paired with the acquiring bridge even if its prop
    // is removed. A new inline callback must not briefly enable ActionMode.
    const notify = currentReporter();
    if (!reader || !enabled || !notify) return;
    let foreground = !document.hidden && document.hasFocus();
    let disposed = false;
    const windows = nativePlatform() === "desktop" && desktopOs() === "windows";
    const prose = ".reader-track, .ps-work-leaf";
    const editable =
      'input,textarea,select,[role="textbox"],[contenteditable]:not([contenteditable="false"])';
    let inProse = false;
    const textSelection = () => {
      const selection = window.getSelection();
      if (
        !selection ||
        selection.isCollapsed ||
        selection.anchorNode?.parentElement?.closest(editable) ||
        selection.focusNode?.parentElement?.closest(editable)
      )
        return false;
      const source = selection.anchorNode?.parentElement?.closest(prose);
      return !!source && reader.contains(source) && source.contains(selection.focusNode);
    };
    const release = (force = false) => {
      if (selectionMenuOwner && selectionMenuOwner !== reader) return;
      selectionMenuOwner = null;
      requestSuppression(false, notify, force);
    };
    const sync = (force = false) => {
      if (disposed) return;
      const focused = document.activeElement;
      const editableFocused = !!focused?.closest(
        'input, textarea, select, [role="textbox"], [contenteditable]:not([contenteditable="false"])',
      );
      const library = document.querySelector('dialog[data-ps-library-reader="true"][open]');
      const modal = 'dialog[open], [aria-modal="true"]';
      const focusedModal = focused?.closest(modal);
      // A Salon dialog can remain underneath the modal library reader.
      const ownsReader = reader.matches("dialog")
        ? library === reader && (!focusedModal || focusedModal === reader)
        : !library && !document.querySelector(modal);
      const suppressSelectionMenu =
        foreground && ownsReader && !editableFocused && (!windows || inProse || textSelection());
      if (!suppressSelectionMenu) release(force);
      else {
        selectionMenuOwner = reader;
        requestSuppression(true, notify, force);
      }
    };
    const onFocusChange = (event?: Event) => {
      const target = event?.type === "focusin" ? event.target : null;
      if (
        windows &&
        target instanceof Element &&
        !target.closest(prose) &&
        !target.closest(".ps-selection-overlay")
      )
        inProse = false;
      sync();
    };
    const pointer = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element) || target.closest(".ps-selection-overlay")) return;
      inProse = reader.contains(target) && !!target.closest(prose) && !target.closest(editable);
      if (windows && !inProse) {
        release();
        return;
      }
      reader.dataset.selectionPointer =
        target.closest(prose) && event.button === 0 ? event.pointerType : "mouse";
      if (windows) sync();
    };
    const keyboard = (event: KeyboardEvent) => {
      if (event.key === "ContextMenu" || event.key === "F10" || event.key.startsWith("Arrow")) {
        reader.dataset.selectionPointer = "keyboard";
        if (windows) sync();
      }
    };
    const context = (event: MouseEvent) => {
      if (
        windows &&
        event.target instanceof Element &&
        event.target.closest(prose) &&
        !event.target.closest(editable) &&
        textSelection()
      )
        event.preventDefault();
    };
    document.addEventListener("pointerdown", pointer, true);
    reader.addEventListener("contextmenu", context);
    document.addEventListener("keydown", keyboard, true);
    if (windows) document.addEventListener("selectionchange", onFocusChange);
    const suspend = () => {
      foreground = false;
      release();
    };
    const resume = (event: Event) => {
      foreground = !document.hidden && document.hasFocus();
      sync(event.type === "ps-reader-rebind");
    };
    const afterFocusOut = () => queueMicrotask(onFocusChange);
    sync();
    document.addEventListener("focusin", onFocusChange, true);
    document.addEventListener("focusout", afterFocusOut, true);
    document.addEventListener("visibilitychange", resume);
    document.addEventListener("toggle", onFocusChange, true);
    document.addEventListener("close", onFocusChange, true);
    window.addEventListener("blur", suspend);
    window.addEventListener("pagehide", suspend);
    window.addEventListener("focus", resume);
    window.addEventListener("pageshow", resume);
    window.addEventListener("ps-reader-rebind", resume);
    return () => {
      disposed = true;
      document.removeEventListener("pointerdown", pointer, true);
      reader.removeEventListener("contextmenu", context);
      document.removeEventListener("keydown", keyboard, true);
      document.removeEventListener("selectionchange", onFocusChange);
      document.removeEventListener("focusin", onFocusChange, true);
      document.removeEventListener("focusout", afterFocusOut, true);
      document.removeEventListener("visibilitychange", resume);
      document.removeEventListener("toggle", onFocusChange, true);
      document.removeEventListener("close", onFocusChange, true);
      window.removeEventListener("blur", suspend);
      window.removeEventListener("pagehide", suspend);
      window.removeEventListener("focus", resume);
      window.removeEventListener("pageshow", resume);
      window.removeEventListener("ps-reader-rebind", resume);
      release();
    };
  }, [root, enabled]);
}

let nextSelectionId = 0;
const rangeSessions = new WeakMap<Range, { location: string; id: number }>();

export interface PendingSelectionState {
  readonly sessionId: number;
  /** Browser text may include a heading or ruby outside the persisted offsets. */
  readonly excerptText?: string;
  readonly excerptOnly?: boolean;
  readonly spans?: readonly MarkSpan[] | undefined;
  readonly paragraphIndex: number;
  readonly startUtf16: number;
  readonly endUtf16: number;
  readonly exact: string;
  readonly prefix: string;
  readonly suffix: string;
  readonly dockAnchor: DOMRect | { range: Range; backward: boolean };
  readonly activeMark: ReaderHighlightMark | null;
  readonly overlappingMarks: readonly ReaderHighlightMark[];
}
export type NoteTarget = Parameters<UnifiedReaderViewProps["onUpsertMark"]>[0];

function recolored(
  base: NoteTarget,
  paint: Pick<NoteTarget, "color" | "style" | "customColor">,
): NoteTarget {
  const mark = { ...base, ...paint };
  if (!paint.customColor) delete mark.customColor;
  return mark;
}

export function editableMark(mark: ReaderHighlightMark): NoteTarget {
  const draft: NoteTarget & { createdAt?: string; updatedAt?: string } = { ...mark };
  delete draft.createdAt;
  delete draft.updatedAt;
  return draft;
}

// Immutable paragraph lists are replaced on reload and released on window eviction.
const paragraphIndexes = new WeakMap<
  readonly ReaderParagraph[],
  ReadonlyMap<number, ReaderParagraph>
>();
export function paragraphIndexFor({ paragraphs }: ReaderChapter) {
  let index = paragraphIndexes.get(paragraphs);
  if (!index) {
    index = new Map(paragraphs.map((p) => [p.index, p]));
    paragraphIndexes.set(paragraphs, index);
  }
  return index;
}

type QuoteRange = MarkSpan & {
  readonly exact: string;
  readonly spans?: readonly MarkSpan[] | undefined;
};

function quoteMatches(chapter: ReaderChapter, target: QuoteRange) {
  const lines = paragraphIndexFor(chapter);
  if (target.spans) return !!verifiedSpans({ ...target, spans: target.spans }, lines);
  const paragraph = lines.get(target.paragraphIndex);
  const { startUtf16, endUtf16 } = target;
  return (
    !!paragraph &&
    startUtf16 < endUtf16 &&
    isGraphemeRange(paragraph.text, startUtf16, endUtf16) &&
    paragraph.text.slice(startUtf16, endUtf16) === target.exact
  );
}

// A saved mark may start outside a concealed paragraph. Check every covered
// paragraph against the current canvas, never the old reveal state of a mark.
function manualQuoteVisible(
  bookId: string,
  chapter: ReaderChapter,
  target: QuoteRange,
  revealedAtOpen = true,
) {
  const lines = paragraphIndexFor(chapter);
  const guarded = (target.spans?.length ? target.spans : [target]).filter(
    (span) => lines.get(span.paragraphIndex)?.hasHeimu,
  );
  if (!guarded.length) return true;
  if (!revealedAtOpen || typeof document === "undefined") return false;
  const canvas = Array.from(
    document.querySelectorAll<HTMLElement>(".ps-reader-root .reader-canvas"),
  ).find(
    (el) => el.dataset.readerBook === bookId && el.dataset.readerChapter === String(chapter.index),
  );
  const track = canvas?.querySelector<HTMLElement>(".reader-track");
  return !!track && readerSpansRevealed(track, chapter, { ...target, spans: guarded });
}

export function quoteIsVisible(bookId: string, chapter: ReaderChapter, target: QuoteRange) {
  return quoteMatches(chapter, target) && manualQuoteVisible(bookId, chapter, target);
}

export type ReaderExcerptTarget = MarkSpan & {
  readonly bubbleId?: string;
  readonly chapterKey: string;
  readonly exact: string;
  readonly spans?: readonly MarkSpan[];
  readonly revealed: boolean;
  readonly mark: Pick<ReaderHighlightMark, "id" | "partition"> | null;
};

// Keep source ownership live. A stale text offset may disable automatic note
// matching, but it does not invalidate the reader's actual selection.
export function readerExcerptProps(
  { book, chapters, marks, coReadingBubbles = [] }: UnifiedReaderViewProps,
  target: ReaderExcerptTarget,
) {
  const chapter = chapters.find((item) => item.key === target.chapterKey);
  const { spans } = target;
  const anchored = !!chapter && quoteMatches(chapter, target);
  const covered = (p: number, start: number, end: number) =>
    anchored &&
    (spans ?? [target]).some(
      (s) => s.paragraphIndex === p && s.startUtf16 <= start && s.endUtf16 >= end,
    );
  const bubble =
    book.origin === "coreading" && chapter
      ? coReadingBubbles.find((b) => {
          if (
            ![book.id, book.coReadingBookId, book.coReadingSlug].includes(b.bookId) ||
            b.chapterIndex !== chapter.index ||
            b.isWithdrawnPlaceholder ||
            b.revision === 2 ||
            (b.visibility !== "public" && !b.isMine)
          )
            return false;
          if (target.bubbleId)
            return (
              target.bubbleId === b.id &&
              b.paragraphIndex === target.paragraphIndex &&
              (b.paragraphIndex === -1 || b.quoteText === target.exact)
            );
          if (!b.quoteText || !safeExcerptText(b.body)) return false;
          const text = paragraphIndexFor(chapter).get(b.paragraphIndex)?.text;
          const start = b.charOffsetStart ?? text?.indexOf(b.quoteText) ?? -1;
          const end = b.charOffsetEnd ?? start + b.quoteText.length;
          return (
            start >= 0 &&
            text?.slice(start, end) === b.quoteText &&
            covered(b.paragraphIndex, start, end)
          );
        })
      : undefined;
  const ref = target.mark;
  const mark =
    ref &&
    marks.find(
      (item) => item.id === ref.id && item.partition === ref.partition && item.bookId === book.id,
    );
  const available =
    !book.coReadingTakenDown &&
    !!safeExcerptText(target.exact) &&
    (!target.bubbleId || !!bubble) &&
    (!ref || !!mark);
  const isVisible = () => !chapter || manualQuoteVisible(book.id, chapter, target, target.revealed);
  const heimuLocked = !isVisible();
  const selectedMark = target.bubbleId
    ? null
    : (mark ??
      (chapter &&
        marks.find(
          (m) =>
            m.bookId === book.id &&
            m.anchorState === "attached" &&
            (m.chapterKey ? m.chapterKey === chapter.key : m.chapterIndex === chapter.index) &&
            safeExcerptText(m.note) &&
            (m.spans ?? [m]).every((s) => covered(s.paragraphIndex, s.startUtf16, s.endUtf16)) &&
            quoteMatches(chapter, m),
        )));
  const personal = safeExcerptText(selectedMark?.note);
  const annotation =
    bubble &&
    excerptAnnotation({ ...bubble, displayName: bubble.authorName, noteText: bubble.body });
  const note = personal || annotation?.noteText;
  const privateNote = personal
    ? selectedMark?.visibility === "private_self"
    : annotation?.privateNote === true;
  const canShareNote =
    available &&
    !heimuLocked &&
    !!note &&
    !(spans ?? [target]).some(
      (s) => chapter && paragraphIndexFor(chapter).get(s.paragraphIndex)?.hasHeimu,
    );
  const source: ExcerptSourceAccess = {
    bookId: book.id,
    ...(book.origin === "coreading" && {
      bookKey: book.coReadingBookId || book.id,
      bookSlug: book.coReadingSlug ?? "",
      ...(book.coReadingScope && { bookScope: book.coReadingScope }),
    }),
    isVisible,
    visibility: book.origin === "coreading" ? "circle" : "local",
    available,
    revoked: !!book.coReadingTakenDown,
    heimuLocked,
    canShareNote,
    ...(mark && {
      mark: { bookId: mark.bookId, exact: mark.exact, anchorState: mark.anchorState },
    }),
  };
  return {
    source,
    quote: target.exact,
    chapterTitle: chapter?.title ?? "",
    ...(canShareNote && note
      ? {
          note,
          privateNote,
          personalNote: !!personal && book.origin === "local",
          noteAuthor: personal ? "" : (annotation?.noteAuthor ?? ""),
        }
      : {}),
  };
}

export function selectionClipboardText(
  chapter: ReaderChapter,
  selection: Pick<PendingSelectionState, "paragraphIndex" | "startUtf16" | "endUtf16" | "exact">,
) {
  const para = paragraphIndexFor(chapter).get(selection.paragraphIndex);
  const { startUtf16, endUtf16, exact } = selection;
  if (!para?.footnotes?.length || para.text.slice(startUtf16, endUtf16) !== exact) return exact;
  // Segments form a disjoint union even for overlapping or partially selected references.
  const { segments } = segmentInlineFootnotes(
    para.text,
    verifiedFootnotes(para.text, para.footnotes),
  );
  return segments
    .filter((s) => !s.notes.some(isNoteMarker) && s.start < endUtf16 && s.end > startUtf16)
    .map((s) => para.text.slice(Math.max(s.start, startUtf16), Math.min(s.end, endUtf16)))
    .join("");
}

function PositionedSelectionDock({
  anchor,
  ...props
}: ComponentProps<typeof SelectionDock> & { anchor: PendingSelectionState["dockAnchor"] }) {
  return (
    <ReaderOverlayHost label="选区操作" anchor={anchor} coReading={!!props.isCoReading}>
      <SelectionDock {...props} />
    </ReaderOverlayHost>
  );
}

function fromMark(mark: ReaderHighlightMark) {
  const { paragraphIndex, startUtf16, endUtf16, exact, prefix, suffix } = mark;
  return {
    paragraphIndex,
    startUtf16,
    endUtf16,
    exact,
    prefix,
    suffix,
    spans: mark.spans,
    activeMark: mark,
  };
}

export function selectMark(
  rect: DOMRect,
  marks: readonly ReaderHighlightMark[],
): PendingSelectionState {
  return {
    sessionId: ++nextSelectionId,
    ...fromMark(marks[0]!),
    dockAnchor: rect,
    overlappingMarks: marks,
  };
}

function sourceForBoundary(root: HTMLElement, node: Node) {
  const element = node instanceof Element ? node : node.parentElement;
  if (element?.closest(".inline-note-trigger, .inline-note-popover, .reader-inline-bubble"))
    return null;
  const direct = element?.closest<HTMLElement>("[data-para-index]");
  if (direct && root.contains(direct)) return direct;
  const paragraph = element?.closest<HTMLElement>(".reader-paragraph");
  if (!paragraph || (element !== paragraph && element?.tagName !== "P")) return null;
  const fallback = paragraph?.querySelector<HTMLElement>("[data-para-index]");
  return fallback && root.contains(fallback) ? fallback : null;
}

// Walk only the selected paragraph siblings, even for a reverse drag in a long chapter.
function selectedSources(root: HTMLElement, range: Range) {
  const first = sourceForBoundary(root, range.startContainer);
  const last = sourceForBoundary(root, range.endContainer);
  if (!first || !last) return null;
  if (first === last) return [first];
  const sources = [first];
  const block = first.closest(".reader-paragraph") ?? first;
  const end = last.closest(".reader-paragraph") ?? last;
  if (block === end || block.parentElement !== end.parentElement) return null;
  for (let next = block.nextElementSibling; next; next = next.nextElementSibling) {
    if (next.matches(".publisher-flow")) return null;
    const source = next.matches("[data-para-index]")
      ? next
      : next.querySelector("[data-para-index]");
    if (source instanceof HTMLElement) sources.push(source);
    if (next === end) return source === last ? sources : null;
  }
  return null;
}

// A Range is already ordered, including backward selections. Element offsets
// are gaps between children, so the first excluded child is our stop sentinel.
function excerptSources(root: HTMLElement, range: Range) {
  const touched = new Set<HTMLElement>();
  let title = false;
  const inspect = (element: Element) => {
    if (!element.matches("[data-para-index], .reader-chapter-title")) return;
    if (!range.intersectsNode(element)) return;
    if (element.matches(".reader-chapter-title")) title = true;
    if (element instanceof HTMLElement && element.hasAttribute("data-para-index"))
      touched.add(element);
  };
  // Non-DOM range adapters expose a pre-scoped fragment with selectors only.
  if (!range.commonAncestorContainer && !root.childNodes) {
    const fragment: ParentNode = root;
    for (const source of fragment.querySelectorAll<HTMLElement>("[data-para-index]"))
      if (range.intersectsNode(source)) touched.add(source);
    title =
      !touched.size &&
      Array.from(fragment.querySelectorAll(".reader-chapter-title")).some((node) =>
        range.intersectsNode(node),
      );
  } else {
    const after = (node: Node): Node | null => {
      for (
        let current: Node | null = node;
        current && current !== root;
        current = current.parentNode
      ) {
        if (current.nextSibling) return current.nextSibling;
      }
      return null;
    };
    const { startContainer: start, startOffset, endContainer: end, endOffset } = range;
    const enclosing: Element[] = [];
    for (
      let parent = start instanceof Element ? start : start.parentElement;
      parent && parent !== root;
      parent = parent.parentElement
    ) {
      enclosing.push(parent);
    }
    enclosing.reverse().forEach(inspect);
    const stop = end.childNodes[endOffset] ?? after(end);
    let node: Node | null = start.childNodes[startOffset] ?? after(start);
    while (node && node !== stop) {
      if (node instanceof Element) inspect(node);
      node = node.firstChild ?? after(node);
    }
    if (node !== stop) return null;
  }
  return title || touched.size ? [...touched] : null;
}

type IndexedMark = { mark: PaintedMark; order: number };
const markBuckets = new WeakMap<readonly PaintedMark[], Map<number, IndexedMark[]>>();

function overlappingSelection(marks: readonly PaintedMark[], spans: readonly MarkSpan[]) {
  let byParagraph = markBuckets.get(marks);
  if (!byParagraph) {
    byParagraph = new Map();
    for (const [order, mark] of marks.entries()) {
      const bucket = byParagraph.get(mark.paragraphIndex) ?? [];
      bucket.push({ mark, order });
      byParagraph.set(mark.paragraphIndex, bucket);
    }
    markBuckets.set(marks, byParagraph);
  }
  const hits: IndexedMark[] = [];
  for (const span of spans) {
    for (const entry of byParagraph.get(span.paragraphIndex) ?? []) {
      if (entry.mark.startUtf16 < span.endUtf16 && entry.mark.endUtf16 > span.startUtf16)
        hits.push(entry);
    }
  }
  if (spans.length > 1) hits.sort((a, b) => a.order - b.order);
  return [...new Set(hits.map(({ mark }) => originalMark(mark)))];
}

function visibleSourceIndex(source: HTMLElement) {
  const raw = source.dataset.paraIndex;
  const index = Number(raw);
  if (!raw?.trim() || !Number.isSafeInteger(index) || index < 0) return null;
  return source.closest?.('[data-revealed="false"]') ? null : index;
}

function collapsedBoundary(container: Node, offset: number) {
  const point = document.createRange();
  try {
    point.setStart(container, offset);
    point.collapse(true);
    return point;
  } catch {
    return null;
  }
}

function compareBoundaryPoints(left: Range, right: Range) {
  return left.compareBoundaryPoints(Range.START_TO_START, right);
}

function clampRangeToSource(range: Range, source: HTMLElement) {
  const sourceRange = document.createRange();
  sourceRange.selectNodeContents(source);
  const sourceStart = sourceRange.cloneRange();
  sourceStart.collapse(true);
  const sourceEnd = sourceRange.cloneRange();
  sourceEnd.collapse(false);
  const startPoint = collapsedBoundary(range.startContainer, range.startOffset);
  const endPoint = collapsedBoundary(range.endContainer, range.endOffset);
  if (!startPoint || !endPoint) return null;
  if (compareBoundaryPoints(startPoint, sourceEnd) > 0) return null;
  if (compareBoundaryPoints(endPoint, sourceStart) < 0) return null;
  const normalized = range.cloneRange();
  if (compareBoundaryPoints(startPoint, sourceStart) < 0) normalized.setStart(source, 0);
  if (compareBoundaryPoints(endPoint, sourceEnd) > 0) {
    normalized.setEnd(source, source.childNodes.length);
  }
  return normalized;
}

function sourceTextOffset(source: HTMLElement, container: Node, offset: number) {
  const prefix = document.createRange();
  prefix.selectNodeContents(source);
  try {
    prefix.setEnd(container, offset);
    return Math.max(0, Math.min(source.textContent?.length ?? 0, prefix.toString().length));
  } catch {
    return null;
  }
}

// Native copy can span several source nodes, including EPUB references imported
// as separate paragraphs. Keep native whitespace and leave ordinary copies alone.
export function nativeClipboardText(root: HTMLElement, chapter: ReaderChapter) {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount !== 1 || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  if (!root.contains(range.commonAncestorContainer)) return null;
  const sources = selectedSources(root, range);
  if (!sources) return null;
  const parts: string[] = [];
  let changed = false;
  let joinNext = false;
  for (const source of sources) {
    const paragraphIndex = visibleSourceIndex(source);
    if (paragraphIndex === null || !readerSpansRevealed(root, chapter, { paragraphIndex }))
      return null;
    const part = clampRangeToSource(range, source);
    if (!part) return null;
    const startUtf16 = sourceTextOffset(source, part.startContainer, part.startOffset);
    if (startUtf16 === null) return null;
    const exact = part.toString();
    const clean = selectionClipboardText(chapter, {
      paragraphIndex,
      startUtf16,
      endUtf16: startUtf16 + exact.length,
      exact,
    });
    if (clean !== exact) changed = true;
    if (clean) {
      if (parts.length && !joinNext) parts.push("\n");
      parts.push(clean);
    }
    joinNext = !clean && !!exact;
  }
  const cleaned = parts.join("");
  return changed && cleaned ? cleaned : null;
}

// Selection ranges are ordered in document order even for a reverse drag.
// Resolve both endpoints against their own paragraph. Browser Range.toString()
// may include presentation text and cannot serve as a persisted offset.
export function readSelection(
  root: HTMLElement,
  chapter: ReaderChapter,
  marks: readonly PaintedMark[],
): PendingSelectionState | null {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return null;
  const range = selection.getRangeAt(0);
  if (!root.contains(range.commonAncestorContainer)) return null;
  const nativeText = selection.toString().trim();
  const backward =
    selection.focusNode === range.startContainer && selection.focusOffset === range.startOffset;
  const anchorFor = (spans: readonly MarkSpan[]) => {
    // Pointer-up and selectionchange can report the same mutable native range.
    const location = JSON.stringify([chapter.key, spans, nativeText]);
    let session = rangeSessions.get(range);
    if (session?.location !== location) {
      session = { location, id: ++nextSelectionId };
      rangeSessions.set(range, session);
    }
    return { sessionId: session.id, dockAnchor: { range: range.cloneRange(), backward } };
  };
  const sources = selectedSources(root, range);
  // Offset-free selections can cross a synthetic heading, publisher containers
  // or a footnote. Keep all touched paragraph IDs for live spoiler checks.
  const fallback = (): PendingSelectionState | null => {
    if (!nativeText) return null;
    const touched = excerptSources(root, range);
    if (!touched) return null;
    const spans: MarkSpan[] = [];
    for (const node of touched) {
      const paragraphIndex = visibleSourceIndex(node);
      if (paragraphIndex === null) return null;
      spans.push({ paragraphIndex, startUtf16: 0, endUtf16: 0 });
    }
    const first = spans[0] ?? { paragraphIndex: -1, startUtf16: 0, endUtf16: 0 };
    if (!readerSpansRevealed(root, chapter, { ...first, spans })) return null;
    return {
      ...first,
      spans,
      exact: nativeText,
      excerptOnly: true,
      prefix: "",
      suffix: "",
      ...anchorFor(spans),
      activeMark: null,
      overlappingMarks: [],
    };
  };
  if (!sources) return fallback();
  const paragraphs = paragraphIndexFor(chapter);
  const ranges: MarkSpan[] = [];
  for (const source of sources) {
    const paragraphIndex = visibleSourceIndex(source);
    if (paragraphIndex === null) return null;
    const part = clampRangeToSource(range, source);
    if (!part) return fallback();
    const startUtf16 = offsetInParagraph(source, part.startContainer, part.startOffset);
    const endUtf16 = offsetInParagraph(source, part.endContainer, part.endOffset);
    if (startUtf16 === null || endUtf16 === null) return fallback();
    ranges.push({ paragraphIndex, startUtf16, endUtf16 });
  }
  if (
    !readerSpansRevealed(root, chapter, {
      paragraphIndex: ranges[0]!.paragraphIndex,
      spans: ranges,
    })
  )
    return null;
  const selected = selectionText(paragraphs, ranges);
  if (!selected) return fallback();
  const spans = selected.spans ?? [selected];
  const overlappingMarks = overlappingSelection(marks, spans);
  const activeMark =
    overlappingMarks.find(
      (m) =>
        m.paragraphIndex === selected.paragraphIndex &&
        m.startUtf16 === selected.startUtf16 &&
        m.endUtf16 === selected.endUtf16 &&
        m.exact === selected.exact,
    ) ?? null;
  return {
    ...anchorFor(ranges),
    ...selected,
    ...(nativeText && nativeText !== selected.exact && { excerptText: nativeText }),
    activeMark,
    overlappingMarks,
  };
}

function clipboardQuote(chapter: ReaderChapter, selection: PendingSelectionState) {
  if (!selection.spans) return selectionClipboardText(chapter, selection);
  const paragraphs = paragraphIndexFor(chapter);
  return selection.spans
    .map((span) => {
      const exact =
        paragraphs.get(span.paragraphIndex)?.text.slice(span.startUtf16, span.endUtf16) ?? "";
      return selectionClipboardText(chapter, { ...span, exact });
    })
    .join("\n");
}

type SelectionProps = {
  reader: UnifiedReaderViewProps;
  chapter: ReaderChapter;
  selection: PendingSelectionState;
  setSelection: Dispatch<SetStateAction<PendingSelectionState | null>>;
  edit: (note: NoteTarget) => void;
  excerpt: (selection: PendingSelectionState) => void;
  lookup: (term: string) => void;
  translate: () => void;
  requestShare?: (destination: ShareRequest["destination"], quote: string) => boolean;
};

function nativeRangeIsValid(anchor: PendingSelectionState["dockAnchor"]) {
  if (!("range" in anchor)) return true;
  const range = anchor.range;
  const sourceForNode = (node: Node) => {
    const element = node instanceof Element ? node : node.parentElement;
    return element?.closest<HTMLElement>(".reader-track") ?? null;
  };
  const start = sourceForNode(range.startContainer);
  const end = sourceForNode(range.endContainer);
  return Boolean(
    !range.collapsed &&
    range.startContainer.isConnected &&
    range.endContainer.isConnected &&
    start &&
    end &&
    start === end &&
    range.toString().trim(),
  );
}

function nativeSelectionMatchesAnchor(anchor: PendingSelectionState["dockAnchor"]) {
  if (!("range" in anchor)) return true;
  const selection = window.getSelection();
  if (!selection || selection.rangeCount !== 1) return false;
  const range = selection.getRangeAt(0);
  return (
    range.startContainer === anchor.range.startContainer &&
    range.startOffset === anchor.range.startOffset &&
    range.endContainer === anchor.range.endContainer &&
    range.endOffset === anchor.range.endOffset
  );
}

export function ReaderSelection(props: SelectionProps) {
  const { reader, chapter, selection } = props;
  if (reader.book.coReadingTakenDown) return null;
  const selectionKey = JSON.stringify([reader.book.id, chapter.key, selection.sessionId]);
  return <SelectionSession key={selectionKey} {...props} selectionKey={selectionKey} />;
}

function SelectionSession({
  reader,
  chapter,
  selection,
  setSelection,
  edit,
  excerpt,
  lookup,
  translate,
  requestShare,
  selectionKey,
}: SelectionProps & { selectionKey: string }) {
  const { book, prefs, isDark, isLoggedIn, onNotify, onSendExcerptToSalon } = reader;
  const isCoReading = book.origin === "coreading";
  const { exact, activeMark, paragraphIndex, startUtf16, endUtf16, prefix, suffix } = selection;
  const mounted = useRef(false);
  const [pickingColor, setPickingColor] = useState(false);
  const [draftId] = useState(
    () =>
      activeMark?.id ??
      crypto.randomUUID?.() ??
      `mk_${crypto.getRandomValues(new Uint32Array(4)).join("_")}`,
  );
  const visible = () =>
    mounted.current && !book.coReadingTakenDown && quoteIsVisible(book.id, chapter, selection);
  const requireVisible = () => {
    if (visible()) return true;
    if (mounted.current) onNotify("请先揭开黑幕或重新选择原文");
    return false;
  };
  const close = () => {
    if (!mounted.current) return;
    setSelection((current) => (current?.sessionId === selection.sessionId ? null : current));
    if (nativeSelectionMatchesAnchor(selection.dockAnchor))
      window.getSelection()?.removeAllRanges();
  };
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useLayoutEffect(() => {
    if (
      nativeSelectionMatchesAnchor(selection.dockAnchor) &&
      nativeRangeIsValid(selection.dockAnchor)
    )
      return;
    setSelection((current) => (current === selection ? null : current));
  }, [selection, setSelection]);

  useEffect(() => {
    if (!("range" in selection.dockAnchor)) return;
    let frame: number | null = null;
    const onSelectionChange = () => {
      if (!mounted.current || frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        if (!mounted.current) return;
        if (
          nativeSelectionMatchesAnchor(selection.dockAnchor) &&
          nativeRangeIsValid(selection.dockAnchor)
        )
          return;
        // A replacement range belongs to the next dock, and to native copy.
        setSelection((current) => (current === selection ? null : current));
      });
    };
    document.addEventListener("selectionchange", onSelectionChange);
    return () => {
      document.removeEventListener("selectionchange", onSelectionChange);
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [selection, setSelection]);

  const target = (): NoteTarget =>
    activeMark
      ? {
          ...editableMark(activeMark),
          chapterIndex: chapter.index,
          chapterKey: chapter.key,
          chapterTitle: chapter.title,
        }
      : {
          id: draftId,
          bookId: book.id,
          bookTitle: book.title,
          bookAuthor: book.author,
          chapterIndex: chapter.index,
          chapterKey: chapter.key,
          chapterTitle: chapter.title,
          paragraphIndex,
          startUtf16,
          endUtf16,
          ...(selection.spans && { spans: selection.spans }),
          exact,
          prefix,
          suffix,
          anchorState: "attached",
          color: "red",
          style: prefs.defaultHighlightStyle,
          note: "",
          visibility: "private_self",
        };
  // The session survives draft -> saved ID replacement. Serialize writes so the
  // persisted mark, as well as React state, reflects the last tap.
  const writes = useRef<{
    sequence: number;
    pending: Pick<NoteTarget, "color" | "style" | "customColor"> | null;
    running: Promise<void> | null;
    lastSaved: ReaderHighlightMark | null;
    deleting: boolean;
  }>({ sequence: 0, pending: null, running: null, lastSaved: null, deleting: false });
  const flushHighlightWrites = async () => {
    const queue = writes.current;
    // Painting a new mark can replace the native Range's text nodes.
    const anchor = selection.dockAnchor;
    const savedAnchor = "range" in anchor ? anchor.range.getBoundingClientRect() : anchor;
    try {
      await Promise.resolve();
      while (queue.pending && visible()) {
        const { sequence, pending } = queue;
        queue.pending = null;
        try {
          const base = queue.lastSaved ? editableMark(queue.lastSaved) : target();
          const saved = await reader.onUpsertMark(recolored(base, pending));
          if (!mounted.current) return;
          queue.lastSaved = saved;
          if (sequence !== queue.sequence) continue;
          setSelection((prev) =>
            prev?.sessionId === selection.sessionId
              ? {
                  ...prev,
                  ...fromMark(saved),
                  dockAnchor: nativeRangeIsValid(prev.dockAnchor) ? prev.dockAnchor : savedAnchor,
                  overlappingMarks: [
                    saved,
                    ...prev.overlappingMarks.filter(
                      (m) => m.id !== saved.id || m.partition !== saved.partition,
                    ),
                  ],
                }
              : prev,
          );
          onNotify("划线已保存");
        } catch {
          if (mounted.current && sequence === queue.sequence) onNotify("划线保存失败", "error");
        }
      }
    } finally {
      queue.pending = null;
      queue.running = null;
    }
  };
  const scheduleHighlight = (
    color: NoteTarget["color"],
    style: NoteTarget["style"],
    customColor?: NoteTarget["customColor"],
  ) => {
    const queue = writes.current;
    if (queue.deleting || !requireVisible()) return;
    try {
      localStorage.setItem(
        "ps_v3_last_highlight_paint",
        JSON.stringify({ color, style, ...(customColor ? { customColor } : {}) }),
      );
    } catch {
      /* ignore */
    }
    queue.sequence++;
    queue.pending = { color, style, ...(customColor && { customColor }) };
    queue.running ??= flushHighlightWrites();
  };
  const autoAppliedSession = useRef<number | null>(null);
  useEffect(() => {
    if (selection.excerptOnly || activeMark || autoAppliedSession.current === selection.sessionId)
      return;
    let enabled = false;
    let paint: {
      color: NoteTarget["color"];
      style: NoteTarget["style"];
      customColor?: NoteTarget["customColor"];
    } = { color: "yellow", style: prefs.defaultHighlightStyle };
    try {
      enabled = localStorage.getItem("ps_v3_reader_quick_highlight") === "on";
      const raw = localStorage.getItem("ps_v3_last_highlight_paint");
      if (raw) {
        const parsed = JSON.parse(raw) as typeof paint;
        if (parsed?.color && parsed?.style) paint = parsed;
      }
    } catch {
      enabled = false;
    }
    if (!enabled) return;
    autoAppliedSession.current = selection.sessionId;
    scheduleHighlight(paint.color, paint.style, paint.customColor);
  });
  return (
    <>
      {pickingColor && (
        <MarkColorPicker
          initial={activeMark?.customColor}
          style={activeMark?.style ?? prefs.defaultHighlightStyle}
          onApply={scheduleHighlight}
          onClose={() => setPickingColor(false)}
        />
      )}
      <PositionedSelectionDock
        excerptOnly={!!selection.excerptOnly}
        pickingColor={pickingColor}
        onCustomColor={() => {
          // The native picker and HEX field take focus. Keep the validated UTF-16
          // selection and detach the toolbar from the browser's transient Range.
          const anchor = selection.dockAnchor;
          if ("range" in anchor) {
            setSelection({ ...selection, dockAnchor: anchor.range.getBoundingClientRect() });
            window.getSelection()?.removeAllRanges();
          }
          setPickingColor(true);
        }}
        anchor={selection.dockAnchor}
        isDark={isDark}
        isCoReading={isCoReading}
        canPublish={isCoReading && !selection.spans}
        published={isCoReading && !!activeMark && hasPublishedReceipt(activeMark)}
        activeMark={activeMark}
        overlappingMarks={selection.overlappingMarks}
        selectionKey={selectionKey}
        preferredStyle={prefs.defaultHighlightStyle}
        onSelectOverlapMark={(m) => {
          if (writes.current.running || writes.current.deleting) {
            onNotify("划线正在更新，请稍候");
            return;
          }
          setSelection({
            ...selection,
            ...fromMark(m),
            excerptText: m.exact,
            sessionId: ++nextSelectionId,
          });
        }}
        onPickHighlight={scheduleHighlight}
        onDeleteHighlight={async () => {
          if (!activeMark || writes.current.deleting) return;
          if (writes.current.running) {
            onNotify("划线正在保存，请稍候");
            return;
          }
          writes.current.deleting = true;
          try {
            await reader.onDeleteMark(activeMark.id, activeMark.partition);
            if (mounted.current) onNotify("划线已删除");
            close();
          } catch {
            if (mounted.current) onNotify("删除失败", "error");
          } finally {
            writes.current.deleting = false;
          }
        }}
        onCopy={async () => {
          if (!requireVisible()) return;
          try {
            const text = clipboardQuote(chapter, selection);
            if (!text) {
              onNotify("未选中正文", "error");
              return;
            }
            await navigator.clipboard.writeText(text);
            if (mounted.current) onNotify("已复制正文");
            close();
          } catch {
            if (mounted.current) onNotify("复制失败，请手动复制", "error");
          }
        }}
        onOpenNoteEditor={async () => {
          const queue = writes.current;
          if (queue.deleting) return;
          if (queue.running) await queue.running;
          if (!requireVisible()) return;
          const draft = queue.lastSaved
            ? {
                ...editableMark(queue.lastSaved),
                chapterIndex: chapter.index,
                chapterKey: chapter.key,
                chapterTitle: chapter.title,
              }
            : target();
          edit(
            isCoReading && !activeMark && !draft.spans ? { ...draft, visibility: "public" } : draft,
          );
          close();
        }}
        onOpenExcerptCard={() => {
          if (!mounted.current || book.coReadingTakenDown) return;
          excerpt(selection);
          close();
        }}
        onTranslate={
          selection.spans || book.presentation === "comic"
            ? undefined
            : () => {
                if (!requireVisible()) return;
                translate();
                close();
              }
        }
        onOpenDictionary={() => {
          if (!requireVisible()) return;
          lookup(exact.slice(0, 32).replace(/[\uD800-\uDBFF]$/, ""));
          close();
        }}
        onShareToCircle={() => {
          if (isCoReading || !requireVisible()) return;
          if (requestShare) {
            if (requestShare("circle", exact)) close();
          } else {
            reader.onShareExcerptToCircle(exact, chapter.title);
            close();
          }
        }}
        {...(!isCoReading && (requestShare || (onSendExcerptToSalon && isLoggedIn))
          ? {
              onSendToSalon: () => {
                if (!requireVisible()) return;
                if (requestShare) {
                  if (requestShare("salon", exact)) close();
                } else {
                  onSendExcerptToSalon?.(exact);
                  close();
                }
              },
            }
          : {})}
      />
    </>
  );
}

// Native marks do not round-trip arbitrary locator fields. Keep just the
// publication receipt, never the quote or note body. A missing receipt on an
// old public note is ambiguous and must not be inferred from matching text.
type Publication =
  | "local"
  | "pending"
  | "pending-private"
  | "private"
  | "withdrawn"
  | "unlinked"
  | `published:${string}`;
const transientReceipts = new Map<string, Publication>();

function receiptKey(mark: NoteTarget) {
  return `ps:reader:bubble:${JSON.stringify([mark.bookId, mark.partition ?? "account", mark.id])}`;
}

export function hasPublishedReceipt(mark: NoteTarget) {
  return publicationFor(receiptKey(mark))?.startsWith("published:") === true;
}

function publicationFor(key: string): Publication | null {
  const fallback = transientReceipts.get(key);
  if (fallback) return fallback;
  try {
    const value = window.localStorage.getItem(key);
    if (
      value === "local" ||
      value === "pending" ||
      value === "pending-private" ||
      value === "private" ||
      value === "withdrawn" ||
      value === "unlinked"
    )
      return value;
    if (value?.startsWith("published:") && value.length > "published:".length)
      return value as Publication;
  } catch {
    // Storage may be unavailable in a restricted webview.
  }
  return null;
}

function recordPublication(key: string, value: Publication) {
  try {
    window.localStorage.setItem(key, value);
    transientReceipts.delete(key);
  } catch {
    transientReceipts.set(key, value);
  }
}

async function publishSelection(reader: UnifiedReaderViewProps, mark: NoteTarget, bookId: string) {
  const input = {
    bookId,
    chapterIndex: mark.chapterIndex,
    paragraphIndex: mark.paragraphIndex,
    quoteText: mark.exact,
    charOffsetStart: mark.startUtf16,
    charOffsetEnd: mark.endUtf16,
    quotePrefix: mark.prefix,
    quoteSuffix: mark.suffix,
    body: mark.note,
    visibility: mark.visibility,
  };
  // The shell callback currently overwrites chapterIndex and drops the reply.
  // Use the same idempotent native port with the captured chapter and receipt.
  const result: unknown = isTauriRuntime()
    ? await getClientPort().createCoReadingBubble(input)
    : await reader.onCreateCoReadingBubble(input);
  if (result && typeof result === "object" && "id" in result && typeof result.id === "string")
    return result.id;
  return null;
}

export function ReaderNoteEditor({
  reader,
  target,
  close,
}: {
  reader: UnifiedReaderViewProps;
  target: NoteTarget;
  close: () => void;
}) {
  // Shared discussion anchors address one paragraph. Keep a longer selection
  // together as a private annotation without publishing an incorrect range.
  const isCoReading = reader.book.origin === "coreading";
  const crossParagraph = !!target.spans;
  const chapter = reader.chapters.find((c) =>
    target.chapterKey ? c.key === target.chapterKey : c.index === target.chapterIndex,
  );
  const canQuote = () =>
    !!chapter && !reader.book.coReadingTakenDown && quoteIsVisible(reader.book.id, chapter, target);
  const existing = reader.marks.find(
    (m) => m.id === target.id && (!target.partition || m.partition === target.partition),
  );
  const instance = useRef<symbol | null>(null);
  useLayoutEffect(() => {
    instance.current = Symbol();
    return () => {
      instance.current = null;
    };
  }, [reader.book.id, target]);
  return (
    <NoteQuickEditor
      key={receiptKey(target)}
      open
      isDark={reader.isDark}
      isCoReading={isCoReading}
      crossParagraph={crossParagraph}
      published={isCoReading && hasPublishedReceipt(target)}
      quoteText={canQuote() ? target.exact : "原文暂不可见"}
      initialNote={target.note}
      initialColor={target.color}
      initialCustomColor={target.customColor}
      initialStyle={target.style}
      initialVisibility={target.visibility}
      onClose={close}
      onSave={async ({ note, color, customColor, style, visibility: requested }) => {
        const editorInstanceId = instance.current;
        const { canPublish, visibility, limit } = noteCapabilities(
          isCoReading,
          crossParagraph,
          requested,
        );
        const mark = recolored(
          { ...target, note, visibility },
          { color, style, ...(customColor && { customColor }) },
        );
        const { bookId, chapterIndex } = mark;
        const current = () => !!editorInstanceId && instance.current === editorInstanceId;
        if (!current() || bookId !== reader.book.id) return "书目已切换，请重新打开笔记。";
        if (!canQuote()) return "原文已隐藏或不可用，请重新选择。";
        if (note.length > limit) return `内容超过 ${limit} 个字符，请缩短后再保存。`;
        if (!canPublish) {
          const saved = await reader.onUpsertMark(mark);
          if (isCoReading) recordPublication(receiptKey(saved), "local");
          if (current()) reader.onNotify(isCoReading ? "已保存本机笔记" : "笔记已保存", "success");
          return;
        }
        const key = receiptKey(mark);
        const remoteBookId = reader.book.coReadingBookId ?? bookId;
        const canvas = document.querySelector<HTMLElement>(".ps-reader-root .reader-canvas");
        const sameChapter = () =>
          !canvas ||
          (canvas.isConnected &&
            canvas.dataset.readerBook === bookId &&
            canvas.dataset.readerChapter === String(chapterIndex));
        const link =
          publicationFor(key) ??
          (target.note && target.visibility === "public" ? "unlinked" : null);
        const publishing = visibility === "public" && !!note;
        // Preserve first-time private annotations without reposting a withdrawn public one.
        const creatingPrivate =
          visibility === "private_self" &&
          !!note &&
          note.length <= BUBBLE_BODY_MAX_LENGTH &&
          mark.exact.length <= 1000 &&
          (link === "pending-private" || (!link && !target.note));
        const bubbleId = link?.startsWith("published:") ? link.slice("published:".length) : null;
        if (!publishing && (bubbleId || link === "unlinked")) {
          if (!bubbleId || !reader.onWithdrawBubble) {
            return "无法自动撤回原批注，原文可能仍公开。请先到共读讨论中撤回原批注。";
          }
          try {
            await reader.onWithdrawBubble(bubbleId);
          } catch {
            return "撤回失败，原批注可能仍公开。请重试或到共读讨论中撤回。";
          }
          recordPublication(key, "withdrawn");
          if (!current()) return;
        }
        const overQuoteLimit = mark.exact.length > 1000;
        if (publishing && overQuoteLimit && !bubbleId && link !== "unlinked") {
          if (!sameChapter()) return "章节已切换，请回到原章节重试发布。";
          try {
            const local = await reader.onUpsertMark({ ...mark, visibility: "private_self" });
            recordPublication(receiptKey(local), "local");
          } catch {
            return "本机笔记保存失败，请重试。";
          }
          if (!current()) return;
          reader.onNotify("已保存本机笔记。引文超过 1000 字，请缩短选区后再发布。");
          return "引文过长，请缩短选区或仅保存本机笔记";
        }
        const saved = await reader.onUpsertMark(mark);
        const savedKey = receiptKey(saved);
        if (creatingPrivate || (publishing && !bubbleId && link !== "unlinked")) {
          recordPublication(savedKey, creatingPrivate ? "pending-private" : "pending");
        } else if (!link && !publishing) {
          recordPublication(savedKey, "local");
        }
        if (!current()) return;
        if (!publishing && !creatingPrivate) {
          if (link === "pending") {
            reader.onNotify(
              "已保存本机笔记。上次发布结果未确认，请到共读讨论中检查并撤回。",
              "error",
            );
          } else reader.onNotify("已保存本机笔记", "success");
          return;
        }
        if (bubbleId || link === "unlinked") {
          reader.onNotify("已保存本机笔记，讨论中的原批注未修改。");
          return;
        }
        if (!sameChapter() || !canQuote()) return "笔记已保存到本机。请回到原文后重试发布。";
        let id: string | null;
        try {
          id = await publishSelection(reader, mark, remoteBookId);
        } catch {
          return creatingPrivate
            ? "笔记已保存到本机，私密批注同步未确认，请重试。"
            : "笔记已保存到本机，批注发布未确认，请重试。";
        }
        recordPublication(
          savedKey,
          id
            ? creatingPrivate
              ? "private"
              : `published:${id}`
            : creatingPrivate
              ? "pending-private"
              : "unlinked",
        );
        if (!current()) return;
        if (isTauriRuntime() && canvas && sameChapter()) reader.onChapterChange?.(chapterIndex);
        if (id) reader.onNotify(creatingPrivate ? "已保存私密批注" : "批注已发布", "success");
        else reader.onNotify("笔记已保存到本机，请到共读讨论中确认发布结果。");
      }}
      {...(existing
        ? {
            onDelete: async () => {
              await reader.onDeleteMark(target.id, target.partition);
              if (instance.current)
                reader.onNotify(
                  isCoReading ? "已删除本机笔记，讨论中的批注需另行撤回。" : "已删除笔记",
                );
            },
          }
        : {})}
    />
  );
}

import type {
  ReaderAnnotationBacklink,
  ReaderDefinitionLocation,
  ReaderInternalTarget,
} from "@powlshaw/contracts";
import { isGraphemeBoundary } from "@powlshaw/reader-core";
import type { MarkSpan, ReaderChapter } from "@/ports/types";
import type { ReaderPosition } from "./readerAnchor";

export type NoteOriginal = ReaderAnnotationBacklink | ReaderInternalTarget;

export interface NoteReturnPoint extends Readonly<ReaderPosition> {
  readonly chapterKey: string;
  readonly semanticGeneration?: number;
  readonly entry: {
    readonly kind: "endnote" | "popup";
    readonly noteId: string;
    /** A physical chapter can contain several independently collapsible note lists. */
    readonly logicalNodeId?: string;
    readonly candidateId?: string;
    readonly focusId?: string;
    readonly scrollTop?: number;
  };
  readonly selection?:
    | (MarkSpan & {
        readonly exact: string;
        readonly spans?: readonly MarkSpan[] | undefined;
        readonly backward?: boolean;
      })
    | null;
}

export type NoteMove =
  | { readonly kind: "jump"; readonly position: ReaderPosition }
  | { readonly kind: "back"; readonly position: NoteReturnPoint };

export interface NoteHistoryOptions {
  readonly bookId: string;
  /** Check the live reader session, including the account and open generation. */
  readonly isCurrent: (bookId: string) => boolean;
  /** Return the resident chapter when possible. Loading must never move the viewport. */
  readonly loadChapter: (index: number, signal: AbortSignal) => Promise<ReaderChapter | undefined>;
  /** Synchronous commit only. Restore entry focus and selection after this placement settles. */
  readonly apply: (move: NoteMove, chapter: ReaderChapter) => boolean;
  readonly timeoutMs?: number;
}

export type NoteNavigationResult =
  "applied" | "empty" | "unavailable" | "cancelled" | "timeout" | "failed";

function index(value: number) {
  return Number.isSafeInteger(value) && value >= 0;
}

function matchesChapter(chapter: ReaderChapter, key: string, ordinal: number) {
  return (
    typeof key === "string" &&
    !!key.trim() &&
    chapter.key === key &&
    chapter.index === ordinal &&
    !chapter.deferred &&
    !chapter.windowInvalidated?.aborted
  );
}

/** Only the list that captured this entry may expand and take focus on return. */
export function endnoteReturnEntry(
  point: NoteReturnPoint | null | undefined,
  chapter: ReaderChapter,
  logicalNodeId?: string,
) {
  if (
    point?.entry.kind !== "endnote" ||
    point.entry.logicalNodeId !== logicalNodeId ||
    point.semanticGeneration !== chapter.semanticGeneration ||
    !matchesChapter(chapter, point.chapterKey, point.chapterIndex)
  )
    return;
  return point.entry;
}

type Destination = ReaderAnnotationBacklink | Extract<ReaderInternalTarget, { type: "text" }>;

/** Keep chapter identity until the last step of the canvas's numeric jump API.
 * A deferred chapter is checked again by resolveNoteOriginal after loading. */
export function noteTextTarget(
  target: Extract<ReaderInternalTarget, { type: "text" }> | undefined,
  location: ReaderDefinitionLocation | undefined,
  chapters: readonly ReaderChapter[] | undefined,
) {
  if (!target && location) {
    const {
      chapterKey,
      chapterIndex,
      startParagraphIndex,
      endParagraphIndex,
      startUtf16,
      endUtf16,
    } = location;
    if (!index(endParagraphIndex) || endParagraphIndex < startParagraphIndex || !index(endUtf16))
      return;
    target = {
      type: "text",
      chapterKey,
      chapterIndex,
      paragraphIndex: startParagraphIndex,
      startUtf16,
      ...(startParagraphIndex === endParagraphIndex && { endUtf16 }),
    };
  }
  if (
    !target ||
    !target.chapterKey?.trim() ||
    !index(target.chapterIndex) ||
    !index(target.paragraphIndex) ||
    !index(target.startUtf16) ||
    (target.endUtf16 !== undefined &&
      (!index(target.endUtf16) || target.endUtf16 < target.startUtf16))
  )
    return;
  if (!chapters) return target;
  const matches = chapters.filter((item) => item.index === target.chapterIndex);
  const chapter = matches[0];
  if (
    matches.length !== 1 ||
    !chapter ||
    chapter.key !== target.chapterKey ||
    chapter.windowInvalidated?.aborted
  )
    return;
  if (chapter.deferred || resolveNoteOriginal(target, chapter)) return target;
}

function destination(target: NoteOriginal): Destination | undefined {
  if ("anchor" in target) return { ...target, anchor: { ...target.anchor } };
  return target.type === "text" ? { ...target } : undefined;
}

/** A backlink identifies a citation in the source paragraph, not the definition's target. */
function backlinkOffset(link: ReaderAnnotationBacklink, line: ReaderChapter["paragraphs"][number]) {
  const { anchor, refId } = link;
  if (!refId) return;
  const refs = line.inlineRefs;
  if (refs?.length) {
    const matches = refs.filter((item) => item.id === refId);
    const ref = matches[0];
    if (
      matches.length !== 1 ||
      !ref ||
      ref.channel !== "annotation" ||
      ref.hasHeimu ||
      ref.anchor.type !== anchor.type ||
      (ref.semanticGeneration !== undefined &&
        link.semanticGeneration !== undefined &&
        ref.semanticGeneration !== link.semanticGeneration)
    )
      return;
    const actual = ref.anchor;
    if (actual.type === "text") {
      if (
        anchor.type !== "text" ||
        actual.startUtf16 !== anchor.startUtf16 ||
        actual.endUtf16 !== anchor.endUtf16
      )
        return;
    } else if (
      anchor.type === "text" ||
      actual.offsetUtf16 !== anchor.offsetUtf16 ||
      actual.occurrence !== anchor.occurrence
    )
      return;
  }

  if (anchor.type === "text") {
    const { startUtf16, endUtf16, label } = anchor;
    if (
      !index(endUtf16) ||
      endUtf16 <= startUtf16 ||
      endUtf16 > line.text.length ||
      !isGraphemeBoundary(line.text, endUtf16) ||
      line.text.slice(startUtf16, endUtf16) !== label
    )
      return;
    return startUtf16;
  }
  if (anchor.type === "point") return anchor.offsetUtf16;
  if (anchor.type !== "image" || !index(anchor.occurrence)) return;
  const slots = line.inlineImages?.filter((image) => image.occurrence === anchor.occurrence);
  if (!slots || slots.length !== 1) return;
  const offset = slots[0]!.offsetUtf16;
  if (anchor.offsetUtf16 === undefined || anchor.offsetUtf16 === offset) return offset;
}

/** Never infer the original from a page number, a chapter alone or a nearby paragraph. */
export function resolveNoteOriginal(
  target: NoteOriginal,
  chapter: ReaderChapter,
): ReaderPosition | undefined {
  if ("type" in target && target.type !== "text") return;
  const { chapterKey, chapterIndex, paragraphIndex } = target;
  if (
    !index(chapterIndex) ||
    !matchesChapter(chapter, chapterKey, chapterIndex) ||
    !index(paragraphIndex) ||
    ("hasHeimu" in target && target.hasHeimu)
  )
    return;
  const matches = chapter.paragraphs.filter((item) => item.index === paragraphIndex);
  const line = matches[0];
  if (matches.length !== 1 || !line || line.hasHeimu || line.text.includes("[黑幕]")) return;
  let startUtf16: number | undefined;
  if ("anchor" in target) {
    if (
      target.semanticGeneration !== undefined &&
      target.semanticGeneration !== chapter.semanticGeneration
    )
      return;
    startUtf16 = backlinkOffset(target, line);
  } else {
    startUtf16 = target.startUtf16;
    const { endUtf16, exact } = target;
    const end = endUtf16 ?? startUtf16 + (exact?.length ?? 0);
    if (
      !index(end) ||
      end < startUtf16 ||
      end > line.text.length ||
      !isGraphemeBoundary(line.text, end) ||
      (exact !== undefined && line.text.slice(startUtf16, end) !== exact)
    )
      return;
  }
  if (
    startUtf16 === undefined ||
    !index(startUtf16) ||
    startUtf16 > line.text.length ||
    !isGraphemeBoundary(line.text, startUtf16)
  )
    return;
  return { chapterKey, chapterIndex, paragraphIndex, startUtf16 };
}

// A selection may have a live Range, dock geometry and marks. Copy only the logical offsets.
function snapshot(point: NoteReturnPoint): NoteReturnPoint {
  const { selection } = point;
  const saved = { ...point, entry: { ...point.entry } };
  if (!selection) return saved;
  const { paragraphIndex, startUtf16, endUtf16, exact, spans, backward } = selection;
  return {
    ...saved,
    selection: {
      paragraphIndex,
      startUtf16,
      endUtf16,
      exact,
      ...(spans && { spans: spans.map((span) => ({ ...span })) }),
      ...(backward !== undefined && { backward }),
    },
  };
}

/** One instance per open book. Dispose on close/switch, cancel on other navigation. */
export function createNoteHistory(options: NoteHistoryOptions) {
  const stack: NoteReturnPoint[] = [];
  const { bookId, timeoutMs = 30_000 } = options;
  let active: AbortController | undefined;
  let disposed = false;

  function cancel() {
    const request = active;
    active = undefined;
    request?.abort("cancelled");
  }

  function dispose() {
    disposed = true;
    cancel();
    stack.length = 0;
  }

  function current() {
    if (!disposed && !options.isCurrent(bookId)) dispose();
    return !disposed;
  }

  async function navigate(
    point: NoteReturnPoint,
    target?: Destination,
  ): Promise<NoteNavigationResult> {
    cancel();
    if (!current()) return "cancelled";
    const { chapterKey, chapterIndex } = target ?? point;
    if (!index(chapterIndex) || typeof chapterKey !== "string" || !chapterKey.trim())
      return "unavailable";

    const request = new AbortController();
    active = request;
    const { signal } = request;
    const aborted = new Promise<undefined>((resolve) => {
      signal.addEventListener("abort", () => resolve(undefined), { once: true });
    });
    const timer = setTimeout(() => request.abort("timeout"), timeoutMs);
    try {
      // Some native chapter loads cannot be interrupted. Release the caller even in that case.
      const chapter = await Promise.race([options.loadChapter(chapterIndex, signal), aborted]);
      if (!current() || signal.aborted)
        return signal.reason === "timeout" ? "timeout" : "cancelled";
      if (!chapter || !matchesChapter(chapter, chapterKey, chapterIndex)) return "unavailable";

      if (target) {
        const position = resolveNoteOriginal(target, chapter);
        if (!position) return "unavailable";
        if (!options.apply({ kind: "jump", position }, chapter)) return "failed";
        if (!current() || signal.aborted) return "cancelled";
        stack.push(point);
      } else {
        if (
          point.semanticGeneration !== undefined &&
          point.semanticGeneration !== chapter.semanticGeneration
        )
          return "unavailable";
        if (!options.apply({ kind: "back", position: snapshot(point) }, chapter)) return "failed";
        if (!current() || signal.aborted) return "cancelled";
        stack.pop();
      }
      return "applied";
    } catch {
      if (!current() || signal.aborted)
        return signal.reason === "timeout" ? "timeout" : "cancelled";
      return "failed";
    } finally {
      clearTimeout(timer);
      if (active === request) active = undefined;
    }
  }

  return {
    get canGoBack() {
      return current() && stack.length > 0;
    },
    jump(target: NoteOriginal, from: NoteReturnPoint): Promise<NoteNavigationResult> {
      if (!current()) return Promise.resolve("cancelled");
      const to = destination(target);
      if (
        !to ||
        !index(from.chapterIndex) ||
        !from.chapterKey?.trim() ||
        ("bookId" in from && from.bookId !== bookId) ||
        ("bookId" in target && target.bookId !== bookId)
      ) {
        cancel();
        return Promise.resolve("unavailable");
      }
      return navigate(snapshot(from), to);
    },
    back(): Promise<NoteNavigationResult> {
      if (!current()) return Promise.resolve("cancelled");
      const point = stack.at(-1);
      if (point) return navigate(point);
      cancel();
      return Promise.resolve("empty");
    },
    cancel,
    dispose,
  };
}

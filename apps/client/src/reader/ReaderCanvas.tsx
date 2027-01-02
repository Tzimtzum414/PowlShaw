import type { ReaderDisplay } from "./ReaderDisplay";
import { ReaderFilament } from "./ReaderHud";
import { typographyVars } from "../lib/typography";
import {
  buildProgressSnapshot,
  formatFolio,
  inlineImageMetrics,
  isBlockImage,
  legacyInlineKind,
  pageNumbers,
} from "./book-pages";
import { readingPercent } from "./reading-progress";
import { getFontCustomScale } from "../lib/local-fonts";
import {
  isGraphemeBoundary,
  resolveOpticalFontSize,
  type ReadingProgressSnapshot,
} from "@powlshaw/reader-core";
import {
  Fragment,
  memo,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useCallback,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type Ref,
} from "react";
import type { ReadingFontPreset } from "@/lib/v3-tokens";
import { Icon } from "@/components/primitives";
import type {
  InlineImageSlot,
  ReaderAnnotationBodyLoad,
  ReaderChapter,
  ReaderParagraph,
  ReaderHighlightMark,
  TranslationDisplayMode,
} from "@/ports/types";
import type {
  EffectivePublisherMode,
  ReaderAnnotationBacklink,
  ReaderAnnotationBody,
  ReaderDefinitionLocation,
  ReaderInlineReference,
  ReaderInternalTarget,
  ReaderNavigationRef,
  ReaderNavigationKind,
} from "@powlshaw/contracts";
import type { ParagraphTranslationState } from "./useBookTranslation";
import type { UnifiedReaderViewProps } from "./UnifiedReaderView";
import {
  useRunningNotice,
  type ReaderPosition,
  type ReaderSettlement,
  type ReaderViewport,
} from "./ReaderNavigation";
import {
  selectMark,
  readSelection,
  nativeClipboardText,
  type PendingSelectionState,
} from "./ReaderSelection";
import { useMarkShift } from "./mark-shift";
import { paragraphMap, projectMarks, sliceParagraphWithMarks } from "./mark-ranges";
import { isStandaloneImage } from "./readerAnchor";
import { useReaderLayout } from "./useReaderLayout";
import {
  annotationNote,
  InlineNote,
  openInlineNoteGroup,
  type InlineFootnote,
  isNoteMarker,
  segmentInlineFootnotes,
  segmentInlineReferences,
  verifiedFootnotes,
} from "./InlineNote";
import { getNoteContent, loadNoteContent, printedLabel } from "./noteContent";
import { EndnoteList, type EndnoteEntry, type EndnoteListProps } from "./EndnoteList";
import { resolveNoteOriginal } from "./noteHistory";
import { useMarkPaint } from "./MarkColorPicker";
import { hasExplicitLineBreaks, useReadingFocus, type ReadingFocusMode } from "./useReadingFocus";
import { sentenceFrom } from "./last-sentence";
import {
  inlineGroups,
  previewChapter,
  readerIndexEntries,
  selectIndexPages,
  type ReaderPreviewScope,
  richChapter,
  type InlineGroup,
  type RichParagraph,
  type TextRange,
} from "./rich-text";
import { publisherMode } from "./publisherStyles";
import {
  headingScale,
  resolveChapterTypography,
  type PublisherParagraph,
  type ResolvedFlowGroup,
} from "./typographyResolver";
import { resolveChapterTitleDisplay } from "./chapterTitle";
import { PublisherFontFaces, PublisherCanvas } from "./PublisherFontFaces";
import "./inline-reading.css";

const readerTextStyle = { fontFamily: "var(--ps-reader-font)" } as const;

type AnnotationCallbacks = {
  onReparse?: (() => void | Promise<void>) | undefined;
  onLoadAnnotationBody?:
    | ((
        request: ReaderAnnotationBodyLoad,
        signal: AbortSignal,
      ) => Promise<ReaderAnnotationBody | null | undefined>)
    | undefined;
};

type CanvasProps = AnnotationCallbacks & {
  display: ReaderDisplay;
  reader: UnifiedReaderViewProps & AnnotationCallbacks;
  chapter: ReaderChapter;
  ordinal: number;
  position: ReaderPosition;
  command: number;
  onPlaced: () => void;
  activeFont: ReadingFontPreset;
  hudVisible: boolean;
  obstructed: boolean;
  onProgress?: ((percent: number) => void) | undefined;
  onProgressSnapshot?: ((snapshot: ReadingProgressSnapshot | null) => void) | undefined;
  viewport: Ref<ReaderViewport>;
  onPositionChange: () => void;
  onPrefetch: (delta: -1 | 1) => boolean | Promise<boolean>;
  chapterState?: "ready" | "deferred" | "loading" | "empty" | "failed";
  onRetryChapter?: () => void;
  onSelectionInvalidated?: () => void;
  onSelect: (selection: PendingSelectionState) => void;
  onImage: (src: string, alt: string) => void;
  onDiscuss: (paragraphs: number[]) => void;
  onNext: () => void;
  onTurn?: (delta: -1 | 1) => void;
  onFinish: () => void;
  readingFocus: ReadingFocusMode;
  focusFrozen: boolean;
  resumeCue?: boolean;
  onJumpFootnote?: ((chapter: number, paragraph: number, startUtf16?: number) => void) | undefined;
  onNavigateInternal?:
    ((target: ReaderInternalTarget, kind: ReaderNavigationKind) => void) | undefined;
  onOpenFootnote?: ((note: InlineFootnote) => void) | undefined;
  onJumpEndnote?: EndnoteListProps["onJump"];
  endnoteReturnPoint?: EndnoteListProps["returnPoint"];
  translationMode?: TranslationDisplayMode;
  translationVersion?: number;
  translations?: ReadonlyMap<number, ParagraphTranslationState>;
  onRetryTranslation?: ((paragraphIndex: number) => void) | undefined;
  onVisibleParagraph?: ((paragraphIndex: number) => void) | undefined;
  bookmarked?: boolean;
  onToggleBookmark?: (() => void) | undefined;
  readingCharsPerMinute?: number;
};

// The containing chapter and paragraph scope legacy slots. A newer port may
// also stamp those coordinates directly on a slot, anchor or reference.
type SourceStamp = {
  chapterKey?: string;
  paragraphIndex?: number;
  semanticGeneration?: number;
  generation?: number;
};

type ImageStyle = {
  widthEm?: number;
  heightEm?: number;
  verticalAlign?: CSSProperties["verticalAlign"];
};

type CanvasImage = Pick<InlineImageSlot, "offsetUtf16" | "occurrence" | "url"> &
  SourceStamp & {
    kind: string;
    semantic?: string;
    imageSemantic?: string;
    action?: string | undefined;
    width?: number | null | undefined;
    height?: number | null | undefined;
    alt?: string | null | undefined;
    maskUrl?: string | null | undefined;
    displayWidthEm?: number | null | undefined;
    displayHeightEm?: number | null | undefined;
    verticalAlign?: string | null | undefined;
    publisherStyle?: ImageStyle | null | undefined;
  };

type CanvasNote = InlineFootnote & { definitionId?: string };

type InlinePart = TextRange & {
  notes: CanvasNote[];
  omitted?: boolean;
  navigation?: ReaderNavigationRef;
  image?: CanvasImage;
};

// Importers use note-icon for the slot kind and note-marker for its semantic.
// Never infer a marker from dimensions, alt text or proximity to a reference.
function artworkKind(image: Pick<CanvasImage, "kind" | "semantic" | "imageSemantic">) {
  const kind = image.semantic ?? image.imageSemantic ?? image.kind;
  if (kind === "note-marker" || kind === "note-icon") return "note-icon";
  return kind;
}

function blockImage(para: ReaderParagraph, style?: object) {
  return para.imageUrl && isBlockImage(para, style) ? para.imageUrl : undefined;
}

function paragraphImages(para: ReaderParagraph, style?: object): CanvasImage[] {
  const slots = (para.inlineImages ?? []).slice();
  if (slots.length)
    return slots.sort((a, b) => a.offsetUtf16 - b.offsetUtf16 || a.occurrence - b.occurrence);
  if (!para.imageUrl || blockImage(para, style)) return [];
  const legacy = para as ReaderParagraph & {
    imageSemantic?: string;
    imageOccurrence?: number;
    imageMetadata?: {
      occurrence?: number;
      offsetUtf16?: number | null;
      semantic?: string;
      action?: string;
    };
    imageMaskUrl?: string;
    publisherStyle?: ImageStyle;
    publisherImageStyle?: ImageStyle;
  };
  return [
    {
      kind:
        legacy.imageMetadata?.semantic ??
        legacy.imageSemantic ??
        legacyInlineKind(para, style) ??
        para.imageKind ??
        "inline",
      action: legacy.imageMetadata?.action,
      occurrence: legacy.imageOccurrence ?? legacy.imageMetadata?.occurrence ?? -1,
      offsetUtf16: legacy.imageMetadata?.offsetUtf16 ?? 0,
      url: para.imageUrl,
      width: para.imageWidth,
      height: para.imageHeight,
      alt: para.imageAlt,
      maskUrl: legacy.imageMaskUrl,
      ...("displayWidthEm" in para &&
        typeof para.displayWidthEm === "number" && { displayWidthEm: para.displayWidthEm }),
      ...("displayHeightEm" in para &&
        typeof para.displayHeightEm === "number" && { displayHeightEm: para.displayHeightEm }),
      ...("verticalAlign" in para &&
        typeof para.verticalAlign === "string" && { verticalAlign: para.verticalAlign }),
      publisherStyle: legacy.publisherStyle ?? legacy.publisherImageStyle,
    },
  ];
}

function isChapterLink(ref: ReaderNavigationRef, destination: ReaderChapter | undefined) {
  const { kind, target } = ref;
  if (kind === "backlink") return target.type === "text";
  if (target.type !== "chapter" && target.type !== "text") return false;
  if (kind === "toc") return true;
  if (kind !== "nav" && kind !== "internal_link") return false;
  return (
    target.type === "chapter" ||
    (destination?.titleMetadata?.display === "existing_heading" &&
      destination.titleMetadata.headingParagraphIndex === target.paragraphIndex &&
      target.startUtf16 === 0)
  );
}

function hasPreview(note: InlineFootnote | ReaderAnnotationBody | undefined) {
  return !!note && !getNoteContent(note).missing;
}

// Resolve only the named definition or a verified legacy note from this paragraph.
// Image alt text describes artwork. It is never a definition or a dialog title.
function referencePreview(
  ref: ReaderInlineReference,
  body: ReaderAnnotationBody | undefined,
  destination: ReaderChapter | undefined,
  legacy: readonly InlineFootnote[],
): CanvasNote {
  const { anchor } = ref;
  const label = printedLabel(anchor).trim() || "注";
  const definitionId = ref.channel === "annotation" ? ref.definitionId : ref.id;
  const target = ref.target ?? body?.target;
  let definition = body;
  if (!hasPreview(definition)) {
    const matches = legacy.filter((old) => old.id === definitionId || old.id === ref.id);
    if (matches.length === 1 && hasPreview(matches[0])) {
      definition = { ...definition, id: definitionId, body: matches[0]!.body };
    } else if (target?.type === "text" && destination) {
      const line = paragraphMap(destination.paragraphs).get(target.paragraphIndex);
      const { startUtf16: start, exact } = target;
      const end = target.endUtf16 ?? start + (exact?.length ?? 0);
      if (
        line &&
        !line.hasHeimu &&
        start < end &&
        isGraphemeBoundary(line.text, start) &&
        isGraphemeBoundary(line.text, end) &&
        (exact === undefined || line.text.slice(start, end) === exact)
      ) {
        definition = { ...definition, id: definitionId, body: line.text.slice(start, end) };
      }
    }
  }
  const note: InlineFootnote =
    ref.channel === "annotation"
      ? annotationNote(ref, definition)
      : {
          ...definition,
          id: ref.id,
          label,
          body: definition?.body ?? "",
          target: ref.target,
          kind:
            ref.kind === "index_reference" || ref.kind === "page_reference"
              ? ref.kind
              : "reference",
        };
  if (hasPreview(note)) {
    return {
      ...note,
      definitionId,
      label,
      ...(note.previewKind === "unavailable" && { previewKind: "definition" as const }),
    };
  }
  // Preserve structured image/candidate previews. An unresolved reference has
  // no copyable body; the shared dialog owns the recovery message.
  return {
    ...note,
    definitionId,
    label,
    ...(!note.candidates?.length &&
      target?.type !== "image" && { previewKind: "unavailable" as const }),
  };
}

function addNote(part: InlinePart, note: CanvasNote) {
  const index = part.notes.findIndex(
    (other) => (other.definitionId ?? other.id) === (note.definitionId ?? note.id),
  );
  if (index === -1) part.notes.push(note);
  else if (!hasPreview(part.notes[index]) && hasPreview(note)) part.notes[index] = note;
}

function inScope(chapter: ReaderChapter, para: ReaderParagraph, stamp: SourceStamp) {
  return (
    (stamp.chapterKey === undefined || stamp.chapterKey === chapter.key) &&
    (stamp.paragraphIndex === undefined || stamp.paragraphIndex === para.index) &&
    (stamp.semanticGeneration === undefined ||
      stamp.semanticGeneration === chapter.semanticGeneration) &&
    (stamp.generation === undefined || stamp.generation === chapter.semanticGeneration)
  );
}

// A definition owns one row, even when several distinct passages cite it.
// Older imports may supply only the forward links, in source order.
function chapterEndnotes(chapter: ReaderChapter): EndnoteEntry[] {
  const bodies = chapter.annotationBodies ?? {};
  const links = new Map<string, ReaderAnnotationBacklink[]>();
  const locations = new Map<string, ReaderDefinitionLocation | null>();
  for (const para of chapter.paragraphs) {
    for (const ref of para.inlineRefs ?? []) {
      if (
        ref.channel !== "annotation" ||
        !inScope(chapter, para, ref) ||
        !inScope(chapter, para, ref.anchor as SourceStamp)
      )
        continue;
      const id = ref.definitionId;
      if (
        !Object.hasOwn(bodies, id) ||
        bodies[id]?.id !== id ||
        (ref.kind !== "endnote" &&
          bodies[id]?.kind !== "endnote" &&
          bodies[id]?.kind !== "footnote")
      )
        continue;
      if (ref.definitionLocation) {
        const prior = locations.has(id) ? locations.get(id) : bodies[id]?.definitionLocation;
        locations.set(
          id,
          prior === undefined || (prior && sameLocation(prior, ref.definitionLocation))
            ? ref.definitionLocation
            : null,
        );
      }
      const list = links.get(id) ?? [];
      links.set(id, list);
      if (ref.hasHeimu || para.hasHeimu) continue;
      list.push({
        refId: ref.id,
        anchor: ref.anchor,
        paragraphIndex: para.index,
        chapterKey: chapter.key,
        chapterIndex: chapter.index,
        ...(chapter.semanticGeneration !== undefined && {
          semanticGeneration: chapter.semanticGeneration,
        }),
      });
    }
  }
  const entries: EndnoteEntry[] = [];
  for (const [id, body] of Object.entries(bodies)) {
    const location = locations.has(id) ? locations.get(id) : body.definitionLocation;
    const ownedFootnote =
      body.kind === "footnote" &&
      location?.chapterKey === chapter.key &&
      location.chapterIndex === chapter.index;
    if (
      !id.trim() ||
      body.id !== id ||
      (body.kind === "footnote" ? !ownedFootnote : body.kind !== "endnote" && !links.has(id)) ||
      (body.semanticGeneration !== undefined &&
        body.semanticGeneration !== (chapter.semanticGeneration ?? 0))
    )
      continue;
    const backlinks = [...(body.backlinks ?? [])];
    for (const link of links.get(id) ?? []) {
      if (
        !backlinks.some(
          (item) =>
            item.chapterKey === link.chapterKey &&
            item.chapterIndex === link.chapterIndex &&
            item.refId === link.refId,
        )
      )
        backlinks.push(link);
    }
    const anchor = backlinks[0]?.anchor;
    if (ownedFootnote && !backlinks.length) continue;
    entries.push({
      ...body,
      chapterKey: chapter.key,
      backlinks,
      definitionLocation: location ?? undefined,
      ...(anchor?.type === "image" && { label: "[" + (entries.length + 1) + "]" }),
    });
  }
  return entries;
}

function sameLocation(a: ReaderDefinitionLocation, b: ReaderDefinitionLocation) {
  return (
    a.chapterKey === b.chapterKey &&
    a.chapterIndex === b.chapterIndex &&
    a.startParagraphIndex === b.startParagraphIndex &&
    a.endParagraphIndex === b.endParagraphIndex &&
    a.startUtf16 === b.startUtf16 &&
    a.endUtf16 === b.endUtf16
  );
}

function needsEndnoteBody(note: ReaderAnnotationBody) {
  const content = getNoteContent(note, undefined, true);
  return content.missing || content.truncated || !content.text;
}

function useEndnotes(
  chapter: ReaderChapter,
  bookId: string,
  load: AnnotationCallbacks["onLoadAnnotationBody"],
) {
  const notes = useMemo(() => chapterEndnotes(chapter), [chapter]);
  const [loaded, setLoaded] = useState<{
    bookId: string;
    source: readonly EndnoteEntry[];
    entries: readonly EndnoteEntry[];
  }>();
  useEffect(() => {
    const windowSignal = chapter.windowInvalidated;
    if (
      chapter.deferred ||
      windowSignal?.aborted ||
      (!load && (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)))
    )
      return;
    const pending = notes.filter((note) => !note.candidates?.length && needsEndnoteBody(note));
    if (!pending.length) return;
    const controller = new AbortController();
    const abort = () => controller.abort();
    windowSignal?.addEventListener("abort", abort, { once: true });
    const { signal } = controller;
    const semanticGeneration = chapter.semanticGeneration ?? 0;
    // Read definitions only, one at a time. Never replace the active chapter window.
    async function readBodies() {
      const complete = new Map<string, ReaderAnnotationBody>();
      for (const note of pending) {
        if (signal.aborted) return;
        const request = { definitionId: note.id, semanticGeneration };
        try {
          const body = await (load
            ? load(request, signal)
            : loadNoteContent({ ...request, bookId }, signal));
          if (
            body?.id !== note.id ||
            needsEndnoteBody(body) ||
            (body.semanticGeneration !== undefined &&
              body.semanticGeneration !== semanticGeneration) ||
            (body.definitionLocation &&
              note.definitionLocation &&
              !sameLocation(body.definitionLocation, note.definitionLocation))
          )
            continue;
          complete.set(note.id, body);
        } catch {
          // Keep the printed source and the row's recovery action on a failed read.
        }
      }
      if (!complete.size || signal.aborted) return;
      const annotationBodies = { ...chapter.annotationBodies };
      for (const [id, body] of complete) {
        const prior = annotationBodies[id]!;
        annotationBodies[id] = {
          ...body,
          kind: prior.kind ?? body.kind,
          definitionLocation: prior.definitionLocation ?? body.definitionLocation,
          backlinks: body.backlinks?.length ? body.backlinks : prior.backlinks,
          source: body.source ?? prior.source,
          hasHeimu: prior.hasHeimu || body.hasHeimu,
        };
      }
      // Reconcile the full definitions with the same source refs and conflicts.
      const entries = chapterEndnotes({ ...chapter, annotationBodies });
      setLoaded({ source: notes, bookId, entries });
    }
    void readBodies();
    return () => {
      windowSignal?.removeEventListener("abort", abort);
      abort();
    };
  }, [chapter, notes, bookId, load]);
  return loaded?.source === notes && loaded.bookId === bookId ? loaded.entries : notes;
}

// Validate the entire half-open span before hiding any of it. Paragraph indices
// are source coordinates, not array offsets. Never infer a boundary from prose.
function printedDefinitions(chapter: ReaderChapter, notes: readonly EndnoteEntry[]) {
  const ranges = new Map<number, TextRange[]>();
  if (!notes.length || chapter.deferred || chapter.windowInvalidated?.aborted) return ranges;
  const positions = new Map<number, number>();
  chapter.paragraphs.forEach(({ index }, i) => positions.set(index, positions.has(index) ? -1 : i));
  for (const note of notes) {
    const loc = note.definitionLocation;
    if (
      !loc ||
      loc.chapterKey !== chapter.key ||
      loc.chapterIndex !== chapter.index ||
      note.candidates?.length ||
      needsEndnoteBody(note)
    )
      continue;
    const { startParagraphIndex: first, startUtf16 } = loc;
    let { endParagraphIndex: last, endUtf16 } = loc;
    const from = positions.get(first);
    const original = getNoteContent(note, undefined, true).text;
    // Native imports can store just the start. Only consume complete paragraphs
    // from that exact point, and only after verifying all the text below.
    if (first === last && startUtf16 === endUtf16) {
      if (from === undefined || from < 0 || note.completeness === "partial") continue;
      const count = original.split(/\n{2,}/u).length;
      last = first + count - 1;
      endUtf16 = chapter.paragraphs[from + count - 1]?.text.length ?? 0;
    }
    const to = positions.get(last);
    if (
      from === undefined ||
      to === undefined ||
      from < 0 ||
      to < from ||
      first < 0 ||
      last - first !== to - from ||
      ![first, last, startUtf16, endUtf16].every(Number.isSafeInteger) ||
      !isGraphemeBoundary(chapter.paragraphs[from]!.text, startUtf16) ||
      !isGraphemeBoundary(chapter.paragraphs[to]!.text, endUtf16) ||
      (first === last && startUtf16 >= endUtf16)
    )
      continue;
    const span = chapter.paragraphs.slice(from, to + 1);
    if (
      span.some(
        (para, i) =>
          para.index !== first + i ||
          positions.get(para.index) !== from + i ||
          para.hasHeimu ||
          para.imageUrl ||
          para.inlineImages?.length,
      )
    )
      continue;
    if (
      note.backlinks?.some((link) => {
        if (
          link.chapterKey !== chapter.key ||
          link.chapterIndex !== chapter.index ||
          link.paragraphIndex < first ||
          link.paragraphIndex > last
        )
          return false;
        const { anchor, paragraphIndex } = link;
        return (
          anchor.type !== "text" ||
          ((paragraphIndex !== first || anchor.endUtf16 > startUtf16) &&
            (paragraphIndex !== last || anchor.startUtf16 < endUtf16))
        );
      })
    )
      continue;
    // Extracted notes keep their pre-sanitization positions. Only omit a
    // printed copy if the surviving text at that exact span still matches.
    const printed = span
      .map((para) =>
        para.text.slice(
          para.index === first ? startUtf16 : 0,
          para.index === last ? endUtf16 : undefined,
        ),
      )
      .join("\n");
    const normalized = original.replace(/\n{2,}/gu, "\n");
    const label = printedLabel(note.backlinks?.[0]?.anchor).trim();
    const prefix = span[0]!.text.slice(0, startUtf16).trim();
    // Some editions include the number in the span, others put it just
    // before the start. Only absorb an isolated matching number, never prose.
    const numbered = /^(?:\[\d+\]|【\d+】|\(\d+\)|（\d+）|[①-⑳])$/u.test(label);
    const withoutNumber =
      numbered && !startUtf16 && printed.startsWith(label)
        ? printed.slice(label.length).trimStart()
        : printed;
    if (printed !== original && printed !== normalized && withoutNumber !== normalized) continue;
    const includeNumber =
      numbered &&
      prefix === label &&
      !span[0]!.inlineRefs?.some((ref) => ref.channel !== "navigation");
    for (const para of span) {
      const start = para.index === first && !includeNumber ? startUtf16 : 0;
      const end = para.index === last ? endUtf16 : para.text.length;
      if (start >= end) continue;
      const cuts = ranges.get(para.index) ?? [];
      cuts.push({ start, end });
      ranges.set(para.index, cuts);
    }
  }
  for (const [index, cuts] of ranges) {
    const merged: TextRange[] = [];
    for (const cut of cuts.sort((a, b) => a.start - b.start)) {
      const last = merged.at(-1);
      if (last && last.end >= cut.start)
        merged[merged.length - 1] = { start: last.start, end: Math.max(last.end, cut.end) };
      else merged.push(cut);
    }
    ranges.set(index, merged);
  }
  return ranges;
}

function omitPrintedRanges(parts: InlinePart[], cuts: readonly TextRange[]) {
  const result: InlinePart[] = [];
  let i = 0;
  for (const part of parts) {
    let start = part.start;
    while (i < cuts.length && cuts[i]!.end <= start) i++;
    for (let j = i; j < cuts.length && cuts[j]!.start < part.end; j++) {
      const cut = cuts[j]!;
      if (start < cut.start) result.push({ ...part, start, end: cut.start });
      const end = Math.min(cut.end, part.end);
      result.push({ start: Math.max(start, cut.start), end, notes: [], omitted: true });
      start = end;
    }
    if (start < part.end || part.start === part.end) result.push({ ...part, start });
  }
  return result;
}

function projectInline(
  chapter: ReaderChapter,
  chapters: readonly ReaderChapter[],
  para: ReaderParagraph,
  indexRow: boolean,
  blockStyle?: object,
): InlinePart[] {
  if (
    !para.inlineRefs?.length &&
    !para.footnotes?.length &&
    !para.inlineImages?.length &&
    !para.imageUrl
  )
    return para.text ? [{ start: 0, end: para.text.length, notes: [] }] : [];

  const ranges: InlinePart[] = [];
  const points: InlinePart[] = [];
  const occurrences = new Map<number, InlinePart | null>();
  const markers = new Map<number, InlinePart | null>();
  for (const image of paragraphImages(para, blockStyle)) {
    const at = image.offsetUtf16;
    if (!isGraphemeBoundary(para.text, at)) continue;
    const point: InlinePart = { start: at, end: at, image, notes: [] };
    points.push(point);
    if (!inScope(chapter, para, image)) continue;
    if (artworkKind(image) === "note-icon") markers.set(at, markers.has(at) ? null : point);
    const id = image.occurrence;
    if (Number.isSafeInteger(id) && id >= 0)
      occurrences.set(id, occurrences.has(id) ? null : point);
  }

  const legacy = verifiedFootnotes(para.text, para.footnotes ?? []);
  const refs = (para.inlineRefs ?? []).filter(
    (ref) =>
      ref.id.trim() &&
      inScope(chapter, para, ref) &&
      inScope(chapter, para, ref.anchor as SourceStamp),
  );
  const bodies = chapter.annotationBodies;
  const previews = new Map<ReaderInlineReference, CanvasNote>();
  const synthetic = new Map<number, InlinePart>();
  function markerAt(at: number) {
    const existing = synthetic.get(at);
    if (existing) return existing;
    const point: InlinePart = { start: at, end: at, notes: [] };
    synthetic.set(at, point);
    points.push(point);
    return point;
  }

  function addReference(part: InlinePart, ref: ReaderInlineReference) {
    const definitionId = ref.channel === "annotation" ? ref.definitionId : ref.id;
    const entry = bodies && Object.hasOwn(bodies, definitionId) ? bodies[definitionId] : undefined;
    const body = entry?.id === definitionId ? entry : undefined;
    const target = ref.target ?? body?.target;
    const loaded =
      target &&
      previewChapter(
        target.type !== "auxiliary" && target.chapterKey === chapter.key ? [chapter] : chapters,
        target,
      );
    if (
      ref.channel === "navigation" &&
      isChapterLink(ref, loaded) &&
      (!indexRow || ref.kind === "toc" || ref.kind === "nav")
    ) {
      if (part.notes.length || part.navigation)
        points.push({ start: part.end, end: part.end, notes: [], navigation: ref });
      else part.navigation = ref;
      return;
    }
    let note = previews.get(ref);
    if (!note) {
      note = referencePreview(ref, body, loaded, legacy);
      if (indexRow && ref.channel === "navigation") note = { ...note, kind: "index" };
      previews.set(ref, note);
    }
    if (part.navigation) {
      points.push({ start: part.end, end: part.end, notes: [], navigation: part.navigation });
      delete part.navigation;
    }
    addNote(part, note);
  }

  // Text consumes a range. Points and image occurrences consume no code units,
  // including offset zero in a paragraph that has no text at all.
  let bound = false;
  const textRefs: ReaderInlineReference[] = [];
  for (const ref of refs) {
    const { anchor } = ref;
    if (anchor.type === "text") {
      textRefs.push(ref);
      continue;
    }
    const { occurrence } = anchor;
    const slot = occurrence === undefined ? undefined : occurrences.get(occurrence);
    const at = anchor.offsetUtf16 ?? slot?.start;
    if (at === undefined || !isGraphemeBoundary(para.text, at)) continue;
    if (
      occurrence !== undefined &&
      (!Number.isSafeInteger(occurrence) ||
        occurrence < 0 ||
        slot === null ||
        (slot && slot.start !== at))
    )
      continue;
    const match = occurrence === undefined ? markers.get(at) : slot;
    const part = match?.image && artworkKind(match.image) === "note-icon" ? match : markerAt(at);
    addReference(part, ref);
    bound = true;
  }
  if (textRefs.length) {
    const { segments } = segmentInlineReferences(para.text, textRefs);
    bound ||= segments.some(({ refs }) => refs.length > 0);
    if (bound) {
      for (const { start, end, annotations, navigation } of segments) {
        const range: InlinePart = { start, end, notes: [] };
        for (const ref of [...annotations, ...navigation]) addReference(range, ref);
        ranges.push(range);
      }
    }
  }
  if (!bound && legacy.length) {
    const { segments, fallback } = segmentInlineFootnotes(para.text, legacy);
    for (const { start, end, notes } of segments) {
      if (start < end) ranges.push({ start, end, notes: [...notes] });
      else for (const note of notes) addNote(markers.get(start) ?? markerAt(start), note);
    }
    for (const note of fallback) addNote(markerAt(para.text.length), note);
  }
  if (!ranges.length && para.text) ranges.push({ start: 0, end: para.text.length, notes: [] });
  if (!points.length) return ranges;
  // Split only real ranges. Images and labels are siblings, even within a
  // text reference. Flush trailing points once, including in an empty paragraph.
  points.sort((a, b) => a.start - b.start);
  const parts: InlinePart[] = [];
  let i = 0;
  for (const range of ranges) {
    let start = range.start;
    while (i < points.length && points[i]!.start < range.end) {
      const point = points[i++]!;
      if (start < point.start) parts.push({ ...range, start, end: point.start });
      parts.push(point);
      start = point.start;
    }
    parts.push({ ...range, start });
  }
  return parts.concat(points.slice(i));
}

function isIndexNote(note: CanvasNote) {
  const kind = note.referenceKind ?? note.kind;
  return kind === "index" || kind === "index_reference" || kind === "page_reference";
}

// Both terms and page labels belong to InlineNote's centered AnnotationModal.
// Keep source ref IDs on native controls for window invalidation and return
// focus. Only the visible hit labels need a separate ID from legacy links.
function indexControls(
  parts: InlinePart[],
  chapter: ReaderChapter,
  para: ReaderParagraph,
  entries: ReturnType<typeof readerIndexEntries>,
  indexRow: boolean,
) {
  if (!indexRow && !parts.some((part) => part.notes.some(isIndexNote))) return parts;
  const pages = parts.flatMap((part) => part.notes.filter(isIndexNote));
  const covered = entries.some((entry) => entry.hasHeimu || entry.term.includes("[黑幕]"));
  function choices(note?: CanvasNote): CanvasNote[] {
    const id = note?.id ?? "index:" + para.id + ":term";
    const label = note?.printedPageLabel ?? note?.label ?? "";
    const selected = selectIndexPages(entries, label, note?.definitionId);
    if (!selected.length) {
      const related = entries.flatMap((entry) => entry.seeAlso ?? []);
      const fallback = note
        ? [note]
        : pages.length
          ? [...new Set(pages)]
          : [
              {
                id,
                label: entries[0]?.term ?? "索引",
                body: related.length ? "另见 " + related.join("、") : "",
              },
            ];
      return fallback.map((item, i) => ({
        ...item,
        id: note ? id : id + ":" + i,
        kind: "index",
        hasHeimu: covered || !!item.hasHeimu,
      }));
    }
    return selected.map((page, i) => {
      const original = selected.length === 1 ? note : undefined;
      const definitionId = page.definitionId ?? original?.definitionId;
      const body = definitionId && chapter.annotationBodies?.[definitionId];
      const definition = body && body.id === definitionId ? body : undefined;
      const unavailable = page.previewKind === "unavailable";
      return {
        ...original,
        ...definition,
        ...page,
        id: original ? id : id + ":" + i,
        ...(definitionId && { definitionId }),
        ...(definitionId &&
          chapter.semanticGeneration !== undefined && {
            semanticGeneration: definition?.semanticGeneration ?? chapter.semanticGeneration,
          }),
        kind: "index",
        label: page.printedPageLabel,
        body: definition?.body ?? original?.body ?? "",
        target: unavailable ? undefined : (page.target ?? original?.target ?? definition?.target),
        candidates: unavailable
          ? undefined
          : (page.candidates ?? original?.candidates ?? definition?.candidates),
        hasHeimu: covered || !!page.hasHeimu || !!note?.hasHeimu || !!definition?.hasHeimu,
      };
    });
  }
  const term = indexRow ? choices() : [];
  return parts.map((part) => {
    if (part.navigation || part.omitted) return part;
    if (part.notes.length) {
      return {
        ...part,
        notes: part.notes.flatMap((note) => (isIndexNote(note) ? choices(note) : [note])),
      };
    }
    return term.length && part.start < part.end ? { ...part, notes: term } : part;
  });
}

function InlineArtwork({
  image,
  smart,
  blockStyle,
}: {
  image: CanvasImage;
  smart: boolean;
  blockStyle: object | undefined;
}) {
  const [failedMask, setFailedMask] = useState<string>();
  const [failedImage, setFailedImage] = useState<string>();
  const { maskUrl, url } = image;
  const kind = artworkKind(image);
  const metrics = inlineImageMetrics(kind, image, blockStyle);
  const glyph = kind === "glyph" || kind === "rare-char";
  const note = kind === "note-icon";
  const formula = kind === "formula";
  const ornament = kind === "ornament" || kind === "icon" || kind === "emoji";
  const zoom = !glyph && !note && image.action !== "none" && (!ornament || !!image.action);
  const alt = note
    ? "注"
    : image.alt || (glyph ? "生僻字" : formula ? "公式" : ornament ? "" : "插图");
  const style: CSSProperties =
    metrics.block || glyph || note ? metrics.style : { verticalAlign: metrics.verticalAlign };
  if ((note || (glyph && smart)) && maskUrl && maskUrl !== failedMask) {
    return (
      <span
        data-ps-skip="true"
        role="img"
        aria-label={alt}
        className={
          note
            ? "reader-inline-glyph reader-inline-glyph--masked reader-inline-note-icon"
            : "reader-inline-glyph reader-inline-glyph--masked"
        }
        style={{ ...style, "--ps-glyph-mask": `url("${maskUrl}")` } as CSSProperties}
      >
        <img hidden alt="" src={maskUrl} onError={() => setFailedMask(maskUrl)} />
      </span>
    );
  }
  if (!url || failedImage === url) {
    return (
      <span
        data-ps-skip="true"
        role="img"
        aria-label={alt}
        className={
          note ? "reader-inline-recovery reader-inline-note-icon" : "reader-inline-recovery"
        }
        style={style}
        data-label={note ? "注" : glyph && image.alt ? image.alt : "◇"}
      />
    );
  }
  const classes = glyph
    ? `reader-inline-glyph reader-inline-glyph--img${smart ? " reader-inline-glyph--blend" : ""}`
    : formula
      ? `reader-inline-formula${smart ? " reader-inline-formula--blend" : ""}`
      : note
        ? "reader-inline-note-icon"
        : ornament
          ? "reader-inline-ornament"
          : "reader-inline-image";
  return (
    <img
      data-ps-skip="true"
      data-reader-image={zoom ? kind : undefined}
      draggable={false}
      src={url}
      width={image.width ?? undefined}
      height={image.height ?? undefined}
      alt={alt}
      className={classes}
      style={style}
      onError={() => setFailedImage(url)}
    />
  );
}

/** 注音写在属性里、由样式表显示：正文的文字节点不变，划线和续读的偏移也就不变。 */
function renderInlineText(
  text: string,
  groups: readonly InlineGroup[],
  renderSlice: (start: number, end: number, content: ReactNode) => ReactNode,
) {
  return groups.map((group) => {
    const pieces = group.pieces.map((piece) => {
      const content = text.slice(piece.start, piece.end);
      const emphasisClass = piece.publisher?.emphasis
        ? `reader-em-${piece.publisher.emphasis === "latin-italic" ? "latin" : piece.publisher.emphasis === "cjk-emphasis" ? "cjk" : "upright"}`
        : "";
      const styleClasses = piece.publisher?.emphasis
        ? piece.styles
            .filter((style) => !["em", "i", "cite", "dfn"].includes(style))
            .map((style) => `reader-${style}`)
        : piece.styles.map((style) => `reader-${style}`);
      const semantic: string | undefined = piece.publisher?.semantic;
      const decorative =
        semantic && ["dropCap", "drop_cap", "smallCaps", "small_caps"].includes(semantic)
          ? `reader-${semantic}`
          : "";
      const css = piece.publisher?.css;
      const caps = css?.fontVariantCaps && css.fontVariantCaps !== "normal";
      if (caps) styleClasses.push("reader-smallCaps");
      const className = [...styleClasses, decorative, emphasisClass, piece.cue ? "reader-cue" : ""]
        .join(" ")
        .trim();
      const styled =
        className || piece.publisher || piece.breakBefore ? (
          <span
            key={piece.start}
            className={className}
            style={caps ? { ...css, fontVariantCaps: undefined } : css}
            data-publisher-break={piece.breakBefore}
          >
            {content}
          </span>
        ) : (
          content
        );
      return renderSlice(piece.start, piece.end, styled);
    });
    const key = group.pieces[0]!.start;
    return group.ruby ? (
      <ruby key={key} style={{ rubyPosition: group.pieces[0]?.publisher?.css.rubyPosition }}>
        {pieces}
        <rt data-rt={group.ruby} />
      </ruby>
    ) : (
      <Fragment key={key}>{pieces}</Fragment>
    );
  });
}

export function hasReadableContent(chapter: ReaderChapter) {
  const layout = chapter.publisher?.layout;
  return Boolean(
    chapter.imageUrl ||
    layout?.groups?.length ||
    layout?.fixedFlow?.containers?.length ||
    Object.values(chapter.annotationBodies ?? {}).some((body) => body.kind === "endnote") ||
    chapter.paragraphs.some(
      (p) =>
        p.text.trim() ||
        p.imageUrl ||
        p.inlineImages?.length ||
        p.inlineRefs?.some(({ anchor }) => anchor.type === "point" || anchor.type === "image"),
    ),
  );
}

const displayChapters = new WeakMap<ReaderChapter, ReaderChapter>();
export function withDisplayParagraphs(chapter: ReaderChapter): ReaderChapter {
  if (chapter.paragraphs.length || (!chapter.html && !chapter.imageUrl)) return chapter;
  const existing = displayChapters.get(chapter);
  if (existing) return existing;

  // Share one paragraph list with jumps, selections and bookmarks without parsing
  // every HTML-only chapter before the first page can paint.
  let cached: readonly ReaderParagraph[] | undefined;
  const display = {
    ...chapter,
    get paragraphs() {
      return (cached ??= extractParagraphs(chapter));
    },
  };
  displayChapters.set(chapter, display);
  return display;
}

function extractParagraphs(chapter: ReaderChapter): readonly ReaderParagraph[] {
  const paragraphs: ReaderParagraph[] = [];
  if (chapter.html?.trim()) {
    // Keep imported markup inert. Only plain text reaches the reading surface.
    const template = document.createElement("template");
    template.innerHTML = chapter.html;
    const content = template.content;
    for (const node of content.querySelectorAll("script, style, title, noscript, template")) {
      node.remove();
    }
    for (const block of content.querySelectorAll(
      "p, div, section, article, blockquote, pre, li, h1, h2, h3, h4, h5, h6, td, th, br, hr",
    )) {
      block.before("\n");
      block.after("\n");
    }
    for (const line of (content.textContent ?? "").split(/\r?\n/)) {
      const text = line.trim();
      if (!text) continue;
      const index = paragraphs.length;
      paragraphs.push({ index, id: `${chapter.key}-html-${index}`, text });
    }
  }
  if (!paragraphs.length && chapter.imageUrl) {
    paragraphs.push({
      index: 0,
      id: `${chapter.key}-image`,
      text: "",
      imageUrl: chapter.imageUrl,
      imageKind:
        (chapter as ReaderChapter & { imageKind?: ReaderParagraph["imageKind"] }).imageKind ??
        "illustration",
    });
  }
  return paragraphs;
}

// Generated labels never add a Text node to the source span. The native label
// and button remain the geometry used by resolveInlineHit and keyboard focus.
const inlineCanvasStyles = `
.reader-canvas .reader-ref-marker::before,
.reader-canvas .reader-inline-recovery::before {
  content: attr(data-label);
}
.reader-canvas :is(.inline-note-anchor, .reader-internal-link)[data-ps-skip] {
  display: inline-block;
  margin-inline: 0.08em;
  vertical-align: super;
  font-size: max(12px, 0.84em);
  line-height: 1;
  text-indent: 0;
  text-decoration: none;
  color: var(--accent-vermilion-ink);
  user-select: none;
  -webkit-user-select: none;
}
.reader-canvas .reader-ref-marker {
  white-space: nowrap;
}
.reader-canvas .reader-inline-note-icon {
  display: inline-block;
  max-width: 1em;
  max-height: 1em;
}
.reader-canvas .reader-inline-recovery {
  display: inline-block;
  max-inline-size: 100%;
  overflow: hidden;
  vertical-align: middle;
  text-indent: 0;
}
.reader-canvas :is(.reader-smallCaps, .reader-small_caps),
.reader-canvas [data-small-caps] > :is(.ps-prose, .reader-chapter-title) {
  text-transform: uppercase;
  letter-spacing: 0.03em;
}
.reader-canvas [data-drop-cap] > .ps-prose::first-letter,
.reader-canvas :is(.reader-dropCap, .reader-drop_cap) {
  font-size: 1.65em;
  font-weight: 600;
  line-height: 1;
}
.reader-canvas :is(.reader-flow-group[data-kind="box"], .reader-flow-group[data-kind="callout"],
  .reader-flow-group[data-kind="aside"], .reader-paragraph[data-box]) {
  --reader-rule: var(--border-control);
  border: 1px solid var(--border-control);
  padding: 0.75em 1em;
}
`;

function flowGroupStyle({ kind, style }: ResolvedFlowGroup): CSSProperties {
  if (!["box", "callout", "aside"].includes(kind)) return style;
  // Resolver defaults on the logical edges outrank the canvas border. Let
  // the canvas supply those edges while retaining explicit publisher borders.
  const box = { ...style };
  for (const edge of ["borderBlockStart", "borderBlockEnd"] as const) {
    if (String(box[edge]).includes("color-mix(")) delete box[edge];
  }
  return box;
}

const fangsong = '"PS-CJK-Punct-Fangsong", "Zhuque Fangsong", STFangsong, FangSong, serif';
const kaiti = '"PS-CJK-Punct-Wenkai", "LXGW WenKai", "Kaiti SC", KaiTi, STKaiti, serif';
const proseRoles = new Set([
  "quote",
  "epigraph",
  "letter",
  "salutation",
  "closing",
  "caption",
  "attribution",
  "signature",
  "date",
]);

// The staged resolver may predate these roles. Read only known semantic
// flags here. All CSS, resources and flow ranges still come from the resolver.
const extendedRoles = new Set([
  "box",
  "callout",
  "aside",
  "index",
  "index_entry",
  "index-entry",
  "dropCap",
  "drop_cap",
  "smallCaps",
  "small_caps",
]);

type SemanticHints = { dropCap?: boolean; smallCaps?: boolean; role?: string };

function paragraphHints(
  chapter: ReaderChapter,
  para: ReaderParagraph,
  publisher: PublisherParagraph | undefined,
) {
  const row = chapter.publisher?.layout?.paragraphs?.[para.index];
  const style = row?.styleId ? chapter.publisher?.manifest?.styles?.[row.styleId] : undefined;
  const flags = [publisher, row, style] as (SemanticHints | undefined)[];
  const hint = row?.role ?? style?.semanticRole;
  const role: string =
    (!publisher?.role || publisher.role === "body") && hint && extendedRoles.has(hint)
      ? hint
      : (publisher?.role ?? "body");
  return {
    role,
    dropCap: role === "dropCap" || role === "drop_cap" || flags.some((v) => v?.dropCap === true),
    smallCaps:
      role === "smallCaps" || role === "small_caps" || flags.some((v) => v?.smallCaps === true),
  };
}

function semanticLine(
  publisher: PublisherParagraph | undefined,
  role: string,
  level: number,
  mode: EffectivePublisherMode,
): CSSProperties {
  const line = { ...publisher?.line };
  if (level) {
    line.fontSize ??= `${headingScale(level)}em`;
    line.fontWeight ??= 600;
  }
  const verse = role === "verse" || role === "stanza";
  if (verse) line.whiteSpace ??= "pre-wrap";
  if (["attribution", "signature", "date", "byline"].includes(role)) line.textAlign ??= "end";
  if (role === "caption") line.textAlign ??= "center";
  if (role === "index_entry" || role === "index-entry" || role === "index") {
    line.paddingInlineStart ??= "1.5em";
    if (mode !== "preserve" || !line.textIndent || line.textIndent === "0em")
      line.textIndent = "-1.5em";
  }
  if (mode === "uniform") {
    line.fontFamily = readerTextStyle.fontFamily;
    line.color = "var(--ink-primary)";
    if (!level) line.fontSize = "inherit";
  } else if (mode === "smart" && (!line.fontFamily || line.fontFamily === "inherit")) {
    if (verse) line.fontFamily = kaiti;
    else if (proseRoles.has(role)) line.fontFamily = fangsong;
  }
  return line;
}

const Paragraph = memo(function Paragraph({
  para,
  omitted,
  publisher,
  headingLevel,
  rich,
  cue,
  marks,
  jumpFocused,
  chapter,
  scope,
  mode,
  onSelect,
  onImage,
  onJumpFootnote,
  onNavigateInternal,
  onOpenFootnote,
  onReparse,
  bubbleCount,
  onDiscuss,
  smartGlyph,
  translationMode,
  translation,
  onRetryTranslation,
}: Pick<CanvasProps, "onSelect" | "onImage" | "onReparse"> & {
  para: ReaderParagraph;
  omitted: readonly TextRange[] | undefined;
  publisher: PublisherParagraph | undefined;
  headingLevel: number;
  rich: RichParagraph | undefined;
  cue: TextRange | undefined;
  marks: readonly ReaderHighlightMark[];
  jumpFocused: boolean;
  chapter: ReaderChapter;
  scope: ReaderPreviewScope;
  mode: EffectivePublisherMode;
  onJumpFootnote?: ((chapter: number, paragraph: number, startUtf16?: number) => void) | undefined;
  onNavigateInternal?:
    ((target: ReaderInternalTarget, kind: ReaderNavigationKind) => void) | undefined;
  onOpenFootnote?: ((note: InlineFootnote) => void) | undefined;
  bubbleCount: number;
  onDiscuss: (paragraphs: number[]) => void;
  smartGlyph: boolean;
  translationMode: TranslationDisplayMode;
  translation?: ParagraphTranslationState | undefined;
  onRetryTranslation?: ((paragraphIndex: number) => void) | undefined;
}) {
  const [revealed, setRevealed] = useState(false);
  const noteId = useId();
  const anchors = useMemo(() => new Map<string, HTMLElement>(), []);
  const paint = useMarkPaint();
  const slices = useMemo(() => sliceParagraphWithMarks(para.text, marks), [para.text, marks]);
  const hidden = para.hasHeimu && !revealed;
  const level = headingLevel || publisher?.headingLevel || 0;
  const isChapterHeading = headingLevel === 1 && publisher?.role === "heading";
  const Line = level ? (`h${Math.min(6, Math.max(1, level))}` as "h1") : "p";
  const flags = paragraphHints(chapter, para, publisher);
  const role = flags.role === "body" && (para.isCaption || rich?.caption) ? "caption" : flags.role;
  const line = semanticLine(publisher, role, level, mode);
  const styleId = chapter.publisher?.layout?.paragraphs?.[para.index]?.styleId;
  const blockStyle = styleId ? chapter.publisher?.manifest?.styles?.[styleId] : undefined;
  const image = !hidden && blockImage(para, blockStyle);
  const figures = image
    ? [
        {
          url: image,
          alt: para.imageAlt,
          width: para.imageWidth,
          height: para.imageHeight,
          occurrence: -1,
        },
        ...(para.additionalBlockImages ?? []),
      ]
    : [];
  const entries = useMemo(
    () => ("indexEntries" in chapter ? readerIndexEntries(chapter.indexEntries, para) : []),
    [chapter, para],
  );
  const indexRow =
    entries.length > 0 ||
    role === "index" ||
    role === "index_entry" ||
    role === "index-entry" ||
    !!para.inlineRefs?.some(
      (ref) =>
        ref.kind === "index" ||
        ref.kind === "index_reference" ||
        (ref.channel === "annotation" && ref.originalKind === "index_reference"),
    );
  const parts = useMemo(() => {
    if (hidden) return [];
    const projected = projectInline(chapter, scope.chapters, para, indexRow, blockStyle);
    const visible = omitted ? omitPrintedRanges(projected, omitted) : projected;
    return indexControls(visible, chapter, para, entries, indexRow);
  }, [hidden, chapter, scope.chapters, para, blockStyle, omitted, indexRow, entries]);
  const noIndent =
    hasExplicitLineBreaks(para) ||
    Boolean(role && role !== "body") ||
    Boolean(para.isCaption || rich?.caption || rich?.epigraph);
  let sliceIndex = 0;
  const renderSliceText = (start: number, end: number, text: ReactNode) => {
    while (sliceIndex < slices.length && slices[sliceIndex]!.end <= start) sliceIndex++;
    const at = sliceIndex;
    const slice = slices[at]!;
    if (end === slice.end) sliceIndex++;
    const primary = slice.primary;
    if (!primary) return text;
    const same = (other: (typeof slices)[number] | undefined) =>
      other?.primary?.color === primary.color &&
      other.primary.customColor === primary.customColor &&
      other.primary.style === primary.style;
    const joined =
      start > slice.start || end < slice.end || same(slices[at - 1]) || same(slices[at + 1]);
    return (
      <mark
        key={`${slice.start}-${start}-${end}`}
        className="reader-mark"
        data-color={primary.color}
        style={paint(primary.customColor)}
        data-style={primary.style}
        data-joined={joined || undefined}
        data-reader-interactive="true"
        onClick={(event) => {
          event.stopPropagation();
          if (event.currentTarget.closest(".inline-note-anchor, .reader-internal-link")) return;
          if (!window.getSelection()?.toString())
            onSelect(selectMark(event.currentTarget.getBoundingClientRect(), slice.marks));
        }}
      >
        {text}
      </mark>
    );
  };
  const anchored = new Map<string, { primary: InlineFootnote; group: InlineFootnote[] }>();
  const sourceContent = hidden
    ? para.text
    : parts.map(({ start, end, notes, navigation, image, omitted }, index) => {
        if (omitted) {
          // Live DOM selections count canonical UTF-16 offsets (mark-ranges.ts).
          // Keep the gap inert and out of rendered text, clipboard and static output.
          return (
            <span
              key={`gap-${start}-${end}`}
              hidden
              ref={(node) => {
                if (node) node.textContent = para.text.slice(start, end);
              }}
            />
          );
        }
        const zeroWidth = start === end;
        const primary = notes[0];
        const marker = primary && !primary.label.includes("※") && isNoteMarker(primary);
        const label =
          primary?.label || printedLabel(navigation?.anchor) || (navigation ? "→" : "注");
        const textCue = marker ? undefined : cue;
        const content = image ? (
          <InlineArtwork image={image} smart={smartGlyph} blockStyle={blockStyle} />
        ) : zeroWidth ? (
          <span
            className="reader-ref-marker"
            data-label={label.length <= 4 ? label : navigation ? "→" : "注"}
            aria-hidden="true"
          />
        ) : !rich && !textCue && !publisher && slices.length === 1 ? (
          renderSliceText(start, end, para.text.slice(start, end))
        ) : (
          renderInlineText(
            para.text,
            inlineGroups(start, end, rich, textCue, slices, publisher),
            renderSliceText,
          )
        );
        const key = `${start}-${end}-${index}`;
        if (primary) {
          let entry = anchored.get(primary.id);
          if (!entry) {
            entry = { primary, group: [] };
            anchored.set(primary.id, entry);
          }
          for (const note of notes)
            if (!entry.group.some((candidate) => candidate.id === note.id)) entry.group.push(note);
          return (
            <label
              key={key}
              htmlFor={`${noteId}-${primary.id}`}
              className={
                isIndexNote(primary) ? "inline-note-anchor reader-index-term" : "inline-note-anchor"
              }
              data-inline-ref-id={isIndexNote(primary) ? "index-label:" + primary.id : primary.id}
              data-ps-skip={zeroWidth ? "true" : undefined}
              data-note-marker={zeroWidth || marker || undefined}
              data-reader-interactive="true"
              onPointerDown={(event) => event.stopPropagation()}
              onPointerUp={(event) => event.stopPropagation()}
              onMouseDown={(event) => event.stopPropagation()}
              ref={(node) => {
                if (node) anchors.set(primary.id, node);
                else anchors.delete(primary.id);
              }}
              onClick={(event) => {
                event.stopPropagation();
                event.preventDefault();
                const selection = window.getSelection();
                if (
                  selection &&
                  !selection.isCollapsed &&
                  selection.containsNode(event.currentTarget, true)
                )
                  return;
                openInlineNoteGroup(
                  [{ element: event.currentTarget, refId: primary.id }],
                  event.clientX,
                  event.clientY,
                );
              }}
            >
              {content}
            </label>
          );
        }
        if (navigation) {
          return (
            <button
              key={key}
              type="button"
              className="reader-internal-link"
              data-inline-ref-id={navigation.id}
              data-kind={navigation.kind}
              aria-label={zeroWidth ? label : undefined}
              data-ps-skip={zeroWidth ? "true" : undefined}
              data-reader-interactive="true"
              onPointerDown={(event) => event.stopPropagation()}
              onPointerUp={(event) => event.stopPropagation()}
              onMouseDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                const selection = window.getSelection();
                if (
                  selection &&
                  !selection.isCollapsed &&
                  selection.containsNode(event.currentTarget, true)
                )
                  return;
                onNavigateInternal?.(navigation.target, navigation.kind);
              }}
            >
              {content}
            </button>
          );
        }
        return <Fragment key={key}>{content}</Fragment>;
      });
  const showTranslation =
    translationMode !== "off" && !hidden && para.text.trim().length > 0 && Boolean(translation);
  const hideOriginal =
    translationMode === "translation_only" &&
    showTranslation &&
    Boolean(translation?.text) &&
    !translation?.error;
  return (
    <section
      className="reader-paragraph"
      style={publisher?.container}
      data-role={indexRow ? undefined : role}
      data-index-role={indexRow ? role : undefined}
      data-drop-cap={flags.dropCap || undefined}
      data-small-caps={flags.smallCaps || undefined}
      data-box={(!publisher?.groupId && ["box", "callout", "aside"].includes(role)) || undefined}
      data-heading-level={level || undefined}
      data-list-depth={publisher?.listDepth}
      data-special={publisher?.special || role !== "body" || undefined}
      data-publisher={publisher && !publisher.semanticOnly ? "true" : undefined}
      data-publisher-vertical={publisher?.line.writingMode === "vertical-rl" || undefined}
      data-jump-focus={jumpFocused || undefined}
      data-no-indent={noIndent || undefined}
      data-poetry={role === "verse" || role === "stanza" || undefined}
      data-quoted={role === "quote" || undefined}
      data-caption={role === "caption" || para.isCaption || rich?.caption || undefined}
      data-epigraph={role === "epigraph" || undefined}
    >
      {figures.map((figure) => (
        <button
          key={figure.occurrence}
          type="button"
          className="reader-figure"
          data-reader-image="illustration"
          aria-label={figure.alt || "查看插图"}
          onClick={(event) => {
            // Pointer taps, swipes and pinch belong to ReaderNavigation.
            if (event.detail !== 0) return;
            event.currentTarget.focus({ preventScroll: true });
            onImage(figure.url, figure.alt ?? "");
          }}
        >
          <img
            draggable={false}
            src={figure.url}
            alt={figure.alt ?? ""}
            width={figure.width ?? undefined}
            height={figure.height ?? undefined}
          />
        </button>
      ))}
      <Line
        style={line}
        className={
          isChapterHeading ? "reader-chapter-title" : level ? "reader-subhead ps-prose" : "ps-prose"
        }
      >
        <span
          {...(para.hasHeimu
            ? {
                className: hideOriginal ? "ps-heimu reader-orig-hidden" : "ps-heimu",
                role: "button",
                tabIndex: 0,
                "data-revealed": revealed,
                "aria-label": revealed ? "隐藏黑幕" : "揭开黑幕",
                onClick: () => {
                  if (!window.getSelection()?.toString()) setRevealed(!revealed);
                },
                onKeyDown: (e: React.KeyboardEvent) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    setRevealed(!revealed);
                  }
                },
              }
            : hideOriginal
              ? { className: "reader-orig-hidden" }
              : {})}
        >
          <span data-para-index={para.index}>{sourceContent}</span>
        </span>
        {showTranslation && translation && translationMode === "translation_only" && (
          <span className="reader-translation-inline" data-ps-skip="true">
            {translation.text}
          </span>
        )}
        {!hidden &&
          [...anchored.values()].map(({ primary, group }) => (
            <InlineNote
              key={primary.id}
              triggerId={`${noteId}-${primary.id}`}
              note={primary}
              {...(group.length > 1 ? { notes: group } : {})}
              anchor={() => anchors.get(primary.id) ?? null}
              scope={scope}
              onJump={onJumpFootnote}
              {...(onReparse && { onReparse })}
              onOpen={onOpenFootnote}
            />
          ))}
        {bubbleCount > 0 && (
          <button
            type="button"
            className="reader-inline-bubble"
            data-reader-interactive="true"
            data-count={bubbleCount > 99 ? "99+" : String(bubbleCount)}
            aria-label={`查看 ${bubbleCount} 条段落批注`}
            onPointerDown={(event) => event.stopPropagation()}
            onPointerUp={(event) => event.stopPropagation()}
            onMouseDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              onDiscuss([para.index]);
            }}
          />
        )}
      </Line>
      {showTranslation &&
        translation &&
        (!hideOriginal || translation.error || !translation.text) && (
          <div className="reader-translation-block" data-mode={translationMode} data-ps-skip="true">
            {translation.error ? (
              <span className="reader-translation-meta">
                <span>{translation.error}</span>
                {onRetryTranslation && (
                  <button
                    type="button"
                    data-reader-interactive="true"
                    className="reader-translation-retry"
                    onClick={(event) => {
                      event.stopPropagation();
                      onRetryTranslation(para.index);
                    }}
                  >
                    重试
                  </button>
                )}
              </span>
            ) : translation.text ? (
              <p className="reader-translation-text">{translation.text}</p>
            ) : (
              <span className="reader-translation-meta" role="status">
                正在翻译…
              </span>
            )}
          </div>
        )}
    </section>
  );
});

const noMarks: readonly ReaderHighlightMark[] = [];

function selectionIntersectsConcealed(track: HTMLElement, selection: Selection | null) {
  if (!selection || selection.rangeCount === 0) return null;
  const ranges = Array.from({ length: selection.rangeCount }, (_, index) =>
    selection.getRangeAt(index),
  );
  const hiddenSpans = track.querySelectorAll<HTMLElement>('.ps-heimu:not([data-revealed="true"])');
  const hasHidden = ranges.some((range) =>
    Array.from(hiddenSpans).some((span) => {
      try {
        return range.intersectsNode(span);
      } catch {
        return false;
      }
    }),
  );
  return hasHidden;
}

function sanitizedSelectionText(track: HTMLElement, selection: Selection | null) {
  if (!selection || selectionIntersectsConcealed(track, selection)) return null;
  const ranges = Array.from({ length: selection.rangeCount }, (_, index) =>
    selection.getRangeAt(index),
  );
  const walker = document.createTreeWalker(track, NodeFilter.SHOW_TEXT);
  const output: string[] = [];
  let paragraph: string | null = null;
  let node: Node | null;
  while ((node = walker.nextNode())) {
    const textNode = node as Text;
    const matchingRanges = ranges.filter((range) => {
      try {
        return range.intersectsNode(textNode);
      } catch {
        return false;
      }
    });
    if (
      !matchingRanges.length ||
      textNode.parentElement?.closest("[hidden],[data-note-marker],[data-ps-skip]")
    )
      continue;
    if (textNode.parentElement?.closest('.ps-heimu:not([data-revealed="true"])')) continue;
    const length = textNode.data.length;
    const intervals = matchingRanges
      .map(
        (range) =>
          [
            range.startContainer === textNode ? range.startOffset : 0,
            range.endContainer === textNode ? range.endOffset : length,
          ] as const,
      )
      .map(([start, end]) => [Math.max(0, start), Math.min(length, end)] as const)
      .filter(([start, end]) => end > start)
      .sort(([a], [b]) => a - b);
    if (!intervals.length) continue;
    const selected = intervals.map(([start, end]) => textNode.data.slice(start, end)).join("");
    if (!selected) continue;
    const currentParagraph =
      textNode.parentElement?.closest("[data-para-index]")?.getAttribute("data-para-index") ?? null;
    if (output.length && currentParagraph !== paragraph) output.push("\n");
    output.push(selected);
    paragraph = currentParagraph;
  }
  return output.join("");
}

// Keep scroll updates local to the running header while the toolbar is out of sight.
function RunningHeader({
  display,
  frame,
  paged,
  vertical,
  layout,
  ordinal,
  chapter,
  reader,
  hudVisible,
  placed,
  obstructed,
  atChapterEnd,
  showFinis,
  onProgress,
  onProgressSnapshot,
}: Pick<
  CanvasProps,
  | "display"
  | "reader"
  | "ordinal"
  | "chapter"
  | "hudVisible"
  | "obstructed"
  | "onProgress"
  | "onProgressSnapshot"
> &
  Pick<
    ReturnType<typeof useReaderLayout>,
    "frame" | "paged" | "vertical" | "layout" | "atChapterEnd" | "placed"
  > & { showFinis: boolean }) {
  const [scrolled, setScrolled] = useState(0);
  // The frame is a later sibling, so attach after its ref and initial scroll
  // position are committed, including when the layout never changes again.
  useEffect(() => {
    const el = frame.current;
    if (!el || paged) return;
    const update = () => {
      const extent = vertical ? el.scrollWidth - el.clientWidth : el.scrollHeight - el.clientHeight;
      const offset = vertical ? -el.scrollLeft : el.scrollTop;
      setScrolled(extent > 0 ? Math.min(1, Math.max(0, offset / extent)) : 0);
    };
    let pending = 0;
    const queue = () => {
      if (pending) return;
      pending = requestAnimationFrame(() => {
        pending = 0;
        update();
      });
    };
    update();
    const observer = new ResizeObserver(queue);
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    el.addEventListener("scroll", queue, { passive: true });
    return () => {
      observer.disconnect();
      cancelAnimationFrame(pending);
      el.removeEventListener("scroll", queue);
    };
  }, [frame, paged, vertical]);
  const pages =
    layout.bookPages &&
    pageNumbers(layout.bookPages, layout.page, layout.spread, paged ? undefined : scrolled);
  const snapshot = useMemo(
    () =>
      layout.bookPages
        ? buildProgressSnapshot(
            layout.bookPages,
            ordinal,
            layout.page,
            layout.spread,
            paged ? undefined : scrolled,
            reader.book.isFinished,
          )
        : null,
    [
      layout.bookPages,
      ordinal,
      layout.page,
      layout.spread,
      paged,
      scrolled,
      reader.book.isFinished,
    ],
  );
  const fraction = paged ? layout.page / Math.max(1, layout.total) : scrolled;
  const overallPercent =
    snapshot?.percent ??
    readingPercent(
      ordinal,
      reader.chapters.length,
      fraction,
      reader.book.isFinished && atChapterEnd && ordinal === reader.chapters.length - 1,
    );
  const last = useRef<{ snapshot: typeof snapshot; overallPercent: number } | null>(null);
  useLayoutEffect(() => {
    if (!hudVisible || !placed) {
      last.current = null;
      return;
    }
    if (last.current?.snapshot !== snapshot) onProgressSnapshot?.(snapshot);
    if (last.current?.overallPercent !== overallPercent) onProgress?.(overallPercent);
    last.current = { snapshot, overallPercent };
  }, [onProgress, onProgressSnapshot, hudVisible, placed, overallPercent, snapshot]);
  const { title, warning } = useRunningNotice(
    reader.readerSyncNotice,
    frame,
    display.showHeader && placed && !hudVisible && !obstructed,
  );
  const chapterCharCount = useMemo(
    () => chapter.wordCount || chapter.paragraphs.reduce((sum, p) => sum + p.text.trim().length, 0),
    [chapter.paragraphs, chapter.wordCount],
  );
  const remainingMinutes = useMemo(() => {
    if (!display.showRemainingTime || chapterCharCount <= 0) return null;
    const remainingFraction = Math.max(0, 1 - fraction);
    const remainingChars = chapterCharCount * remainingFraction;
    return Math.max(1, Math.ceil(remainingChars / 320));
  }, [chapterCharCount, display.showRemainingTime, fraction]);
  return (
    <>
      {placed && display.line.enabled && !hudVisible && (
        <ReaderFilament overallPercent={overallPercent} quiet />
      )}
      {((pages && display.folioMode !== "off") || remainingMinutes !== null) && !showFinis && (
        <div
          className="reader-running reader-folio ps-ui-label ps-tabular"
          aria-hidden={hudVisible || !placed}
        >
          {remainingMinutes !== null && (
            <span className="reader-remaining-time">本章约余 {remainingMinutes} 分钟</span>
          )}
          {pages && display.folioMode !== "off" && (
            <span>
              {formatFolio(
                display.folioMode,
                pages,
                display.folioMode === "chapter" && !paged ? scrolled * 100 : undefined,
              )}
            </span>
          )}
        </div>
      )}
      {display.showHeader && (
        <div ref={title} className="reader-running ps-ui-label" aria-hidden={hudVisible || !placed}>
          {warning ? (
            <span className="reader-sync-warning" data-kind={warning.kind}>
              {warning.text}
            </span>
          ) : (
            <span className="truncate">{chapter.title}</span>
          )}
        </div>
      )}
    </>
  );
}

export function ReaderCanvas(props: CanvasProps) {
  const { reader, chapterState = "ready", ordinal, onRetryChapter, onNext, activeFont } = props;
  const { prefs, chapters } = reader;
  const fontSize = resolveOpticalFontSize(
    prefs.fontSizePx,
    activeFont.opticalScale,
    getFontCustomScale(activeFont.key),
  );
  // Mount frame observers and the viewport handle only when the chapter has a track.
  if (chapterState === "ready") return <ReadyReaderCanvas {...props} fontSize={fontSize} />;

  const message =
    chapterState === "deferred" || chapterState === "loading"
      ? "正在加载章节…"
      : chapterState === "failed"
        ? "章节加载失败"
        : "本章无正文内容";
  return (
    <div
      className="reader-canvas grid place-items-center"
      data-folio-visible={props.display.folioMode !== "off" ? "true" : "false"}
      data-chrome-hidden={props.display.chrome.effective === true ? "true" : "false"}
      data-meta-visible={props.display.showHeader ? "true" : "false"}
      style={{ fontSize }}
    >
      <div className="reader-chapter-status" role={chapterState === "failed" ? "alert" : "status"}>
        <p
          className={
            chapterState === "loading" || chapterState === "deferred" ? "sr-only" : undefined
          }
        >
          {message}
        </p>
        {chapterState === "failed" && onRetryChapter && (
          <button type="button" onClick={onRetryChapter}>
            重试
          </button>
        )}
        {chapterState === "empty" && chapters[ordinal + 1] && (
          <button type="button" onClick={onNext}>
            前往下一章
          </button>
        )}
      </div>
    </div>
  );
}

// Measure only the frozen resume fragments. Ruby annotations and verified
// footnote markers never supply the first visible base-text rectangle.
function firstCueLine(canvas: HTMLElement, paragraph: number) {
  const frame = canvas.querySelector<HTMLElement>(".reader-frame");
  const measure = frame?.firstElementChild;
  if (
    !frame ||
    !measure ||
    document.hidden ||
    document.querySelector('dialog[open], [aria-modal="true"]')
  )
    return;
  const box = frame.getBoundingClientRect();
  const leaf = measure.getBoundingClientRect();
  const left = Math.max(box.left, leaf.left),
    right = Math.min(box.right, leaf.right);
  const top = Math.max(box.top, leaf.top),
    bottom = Math.min(box.bottom, leaf.bottom);
  const range = document.createRange();
  const pieces = measure.querySelectorAll<HTMLElement>(
    `.reader-track [data-para-index="${paragraph}"] .reader-cue`,
  );
  for (const piece of pieces) {
    if (piece.closest("[data-ps-skip],[data-note-marker],rt,.ps-heimu")) continue;
    const walker = document.createTreeWalker(piece, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.textContent ?? "";
      const start = text.search(/\S/u);
      if (start < 0) continue;
      range.setStart(node, start);
      range.setEnd(node, text.trimEnd().length);
      for (const rect of range.getClientRects()) {
        const x = Math.max(left, rect.left),
          y = Math.max(top, rect.top);
        const width = Math.min(rect.right, right) - x,
          height = Math.min(rect.bottom, bottom) - y;
        if (width <= 0 || height <= 0) continue;
        const hit = document.elementFromPoint(x + width / 2, y + height / 2);
        if (hit && !frame.contains(hit)) continue;
        return { x, y, width, height, left, right, top, spread: frame.dataset.spread === "true" };
      }
    }
  }
}

function useResumeCue(
  paragraph: number | undefined,
  enabled: boolean,
  command: number,
  vertical: boolean,
  gap: number,
) {
  const canvas = useRef<HTMLDivElement>(null);
  const consumed = useRef(false);
  const timer = useRef<number | undefined>(undefined);
  const line = useRef<ReturnType<typeof firstCueLine>>(undefined);
  const clear = useCallback(() => {
    window.clearTimeout(timer.current);
    timer.current = undefined;
    const root = canvas.current;
    if (!root) return;
    delete root.dataset.cueReady;
    delete root.dataset.cueTick;
    const article = root.querySelector<HTMLElement>(".reader-track");
    if (article) delete article.dataset.cueReady;
  }, []);
  const dismissCue = useCallback(() => {
    if (paragraph === undefined || (consumed.current && timer.current === undefined)) return;
    consumed.current = true;
    clear();
  }, [clear, paragraph]);
  useLayoutEffect(() => {
    const root = canvas.current;
    if (!root || paragraph === undefined) return;
    if (!enabled || command !== 0) {
      dismissCue();
      return;
    }
    const reduced = matchMedia("(prefers-reduced-motion: reduce)");
    const forced = matchMedia("(forced-colors: active)");
    root.addEventListener("pointerdown", dismissCue, true);
    root.addEventListener("click", dismissCue, true);
    reduced.addEventListener("change", dismissCue);
    forced.addEventListener("change", dismissCue);
    window.addEventListener("pagehide", dismissCue);
    return () => {
      clear();
      root.removeEventListener("pointerdown", dismissCue, true);
      root.removeEventListener("click", dismissCue, true);
      reduced.removeEventListener("change", dismissCue);
      forced.removeEventListener("change", dismissCue);
      window.removeEventListener("pagehide", dismissCue);
    };
  }, [clear, dismissCue, paragraph, enabled, command]);

  function sampleCue() {
    if (consumed.current || !canvas.current || paragraph === undefined || !enabled || command !== 0)
      return null;
    line.current = firstCueLine(canvas.current, paragraph);
    return line.current ? JSON.stringify(line.current) : null;
  }
  function reveal(snapshot: ReaderSettlement) {
    const root = canvas.current;
    const rect = line.current;
    if (
      !root ||
      consumed.current ||
      !snapshot.targetVisible ||
      !snapshot.exact ||
      snapshot.command !== 0 ||
      !rect ||
      !enabled ||
      document.hidden
    )
      return;
    const article = root.querySelector<HTMLElement>(".reader-track");
    const tick = root.querySelector(".reader-resume-tick");
    if (!article || article.dataset.turning || !tick) return;
    consumed.current = true;
    const origin = root.getBoundingClientRect();
    // Before reveal the hidden tick sits at the resolved safe-area corner.
    // Measure it directly so max(native inset, env(...)) is evaluated by CSS.
    const inset = tick.getBoundingClientRect();
    const center = (rect.left + rect.right) / 2;
    const rightLeaf = rect.spread && rect.x >= center;
    const edge = rightLeaf ? center + gap / 2 : rect.left;
    const header = root.querySelector(".reader-running:not(.reader-folio)");
    const topLimit = Math.max(inset.top, header?.getBoundingClientRect().bottom ?? origin.top);
    const freeGap = rect.top - topLimit;
    const length = Math.min(22, vertical ? rect.width : rect.height);
    const x = vertical ? rect.x + (rect.width - length) / 2 : edge - 9;
    const y = vertical
      ? topLimit + (freeGap - inset.height) / 2
      : rect.y + (rect.height - length) / 2;
    const safe = vertical
      ? freeGap > 3 && x >= inset.left
      : rightLeaf
        ? gap >= 14
        : x >= inset.left + 3;
    if (safe && length >= 4) {
      root.style.setProperty("--cue-x", x - origin.left + "px");
      root.style.setProperty("--cue-y", y - origin.top + "px");
      root.style.setProperty("--cue-length", length + "px");
      root.dataset.cueTick = "true";
    }
    article.dataset.cueReady = "line";
    root.dataset.cueReady = "line";
    const fixed =
      matchMedia("(prefers-reduced-motion: reduce)").matches ||
      matchMedia("(forced-colors: active)").matches;
    timer.current = window.setTimeout(clear, fixed ? 2000 : 2900);
  }
  return { canvas, sampleCue, dismissCue, reveal };
}

function ReadyReaderCanvas({
  display,
  reader,
  chapter: sourceChapter,
  ordinal,
  position,
  command,
  onPlaced,
  viewport,
  onPositionChange,
  onPrefetch,
  onSelectionInvalidated,
  activeFont,
  fontSize,
  hudVisible,
  obstructed,
  onProgress,
  onProgressSnapshot,
  onSelect,
  onImage,
  onDiscuss,
  onNext,
  onTurn,
  onFinish,
  readingFocus,
  focusFrozen,
  resumeCue = false,
  onJumpFootnote,
  onNavigateInternal,
  onOpenFootnote,
  onReparse = reader.onReparse,
  onLoadAnnotationBody = reader.onLoadAnnotationBody,
  onJumpEndnote,
  endnoteReturnPoint,
  translationMode,
  translationVersion = 0,
  translations,
  onRetryTranslation,
  onVisibleParagraph,
  bookmarked,
  onToggleBookmark,
}: CanvasProps & { fontSize: number }) {
  const { prefs, book, chapters } = reader;
  const scope = useMemo<ReaderPreviewScope>(
    () => ({ bookId: book.id, chapters, getPreviewWindow: reader.getPreviewWindow }),
    [book.id, chapters, reader.getPreviewWindow],
  );
  const chapter = useMemo(() => withDisplayParagraphs(sourceChapter), [sourceChapter]);
  const endnotes = useEndnotes(chapter, book.id, onLoadAnnotationBody);
  const printed = useMemo(() => printedDefinitions(chapter, endnotes), [chapter, endnotes]);
  const [reparsing, setReparsing] = useState(false);
  const reparse = useCallback(async () => {
    if (reparsing || chapter.windowInvalidated?.aborted) return;
    if (!onReparse) return reader.onNotify("暂时无法重新解析");
    setReparsing(true);
    try {
      await onReparse();
    } catch {
      reader.onNotify("重新解析失败，请重试", "error");
    } finally {
      setReparsing(false);
    }
  }, [chapter, onReparse, reader.onNotify, reparsing]);
  const readable = useMemo(() => hasReadableContent(chapter), [chapter]);
  const next = chapters[ordinal + 1];
  const isLastChapter = !next;
  const nextTitle = next?.title?.trim();
  const mode = publisherMode(prefs);
  const rich = useMemo(() => richChapter(chapter), [chapter]);
  const resolved = useMemo(
    () => resolveChapterTypography(chapter, mode, reader.publisherEdits, rich),
    [chapter, mode, reader.publisherEdits, rich],
  );
  const presentation = resolved.invalidPublisher ? null : resolved;
  const canvas = presentation?.canvas;
  const blocks = resolved.paragraphs;
  const needsSemanticFonts = useMemo(
    () =>
      resolved.mode === "smart" &&
      [...blocks.values()].some(
        ({ role }) => role && (proseRoles.has(role) || role === "verse" || role === "stanza"),
      ),
    [blocks, resolved.mode],
  );
  const effectiveFontSize = resolved.usesPublisherBaseFont ? prefs.fontSizePx : fontSize;
  const bodyFont = resolved.usesPublisherBaseFont ? "var(--font-body-serif)" : activeFont.cssFamily;
  const fontFamily =
    prefs.writingDirection === "vertical-rl" ? `"PS Vertical Punct", ${bodyFont}` : bodyFont;
  const first = chapter.paragraphs[0];
  const standalone = Boolean(
    first &&
    !endnotes.length &&
    blockImage(first) &&
    !first.inlineImages?.length &&
    !first.inlineRefs?.length &&
    isStandaloneImage(chapter),
  );
  const columnGap = prefs.typographyV2?.layout?.columnGap ?? 56;
  const bubbleCountsByParagraph = useMemo(() => {
    const counts = new Map<number, number>();
    if (book.origin === "coreading" && !book.hideAnnotations) {
      for (const b of reader.coReadingBubbles) {
        if (
          b.chapterIndex !== chapter.index ||
          b.paragraphIndex < 0 ||
          (b.visibility !== "public" && b.isMine !== true)
        )
          continue;
        counts.set(b.paragraphIndex, (counts.get(b.paragraphIndex) ?? 0) + 1);
      }
    }
    return counts;
  }, [reader.coReadingBubbles, book.hideAnnotations, book.origin, chapter.index]);
  const bubbleLayoutKey = useMemo(
    () =>
      [...bubbleCountsByParagraph]
        .sort(([a], [b]) => a - b)
        .map(([index, count]) => index + ":" + Math.min(100, count))
        .join(","),
    [bubbleCountsByParagraph],
  );
  // Partition text once. Dismissing or expiring the cue only changes paint,
  // preserving both the selected text nodes and their UTF-16 offsets.
  const [cue] = useState(() => {
    const { resumed, paragraphIndex, startUtf16 = 0 } = position;
    if (
      command !== 0 ||
      !resumeCue ||
      !resumed ||
      paragraphIndex === undefined ||
      paragraphIndex < 0 ||
      (paragraphIndex === 0 && startUtf16 === 0) ||
      standalone ||
      canvas ||
      (position.chapterKey && position.chapterKey !== chapter.key) ||
      chapter.index !== position.chapterIndex ||
      chapter.windowInvalidated?.aborted
    )
      return;
    const para = chapter.paragraphs.find((p) => p.index === paragraphIndex);
    if (!para || para.hasHeimu || !para.text.trim()) return;
    const range = sentenceFrom(para.text, startUtf16);
    if (!range) return;
    if (para.footnotes?.length) {
      const { segments } = segmentInlineFootnotes(
        para.text,
        verifiedFootnotes(para.text, para.footnotes),
      );
      if (
        !segments.some(
          ({ start, end, notes }) =>
            (!notes[0] || !isNoteMarker(notes[0])) &&
            para.text.slice(Math.max(start, range.start), Math.min(end, range.end)).trim(),
        )
      )
        return;
    }
    return { index: para.index, range, body: chapter.paragraphs };
  });
  const cueLive = !!cue && cue.body === chapter.paragraphs && !canvas && resumeCue;
  const resume = useResumeCue(
    cue?.index,
    cueLive,
    command,
    prefs.writingDirection === "vertical-rl",
    columnGap,
  );
  const { frame, track, paged, vertical, layout, jumpFocus, atChapterEnd, placed } =
    useReaderLayout({
      prefs,
      position,
      command,
      chapter,
      chapters,
      bookId: book.id,
      ordinal,
      viewport,
      onPositionChange,
      onPrefetch,
      preparing:
        display.chrome.pending ||
        (activeFont.key !== prefs.fontKey && bodyFont === activeFont.cssFamily),
      obstructed: obstructed || hudVisible,
      sampleCue: resume.sampleCue,
      dismissCue: resume.dismissCue,
      onPlaced,
      onVisibleParagraph,
      onSettled: (snapshot) => {
        resume.reveal(snapshot);
        const paraIdx = snapshot.position?.paragraphIndex;
        if (typeof paraIdx === "number" && paraIdx >= 0) {
          onVisibleParagraph?.(paraIdx);
        }
      },
      typography: JSON.stringify([
        mode,
        standalone && !bubbleCountsByParagraph.size,
        bubbleLayoutKey,
        endnotes.length,
        printed.size,
        fontFamily,
        effectiveFontSize,
        reader.publisherEdits,
        display.chrome.effective,
        display.showHeader,
        display.folioMode !== "off" || display.showRemainingTime,
        translationMode ?? "off",
        translationVersion,
        chapter.contentVersion ?? 0,
        chapter.semanticGeneration ?? 0,
      ]),
    });
  useReadingFocus(frame, readingFocus, focusFrozen, paged, vertical, chapter);
  const showFinis = placed && readable && atChapterEnd && !hudVisible && !obstructed;
  useMarkShift(
    track,
    fontFamily + ":" + prefs.typographyV2?.font?.weight + ":" + chapter.key + ":" + mode,
  );
  const marks = useMemo(() => projectMarks(chapter, reader.marks), [chapter, reader.marks]);
  const grouped = useMemo(() => {
    const map = new Map<number, ReaderHighlightMark[]>();
    for (const m of marks) {
      const group = map.get(m.paragraphIndex) ?? [];
      group.push(m);
      map.set(m.paragraphIndex, group);
    }
    return map;
  }, [marks]);
  const titleDecision = useMemo(
    () => resolveChapterTitleDisplay(chapter, book.title, rich),
    [chapter, book.title, rich],
  );
  const smartGlyph = display.smartGlyph.enabled;
  const activeTranslationMode = translationMode ?? "off";
  // A progress update should not rebuild every paragraph in a long chapter.
  const paragraphs = useMemo(
    () =>
      chapter.paragraphs.map((para) => {
        const omitted = printed.get(para.index);
        // Keep one array slot per source paragraph for publisher group and page slices.
        if (omitted?.some(({ start, end }) => start === 0 && end === para.text.length)) return null;
        const headingLevel =
          titleDecision.display === "existing_heading" &&
          titleDecision.headingParagraphIndex === para.index
            ? titleDecision.headingLevel
            : 0;
        return (
          <Paragraph
            key={`${chapter.key}:${chapter.semanticGeneration ?? ""}:${para.id}`}
            para={para}
            omitted={omitted}
            publisher={blocks.get(para.index)}
            headingLevel={headingLevel}
            rich={rich?.get(para.index)}
            cue={
              cue?.body === chapter.paragraphs && cue.index === para.index ? cue.range : undefined
            }
            marks={grouped.get(para.index) ?? noMarks}
            jumpFocused={jumpFocus === para.index}
            chapter={chapter}
            scope={scope}
            mode={resolved.mode}
            onSelect={onSelect}
            onImage={onImage}
            onDiscuss={onDiscuss}
            bubbleCount={bubbleCountsByParagraph.get(para.index) ?? 0}
            onJumpFootnote={onJumpFootnote}
            onNavigateInternal={onNavigateInternal}
            onOpenFootnote={onOpenFootnote}
            onReparse={reparse}
            smartGlyph={smartGlyph}
            translationMode={activeTranslationMode}
            translation={translations?.get(para.index)}
            onRetryTranslation={onRetryTranslation}
          />
        );
      }),
    [
      chapter,
      scope,
      printed,
      reparse,
      resolved.mode,
      blocks,
      titleDecision,
      rich,
      cue,
      grouped,
      jumpFocus,
      onSelect,
      onImage,
      onDiscuss,
      bubbleCountsByParagraph,
      onJumpFootnote,
      onNavigateInternal,
      onOpenFootnote,
      smartGlyph,
      activeTranslationMode,
      translations,
      onRetryTranslation,
    ],
  );
  const renderedFlow = useMemo(() => {
    if (canvas || !resolved.groups.length) return paragraphs;
    const byParent = new Map<string | undefined, ResolvedFlowGroup[]>();
    for (const group of resolved.groups) {
      const list = byParent.get(group.parentId) ?? [];
      list.push(group);
      byParent.set(group.parentId, list);
    }
    const renderRange = (start: number, end: number, parentId?: string): ReactNode[] => {
      const children = (byParent.get(parentId) ?? [])
        .filter((g) => g.start >= start && g.endExclusive <= end)
        .sort((a, b) => a.start - b.start || b.endExclusive - a.endExclusive);
      const nodes: ReactNode[] = [];
      let cursor = start;
      for (const group of children) {
        if (group.start < cursor) continue;
        if (group.start > cursor) nodes.push(...paragraphs.slice(cursor, group.start));
        cursor = group.endExclusive;
        const contents = renderRange(group.start, group.endExclusive, group.id);
        if (!contents.some(Boolean)) continue;
        nodes.push(
          <div
            key={`group-${group.id}`}
            className="reader-flow-group"
            data-kind={group.kind}
            data-rule={group.rule}
            style={flowGroupStyle(group)}
          >
            {contents}
          </div>,
        );
      }
      if (cursor < end) nodes.push(...paragraphs.slice(cursor, end));
      return nodes;
    };
    return renderRange(0, paragraphs.length, undefined);
  }, [canvas, paragraphs, resolved.groups]);

  useEffect(() => {
    let timer = 0;
    const inspectSelection = () => {
      if (!track.current) return;
      const selection = readSelection(track.current, chapter, marks);
      if (selection) onSelect(selection);
    };
    const change = () => {
      clearTimeout(timer);
      timer = window.setTimeout(() => {
        inspectSelection();
      }, 160);
    };
    const settle = () => {
      clearTimeout(timer);
      timer = window.setTimeout(inspectSelection, 0);
    };
    const element = track.current;
    document.addEventListener("selectionchange", change);
    element?.addEventListener("pointerup", settle);
    element?.addEventListener("mouseup", settle);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("selectionchange", change);
      element?.removeEventListener("pointerup", settle);
      element?.removeEventListener("mouseup", settle);
    };
  }, [chapter, marks, onSelect, track]);

  useEffect(() => {
    const element = track.current;
    if (!element || !onSelectionInvalidated) return;
    const observer = new MutationObserver(() => onSelectionInvalidated());
    observer.observe(element, {
      subtree: true,
      attributes: true,
      attributeFilter: ["data-revealed"],
    });
    return () => observer.disconnect();
  }, [chapter.key, onSelectionInvalidated, track]);

  // Decide per chapter, including FIXED_EPUB. Mixed pages retain text and anchors.
  const fullImage = paged && standalone && !bubbleCountsByParagraph.size;
  const margin = { compact: 18, standard: 26, wide: 40 }[prefs.marginPreset];
  const style = {
    ...typographyVars(prefs),
    "--reader-margin": `${margin}px`,
    "--reader-edge": "0px",
    "--reader-gap": `${columnGap}px`,
    "--ps-reader-font": fontFamily,
    fontSize: effectiveFontSize,
  } as CSSProperties;
  return (
    <div
      className="reader-canvas"
      ref={resume.canvas}
      data-reader-ready="true"
      data-placed={placed ? "true" : "false"}
      inert={!placed}
      data-cue-axis={vertical ? "vertical" : "horizontal"}
      data-folio-visible={
        display.folioMode !== "off" || display.showRemainingTime ? "true" : "false"
      }
      data-chrome-hidden={display.chrome.effective === true ? "true" : "false"}
      data-meta-visible={display.showHeader ? "true" : "false"}
      data-reader-book={book.id}
      data-reader-chapter={chapter.index}
      data-publisher-mode={resolved.mode}
      style={style}
      onCopy={(event) => {
        if (!track.current) return;
        const selection = window.getSelection();
        if (selectionIntersectsConcealed(track.current, selection)) {
          event.preventDefault();
          event.clipboardData.setData("text/plain", "");
          return;
        }
        const text = nativeClipboardText(track.current, chapter);
        const sanitized = sanitizedSelectionText(track.current, selection);
        if (text === null && sanitized === null) return;
        event.preventDefault();
        event.clipboardData.setData("text/plain", sanitized ?? text ?? "");
      }}
    >
      <style>{inlineCanvasStyles}</style>
      {cue && (
        <span
          aria-hidden="true"
          className="reader-resume-tick"
          style={{
            left: "var(--cue-x, var(--ps-safe-left, 0px))",
            top: "var(--cue-y, var(--ps-safe-top, 0px))",
          }}
        />
      )}
      {placed && bookmarked && !hudVisible && !obstructed && onToggleBookmark && (
        <button
          type="button"
          className="reader-bookmark-ribbon"
          data-reader-interactive="true"
          aria-label="已添加书签，点按移除"
          title="移除当前书签"
          onClick={(event) => {
            event.stopPropagation();
            onToggleBookmark();
          }}
        >
          <span aria-hidden="true" />
        </button>
      )}
      <RunningHeader
        placed={placed}
        obstructed={obstructed}
        display={display}
        frame={frame}
        paged={paged}
        vertical={vertical}
        layout={layout}
        atChapterEnd={atChapterEnd}
        showFinis={showFinis}
        ordinal={ordinal}
        chapter={chapter}
        reader={reader}
        hudVisible={hudVisible}
        onProgress={onProgress}
        onProgressSnapshot={onProgressSnapshot}
      />
      <div
        ref={frame}
        className="reader-frame ps-no-scrollbar"
        data-full-image={fullImage || undefined}
        data-mode={paged ? "paged" : vertical ? "vertical" : "scroll"}
      >
        <div className="reader-measure">
          <article
            ref={track}
            data-turn-mode={paged ? prefs.pageTurnMode : undefined}
            data-reading-focus={readingFocus}
            className={paged ? "reader-track ps-reader-paginated-track" : "reader-track"}
            style={{
              fontFamily,
              lineHeight: prefs.lineHeight,
            }}
          >
            {titleDecision.display === "synthetic_toc" && !fullImage && !canvas && (
              <h1 className="reader-chapter-title" style={readerTextStyle}>
                {titleDecision.title}
              </h1>
            )}
            {readable ? (
              canvas ? (
                <PublisherCanvas key={chapter.windowGeneration ?? chapter.key} {...canvas}>
                  {presentation?.containers?.map(({ start, endExclusive, style }) => (
                    <div key={start} className="publisher-flow" style={style}>
                      {paragraphs.slice(start, endExclusive)}
                    </div>
                  )) ?? paragraphs}
                </PublisherCanvas>
              ) : (
                renderedFlow
              )
            ) : (
              <div className="reader-chapter-status">
                <p role="status">本章无正文内容</p>
                {next && (
                  <button type="button" onClick={onNext}>
                    前往下一章
                  </button>
                )}
              </div>
            )}
            {endnotes.length > 0 && (
              <EndnoteList
                chapter={chapter}
                chapters={chapters}
                notes={endnotes}
                reparsing={reparsing}
                onReparse={reparse}
                returnPoint={endnoteReturnPoint ?? null}
                capturePosition={() => ({
                  page: layout.page,
                  scrollOffset: vertical
                    ? (frame.current?.scrollLeft ?? 0)
                    : (frame.current?.scrollTop ?? 0),
                })}
                onJump={
                  onJumpEndnote ??
                  (async (link) => {
                    const source =
                      link.chapterIndex === chapter.index
                        ? chapter
                        : chapters.find((item) => item.index === link.chapterIndex);
                    const original = source && resolveNoteOriginal(link, source);
                    if (!onJumpFootnote || original?.paragraphIndex === undefined)
                      return "unavailable";
                    onJumpFootnote(
                      original.chapterIndex,
                      original.paragraphIndex,
                      original.startUtf16,
                    );
                    return "applied";
                  })
                }
              />
            )}
          </article>
        </div>
      </div>
      {presentation && (
        <PublisherFontFaces
          fonts={presentation.fonts}
          cursive={presentation.cursive || needsSemanticFonts}
          track={track}
        />
      )}
      {placed && paged && onTurn && !hudVisible && !obstructed && (
        <>
          <button
            type="button"
            aria-label={prefs.oneHandNextOnly ? "下一页" : "上一页"}
            data-reader-interactive="true"
            className="reader-edge-nav reader-edge-nav--prev"
            onClick={(event) => {
              event.stopPropagation();
              if (event.detail > 0) event.currentTarget.blur();
              onTurn(prefs.oneHandNextOnly ? 1 : -1);
            }}
          >
            <Icon name={prefs.oneHandNextOnly ? "chevron-right" : "chevron-left"} size={20} />
          </button>
          <button
            type="button"
            aria-label="下一页"
            data-reader-interactive="true"
            className="reader-edge-nav reader-edge-nav--next"
            onClick={(event) => {
              event.stopPropagation();
              if (event.detail > 0) event.currentTarget.blur();
              onTurn(1);
            }}
          >
            <Icon name="chevron-right" size={20} />
          </button>
        </>
      )}
      <footer
        className="reader-finis"
        data-visible={showFinis ? "true" : "false"}
        aria-hidden={!showFinis}
        inert={!showFinis}
      >
        {book.origin === "coreading" && (
          <button
            type="button"
            className="reader-chapter-notes"
            data-reader-interactive="true"
            onClick={() => onDiscuss([-1])}
          >
            整章批注
          </button>
        )}
        <button
          type="button"
          data-reader-interactive="true"
          aria-label={
            isLastChapter
              ? "读完，生成藏书票"
              : "下一章 · " + (nextTitle || "第 " + (ordinal + 2) + " 章")
          }
          title={isLastChapter ? "生成藏书票" : nextTitle}
          onClick={isLastChapter ? onFinish : onNext}
        >
          <span className="reader-finis-title">{isLastChapter ? "读完" : "下一章"}</span>
          <Icon name={isLastChapter ? "check" : "arrow-right"} size={20} />
        </button>
      </footer>
    </div>
  );
}

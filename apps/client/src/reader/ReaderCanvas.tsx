import type { ReaderDisplay } from "./ReaderDisplay";
import { ReaderFilament } from "./ReaderHud";
import { typographyVars } from "../lib/typography";
import { buildProgressSnapshot, formatFolio, pageNumbers } from "./book-pages";
import { readingPercent } from "./reading-progress";
import { getFontCustomScale } from "../lib/local-fonts";
import { resolveOpticalFontSize, type ReadingProgressSnapshot } from "@powlshaw/reader-core";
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
  ReaderChapter,
  ReaderParagraph,
  ReaderHighlightMark,
  TranslationDisplayMode,
} from "@/ports/types";
import type {
  ReaderAnnotationBody,
  ReaderInternalTarget,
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
import { projectMarks, sliceParagraphWithMarks } from "./mark-ranges";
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
import { useMarkPaint } from "./MarkColorPicker";
import { hasExplicitLineBreaks, useReadingFocus, type ReadingFocusMode } from "./useReadingFocus";
import { sentenceFrom } from "./last-sentence";
import {
  inlineGroups,
  richChapter,
  type InlineGroup,
  type RichParagraph,
  type TextRange,
} from "./rich-text";
import { publisherMode } from "./publisherStyles";
import {
  resolveChapterTypography,
  type PublisherParagraph,
  type ResolvedFlowGroup,
} from "./typographyResolver";
import { resolveChapterTitleDisplay } from "./chapterTitle";
import { PublisherFontFaces, PublisherCanvas } from "./PublisherFontFaces";
import "./inline-reading.css";

const readerTextStyle = { fontFamily: "var(--ps-reader-font)" } as const;

type CanvasProps = {
  display: ReaderDisplay;
  reader: UnifiedReaderViewProps;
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
  translationMode?: TranslationDisplayMode;
  translationVersion?: number;
  translations?: ReadonlyMap<number, ParagraphTranslationState>;
  onRetryTranslation?: ((paragraphIndex: number) => void) | undefined;
  onVisibleParagraph?: ((paragraphIndex: number) => void) | undefined;
  bookmarked?: boolean;
  onToggleBookmark?: (() => void) | undefined;
  readingCharsPerMinute?: number;
};

function renderInlineSlot(slot: InlineImageSlot, smartGlyph: boolean) {
  if (slot.kind === "glyph") {
    if (smartGlyph && slot.maskUrl) {
      return (
        <span
          key={`slot-${slot.occurrence}`}
          data-ps-skip="true"
          role="img"
          aria-label={slot.alt || "生僻字"}
          className="reader-inline-glyph reader-inline-glyph--masked"
          style={{ "--ps-glyph-mask": `url("${slot.maskUrl}")` } as CSSProperties}
        />
      );
    }
    return (
      <img
        key={`slot-${slot.occurrence}`}
        data-ps-skip="true"
        draggable={false}
        src={slot.url}
        alt={slot.alt || "生僻字"}
        className={`reader-inline-glyph reader-inline-glyph--img${smartGlyph ? " reader-inline-glyph--blend" : ""}`}
      />
    );
  }
  if (slot.kind === "formula") {
    return (
      <img
        key={`slot-${slot.occurrence}`}
        data-ps-skip="true"
        draggable={false}
        src={slot.url}
        alt={slot.alt || "公式"}
        className={`reader-inline-formula${smartGlyph ? " reader-inline-formula--blend" : ""}`}
      />
    );
  }
  return (
    <img
      key={`slot-${slot.occurrence}`}
      data-ps-skip="true"
      draggable={false}
      src={slot.url}
      alt={slot.alt || ""}
      className="reader-inline-image"
    />
  );
}

function injectInlineImages(
  start: number,
  end: number,
  textLength: number,
  sortedSlots: readonly InlineImageSlot[],
  smartGlyph: boolean,
  renderRange: (from: number, to: number) => ReactNode,
): ReactNode {
  if (!sortedSlots.length) return renderRange(start, end);
  const isFinalSegment = end === textLength;
  const nodes: ReactNode[] = [];
  let cursor = start;
  let injected = false;
  for (const slot of sortedSlots) {
    if (slot.offsetUtf16 < start) continue;
    if (isFinalSegment ? slot.offsetUtf16 > end : slot.offsetUtf16 >= end) break;
    injected = true;
    const at = Math.max(cursor, Math.min(end, slot.offsetUtf16));
    if (at > cursor) {
      nodes.push(<Fragment key={`txt-${cursor}-${at}`}>{renderRange(cursor, at)}</Fragment>);
    }
    nodes.push(renderInlineSlot(slot, smartGlyph));
    cursor = at;
  }
  if (!injected) return renderRange(start, end);
  if (cursor < end) {
    nodes.push(<Fragment key={`txt-${cursor}-${end}`}>{renderRange(cursor, end)}</Fragment>);
  }
  return nodes;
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
      const className = [...styleClasses, emphasisClass, piece.cue ? "reader-cue" : ""]
        .join(" ")
        .trim();
      const styled =
        className || piece.publisher || piece.breakBefore ? (
          <span
            key={piece.start}
            className={className}
            style={piece.publisher?.css}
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
  return chapter.paragraphs.some((p) => p.text.trim() || p.imageUrl);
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
    paragraphs.push({ index: 0, id: `${chapter.key}-image`, text: "", imageUrl: chapter.imageUrl });
  }
  return paragraphs;
}

const Paragraph = memo(function Paragraph({
  para,
  publisher,
  headingLevel,
  rich,
  cue,
  marks,
  jumpFocused,
  annotationBodies,
  onSelect,
  onImage,
  onJumpFootnote,
  onNavigateInternal,
  onOpenFootnote,
  bubbleCount,
  onDiscuss,
  smartGlyph,
  translationMode,
  translation,
  onRetryTranslation,
}: Pick<CanvasProps, "onSelect" | "onImage"> & {
  para: ReaderParagraph;
  publisher: PublisherParagraph | undefined;
  headingLevel: number;
  rich: RichParagraph | undefined;
  cue: TextRange | undefined;
  marks: readonly ReaderHighlightMark[];
  jumpFocused: boolean;
  annotationBodies?: Readonly<Record<string, ReaderAnnotationBody>> | undefined;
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
  const sortedInlineSlots = useMemo(() => {
    if (!para.inlineImages?.length) return [] as readonly InlineImageSlot[];
    const maxLen = para.text.length;
    return para.inlineImages
      .filter(
        (s) => Number.isInteger(s.offsetUtf16) && s.offsetUtf16 >= 0 && s.offsetUtf16 <= maxLen,
      )
      .sort((a, b) => a.offsetUtf16 - b.offsetUtf16 || a.occurrence - b.occurrence);
  }, [para.inlineImages, para.text.length]);
  const hidden = para.hasHeimu && !revealed;
  const hasInlineRefs = !hidden && Boolean(para.inlineRefs?.length);
  const dualSegmentation = useMemo(
    () => (hasInlineRefs ? segmentInlineReferences(para.text, para.inlineRefs!) : null),
    [hasInlineRefs, para.inlineRefs, para.text],
  );
  const legacySegmentation = useMemo(
    () =>
      hasInlineRefs
        ? { segments: [], fallback: [] }
        : segmentInlineFootnotes(
            para.text,
            hidden ? [] : verifiedFootnotes(para.text, para.footnotes ?? []),
          ),
    [hasInlineRefs, hidden, para.footnotes, para.text],
  );
  const level = headingLevel || publisher?.headingLevel || 0;
  const isChapterHeading = headingLevel === 1 && publisher?.role === "heading";
  const Line = level ? (`h${Math.min(6, Math.max(1, level))}` as "h1") : "p";
  const image = para.imageUrl;
  const role = publisher?.role;
  const noIndent =
    hasExplicitLineBreaks(para) ||
    Boolean(role && role !== "body") ||
    Boolean(para.isCaption || rich?.caption || rich?.epigraph);
  let sliceIndex = 0;
  const renderSliceText = (start: number, end: number, text: ReactNode) => {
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
  const fallbackNotes: InlineFootnote[] = [];
  const fallbackNavs: import("@powlshaw/contracts").ReaderNavigationRef[] = [];
  if (dualSegmentation) {
    for (const ref of dualSegmentation.fallback) {
      if (ref.channel === "annotation") {
        const body = annotationBodies?.[ref.definitionId];
        if (body) fallbackNotes.push(annotationNote(ref, body));
      } else {
        fallbackNavs.push(ref);
      }
    }
  } else {
    fallbackNotes.push(...legacySegmentation.fallback);
  }
  const sourceContent = hidden
    ? para.text
    : dualSegmentation
      ? dualSegmentation.segments.map(({ start, end, annotations, navigation }) => {
          const resolvedNotes: InlineFootnote[] = [];
          for (const ref of annotations) {
            const body = annotationBodies?.[ref.definitionId];
            if (body) resolvedNotes.push(annotationNote(ref, body));
          }
          const primaryNote = resolvedNotes[0];
          const primaryNav = !primaryNote ? navigation[0] : undefined;
          const textCue = primaryNote && isNoteMarker(primaryNote) ? undefined : cue;
          const renderTextChunk = (from: number, to: number) =>
            !rich && !textCue && !publisher && slices.length === 1
              ? renderSliceText(from, to, para.text.slice(from, to))
              : renderInlineText(
                  para.text,
                  inlineGroups(from, to, rich, textCue, slices, publisher),
                  renderSliceText,
                );
          const parts = injectInlineImages(
            start,
            end,
            para.text.length,
            sortedInlineSlots,
            smartGlyph,
            renderTextChunk,
          );
          if (primaryNote) {
            const existing = anchored.get(primaryNote.id);
            if (!existing) {
              anchored.set(primaryNote.id, { primary: primaryNote, group: [...resolvedNotes] });
            } else {
              for (const item of resolvedNotes) {
                if (!existing.group.some((n) => n.id === item.id)) existing.group.push(item);
              }
            }
            return (
              <label
                key={start}
                htmlFor={`${noteId}-${primaryNote.id}`}
                className="inline-note-anchor"
                data-inline-ref-id={primaryNote.id}
                onPointerDown={(event) => event.stopPropagation()}
                onPointerUp={(event) => event.stopPropagation()}
                onMouseDown={(event) => event.stopPropagation()}
                data-note-marker={isNoteMarker(primaryNote) || undefined}
                data-reader-interactive="true"
                ref={(node) => {
                  if (node) anchors.set(primaryNote.id, node);
                  else anchors.delete(primaryNote.id);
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
                    [{ element: event.currentTarget, refId: primaryNote.id }],
                    event.clientX,
                    event.clientY,
                  );
                }}
              >
                {parts}
              </label>
            );
          }
          if (primaryNav) {
            return (
              <button
                key={start}
                type="button"
                className="reader-internal-link"
                data-inline-ref-id={primaryNav.id}
                data-kind={primaryNav.kind}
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
                  onNavigateInternal?.(primaryNav.target, primaryNav.kind);
                }}
              >
                {parts}
              </button>
            );
          }
          return parts;
        })
      : legacySegmentation.segments.map(({ start, end, notes }) => {
          const note = notes[0];
          const textCue = note && isNoteMarker(note) ? undefined : cue;
          const renderTextChunk = (from: number, to: number) =>
            !rich && !textCue && !publisher && slices.length === 1
              ? renderSliceText(from, to, para.text.slice(from, to))
              : renderInlineText(
                  para.text,
                  inlineGroups(from, to, rich, textCue, slices, publisher),
                  renderSliceText,
                );
          const parts = injectInlineImages(
            start,
            end,
            para.text.length,
            sortedInlineSlots,
            smartGlyph,
            renderTextChunk,
          );
          if (!note) return parts;
          if (!anchored.has(note.id)) {
            anchored.set(note.id, { primary: note, group: [...notes] });
          }
          return (
            <label
              key={start}
              htmlFor={`${noteId}-${note.id}`}
              className="inline-note-anchor"
              data-inline-ref-id={note.id}
              onPointerDown={(event) => event.stopPropagation()}
              onPointerUp={(event) => event.stopPropagation()}
              onMouseDown={(event) => event.stopPropagation()}
              data-note-marker={isNoteMarker(note) || undefined}
              data-reader-interactive="true"
              ref={(node) => {
                if (node) anchors.set(note.id, node);
                else anchors.delete(note.id);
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
                  [{ element: event.currentTarget, refId: note.id }],
                  event.clientX,
                  event.clientY,
                );
              }}
            >
              {parts}
            </label>
          );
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
      data-role={role}
      data-heading-level={level || undefined}
      data-list-depth={publisher?.listDepth}
      data-special={publisher?.special || undefined}
      data-publisher={publisher && !publisher.semanticOnly ? "true" : undefined}
      data-publisher-vertical={publisher?.line.writingMode === "vertical-rl" || undefined}
      data-jump-focus={jumpFocused || undefined}
      data-no-indent={noIndent || undefined}
      data-poetry={role === "verse" || role === "stanza" || undefined}
      data-quoted={role === "quote" || undefined}
      data-caption={role === "caption" || para.isCaption || rich?.caption || undefined}
      data-epigraph={role === "epigraph" || undefined}
    >
      {image && (
        <button
          type="button"
          className="reader-figure"
          data-reader-image="illustration"
          aria-label={para.imageAlt || "查看插图"}
          onClick={(event) => {
            event.currentTarget.focus({ preventScroll: true });
            onImage(image, para.imageAlt ?? "");
          }}
        >
          <img
            draggable={false}
            src={image}
            alt={para.imageAlt ?? ""}
            width={para.imageWidth ?? undefined}
            height={para.imageHeight ?? undefined}
          />
        </button>
      )}
      <Line
        style={publisher?.line ?? readerTextStyle}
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
              onJump={onJumpFootnote}
              onOpen={onOpenFootnote}
            />
          ))}
        {!hidden &&
          fallbackNavs.map((nav) => (
            <button
              key={nav.id}
              type="button"
              className="reader-internal-link"
              data-inline-ref-id={nav.id}
              data-kind={nav.kind}
              data-ps-skip="true"
              data-reader-interactive="true"
              onPointerDown={(event) => event.stopPropagation()}
              onPointerUp={(event) => event.stopPropagation()}
              onMouseDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                onNavigateInternal?.(nav.target, nav.kind);
              }}
            >
              {nav.anchor.label}
            </button>
          ))}
        {!hidden &&
          fallbackNotes.map((note) => (
            <InlineNote
              key={note.id}
              triggerId={`${noteId}-${note.id}`}
              note={note}
              onJump={onJumpFootnote}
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
    if (!matchingRanges.length || textNode.parentElement?.closest("[data-note-marker]")) continue;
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
    if (piece.closest("[data-note-marker],rt,.ps-heimu")) continue;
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
  translationMode,
  translationVersion = 0,
  translations,
  onRetryTranslation,
  onVisibleParagraph,
  bookmarked,
  onToggleBookmark,
}: CanvasProps & { fontSize: number }) {
  const { prefs, book, chapters } = reader;
  const chapter = useMemo(() => withDisplayParagraphs(sourceChapter), [sourceChapter]);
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
  const effectiveFontSize = resolved.usesPublisherBaseFont ? prefs.fontSizePx : fontSize;
  const bodyFont = resolved.usesPublisherBaseFont ? "var(--font-body-serif)" : activeFont.cssFamily;
  const fontFamily =
    prefs.writingDirection === "vertical-rl" ? `"PS Vertical Punct", ${bodyFont}` : bodyFont;
  const standalone = isStandaloneImage(chapter);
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
        const headingLevel =
          titleDecision.display === "existing_heading" &&
          titleDecision.headingParagraphIndex === para.index
            ? titleDecision.headingLevel
            : 0;
        return (
          <Paragraph
            key={para.id}
            para={para}
            publisher={blocks.get(para.index)}
            headingLevel={headingLevel}
            rich={rich?.get(para.index)}
            cue={
              cue?.body === chapter.paragraphs && cue.index === para.index ? cue.range : undefined
            }
            marks={grouped.get(para.index) ?? noMarks}
            jumpFocused={jumpFocus === para.index}
            annotationBodies={chapter.annotationBodies}
            onSelect={onSelect}
            onImage={onImage}
            onDiscuss={onDiscuss}
            bubbleCount={bubbleCountsByParagraph.get(para.index) ?? 0}
            onJumpFootnote={onJumpFootnote}
            onNavigateInternal={onNavigateInternal}
            onOpenFootnote={onOpenFootnote}
            smartGlyph={smartGlyph}
            translationMode={activeTranslationMode}
            translation={translations?.get(para.index)}
            onRetryTranslation={onRetryTranslation}
          />
        );
      }),
    [
      chapter.paragraphs,
      chapter.annotationBodies,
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
        nodes.push(
          <div
            key={`group-${group.id}`}
            className="reader-flow-group"
            data-kind={group.kind}
            data-rule={group.rule}
            style={group.style}
          >
            {renderRange(group.start, group.endExclusive, group.id)}
          </div>,
        );
        cursor = group.endExclusive;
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
          </article>
        </div>
      </div>
      {presentation && (
        <PublisherFontFaces
          fonts={presentation.fonts}
          cursive={presentation.cursive}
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

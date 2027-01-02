import { useReaderDisplay, useReaderIdle } from "./ReaderDisplay";
import { useBookTranslation } from "./useBookTranslation";
import { ReaderTranslationSheet } from "./ReaderTranslationSheet";
import { resolveFontAlias, sampleSentence, useReaderFont } from "../lib/local-fonts";
import { useReaderChrome, type ReaderChrome, type ReaderChromeController } from "./useReaderChrome";
import { useLocalChoice } from "@/lib/use-local-choice";
import {
  Component,
  lazy,
  Suspense,
  use,
  useCallback,
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ComponentProps,
  type ContextType,
  type ReactNode,
} from "react";
import { Stamp } from "@/components/primitives";
import { ConfirmDialog, useConfirmIntent } from "@/components/ConfirmDialog";
import {
  createNoteEdits,
  NoteEditsContext,
  type NoteEditsConfirmation,
  type NoteEditsStore,
} from "./noteEdits";
import { useBackHandler } from "@/ports/client-port";
import {
  getReadingSurfaceCssVars,
  READING_FONT_PRESETS,
  resolveReadingPaperPalette,
  type InterfacePaper,
} from "@/lib/v3-tokens";
import { readingPoint } from "./reading-progress";
import { isGraphemeBoundary, type ReadingProgressSnapshot } from "@powlshaw/reader-core";
import { validChapter, type BookWindow, type ChapterRequest } from "./book-window";
import { useReaderOverlayLock } from "./ReaderOverlayHost";
import {
  resolveNoteOriginal,
  type NoteNavigationResult,
  type NoteReturnPoint,
} from "./noteHistory";
import type { EndnoteListProps } from "./EndnoteList";
import { getNoteContent, printedLabel } from "./noteContent";
import type {
  CustomReadingFont,
  FontBatchImportResult,
  ReadingProgress,
  BookmarkInput,
} from "@/ports/types";
import type {
  BookTypographyOverride,
  BookTypographyPatch,
  CoReadingBubbleInput,
  CoReadingBubbleItem,
  ReaderBookmark,
  ReaderChapter,
  ReaderHighlightMark,
  ReaderTypographyPrefs,
  SearchHit,
  ShelfBook,
  TxtEncoding,
} from "@/ports/types";
import { hasReadableContent, ReaderCanvas, withDisplayParagraphs } from "./ReaderCanvas";
import { InlineNoteBody, openInlineNoteGroup, type InlineFootnote } from "./InlineNote";
import {
  activateReaderPreview,
  bindPreviewDismissal,
  chapterNavigation,
  previewChapter,
  previewTargetHidden,
  readerIndexEntries,
  selectIndexPages,
  type PreviewIndexEntry as IndexEntry,
  type ReaderPreviewScope,
} from "./rich-text";
import { resolveReaderTitle } from "./readerTitles";
import { NoteCandidatePicker, NoteDialog } from "./NoteCandidatePicker";
import { resolveInlineHit, type InlineCandidate } from "./inlineHitTest";
import type {
  ReaderAnnotationBody,
  ReaderCatalog,
  ReaderIndexPageRef,
  ReaderInlineReference,
  ReaderInlineTargetCandidate,
  ReaderInternalTarget,
  ReaderNavigationKind,
  ReaderTocTarget,
} from "@powlshaw/contracts";
import { createWheelTurnState, handleNormalizedWheelTurn } from "./wheelTurn";
import { ReadingPaletteContext } from "./MarkColorPicker";
import { focusModes } from "./useReadingFocus";
import { ReaderComicView, useComicLayout, type ComicDirection } from "./ReaderComicView";
import { WarmDrawer } from "@/components/primitives";
import {
  bookmarkAtPosition,
  excerptPrefix,
  hudQuote,
  ReaderHud,
  readerTitleContextAt,
  ReaderReturnChip,
  watchReturnHint,
  afterPageTurn,
  type ReturnHint,
  ReadingRestBanner,
  type ReaderDrawerKind,
} from "./ReaderHud";
import { useReadingRestClock, type ReadingRestMinutes } from "./readingClock";
import {
  buildReaderNoteLocation,
  retainReadingAnchor,
  resolveLocation,
  type ReaderLocation,
} from "./readerAnchor";
import { readerSpansRevealed } from "./mark-ranges";
import { useCanPinReaderPane } from "./PinnedReaderPane";
import type { TypographyPage } from "./ReaderTypographyDrawer";
import type { BubbleDraft, PinnablePanel, SidePanel } from "./ReaderSideDrawers";
import {
  ReaderNoteEditor,
  ReaderSelection,
  paragraphIndexFor,
  quoteIsVisible,
  readerExcerptProps,
  useReaderSelectionMenu,
  type PendingSelectionState,
  type ReaderExcerptTarget,
  type NoteTarget,
} from "./ReaderSelection";
import type { SharePost, ShareRequest, ShareResult, ShareTicket } from "./readerShare";
import {
  useReaderInputs,
  useReadingProgress,
  useTurnQueue,
  type ReaderPosition,
  type ReaderSyncNotice,
  type ReaderViewport,
} from "./ReaderNavigation";
import "./reader.css";

// Built-in fonts need no drawer code. Custom font faces and the drawer share
// one stable import promise so a suspended render can retry without refetching.
let typographyModule: Promise<typeof import("./ReaderTypographyDrawer")> | undefined;
const loadTypography = () => {
  const pending = (typographyModule ??= import("./ReaderTypographyDrawer"));
  void pending.catch(() => {
    if (typographyModule === pending) typographyModule = undefined;
  });
  return pending;
};
const DictionaryManagerPanel = lazy(() =>
  import("../features/profile/DictionaryManagerPanel").then((m) => ({
    default: m.DictionaryManagerPanel,
  })),
);
const TranslationSettingsPanel = lazy(() =>
  import("../features/profile/TranslationSettingsPanel").then((m) => ({
    default: m.TranslationSettingsPanel,
  })),
);
const ReaderTypographyDrawer = lazy(async () => ({
  default: (await loadTypography()).ReaderTypographyDrawer,
}));
const ReaderShareComposer = lazy(() =>
  import("./ReaderShareComposer").then((m) => ({ default: m.ReaderShareComposer })),
);

let sideDrawersModule: Promise<typeof import("./ReaderSideDrawers")> | undefined;
const loadSideDrawers = () => {
  const pending = (sideDrawersModule ??= import("./ReaderSideDrawers"));
  void pending.catch(() => {
    if (sideDrawersModule === pending) sideDrawersModule = undefined;
  });
  return pending;
};
const ReaderSideDrawers = lazy(async () => {
  const { ReaderSideDrawers: Drawers, BubbleDraftContext } = await loadSideDrawers();
  type Props = ComponentProps<typeof Drawers> & {
    drafts?: ContextType<typeof BubbleDraftContext>;
    editsRef: { current: NoteEditsStore };
  };
  function SideDrawers({ drafts, editsRef, ...props }: Props) {
    return (
      <BubbleDraftContext value={drafts ?? null}>
        <Drawers {...props} noteEdits={editsRef.current} />
      </BubbleDraftContext>
    );
  }
  return { default: SideDrawers };
});
const loading = (
  <div role="status" className="reader-loading">
    正在打开…
  </div>
);

const ExcerptCardModal = lazy(() =>
  import("./ExcerptAndLightbox").then((module) => ({ default: module.ExcerptCardModal })),
);
const FinisBookplateModal = lazy(() =>
  import("./ExcerptAndLightbox").then((module) => ({ default: module.FinisBookplateModal })),
);
const ImageLightbox = lazy(() =>
  import("./ExcerptAndLightbox").then((module) => ({ default: module.ImageLightbox })),
);

type LeaveAction = (next: () => void, current: () => boolean) => void;
type NavigationResult = { accepted: true; ticket: number } | { accepted: false };

export interface UnifiedReaderViewProps {
  readonly leaveAction?: import("react").Ref<LeaveAction>;
  readonly readerSyncNotice?: ReaderSyncNotice | null;
  readonly onRemoveCustomFonts?: (ids: readonly string[]) => Promise<void>;
  readonly displayAction?: import("react").Ref<() => void>;
  readonly book: ShelfBook;
  /** Logical entries may share a spine item. Window loads always use chapters. */
  readonly logicalToc?: ReaderCatalog;
  readonly chapters: readonly ReaderChapter[];
  readonly getPreviewWindow?: ReaderPreviewScope["getPreviewWindow"];
  readonly marks: readonly ReaderHighlightMark[];
  readonly bookmarks: readonly ReaderBookmark[];
  readonly coReadingBubbles: readonly CoReadingBubbleItem[];
  readonly initialChapterIndex?: number;
  readonly initialLocation?: (ReaderLocation & { readonly key?: number }) | null;
  readonly jumpRequest?: (ReaderLocation & { readonly nonce: number }) | null;
  readonly publisherEdits?: ReaderTypographyPrefs["typographyV2"];
  readonly globalPrefs?: ReaderTypographyPrefs;
  readonly publisherStatus?: ReaderChapter["publisherStatus"];
  readonly onResetBookTypography?: () => void;
  readonly bookTypographyOverride?: BookTypographyOverride | null;
  readonly onUpdateBookTypography?: (patch: BookTypographyPatch | null) => Promise<void> | void;
  readonly bookTypographyError?: string | null;
  readonly onReselectOriginal?: () => Promise<void>;
  readonly onActiveBookId?: (bookId: string) => void;
  readonly onDrawerBlockingChange?: (blocked: boolean) => void;
  readonly onSelectionMenuSuppressed?: import("@/ports/client-port").ClientPort["setSelectionMenuSuppressed"];
  readonly initialParagraphIndex?: number;
  readonly onLoadChapter?: (request: ChapterRequest) => Promise<ReaderChapter | undefined>;
  readonly onLoadAnnotationBody?: BookWindow["loadAnnotationBody"];
  readonly onLoadChapterEndnotes?: BookWindow["loadChapterEndnotes"];
  readonly onReparse?: () => Promise<void>;
  readonly onChapterChange?: (chapterIndex: number) => void;
  readonly onSavePng?: (
    filename: string,
    base64Png: string,
  ) => Promise<boolean | { saved: boolean; path?: string }>;
  readonly onSharePng?: (
    filename: string,
    base64Png: string,
  ) => Promise<{ readonly shared: boolean }>;
  readonly onCopyPng?: (
    filename: string,
    base64Png: string,
  ) => Promise<{ readonly copied: boolean }>;
  readonly customFonts?: readonly CustomReadingFont[];
  readonly onImportCustomFont?: () => Promise<FontBatchImportResult | void>;
  readonly onImportCustomFontFiles?: (files: readonly File[]) => Promise<FontBatchImportResult>;
  readonly onImportCustomFontFile?: (file: File) => Promise<void>;
  readonly onRemoveCustomFont?: (id: string) => Promise<void>;
  readonly onReloadWithEncoding?: (encoding: TxtEncoding) => Promise<void>;
  readonly onWithdrawBubble?: (bubbleId: string) => Promise<void>;
  readonly retainChapterAnchor?: import("react").Ref<(index: number) => void>;
  readonly isDark: boolean;
  readonly interfacePaper?: InterfacePaper;
  readonly isLoggedIn: boolean;
  readonly prefs: ReaderTypographyPrefs;
  readonly onToggleDark: () => void;
  readonly onUpdatePrefs: (patch: Partial<ReaderTypographyPrefs>) => void;
  readonly onToggleHideAnnotations: (hide: boolean) => void;
  readonly onSaveProgress: (params: ReadingProgress) => void;
  readonly onUpsertMark: (
    mark: Omit<ReaderHighlightMark, "createdAt" | "updatedAt">,
  ) => Promise<ReaderHighlightMark>;
  readonly onDeleteMark: (markId: string, partition?: "personal" | "account") => Promise<void>;
  readonly onToggleBookmark: (input: BookmarkInput) => Promise<boolean>;
  readonly onSearchBook: (query: string) => Promise<readonly SearchHit[]>;
  readonly onOpenSystemLookup?: (term: string) => Promise<boolean>;
  readonly onUpdateBookMemo: (memo: string) => Promise<void>;
  readonly onCreateCoReadingBubble: (input: Omit<CoReadingBubbleInput, "bookId">) => Promise<void>;
  readonly onReplyCoReadingBubble: (bubbleId: string, body: string) => Promise<void>;
  readonly onToggleBubbleLike: (bubbleId: string) => Promise<void>;
  readonly onShareExcerptToCircle: (quote: string, chapterTitle: string) => void;
  readonly onSendExcerptToSalon?: (quote: string) => void;
  readonly share?: ShareTicket | null;
  readonly onRequestShare?: (request: ShareRequest) => boolean;
  readonly onDismissShare?: (expected: ShareTicket) => void;
  readonly onPublishShare?: (expected: ShareTicket, post: SharePost) => Promise<ShareResult>;
  readonly shareOffline?: boolean;
  readonly chromeController: ReaderChromeController;
  readonly chrome?: ReaderChrome;
  readonly onNotify: (message: string, tone?: "neutral" | "success" | "error") => void;
  readonly onClose: () => void;
}

class ReaderPanelErrorBoundary extends Component<
  { children: ReactNode; onClose: () => void },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="space-y-3 py-4 text-center">
        <p role="alert" className="ps-ui-label text-[14px] text-[var(--ink-primary)]">
          面板加载失败
        </p>
        <button type="button" className="reader-action" onClick={this.props.onClose}>
          关闭
        </button>
      </div>
    );
  }
}

class ReaderErrorBoundary extends Component<
  { children: ReactNode; onClose: () => void },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="ps-reader-root fixed inset-0 z-40 grid place-items-center overflow-auto bg-[var(--bg-page)] p-6 text-center text-[var(--ink-primary)]">
        <div className="reader-float p-6">
          <div role="alert">
            <h1 className="ps-display-title mb-4 text-xl">本书页面渲染异常</h1>
          </div>
          <div className="flex flex-wrap justify-center gap-3">
            <button
              type="button"
              className="reader-action"
              onClick={() => this.setState({ failed: false })}
            >
              重试
            </button>
            <button type="button" className="reader-action" onClick={this.props.onClose}>
              返回书架
            </button>
          </div>
        </div>
      </div>
    );
  }
}

function OpeningPaper({ prefs, isDark, interfacePaper }: UnifiedReaderViewProps) {
  const palette = resolveReadingPaperPalette({
    isDark,
    dayPaper: prefs.dayPaper,
    nightPaper: prefs.nightPaper,
    extraDim: isDark ? prefs.extraDim : 0,
    ...(interfacePaper && { interfacePaper }),
  });
  return (
    <div
      data-reading-surface="true"
      className="ps-reader-root fixed inset-0 z-40 overflow-hidden"
      style={getReadingSurfaceCssVars(palette) as CSSProperties}
    >
      <span role="status" className="sr-only">
        正在打开…
      </span>
    </div>
  );
}

export function UnifiedReaderView(props: UnifiedReaderViewProps) {
  const { book, onClose } = props;
  if (book.coReadingTakenDown)
    return (
      <div className="fixed inset-0 z-50 grid place-items-center bg-[var(--bg-page)] p-6 text-center text-[var(--ink-primary)]">
        <div className="ps-card max-w-[420px] p-7">
          <Stamp tone="vermilion">版权下架通知</Stamp>
          <h1 className="ps-display-title my-4 text-xl">《{book.title}》已停止阅读服务</h1>
          <p>因版权方要求，本书已下架。你写下的文字笔记仍可在「我的 → 全部笔记」中查看。</p>
          <button type="button" className="reader-action mt-4" onClick={onClose}>
            返回书架
          </button>
        </div>
      </div>
    );
  if (!props.chapters.length)
    return (
      <div className="fixed inset-0 z-40 grid place-content-center bg-[var(--bg-sheet)] text-center">
        <p>暂无可阅读的章节</p>
        <button className="reader-action" type="button" onClick={onClose}>
          返回书架
        </button>
      </div>
    );
  return (
    <ReaderErrorBoundary key={book.id} onClose={onClose}>
      <Suspense fallback={<OpeningPaper {...props} />}>
        <ReaderSession
          key={JSON.stringify([props.isLoggedIn, props.initialLocation?.key])}
          reader={props}
        />
      </Suspense>
    </ReaderErrorBoundary>
  );
}

const COMIC_DIRECTIONS = ["rtl", "ltr", "strip"] as const;
const RESUME_CUE = ["on", "off"] as const;

type Overlay =
  | SidePanel
  | "typography"
  | "finis"
  | {
      src: string;
      alt: string;
      initialScale?: number;
      trigger?: HTMLElement | null;
      gesture?: import("./ReaderNavigation").ImagePinch;
    }
  | { excerpt: ReaderExcerptTarget; useSavedQuote?: boolean };
const emptyPages: readonly ReaderChapter[] = [];

// Keep drafts above the transient drawer tree without rerendering the book on each keystroke.
function BubbleDraftSession({
  panel,
  ...props
}: Omit<ComponentProps<typeof ReaderSideDrawers>, "panel"> & { panel: PinnablePanel | null }) {
  const state = useState<ReadonlyMap<string, BubbleDraft>>(() => new Map());
  return panel ? (
    <Suspense fallback={loading}>
      <ReaderSideDrawers {...props} panel={panel} drafts={state} />
    </Suspense>
  ) : null;
}

type PreviewReference = {
  readonly channel: string;
  readonly kind: string;
  readonly target?: ReaderInternalTarget;
  readonly definitionId?: string;
  readonly anchor?: { readonly label: string };
  readonly id?: string;
  readonly printedPageLabel?: string;
  readonly candidates?: readonly ReaderInlineTargetCandidate[];
  readonly hasHeimu?: boolean;
};

function matchingIndexEntries(
  chapter: ReaderChapter,
  paragraph: ReaderChapter["paragraphs"][number] | undefined,
  row: HTMLElement | null,
) {
  return readerIndexEntries(
    "indexEntries" in chapter ? chapter.indexEntries : undefined,
    paragraph,
    row?.dataset.indexEntryId || row?.dataset.indexEntry,
    row?.dataset.indexTerm || row?.querySelector("[data-index-term]")?.textContent || undefined,
  );
}

function isTocKind(kind: string) {
  return kind === "toc" || kind === "chapter_nav" || kind === "nav";
}

function tocLocation(
  target: ReaderTocTarget | null | undefined,
  chapters: readonly ReaderChapter[],
): ReaderLocation | undefined {
  if (!target?.chapterKey) return;
  const { chapterKey, chapterIndex, paragraphIndex, startUtf16 = 0 } = target;
  const chapter = chapters.find((item) => item.index === chapterIndex && item.key === chapterKey);
  if (!chapter || chapter.windowInvalidated?.aborted) return;
  if (paragraphIndex === undefined) return { chapterKey, chapterIndex };
  if (
    !Number.isSafeInteger(paragraphIndex) ||
    paragraphIndex < 0 ||
    !Number.isSafeInteger(startUtf16) ||
    startUtf16 < 0
  )
    return;
  // A deferred entry has no paragraphs yet. Resolve against the hydrated body in navigate.
  return { chapterKey, chapterIndex, paragraphIndex, startUtf16 };
}

function referenceLocation(
  reference: PreviewReference,
  chapters: readonly ReaderChapter[],
): ReaderLocation | undefined {
  const { channel, target } = reference;
  if (channel !== "navigation" || !target) return;
  switch (target.type) {
    case "chapter":
    case "text":
      break;
    case "auxiliary":
    case "image":
    default:
      return;
  }
  const chapter = chapters.find(
    (item) => item.index === target.chapterIndex && item.key === target.chapterKey,
  );
  if (!chapter || !chapterNavigation(reference, chapter)) return;
  if (target.type === "text" && !chapter.deferred && chapter.paragraphs.length) {
    const line = paragraphIndexFor(chapter).get(target.paragraphIndex);
    if (!line || target.startUtf16 > line.text.length) return;
  }
  return tocLocation(target, [chapter]);
}

type ReferencePreview = {
  chapter: ReaderChapter;
  reference: PreviewReference;
  definition: ReaderAnnotationBody | undefined;
  indexEntries: readonly IndexEntry[];
  trigger: HTMLElement | null;
};

function previewDefinition(chapter: ReaderChapter, id: string | undefined) {
  const bodies = chapter.annotationBodies;
  return id && bodies && Object.hasOwn(bodies, id) ? bodies[id] : undefined;
}

type PreviewChoice = {
  label: string;
  target: ReaderInternalTarget | undefined;
  definition: ReaderAnnotationBody | undefined;
  excerpt?: string;
  concealed: boolean;
};

function previewChoices({ chapter, reference, indexEntries, definition }: ReferencePreview) {
  const choices: PreviewChoice[] = [];
  const rawLabel = reference.printedPageLabel ?? reference.anchor?.label;
  const label = typeof rawLabel === "string" ? rawLabel.trim() : "";
  const selected = selectIndexPages(indexEntries, label, reference.definitionId);
  const single = selected.length <= 1;
  const hidden = !!(
    reference.hasHeimu ||
    definition?.hasHeimu ||
    indexEntries.some((entry) => entry.hasHeimu || entry.term.includes("[黑幕]"))
  );
  const related = indexEntries.flatMap((entry) => entry.seeAlso ?? []);
  for (const page of selected.length ? selected : [undefined]) {
    const body =
      previewDefinition(chapter, page?.definitionId) ?? (single ? definition : undefined);
    const printed = page?.printedPageLabel ?? label;
    const concealed =
      hidden ||
      !!page?.hasHeimu ||
      !!body?.hasHeimu ||
      printed.includes("[黑幕]") ||
      !!body?.body?.includes("[黑幕]");
    const candidates =
      page?.candidates ?? (single ? reference.candidates : undefined) ?? body?.candidates;
    const before = choices.length;
    if (page?.previewKind !== "unavailable" && Array.isArray(candidates)) {
      for (const candidate of candidates) {
        if (!candidate?.target || typeof candidate.target !== "object") continue;
        const name = candidate.label || candidate.printedPageLabel;
        choices.push({
          label: typeof name === "string" ? name : printed,
          target: candidate.previewKind === "unavailable" ? undefined : candidate.target,
          definition: { ...candidate, body: candidate.body ?? "" },
          ...(!candidate.body && candidate.excerpt && { excerpt: candidate.excerpt }),
          concealed: concealed || !!candidate.hasHeimu || !!candidate.body?.includes("[黑幕]"),
        });
      }
    }
    if (choices.length === before) {
      const unavailable = page?.previewKind === "unavailable";
      const excerpt =
        page?.excerpt || (!page && related.length ? "另见 " + related.join("、") : "");
      choices.push({
        label: printed,
        target: unavailable
          ? undefined
          : (page?.target ?? (single ? reference.target : undefined) ?? body?.target),
        definition: body,
        ...(!unavailable && excerpt && { excerpt }),
        concealed,
      });
    }
  }
  return choices;
}

type TextTarget = Extract<ReaderInternalTarget, { type: "text" }>;
type OriginalJump = {
  target: Parameters<EndnoteListProps["onJump"]>[0];
  refId?: string | undefined;
  from?: NoteReturnPoint;
  settle?: (result: NoteNavigationResult) => void;
};
type ReturnPosition = ReaderPosition & { focusRef?: string; endnote?: NoteReturnPoint };

function needsOriginalText(definition?: ReaderAnnotationBody) {
  if (!definition) return true;
  const content = getNoteContent(definition);
  return content.missing || content.truncated || content.completeness === "partial";
}

// An EPUB anchor is only evidence for its own range. Never search a nearby
// paragraph or silently degrade a broken backlink to the start of a chapter.
function originalText(chapter: ReaderChapter, target: TextTarget) {
  if (
    chapter.deferred ||
    chapter.windowInvalidated?.aborted ||
    chapter.key !== target.chapterKey ||
    chapter.index !== target.chapterIndex
  )
    return;
  const matches = chapter.paragraphs.filter((item) => item.index === target.paragraphIndex);
  const line = matches[0];
  if (!line || matches.length !== 1) return;
  const { startUtf16: start, exact } = target;
  const end = target.endUtf16 ?? (exact ? start + exact.length : line.text.length);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end <= start ||
    end > line.text.length ||
    !isGraphemeBoundary(line.text, start) ||
    !isGraphemeBoundary(line.text, end)
  )
    return;
  const text = line.text.slice(start, end);
  if (exact !== undefined && text !== exact) return;
  return { text, hidden: line.hasHeimu || line.text.includes("[黑幕]") };
}

function usePreviewChapter(
  source: ReaderChapter,
  choice: PreviewChoice,
  chapters: readonly ReaderChapter[],
  load: UnifiedReaderViewProps["onLoadChapter"],
) {
  const { target, definition, excerpt } = choice;
  const resident = target && previewChapter(chapters, target);
  const requested =
    target &&
    (target.type === "image" ||
      (target.type === "text" && !excerpt && needsOriginalText(definition))) &&
    !resident &&
    load &&
    chapters.some(
      (ch) => ch.deferred && ch.key === target.chapterKey && ch.index === target.chapterIndex,
    )
      ? target
      : undefined;
  const [result, setResult] = useState<{
    target: ReaderInternalTarget;
    chapter: ReaderChapter | undefined;
  }>();
  const [attempt, retry] = useState(0);
  // The shell recreates onLoadChapter on every render. An unrelated progress
  // update must not restart the read or discard the user's selected candidate.
  const read = useEffectEvent((request: ChapterRequest) => load?.(request));
  useLayoutEffect(() => {
    if (!requested || source.windowInvalidated?.aborted) return;
    const controller = new AbortController();
    const { signal } = controller;
    const finish = (chapter?: ReaderChapter) => {
      if (signal.aborted || source.windowInvalidated?.aborted) return;
      const live = chapter && previewChapter([chapter], requested);
      setResult({ target: requested, chapter: live && withDisplayParagraphs(live) });
    };
    const timer = window.setTimeout(() => {
      finish();
      controller.abort();
    }, 30000);
    void Promise.resolve()
      .then(() =>
        signal.aborted ? undefined : read({ from: source.index, preview: requested, signal }),
      )
      .then(finish, () => finish())
      .finally(() => window.clearTimeout(timer));
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [source, requested, attempt]);
  const completed = requested && result?.target === requested ? result : undefined;
  return {
    chapter: resident ?? completed?.chapter,
    loading: !!requested && !completed,
    failed: !!completed && !completed.chapter,
    retry: () => {
      setResult(undefined);
      retry((value) => value + 1);
    },
  };
}

function inlinePreview(chapter: ReaderChapter, element: HTMLElement): ReferencePreview | undefined {
  const control = element.closest<HTMLElement>("[data-inline-ref-id]");
  const row = element.closest<HTMLElement>(
    '[data-index-entry-id], [data-index-entry], [data-index-row], [data-role="index"], ' +
      '[data-role="index-entry"], [data-role="index_entry"], .reader-index-row, ' +
      ".reader-index-entry, .index-entry",
  );
  const line =
    element.closest<HTMLElement>("[data-para-index]") ??
    element.closest(".reader-paragraph")?.querySelector<HTMLElement>("[data-para-index]");
  if (!line && !row && !control) return;
  if (element.closest('.ps-heimu[data-revealed="false"], .reader-orig-hidden, [inert]')) return;
  const paragraph = line
    ? paragraphIndexFor(chapter).get(Number(line.dataset.paraIndex))
    : undefined;
  const refs: readonly ReaderInlineReference[] = paragraph?.inlineRefs ?? [];
  const reference = refs.find((ref) => ref.id === control?.dataset.inlineRefId);
  if (reference?.channel === "navigation" && isTocKind(reference.kind)) return;

  const definition = previewDefinition(
    chapter,
    reference?.channel === "annotation" ? reference.definitionId : reference?.id,
  );
  const pages = refs.filter((ref) => {
    if (ref.channel === "annotation")
      return (
        ref.kind === "index" ||
        ref.originalKind === "index_reference" ||
        ref.originalKind === "page_reference"
      );
    return ref.kind === "index_reference" || ref.kind === "page_reference";
  });
  const target = reference?.target ?? definition?.target;
  // Let the shared dialog own text notes, including printed index labels.
  // Its definition read and reparse action must not be intercepted by a chapter preview.
  if (target?.type !== "image" && control?.matches(".inline-note-anchor, .inline-note-trigger"))
    return;
  const backlink = reference?.channel === "navigation" && reference.kind === "backlink";
  const entries =
    reference && target?.type === "image" && !pages.includes(reference)
      ? []
      : matchingIndexEntries(chapter, paragraph, row);
  const indexRow =
    !!row ||
    !!entries.length ||
    pages.some(
      (ref) =>
        ref.kind === "index" ||
        ref.kind === "index_reference" ||
        (ref.channel === "annotation" && ref.originalKind === "index_reference"),
    );
  const page = element.closest<HTMLElement>(
    "[data-index-page], [data-page-ref], [data-page-range], .index-page-ref, .reader-page-ref",
  );
  // Ordinary notes (including unresolved ones) already have native controls
  // and a recovery path in ReaderCanvas. Do not split overlapping note groups.
  if (reference) {
    if (
      target?.type !== "image" &&
      !backlink &&
      !pages.includes(reference) &&
      !(indexRow && reference.channel === "navigation")
    )
      return;
  } else {
    if (!indexRow || (control && !page && !row)) return;
    if (!page && !row && element.closest("button, a, [data-reader-interactive]")) return;
  }
  if (!entries.some((entry) => entry.pages.length) && pages.length) {
    const printed: ReaderIndexPageRef[] = pages.map((ref) => {
      const annotation = ref.channel === "annotation" ? ref : undefined;
      return {
        printedPageLabel: String(annotation?.printedPageLabel ?? printedLabel(ref.anchor)).trim(),
        ...(annotation?.definitionId && { definitionId: annotation.definitionId }),
        ...(annotation?.candidates && { candidates: annotation.candidates }),
        ...(annotation?.hasHeimu && { hasHeimu: true }),
        ...(ref.target && { target: ref.target }),
      };
    });
    entries.push({
      id: paragraph?.id ?? "index",
      term: row?.dataset.indexTerm || printedLabel(reference?.anchor) || "索引",
      pages: printed,
    });
  }
  const label = page?.textContent?.trim() || entries[0]?.term || row?.textContent?.trim() || "索引";
  return {
    chapter,
    reference: reference
      ? { ...reference, ...(paragraph?.hasHeimu && { hasHeimu: true }) }
      : {
          channel: "annotation",
          kind: "index_reference",
          anchor: { label },
          hasHeimu: !!paragraph?.hasHeimu,
        },
    definition,
    indexEntries: entries,
    trigger: control ?? page ?? row ?? line ?? null,
  };
}

// The canvas cannot infer a heading from an unloaded chapter. Keep explicit
// navigation independent of that heuristic and of annotation.originalKind.
function chapterForCanvas(chapter: ReaderChapter): ReaderChapter {
  const normalize = (ref: ReaderInlineReference) =>
    ref.channel === "navigation" &&
    isTocKind(ref.kind) &&
    (ref.kind !== "toc" || ref.target.type === "image");
  if (!chapter.paragraphs.some((line) => line.inlineRefs?.some(normalize))) return chapter;
  return {
    ...chapter,
    paragraphs: chapter.paragraphs.map((line) => {
      if (!line.inlineRefs?.some(normalize)) return line;
      return {
        ...line,
        inlineRefs: line.inlineRefs.map((ref): ReaderInlineReference => {
          if (ref.channel !== "navigation" || !normalize(ref)) return ref;
          const { target } = ref;
          if (target.type !== "image") return { ...ref, kind: "toc" };
          // A cover has a physical location even when it has no text anchor.
          const { chapterKey, chapterIndex } = target;
          return { ...ref, kind: "toc", target: { type: "chapter", chapterKey, chapterIndex } };
        }),
      };
    }),
  };
}

interface ReferencePopoverProps {
  preview: ReferencePreview;
  scope: ReaderPreviewScope;
  load: UnifiedReaderViewProps["onLoadChapter"];
  onViewOriginal: (target: TextTarget) => void;
  close: () => void;
}

function ReferencePopover(props: ReferencePopoverProps) {
  const { preview, scope, close } = props;
  const entries = useMemo(() => previewChoices(preview), [preview]);
  const [selection, setSelection] = useState<{ preview: ReferencePreview; index: number }>();
  const index =
    entries.length === 1 ? 0 : selection?.preview === preview ? selection.index : undefined;
  if (index === undefined) {
    return (
      <NoteCandidatePicker
        trigger={preview.trigger}
        candidates={entries.map(({ target, concealed }, i) => ({
          id: String(i),
          ...(target && { target }),
          hasHeimu: concealed || previewTargetHidden(scope.chapters, target),
        }))}
        onSelect={(_, index) => setSelection({ preview, index })}
        onClose={close}
      />
    );
  }
  return <ReferenceCard {...props} choice={entries[index]!} />;
}

// Do not bind a preview window, reveal text or offer a jump until a choice is made.
function ReferenceCard({
  preview,
  choice,
  scope,
  load,
  onViewOriginal,
  close,
}: ReferencePopoverProps & { choice: PreviewChoice }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [revealed, setRevealed] = useState(false);
  const { target, definition } = choice;
  const { chapter, loading, failed, retry } = usePreviewChapter(
    preview.chapter,
    choice,
    scope.chapters,
    load,
  );
  const chapters =
    chapter && !scope.chapters.includes(chapter)
      ? scope.chapters.map((item) => (item.index === chapter.index ? chapter : item))
      : scope.chapters;
  const original = chapter && target?.type === "text" ? originalText(chapter, target) : undefined;
  const covered =
    !revealed &&
    (choice.concealed ||
      choice.label.includes("[黑幕]") ||
      choice.excerpt?.includes("[黑幕]") ||
      previewTargetHidden(chapters, target) ||
      original?.hidden);
  const useOriginal =
    !!original &&
    !choice.excerpt &&
    needsOriginalText(definition) &&
    (!definition ||
      original.text.length >= getNoteContent(definition, undefined, true).text.length);
  const body = useOriginal ? original.text : choice.excerpt || definition?.body || "";
  const title = preview.indexEntries.length ? "索引" : "引用预览";
  const binding = useRef<ReaderChapter | null>(null);
  useLayoutEffect(() => {
    const prior = binding.current;
    if (prior && prior !== chapter) {
      close();
      return;
    }
    binding.current = chapter ?? null;
    const signal = chapter?.windowInvalidated;
    if (signal?.aborted) close();
    signal?.addEventListener("abort", close);
    return () => signal?.removeEventListener("abort", close);
  }, [chapter, close]);
  useLayoutEffect(() => {
    const node = dialog.current!;
    if (typeof node.showModal === "function") node.showModal();
    else node.setAttribute("open", "");
    node.querySelector("button")?.focus({ preventScroll: true });
    return () => {
      if (node.open) {
        if (typeof node.close === "function") node.close();
        else node.removeAttribute("open");
      }
    };
  }, []);
  return (
    <dialog
      ref={dialog}
      className="inline-note-popover"
      aria-label={title}
      aria-modal="true"
      data-reader-interactive="true"
      onPointerDown={(event) => event.stopPropagation()}
      onPointerUp={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
      onClose={(event) => {
        if (!event.currentTarget.open) close();
      }}
      onClick={(event) => {
        event.stopPropagation();
        if (event.target !== event.currentTarget) return;
        const rect = event.currentTarget.getBoundingClientRect();
        if (
          event.clientX < rect.left ||
          event.clientX > rect.right ||
          event.clientY < rect.top ||
          event.clientY > rect.bottom
        )
          close();
      }}
    >
      <header className="inline-note-head">
        <strong>{title}</strong>
        <button
          type="button"
          className="reader-action min-h-[44px] min-w-[44px]"
          aria-label="关闭"
          onClick={close}
        >
          ×
        </button>
      </header>
      <div className="inline-note-body" tabIndex={0}>
        <div aria-live="polite">
          {loading ? (
            <p role="status" className="select-none">
              正在读取原注…
            </p>
          ) : covered ? (
            <button
              type="button"
              className="reader-action min-h-[44px] min-w-[44px]"
              onClick={() => setRevealed(true)}
            >
              此处含手动黑幕内容，点按揭开
            </button>
          ) : (
            <>
              {failed && (
                <div role="status" className="select-none">
                  未能读取原注
                  <button type="button" className="reader-action" onClick={retry}>
                    重试
                  </button>
                </div>
              )}
              {(!failed || body) && (
                <InlineNoteBody
                  scope={{ ...scope, chapters }}
                  revealed={revealed}
                  note={{
                    ...(!useOriginal && definition?.runs && { runs: definition.runs }),
                    ...(!useOriginal &&
                      definition?.paragraphs && { paragraphs: definition.paragraphs }),
                    ...(!useOriginal &&
                      definition?.previewKind && { previewKind: definition.previewKind }),
                    ...(definition?.source && { source: definition.source }),
                    ...(definition?.kind && { kind: definition.kind }),
                    ...(target && { target }),
                    id: "preview",
                    label: title,
                    body,
                  }}
                />
              )}
              {target?.type === "text" && original && !original.hidden && (
                <button
                  type="button"
                  className="reader-action min-h-[44px] min-w-[44px]"
                  onClick={() => onViewOriginal(target)}
                >
                  查看原文
                </button>
              )}
            </>
          )}
        </div>
      </div>
    </dialog>
  );
}

function ReaderSession({ reader }: { reader: UnifiedReaderViewProps }) {
  // The shell supplies the effective preferences, including pending book edits.
  const { book, isDark } = reader;
  const comic = book.format === "CBZ" || book.format === "ZIP" || book.presentation === "comic";
  // BookWindow publishes a new snapshot after every load, including eviction.
  const chapters = useMemo(
    () =>
      reader.chapters.map((entry) => {
        const live = validChapter(entry);
        return comic ? live : withDisplayParagraphs(live);
      }),
    [comic, reader.chapters],
  );
  const loadChapter = useCallback(
    async (index: number) => {
      const ready = await reader.onLoadChapter?.(index);
      if (!ready || ready.windowInvalidated?.aborted) return;
      return comic ? ready : withDisplayParagraphs(ready);
    },
    [reader.onLoadChapter, comic],
  );
  const hydrateChapter = useEffectEvent(loadChapter);
  const fontKey = useMemo(
    () => resolveFontAlias(reader.customFonts ?? [], reader.prefs.fontKey),
    [reader.customFonts, reader.prefs.fontKey],
  );
  const custom = reader.customFonts?.length || fontKey.length === 32 ? use(loadTypography()) : null;
  const fonts = useMemo(
    () => custom?.readingFonts(reader.customFonts, fontKey) ?? READING_FONT_PRESETS,
    [custom, reader.customFonts, fontKey],
  );
  const activeFont = useReaderFont(fontKey, fonts, reader.onNotify);
  const sessionActiveSince = useRef<number | null>(
    typeof document !== "undefined" && !document.hidden ? performance.now() : null,
  );
  const sessionElapsedMs = useRef(0);
  useEffect(() => {
    const syncVisibility = () => {
      const now = performance.now();
      if (document.hidden) {
        if (sessionActiveSince.current !== null) {
          sessionElapsedMs.current += Math.max(0, now - sessionActiveSince.current);
          sessionActiveSince.current = null;
        }
      } else if (sessionActiveSince.current === null) {
        sessionActiveSince.current = now;
      }
    };
    document.addEventListener("visibilitychange", syncVisibility);
    return () => {
      syncVisibility();
      document.removeEventListener("visibilitychange", syncVisibility);
    };
  }, []);
  const [finisMeta, setFinisMeta] = useState<{
    durationSeconds: number;
    completedAt: string;
  } | null>(null);

  // App keys the boundary by open generation. Freeze intent within this
  // session, including the original locator while BookWindow hydrates it.
  const [opening] = useState(() => {
    const location: ReaderLocation = reader.initialLocation ?? {
      chapterIndex: reader.initialChapterIndex ?? book.currentChapterIndex,
      paragraphIndex: reader.initialParagraphIndex ?? -1,
    };
    const target = resolveLocation(location, chapters);
    const first = chapters[0]!;
    // The shelf also wraps an untargeted open in { key, chapterIndex }.
    // Only an untouched local book can use that envelope as fresh intent.
    const shelfStart =
      book.origin === "local" &&
      reader.initialLocation?.key !== undefined &&
      reader.initialLocation.chapterIndex === first.index &&
      reader.initialChapterIndex === first.index &&
      Object.keys(reader.initialLocation).every((key) => key === "chapterIndex" || key === "key") &&
      book.progressPercent === 0 &&
      !book.completedChapterKeys.length &&
      !book.isFinished;
    const fresh =
      !comic &&
      !book.currentLocator &&
      (shelfStart || (!reader.initialLocation && reader.initialChapterIndex === undefined)) &&
      reader.initialParagraphIndex === undefined &&
      book.currentChapterIndex === 0 &&
      !hasReadableContent(first);
    return { location, target, fresh, generation: reader.initialLocation?.key };
  });
  const [displayed, setDisplayed] = useState<{
    command: number;
    position: ReaderPosition;
    body?: ReaderChapter;
  }>(() => ({
    command: 0,
    position: opening.target.position ?? { chapterIndex: book.currentChapterIndex },
  }));
  const { command } = displayed;
  const ordinal = Math.max(
    0,
    chapters.findIndex((ch) => ch.index === displayed.position.chapterIndex),
  );
  const entry = chapters[ordinal]!;
  const body = displayed.body;
  const chapter =
    entry.deferred &&
    body?.key === entry.key &&
    body.index === entry.index &&
    !body.windowInvalidated?.aborted
      ? body
      : entry;
  const initial = useMemo(() => {
    if (command !== 0 || opening.fresh || chapter.deferred) return;
    return resolveLocation(opening.location, [chapter]);
  }, [chapter, command, opening]);
  const position = useMemo<ReaderPosition>(() => {
    if (!initial?.position) return displayed.position;
    return opening.location.resumed && initial.kind === "sentence"
      ? { ...initial.position, resumed: true }
      : initial.position;
  }, [displayed.position, initial, opening]);
  const prefs = useMemo(() => {
    const p = fontKey === reader.prefs.fontKey ? reader.prefs : { ...reader.prefs, fontKey };
    const direction = reader.publisherEdits?.layout?.writingDirection;
    if (
      (direction && direction !== "publisher") ||
      p.typographyV2?.font?.publisherMode === "uniform"
    )
      return p;
    const publisher = chapter.publisher;
    const first =
      publisher &&
      Object.values(publisher.layout.paragraphs).find(
        (row) => row.styleId && publisher.manifest.styles[row.styleId]?.writingMode,
      );
    return {
      ...p,
      writingDirection:
        first?.styleId && publisher?.manifest.styles[first.styleId]?.writingMode === "vertical-rl"
          ? ("vertical-rl" as const)
          : ("horizontal" as const),
    };
  }, [reader.prefs, reader.publisherEdits, chapter.publisher, fontKey]);
  const [retryChapter, setRetryChapter] = useState(0);
  const [failedDemand, setFailedDemand] = useState<string>();
  const [probe, setProbe] = useState<{
    key: string;
    status: "resolved" | "empty" | "failed";
  }>();
  const probeOwner = useRef<symbol | null>(null);
  const candidates = JSON.stringify(chapters.slice(0, 4).map(({ key, index }) => [key, index]));
  const probeKey =
    opening.fresh && command === 0 && probe?.status !== "resolved"
      ? JSON.stringify([book.id, opening.generation, candidates, retryChapter])
      : null;
  const probing = !!probeKey && probe?.key !== probeKey;
  const latestCandidate = useEffectEvent((index: number) => chapters[index]);
  const activate = useEffectEvent((index: number) => reader.onChapterChange?.(index));
  useLayoutEffect(() => {
    if (!probeKey || !probing) return;
    const token = Symbol();
    probeOwner.current = token;
    const current = () => probeOwner.current === token;
    const finish = (status: "resolved" | "empty" | "failed") => {
      if (!current()) return;
      probeOwner.current = null;
      window.clearTimeout(timer);
      setProbe({ key: probeKey, status });
    };
    const timer = window.setTimeout(() => finish("failed"), 30000);
    void (async () => {
      // StrictMode can retire the first setup before any demand is issued.
      await Promise.resolve();
      for (let i = 0; i < 4 && current(); i++) {
        const candidate = latestCandidate(i);
        if (!candidate) break;
        const ready = candidate.deferred ? await hydrateChapter(candidate.index) : candidate;
        if (!current()) return;
        const live = latestCandidate(i);
        if (
          !ready ||
          ready.deferred ||
          ready.windowInvalidated?.aborted ||
          ready.key !== candidate.key ||
          ready.index !== candidate.index ||
          live?.key !== ready.key ||
          live.index !== ready.index ||
          live.windowInvalidated?.aborted ||
          (live.windowGeneration &&
            ready.windowGeneration &&
            live.windowGeneration !== ready.windowGeneration)
        )
          return finish("failed");
        if (!hasReadableContent(ready)) continue;
        finish("resolved");
        setDisplayed({
          command: 0,
          position: { chapterIndex: ready.index, chapterKey: ready.key },
          body: ready,
        });
        if (i !== 0) activate(ready.index);
        return;
      }
      finish("empty");
    })().catch(() => finish("failed"));
    return () => {
      if (current()) probeOwner.current = null;
      window.clearTimeout(timer);
    };
  }, [probeKey, probing]);

  const demandKey = JSON.stringify([chapter.key, chapter.index, command, retryChapter]);
  useEffect(() => {
    if (probeKey || !chapter.deferred) return;
    let active = true;
    const fail = () => {
      if (!active) return;
      active = false;
      setFailedDemand(demandKey);
    };
    const timer = window.setTimeout(fail, 30000);
    void hydrateChapter(chapter.index).then((ready) => {
      if (!active) return;
      if (
        !ready ||
        ready.deferred ||
        ready.key !== chapter.key ||
        ready.index !== chapter.index ||
        ready.windowInvalidated?.aborted
      )
        return fail();
      setDisplayed((current) =>
        current.command === command ? { ...current, body: ready } : current,
      );
    }, fail);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [chapter.deferred, chapter.index, chapter.key, command, demandKey, probeKey]);
  const chapterState = probing
    ? "loading"
    : probeKey && probe?.status === "failed"
      ? "failed"
      : probeKey && probe?.status === "empty"
        ? "empty"
        : chapter.deferred
          ? failedDemand === demandKey
            ? "failed"
            : "loading"
          : hasReadableContent(chapter)
            ? "ready"
            : "empty";
  const retryCurrentChapter = useCallback(() => {
    setRetryChapter((value) => value + 1);
  }, []);
  const [history, setHistory] = useState<readonly ReturnPosition[]>([]);
  const restoreEntry = useRef<{ command: number; point: ReturnPosition } | null>(null);
  const [endnoteReturn, setEndnoteReturn] = useState<NoteReturnPoint | null>(null);
  const pendingOriginal = useRef<((result: NoteNavigationResult) => void) | null>(null);
  const [returnHint, setReturnHint] = useState<ReturnHint | null>(null);
  const clearHistory = () => {
    setHistory([]);
    setReturnHint(null);
  };
  const navigation = useRef(0);
  const previous = history.at(-1);
  const viewport = useRef<ReaderViewport>(null);
  const surface = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const frame = () => stage.current?.querySelector<HTMLElement>(".reader-frame");
  const hintChapter = returnHint?.chapter;
  useEffect(() => {
    if (hintChapter === undefined) return;
    if (hintChapter !== chapter.index) {
      setReturnHint(null);
      return;
    }
    return watchReturnHint(frame(), () => setReturnHint(null));
  }, [hintChapter, history, chapter.index]);
  const beforeReflow = useCallback(() => {
    const el = frame();
    if (el) retainReadingAnchor(el);
  }, []);
  useImperativeHandle(
    reader.retainChapterAnchor,
    () => (index) => {
      if (chapter.index === index) beforeReflow();
    },
    [beforeReflow, chapter.index],
  );
  const announceOpening = useEffectEvent(() => {
    if (!document.querySelector('dialog[open], [aria-modal="true"]'))
      stage.current?.focus({ preventScroll: true });
    reader.onActiveBookId?.(book.id);

    if (chapter.index !== (reader.initialChapterIndex ?? book.currentChapterIndex))
      reader.onChapterChange?.(chapter.index);
  });
  const locationAnnounced = useRef(false);
  useEffect(() => {
    if (!initial || locationAnnounced.current) return;
    locationAnnounced.current = true;
    if (initial.kind === "chapter" && initial.notice) reader.onNotify(initial.notice);
    if (initial.kind === "detached") reader.onNotify("找不到原文位置");
  }, [initial, reader.onNotify]);
  const announced = useRef(false);
  useEffect(() => {
    if (announced.current) return;
    announced.current = true;
    announceOpening();
  }, []);
  // The native status bar follows preferences. Browser fullscreen also needs a user gesture.
  const palette = useMemo(
    () =>
      resolveReadingPaperPalette({
        isDark,
        dayPaper: prefs.dayPaper,
        nightPaper: prefs.nightPaper,
        extraDim: isDark ? prefs.extraDim : 0,
        ...(reader.interfacePaper ? { interfacePaper: reader.interfacePaper } : {}),
      }),
    [isDark, prefs.dayPaper, prefs.nightPaper, prefs.extraDim, reader.interfacePaper],
  );
  const chrome = useReaderChrome(
    surface,
    reader.chromeController,
    palette.sheet,
    !isDark,
    prefs.immersiveHideStatusBar,
    reader.onNotify,
  );
  const display = useReaderDisplay(chrome);
  const displayedChapters = useMemo(() => {
    if (chapter === entry) return chapters;
    const result = chapters.slice();
    result[ordinal] = chapter;
    return result;
  }, [chapter, chapters, entry, ordinal]);
  const controls = {
    ...reader,
    prefs,
    chrome,
    chapters: displayedChapters,
    ...(reader.onUpdateBookTypography && {
      async onUpdateBookTypography(patch: BookTypographyPatch | null) {
        if (!patch || Object.keys(patch).length) beforeReflow();
        try {
          await reader.onUpdateBookTypography?.(patch);
        } catch {
          if (surface.current) reader.onNotify("未能保存本书排版", "error");
        }
      },
    }),
    onUpdatePrefs(patch: Partial<ReaderTypographyPrefs>) {
      if (
        "fontKey" in patch ||
        "usePublisherStyles" in patch ||
        "fontSizePx" in patch ||
        "lineHeight" in patch ||
        "marginPreset" in patch ||
        "typographyV2" in patch ||
        "twoColumnDesktop" in patch ||
        "pageTurnMode" in patch ||
        "writingDirection" in patch
      )
        beforeReflow();
      reader.onUpdatePrefs(patch);
    },
  };
  const [direction, setDirection] = useLocalChoice<ComicDirection>(
    `ps_v3_comic_direction_${book.id}`,
    COMIC_DIRECTIONS,
    "rtl",
  );
  const [resumeCue, setResumeCue] = useLocalChoice("ps_v3_resume_cue", RESUME_CUE, "on");
  const layout = useComicLayout(comic ? chapters : emptyPages, ordinal, direction);
  const [hud, setHud] = useState(false);
  const [overallPercent, setOverallPercent] = useState(0);
  const [progressSnapshot, setProgressSnapshot] = useState<ReadingProgressSnapshot | null>(null);
  const [menu, setMenu] = useState(false);
  const [panel, setPanel] = useState<Exclude<Overlay, PinnablePanel> | null>(null);
  const [side, setSide] = useState<PinnablePanel | null>(null);
  const { pending, request, take } = useConfirmIntent<NoteEditsConfirmation>();
  const deciding = useRef(false);
  const [edits] = useState(() =>
    createNoteEdits((decision) => {
      deciding.current = true;
      request(decision);
    }),
  );
  const editsRef = useRef(edits);
  useLayoutEffect(() => () => edits.clear(), [edits]);
  const [pinRequested, setPinRequested] = useState(false);
  const canPin = useCanPinReaderPane(surface) && !comic;
  const pinned = !!side && pinRequested && canPin;
  const [readingFocus, setReadingFocus] = useLocalChoice("ps_v3_reading_focus", focusModes, "off");
  const [restMinutes, setRestMinutes] = useState<ReadingRestMinutes>(0);
  const [inlineNote, setInlineNote] = useState<InlineFootnote | null>(null);
  const inlineOpen = !!inlineNote;
  const [preview, setPreview] = useState<ReferencePreview | null>(null);
  const [hitChoices, setHitChoices] = useState<{
    chapter: ReaderChapter;
    candidates: readonly InlineCandidate[];
  } | null>(null);
  const chosenHit = useRef<{ chapter: ReaderChapter; element: HTMLElement } | null>(null);
  const footnoteOpen = inlineOpen || !!preview || !!hitChoices;
  const image = panel && typeof panel === "object" && "src" in panel ? panel : null;
  const inspecting = footnoteOpen || !!image;
  useReaderOverlayLock(stage, inspecting, preview?.trigger ?? image?.trigger ?? null);
  // React must remove the picker and lift the stage lock before replaying a
  // chosen native button. A detached label must never act on a newer window.
  useLayoutEffect(() => {
    if (hitChoices) {
      const dismiss = () => setHitChoices(null);
      const signal = hitChoices.chapter.windowInvalidated;
      if (hitChoices.chapter !== chapter || signal?.aborted) return dismiss();
      signal?.addEventListener("abort", dismiss);
      return () => signal?.removeEventListener("abort", dismiss);
    }
    const selected = chosenHit.current;
    chosenHit.current = null;
    if (
      selected?.chapter === chapter &&
      !chapter.windowInvalidated?.aborted &&
      stage.current?.contains(selected.element) &&
      !inspecting
    )
      selected.element.click();
  }, [hitChoices, chapter, inspecting]);
  const [typePage, setTypePage] = useState<TypographyPage>("main");
  const [selection, setSelection] = useState<PendingSelectionState | null>(null);
  const nextEditorId = useRef(0);
  const [note, setNote] = useState<{ editorInstanceId: number; target: NoteTarget } | null>(null);
  const [pinType, setPinType] = useState(false);
  const shareTicket = reader.share ?? null;
  const sharing = shareTicket !== null;
  const dismissShare = () => {
    if (shareTicket) reader.onDismissShare?.(shareTicket);
  };
  const typePinned = panel === "typography" && pinType && canPin && !side;
  const modalPanel = !!panel && !typePinned;
  const [translationSheetOpen, setTranslationSheetOpen] = useState(false);
  const translation = useBookTranslation(book, chapter, reader.onNotify);
  const [settings, setSettings] = useState<"dictionary" | "translation" | null>(null);
  const [dictionaryRefresh, setDictionaryRefresh] = useState(0);
  const [translationSource, setTranslationSource] = useState<Pick<
    PendingSelectionState,
    "paragraphIndex" | "startUtf16" | "endUtf16" | "exact"
  > | null>(null);
  const closeSettings = () => {
    setSettings(null);
    if (settings === "dictionary") setDictionaryRefresh((n) => n + 1);
    if (settings === "translation") void translation.reloadSettings();
  };
  const closeTranslation = () => {
    setTranslationSheetOpen(false);
    setTranslationSource(null);
  };
  const { translateSelection, cancelSelection, isConfigured } = translation;
  const translate = useCallback(() => {
    if (!translationSource || !isConfigured) return;
    const { paragraphIndex, startUtf16, endUtf16, exact } = translationSource;
    void translateSelection(paragraphIndex, startUtf16, endUtf16, exact);
  }, [translationSource, isConfigured, translateSelection]);
  // A language change or consent decision replaces only this selection job.
  useEffect(() => {
    if (!translationSource) return;
    translate();
    return cancelSelection;
  }, [translate, translationSource, cancelSelection]);
  const modalOpen = !!(
    pending ||
    modalPanel ||
    note ||
    selection ||
    menu ||
    settings ||
    translationSheetOpen ||
    translation.needsCoReadingConfirm ||
    sharing
  );
  // A preview captures input, but pausing the progress tracker would flush
  // a checkpoint and toggling layout obstruction would schedule a settle.
  const temporary = modalOpen || footnoteOpen;
  const readingPaused = modalOpen || (!!side && !pinned);
  const blocked = readingPaused || footnoteOpen;
  // The selection dock replaces Android ActionMode and must keep it suppressed.
  useReaderSelectionMenu(
    surface,
    reader.onSelectionMenuSuppressed,
    !!(
      modalPanel ||
      note ||
      (side && !pinned) ||
      menu ||
      footnoteOpen ||
      sharing ||
      settings ||
      translationSheetOpen
    ),
  );
  const rest = useReadingRestClock({ minutes: restMinutes, active: true, paused: blocked });
  const onScrollPause = useEffectEvent(() => {
    if (rest.due) rest.onScrollPause();
  });
  useEffect(() => {
    const root = stage.current;
    if (!root || !restMinutes || blocked || rest.visible) return;
    let scrolling = false;
    const begin = () => {
      scrolling = true;
    };
    let timer: number | undefined;
    const settle = (event: Event) => {
      if (!scrolling) return;
      if (!(
        event.target instanceof Element &&
        event.target.matches(".reader-frame, .reader-strip, .reader-spread[data-fit-width]")
      ))
        return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        scrolling = false;
        onScrollPause();
      }, 160);
    };
    root.addEventListener("wheel", begin, { passive: true });
    root.addEventListener("touchmove", begin, { passive: true });
    root.addEventListener("pointerdown", begin);
    root.addEventListener("scroll", settle, true);
    return () => {
      window.clearTimeout(timer);
      root.removeEventListener("wheel", begin);
      root.removeEventListener("touchmove", begin);
      root.removeEventListener("pointerdown", begin);
      root.removeEventListener("scroll", settle, true);
    };
  }, [restMinutes, blocked, rest.visible, chapter.key, pinned]);

  const reportBlocking = useEffectEvent(() => {
    reader.onDrawerBlockingChange?.(blocked);
  });
  const clearBlocking = useEffectEvent(() => {
    reader.onDrawerBlockingChange?.(false);
  });
  useLayoutEffect(() => {
    reportBlocking();
  }, [blocked]);
  useLayoutEffect(() => () => clearBlocking(), []);

  const { commit, checkpoint, liveSeconds, flush } = useReadingProgress(controls, ordinal, {
    viewport,
    paused: readingPaused,
  });
  const minutes = useCallback(() => Math.floor(liveSeconds() / 60), [liveSeconds]);
  const currentPoint = viewport.current?.snapshot();
  const chapterBookmarked = Boolean(
    bookmarkAtPosition(
      reader,
      chapter.index,
      currentPoint?.paragraphIndex,
      currentPoint?.startUtf16,
    ),
  );
  const hideHud = useCallback(() => {
    setHud(false);
    setMenu(false);
  }, []);
  useReaderIdle(surface, hud, blocked || !!side || typePinned, hideHud);
  const canvasChapter = useMemo(() => chapterForCanvas(chapter), [chapter]);
  const openFootnote = setInlineNote;
  const closeFootnote = () => {
    if (hitChoices) setHitChoices(null);
    if (preview) setPreview(null);
    if (inlineOpen) {
      // A synthetic click on a now-inert trigger would re-enter hit testing.
      surface.current
        ?.querySelector<HTMLDialogElement>(
          "dialog.annotation-modal[open], dialog.inline-note-popover[open]",
        )
        ?.close();
      setInlineNote(null);
    }
  };
  useLayoutEffect(() => {
    if (!inlineOpen) return;
    const root = stage.current;
    const trigger = root?.querySelector('.inline-note-trigger[aria-expanded="true"]');
    if (!root || !trigger) {
      setInlineNote(null);
      return;
    }
    const observer = new MutationObserver(() => {
      if (!trigger.isConnected || trigger.getAttribute("aria-expanded") !== "true")
        setInlineNote(null);
    });
    observer.observe(trigger, { attributes: true, attributeFilter: ["aria-expanded"] });
    observer.observe(root, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [inlineOpen, chapter.key]);
  useLayoutEffect(() => {
    if (!preview) return;
    const dismiss = () => setPreview((active) => (active === preview ? null : active));
    const signal = preview.chapter.windowInvalidated;
    if (preview.chapter !== chapter || signal?.aborted) {
      dismiss();
      return;
    }
    return bindPreviewDismissal(document, signal, dismiss);
  }, [preview, chapter]);
  const openPreviewAt = (element: HTMLElement, direct = false) => {
    if (comic || chapter.windowInvalidated?.aborted || window.getSelection()?.isCollapsed === false)
      return false;
    const next = inlinePreview(chapter, element);
    if (!next) return false;
    const { reference } = next;
    if (reference.channel === "navigation" && reference.kind === "backlink") {
      // A hit-test near two controls is never permission to follow either.
      if (!direct) return true;
      if (!reference.hasHeimu && reference.target?.type === "text")
        viewOriginal(reference.target, reference.id);
      else reader.onNotify("找不到原文位置");
      return true;
    }
    setPreview(next);
    return true;
  };
  const openInternalLink = useRef<(location: ReaderLocation) => void>(() => {});
  const originalLink = useRef<(target: TextTarget, refId?: string) => void>(() => {});
  const jumpFootnote = useCallback(
    (chapterIndex: number, paragraphIndex: number, startUtf16 = 0) => {
      // The canvas callback carries only offsets. Recover the full, unique
      // target from this dialog so a stale key or changed quote still fails.
      const matches = [
        inlineNote?.target,
        ...(inlineNote?.candidates ?? []).map((item) => item.target),
      ].filter(
        (target): target is TextTarget =>
          target?.type === "text" &&
          target.chapterIndex === chapterIndex &&
          target.paragraphIndex === paragraphIndex &&
          target.startUtf16 === startUtf16,
      );
      const target = matches[0];
      if (!target || matches.length !== 1 || chapter.windowInvalidated?.aborted) {
        reader.onNotify("找不到原文位置");
        return;
      }
      originalLink.current(target, inlineNote?.id);
    },
    [chapter, inlineNote, reader.onNotify],
  );
  const navigateInternal = useCallback(
    (target: ReaderInternalTarget, kind: ReaderNavigationKind) => {
      if (chapter.windowInvalidated?.aborted || !stage.current?.isConnected) return;
      // Recheck the source before committing a jump, even for keyboard activation.
      let reference: PreviewReference = { channel: "navigation", kind, target };
      let indexEntries: IndexEntry[] = [];
      for (const paragraph of canvasChapter.paragraphs) {
        const match = paragraph.inlineRefs?.find(
          (ref) => ref.target === target && ref.kind === kind,
        );
        if (match) {
          const hidden = paragraph.hasHeimu || previewDefinition(chapter, match.id)?.hasHeimu;
          reference = hidden ? { ...match, hasHeimu: true } : match;
          if (!isTocKind(kind)) indexEntries = matchingIndexEntries(chapter, paragraph, null);
          break;
        }
      }
      if (reference.id && !reference.hasHeimu && kind === "backlink" && target.type === "text") {
        originalLink.current(target, reference.id);
        return;
      }
      const location =
        reference.id && !indexEntries.length
          ? referenceLocation(reference, displayedChapters)
          : undefined;
      if (location) {
        openInternalLink.current(location);
        return;
      }
      if (isTocKind(kind)) {
        reader.onNotify("找不到目录位置");
        return;
      }
      const links = stage.current.querySelectorAll<HTMLElement>(".reader-internal-link");
      const trigger =
        Array.from(links).find((link) => link.dataset.inlineRefId === reference.id) ??
        stage.current;
      setPreview({
        chapter,
        reference,
        definition: previewDefinition(chapter, reference.definitionId ?? reference.id),
        indexEntries,
        trigger,
      });
    },
    [canvasChapter, chapter, displayedChapters, reader.onNotify],
  );
  // A queue ticket owns exactly one chapter crossing. A late loader, guard
  // or ACK is never allowed to reset the burst that replaced it.
  const crossing = useRef<{
    ticket: number;
    key: string;
    generation?: string | undefined;
    frame?: number;
    timer?: number;
    detach?: () => void;
  } | null>(null);
  const closed = useRef(false);
  const queue = useTurnQueue(
    performTurn,
    chapter.key,
    blocked && !pending,
    comic ? "auto" : "explicit",
  );
  const releaseCrossing = useCallback((ticket: number) => {
    const active = crossing.current;
    if (!active || active.ticket !== ticket) return false;
    crossing.current = null;
    if (active.frame !== undefined) cancelAnimationFrame(active.frame);
    window.clearTimeout(active.timer);
    active.detach?.();
    return true;
  }, []);
  const cancelCrossing = useCallback(
    (ticket: number) => {
      if (releaseCrossing(ticket)) queue.reset();
    },
    [queue, releaseCrossing],
  );
  const advance = useCallback(() => {
    pendingOriginal.current?.("cancelled");
    if (crossing.current) cancelCrossing(crossing.current.ticket);
    return ++navigation.current;
  }, [cancelCrossing]);
  // A jump awaiting a chapter can outlive a click, even after the modal
  // closes. Invalidate its ticket as soon as an overlay takes ownership.
  useLayoutEffect(() => {
    if (inspecting) advance();
  }, [inspecting, advance]);
  const liveChapters = useRef(chapters);
  const mayLeave = useRef(false);
  useLayoutEffect(() => {
    liveChapters.current = chapters;
    mayLeave.current = !sharing && !note && panel !== "memo";
    const active = crossing.current;
    if (
      active &&
      ((blocked && !pending) ||
        (active.ticket === command &&
          (active.key !== chapter.key ||
            active.generation !== chapter.windowGeneration ||
            chapterState !== "ready")))
    )
      cancelCrossing(active.ticket);
  });
  useLayoutEffect(() => {
    const cancel = () => {
      pendingOriginal.current?.("cancelled");
      if (crossing.current) cancelCrossing(crossing.current.ticket);
    };
    window.addEventListener("pagehide", cancel);
    return () => {
      window.removeEventListener("pagehide", cancel);
      cancel();
    };
  }, [cancelCrossing]);
  // Placement unlocks the turn queue even when a banner obscures the cue.
  const acknowledge = useCallback(() => {
    const restore = restoreEntry.current;
    if (restore?.command === command && !blocked) {
      restoreEntry.current = null;
      const { endnote, focusRef } = restore.point;
      if (endnote) setEndnoteReturn(endnote);
      else if (focusRef) {
        const controls = stage.current?.querySelectorAll<HTMLElement>(
          "button[data-inline-ref-id], [data-note-id]",
        );
        const button =
          controls &&
          Array.from(controls).find(
            (node) => (node.dataset.inlineRefId ?? node.dataset.noteId) === focusRef,
          );
        (button ?? stage.current)?.focus({ preventScroll: true });
      }
    }
    const active = crossing.current;
    if (
      !active ||
      active.frame !== undefined ||
      active.key !== chapter.key ||
      active.ticket !== command ||
      active.generation !== chapter.windowGeneration ||
      blocked
    )
      return;
    active.frame = requestAnimationFrame(() => {
      delete active.frame;
      const live = viewport.current;
      if (
        crossing.current !== active ||
        navigation.current !== active.ticket ||
        !surface.current?.isConnected ||
        !live?.placed ||
        live.chapterKey !== active.key ||
        deciding.current ||
        document.hidden
      )
        return;
      if (releaseCrossing(active.ticket)) queue.mounted();
    });
  }, [blocked, chapter.key, chapter.windowGeneration, command, queue, releaseCrossing]);
  useLayoutEffect(() => {
    const check = () => {
      if (!document.hidden && viewport.current?.placed) acknowledge();
    };
    check();
    document.addEventListener("visibilitychange", check);
    return () => document.removeEventListener("visibilitychange", check);
  }, [acknowledge]);

  const onDecisionEnd = useRef<(() => void) | null>(null);
  const resolveDecision = (id: number, accepted: boolean) => {
    const decision = take(id);
    if (!decision) return;
    deciding.current = false;
    const done = onDecisionEnd.current;
    onDecisionEnd.current = null;
    try {
      if (accepted) decision.accept();
      else decision.cancel();
    } finally {
      // requestClose can also decline a stale approval without calling proceed.
      done?.();
    }
  };
  const guard = useCallback((proceed: () => void, valid: () => boolean, cancelled?: () => void) => {
    if (deciding.current || closed.current || !surface.current?.isConnected || !valid())
      return false;
    let applied = false;
    editsRef.current.requestClose(
      () => {
        applied = true;
        proceed();
      },
      () => !closed.current && !!surface.current?.isConnected && valid(),
    );
    if (deciding.current && cancelled)
      onDecisionEnd.current = () => {
        if (!applied) cancelled();
      };
    return applied || deciding.current;
  }, []);
  const closeSide = () => {
    const ticket = navigation.current;
    guard(
      () => {
        advance();
        if (pinned) {
          beforeReflow();
          stage.current?.focus({ preventScroll: true });
        }
        setSide(null);
      },
      () => navigation.current === ticket,
    );
  };
  const [firstParagraph, setFirstParagraph] = useState<number>();
  const open = useCallback(
    (value: Overlay) => {
      if (deciding.current || closed.current) return;
      const ticket = navigation.current;
      const opensSide =
        value === "toc" ||
        value === "notes" ||
        (typeof value === "object" && "paragraphs" in value);
      const proceed = () => {
        hideHud();
        advance();
        setSelection(null);
        setTypePage("main");
        if (opensSide) {
          setFirstParagraph(viewport.current?.snapshot().paragraphIndex);
          if (!pinned && canPin && pinRequested) beforeReflow();
          setPanel(null);
          setSide(value);
          return;
        }
        if (!pinned) setSide(null);
        setPanel(value);
      };
      if (value !== "notes" && (opensSide || !pinned))
        guard(proceed, () => navigation.current === ticket);
      else proceed();
    },
    [hideHud, pinned, canPin, pinRequested, beforeReflow, advance, guard],
  );
  const onDiscuss = useCallback(
    (paragraphs: number[]) => open({ paragraphs, chapterKey: chapter.key }),
    [open, chapter.key],
  );
  useImperativeHandle(
    reader.displayAction,
    () => () => {
      if (!blocked) open("typography");
    },
    [open, blocked],
  );
  const openImage = useCallback((src: string, alt: string) => open({ src, alt }), [open]);
  const openFinis = useCallback(() => {
    const now = performance.now();
    const liveMs =
      sessionActiveSince.current === null ? 0 : Math.max(0, now - sessionActiveSince.current);
    setFinisMeta({
      durationSeconds: Math.floor((sessionElapsedMs.current + liveMs) / 1000),
      completedAt: book.completedAt ?? (book.isFinished ? "" : ""),
    });
    open("finis");
  }, [open, book.completedAt, book.isFinished]);
  const isSelectionRevealed = useCallback(
    (value: Pick<PendingSelectionState, "paragraphIndex" | "spans">) => {
      const root = stage.current?.querySelector<HTMLElement>(".reader-track");
      return !!root && readerSpansRevealed(root, chapter, value);
    },
    [chapter],
  );
  function openBubble(bubble: CoReadingBubbleItem) {
    const { paragraphIndex } = bubble;
    const line = paragraphIndexFor(chapter).get(paragraphIndex);
    const exact = paragraphIndex === -1 ? chapter.title : bubble.quoteText;
    const start = bubble.charOffsetStart ?? line?.text.indexOf(exact) ?? 0;
    const startUtf16 = Math.max(0, start);
    open({
      excerpt: {
        chapterKey: chapter.key,
        paragraphIndex,
        startUtf16,
        endUtf16: startUtf16 + exact.length,
        exact,
        revealed: !line?.hasHeimu || isSelectionRevealed({ paragraphIndex }),
        mark: null,
        bubbleId: bubble.id,
      },
    });
  }
  function openExcerpt(target: PendingSelectionState | ReaderHighlightMark) {
    const selection = "activeMark" in target ? target : null;
    const mark = "activeMark" in target ? target.activeMark : target;
    const origin = selection
      ? chapter
      : (chapters.find((item) => item.key === mark?.chapterKey) ??
        chapters.find((item) => item.index === mark?.chapterIndex));
    const { paragraphIndex, startUtf16, endUtf16, spans } = target;
    const location = buildReaderNoteLocation({
      chapterKey: origin?.key ?? mark?.chapterKey ?? "",
      paragraphIndex,
      startUtf16,
      endUtf16,
      exact: selection?.excerptText ?? target.exact,
      ...(spans && { spans }),
    });
    open({
      excerpt: {
        ...location,
        revealed: origin === chapter && isSelectionRevealed(location),
        mark: mark && { id: mark.id, ...(mark.partition && { partition: mark.partition }) },
      },
    });
  }
  const select = useCallback(
    (value: PendingSelectionState) => {
      if (!isSelectionRevealed(value)) {
        reader.onNotify("黑幕内容未揭开，无法操作", "error");
        return;
      }
      hideHud();
      setSelection(value);
    },
    [hideHud, isSelectionRevealed, reader],
  );
  const clearHiddenSelection = useCallback(() => {
    setSelection((current) => {
      if (!current || isSelectionRevealed(current)) return current;
      window.getSelection()?.removeAllRanges();
      reader.onNotify("黑幕内容未揭开，已取消操作", "error");
      return null;
    });
  }, [isSelectionRevealed, reader]);
  const liveChapter = useRef<ReaderChapter | null>(null);
  useLayoutEffect(() => {
    liveChapter.current = chapter;
    return () => {
      liveChapter.current = null;
    };
  }, [chapter]);

  const requestShare = useCallback(
    (
      chosen: PendingSelectionState | null,
      destination: ShareRequest["destination"],
      quote: string,
    ): boolean => {
      if (
        reader.share ||
        book.origin !== "local" ||
        book.coReadingTakenDown ||
        chapter.deferred ||
        chapter.windowInvalidated?.aborted
      ) {
        if (book.origin === "coreading") {
          reader.onNotify("共读原文不能作为普通摘句分享，请使用共读批注");
        }
        return false;
      }
      if (
        chosen &&
        (chosen.excerptOnly || chosen.exact !== quote || !isSelectionRevealed(chosen))
      ) {
        clearHiddenSelection();
        return false;
      }
      if (!reader.onRequestShare) {
        if (destination === "circle")
          reader.onShareExcerptToCircle(
            quote,
            resolveReaderTitle({
              chapter,
              ...readerTitleContextAt(
                reader.logicalToc,
                chapter,
                chosen?.paragraphIndex,
                chosen?.startUtf16,
              ),
            }),
          );
        else reader.onSendExcerptToSalon?.(quote);
        return true;
      }
      const proof = chosen
        ? {
            paragraphIndex: chosen.paragraphIndex,
            startUtf16: chosen.startUtf16,
            endUtf16: chosen.endUtf16,
            exact: chosen.exact,
            spans: chosen.spans?.map(({ paragraphIndex, startUtf16, endUtf16 }) => ({
              paragraphIndex,
              startUtf16,
              endUtf16,
            })),
          }
        : null;
      const chapterKey = chapter.key;
      const chapterIndex = chapter.index;
      const bookId = book.id;
      const visible = () => {
        const ch = liveChapter.current;
        if (
          !ch ||
          ch.key !== chapterKey ||
          ch.index !== chapterIndex ||
          ch.deferred ||
          ch.windowInvalidated?.aborted ||
          !stage.current?.isConnected
        ) {
          return false;
        }
        if (!proof) return hudQuote(ch) === quote;
        const track = stage.current.querySelector<HTMLElement>(".reader-track");
        return (
          !!track && readerSpansRevealed(track, ch, proof) && quoteIsVisible(bookId, ch, proof)
        );
      };
      if (!visible()) return false;
      beforeReflow();
      viewport.current?.motion?.reset();
      if (!reader.onRequestShare({ destination, quote, chapterIndex, chapterKey, visible })) {
        return false;
      }
      advance();
      hideHud();
      return true;
    },
    [
      advance,
      beforeReflow,
      book.coReadingTakenDown,
      book.id,
      book.origin,
      chapter,
      clearHiddenSelection,
      hideHud,
      isSelectionRevealed,
      reader,
    ],
  );
  // An asynchronous action can finish after the reader opens another panel.
  const closePanel = () => {
    advance();
    if (typePinned) beforeReflow();
    setPanel((current) => (current === panel ? null : current));
  };
  const closeTypography = () => (typePage === "main" ? closePanel() : setTypePage("main"));
  const dismissSelection = () => {
    if (!selection) return false;
    advance();
    setSelection(null);
    window.getSelection()?.removeAllRanges();
    return true;
  };
  const loadingChapter = useRef<number | null>(null);
  // Recover manual spoiler flags when possible. A saved quote remains usable
  // if a missing original prevents reloading an evicted chapter.
  const excerptTarget =
    panel && typeof panel === "object" && "excerpt" in panel && !panel.useSavedQuote
      ? panel.excerpt
      : null;
  const excerptSource =
    excerptTarget && reader.onLoadChapter
      ? chapters.find((item) => item.key === excerptTarget.chapterKey)
      : undefined;
  const loadExcerpt = useEffectEvent(async (index: number) => {
    const ready = await hydrateChapter(index);
    if (!ready) throw new Error("Excerpt chapter unavailable");
  });
  useEffect(() => {
    if (!excerptSource?.deferred) return;
    const ticket = advance();
    loadingChapter.current = ticket;
    let cancelled = false;
    void loadExcerpt(excerptSource.index)
      .catch(() => {
        if (!cancelled && navigation.current === ticket && excerptTarget)
          setPanel({ excerpt: excerptTarget, useSavedQuote: true });
      })
      .finally(() => {
        if (loadingChapter.current === ticket) loadingChapter.current = null;
      });
    return () => {
      cancelled = true;
    };
  }, [excerptSource, excerptTarget, advance]);

  async function prefetchNeighbor(delta: -1 | 1) {
    // The shell publishes the new chapter window through the same callback as
    // navigation. Never let a speculative read supersede a foreground miss.
    if (
      loadingChapter.current !== null ||
      document.hidden ||
      comic ||
      inspecting ||
      modalPanel ||
      !reader.onLoadChapter
    )
      return false;
    const adjacent = chapters[ordinal + delta];
    if (!adjacent?.deferred) return false;
    try {
      const ready = await reader.onLoadChapter({ from: chapter.index, prefetch: delta });
      return !!ready && !ready.windowInvalidated?.aborted;
    } catch {
      return false;
    }
  }
  function navigate(
    input: ReturnPosition,
    mode: "jump" | "turn" | "back" | "strip" | OriginalJump,
    location?: ReaderLocation,
    countTurn = false,
    fromQueue = false,
  ): NavigationResult {
    const refused = { accepted: false } as const;
    const original = typeof mode === "object" ? mode : undefined;
    if (
      (inspecting && !original) ||
      closed.current ||
      deciding.current ||
      !surface.current?.isConnected
    )
      return refused;
    const keyed = input.chapterKey ? chapters.findIndex((ch) => ch.key === input.chapterKey) : -1;
    let next = keyed < 0 ? chapters.findIndex((ch) => ch.index === input.chapterIndex) : keyed;
    const first = chapters[next];
    if (
      original &&
      (!first ||
        !input.chapterKey ||
        first.key !== input.chapterKey ||
        first.index !== input.chapterIndex ||
        chapter.windowInvalidated?.aborted)
    ) {
      reader.onNotify("找不到原文位置");
      return refused;
    }
    if (!first) {
      reader.onNotify("找不到对应章节", "error");
      return refused;
    }
    let destination = first;
    if (destination.windowInvalidated?.aborted || (destination.deferred && !reader.onLoadChapter)) {
      reader.onNotify("章节加载失败，请重试", "error");
      return refused;
    }
    const ticket = advance();
    if (original) {
      const timer = window.setTimeout(() => {
        if (navigation.current === ticket) pendingOriginal.current?.("timeout");
      }, 30000);
      pendingOriginal.current = (result) => {
        window.clearTimeout(timer);
        pendingOriginal.current = null;
        if (result !== "applied") navigation.current++;
        original.settle?.(result);
      };
    }
    const waiting = fromQueue && !comic;
    if (!fromQueue) queue.reset();
    if (waiting) crossing.current = { ticket, key: destination.key };
    if (probeOwner.current && probeKey) {
      // Do not let an ordinary current-chapter load race the new destination.
      // If that jump fails, retry starts a new, independently owned probe.
      probeOwner.current = null;
      setProbe({ key: probeKey, status: "failed" });
    }
    viewport.current?.dismissCue?.();
    const valid = () =>
      !closed.current &&
      !!surface.current?.isConnected &&
      navigation.current === ticket &&
      (!original || !chapter.windowInvalidated?.aborted) &&
      (!waiting || crossing.current?.ticket === ticket) &&
      liveChapters.current[next]?.key === destination.key &&
      liveChapters.current[next]?.index === destination.index;
    const cancel = () => {
      if (original && navigation.current === ticket) pendingOriginal.current?.("unavailable");
      cancelCrossing(ticket);
    };
    const currentBody = (ready: ReaderChapter) =>
      valid() &&
      !ready.deferred &&
      !ready.windowInvalidated?.aborted &&
      ready.key === destination.key &&
      ready.index === destination.index &&
      (!ready.windowGeneration ||
        !liveChapters.current[next]?.windowGeneration ||
        liveChapters.current[next]?.windowGeneration === ready.windowGeneration);
    const display = (ready: ReaderChapter) => {
      const current = () => currentBody(ready);
      const resolved = location ? resolveLocation(location, [ready]) : undefined;
      const sourcePosition = original && resolveNoteOriginal(original.target, ready);
      if (
        resolved?.kind === "detached" ||
        (original && !sourcePosition) ||
        (mode === "back" &&
          input.endnote &&
          (input.endnote.chapterKey !== ready.key ||
            input.endnote.chapterIndex !== ready.index ||
            input.endnote.semanticGeneration !== ready.semanticGeneration))
      ) {
        reader.onNotify("找不到原文位置");
        return false;
      }
      const target = sourcePosition ??
        resolved?.position ?? {
          ...input,
          chapterIndex: ready.index,
          chapterKey: ready.key,
        };
      const active = crossing.current;
      if (active?.ticket === ticket) {
        active.key = ready.key;
        active.generation = ready.windowGeneration;
      }
      if (active?.ticket === ticket && ready.windowInvalidated) {
        const signal = ready.windowInvalidated;
        signal.addEventListener("abort", cancel, { once: true });
        active.detach = () => signal.removeEventListener("abort", cancel);
      }
      const proceed = () => {
        if (original) pendingOriginal.current?.("applied");
        setEndnoteReturn(null);
        if (resolved?.kind === "chapter" && resolved.notice) reader.onNotify(resolved.notice);
        restoreEntry.current =
          mode === "back" && (input.focusRef || input.endnote)
            ? { command: ticket, point: input }
            : null;
        if (mode === "jump" || original) {
          const point: ReturnPosition = original?.from
            ? {
                chapterIndex: original.from.chapterIndex,
                chapterKey: original.from.chapterKey,
                ...(original.from.page !== undefined && { page: original.from.page }),
                ...(original.from.scrollOffset !== undefined && {
                  scrollOffset: original.from.scrollOffset,
                }),
                endnote: original.from,
              }
            : {
                chapterIndex: chapter.index,
                chapterKey: chapter.key,
                ...viewport.current?.snapshot(),
                ...(original?.refId && { focusRef: original.refId }),
              };
          setHistory((stack) => [...stack, point]);
          setReturnHint({ chapter: ready.index, turns: 0 });
        }
        if (mode === "back") {
          setHistory((stack) => stack.slice(0, -1));
          setReturnHint(null);
        }
        if (mode !== "strip") {
          if (countTurn) rest.onPageTurn();
          hideHud();
          if (!typePinned) setPanel(null);
          if (!pinned) setSide(null);
          if (footnoteOpen) closeFootnote();
          if (selection) {
            setSelection(null);
            window.getSelection()?.removeAllRanges();
          }
        }
        setDisplayed({ position: target, command: ticket, body: ready });
        if (next !== ordinal) {
          reader.onChapterChange?.(target.chapterIndex);
          commit(next, mode === "turn" && next > ordinal ? chapter : undefined, target, ready);
        }
        if (!comic && (next === ordinal || target.landing === "chapter-end" || target.atEnd))
          checkpoint();
      };
      if (mode !== "strip" && !pinned) return guard(proceed, current, cancel);
      proceed();
      return true;
    };
    // Walk the original directory in one direction, sharing the ticket and
    // load deadline across all blanks. Explicit jumps still show empty chapters.
    const delta = next > ordinal ? 1 : -1;
    const visit = (body: ReaderChapter): boolean | "load" => {
      while (!body.deferred) {
        if (!currentBody(body)) return false;
        if (!waiting || hasReadableContent(body)) return display(body);
        const adjacent = chapters[next + delta];
        if (!adjacent) {
          reader.onNotify("本章无正文内容");
          return false;
        }
        next += delta;
        destination = adjacent;
        if (!valid()) return false;
        body = liveChapters.current[next]!;
      }
      return valid() && !body.windowInvalidated?.aborted ? "load" : false;
    };
    const result = visit(destination);
    if (!result) {
      cancel();
      return refused;
    }
    if (result === "load") {
      loadingChapter.current = ticket;
      const fail = () => {
        if (valid()) reader.onNotify("章节加载失败，请重试", "error");
        cancel();
      };
      const active = crossing.current;
      if (active?.ticket === ticket) active.timer = window.setTimeout(fail, 30000);
      const load = async () => {
        while (valid()) {
          const ready = await loadChapter(destination.index);
          if (!ready || ready.deferred || ready.windowInvalidated?.aborted) return fail();
          const result = visit(ready);
          if (!result) return cancel();
          if (result !== "load") return;
        }
        cancel();
      };
      void load()
        .catch(fail)
        .finally(() => {
          if (active?.ticket === ticket) window.clearTimeout(active.timer);
          if (loadingChapter.current === ticket) loadingChapter.current = null;
        });
    }
    return { accepted: true, ticket };
  }
  const jump = (location: ReaderLocation) => navigate(location, "jump", location);
  const jumpEndnote: EndnoteListProps["onJump"] = (target, from) =>
    new Promise((settle) => {
      if (
        blocked ||
        from.chapterKey !== chapter.key ||
        from.chapterIndex !== chapter.index ||
        from.semanticGeneration !== chapter.semanticGeneration
      ) {
        settle("cancelled");
        return;
      }
      const result = navigate(target, { target, from, settle });
      if (!result.accepted) settle("unavailable");
    });
  function viewOriginal(target: TextTarget, refId = preview?.reference.id) {
    if (image || chapter.windowInvalidated?.aborted) return;
    navigate(target, { target, refId });
  }
  useLayoutEffect(() => {
    openInternalLink.current = jump;
    originalLink.current = viewOriginal;
  });
  const priorChapter = previous && chapters.find((c) => c.index === previous.chapterIndex);
  const returnActions = {
    backTitle:
      previous &&
      (priorChapter
        ? resolveReaderTitle({
            chapter: priorChapter,
            ...readerTitleContextAt(
              reader.logicalToc,
              priorChapter,
              previous.paragraphIndex,
              previous.startUtf16,
            ),
            surface: "navigation",
          })
        : "返回原位置"),
    goBack: () => {
      if (previous) navigate(previous, "back");
    },
    clearHistory,
  };
  const lastJump = useRef<number | null>(null);
  const acceptJump = useEffectEvent(jump);
  useLayoutEffect(() => {
    const request = reader.jumpRequest;
    if (!request || lastJump.current === request.nonce || note || pending || panel === "memo")
      return;
    lastJump.current = request.nonce;
    if (!inspecting) acceptJump(request);
  }, [reader.jumpRequest, note, panel, pending, inspecting]);
  const before = comic ? layout.prev : ordinal - 1;
  const after = comic ? layout.next : ordinal + 1;
  function step(delta: -1 | 1, manual: boolean, fromQueue = false) {
    if (chapterState !== "empty" && !canTurn()) return;
    const index = delta > 0 ? after : before;
    const target = index === undefined ? undefined : chapters[index];
    if (!target) return;
    const result = navigate(
      {
        chapterIndex: target.index,
        chapterKey: target.key,
        ...(!comic && delta === -1 ? { landing: "chapter-end" as const } : {}),
      },
      manual && !previous ? "jump" : "turn",
      undefined,
      true,
      fromQueue,
    );
    if (result.accepted) return "chapter" as const;
    viewport.current?.motion?.rollback();
  }
  function canTurn() {
    const live = viewport.current;
    return (
      !closed.current &&
      !deciding.current &&
      !blocked &&
      !!live &&
      (comic || (live.placed === true && live.chapterKey === chapter.key))
    );
  }
  function performTurn(delta: -1 | 1) {
    const live = viewport.current;
    if (!live || !canTurn()) return;
    live.dismissCue?.();
    const index = delta > 0 ? after : before;
    const result = live.turn(delta, index !== undefined && !!chapters[index]);
    if (result === false) return step(delta, false, true);
    advance();
    hideHud();
    setReturnHint(afterPageTurn);
    rest.onPageTurn();
    if (result !== true) return result;
  }
  function turn(delta: -1 | 1) {
    if (blocked || deciding.current || (!crossing.current && !canTurn())) return false;
    pendingOriginal.current?.("cancelled");
    viewport.current?.dismissCue?.();
    return queue.push(delta);
  }
  const wheelTurn = useEffectEvent(turn);
  const wheelEnabled =
    !comic &&
    !blocked &&
    prefs.pageTurnMode !== "scroll" &&
    prefs.writingDirection !== "vertical-rl";
  useEffect(() => {
    const root = stage.current;
    if (!root || !wheelEnabled) return;
    const wheelState = createWheelTurnState();
    // useReaderInputs' capture handler leaves nested scrollers and controls
    // alone. Keep momentum on the stage across chapter remounts.
    const onWheel = (event: WheelEvent) => {
      if (document.querySelector('dialog[open], [aria-modal="true"], .inline-note-popover')) {
        Object.assign(wheelState, createWheelTurnState());
        return;
      }
      handleNormalizedWheelTurn(wheelState, event, root.clientHeight, {
        allowedFrameSelector: '.reader-frame[data-mode="paged"]',
        onTurn: (delta) => wheelTurn(delta),
      });
    };
    root.addEventListener("wheel", onWheel, { passive: false });
    return () => root.removeEventListener("wheel", onWheel);
  }, [wheelEnabled, command]);
  const leave: LeaveAction = (next, current) => {
    const ticket = navigation.current;
    const valid = () =>
      !closed.current && mayLeave.current && navigation.current === ticket && current();
    if (!valid() || deciding.current) return;
    guard(() => {
      closed.current = true;
      advance();
      probeOwner.current = null;
      queue.reset();
      flush();
      reader.onClose();
      next();
    }, valid);
  };
  useImperativeHandle(reader.leaveAction, () => leave);
  const leaveFromHud = () =>
    leave(
      () => {},
      () => true,
    );
  const back = (native = false) => {
    if (sharing) {
      if (shareTicket?.phase === "compose") dismissShare();
      return;
    }
    if (note) return;
    if (footnoteOpen) closeFootnote();
    else if (typePinned && dismissSelection()) return;
    else if (typePinned && menu) setMenu(false);
    else if (typePinned && hud) hideHud();
    else if (panel === "typography") closeTypography();
    else if (panel) closePanel();
    else if (dismissSelection()) return;
    else if (menu) setMenu(false);
    else if (hud) hideHud();
    else if (side && (!pinned || native)) closeSide();
    else leaveFromHud();
  };
  useBackHandler(!pending && !note && panel !== "memo" && !translationSheetOpen && !settings, () =>
    back(true),
  );
  useBackHandler(!!settings, closeSettings);
  async function bookmark() {
    try {
      const point = readingPoint(chapter, viewport.current?.snapshot());
      const { paragraphIndex, offsetUtf16 = 0 } = point;
      const current = bookmarkAtPosition(reader, chapter.index, paragraphIndex, offsetUtf16);
      const bookmarkId = current?.bookmarkId ?? current?.id;
      const paragraph =
        paragraphIndex === undefined ? undefined : paragraphIndexFor(chapter).get(paragraphIndex);
      const chapterTitle = resolveReaderTitle({
        chapter,
        ...readerTitleContextAt(reader.logicalToc, chapter, paragraphIndex, offsetUtf16),
        surface: "bookmark",
      });
      const excerpt =
        (!paragraph?.hasHeimu && paragraph?.text.slice(offsetUtf16)) ||
        chapter.paragraphs.find((p) => !p.hasHeimu && p.text.trim())?.text ||
        chapterTitle;
      const added = await reader.onToggleBookmark({
        ...point,
        chapterIndex: chapter.index,
        chapterKey: chapter.key,
        chapterTitle,
        ...(bookmarkId ? { bookmarkId } : {}),
        excerpt: excerptPrefix(excerpt, 60),
      });
      reader.onNotify(added ? "已添加书签" : "已移除书签");
    } catch {
      reader.onNotify("书签更新失败", "error");
    }
  }
  const imageTrigger = useRef<HTMLElement | null>(null);
  const inputs = useReaderInputs({
    active: !sharing && !pending && !inspecting,
    ownerKey: command,
    canTurn,
    zoomImage: (src, alt, gesture) =>
      open({
        src,
        alt,
        trigger: imageTrigger.current,
        ...(gesture ? { gesture } : { initialScale: 2 }),
      }),
    rtl: comic ? direction === "rtl" : prefs.writingDirection === "vertical-rl",
    blocked,
    swipe: comic
      ? direction !== "strip"
      : prefs.pageTurnMode !== "scroll" && prefs.writingDirection !== "vertical-rl",
    volume: prefs.volumeKeyTurn,
    oneHand: prefs.oneHandNextOnly,
    zone: display.zone,
    turn,
    queue,
    motion: () => viewport.current?.motion,
    // The drawer and dialog primitives handle Escape themselves.
    back: () => {
      const dialog = document.querySelector('dialog[open], [aria-modal="true"]');
      if (dialog && !surface.current?.contains(dialog)) return;
      if (image || typePinned || (!panel && (!side || pinned || temporary))) back();
    },
    toggle: () => setHud((value) => !value),
    dismissSelection,
    bookmark,
    search: () => open("search"),
    onInlineHit(x, y, coarse) {
      const root = stage.current;
      if (!root || comic) return false;
      const hit = resolveInlineHit(root, x, y, coarse);
      if (!hit) return false;
      if (hit.kind === "ambiguous") {
        if (!openInlineNoteGroup(hit.candidates, x, y)) {
          setHitChoices({ chapter, candidates: hit.candidates });
        }
        return true;
      }
      // Exact and closest hits each own one action. A nearby backlink is
      // still a preview until the user explicitly follows it.
      if (openInlineNoteGroup([hit], x, y) || openPreviewAt(hit.element, hit.kind === "exact"))
        return true;
      hit.element.click();
      return true;
    },
  });
  const png = {
    ...(reader.onSavePng && { onSavePng: reader.onSavePng }),
    ...(reader.onSharePng && { onSharePng: reader.onSharePng }),
    ...(reader.onCopyPng && { onCopyPng: reader.onCopyPng }),
  };
  const memo = () => open("memo");
  const surfaceContent = (
    <div
      ref={surface}
      data-reading-surface="true"
      data-reading-dark={isDark ? "true" : undefined}
      data-pane-pinned={pinned || typePinned || undefined}
      data-type-pinned={typePinned || undefined}
      className="ps-reader-root fixed inset-0 z-40 overflow-hidden bg-[var(--bg-sheet)] text-[var(--ink-primary)]"
      style={getReadingSurfaceCssVars(palette) as CSSProperties}
    >
      {custom && reader.customFonts && <custom.ReaderFontFaces fonts={reader.customFonts} />}
      <div
        {...inputs}
        className="reader-stage"
        data-reader-command={command}
        data-jump-target={
          (!position.resumed &&
            position.paragraphIndex !== undefined &&
            position.paragraphIndex >= 0) ||
          undefined
        }
        ref={stage}
        tabIndex={-1}
        role="region"
        aria-label={book.title}
        onPointerDownCapture={(event) => {
          if (event.isPrimary && !inspecting)
            imageTrigger.current = (event.target as Element).closest<HTMLElement>(
              "[data-reader-image]",
            );
          inputs.onPointerDownCapture(event);
        }}
        onMouseDownCapture={(event) => {
          // Keep pointer activation from focusing (and scrolling to) an inline
          // button before the dialog records the reader's previous focus.
          if ((event.target as Element).closest(".reader-internal-link, .inline-note-trigger"))
            event.preventDefault();
        }}
        onClickCapture={(event) => {
          const element = event.target as HTMLElement;
          if (element.closest(".inline-note-popover, .annotation-modal")) return;
          if (inspecting) {
            event.preventDefault();
            event.stopPropagation();
            return;
          }
          inputs.onClickCapture(event);
          if (!event.defaultPrevented)
            activateReaderPreview(event, () => openPreviewAt(element, true));
        }}
      >
        {comic ? (
          <ReaderComicView
            motionEnabled={prefs.pageTurnMode !== "none" && prefs.pageTurnMode !== "scroll"}
            pages={chapters}
            direction={direction}
            ordinal={ordinal}
            position={position}
            layout={layout}
            viewport={viewport}
            onVisible={(index) =>
              navigate({ chapterIndex: chapters[index]!.index, followStrip: true }, "strip")
            }
          />
        ) : (
          <ReaderCanvas
            display={display}
            key={chapter.key}
            command={command}
            onPlaced={acknowledge}
            reader={controls}
            readingFocus={readingFocus}
            focusFrozen={blocked}
            resumeCue={resumeCue === "on"}
            onOpenFootnote={openFootnote}
            onJumpFootnote={jumpFootnote}
            onJumpEndnote={jumpEndnote}
            endnoteReturnPoint={endnoteReturn}
            onLoadAnnotationBody={reader.onLoadAnnotationBody}
            onReparse={reader.onReparse}
            onNavigateInternal={navigateInternal}
            chapter={canvasChapter}
            ordinal={ordinal}
            position={position}
            viewport={viewport}
            activeFont={activeFont}
            chapterState={chapterState}
            onRetryChapter={retryCurrentChapter}
            onSelectionInvalidated={clearHiddenSelection}
            hudVisible={hud}
            obstructed={rest.visible || readingPaused}
            onPositionChange={checkpoint}
            onPrefetch={prefetchNeighbor}
            onProgress={setOverallPercent}
            onProgressSnapshot={setProgressSnapshot}
            onSelect={select}
            onImage={openImage}
            onDiscuss={onDiscuss}
            onNext={() => step(1, false)}
            onTurn={turn}
            translationMode={translation.mode}
            translationVersion={translation.translationVersion}
            translations={translation.translations}
            onRetryTranslation={translation.retryParagraph}
            onVisibleParagraph={translation.ensureAroundParagraph}
            bookmarked={chapterBookmarked}
            onToggleBookmark={bookmark}
            onFinish={() => {
              commit(ordinal, chapter);
              openFinis();
            }}
          />
        )}
      </div>
      {hitChoices && hitChoices.chapter === chapter && !chapter.windowInvalidated?.aborted && (
        <NoteDialog heading="选择操作" onClose={() => setHitChoices(null)}>
          {hitChoices.candidates.map(({ element, refId }, index) => (
            <button
              key={index}
              type="button"
              className="reader-action min-h-[44px] min-w-[44px] w-full text-start"
              onClick={() => {
                if (
                  refId === null ||
                  !element.dataset.inlineRefId ||
                  refId === element.dataset.inlineRefId
                )
                  chosenHit.current = { chapter, element };
                setHitChoices(null);
              }}
            >
              {element.matches(".reader-inline-bubble")
                ? "查看批注"
                : element.matches(".reader-internal-link")
                  ? "打开链接"
                  : "查看注释"}{" "}
              · 选项 {index + 1}
            </button>
          ))}
        </NoteDialog>
      )}
      {preview && preview.chapter === chapter && !chapter.windowInvalidated?.aborted && (
        <ReferencePopover
          preview={preview}
          load={reader.onLoadChapter}
          onViewOriginal={viewOriginal}
          scope={{
            bookId: book.id,
            chapters: displayedChapters,
            getPreviewWindow: reader.getPreviewWindow,
          }}
          close={() => setPreview((active) => (active === preview ? null : active))}
        />
      )}
      {pending && (
        <ConfirmDialog
          key={pending.id}
          title="放弃修改？"
          message="尚未保存的笔记修改会丢失。"
          actions={[{ value: "discard", label: "放弃修改", tone: "danger" }]}
          cancelLabel="继续编辑"
          onChoose={() => resolveDecision(pending.id, true)}
          onDismiss={() => resolveDecision(pending.id, false)}
        />
      )}
      {rest.visible && !hud && (
        <ReadingRestBanner
          message={rest.message}
          snooze={rest.snooze}
          dismiss={() => {
            rest.dismiss();
            setRestMinutes(0);
          }}
        />
      )}
      <BubbleDraftSession
        key={String(reader.isLoggedIn)}
        reader={controls}
        chapter={chapter}
        panel={side}
        editsRef={editsRef}
        openExcerpt={openExcerpt}
        returnActions={returnActions}
        firstParagraph={firstParagraph}
        openBubble={openBubble}
        close={closeSide}
        jump={jump}
        openMemo={memo}
        paneMode={{
          pinned,
          canPin,
          blocked: temporary,
          togglePin: () => {
            beforeReflow();
            setPinRequested(!pinned);
          },
        }}
      />
      {hud && (
        <ReaderHud
          display={display}
          minutes={minutes}
          reader={controls}
          viewport={viewport}
          ordinal={ordinal}
          comic={comic}
          comicGroup={layout.groupFor}
          overallPercent={comic ? layout.completionPercent : overallPercent}
          progressSnapshot={comic ? null : progressSnapshot}
          menuOpen={menu}
          setMenu={setMenu}
          restMinutes={restMinutes}
          setRestMinutes={setRestMinutes}
          openDrawer={(kind: ReaderDrawerKind) => open(kind)}
          openDisplaySettings={() => {
            open("typography");
            setTypePage("display");
          }}
          requestShare={(destination, quote) => requestShare(null, destination, quote)}
          openMemo={memo}
          openFinis={openFinis}
          openTranslation={() => {
            hideHud();
            setTranslationSheetOpen(true);
          }}
          translationActive={translation.mode !== "off"}
          leave={leaveFromHud}
          bookmark={bookmark}
          {...returnActions}
          jump={(chapterIndex, chapterFraction) =>
            navigate({ chapterIndex, chapterFraction }, "jump")
          }
          step={(delta) => (layout.fitWidth ? turn(delta) : step(delta, true))}
          canStep={[
            (layout.fitWidth && layout.pan.up) || (before !== undefined && before >= 0),
            (layout.fitWidth && layout.pan.down) ||
              (after !== undefined && after < chapters.length),
          ]}
        />
      )}
      {!hud && !blocked && (
        <ReaderReturnChip
          backTitle={returnActions.backTitle}
          goBack={returnActions.goBack}
          hidden={!returnHint}
          dismiss={() => setReturnHint(null)}
        />
      )}
      {selection && (
        <ReaderSelection
          reader={controls}
          selection={selection}
          setSelection={setSelection}
          chapter={chapter}
          requestShare={(destination, quote) => requestShare(selection, destination, quote)}
          edit={(target) => setNote({ editorInstanceId: ++nextEditorId.current, target })}
          translate={() => {
            if (comic || !isSelectionRevealed(selection)) return clearHiddenSelection();
            hideHud();
            const { paragraphIndex, startUtf16, endUtf16, exact } = selection;
            setTranslationSource({ paragraphIndex, startUtf16, endUtf16, exact });
            setTranslationSheetOpen(true);
          }}
          lookup={(term) =>
            isSelectionRevealed(selection)
              ? open({
                  term,
                  at: { chapterIndex: chapter.index, paragraphIndex: selection.paragraphIndex },
                })
              : clearHiddenSelection()
          }
          excerpt={openExcerpt}
        />
      )}
      {note && (
        <ReaderNoteEditor
          key={note.editorInstanceId}
          reader={{
            ...reader,
            onCreateCoReadingBubble: (input) =>
              reader.onCreateCoReadingBubble({
                ...input,
                charOffsetStart: note.target.startUtf16,
                charOffsetEnd: note.target.endUtf16,
                quotePrefix: note.target.prefix,
                quoteSuffix: note.target.suffix,
              }),
          }}
          target={note.target}
          close={() =>
            setNote((current) =>
              current?.editorInstanceId === note.editorInstanceId ? null : current,
            )
          }
        />
      )}
      <Suspense fallback={loading}>
        {panel === "typography" ? (
          <ReaderTypographyDrawer
            {...(reader.onRemoveCustomFonts && { onRemoveCustomFonts: reader.onRemoveCustomFonts })}
            pin={
              canPin && !side
                ? {
                    active: typePinned,
                    blocked: !!(note || selection || menu || footnoteOpen || sharing),
                    toggle: () => {
                      beforeReflow();
                      setPinType(!typePinned);
                    },
                  }
                : undefined
            }
            display={display}
            reader={controls}
            page={typePage}
            setPage={setTypePage}
            sample={sampleSentence(chapter.paragraphs)}
            fonts={fonts}
            activeFont={activeFont}
            readingFocus={readingFocus}
            onReadingFocusChange={setReadingFocus}
            resumeCue={resumeCue === "on"}
            onResumeCueChange={(value) => setResumeCue(value ? "on" : "off")}
            direction={comic ? direction : null}
            comicDisplay={layout.display}
            setDirection={(value) => {
              setDirection(value);
              setDisplayed({ command: advance(), position: { chapterIndex: chapter.index } });
            }}
            close={closeTypography}
          />
        ) : panel === "finis" ? (
          <FinisBookplateModal
            open
            onClose={closePanel}
            bookId={book.id}
            bookTitle={book.title}
            author={book.author}
            stableIdentity={book.stableIdentity}
            format={book.format}
            origin={book.origin}
            finished={book.isFinished}
            {...(book.coReadingBookId ? { coReadingBookId: book.coReadingBookId } : {})}
            {...(book.coReadingSlug ? { coReadingSlug: book.coReadingSlug } : {})}
            {...(book.coReadingScope ? { coReadingScope: book.coReadingScope } : {})}
            {...(finisMeta
              ? {
                  durationSeconds: finisMeta.durationSeconds,
                  ...(finisMeta.completedAt ? { completedAt: finisMeta.completedAt } : {}),
                }
              : {})}
            {...(book.completedAt ? { completedAt: book.completedAt } : {})}
            {...(book.bookMemo ? { bookMemo: book.bookMemo } : {})}
            {...png}
          />
        ) : excerptSource?.deferred ? (
          loading
        ) : panel && typeof panel === "object" && "excerpt" in panel ? (
          <ExcerptCardModal
            activeFont={activeFont}
            open
            onClose={closePanel}
            {...readerExcerptProps(controls, panel.excerpt)}
            brandKind={book.origin === "coreading" ? "coreading" : "local"}
            bookTitle={book.title}
            author={book.author}
            {...png}
          />
        ) : panel && typeof panel === "object" && "src" in panel ? (
          <ImageLightbox
            {...panel}
            canSave={!book.coReadingTakenDown}
            onSavePng={reader.onSavePng}
            onNotify={reader.onNotify}
            onClose={closePanel}
          />
        ) : panel ? (
          <ReaderSideDrawers
            editsRef={editsRef}
            reader={reader}
            dictionary={{
              refreshKey: dictionaryRefresh,
              onOpenSettings: () => setSettings("dictionary"),
            }}
            panel={panel}
            chapter={chapter}
            openBubble={openBubble}
            returnActions={returnActions}
            openExcerpt={openExcerpt}
            onPreviewImage={(src, alt) => openImage(src, alt)}
            close={closePanel}
            jump={jump}
            openMemo={memo}
          />
        ) : null}
      </Suspense>
      <ReaderTranslationSheet
        open={translationSheetOpen}
        mode={translation.mode}
        targetLang={translation.targetLang}
        isConfigured={translation.isConfigured}
        providerName={translation.providerName}
        isCoReading={book.origin === "coreading"}
        onModeChange={translation.setMode}
        onTargetLangChange={translation.setTargetLang}
        controls={translation.controls}
        selection={
          translationSource
            ? { original: translationSource.exact, result: translation.selection, retry: translate }
            : undefined
        }
        onOpenSettings={() => setSettings("translation")}
        onClose={closeTranslation}
      />
      {settings && (
        <WarmDrawer
          open
          title={settings === "dictionary" ? "离线词典管理" : "翻译设置"}
          onClose={closeSettings}
        >
          <ReaderPanelErrorBoundary onClose={closeSettings}>
            <Suspense fallback={<p role="status">正在加载设置…</p>}>
              {settings === "dictionary" ? (
                <DictionaryManagerPanel onNotify={reader.onNotify} />
              ) : (
                <TranslationSettingsPanel onNotify={reader.onNotify} />
              )}
            </Suspense>
          </ReaderPanelErrorBoundary>
        </WarmDrawer>
      )}
      {translation.needsCoReadingConfirm && (
        <ConfirmDialog<"confirm">
          title="使用自有接口翻译共读书"
          message={`开启翻译后，你阅读到的章节段落会分批直接发送至你自行配置的接口${translation.providerName ? `（${translation.providerName}）` : ""}，不经过破晓服务器。确定开启吗？`}
          cancelLabel="取消"
          actions={[{ value: "confirm", label: "开启翻译", tone: "default" }]}
          onChoose={() => translation.confirmCoReadingTranslation()}
          onDismiss={() => {
            translation.dismissCoReadingConfirm();
            if (translationSource) closeTranslation();
          }}
        />
      )}
      {shareTicket?.phase === "compose" && reader.onPublishShare && (
        <WarmDrawer
          key={shareTicket.id}
          open
          presentation="reading"
          scrimLight
          autoHeightDesktop
          maxHeightClass="max-h-[92dvh]"
          title={shareTicket.destination === "circle" ? "分享到书友圈" : "发到展厅随笔"}
          onClose={dismissShare}
        >
          <ReaderPanelErrorBoundary onClose={dismissShare}>
            <Suspense
              fallback={
                <p role="status" className="ps-ui-label py-6 text-center">
                  正在加载编辑器…
                </p>
              }
            >
              <ReaderShareComposer
                ticket={shareTicket}
                book={book}
                offline={!!reader.shareOffline}
                onCancel={dismissShare}
                onPublish={reader.onPublishShare}
              />
            </Suspense>
          </ReaderPanelErrorBoundary>
        </WarmDrawer>
      )}
    </div>
  );
  return (
    <ReadingPaletteContext.Provider value={palette}>
      <NoteEditsContext value={edits}>{surfaceContent}</NoteEditsContext>
    </ReadingPaletteContext.Provider>
  );
}

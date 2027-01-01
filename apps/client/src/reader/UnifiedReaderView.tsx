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
import type { ReadingProgressSnapshot } from "@powlshaw/reader-core";
import { validChapter, type ChapterRequest } from "./book-window";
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
import { openInlineNoteGroup } from "./InlineNote";
import { resolveInlineHit } from "./inlineHitTest";
import type { ReaderInternalTarget, ReaderNavigationKind } from "@powlshaw/contracts";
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
  readonly chapters: readonly ReaderChapter[];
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
  const [history, setHistory] = useState<readonly ReaderPosition[]>([]);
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
  const [footnoteOpen, setFootnoteOpen] = useState(false);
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
  const temporary = !!(
    pending ||
    modalPanel ||
    note ||
    selection ||
    menu ||
    footnoteOpen ||
    settings ||
    translationSheetOpen ||
    translation.needsCoReadingConfirm ||
    sharing
  );
  const blocked = temporary || (!!side && !pinned);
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
    paused: blocked,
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
  const openFootnote = useCallback(() => {
    hideHud();
    setFootnoteOpen(true);
  }, [hideHud]);
  const closeFootnote = () => {
    stage.current
      ?.querySelector<HTMLButtonElement>('.inline-note-trigger[aria-expanded="true"]')
      ?.click();
    setFootnoteOpen(false);
  };
  useLayoutEffect(() => {
    if (!footnoteOpen) return;
    const trigger = stage.current?.querySelector('.inline-note-trigger[aria-expanded="true"]');
    if (!trigger) {
      setFootnoteOpen(false);
      return;
    }
    const observer = new MutationObserver(() => {
      if (trigger.getAttribute("aria-expanded") !== "true") setFootnoteOpen(false);
    });
    observer.observe(trigger, { attributes: true, attributeFilter: ["aria-expanded"] });
    return () => observer.disconnect();
  }, [footnoteOpen, chapter.key]);
  const jumpFromNote = useCallback(
    (chapterIndex: number, paragraphIndex: number, startUtf16 = 0) => {
      openNoteDestination.current({
        chapterIndex,
        paragraphIndex,
        startUtf16,
        status: "attached",
      });
    },
    [],
  );
  const openNoteBack = useRef<() => void>(() => {});
  const navigateInternal = useCallback(
    (target: ReaderInternalTarget, kind: ReaderNavigationKind) => {
      if (target.type === "auxiliary") return;
      hideHud();
      if (target.type === "text") {
        openNoteDestination.current({
          chapterIndex: target.chapterIndex,
          chapterKey: target.chapterKey,
          paragraphIndex: target.paragraphIndex,
          startUtf16: target.startUtf16,
          status: "attached",
        });
        return;
      }
      if (kind === "backlink" && history.length) {
        const last = history.at(-1);
        if (last && last.chapterIndex === target.chapterIndex) {
          openNoteBack.current();
          return;
        }
      }
      openNoteDestination.current({
        chapterIndex: target.chapterIndex,
        chapterKey: target.chapterKey,
        status: "attached",
      });
    },
    [hideHud, history],
  );
  const openNoteDestination = useRef<(location: ReaderLocation) => void>(() => {});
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
    if (crossing.current) cancelCrossing(crossing.current.ticket);
    return ++navigation.current;
  }, [cancelCrossing]);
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
        if (destination === "circle") reader.onShareExcerptToCircle(quote, chapter.title);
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
    input: ReaderPosition,
    mode: "jump" | "turn" | "back" | "strip",
    location?: ReaderLocation,
    countTurn = false,
    fromQueue = false,
  ): NavigationResult {
    const refused = { accepted: false } as const;
    if (closed.current || deciding.current || !surface.current?.isConnected) return refused;
    const keyed = input.chapterKey ? chapters.findIndex((ch) => ch.key === input.chapterKey) : -1;
    let next = keyed < 0 ? chapters.findIndex((ch) => ch.index === input.chapterIndex) : keyed;
    const first = chapters[next];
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
      (!waiting || crossing.current?.ticket === ticket) &&
      liveChapters.current[next]?.key === destination.key &&
      liveChapters.current[next]?.index === destination.index;
    const cancel = () => cancelCrossing(ticket);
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
      if (resolved?.kind === "detached") {
        reader.onNotify("找不到原文位置");
        return false;
      }
      const target = resolved?.position ?? {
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
        if (resolved?.kind === "chapter" && resolved.notice) reader.onNotify(resolved.notice);
        if (mode === "jump") {
          const point = {
            chapterIndex: chapter.index,
            chapterKey: chapter.key,
            ...viewport.current?.snapshot(),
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
  useLayoutEffect(() => {
    openNoteDestination.current = jump;
  });
  const returnActions = {
    backTitle:
      previous && (chapters.find((c) => c.index === previous.chapterIndex)?.title ?? "返回原位置"),
    goBack: () => {
      if (previous) navigate(previous, "back");
    },
    clearHistory,
  };
  useLayoutEffect(() => {
    openNoteBack.current = returnActions.goBack;
  });
  const lastJump = useRef<number | null>(null);
  const acceptJump = useEffectEvent(jump);
  useLayoutEffect(() => {
    const request = reader.jumpRequest;
    if (!request || lastJump.current === request.nonce || note || pending || panel === "memo")
      return;
    lastJump.current = request.nonce;
    acceptJump(request);
  }, [reader.jumpRequest, note, panel, pending]);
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
      const excerpt =
        (!paragraph?.hasHeimu && paragraph?.text.slice(offsetUtf16)) ||
        chapter.paragraphs.find((p) => !p.hasHeimu && p.text.trim())?.text ||
        chapter.title;
      const added = await reader.onToggleBookmark({
        ...point,
        chapterIndex: chapter.index,
        chapterKey: chapter.key,
        chapterTitle: chapter.title,
        ...(bookmarkId ? { bookmarkId } : {}),
        excerpt: excerptPrefix(excerpt, 60),
      });
      reader.onNotify(added ? "已添加书签" : "已移除书签");
    } catch {
      reader.onNotify("书签更新失败", "error");
    }
  }
  const image = panel && typeof panel === "object" && "src" in panel ? panel : null;
  const inputs = useReaderInputs({
    active: !sharing && !pending,
    ownerKey: command,
    canTurn,
    zoomImage: (src, alt, gesture) =>
      open({ src, alt, ...(gesture ? { gesture } : { initialScale: 2 }) }),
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
        if (openInlineNoteGroup(hit.candidates, x, y)) return true;
        hit.candidates[0]?.element.click();
        return true;
      }
      if (openInlineNoteGroup([hit], x, y)) return true;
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
        onClickCapture={(event) => {
          if ((event.target as Element).closest(".inline-note-popover")) return;
          if (
            !footnoteOpen ||
            (event.target as Element)
              .closest(".inline-note-host")
              ?.querySelector('[aria-expanded="true"]')
          )
            return inputs.onClickCapture(event);
          event.preventDefault();
          event.stopPropagation();
          closeFootnote();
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
            onJumpFootnote={jumpFromNote}
            onNavigateInternal={navigateInternal}
            chapter={chapter}
            ordinal={ordinal}
            position={position}
            viewport={viewport}
            activeFont={activeFont}
            chapterState={chapterState}
            onRetryChapter={retryCurrentChapter}
            onSelectionInvalidated={clearHiddenSelection}
            hudVisible={hud}
            obstructed={rest.visible || blocked}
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

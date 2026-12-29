import { useReaderDisplay, useReaderIdle, useReadingMinutes } from "./ReaderDisplay";
import { sampleSentence, useReaderFont } from "../lib/local-fonts";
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
  type Ref,
  type ReactNode,
} from "react";
import { Stamp } from "@/components/primitives";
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
const ReaderTypographyDrawer = lazy(async () => ({
  default: (await loadTypography()).ReaderTypographyDrawer,
}));
const ReaderShareComposer = lazy(() =>
  import("./ReaderShareComposer").then((m) => ({ default: m.ReaderShareComposer })),
);

type NoteEdits = ReturnType<typeof import("./ReaderSideDrawers").createNoteEdits>;
let sideDrawersModule: Promise<typeof import("./ReaderSideDrawers")> | undefined;
const loadSideDrawers = () => {
  const pending = (sideDrawersModule ??= import("./ReaderSideDrawers"));
  void pending.catch(() => {
    if (sideDrawersModule === pending) sideDrawersModule = undefined;
  });
  return pending;
};
const ReaderSideDrawers = lazy(async () => {
  const {
    ReaderSideDrawers: Drawers,
    BubbleDraftContext,
    createNoteEdits,
  } = await loadSideDrawers();
  type Props = ComponentProps<typeof Drawers> & {
    drafts?: ContextType<typeof BubbleDraftContext>;
    editsRef?: Ref<NoteEdits>;
  };
  function SideDrawers({ drafts, editsRef, ...props }: Props) {
    const [edits] = useState(createNoteEdits);
    useImperativeHandle(editsRef, () => edits, [edits]);
    return (
      <BubbleDraftContext value={drafts ?? null}>
        <Drawers {...props} noteEdits={edits} />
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

export interface UnifiedReaderViewProps {
  readonly displayAction?: import("react").Ref<() => void>;
  readonly book: ShelfBook;
  readonly chapters: readonly ReaderChapter[];
  readonly marks: readonly ReaderHighlightMark[];
  readonly bookmarks: readonly ReaderBookmark[];
  readonly coReadingBubbles: readonly CoReadingBubbleItem[];
  readonly initialChapterIndex?: number;
  readonly initialLocation?: ReaderLocation | null;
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

class ShareEditorErrorBoundary extends Component<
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
          编辑器加载失败
        </p>
        <button type="button" className="reader-action" onClick={this.props.onClose}>
          返回阅读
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
      <Suspense fallback={loading}>
        <ReaderSession reader={props} />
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
  const hydrateChapter = useEffectEvent(async (index: number) => {
    const ready = await reader.onLoadChapter?.(index);
    if (!ready || ready.windowInvalidated?.aborted) return;
    return comic ? ready : withDisplayParagraphs(ready);
  });
  const custom =
    reader.customFonts?.length || reader.prefs.fontKey.length === 32 ? use(loadTypography()) : null;
  const fonts = useMemo(
    () => custom?.readingFonts(reader.customFonts, reader.prefs.fontKey) ?? READING_FONT_PRESETS,
    [custom, reader.customFonts, reader.prefs.fontKey],
  );
  const activeFont = useReaderFont(reader.prefs.fontKey, fonts, reader.onNotify);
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

  // The opening target belongs to this session. Progress refreshes must not undo a manual jump.
  const [opening] = useState(() => {
    const location = reader.initialLocation ?? {
      chapterIndex: reader.initialChapterIndex ?? book.currentChapterIndex,
      paragraphIndex: reader.initialParagraphIndex ?? -1,
    };
    const target = resolveLocation(location, chapters);
    if (
      book.currentChapterIndex === 0 &&
      target.position?.chapterIndex === 0 &&
      (location.paragraphIndex ?? -1) < 0
    ) {
      const first = chapters.find((ch) => (comic && ch.imageUrl) || hasReadableContent(ch));
      if (first && first.index !== 0)
        return resolveLocation({ chapterIndex: first.index }, chapters);
    }
    return target;
  });
  const [position, setPosition] = useState<ReaderPosition>(
    () =>
      (opening.position && {
        ...opening.position,
        ...(reader.initialLocation?.resumed && { resumed: true }),
      }) ?? {
        chapterIndex: book.currentChapterIndex,
      },
  );
  const ordinal = Math.max(
    0,
    chapters.findIndex((ch) => ch.index === position.chapterIndex),
  );
  const chapter = chapters[ordinal]!;
  const prefs = useMemo(() => {
    const p = reader.prefs;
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
  }, [reader.prefs, reader.publisherEdits, chapter.publisher]);
  const [chapterLoad, setChapterLoad] = useState<{
    key: string;
    status: "idle" | "loading" | "failed" | "ready";
  }>({ key: chapter.key, status: "idle" });
  const [retryChapter, setRetryChapter] = useState(0);
  const [probingFreshOpen, setProbingFreshOpen] = useState(false);
  const probeStarted = useRef(false);
  useEffect(() => {
    if (!chapter.deferred) {
      setChapterLoad((current) =>
        current.key === chapter.key && current.status === "ready"
          ? current
          : { key: chapter.key, status: "ready" },
      );
      return;
    }
    let active = true;
    setChapterLoad({ key: chapter.key, status: "loading" });
    void hydrateChapter(chapter.index)
      .then((ready) => {
        if (active) setChapterLoad({ key: chapter.key, status: ready ? "ready" : "failed" });
      })
      .catch(() => {
        if (active) setChapterLoad({ key: chapter.key, status: "failed" });
      });
    return () => {
      active = false;
    };
  }, [chapter.deferred, chapter.index, chapter.key, retryChapter]);
  const freshOpen =
    !reader.initialLocation &&
    reader.initialChapterIndex === undefined &&
    book.currentChapterIndex === 0;
  useEffect(() => {
    if (
      !freshOpen ||
      probeStarted.current ||
      !reader.onLoadChapter ||
      hasReadableContent(chapters[0]!)
    )
      return;
    probeStarted.current = true;
    let active = true;
    setProbingFreshOpen(true);
    void (async () => {
      try {
        for (let ordinal = 0; ordinal < Math.min(chapters.length, 4); ordinal++) {
          const entry = chapters[ordinal];
          if (!entry) break;
          const ready = entry.deferred ? await hydrateChapter(entry.index) : entry;
          if (ready && hasReadableContent(ready)) {
            if (active)
              setPosition((current) =>
                current.chapterIndex === 0 ? { chapterIndex: ready.index } : current,
              );
            break;
          }
        }
      } finally {
        if (active) setProbingFreshOpen(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [chapters, freshOpen]);
  const chapterState = chapter.deferred
    ? chapterLoad.key === chapter.key && chapterLoad.status === "failed"
      ? "failed"
      : chapterLoad.key === chapter.key && chapterLoad.status === "loading"
        ? "loading"
        : "deferred"
    : probingFreshOpen && !hasReadableContent(chapter)
      ? "loading"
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
  const announceOpening = useEffectEvent(() => {
    if (!document.querySelector('dialog[open], [aria-modal="true"]'))
      stage.current?.focus({ preventScroll: true });
    reader.onActiveBookId?.(book.id);
    if (opening.kind === "chapter" && opening.notice) reader.onNotify(opening.notice);
    if (opening.kind === "detached") reader.onNotify("找不到原文位置");
    if (chapter.index !== (reader.initialChapterIndex ?? book.currentChapterIndex))
      reader.onChapterChange?.(chapter.index);
  });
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
  const minutes = useReadingMinutes();
  const controls = {
    ...reader,
    prefs,
    chrome,
    chapters,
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
  const noteEdits = useRef<NoteEdits>(null);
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
  const temporary = !!(modalPanel || note || selection || menu || footnoteOpen || sharing);
  const blocked = temporary || (!!side && !pinned);
  // The selection dock replaces Android ActionMode and must keep it suppressed.
  useReaderSelectionMenu(
    surface,
    reader.onSelectionMenuSuppressed,
    !!(modalPanel || note || (side && !pinned) || menu || footnoteOpen || sharing),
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

  const { commit, checkpoint } = useReadingProgress(controls, ordinal, { viewport });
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
  const jumpFromNote = useCallback((chapterIndex: number, paragraphIndex: number) => {
    openNoteDestination.current({
      chapterIndex,
      paragraphIndex,
      startUtf16: 0,
      status: "attached",
    });
  }, []);
  const openNoteDestination = useRef<(location: ReaderLocation) => void>(() => {});
  const closeSide = () => {
    if (noteEdits.current?.confirmClose() === false) return;
    navigation.current++;
    if (pinned) {
      beforeReflow();
      stage.current?.focus({ preventScroll: true });
    }
    setSide(null);
  };
  const [firstParagraph, setFirstParagraph] = useState<number>();
  const open = useCallback(
    (value: Overlay) => {
      const opensSide =
        value === "toc" ||
        value === "notes" ||
        (typeof value === "object" && "paragraphs" in value);
      if (
        value !== "notes" &&
        (opensSide || !pinned) &&
        noteEdits.current?.confirmClose() === false
      )
        return;
      hideHud();
      navigation.current++;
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
    },
    [hideHud, pinned, canPin, pinRequested, beforeReflow],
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
      completedAt: new Date().toISOString(),
    });
    open("finis");
  }, [open]);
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
      ++navigation.current;
      hideHud();
      return true;
    },
    [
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
    navigation.current++;
    if (typePinned) beforeReflow();
    setPanel((current) => (current === panel ? null : current));
  };
  const closeTypography = () => (typePage === "main" ? closePanel() : setTypePage("main"));
  const dismissSelection = () => {
    if (!selection) return false;
    navigation.current++;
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
    const ticket = ++navigation.current;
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
  }, [excerptSource, excerptTarget]);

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
  ) {
    if (mode !== "turn") queue.reset();
    const ticket = ++navigation.current;
    const keyed = input.chapterKey ? chapters.findIndex((ch) => ch.key === input.chapterKey) : -1;
    const next = keyed < 0 ? chapters.findIndex((ch) => ch.index === input.chapterIndex) : keyed;
    const entry = chapters[next];
    if (!entry) {
      reader.onNotify("找不到对应章节", "error");
      return;
    }
    function display(ready: ReaderChapter) {
      if (navigation.current !== ticket) return;
      const resolved = location ? resolveLocation(location, [ready]) : undefined;
      if (resolved?.kind === "detached") {
        reader.onNotify("找不到原文位置");
        return;
      }
      if (resolved?.kind === "chapter" && resolved.notice) reader.onNotify(resolved.notice);
      const target = resolved?.position ?? input;
      if (mode !== "strip" && !pinned && noteEdits.current?.confirmClose() === false) return;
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
        if (!typePinned) closePanel();
        if (!pinned) setSide(null);
        if (footnoteOpen) closeFootnote();
        dismissSelection();
      }
      setPosition(target);
      if (next !== ordinal) {
        reader.onChapterChange?.(target.chapterIndex);
        commit(next, mode === "turn" && next > ordinal ? chapter : undefined, target, ready);
      }
      // Resolve the previous chapter's last page after its layout has mounted.
      if (!comic && (next === ordinal || target.landing === "chapter-end" || target.atEnd))
        checkpoint();
    }
    if (!entry.deferred && !entry.windowInvalidated?.aborted) return display(entry);
    if (!reader.onLoadChapter) return;
    loadingChapter.current = ticket;
    void hydrateChapter(entry.index)
      .then((ready) => {
        if (ready && !ready.windowInvalidated?.aborted && surface.current) display(ready);
        else if (navigation.current === ticket) queue.reset();
      })
      .catch(() => {
        if (navigation.current === ticket && surface.current) {
          queue.reset();
          reader.onNotify("章节加载失败，请重试", "error");
        }
      })
      .then(
        () => {
          if (loadingChapter.current === ticket) loadingChapter.current = null;
        },
        () => {
          if (loadingChapter.current === ticket) loadingChapter.current = null;
        },
      );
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
  const lastJump = useRef<number | null>(null);
  const acceptJump = useEffectEvent(jump);
  useLayoutEffect(() => {
    const request = reader.jumpRequest;
    if (!request || lastJump.current === request.nonce || note || panel === "memo") return;
    lastJump.current = request.nonce;
    acceptJump(request);
  }, [reader.jumpRequest, note, panel]);
  const before = comic ? layout.prev : ordinal - 1;
  const after = comic ? layout.next : ordinal + 1;
  function step(delta: -1 | 1, manual: boolean) {
    const index = delta > 0 ? after : before;
    const target = index === undefined ? undefined : chapters[index];
    if (target) {
      navigate(
        {
          chapterIndex: target.index,
          ...(!comic && delta === -1 ? { landing: "chapter-end" } : {}),
        },
        manual && !previous ? "jump" : "turn",
        undefined,
        true,
      );
      return "chapter" as const;
    }
  }
  const queue = useTurnQueue(
    (delta) => {
      ++navigation.current;
      dismissSelection();
      const index = delta > 0 ? after : before;
      const result = viewport.current?.turn(delta, index !== undefined && !!chapters[index]);
      if (!result) return step(delta, false);
      hideHud();
      setReturnHint(afterPageTurn);
      rest.onPageTurn();
      if (result !== true) return result;
    },
    chapter.key,
    blocked,
  );
  const turn = queue.push;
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
      if (document.querySelector('dialog[open], [aria-modal="true"], .inline-note-popover')) return;
      handleNormalizedWheelTurn(wheelState, event, root.clientHeight, {
        allowedFrameSelector: '.reader-frame[data-mode="paged"]',
        onTurn: (delta) => wheelTurn(delta),
      });
    };
    root.addEventListener("wheel", onWheel, { passive: false });
    return () => root.removeEventListener("wheel", onWheel);
  }, [wheelEnabled]);
  const leave = () => {
    if (sharing) return;
    if (noteEdits.current?.confirmClose() === false) return;
    ++navigation.current;
    commit(ordinal);
    reader.onClose();
  };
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
    else leave();
  };
  useBackHandler(!note && panel !== "memo", () => back(true));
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
    active: !sharing,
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
            reader={controls}
            readingFocus={readingFocus}
            focusFrozen={blocked}
            resumeCue={resumeCue === "on"}
            onOpenFootnote={openFootnote}
            onJumpFootnote={jumpFromNote}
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
            onDiscuss={(paragraphs) => open({ paragraphs, chapterKey: chapter.key })}
            onNext={() => step(1, false)}
            onTurn={turn}
            onFinish={() => {
              commit(ordinal, chapter);
              openFinis();
            }}
          />
        )}
      </div>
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
        editsRef={noteEdits}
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
          leave={leave}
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
              setPosition({ chapterIndex: chapter.index });
            }}
            close={closeTypography}
          />
        ) : panel === "finis" ? (
          <FinisBookplateModal
            open
            onClose={closePanel}
            bookTitle={book.title}
            author={book.author}
            {...(finisMeta
              ? {
                  durationSeconds: finisMeta.durationSeconds,
                  completedAt: finisMeta.completedAt,
                }
              : {})}
            {...(book.bookMemo ? { reflection: book.bookMemo } : {})}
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
            bookTitle={book.title}
            author={book.author}
            {...png}
          />
        ) : panel && typeof panel === "object" && "src" in panel ? (
          <ImageLightbox {...panel} onClose={closePanel} />
        ) : panel ? (
          <ReaderSideDrawers
            reader={reader}
            panel={panel}
            chapter={chapter}
            openBubble={openBubble}
            returnActions={returnActions}
            openExcerpt={openExcerpt}
            close={closePanel}
            jump={jump}
            openMemo={memo}
          />
        ) : null}
      </Suspense>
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
          <ShareEditorErrorBoundary onClose={dismissShare}>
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
          </ShareEditorErrorBoundary>
        </WarmDrawer>
      )}
    </div>
  );
  return (
    <ReadingPaletteContext.Provider value={palette}>
      {surfaceContent}
    </ReadingPaletteContext.Provider>
  );
}

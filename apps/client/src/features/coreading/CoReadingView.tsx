import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import {
  Icon,
  SlidingSegmentedControl,
  TopProgressThread,
  WarmDrawer,
} from "@/components/primitives";
import { useBackHandler } from "@/ports/client-port";
import type {
  CircleExcerptInput,
  CircleFeedEntry,
  CoReadingBookSummary,
  CoReadingDownloadProgress,
  CoReadingEssayItem,
  CoReadingMatrixRow,
  PngSaveResult,
  ShelfBook,
  UserSession,
} from "@/ports/types";
import { CoReadingLobby } from "./CoReadingLobby";
import { CircleFeedView, type CircleFilter } from "./CircleFeedView";
import { CircleComposers } from "./CircleComposers";
import { RetryBanner, usePendingAction } from "./CommunityControls";

const headerAction =
  "ps-ui-label ps-pressable inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center gap-1 rounded-[5px] border-0 bg-transparent p-0 text-[13px] whitespace-nowrap text-[var(--ink-secondary)] hover:bg-[var(--bg-whisper)] disabled:cursor-default disabled:text-[var(--ink-muted)]";

export interface CoReadingViewProps {
  readonly isLoading?: boolean;
  readonly isLoggedIn: boolean;
  readonly session?: UserSession | null;
  readonly revocationGeneration?: number;
  readonly onCheckSession?: () => Promise<UserSession | null>;
  readonly isOffline: boolean;
  /** A scoped result supersedes the combined refresh error, including on initial load. */
  readonly listIssues?: Readonly<Partial<Record<Section, keyof typeof listReasons>>>;
  readonly lobbyBooks: readonly CoReadingBookSummary[];
  readonly shelfBooks: readonly ShelfBook[];
  readonly downloadStates?: Readonly<Record<string, CoReadingDownloadProgress>>;
  readonly circleFeed: readonly CircleFeedEntry[];
  readonly circleHasMore?: boolean;
  readonly onLoadOlderCircle?: () => Promise<void>;
  readonly onSavePng?: (filename: string, base64Png: string) => Promise<boolean | PngSaveResult>;
  readonly onSharePng?: (
    filename: string,
    base64Png: string,
  ) => Promise<{ readonly shared: boolean }>;
  readonly onCopyPng?: (
    filename: string,
    base64Png: string,
  ) => Promise<{ readonly copied: boolean }>;
  readonly onOpenWishDrawer?: () => void;
  readonly wishCount?: number;
  readonly onOpenSubmitBook?: () => void;
  readonly onWithdrawBook?: (bookId: string) => Promise<void>;
  readonly onRequireLogin: () => void;
  readonly onRefreshLobby: () => Promise<void>;
  readonly onEnrollBook: (bookId: string) => Promise<void>;
  readonly onOpenCoReadingBook: (bookId: string, initialChapterIndex?: number) => void;
  readonly onDownloadOffline: (bookId: string) => Promise<void>;
  readonly onLoadMatrix: (bookId: string) => Promise<readonly CoReadingMatrixRow[]>;
  readonly onLoadEssays: (bookId: string) => Promise<readonly CoReadingEssayItem[]>;
  readonly onLoadEssayDetail?: (essayId: string) => Promise<CoReadingEssayItem | null>;
  readonly onSaveEssay: (input: {
    bookId: string;
    title: string;
    body: string;
    hasSpoilerWarning: boolean;
    revision?: number;
    quotedOriginalWordsCount?: number;
    blocks?: readonly { kind: "quote" | "paragraph"; text: string }[];
  }) => Promise<CoReadingEssayItem>;
  readonly onPublishExcerpt: (input: CircleExcerptInput) => Promise<void>;
  readonly onPublishBookList: (input: {
    title: string;
    description: string;
    items: readonly { title: string; author: string; recommendation: string }[];
  }) => Promise<void>;
  readonly onToggleCircleLike: (entryId: string) => Promise<void>;
  readonly onReplyCircleEntry: (entryId: string, body: string) => Promise<void>;
  readonly initialComposerQuote?: { quote: string; bookTitle: string; bookAuthor: string } | null;
  readonly onClearInitialComposerQuote?: () => void;
}

type PublishMode = "choose" | "excerpt" | "handoff" | "list";
const sections = [
  { value: "room", label: "共读室" },
  { value: "circle", label: "书友圈" },
] as const;
type Section = (typeof sections)[number]["value"];

const listReasons = {
  stale: "内容未更新",
  offline: "当前离线",
  timeout: "连接主站超时",
  maintenance: "主站维护中",
  unreachable: "无法连接主站",
  expired: "登录已过期",
} as const;

// Refresh can replace both arrays with equal records. Compare the immutable
// data only on completion, including edits to nested replies and list items.
function sameFeedData(previous: unknown, current: unknown): boolean {
  if (previous === current) return true;
  if (!previous || !current || typeof previous !== "object" || typeof current !== "object")
    return false;
  if (Array.isArray(previous)) {
    return (
      Array.isArray(current) &&
      previous.length === current.length &&
      previous.every((item, index) => sameFeedData(item, current[index]))
    );
  }
  if (Array.isArray(current)) return false;
  const before = previous as Record<string, unknown>;
  const after = current as Record<string, unknown>;
  const keys = Object.keys(before);
  return (
    keys.length === Object.keys(after).length &&
    keys.every((key) => Object.hasOwn(after, key) && sameFeedData(before[key], after[key]))
  );
}

function useLobbyRefresh({
  lobbyBooks,
  circleFeed,
  onRefreshLobby,
  isLoading,
}: CoReadingViewProps) {
  const refresh = usePendingAction();
  const [message, setMessage] = useState("");
  const before = useRef<Pick<CoReadingViewProps, "lobbyBooks" | "circleFeed"> | null>(null);
  // Read committed lists, including updates batched with a slow request's resolution.
  useEffect(() => {
    if (refresh.pending || isLoading || before.current === null) return;
    if (!refresh.error) {
      setMessage(
        sameFeedData(before.current.lobbyBooks, lobbyBooks) &&
          sameFeedData(before.current.circleFeed, circleFeed)
          ? "当前已是最新"
          : "已同步最新内容",
      );
    }
    before.current = null;
  }, [refresh.pending, refresh.error, isLoading, lobbyBooks, circleFeed]);

  function request() {
    if (refresh.pending || isLoading) return;
    setMessage("");
    before.current = { lobbyBooks, circleFeed };
    void refresh.run(async () => {
      const [result] = await Promise.allSettled([
        Promise.resolve().then(onRefreshLobby),
        new Promise((resolve) => window.setTimeout(resolve, 450)),
      ]);
      if (result.status === "rejected") throw result.reason;
    }, "共读刷新失败");
  }
  return {
    pending: refresh.pending || !!isLoading,
    error: refresh.error,
    message,
    reload: request,
  };
}

function RefreshNotice({ message }: { message: string }) {
  const [visible, setVisible] = useState(true);
  useEffect(() => {
    const timer = window.setTimeout(() => setVisible(false), 2200);
    return () => window.clearTimeout(timer);
  }, [message]);
  if (!visible) return null;
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-[calc(var(--ps-bottom-nav-h)+var(--ps-safe-bottom)+12px)] z-30 flex justify-center px-3">
      <span
        role="status"
        className="ps-ui-label rounded-[5px] bg-[var(--bg-sheet)] px-4 py-2 text-[13px] shadow-[var(--ps-shadow-float)]"
      >
        {message}
      </span>
    </div>
  );
}

export function CoReadingView(props: CoReadingViewProps) {
  const { initialComposerQuote, onClearInitialComposerQuote, isLoggedIn, isOffline } = props;
  const [section, setSection] = useState<Section>(initialComposerQuote ? "circle" : "room");
  const [filter, setFilter] = useState<CircleFilter>("all");
  const filterScrollLeft = useRef(0);
  const sectionScrollTop = useRef<Record<Section, number>>({ room: 0, circle: 0 });
  const activeSection = useRef<Section>(section);
  const [publishMode, setMode] = useState<PublishMode | null>(null);
  const mode = isLoggedIn ? publishMode : null;
  function changeSection(next: Section) {
    if (next === section) return;
    sectionScrollTop.current[section] = window.scrollY;
    setSection(next);
  }
  function openComposer(next: PublishMode) {
    if (!isLoggedIn) return props.onRequireLogin();
    setMode(next);
  }
  // Mount the handoff dialog after the app registers the new tab's back handler.
  const acceptHandoff = useEffectEvent(() => {
    changeSection("circle");
    openComposer("handoff");
  });
  useEffect(() => {
    if (!isLoggedIn) setMode(null);
    if (initialComposerQuote) acceptHandoff();
  }, [initialComposerQuote, isLoggedIn]);

  useLayoutEffect(() => {
    if (activeSection.current === section) return;
    activeSection.current = section;
    window.scrollTo({ top: sectionScrollTop.current[section], behavior: "instant" });
  }, [section]);

  const refresh = useLobbyRefresh(props);
  const refreshing = refresh.pending;
  const issue = isOffline ? "offline" : props.listIssues?.[section];
  const reason = issue ? listReasons[issue] : props.listIssues ? "" : refresh.error;
  const hasContent = section === "room" ? props.lobbyBooks.length > 0 : props.circleFeed.length > 0;
  const failed = Boolean(reason);

  function closeComposer() {
    setMode(null);
    onClearInitialComposerQuote?.();
  }
  useBackHandler(mode === "choose", closeComposer);
  return (
    <div className="mx-auto w-full min-w-0 max-w-[980px] px-[16px] pt-3 pb-8 sm:px-7">
      <div className="@container sticky top-[var(--ps-shell-sticky-top)] z-20 mb-3 bg-[var(--bg-page)]">
        <TopProgressThread active={refreshing} />
        <header className="ps-coreading-header grid min-h-[56px] grid-cols-[minmax(0,1fr)_auto_minmax(88px,1fr)] items-center border-0">
          <h1 className="ps-display-title m-0 text-[25px] leading-none tracking-[0.02em] whitespace-nowrap lg:text-[28px]">
            共读
          </h1>
          <div className="w-[clamp(120px,100cqi_-_176px,140px)] @min-[560px]:w-[176px] [&_button]:px-[2px]">
            <SlidingSegmentedControl
              variant="flat"
              options={sections}
              value={section}
              onChange={changeSection}
              ariaLabel="共读分区"
            />
          </div>
          <div className="flex items-center justify-end">
            {props.onOpenWishDrawer && (
              <button
                type="button"
                aria-haspopup="dialog"
                className={headerAction}
                onClick={props.onOpenWishDrawer}
              >
                想读
                {props.wishCount != null && props.wishCount > 0 && (
                  <span className="sr-only max-w-[40px] truncate tabular-nums text-[12px] @min-[400px]:not-sr-only">
                    {props.wishCount}
                  </span>
                )}
              </button>
            )}
            <button
              type="button"
              aria-label={section === "room" ? "刷新共读大厅" : "刷新书友圈"}
              aria-busy={refreshing}
              disabled={refreshing}
              className={headerAction}
              onClick={refresh.reload}
            >
              <Icon name="refresh" size={18} className={refreshing ? "ps-spin-smooth" : ""} />
            </button>
          </div>
        </header>
      </div>
      {reason ? (
        <RetryBanner
          message={hasContent ? reason + "，显示上次内容" : reason}
          onRetry={refresh.reload}
          pending={refreshing}
        />
      ) : !refreshing && refresh.message ? (
        <RefreshNotice key={refresh.message} message={refresh.message} />
      ) : null}
      <div key={section} className="ps-tab-fade w-full min-w-0">
        {section === "room" ? (
          <CoReadingLobby
            view={props}
            refresh={refresh.reload}
            loading={refreshing}
            failed={failed}
          />
        ) : (
          <CircleFeedView
            view={props}
            loading={refreshing}
            failed={failed}
            filter={filter}
            filterScrollLeft={filterScrollLeft}
            onFilter={setFilter}
            onCompose={openComposer}
          />
        )}
      </div>
      <WarmDrawer
        open={mode === "choose"}
        onClose={closeComposer}
        title="发布到书友圈"
        mobileHeight="compact"
        autoHeightDesktop
      >
        {(
          [
            ["excerpt", "quote", "发摘句短评"],
            ["list", "layers", "新建书单"],
          ] as const
        ).map(([key, icon, label]) => (
          <button
            type="button"
            key={key}
            className="ps-ui-label flex min-h-14 w-full cursor-pointer items-center gap-3 border-0 bg-transparent px-2 text-[15px] text-[var(--ink-primary)] hover:bg-[var(--bg-whisper)]"
            onClick={() => openComposer(key)}
          >
            <Icon name={icon} size={18} />
            {label}
            <Icon name="chevron-right" size={15} className="ml-auto" />
          </button>
        ))}
      </WarmDrawer>
      {(mode === "excerpt" || mode === "list" || (mode === "handoff" && initialComposerQuote)) && (
        <CircleComposers
          key={props.session?.accountScope}
          mode={mode === "list" ? "list" : "excerpt"}
          view={props}
          onClose={closeComposer}
        />
      )}
    </div>
  );
}

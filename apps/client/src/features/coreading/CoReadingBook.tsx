import { useLayoutEffect, useRef, useState } from "react";
import { computePaperIndex } from "@/lib/v3-tokens";
import { Icon } from "@/components/primitives";
import type { CoReadingBookSummary, ShelfBook } from "@/ports/types";
import type { CoReadingViewProps } from "./CoReadingView";
import { Feedback, readingPrimary, usePendingAction } from "./CommunityControls";
import {
  isDownloadAuthError,
  isResumableDownloadError,
  readingDownloadFailure,
} from "./readingDownloadFailure";

const readingRequests = new Map<string, Promise<void>>();

function dedupeReadingRequest(key: string, action: () => Promise<void>) {
  const existing = readingRequests.get(key);
  if (existing) return existing;
  const request = Promise.resolve()
    .then(action)
    .finally(() => {
      if (readingRequests.get(key) === request) readingRequests.delete(key);
    });
  readingRequests.set(key, request);
  return request;
}

export function CoReadingCover({
  book,
  shelf,
  eager = false,
}: {
  book: CoReadingBookSummary;
  shelf?: ShelfBook;
  eager?: boolean;
}) {
  const bookCoverUrl = book.coverUrl?.trim();
  const shelfCoverUrl = shelf?.coverUrl?.trim();
  const coverUrl = book.coverUrl?.trim() || shelf?.coverUrl?.trim() || undefined;
  const fallbackUrl =
    bookCoverUrl && shelfCoverUrl && bookCoverUrl !== shelfCoverUrl ? shelfCoverUrl : undefined;
  return (
    <div
      aria-hidden="true"
      className="ps-book-cover w-[96px] shrink-0 self-start rounded-[1px_4px_4px_1px]! data-[paper-index=0]:bg-[color-mix(in_oklab,var(--ink-primary)_7%,var(--bg-page))]! sm:w-[104px]"
      data-paper-index={computePaperIndex(book.slug || book.id)}
    >
      <span className="ps-book-crease" />
      <CoverArtwork
        key={`${coverUrl ?? ""}|${fallbackUrl ?? ""}`}
        url={coverUrl}
        fallbackUrl={fallbackUrl}
        book={book}
        eager={eager}
      />
    </div>
  );
}

function CoverArtwork({
  url,
  fallbackUrl,
  book,
  eager,
}: {
  url: string | undefined;
  fallbackUrl: string | undefined;
  book: CoReadingBookSummary;
  eager: boolean;
}) {
  const imgRef = useRef<HTMLImageElement>(null);
  const [loaded, setLoaded] = useState(false);
  const [imageUrl, setImageUrl] = useState(url);
  useLayoutEffect(() => {
    // A cached cover can finish before React attaches the load handler.
    if (imgRef.current?.complete && imgRef.current.naturalWidth > 0) setLoaded(true);
  }, [imageUrl]);
  return (
    <>
      <div className="absolute inset-0 flex flex-col justify-between gap-2 py-3 pr-1.5 pl-3 text-center text-[var(--ink-primary)]">
        <span className="ps-display-title line-clamp-3 text-[14px] leading-[1.3] text-balance [overflow-wrap:anywhere]">
          {book.title}
        </span>
        <span className="ps-ui-label line-clamp-3 text-[12px] leading-[1.25] text-balance text-[var(--ink-secondary)] [overflow-wrap:anywhere]">
          {book.author}
        </span>
      </div>
      {imageUrl && (
        <img
          ref={imgRef}
          src={imageUrl}
          alt=""
          loading={eager ? "eager" : "lazy"}
          decoding="async"
          className={`absolute inset-0 h-full w-full bg-[var(--bg-sheet)] object-cover motion-safe:transition-opacity motion-safe:duration-200 ${loaded ? "opacity-100" : "opacity-0"}`}
          onLoad={() => setLoaded(true)}
          onError={() => {
            setLoaded(false);
            setImageUrl((current) => (current === fallbackUrl ? undefined : fallbackUrl));
          }}
        />
      )}
    </>
  );
}

export function shelfBookFor(book: CoReadingBookSummary, shelf: readonly ShelfBook[]) {
  return shelf.find(
    (item) =>
      item.origin === "coreading" &&
      (item.coReadingBookId === book.id ||
        item.id === book.id ||
        (book.slug && item.coReadingSlug === book.slug)),
  );
}

export function readingPosition(book: CoReadingBookSummary, shelf?: ShelfBook) {
  const currentChapterIndex = shelf?.currentChapterIndex ?? book.viewerCurrentChapter;
  const started = !!(
    shelf?.lastOpenedAt ||
    shelf?.progressPercent ||
    shelf?.completedChapterKeys?.length ||
    currentChapterIndex > 0 ||
    book.viewerCompletedChapters > 0
  );
  return { currentChapterIndex, started };
}

export function BookMetadata({
  book,
  shelf,
}: {
  book: CoReadingBookSummary;
  shelf: ShelfBook | undefined;
}) {
  const { currentChapterIndex, started } = readingPosition(book, shelf);
  const comic = book.presentation === "comic" || shelf?.presentation === "comic";
  const unit = comic ? "页" : "章";
  const total = book.totalChapters || shelf?.totalChapters;
  const chapters = total ? `共 ${total} ${unit}` : "";
  const offlineReady =
    book.enrolled &&
    book.status !== "taken_down" &&
    !shelf?.coReadingTakenDown &&
    shelf?.origin === "coreading" &&
    shelf.offlineReady;
  const meta = [
    book.enrolled && started && total
      ? `读至第 ${currentChapterIndex + 1} ${unit} / ${chapters}`
      : chapters,
    book.enrolled && !started && "尚未开始",
    book.enrolledCount && `${book.enrolledCount} 位书友`,
    book.bubbleCount && `${book.bubbleCount} 条批注`,
    book.essayCount && `${book.essayCount} 篇长评`,
  ].filter(Boolean);
  return meta.length || offlineReady ? (
    <p className="ps-ui-label m-0 text-[12px] leading-relaxed text-[var(--ink-muted)]">
      {meta.join(" · ")}
      {offlineReady && (
        <span className="inline-flex items-center gap-1">
          {meta.length > 0 && <span aria-hidden="true"> · </span>}
          <Icon size={15} name="check-circle" />
          已离线
        </span>
      )}
    </p>
  ) : null;
}

export function readingPercent(book: CoReadingBookSummary) {
  return book.totalChapters
    ? Math.max(
        0,
        Math.min(100, Math.round((book.viewerCompletedChapters * 100) / book.totalChapters)),
      )
    : 0;
}

// All chapter rows in a book share one enrollment/download and a single retry target.
export function useReadingAction(
  book: CoReadingBookSummary,
  view: CoReadingViewProps,
  shelf: ShelfBook | undefined,
  onBeforeOpen?: () => void,
) {
  const { pending, error: failure, run } = usePendingAction();
  const [target, setTarget] = useState<{ index: number | undefined; requiresLogin: boolean }>();
  const scope = view.session?.accountScope ?? "current";
  const downloadState =
    view.downloadStates?.[book.id] ?? (book.slug ? view.downloadStates?.[book.slug] : undefined);
  useLayoutEffect(() => {
    setTarget(undefined);
  }, [book.id, book.enrolled, view.isLoggedIn, scope]);

  const withdrawn = book.status === "taken_down" || !!shelf?.coReadingTakenDown;
  // The server summary is only a hint. A real local shelf row is required
  // before the reader can be opened.
  const localRecord = shelf?.origin === "coreading" && shelf.offlineReady;
  const downloadError = downloadState?.phase === "error";
  const downloadBusy =
    downloadState?.phase === "checking" ||
    downloadState?.phase === "chapters" ||
    downloadState?.phase === "committing" ||
    (downloadState?.phase === "media" && !downloadState.textReady && !localRecord);
  const ready =
    !withdrawn &&
    !downloadError &&
    view.isLoggedIn &&
    book.enrolled &&
    (!!localRecord || (downloadState?.phase === "media" && downloadState.textReady)) &&
    !downloadBusy;
  const error = downloadError
    ? readingDownloadFailure(downloadState?.errorCode)
    : target && !withdrawn && !ready
      ? failure
      : "";
  const requiresLogin = !view.isLoggedIn || (!!error && !!target?.requiresLogin);
  const disabled =
    withdrawn ||
    pending ||
    downloadBusy ||
    (!requiresLogin && book.enrolled && !ready && view.isOffline);

  function labelFor(index?: number) {
    if (withdrawn) return "已下架";
    if (downloadError && (index === undefined || index === target?.index)) return "重新下载";
    if (requiresLogin) return "登录后阅读";
    if (target && index === target.index && pending)
      return book.enrolled ? "正在下载…" : "正在报名…";
    if (downloadState?.phase === "checking") return "正在校验…";
    if (downloadState?.phase === "chapters")
      return downloadState.totalChapters > 0
        ? book.presentation === "comic"
          ? `同步目录 ${downloadState.completedChapters}/${downloadState.totalChapters} 页`
          : `下载正文 ${downloadState.completedChapters}/${downloadState.totalChapters} 章`
        : "正在下载正文…";
    if (downloadState?.phase === "committing") return "正在写入书架…";
    if (downloadState?.phase === "media") {
      if (ready) return readingPosition(book, shelf).started ? "继续阅读" : "开始阅读";
      return downloadState.totalMedia > 0
        ? `同步图片 ${downloadState.completedMedia}/${downloadState.totalMedia}`
        : "正在同步封面与插图…";
    }
    if (ready) return readingPosition(book, shelf).started ? "继续阅读" : "开始阅读";
    if (book.enrolled && view.isOffline) return "联网下载后可阅读";
    if (!book.enrolled) return book.status === "concluded" ? "补报名共读" : "加入共读";
    // The failed chapter also asks for the short, unindexed label beside its status.
    if (error && (index === undefined || index === target?.index)) return "重新下载";
    return "下载整本后阅读";
  }

  function activate(index?: number) {
    if (disabled) return;
    if (requiresLogin) {
      // Reauthenticating the same account need not change the session's scope or login flag.
      setTarget(undefined);
      return view.onRequireLogin();
    }
    if (ready) {
      // A shelf item matched by slug can have a different local identifier.
      const id = shelf?.coReadingBookId ?? shelf?.id ?? book.id;
      onBeforeOpen?.();
      return view.onOpenCoReadingBook(id, index);
    }
    const attempt = { index, requiresLogin: false };
    setTarget(attempt);
    const bookKey = book.slug || book.id;
    if (!book.enrolled)
      void run(
        () => dedupeReadingRequest(`${scope}:enroll:${bookKey}`, () => view.onEnrollBook(book.id)),
        "报名失败，请重试",
      );
    else
      void run(
        () =>
          dedupeReadingRequest(`${scope}:download:${bookKey}`, () =>
            view.onDownloadOffline(book.id),
          ).catch((cause: unknown) => {
            if (isDownloadAuthError(cause)) {
              // A late rejection must not redirect a different book or account to login.
              setTarget((current) =>
                current === attempt ? { ...attempt, requiresLogin: true } : current,
              );
            }
            throw cause;
          }),
        readingDownloadFailure,
      );
  }

  return {
    ready,
    withdrawn,
    disabled,
    pending,
    error,
    requiresLogin,
    downloadState,
    downloadBusy,
    showResumeHint: downloadError && isResumableDownloadError(downloadState?.errorCode),
    labelFor,
    activate,
  };
}

export function BookActions({
  book,
  shelf,
  view,
  onBeforeOpen,
}: {
  book: CoReadingBookSummary;
  shelf: ShelfBook | undefined;
  view: CoReadingViewProps;
  onBeforeOpen?: () => void;
}) {
  const action = useReadingAction(book, view, shelf, onBeforeOpen);
  if (action.withdrawn) return null;
  return (
    <>
      <button
        type="button"
        className={readingPrimary}
        aria-live="polite"
        aria-busy={action.pending || action.downloadBusy}
        disabled={action.disabled}
        onClick={() => action.activate()}
      >
        {!action.requiresLogin && book.enrolled && !action.ready && (
          <Icon size={15} name="download" />
        )}
        {action.labelFor()}
      </button>
      {action.downloadState?.phase === "chapters" && (
        <div
          role="progressbar"
          aria-label="下载正文进度"
          aria-valuemin={0}
          aria-valuenow={Math.min(
            Math.max(0, action.downloadState.totalChapters),
            Math.max(0, action.downloadState.completedChapters),
          )}
          aria-valuemax={Math.max(0, action.downloadState.totalChapters)}
          className="basis-full h-px overflow-hidden bg-[var(--bg-whisper)]"
        >
          <div
            className="h-full bg-[var(--accent-vermilion)] motion-safe:transition-[width] motion-safe:duration-300"
            style={{
              width:
                action.downloadState.totalChapters > 0
                  ? `${Math.min(100, Math.max(0, (action.downloadState.completedChapters / action.downloadState.totalChapters) * 100))}%`
                  : "0%",
            }}
          />
        </div>
      )}
      <Feedback error={action.error} />
      {action.downloadState?.phase === "media" && (
        <p className="ps-ui-label basis-full m-0 text-[12px] text-[var(--ink-muted)]">
          {action.downloadState.totalMedia > 0
            ? `正在同步插图 ${action.downloadState.completedMedia}/${action.downloadState.totalMedia}…`
            : "正在同步封面与插图…"}
        </p>
      )}
      {action.showResumeHint && (
        <p role="status" className="ps-ui-label basis-full m-0 text-[12px] text-[var(--ink-muted)]">
          已保留进度，点击继续下载
        </p>
      )}
    </>
  );
}

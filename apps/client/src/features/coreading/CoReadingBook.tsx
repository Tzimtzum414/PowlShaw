import { useLayoutEffect, useRef, useState } from "react";
import type { ReadingChapterSemanticsV3 } from "@powlshaw/contracts";
import { computePaperIndex } from "@/lib/v3-tokens";
import { Icon } from "@/components/primitives";
import type { CoReadingBookSummary, CoReadingDownloadProgress, ShelfBook } from "@/ports/types";
import type { CoReadingViewProps } from "./CoReadingView";
import { Feedback, readingPrimary, readingSecondary, usePendingAction } from "./CommunityControls";
import {
  downloadCode,
  isDownloadAuthError,
  isResumableDownloadError,
  readingDownloadFailure,
} from "./readingDownloadFailure";

const readingRequests = new Map<string, Promise<void>>();

// The native downloader negotiates this chapter wire version. It is independent
// of contentRevision and the local reader's semanticGeneration.
const semanticsVersion: ReadingChapterSemanticsV3["version"] = 1;

function cachedVersion(record?: ShelfBook | CoReadingDownloadProgress) {
  if (!record || !("semanticsVersion" in record)) return;
  const version = record.semanticsVersion;
  if (typeof version === "number" && Number.isSafeInteger(version) && version >= 0) return version;
}

function sourceAvailable(record?: CoReadingBookSummary | ShelfBook | CoReadingDownloadProgress) {
  if (record && "sourceAvailable" in record && typeof record.sourceAvailable === "boolean")
    return record.sourceAvailable;
}

// The native downloader can commit readable HTML with incomplete semantics.
// A notice is not a transfer failure. Never render raw IPC diagnostics.
function hasSemanticNotice(record?: ShelfBook | CoReadingDownloadProgress) {
  return !!(
    record &&
    "semanticNotice" in record &&
    typeof record.semanticNotice === "string" &&
    record.semanticNotice.trim()
  );
}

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
    !shelf?.localFileReleased &&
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

function downloadProgressLabel(state: CoReadingDownloadProgress | undefined, comic: boolean) {
  switch (state?.phase) {
    case "checking":
      return "正在校验…";
    case "chapters":
      return state.totalChapters > 0
        ? comic
          ? `同步目录 ${state.completedChapters}/${state.totalChapters} 页`
          : `下载正文 ${state.completedChapters}/${state.totalChapters} 章`
        : "正在下载正文…";
    case "committing":
      return "正在写入书架…";
    case "media":
      return state.totalMedia > 0
        ? `同步图片 ${state.completedMedia}/${state.totalMedia}`
        : "正在同步封面与插图…";
  }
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
  type Attempt = {
    index?: number | undefined;
    requiresLogin?: boolean;
    code?: ReturnType<typeof downloadCode>;
  };
  const [target, setTarget] = useState<Attempt>();
  const scope = view.session?.accountScope ?? "current";
  const downloadState =
    view.downloadStates?.[book.id] ?? (book.slug ? view.downloadStates?.[book.slug] : undefined);
  useLayoutEffect(() => {
    setTarget(undefined);
  }, [book.id, book.enrolled, view.isLoggedIn, scope, view.revocationGeneration]);

  const progress = downloadProgressLabel(
    downloadState,
    book.presentation === "comic" || shelf?.presentation === "comic",
  );
  const busy = pending || !!progress;
  const downloadError = downloadState?.phase === "error";
  // The host may clear a denied transfer, or replace a string rejection with
  // download_failed. Keep its exact public code only for this attempt.
  const rejected = target && !busy && downloadState?.phase !== "ready" ? failure : "";
  const code =
    (downloadError ? downloadCode(downloadState.errorCode) : undefined) ??
    (rejected ? target?.code : undefined);
  const withdrawn =
    book.status === "taken_down" || !!shelf?.coReadingTakenDown || code === "taken_down";
  const requiresLogin =
    !view.isLoggedIn || code === "unauthorized" || !!(rejected && target?.requiresLogin);
  const denied =
    withdrawn ||
    requiresLogin ||
    code === "forbidden" ||
    code === "not_enrolled" ||
    code === "revision_conflict";
  const source = sourceAvailable(book) ?? sourceAvailable(downloadState) ?? sourceAvailable(shelf);
  const missingSource = source === false || code === "source_missing";

  // A live shelf row is the authority for opening the book. Neither the lobby
  // flag nor a textReady event can stand in for one during a partition refresh.
  const localRecord =
    shelf?.origin === "coreading" &&
    shelf.offlineReady &&
    !shelf.localFileReleased &&
    (!shelf.coReadingScope || shelf.coReadingScope === scope);
  const needsMedia =
    downloadState &&
    !downloadState.textReady &&
    (downloadState.phase === "media" ||
      (downloadError && downloadState.totalMedia > downloadState.completedMedia));
  const ready = !!localRecord && book.enrolled && !denied && !needsMedia;
  const completed = downloadState?.phase === "ready" && downloadState.textReady;
  const version = (completed ? cachedVersion(downloadState) : undefined) ?? cachedVersion(shelf);
  const incomplete = hasSemanticNotice(downloadState) || hasSemanticNotice(shelf);
  // Old hosts omit version metadata. Do not label every freshly synced copy as old.
  const legacy =
    ready && !incomplete && (version === undefined ? !completed : version < semanticsVersion);
  const reason = code ?? (source === false ? "source_missing" : undefined);
  const error =
    book.enrolled && view.isLoggedIn && (reason || downloadError)
      ? readingDownloadFailure(reason ?? downloadState?.errorCode)
      : rejected;
  const disabled =
    withdrawn ||
    (!ready && (busy || (!requiresLogin && book.enrolled && (view.isOffline || source === false))));
  const canUpdate = ready && !busy && !view.isOffline && source !== false;

  function labelFor(index?: number) {
    if (withdrawn) return "已下架";
    if (requiresLogin) return "登录后阅读";
    if (ready) return readingPosition(book, shelf).started ? "继续阅读" : "开始阅读";
    if (progress) return progress;
    if (pending) return book.enrolled ? "正在下载…" : "正在报名…";
    if (!book.enrolled) return book.status === "concluded" ? "补报名共读" : "加入共读";
    if (source === false) return "暂无源文件";
    if (view.isOffline) return "联网下载后可阅读";
    if (error && (index === undefined || index === target?.index)) return "重新下载";
    return "下载整本后阅读";
  }

  const bookKey = book.slug || book.id;
  function download(index?: number) {
    const attempt: Attempt = { index };
    setTarget(attempt);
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
          } else {
            const code = downloadCode(cause);
            setTarget((current) => (current === attempt ? { ...attempt, code } : current));
          }
          throw cause;
        }),
      readingDownloadFailure,
    );
  }

  function activate(index?: number) {
    if (disabled) return;
    if (requiresLogin) {
      // Reauthenticating the same account need not change the session's scope or login flag.
      setTarget(undefined);
      return view.onRequireLogin();
    }
    if (ready) {
      // Upgrade on demand, never by downloading every visible lobby card.
      if (legacy && canUpdate && source === true && !downloadState && !error) download();
      const id = shelf?.coReadingBookId ?? shelf?.id ?? book.id;
      onBeforeOpen?.();
      return view.onOpenCoReadingBook(id, index);
    }
    if (!book.enrolled) {
      setTarget({ index });
      void run(
        () => dedupeReadingRequest(`${scope}:enroll:${bookKey}`, () => view.onEnrollBook(book.id)),
        "报名失败，请重试",
      );
    } else download(index);
  }

  function offlineStatus() {
    if (missingSource) return "可继续阅读现有离线副本和原注";
    if (downloadState?.textReady && downloadState.completedMedia < downloadState.totalMedia)
      return "正文可离线阅读，部分图片尚未同步";
    if (busy) return "更新期间可继续阅读已下载的内容";
    if (incomplete) return "当前书源缺少部分注释或索引数据，已保留可用原注。书源更新后可重新解析";
    if (legacy) return "旧版离线副本仍可阅读，联网后可重新下载整本书，更新注释和图片分类";
    if (view.isOffline) return "联网后可重新下载整本书并解析";
    return error ? "可继续阅读已下载的内容" : "";
  }

  return {
    ready,
    withdrawn,
    disabled,
    pending: pending && !ready,
    error,
    requiresLogin,
    downloadState,
    downloadBusy: !!progress && !ready,
    canUpdate,
    update: () => {
      if (canUpdate) download();
    },
    updateLabel: progress ?? (pending ? "正在更新…" : "重新解析"),
    status: ready ? offlineStatus() : "",
    busy,
    showResumeHint:
      downloadError &&
      !denied &&
      !missingSource &&
      isResumableDownloadError(code) &&
      (downloadState.completedChapters > 0 || downloadState.completedMedia > 0),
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
      {action.ready && (
        <button
          type="button"
          className={readingSecondary}
          title="重新下载整本书，更新注释和图片分类"
          aria-busy={action.busy}
          disabled={!action.canUpdate}
          onClick={action.update}
        >
          {action.updateLabel}
        </button>
      )}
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
      {action.status && (
        <p role="status" className="ps-ui-label basis-full m-0 text-[12px] text-[var(--ink-muted)]">
          {action.status}
        </p>
      )}
      {action.showResumeHint && (
        <p role="status" className="ps-ui-label basis-full m-0 text-[12px] text-[var(--ink-muted)]">
          已保留下载进度，联网后可重试
        </p>
      )}
    </>
  );
}

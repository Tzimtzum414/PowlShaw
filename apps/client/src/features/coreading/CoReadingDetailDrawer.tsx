import {
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  EmptyPlate,
  Fleuron,
  Icon,
  MoonWindowAvatar,
  SlidingSegmentedControl,
  Stamp,
  WarmDialog,
  WarmDrawer,
  WarmSwitch,
} from "@/components/primitives";
import { getClientPort, useBackHandler } from "@/ports/client-port";
import type {
  CircleFeedEntry,
  CoReadingBookSummary,
  CoReadingEssayItem,
  CoReadingMatrixRow,
  ShelfBook,
} from "@/ports/types";
import {
  BookActions,
  BookMetadata,
  CoReadingCover,
  readingPosition,
  shelfBookFor,
  useReadingAction,
} from "./CoReadingBook";
import type { CoReadingViewProps } from "./CoReadingView";
import { control, Feedback, field, RetryBanner, usePendingAction } from "./CommunityControls";
import { EssayBody, parseEssayBlocks, type EssayBlock } from "./EssayBody";

type ChapterInfo = { title: string; bubbleCount?: number } & (
  | { index: number } // Local reader spine
  | { chapterIndex: number } // One-based reading overview
);
type DetailBook = CoReadingBookSummary & { chapters?: readonly ChapterInfo[] };
type DetailProps = { book: DetailBook; view: CoReadingViewProps; onClose: () => void };
// The native essay projection includes the author and optimistic concurrency fields.
type Essay = CoReadingEssayItem & {
  authorSlug?: string | null;
  isMine?: boolean;
  visibility?: "public" | "members_only" | "draft";
  blocks?: readonly EssayBlock[];
};
type Overlay = { mode: "read"; essay: Essay } | { mode: "compose"; essay: Essay | null };

export function circleChapterIndex(entry: CircleFeedEntry & { chapterIndex?: number }) {
  if (entry.chapterIndex != null && Number.isInteger(entry.chapterIndex) && entry.chapterIndex >= 0)
    return entry.chapterIndex;
  // The native feed serializes the API's one-based chapter number as a label.
  const label = entry.chapterLabel?.trim();
  if (entry.kind === "coreading_bubble" && label && /^[1-9]\d*$/.test(label))
    return Number(label) - 1;
}

function ownsEssay(essay: Essay, view: CoReadingViewProps) {
  const author = view.session?.authorSlug;
  return (
    view.isLoggedIn &&
    (!view.onCheckSession || view.session?.authenticated === true) &&
    essay.visibility !== "draft" &&
    (essay.isMine ?? (!!author && author === essay.authorSlug))
  );
}

function canEdit(essay: Essay, view: CoReadingViewProps) {
  return (
    ownsEssay(essay, view) &&
    !!essay.blocks?.length &&
    Number.isSafeInteger(essay.revision) &&
    (essay.revision ?? 0) > 0
  );
}

async function loadEssay(item: Essay, view: CoReadingViewProps): Promise<Essay> {
  const full: Essay | null = view.onLoadEssayDetail ? await view.onLoadEssayDetail(item.id) : item;
  if (
    !full ||
    full.id !== item.id ||
    full.bookId !== item.bookId ||
    (!full.body && !full.blocks?.length)
  )
    throw new Error();
  return { ...item, ...full };
}

function essayBody(essay: Essay) {
  if (!essay.blocks?.length) return essay.body;
  return essay.blocks
    .map(({ kind, text }) => (kind === "quote" ? text.replace(/^/gm, "> ") : text))
    .join("\n\n");
}
type Result<T> = { state: "loading" | "failed" } | { state: "ready"; data: T };
const loading = { state: "loading" } as const;

// The parent keys each drawer by book. A retry or dismissal also invalidates in-flight work.
function useDetailRequest<T>(
  load: () => Promise<T>,
  enabled = true,
  resource: string | null = null,
) {
  const requestId = useRef(0);
  const [settled, setSettled] = useState<{ resource: string | null; result: Result<T> } | null>(
    null,
  );
  const [attempt, retry] = useState(0);
  const openBookDetail = useEffectEvent(async (id: number) => {
    try {
      const data = await load();
      if (id === requestId.current) setSettled({ resource, result: { state: "ready", data } });
    } catch {
      if (id === requestId.current) setSettled({ resource, result: { state: "failed" } });
    }
  });
  useEffect(() => {
    setSettled(null);
    if (!enabled) return;
    const id = ++requestId.current;
    void openBookDetail(id);
    return () => {
      requestId.current++;
    };
  }, [attempt, enabled, resource]);
  return {
    result: enabled && settled?.resource === resource ? settled.result : loading,
    reload: () => {
      requestId.current++;
      setSettled(null);
      retry((a) => a + 1);
    },
  };
}

function RequestStatus({
  state,
  name,
  reload,
}: {
  state: Result<unknown>["state"];
  name: string;
  reload: () => void;
}) {
  if (state === "ready") return null;
  return state === "loading" ? (
    <Feedback>正在加载{name}…</Feedback>
  ) : (
    <RetryBanner message={name + "加载失败"} onRetry={reload} />
  );
}

export function CoReadingDetailDrawer({ book, view, onClose }: DetailProps) {
  const shelf = shelfBookFor(book, view.shelfBooks);
  if (book.status === "taken_down" || shelf?.coReadingTakenDown) return null;
  return (
    <BookDetail
      key={JSON.stringify([book.id, view.isLoggedIn, view.session?.accountScope])}
      book={book}
      view={view}
      onClose={onClose}
      shelf={shelf}
    />
  );
}

function BookDetail({
  book,
  view: appView,
  onClose,
  shelf,
}: DetailProps & { shelf: (ShelfBook & { chapters?: readonly ChapterInfo[] }) | undefined }) {
  const [section, setSection] = useState<"overview" | "contents" | "matrix" | "essays">("overview");
  const [visited, setVisited] = useState({ contents: false, essays: false });
  const [overlay, setOverlay] = useState<Overlay | null>(null);
  const [confirmWithdraw, setConfirmWithdraw] = useState(false);
  const [withdrawing, setWithdrawing] = useState(false);
  const [withdrawError, setWithdrawError] = useState("");
  const withdrawInFlight = useRef(false);
  const withdrawTrigger = useRef<HTMLButtonElement>(null);
  const withdrawCancel = useRef<HTMLButtonElement>(null);
  const withdrawDescriptionId = useId();
  const drawerContent = useRef<HTMLDivElement>(null);
  const composeButton = useRef<HTMLButtonElement>(null);
  const returnPoint = useRef<{ scrollTop: number; essayId: string | null } | null>(null);
  const [saved, setSaved] = useState<Essay[]>([]);
  const [draftWarning, setDraftWarning] = useState("");
  const checkSession = appView.isLoggedIn && !!appView.onCheckSession;
  const session = useDetailRequest(
    async () => {
      const user = await appView.onCheckSession?.();
      if (!user?.authenticated || !user.accountScope) throw new Error();
      if (appView.session?.accountScope && user.accountScope !== appView.session.accountScope)
        throw new Error();
      return user;
    },
    checkSession && section === "essays",
  );
  const view =
    session.result.state === "ready" ? { ...appView, session: session.result.data } : appView;

  function cancelWithdrawal() {
    setConfirmWithdraw(false);
    setWithdrawError("");
    requestAnimationFrame(() => withdrawTrigger.current?.focus());
  }

  useLayoutEffect(() => {
    if (withdrawError) withdrawCancel.current?.focus();
  }, [withdrawError]);

  async function withdrawBook() {
    if (!confirmWithdraw || withdrawInFlight.current || !book.canWithdraw || !view.onWithdrawBook)
      return;
    withdrawInFlight.current = true;
    setWithdrawing(true);
    setWithdrawError("");
    try {
      // A late response must not close a newly opened book's drawer.
      await view.onWithdrawBook(book.id);
      if (drawerContent.current) onClose();
    } catch {
      if (withdrawCancel.current) setWithdrawError("撤下失败，请稍后重试。");
    } finally {
      withdrawInFlight.current = false;
      setWithdrawing(false);
    }
  }

  // BookDetail is keyed by book and account. Keep this request alive across tabs
  // so the contents and progress views share the same reader counts.
  const matrixEnabled = view.isLoggedIn && view.session?.authenticated !== false && book.enrolled;
  const access = `${view.revocationGeneration ?? 0}:${book.enrolled}`;
  const matrix = useDetailRequest(() => view.onLoadMatrix(book.id), matrixEnabled, access);
  // Keep visited data and in-flight reads alive. Session checks above still run
  // on each visit, and access changes invalidate results before they can render.
  const list = useDetailRequest(() => view.onLoadEssays(book.id), visited.essays, access);
  // Keep only chapter labels while the drawer is open. Switching tabs should
  // not transfer the full offline book again.
  const metadata = book.chapters?.length ? book.chapters : shelf?.chapters;
  const localId =
    view.isLoggedIn && book.enrolled && shelf?.offlineReady && !metadata?.length ? shelf.id : null;
  const local = useDetailRequest(
    async () => {
      if (!localId) return [];
      const port = getClientPort();
      const chapters = port.loadBookWindow
        ? ((await port.loadBookWindow(localId, { mode: "contents" })).toc ?? [])
        : await port.loadBookChapters(localId);
      return chapters.map(({ index, title }) => ({ index, title }));
    },
    !!localId && visited.contents,
    localId && `${access}:${localId}`,
  );
  // Revisions stay in their original row so the restored focus remains in view.
  const essays = useMemo<readonly Essay[]>(() => {
    const fetched = list.result.state === "ready" ? list.result.data : [];
    if (!saved.length) return fetched;
    const revisions = new Map(saved.map((item) => [item.id, item]));
    const existing = new Set(fetched.map((item) => item.id));
    return [
      ...saved.filter((item) => !existing.has(item.id)),
      ...fetched.map((item) => revisions.get(item.id) ?? item),
    ];
  }, [saved, list.result]);
  const [lastCount, setLastCount] = useState(0);
  const essayCount = Math.max(
    book.essayCount,
    list.result.state === "ready" ? essays.length : lastCount,
  );
  useEffect(() => {
    if (list.result.state === "ready") setLastCount(essays.length);
  }, [list.result.state, essays.length]);
  const ownershipKnown =
    !view.isLoggedIn ||
    (list.result.state === "ready" && (!checkSession || session.result.state === "ready"));
  const mine = ownershipKnown ? essays.find((item) => ownsEssay(item, view)) : undefined;
  function openChild(child: Overlay) {
    const viewport = drawerContent.current?.closest(".ps-drawer-scroll");
    returnPoint.current = {
      scrollTop: viewport?.scrollTop ?? 0,
      essayId: child.mode === "read" ? child.essay.id : null,
    };
    setOverlay(child);
  }
  // WarmDrawer unmounts its children while closed. Restore after it opens its
  // dialog, retaining the original row even when the reader leads to editing.
  useLayoutEffect(() => {
    const point = returnPoint.current;
    const content = drawerContent.current;
    if (overlay || !point || !content) return;
    returnPoint.current = null;
    const viewport = content.closest(".ps-drawer-scroll");
    if (viewport) viewport.scrollTop = point.scrollTop;
    const row =
      point.essayId &&
      content.querySelector<HTMLButtonElement>(`[data-essay-id="${CSS.escape(point.essayId)}"]`);
    (row || composeButton.current)?.focus({ preventScroll: true });
  }, [overlay]);
  function compose() {
    if (!view.isLoggedIn) return view.onRequireLogin();
    if (!ownershipKnown) return;
    openChild({ mode: "compose", essay: mine ?? null });
  }
  const closeChild = () => setOverlay(null);
  useBackHandler(!overlay, confirmWithdraw && !withdrawing ? cancelWithdrawal : onClose);
  return (
    <>
      <WarmDrawer
        open={!overlay}
        presentation="reading"
        onClose={onClose}
        title={book.title}
        mobileHeight="browse"
        maxHeightClass="max-h-[88dvh]"
      >
        <div
          ref={drawerContent}
          className="space-y-5 pb-3"
          onKeyDownCapture={(event) => {
            if (
              event.key !== "Escape" ||
              event.nativeEvent.isComposing ||
              !confirmWithdraw ||
              withdrawInFlight.current
            )
              return;
            event.preventDefault();
            event.stopPropagation();
            if (!event.repeat) cancelWithdrawal();
          }}
        >
          <div className="ps-no-scrollbar overflow-x-auto border-b border-[var(--border-hair)]">
            <SlidingSegmentedControl
              ariaLabel="共读详情"
              variant="flat"
              options={
                [
                  { value: "overview", label: "简介" },
                  { value: "contents", label: "目录" },
                  { value: "matrix", label: "共读进度" },
                  {
                    value: "essays",
                    label: essayCount > 0 ? `长评 · ${essayCount}` : "长评",
                  },
                ] as const
              }
              value={section}
              onChange={(value) => {
                if (
                  value === "overview" ||
                  value === "contents" ||
                  value === "matrix" ||
                  value === "essays"
                ) {
                  if (value !== "overview") {
                    setConfirmWithdraw(false);
                    setWithdrawError("");
                  }
                  if ((value === "contents" || value === "essays") && !visited[value])
                    setVisited((previous) => ({ ...previous, [value]: true }));
                  setSection(value);
                }
              }}
            />
          </div>
          {(section === "overview" || section === "contents") && (
            <p className="ps-marginalia my-0 border-l-2 border-[var(--border-hair)] pl-3 text-[13px] leading-relaxed text-[var(--ink-secondary)]">
              默认显示他人批注，可在阅读页按书隐藏。
            </p>
          )}
          <div key={section} className="ps-tab-fade space-y-5">
            {section === "overview" && (
              <>
                <div className="@container ps-double-rule pt-5">
                  <div className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-4 gap-y-3 [overflow-wrap:anywhere] sm:gap-x-5">
                    <div className="@min-[336px]:row-span-2">
                      <CoReadingCover book={book} {...(shelf ? { shelf } : {})} eager />
                    </div>
                    <div className="min-w-0">
                      <div className="mb-1 flex flex-wrap items-center gap-2">
                        {book.editionNo && (
                          <span className="ps-tabular text-[12px] text-[var(--ink-muted)]">
                            {book.editionNo}
                          </span>
                        )}
                        <Stamp tone={book.status === "concluded" ? "neutral" : "vermilion"}>
                          {book.status === "concluded"
                            ? "已结营"
                            : book.enrolled
                              ? "共读进行中"
                              : book.isRecruiting
                                ? "招募中"
                                : "开放报名"}
                        </Stamp>
                        {book.submittedByLabel?.trim() ? (
                          <span className="ps-ui-label text-[12px] text-[var(--ink-muted)]">
                            由 @{book.submittedByLabel.trim().replace(/^@+/, "")} 发起
                          </span>
                        ) : null}
                      </div>
                      <p className="ps-marginalia my-1 text-[15px] text-[var(--ink-primary)]">
                        {book.author}
                      </p>
                      <BookMetadata book={book} shelf={shelf} />
                    </div>
                    <div className="flex flex-wrap items-center gap-2 pt-1 @max-[336px]:col-span-full">
                      <BookActions book={book} shelf={shelf} view={view} onBeforeOpen={onClose} />
                    </div>
                  </div>
                </div>
                {book.description && (
                  <section className="ps-double-rule pt-4">
                    <h3 className="ps-ui-label m-0 mb-2.5 text-[12px] tracking-[0.08em] text-[var(--ink-muted)]">
                      书目导读
                    </h3>
                    <p className="ps-prose m-0 whitespace-pre-wrap text-[15.5px] leading-[1.9] text-[var(--ink-secondary)]">
                      {book.description}
                    </p>
                  </section>
                )}
                {book.canWithdraw && view.onWithdrawBook && (
                  <section className="border-t border-[var(--border-hair)] pt-4">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      {confirmWithdraw ? (
                        <>
                          <div
                            id={withdrawDescriptionId}
                            className="ps-ui-label flex w-full flex-col gap-2 text-[14px] leading-relaxed text-[var(--ink-primary)]"
                          >
                            <p className="m-0">
                              撤下后将从共读大厅隐藏本书并停止新成员报名，已报名的书友仍可继续阅读与讨论，不会清空他人的本地内容。
                            </p>
                            {book.offlineCached && (
                              <p className="m-0 text-[var(--ink-secondary)]">
                                撤下大厅书目不会自动清除你本机的离线文件，如需释放空间可在书架中选择「清除离线内容」。
                              </p>
                            )}
                          </div>
                          <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
                            <button
                              ref={withdrawCancel}
                              type="button"
                              autoFocus
                              aria-describedby={withdrawDescriptionId}
                              disabled={withdrawing}
                              className="ps-cta min-h-[44px] min-w-[44px] grow whitespace-nowrap"
                              onClick={cancelWithdrawal}
                            >
                              取消
                            </button>
                            <button
                              type="button"
                              aria-describedby={withdrawDescriptionId}
                              disabled={withdrawing}
                              className="ps-cta ps-cta--quiet min-h-[44px] min-w-[44px] grow whitespace-nowrap text-[var(--accent-vermilion-ink)]"
                              onClick={withdrawBook}
                            >
                              {withdrawing ? "正在撤下…" : "确认撤下"}
                            </button>
                          </div>
                        </>
                      ) : (
                        <>
                          <span className="ps-ui-label text-[12.5px] text-[var(--ink-muted)]">
                            你可以随时撤下自己发起的共读书目。
                          </span>
                          <button
                            ref={withdrawTrigger}
                            type="button"
                            disabled={withdrawing}
                            className="ps-cta ps-cta--quiet min-h-[44px] min-w-[44px] text-[var(--ink-secondary)] hover:text-[var(--accent-vermilion-ink)]"
                            onClick={() => setConfirmWithdraw(true)}
                          >
                            撤下本书
                          </button>
                        </>
                      )}
                    </div>
                    <Feedback error={withdrawError} />
                  </section>
                )}
              </>
            )}
            {section === "contents" && localId && (
              <RequestStatus state={local.result.state} name="章节标题" reload={local.reload} />
            )}
            {section === "contents" && (
              <ChapterList
                chapters={localId && local.result.state === "ready" ? local.result.data : metadata}
                book={book}
                shelf={shelf}
                matrix={matrixEnabled ? matrix.result : { state: "loading" }}
                view={view}
                onClose={onClose}
              />
            )}
            {section === "matrix" &&
              (matrixEnabled ? (
                <RequestStatus state={matrix.result.state} name="共读进度" reload={matrix.reload} />
              ) : (
                <EmptyPlate
                  icon="users"
                  title={!view.isLoggedIn ? "登录后查看共读进度" : "报名后可查看共读进度"}
                  description={
                    !view.isLoggedIn
                      ? "登录破晓账号后，可与同读此书的书友同步章节进度矩阵。"
                      : "加入本书共读后，即可查看各位书友的章节进度与阅读时长。"
                  }
                  primaryAction={
                    !view.isLoggedIn ? (
                      <button type="button" className="ps-action-btn" onClick={view.onRequireLogin}>
                        登录破晓账号
                      </button>
                    ) : undefined
                  }
                />
              ))}
            {section === "essays" && (
              <RequestStatus state={list.result.state} name="长评" reload={list.reload} />
            )}
            {section === "matrix" && matrixEnabled && matrix.result.state === "ready" && (
              <ProgressMatrix rows={matrix.result.data} total={book.totalChapters} />
            )}
            {section === "essays" && (
              <>
                {checkSession && (
                  <RequestStatus
                    state={session.result.state}
                    name="账号信息"
                    reload={session.reload}
                  />
                )}
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-hair)] pb-3">
                  <div>
                    <h3 className="ps-display-title m-0 text-[18px] text-[var(--ink-primary)]">
                      书友长评
                    </h3>
                    <p className="ps-ui-label mt-0.5 mb-0 text-[12px] text-[var(--ink-muted)]">
                      {essayCount > 0 ? `共收录 ${essayCount} 篇长评` : "留下你的深度读后感"}
                    </p>
                  </div>
                  <button
                    type="button"
                    className="ps-cta ps-cta--compact"
                    ref={composeButton}
                    onClick={compose}
                    disabled={!ownershipKnown}
                  >
                    <Icon
                      name="pen-line"
                      size={15}
                      className="text-[var(--accent-vermilion-ink)]"
                    />
                    <span>{mine ? "编辑我的长评" : "写长评"}</span>
                  </button>
                </div>
                <Feedback error={draftWarning} />
                {list.result.state === "ready" && !essays.length && (
                  <EmptyPlate
                    icon="file-text"
                    title="暂无长评"
                    description="读完一章或全书后，写一篇长评与同读的书友交流。"
                  />
                )}
                {essays.length > 0 && (
                  <div className="divide-y divide-[var(--border-hair)]">
                    {essays.map((essay) => (
                      <button
                        type="button"
                        key={essay.id}
                        data-essay-id={essay.id}
                        onClick={() => openChild({ mode: "read", essay })}
                        className="ps-pressable group block min-w-0 w-full cursor-pointer bg-transparent px-1 py-5 text-left text-[var(--ink-primary)] [overflow-wrap:anywhere] transition-colors hover:bg-[color-mix(in_oklab,var(--bg-whisper)_56%,var(--bg-sheet))]"
                      >
                        <span className="flex min-w-0 items-start gap-3">
                          <span className="ps-display-title min-w-0 flex-1 text-[19px] leading-snug text-[var(--ink-primary)] [overflow-wrap:anywhere] group-hover:text-[var(--accent-vermilion-ink)]">
                            {essay.title}
                          </span>
                          <Icon
                            name="arrow-right"
                            size={15}
                            className="mt-1 shrink-0 text-[var(--ink-muted)] motion-safe:transition-transform motion-safe:duration-150 group-hover:translate-x-0.5 group-hover:text-[var(--accent-vermilion-ink)]"
                          />
                        </span>
                        <span className="ps-ui-label mt-2 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-[12.5px] text-[var(--ink-secondary)]">
                          <span className="inline-flex min-w-0 items-center gap-2">
                            <MoonWindowAvatar
                              src={essay.authorAvatarUrl}
                              name={essay.authorName}
                              size={24}
                            />
                            <span className="ps-marginalia min-w-0 text-[13.5px] text-[var(--ink-primary)] [overflow-wrap:anywhere]">
                              {essay.authorName}
                            </span>
                          </span>
                          <time className="ps-tabular shrink-0 whitespace-nowrap text-[12px] text-[var(--ink-muted)]">
                            {essay.updatedAt.slice(0, 10)}
                          </time>
                        </span>
                        {essay.hasSpoilerWarning && <SpoilerNotice />}
                        <span className="ps-prose mt-2.5 line-clamp-3 text-[14.5px] leading-[1.75] text-[var(--ink-secondary)]">
                          {essay.excerpt || essay.body}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      </WarmDrawer>
      {overlay?.mode === "compose" && view.isLoggedIn && (
        <EssayEditor
          book={book}
          view={view}
          essay={overlay.essay}
          onClose={closeChild}
          onSaved={(item, cleared) => {
            setDraftWarning(cleared ? "" : "长评已发布，本机草稿未能清除。");
            setSaved((prev) => [item, ...prev.filter((e) => e.id !== item.id)]);
            closeChild();
          }}
        />
      )}
      {overlay?.mode === "read" && (
        <EssayReader
          key={overlay.essay.id}
          item={overlay.essay}
          view={view}
          onClose={closeChild}
          onEdit={(essay) => setOverlay({ mode: "compose", essay })}
        />
      )}
    </>
  );
}

function ChapterList({
  book,
  chapters,
  shelf,
  matrix,
  view,
  onClose,
}: {
  book: DetailBook;
  shelf: ShelfBook | undefined;
  chapters: readonly ChapterInfo[] | undefined;
  matrix: Result<readonly CoReadingMatrixRow[]>;
  view: CoReadingViewProps;
  onClose: () => void;
}) {
  const action = useReadingAction(book, view, shelf, onClose);
  const [activeIndex, setActiveIndex] = useState<number>();
  const errorId = useId();
  const { currentChapterIndex, started } = readingPosition(book, shelf);
  const byIndex = new Map(
    chapters?.map((chapter) => [
      "index" in chapter ? chapter.index : chapter.chapterIndex - 1,
      chapter,
    ]),
  );
  // Feed results are paged. Label this subset separately from a chapter total.
  const shared = new Map<number, Set<string>>();
  for (const entry of view.circleFeed) {
    if (entry.kind !== "coreading_bubble" || !book.slug || entry.coReadingSlug !== book.slug)
      continue;
    const index = circleChapterIndex(entry);
    if (index == null) continue;
    if (!shared.has(index)) shared.set(index, new Set());
    shared.get(index)?.add(entry.id);
  }
  const total = book.totalChapters || shelf?.totalChapters || chapters?.length || 0;
  // A reader may occur in multiple matrix rows, including their current chapter.
  const readers = new Map<number, Set<string>>();
  if (matrix.state === "ready") {
    for (const row of matrix.data) {
      for (const index of [row.currentChapterIndex, ...row.completedChapterIndices]) {
        if (!readers.has(index)) readers.set(index, new Set());
        readers.get(index)?.add(row.readerFilterKey);
      }
    }
  }
  if (!total) return <EmptyPlate title="暂无章节" />;
  return (
    <section
      aria-label="目录与批注"
      className="ps-double-rule overflow-hidden rounded-[var(--ps-radius-card)] border border-[var(--border-hair)] bg-[color-mix(in_oklab,var(--bg-whisper)_22%,var(--bg-sheet))]"
    >
      <ol className="m-0 list-none divide-y divide-[var(--border-hair)] p-0">
        {Array.from({ length: total }, (_, index) => {
          const chapter = byIndex.get(index);
          const here = currentChapterIndex === index;
          const current = here && started;
          const title = chapter?.title || (here && shelf?.currentChapterTitle);
          const count = readers.get(index)?.size ?? 0;
          const targeted = activeIndex === index;
          const busy = targeted && action.pending;
          const error = targeted && !busy && !action.ready ? action.error : "";
          return (
            <li
              key={index}
              className={
                current
                  ? "border-l-2 border-l-[var(--accent-vermilion)] bg-[color-mix(in_oklab,var(--accent-vermilion)_5%,var(--bg-sheet))]"
                  : undefined
              }
            >
              <button
                type="button"
                disabled={action.disabled}
                aria-busy={busy}
                aria-describedby={error ? errorId : undefined}
                onClick={() => {
                  if (!action.requiresLogin && !action.ready) setActiveIndex(index);
                  action.activate(index);
                }}
                aria-current={current ? "location" : undefined}
                className="ps-pressable flex min-h-12 w-full cursor-pointer items-center gap-3.5 border-0 bg-transparent px-3.5 py-3 text-left text-[var(--ink-primary)] enabled:hover:bg-[var(--bg-whisper)] disabled:cursor-default"
              >
                <span className="ps-tabular min-w-[3ch] text-[12.5px] text-[var(--ink-muted)]">
                  {String(index + 1).padStart(2, "0")}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="ps-display-title block text-[16px] leading-snug [overflow-wrap:anywhere]">
                    {title || `第 ${index + 1} 章`}
                  </span>
                  <span className="ps-ui-label mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[12px] text-[var(--ink-secondary)]">
                    {current && <Stamp tone="vermilion">上次读到</Stamp>}
                    {chapter?.bubbleCount != null ? (
                      <span>{chapter.bubbleCount} 条批注</span>
                    ) : (
                      shared.has(index) && <span>书友圈有 {shared.get(index)?.size} 条批注</span>
                    )}
                    {matrix.state === "ready" && <span>{count} 人共读</span>}
                    {!action.ready && (
                      <span
                        aria-live={busy ? "polite" : undefined}
                        className="text-[var(--accent-vermilion-ink)]"
                      >
                        {error ? action.labelFor() : action.labelFor(index)}
                      </span>
                    )}
                  </span>
                </span>
                {action.ready && (
                  <Icon
                    name="chevron-right"
                    size={15}
                    className="shrink-0 text-[var(--ink-muted)]"
                  />
                )}
              </button>
              {error && (
                <p
                  id={errorId}
                  role="status"
                  className="ps-ui-label mt-0 mb-3 px-3.5 text-[13px] text-[var(--accent-vermilion-ink)] [overflow-wrap:anywhere]"
                >
                  {error}
                </p>
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
}

function ProgressMatrix({ rows, total }: { rows: readonly CoReadingMatrixRow[]; total: number }) {
  const [page, setPage] = useState(0);
  const start = Math.min(page, Math.max(0, Math.ceil(total / 20) - 1)) * 20;
  const end = Math.min(total, start + 20);
  // Some transports return one row per chapter, others return one per reader.
  const readers = useMemo(() => {
    const grouped = new Map<
      string,
      {
        row: CoReadingMatrixRow;
        avatarUrl: CoReadingMatrixRow["avatarUrl"];
        done: Set<number>;
        minutes: number;
      }
    >();
    for (const row of rows) {
      const entry = grouped.get(row.readerFilterKey) ?? {
        row,
        avatarUrl: row.avatarUrl,
        done: new Set<number>(),
        minutes: 0,
      };
      for (const idx of row.completedChapterIndices)
        if (Number.isInteger(idx) && idx >= 0 && idx < total) entry.done.add(idx);
      entry.avatarUrl ||= row.avatarUrl;
      entry.minutes += row.totalMinutes;
      if (row.currentChapterIndex > entry.row.currentChapterIndex) entry.row = row;
      grouped.set(row.readerFilterKey, entry);
    }
    return [...grouped.values()];
  }, [rows, total]);
  if (!readers.length || !total) return <EmptyPlate title="暂无共读进度" />;
  const readCell =
    "border border-[color-mix(in_oklab,var(--ink-primary)_18%,transparent)] border-b-2 border-b-[var(--ink-secondary)] bg-[var(--bg-whisper)] text-[var(--ink-primary)] font-medium";
  const unreadCell =
    "border border-[var(--border-hair)] bg-[var(--bg-sheet)] text-[var(--ink-muted)]";
  const currentOutline = "outline-2 outline-offset-1 outline-[var(--accent-vermilion)]";
  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1">
          <button
            type="button"
            aria-label="上一组章节"
            className={control}
            disabled={!start}
            onClick={() => setPage(start / 20 - 1)}
          >
            <Icon name="chevron-left" size={16} />
          </button>
          <span className="ps-tabular px-1 text-[13px] font-medium text-[var(--ink-primary)]">
            第 {start + 1}–{end} 章
          </span>
          <button
            type="button"
            aria-label="下一组章节"
            className={control}
            disabled={end >= total}
            onClick={() => setPage(start / 20 + 1)}
          >
            <Icon name="chevron-right" size={16} />
          </button>
        </div>
        <div className="ps-ui-label flex flex-wrap items-center gap-3.5 px-2 text-[12px] text-[var(--ink-secondary)]">
          <span className="inline-flex items-center gap-1.5">
            <span aria-hidden="true" className={`size-3 rounded-[2px] ${readCell}`} />
            已读
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span aria-hidden="true" className={`size-3 rounded-[2px] ${currentOutline}`} />
            当前章节
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span aria-hidden="true" className={`size-3 rounded-[2px] ${unreadCell}`} />
            未读
          </span>
        </div>
      </div>
      <div className="ps-double-rule divide-y divide-[var(--border-hair)]">
        {readers.map(({ row, avatarUrl, done, minutes }) => {
          const pct = Math.round((done.size * 100) / Math.max(1, total));
          return (
            <div key={row.readerFilterKey} className="py-5">
              <div className="mb-2.5 flex items-center gap-2.5">
                <MoonWindowAvatar src={avatarUrl} name={row.readerName} size={30} />
                <div className="min-w-0 flex-1">
                  <span className="ps-display-title block truncate text-[15px] text-[var(--ink-primary)]">
                    {row.readerName}
                  </span>
                  <span className="ps-ui-label ps-tabular block text-[12px] text-[var(--ink-muted)]">
                    {done.size} / {total} 章 · {minutes} 分钟
                  </span>
                </div>
                <span className="ps-tabular shrink-0 text-[13px] font-medium text-[var(--accent-vermilion-ink)]">
                  {pct}%
                </span>
              </div>
              <div className="mb-3 h-[1.5px] overflow-hidden bg-[var(--bg-whisper)]">
                <div className="h-full bg-[var(--accent-vermilion)]" style={{ width: `${pct}%` }} />
              </div>
              <div
                className={
                  end > 99
                    ? "grid grid-cols-5 gap-1.5 sm:grid-cols-10"
                    : "grid grid-cols-10 gap-1.5"
                }
              >
                {Array.from({ length: end - start }, (_, n) => {
                  const i = start + n;
                  const completed = done.has(i);
                  const current = row.currentChapterIndex === i;
                  const label = `第 ${i + 1} 章，${completed ? (current ? "已读，当前章节" : "已读") : current ? "在读" : "未读"}`;
                  return (
                    <span
                      key={i}
                      title={label}
                      aria-label={label}
                      role="img"
                      className={
                        "ps-tabular flex h-7 items-center justify-center rounded-[3px] text-[12px] " +
                        (completed ? readCell : unreadCell) +
                        (current ? ` ${currentOutline}` : "")
                      }
                    >
                      {i + 1}
                    </span>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

function SpoilerNotice() {
  return (
    <span className="ps-ui-label my-3 block border-l-2 border-[var(--accent-vermilion)] pl-2 text-[12px] text-[var(--accent-vermilion-ink)]">
      作者提示：本文包含关键剧情剧透
    </span>
  );
}

function EssayReader({
  item,
  view,
  onEdit,
  onClose,
}: {
  item: Essay;
  view: CoReadingViewProps;
  onEdit: (essay: Essay) => void;
  onClose: () => void;
}) {
  useBackHandler(true, onClose);
  const { result, reload } = useDetailRequest(() => loadEssay(item, view));
  return (
    <WarmDrawer
      open
      presentation="reading"
      title="长评"
      onClose={onClose}
      mobileHeight="browse"
      maxHeightClass="max-h-[92dvh]"
    >
      <RequestStatus state={result.state} name="长评正文" reload={reload} />
      {result.state === "ready" && (
        <article className="mx-auto max-w-[65ch] py-3">
          <header className="border-b border-[var(--border-hair)] pb-4">
            <h2 className="ps-display-title m-0 min-w-0 text-[24px] leading-snug tracking-[0.02em] [overflow-wrap:anywhere] sm:text-[26px]">
              {result.data.title}
            </h2>
            <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-2.5">
                <MoonWindowAvatar
                  src={result.data.authorAvatarUrl ?? item.authorAvatarUrl}
                  name={result.data.authorName}
                  size={32}
                />
                <div className="min-w-0 [overflow-wrap:anywhere]">
                  <span className="ps-marginalia block text-[14.5px] leading-tight text-[var(--ink-primary)]">
                    {result.data.authorName}
                  </span>
                  <time className="ps-tabular text-[12px] text-[var(--ink-muted)]">
                    {result.data.updatedAt.slice(0, 10)}
                  </time>
                </div>
              </div>
              {canEdit(result.data, view) && (
                <button
                  type="button"
                  className="ps-action-btn ps-focus-inset ps-pressable min-h-11 px-3.5 text-[13px]"
                  onClick={() => onEdit(result.data)}
                >
                  <Icon name="pen-line" size={15} />
                  编辑长评
                </button>
              )}
            </div>
          </header>
          {result.data.hasSpoilerWarning && <SpoilerNotice />}
          <div className="pt-2">
            <EssayBody
              blocks={
                result.data.blocks?.length ? result.data.blocks : parseEssayBlocks(result.data.body)
              }
            />
          </div>
          <div className="mt-6 flex justify-center border-t border-[var(--border-hair)] pt-4">
            <Fleuron className="mx-auto" />
          </div>
        </article>
      )}
    </WarmDrawer>
  );
}

type EssayText = { title: string; body: string; quote: string; spoiler: boolean };
type EssayDraft = EssayText & { essayId: string | null; revision: number | null };
type EssayField = "title" | "quote" | "body";
type EssayFocusSnapshot = {
  field: EssayField | null;
  selectionStart: number | null;
  selectionEnd: number | null;
  fieldScrollTop: number;
  viewportScrollTop: number;
};

const essayModeControl =
  control + " border-b-2 border-transparent aria-pressed:border-b-[var(--ink-primary)]";

// D94 reads this exact key and account map. Keep all quotation in quote or
// in >-prefixed body lines, never a second copy of the structured blocks.
function essayDraftKey(bookId: string) {
  return `ps:v3:essay-draft:${bookId}`;
}

function readDrafts(key: string): Record<string, EssayDraft> {
  const raw = localStorage.getItem(key);
  if (!raw) return {};
  try {
    const value = JSON.parse(raw);
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

function loadDraft(key: string, scope: string) {
  try {
    const draft = readDrafts(key)[scope];
    if (
      draft &&
      typeof draft.title === "string" &&
      typeof draft.body === "string" &&
      typeof draft.quote === "string" &&
      typeof draft.spoiler === "boolean"
    )
      return draft;
  } catch {
    // Storage can be unavailable. The editor must still work in memory.
  }
  return null;
}

function storeDraft(key: string, scope: string, draft: EssayDraft | null) {
  try {
    const drafts = readDrafts(key);
    if (draft) drafts[scope] = draft;
    else delete drafts[scope];
    if (Object.keys(drafts).length) localStorage.setItem(key, JSON.stringify(drafts));
    else localStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

type EssayEditorProps = DetailProps & {
  essay: Essay | null;
  onSaved: (item: Essay, cleared: boolean) => void;
};

function EssayEditor(props: EssayEditorProps) {
  const { essay, view, onClose } = props;
  const needsDetail = !!essay && !canEdit(essay, view);
  const { result, reload } = useDetailRequest(async () => {
    if (!essay) throw new Error();
    const full = await loadEssay(essay, view);
    if (!canEdit(full, view)) throw new Error();
    return full;
  }, needsDetail);
  const waiting = needsDetail && result.state !== "ready";
  useBackHandler(waiting, onClose);
  if (needsDetail && result.state !== "ready")
    return (
      <WarmDialog open title="编辑长评" onClose={onClose}>
        <RequestStatus state={result.state} name="长评正文" reload={reload} />
      </WarmDialog>
    );
  return <EssayComposer {...props} essay={result.state === "ready" ? result.data : essay} />;
}

function EssayComposer({ book, view, essay, onClose, onSaved }: EssayEditorProps) {
  const scope = view.session?.authenticated ? view.session.accountScope : null;
  const key = essayDraftKey(book.id);
  const baseline: EssayDraft = {
    essayId: essay?.id ?? null,
    revision: essay?.revision ?? null,
    title: essay?.title ?? "",
    body: essay ? essayBody(essay) : "",
    spoiler: essay?.hasSpoilerWarning ?? false,
    quote: "",
  };
  const [draft, setDraft] = useState(() => (scope ? loadDraft(key, scope) : null));
  const [storageFailed, setStorageFailed] = useState(false);
  const [mode, setMode] = useState<"edit" | "preview">("edit");
  const [discardPrompt, setDiscardPrompt] = useState(false);
  const titleRef = useRef<HTMLInputElement>(null);
  const quoteRef = useRef<HTMLTextAreaElement>(null);
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const editorViewportRef = useRef<HTMLDivElement>(null);
  const focusSnapshotRef = useRef<EssayFocusSnapshot | null>(null);
  const lastEssayFieldRef = useRef<EssayField | null>(null);
  const stale =
    draft && (draft.essayId !== baseline.essayId || draft.revision !== baseline.revision);
  const { title, body, quote, spoiler } = draft ?? baseline;
  function change(patch: Partial<EssayText>) {
    const next = {
      ...baseline,
      ...draft,
      ...patch,
      essayId: baseline.essayId,
      revision: baseline.revision,
    };
    const value =
      next.title === baseline.title &&
      next.body === baseline.body &&
      next.quote === baseline.quote &&
      next.spoiler === baseline.spoiler
        ? null
        : next;
    setDraft(value);
    setStorageFailed(!scope || !storeDraft(key, scope, value));
  }
  const { pending, error, run } = usePendingAction();
  const preserveEditorPosition = () => {
    const active = document.activeElement;
    const activeField: EssayField | null =
      active === titleRef.current
        ? "title"
        : active === quoteRef.current
          ? "quote"
          : active === bodyRef.current
            ? "body"
            : null;
    const field = activeField ?? lastEssayFieldRef.current;
    const element =
      field === "title"
        ? titleRef.current
        : field === "quote"
          ? quoteRef.current
          : field === "body"
            ? bodyRef.current
            : null;
    focusSnapshotRef.current = {
      field,
      selectionStart: element?.selectionStart ?? null,
      selectionEnd: element?.selectionEnd ?? null,
      fieldScrollTop: element?.scrollTop ?? 0,
      viewportScrollTop: editorViewportRef.current?.scrollTop ?? 0,
    };
  };
  useEffect(() => {
    if (mode !== "edit") return;
    const snapshot = focusSnapshotRef.current;
    if (!snapshot) return;
    const frame = requestAnimationFrame(() => {
      editorViewportRef.current?.scrollTo({ top: snapshot.viewportScrollTop });
      const element =
        snapshot.field === "title"
          ? titleRef.current
          : snapshot.field === "quote"
            ? quoteRef.current
            : snapshot.field === "body"
              ? bodyRef.current
              : null;
      if (!element) return;
      element.focus({ preventScroll: true });
      element.scrollTop = snapshot.fieldScrollTop;
      if (snapshot.selectionStart != null && snapshot.selectionEnd != null)
        element.setSelectionRange(snapshot.selectionStart, snapshot.selectionEnd);
    });
    return () => cancelAnimationFrame(frame);
  }, [mode]);
  const returnToEdit = () => setMode("edit");
  const showPreview = () => {
    if (pending || stale || discardPrompt) return;
    preserveEditorPosition();
    setMode("preview");
  };
  const close = () => {
    if (pending) return;
    if (mode === "preview") {
      returnToEdit();
      return;
    }
    if (storageFailed && draft) {
      setDiscardPrompt(true);
      return;
    }
    onClose();
  };
  const abandonChanges = () => {
    if (scope) storeDraft(key, scope, null);
    setDraft(null);
    setDiscardPrompt(false);
    onClose();
  };
  const discardStaleDraft = () => {
    setStorageFailed(scope ? !storeDraft(key, scope, null) : false);
    setDraft(null);
    setDiscardPrompt(false);
  };
  useBackHandler(true, close);
  // Keep exact block boundaries (including multiline quotes) for title-only edits.
  const keepStructuredBlocks = !!essay?.blocks?.length && body === baseline.body;
  const blocks: EssayBlock[] = keepStructuredBlocks
    ? [...essay!.blocks!]
    : parseEssayBlocks(body, quote);
  if (keepStructuredBlocks && quote.trim()) blocks.unshift({ kind: "quote", text: quote.trim() });
  const count = blocks.reduce(
    (sum, b) => sum + (b.kind === "quote" ? Array.from(b.text).length : 0),
    0,
  );
  const limited = essay?.visibility !== "members_only";
  const overLimit = limited && count > 1000;
  const valid = !!title.trim() && !!body.trim() && !overLimit && !stale && (!essay || !!draft);
  return (
    <WarmDialog open title={essay ? "编辑长评" : "写长评"} subtitle={book.title} onClose={close}>
      <div className="space-y-3">
        {discardPrompt && (
          <div
            role="alertdialog"
            aria-label="草稿保存失败"
            className="border-b border-[var(--border-hair)] pb-3"
          >
            <Feedback error="本机草稿保存失败，修改尚未可靠保存。" />
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                className={control + " min-h-11"}
                onClick={() => setDiscardPrompt(false)}
              >
                继续编辑
              </button>
              <button type="button" className={control + " min-h-11"} onClick={abandonChanges}>
                放弃修改
              </button>
            </div>
          </div>
        )}
        {stale && (
          <div role="alert" className="border-b border-[var(--border-hair)] pb-3">
            <Feedback error="本地草稿来自较旧版本，无法直接编辑当前内容。" />
            <button type="button" className={control + " min-h-11"} onClick={discardStaleDraft}>
              放弃旧草稿
            </button>
          </div>
        )}
        <div className="flex gap-2" role="group" aria-label="长评视图">
          <button
            type="button"
            className={essayModeControl}
            aria-pressed={mode === "edit"}
            disabled={pending || !!stale || discardPrompt}
            onClick={returnToEdit}
          >
            编辑
          </button>
          <button
            type="button"
            className={essayModeControl}
            aria-pressed={mode === "preview"}
            disabled={pending || !!stale || discardPrompt}
            onClick={showPreview}
          >
            预览
          </button>
        </div>
        <div ref={editorViewportRef} className="max-h-[62dvh] overflow-y-auto pr-1">
          {mode === "preview" ? (
            <article aria-label="长评预览" className="py-1">
              <h2 className="ps-display-title m-0 text-[23px]">{title.trim() || "未命名长评"}</h2>
              {spoiler && <SpoilerNotice />}
              {overLimit && (
                <p
                  role="status"
                  className="ps-ui-label text-[12px] text-[var(--accent-vermilion-ink)]"
                >
                  引文超出 {count - 1000} 字
                </p>
              )}
              <EssayBody blocks={blocks} />
              <Fleuron className="mx-auto" />
              <button
                type="button"
                className={control + " min-h-11 w-full justify-center"}
                onClick={returnToEdit}
              >
                返回编辑
              </button>
            </article>
          ) : (
            <form
              aria-busy={pending}
              onSubmit={(e) => {
                e.preventDefault();
                if (!valid) return;
                void run(
                  async () => {
                    const fullBody = quote.trim()
                      ? quote.trim().replace(/^/gm, "> ") + "\n\n" + body.trim()
                      : body.trim();
                    const item = await view.onSaveEssay({
                      bookId: book.id,
                      title: title.trim(),
                      body: fullBody,
                      blocks,
                      quotedOriginalWordsCount: count,
                      hasSpoilerWarning: spoiler,
                      ...(essay && {
                        revision: essay.revision,
                        // The existing native bridge also requires the exact publication reference.
                        essayRef: essay.id,
                        expectedRevision: essay.revision,
                        authorSlug: essay.authorSlug,
                        visibility: essay.visibility,
                      }),
                    });
                    if (!item || item.bookId !== book.id || (essay && item.id !== essay.id))
                      throw new Error();
                    // Finish cleanup even if the drawer was dismissed during publication.
                    // A later edit in another window must not be removed by this response.
                    const cleared =
                      !scope ||
                      (JSON.stringify(loadDraft(key, scope)) === JSON.stringify(draft) &&
                        storeDraft(key, scope, null));
                    return { item, cleared };
                  },
                  essay
                    ? "长评未更新，请重新打开长评，核对最新内容后再试。"
                    : "长评未发布，请重试。",
                  ({ item, cleared }) => onSaved(item, cleared),
                );
              }}
            >
              <fieldset
                disabled={pending || !!stale || discardPrompt}
                className="ps-ui-label m-0 grid min-w-0 gap-3 border-0 p-0 text-[13px]"
              >
                <label>
                  标题
                  <input
                    ref={titleRef}
                    required
                    maxLength={200}
                    className={field}
                    value={title}
                    onFocus={() => {
                      lastEssayFieldRef.current = "title";
                    }}
                    onChange={(e) => change({ title: e.target.value })}
                  />
                </label>
                <label>
                  原文引文（选填）
                  <textarea
                    ref={quoteRef}
                    rows={3}
                    value={quote}
                    aria-invalid={overLimit}
                    onFocus={() => {
                      lastEssayFieldRef.current = "quote";
                    }}
                    onChange={(e) => change({ quote: e.target.value })}
                    className={field + " ps-marginalia"}
                  />
                </label>
                <div
                  className={
                    "flex justify-between gap-2 text-[12px] " +
                    (overLimit ? "text-[var(--accent-vermilion-ink)]" : "text-[var(--ink-muted)]")
                  }
                >
                  <span>正文中以 &gt; 开头的行也计入引文</span>
                  <span className="ps-tabular shrink-0">
                    {overLimit
                      ? `引文超出 ${count - 1000} 字`
                      : `${count}${limited ? " / 1000" : ""} 字`}
                  </span>
                </div>
                <label>
                  正文
                  <textarea
                    ref={bodyRef}
                    required
                    className={field + " ps-prose leading-relaxed"}
                    rows={7}
                    value={body}
                    onFocus={() => {
                      lastEssayFieldRef.current = "body";
                    }}
                    onChange={(e) => change({ body: e.target.value })}
                  />
                </label>
                <WarmSwitch
                  label="提示读者有关键剧情剧透"
                  checked={spoiler}
                  onCheckedChange={(spoiler) => change({ spoiler })}
                  disabled={pending || !!stale || discardPrompt}
                />
                <span role="status" className="text-[12px] text-[var(--ink-muted)]">
                  {storageFailed
                    ? "本机草稿保存失败，关闭前请选择继续编辑或放弃修改。"
                    : draft && "草稿已自动保存"}
                </span>
                <Feedback error={overLimit ? `引文超出 ${count - 1000} 字，请删减。` : error} />
                <div className="flex justify-end gap-3">
                  <button type="button" className={control} onClick={close}>
                    关闭
                  </button>
                  <button
                    type="submit"
                    className="ps-action-btn ps-focus-inset ps-pressable"
                    style={
                      !valid || pending
                        ? {
                            cursor: "default",
                            background: "var(--bg-whisper)",
                            color: "var(--ink-muted)",
                          }
                        : undefined
                    }
                    disabled={!valid || pending}
                  >
                    {pending ? "发布中…" : essay ? "发布修改" : "发布长评"}
                  </button>
                </div>
              </fieldset>
            </form>
          )}
        </div>
      </div>
    </WarmDialog>
  );
}

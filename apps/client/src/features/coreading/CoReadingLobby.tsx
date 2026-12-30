import { useMemo, useState } from "react";
import { EditorialSectionHeader, EmptyPlate, Icon } from "@/components/primitives";
import { WishAction } from "@/features/wishlist/WishProvider";
import { buildCoreadingWishKey, type WishRecord } from "@/features/wishlist/wishSources";
import type { CoReadingBookSummary, ShelfBook } from "@/ports/types";
import type { CoReadingViewProps } from "./CoReadingView";
import { CoReadingDetailDrawer } from "./CoReadingDetailDrawer";
import { BookActions, BookMetadata, CoReadingCover, readingPercent } from "./CoReadingBook";
import {
  control,
  LoadingPlate,
  readingPrimary,
  readingTag,
  readingWish,
} from "./CommunityControls";

// Cards can sit open for a long time. WishAction reads only the key until
// selection, so fix the timestamp when the provider first uses the record.
export function wishOnSelection(item: Omit<WishRecord, "createdAt">): WishRecord {
  let createdAt: string | undefined;
  return {
    ...item,
    get createdAt() {
      return (createdAt ??= new Date().toISOString());
    },
  };
}

// Match the first shelf row across all eligible keys, even when an earlier slug
// and a later ID point to different copies. Excerpts never use the local ID.
export function useShelfLookup(shelfBooks: readonly ShelfBook[]) {
  return useMemo(() => {
    const positions = new Map<string, number>();
    function remember(key: string, index: number) {
      if (!positions.has(key)) positions.set(key, index);
    }
    shelfBooks.forEach((item, index) => {
      if (item.origin !== "coreading") return;
      remember(`local:${item.id}`, index);
      if (item.coReadingBookId !== undefined) remember(`remote:${item.coReadingBookId}`, index);
      if (item.coReadingSlug !== undefined) remember(`slug:${item.coReadingSlug}`, index);
    });
    return (book: CoReadingBookSummary, mode: "link" | "excerpt" = "link") => {
      const first = Math.min(
        positions.get(`remote:${book.id}`) ?? Infinity,
        mode === "link" ? (positions.get(`local:${book.id}`) ?? Infinity) : Infinity,
        book.slug || mode === "excerpt"
          ? (positions.get(`slug:${book.slug}`) ?? Infinity)
          : Infinity,
      );
      return shelfBooks[first];
    };
  }, [shelfBooks]);
}

export function CoReadingLobby({
  view,
  refresh,
  loading,
  failed,
}: {
  view: CoReadingViewProps;
  refresh: () => void;
  loading: boolean;
  failed: boolean;
}) {
  const [bookId, setBookId] = useState<string | null>(null);
  const shelfFor = useShelfLookup(view.shelfBooks);
  const { books, sections } = useMemo(() => {
    const books = view.lobbyBooks
      .map((book) => ({ book, shelf: shelfFor(book) }))
      .filter(({ book, shelf }) => book.status !== "taken_down" && !shelf?.coReadingTakenDown);
    const sections = [
      {
        status: "active",
        group: books.filter(
          ({ book }) => book.status === "active" || (book.status as string) === "recruiting",
        ),
      },
      { status: "concluded", group: books.filter(({ book }) => book.status === "concluded") },
    ].filter(({ group }) => group.length > 0);
    return { books, sections };
  }, [view.lobbyBooks, shelfFor]);
  const current = books.find(({ book }) => book.id === bookId)?.book;
  if (bookId !== null && !current) setBookId(null);

  if (!sections.length && loading) return <LoadingPlate>正在加载共读书目…</LoadingPlate>;
  if (!sections.length && failed) return null;

  const launch = view.onOpenSubmitBook ? (
    <button
      type="button"
      aria-haspopup="dialog"
      className={`ps-bracket-btn ps-bracket-btn--lobby${sections.length ? " ps-bracket-btn--compact" : ""}`}
      onClick={() => (view.isLoggedIn ? view.onOpenSubmitBook?.() : view.onRequireLogin())}
    >
      发起共读
    </button>
  ) : null;

  if (!sections.length) {
    const refreshBtn = (
      <button type="button" className={control} onClick={refresh}>
        刷新书目
      </button>
    );
    const loginBtn = (
      <button type="button" className={readingPrimary} onClick={view.onRequireLogin}>
        登录破晓账号
      </button>
    );
    return (
      <EmptyPlate
        title="暂无共读书目"
        description={
          view.isLoggedIn ? "有新书时会显示在这里。" : "登录后可加入共读，和书友交流批注与长评。"
        }
        primaryAction={view.isLoggedIn ? (launch ?? refreshBtn) : loginBtn}
        secondaryActions={view.isLoggedIn ? (launch ? refreshBtn : null) : launch}
      />
    );
  }
  return (
    <div className="w-full min-w-0 space-y-8">
      {sections.map(({ status, group }, index) => {
        const active = status === "active";
        return (
          <section key={status} className="@container">
            <EditorialSectionHeader
              eyebrow={active ? "01 / NOW READING" : "02 / PAST READINGS"}
              title={active ? "当期共读" : "往期共读"}
              className="ps-reading-heading mb-3 [&_.ps-latin-eyebrow]:hidden sm:[&_.ps-latin-eyebrow]:block"
              action={
                <>
                  <span className="ps-ui-label text-[12px] text-[var(--ink-muted)] tabular-nums">
                    {active ? `共 ${group.length} 本` : "结营后仍可补报名"}
                  </span>
                  {index === 0 && launch}
                </>
              }
            />
            {active ? (
              <div className={`grid gap-4 ${group.length > 1 ? "lg:grid-cols-2" : ""}`}>
                {group.map(({ book, shelf }, index) => (
                  <ActiveBookCard
                    key={book.id}
                    eager={index === 0}
                    book={book}
                    shelf={shelf}
                    view={view}
                    onDetail={() => setBookId(book.id)}
                  />
                ))}
              </div>
            ) : (
              <div className="ps-double-rule overflow-hidden rounded-[var(--ps-radius-card)] border border-[var(--border-hair)] bg-[var(--bg-sheet)]">
                <div className="divide-y divide-[var(--border-hair)]">
                  {group.map(({ book, shelf }) => (
                    <PastBookRow
                      key={book.id}
                      book={book}
                      shelf={shelf}
                      view={view}
                      onDetail={() => setBookId(book.id)}
                    />
                  ))}
                </div>
              </div>
            )}
          </section>
        );
      })}
      {current && (
        <CoReadingDetailDrawer
          key={current.id}
          book={current}
          view={view}
          onClose={() => setBookId(null)}
        />
      )}
    </div>
  );
}

function submitterAttribution(label?: string | null): string {
  const clean = label?.trim().replace(/^@+/, "");
  return clean ? `由 @${clean} 发起` : "";
}

function BookStatus({ book, shelf }: { book: CoReadingBookSummary; shelf: ShelfBook | undefined }) {
  // BookMetadata already labels enrolled books with a ready local copy.
  const offlineInMetadata = book.enrolled && shelf?.origin === "coreading" && shelf.offlineReady;
  return (
    <>
      {book.enrolled ? (
        <span className={readingTag}>已加入</span>
      ) : book.status !== "concluded" ? (
        <span className={readingTag}>{book.isRecruiting ? "招募中" : "报名中"}</span>
      ) : null}
      {book.offlineCached && !offlineInMetadata && (
        <span className="ps-ui-label inline-flex shrink-0 items-center gap-1 text-[12px] whitespace-nowrap text-[var(--ink-secondary)]">
          <Icon name="check-circle" size={15} />
          已离线
        </span>
      )}
    </>
  );
}

function ActiveBookCard({
  book,
  shelf,
  view,
  onDetail,
  eager,
}: {
  book: CoReadingBookSummary;
  shelf: ShelfBook | undefined;
  view: CoReadingViewProps;
  onDetail: () => void;
  eager: boolean;
}) {
  const percent = readingPercent(book);
  const detailSummary =
    book.essayCount > 0
      ? `${book.essayCount} 篇长评`
      : book.enrolledCount > 0
        ? `${book.enrolledCount} 位书友参与`
        : "书友进度";
  return (
    <article className="border flex min-w-0 flex-col overflow-hidden rounded-[var(--ps-radius-card)] border-[var(--border-hair)] border-t-2 border-t-[var(--accent-vermilion)] bg-[var(--bg-sheet)] shadow-[var(--ps-shadow-card)]">
      <div className="flex flex-1 flex-col p-4 sm:p-5">
        <div className="flex flex-1 items-start gap-4 sm:gap-5">
          <CoReadingCover book={book} {...(shelf ? { shelf } : {})} eager={eager} />
          <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
            <div className="mb-1.5 flex flex-wrap items-center gap-x-2 gap-y-1">
              {book.editionNo && (
                <span className="ps-tabular text-[12px] text-[var(--ink-muted)]">
                  {book.editionNo}
                </span>
              )}
              <BookStatus book={book} shelf={shelf} />
              {book.presentation === "comic" ? (
                <span className="ps-ui-label rounded-[var(--ps-radius-control)] border border-[var(--border-hair)] bg-[var(--bg-whisper)] px-1.5 py-0.5 text-[12px] text-[var(--ink-secondary)]">
                  漫画
                </span>
              ) : book.presentation === "fixed" ? (
                <span className="ps-ui-label rounded-[var(--ps-radius-control)] border border-[var(--border-hair)] bg-[var(--bg-whisper)] px-1.5 py-0.5 text-[12px] text-[var(--ink-secondary)]">
                  固定版式
                </span>
              ) : null}
              {submitterAttribution(book.submittedByLabel) ? (
                <span className="ps-ui-label text-[12px] text-[var(--ink-muted)]">
                  {submitterAttribution(book.submittedByLabel)}
                </span>
              ) : null}
            </div>
            <h3 className="ps-display-title m-0 text-[22px] leading-snug tracking-[0.01em] sm:text-[24px]">
              {book.title}
            </h3>
            <p className="ps-marginalia mt-1 mb-2 text-[14.5px] text-[var(--ink-secondary)]">
              {book.author}
            </p>
            <BookMetadata book={book} shelf={shelf} />
          </div>
        </div>
        {book.enrolled && (
          <div
            role="progressbar"
            aria-label="已读章节"
            aria-valuenow={percent}
            className="mt-3 h-[1.5px] bg-[var(--bg-whisper)]"
          >
            <div
              className="h-full origin-left bg-[var(--accent-vermilion)] motion-safe:transition-transform motion-safe:duration-500"
              style={{ transform: `scaleX(${percent / 100})` }}
            />
          </div>
        )}
        <div className="mt-4 flex flex-wrap items-center gap-2.5 [overflow-wrap:anywhere] [&>button:first-child]:flex-1 sm:[&>button:first-child]:flex-initial [&>[role=alert]]:order-last [&>[role=alert]]:basis-full">
          <BookActions book={book} shelf={shelf} view={view} />
          {book.id.trim() && book.title.trim() && (
            <WishAction
              className={`${readingWish} ml-auto shrink-0`}
              item={wishOnSelection({
                key: buildCoreadingWishKey(book.id),
                sourceKind: "coreading",
                sourceId: book.id,
                bookId: book.id,
                title: book.title,
                author: book.author,
              })}
            />
          )}
        </div>
      </div>
      <button
        type="button"
        className="group ps-focus-inset flex min-h-[46px] w-full cursor-pointer items-center justify-between gap-3 border-0 border-t border-[var(--border-hair)] bg-[color-mix(in_oklab,var(--bg-whisper)_42%,var(--bg-sheet))] px-4 py-2.5 text-left transition-colors hover:bg-[var(--bg-whisper)] active:bg-[var(--bg-whisper)] sm:px-5"
        aria-label={`查看《${book.title}》进度与长评`}
        onClick={onDetail}
      >
        <span className="inline-flex min-w-0 items-center gap-2.5">
          <span
            aria-hidden="true"
            className="h-3 w-[2px] shrink-0 bg-[color-mix(in_oklab,var(--accent-vermilion)_78%,transparent)]"
          />
          <span className="ps-ui-label text-[13px] tracking-[0.02em] text-[var(--ink-primary)] group-hover:text-[var(--accent-vermilion-ink)]">
            进度与长评
          </span>
        </span>
        <span className="inline-flex shrink-0 items-center gap-1.5 text-[12px] text-[var(--ink-muted)]">
          <span className="ps-ui-label ps-tabular text-[12px] text-[var(--ink-secondary)]">
            {detailSummary}
          </span>
          <Icon
            name="chevron-right"
            size={14}
            className="text-[var(--ink-muted)] motion-safe:transition-transform motion-safe:duration-150 group-hover:translate-x-0.5 group-hover:text-[var(--accent-vermilion-ink)]"
          />
        </span>
      </button>
    </article>
  );
}

function PastBookRow({
  book,
  shelf,
  view,
  onDetail,
}: {
  book: CoReadingBookSummary;
  shelf: ShelfBook | undefined;
  view: CoReadingViewProps;
  onDetail: () => void;
}) {
  const percent = readingPercent(book);
  return (
    <article className="flex min-w-0 flex-col gap-3 px-4 py-4 transition-colors hover:bg-[color-mix(in_oklab,var(--bg-whisper)_45%,var(--bg-sheet))] sm:flex-row sm:items-center sm:gap-5 sm:px-5">
      <div className="flex min-w-0 flex-1 items-start gap-3.5 sm:items-center">
        <div className="ps-past-book-cover shrink-0">
          <CoReadingCover book={book} {...(shelf ? { shelf } : {})} />
        </div>
        <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
          <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
            {book.editionNo && (
              <span className="ps-tabular text-[12px] text-[var(--ink-muted)]">
                {book.editionNo}
              </span>
            )}
            <h3 className="ps-display-title m-0 text-[17.5px] leading-snug text-[var(--ink-primary)] sm:text-[18.5px]">
              {book.title}
            </h3>
            <span className="ps-marginalia text-[13.5px] text-[var(--ink-secondary)]">
              {book.author}
            </span>
            {book.presentation === "comic" ? (
              <span className="ps-ui-label rounded-[var(--ps-radius-control)] border border-[var(--border-hair)] bg-[var(--bg-whisper)] px-1.5 py-0.5 text-[12px] text-[var(--ink-secondary)]">
                漫画
              </span>
            ) : book.presentation === "fixed" ? (
              <span className="ps-ui-label rounded-[var(--ps-radius-control)] border border-[var(--border-hair)] bg-[var(--bg-whisper)] px-1.5 py-0.5 text-[12px] text-[var(--ink-secondary)]">
                固定版式
              </span>
            ) : null}
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
            <BookStatus book={book} shelf={shelf} />
            <BookMetadata book={book} shelf={shelf} />
            {submitterAttribution(book.submittedByLabel) ? (
              <span className="ps-ui-label text-[12px] text-[var(--ink-muted)]">
                {submitterAttribution(book.submittedByLabel)}
              </span>
            ) : null}
            {book.enrolled && percent > 0 ? (
              <span className="ps-tabular text-[12px] text-[var(--accent-vermilion-ink)]">
                已读 {percent}%
              </span>
            ) : null}
          </div>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 [overflow-wrap:anywhere] sm:justify-end [&>[role=alert]]:order-last [&>[role=alert]]:basis-full">
        <BookActions book={book} shelf={shelf} view={view} />
        <button
          type="button"
          className="group ps-focus-inset ps-ui-label inline-flex min-h-11 min-w-11 cursor-pointer items-center justify-center gap-1 rounded-[var(--ps-radius-control)] border-0 bg-transparent px-2.5 text-[13px] text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-whisper)] hover:text-[var(--accent-vermilion-ink)]"
          aria-label={`查看《${book.title}》进度与长评`}
          onClick={onDetail}
        >
          <span>进度与长评</span>
          {book.essayCount > 0 ? (
            <span className="ps-tabular text-[12px] text-[var(--ink-muted)]">
              {book.essayCount}
            </span>
          ) : null}
          <Icon
            name="chevron-right"
            size={13}
            className="text-[var(--ink-muted)] motion-safe:transition-transform motion-safe:duration-150 group-hover:translate-x-0.5 group-hover:text-[var(--accent-vermilion-ink)]"
          />
        </button>
        {book.id.trim() && book.title.trim() && (
          <WishAction
            className={readingWish}
            item={wishOnSelection({
              key: buildCoreadingWishKey(book.id),
              sourceKind: "coreading",
              sourceId: book.id,
              bookId: book.id,
              title: book.title,
              author: book.author,
            })}
          />
        )}
      </div>
    </article>
  );
}

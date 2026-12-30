import { lazy, Suspense } from "react";
import { Icon, WarmDialog } from "@/components/primitives";
import {
  BookActions,
  isCoReadingSubmissionEligible,
  type BookActionHandlers,
} from "./BookActionSheet";
import type { BookJourneyActions } from "./BookJourney";
import { HardcoverCover } from "./HardcoverCover";
import type { ShelfBook } from "@/ports/types";

const BookJourney = lazy(() => import("./BookJourney"));

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function BookDetailSheet({
  book,
  onClose,
  onOpenBook,
  onOpenBookAtLocation,
  onLoadBookJourney,
  onOpenBookplate,
  ...actions
}: BookJourneyActions &
  BookActionHandlers &
  Readonly<{
    book: ShelfBook | null;
    onClose: () => void;
    onOpenBook: (book: ShelfBook) => void;
    onOpenBookplate?: (book: ShelfBook) => void;
  }>) {
  const started =
    book &&
    (book.isFinished ||
      book.progressPercent > 0 ||
      book.currentChapterIndex > 0 ||
      book.completedChapterKeys.length > 0);
  const isComic =
    Boolean(book) &&
    (book!.format === "CBZ" || book!.format === "ZIP" || book!.presentation === "comic");
  const formatLabel = book
    ? book.format === "COREADING"
      ? book.presentation === "comic"
        ? "共读 · 漫画"
        : book.sourceFormat
          ? `共读 · ${book.sourceFormat === "FIXED_EPUB" ? "固定版式" : book.sourceFormat}`
          : "共读"
      : book.format === "FIXED_EPUB"
        ? "固定版式 EPUB"
        : book.format
    : "";
  const metadata = book
    ? ([
        ["格式", formatLabel],
        [
          "存储",
          book.localFileReleased
            ? "已释放本机副本"
            : book.storageMode === "link"
              ? "关联原文件"
              : "本机副本",
        ],
        ["大小", book.fileSizeBytes > 0 ? formatBytes(book.fileSizeBytes) : "未知"],
        [
          "进度",
          book.isFinished
            ? "已读完"
            : started
              ? `第 ${book.currentChapterIndex + 1} ${isComic ? "页" : "章"} · ${Math.round(book.progressPercent)}%`
              : "未开始阅读",
        ],
      ] as const)
    : [];
  const canSubmitCoReading = Boolean(
    book && actions.onSubmitToCoReading && isCoReadingSubmissionEligible(book),
  );
  return (
    <WarmDialog
      open={Boolean(book)}
      onClose={onClose}
      title="书籍详情"
      widthClass="w-[min(640px,calc(100vw-32px))]"
    >
      {book ? (
        <div className="flex flex-col gap-4">
          <div className="grid grid-cols-[104px_minmax(0,1fr)] items-start gap-4">
            <div className="w-[104px] shrink-0">
              <HardcoverCover book={book} size="detail" />
            </div>
            <div className="min-w-0 [overflow-wrap:anywhere]">
              <h2 className="ps-display-title m-0 line-clamp-4 text-[20px] text-[var(--ink-primary)]">
                {book.title}
              </h2>
              <p className="ps-ui-label mt-1.5 mb-0 text-[13px] text-[var(--ink-secondary)]">
                {book.author.trim() || "未知作者"}
              </p>
            </div>
          </div>

          <dl className="grid grid-cols-2 border-y border-[var(--border-hair)]">
            {metadata.map(([label, value], index) => (
              <div
                key={label}
                className={`min-w-0 py-2.5 ${index < 2 ? "border-b border-[var(--border-hair)]" : ""} ${index % 2 === 1 ? "border-l border-[var(--border-hair)] pl-3" : "pr-3"}`}
              >
                <dt className="ps-ui-label m-0 text-[12px] text-[var(--ink-secondary)]">{label}</dt>
                <dd className="ps-ui-label m-0 mt-1 text-[13px] text-[var(--ink-primary)] [overflow-wrap:anywhere]">
                  {value}
                </dd>
              </div>
            ))}
          </dl>

          <div className="flex flex-col gap-2.5">
            <button
              type="button"
              onClick={() => onOpenBook(book)}
              className="ps-cta min-h-[44px] w-full min-w-[44px]"
            >
              {started && !book.isFinished ? "继续阅读" : "开始阅读"}
            </button>
            {book.isFinished && !book.coReadingTakenDown && onOpenBookplate ? (
              <button
                type="button"
                onClick={() => onOpenBookplate(book)}
                className="ps-cta ps-cta--quiet min-h-[44px] w-full min-w-[44px]"
              >
                <Icon name="image" size={16} />
                生成藏书票
              </button>
            ) : null}
            {canSubmitCoReading ? (
              <button
                type="button"
                onClick={() => actions.onSubmitToCoReading?.()}
                disabled={actions.removeBusy}
                className="ps-bracket-btn min-h-[44px] w-full min-w-[44px]"
              >
                <Icon name="book-marked" size={16} />
                发起共读
              </button>
            ) : null}
          </div>

          <Suspense
            fallback={
              <p role="status" className="ps-ui-label m-0">
                正在加载阅读记录…
              </p>
            }
          >
            <BookJourney
              key={book.id}
              book={book}
              onLoadBookJourney={onLoadBookJourney}
              onOpenChapter={(index) => {
                if (!onOpenBookAtLocation) return onOpenBook(book);
                onClose();
                onOpenBookAtLocation(book.id, index);
              }}
            />
          </Suspense>

          {book.description ? (
            <p className="ps-prose m-0 text-[14px] leading-relaxed text-[var(--ink-secondary)] [overflow-wrap:anywhere]">
              {book.description}
            </p>
          ) : null}

          <BookActions book={book} {...actions} hideSubmitToCoReading={canSubmitCoReading} />
        </div>
      ) : null}
    </WarmDialog>
  );
}

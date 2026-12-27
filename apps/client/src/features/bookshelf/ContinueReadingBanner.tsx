import { HardcoverCover } from "./HardcoverCover";
import { Stamp } from "@/components/primitives";
import type { ShelfBook } from "@/ports/types";

function progress(book: ShelfBook) {
  return book.isFinished ? 100 : Math.min(100, Math.max(0, Math.round(book.progressPercent)));
}

function chapterLabel(book: ShelfBook) {
  return (
    book.currentChapterTitle ||
    (book.totalChapters > 0 ? `第 ${book.currentChapterIndex + 1} 章` : null)
  );
}

export function ContinueReadingBanner({
  book,
  recentBooks,
  onOpenBook,
}: Readonly<{
  book: ShelfBook;
  recentBooks: readonly ShelfBook[];
  onOpenBook: (book: ShelfBook) => void;
}>) {
  const percent = progress(book);
  const quickResume = recentBooks.filter((item) => item.id !== book.id).slice(0, 2);
  const chapter = chapterLabel(book);

  return (
    <div className="mb-6">
      <section className="relative flex min-w-0 items-center gap-3.5 rounded-[5px] border border-[var(--border-hair)] bg-[var(--bg-sheet)] px-3.5 py-3 shadow-[var(--ps-shadow-card)] sm:gap-4 sm:px-5 sm:py-3.5">
        <div className="w-[42px] shrink-0 sm:w-[46px]">
          <HardcoverCover book={book} size="thumb" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-2">
            <span className="ps-display-title line-clamp-1 min-w-0 text-balance text-[17px] leading-snug text-[var(--ink-primary)]">
              {book.title}
            </span>
            {book.origin === "coreading" ? (
              <Stamp tone="vermilion" className="shrink-0">
                共读
              </Stamp>
            ) : null}
          </div>
          <div className="mt-1 flex min-w-0 items-baseline gap-2.5 text-[13px] text-[var(--ink-secondary)]">
            {chapter ? <span className="ps-marginalia truncate">{chapter}</span> : null}
            <span className="ps-tabular shrink-0 text-[12px] text-[var(--ink-muted)]">
              {percent}%
            </span>
          </div>
          <div className="mt-2.5 h-[1.5px] overflow-hidden bg-[var(--border-hair)]">
            <div className="h-full bg-[var(--accent-vermilion)]" style={{ width: `${percent}%` }} />
          </div>
        </div>
        <button
          type="button"
          onClick={() => onOpenBook(book)}
          className="ps-focus-inset ps-pressable group inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center gap-1 rounded-[5px] border-0 bg-transparent px-2 text-[14px] font-medium text-[var(--ink-primary)] hover:bg-[var(--bg-whisper)] hover:text-[var(--accent-vermilion-ink)] sm:px-3"
        >
          <span>继续阅读</span>
          <span
            aria-hidden="true"
            className="text-[var(--accent-vermilion-ink)] motion-safe:transition-transform motion-safe:duration-150 group-hover:translate-x-0.5"
          >
            →
          </span>
        </button>
      </section>
      {quickResume.length > 0 ? (
        <div className="mt-1.5 hidden items-center gap-5 border-b border-[var(--border-hair)] px-1 pb-1 lg:flex">
          <span className="ps-ui-label shrink-0 text-[12px] text-[var(--ink-muted)]">最近打开</span>
          {quickResume.map((item) => (
            <button
              type="button"
              key={item.id}
              onClick={() => onOpenBook(item)}
              className="ps-focus-inset ps-ui-label flex min-h-[44px] min-w-[44px] max-w-[35%] cursor-pointer items-center gap-2 rounded-[5px] border-0 bg-transparent px-1 text-left text-[13px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
            >
              <span className="ps-display-title truncate">{item.title}</span>
              <span className="ps-tabular shrink-0 text-[12px] text-[var(--ink-muted)]">
                {progress(item)}%
              </span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

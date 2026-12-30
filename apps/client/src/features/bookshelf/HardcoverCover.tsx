import { memo, useState } from "react";
import { computePaperIndex } from "@/lib/v3-tokens";
import { Icon } from "@/components/primitives";
import type { ShelfBook } from "@/ports/types";
import { authorIsKnown } from "./bookshelf-state";

// Mix into the active sheet so all five pigments follow the selected paper, including OLED.
const PAPER_WASHES = [
  "color-mix(in oklab, #c5933d 19%, var(--bg-sheet))",
  "color-mix(in oklab, #29836b 18%, var(--bg-sheet))",
  "color-mix(in oklab, #386698 20%, var(--bg-sheet))",
  "color-mix(in oklab, #b17515 25%, var(--bg-sheet))",
  "color-mix(in oklab, #625e72 20%, var(--bg-sheet))",
] as const;

function displayFormat(book: ShelfBook) {
  if (book.format === "FIXED_EPUB") return "EPUB";
  return book.format === "COREADING" ? "共读" : book.format;
}

let graphemes: Intl.Segmenter | undefined;

function firstGrapheme(text: string) {
  const trimmed = text.trim();
  if (!trimmed) return "书";
  if (typeof Intl.Segmenter === "function") {
    graphemes ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
    const first = graphemes.segment(trimmed)[Symbol.iterator]().next().value;
    if (first?.segment) return first.segment;
  }
  return trimmed[Symbol.iterator]().next().value ?? "书";
}

export const HardcoverCover = memo(function HardcoverCover({
  book,
  size = "grid",
  selected = false,
  selecting = false,
}: Readonly<{
  book: ShelfBook;
  size?: "grid" | "thumb" | "detail";
  selected?: boolean;
  selecting?: boolean;
}>) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const paperIndex = computePaperIndex(book.stableIdentity);
  const thumb = size === "thumb";
  const author = authorIsKnown(book) ? book.author.trim() : "";
  const progress = book.isFinished ? 100 : Math.min(100, Math.max(0, book.progressPercent));
  const hasRealCover = Boolean(book.coverUrl && book.coverUrl !== failedSrc);
  const monogram = thumb && !hasRealCover ? firstGrapheme(book.title) : "";
  const hasBindingIssue =
    book.bindingStatus === "missing" ||
    book.bindingStatus === "permission_lost" ||
    book.bindingStatus === "offline";

  return (
    <div
      data-paper-index={paperIndex}
      data-cover-kind={hasRealCover ? "image" : "typographic"}
      style={{
        backgroundColor: PAPER_WASHES[paperIndex],
        transform: "var(--ps-cover-motion, revert-layer)",
        transition: "var(--ps-cover-motion, revert-layer)",
      }}
      className={`ps-book-cover relative w-full select-none motion-reduce:[--ps-cover-motion:none] [container-type:inline-size] [--ps-radius-book-spine:0px] [--ps-radius-book-edge:4px] ${
        selecting && selected ? "outline-2 outline-offset-2 outline-[var(--ink-primary)]" : ""
      }`}
    >
      <span aria-hidden="true" className="ps-book-crease" />
      {hasRealCover ? (
        <img
          src={book.coverUrl!}
          alt={book.title}
          className="h-full w-full object-cover"
          loading="lazy"
          decoding="async"
          onError={() => setFailedSrc(book.coverUrl ?? null)}
        />
      ) : thumb ? (
        <span className="ps-display-title flex h-full items-center justify-center pl-1.5 text-[17px] text-[var(--ink-primary)]">
          {/^[a-z]$/.test(monogram) ? monogram.toUpperCase() : monogram}
        </span>
      ) : (
        <div className="relative flex h-full flex-col justify-between py-[12%] pl-[15%] pr-[9%]">
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-[7px] left-[11%] rounded-[2px] border border-[color-mix(in_oklab,var(--ink-primary)_13%,transparent)]"
          />
          <div
            className={`relative z-[1] flex min-w-0 flex-col gap-2 ${selecting ? "pt-6" : "pt-2"}`}
          >
            <span
              className={`ps-display-title text-balance text-[clamp(14px,13.5cqi,19px)] leading-[1.32] tracking-[0.02em] text-[var(--ink-primary)] [overflow-wrap:anywhere] ${
                selecting && author
                  ? "line-clamp-2 @[128px]:line-clamp-3"
                  : "line-clamp-3 @[128px]:line-clamp-4"
              }`}
            >
              {book.title}
            </span>
            {author ? (
              <span className="ps-marginalia line-clamp-2 hyphens-none text-balance text-[clamp(12px,9.5cqi,13.5px)] leading-[1.35] text-[var(--ink-secondary)] [overflow-wrap:anywhere]">
                {author}
              </span>
            ) : null}
          </div>
          <div className="relative z-[1] flex min-w-0 flex-col gap-1.5">
            <span
              aria-hidden="true"
              className="block h-px w-5 bg-[color-mix(in_oklab,var(--ink-primary)_34%,transparent)]"
            />
            <span className="ps-tabular text-[11px] leading-none tracking-[0.1em] text-[var(--ink-secondary)]">
              {displayFormat(book)}
            </span>
          </div>
          {progress > 0 ? (
            <span
              aria-hidden="true"
              className="absolute bottom-0 left-0 h-[1.5px] bg-[var(--accent-vermilion)]"
              style={{ width: `${progress}%` }}
            />
          ) : null}
        </div>
      )}
      {book.origin === "coreading" && !thumb ? (
        <span
          aria-label="共读书"
          title="共读书"
          className="absolute right-2.5 top-0 z-10 h-4 w-[3px] bg-[var(--accent-vermilion-ink)]"
        />
      ) : null}

      {hasBindingIssue && !thumb ? (
        <span className="ps-ui-label absolute bottom-2 right-2 z-10 inline-flex items-center gap-1 rounded-[4px] bg-[var(--bg-sheet)] px-1.5 py-0.5 text-[12px] text-[var(--ink-primary)] shadow-none">
          <Icon name="link" size={10} />
          需重连
        </span>
      ) : null}

      {selecting ? (
        <span
          aria-hidden="true"
          className={`absolute z-20 flex h-5 w-5 items-center justify-center rounded-[4px] border motion-safe:transition-colors ${
            thumb ? "left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2" : "left-2.5 top-2"
          } ${
            selected
              ? "border-[var(--ink-primary)] bg-[var(--ink-primary)] text-[var(--bg-page)]"
              : "border-[var(--ink-primary)] bg-[var(--bg-sheet)] text-transparent"
          }`}
        >
          <Icon name="check" size={12} />
        </span>
      ) : null}
    </div>
  );
});

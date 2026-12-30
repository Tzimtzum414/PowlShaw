/**
 * Unified whole-book pagination progress snapshot & optical font sizing helpers.
 * Single source of truth shared by top progress line, bottom scrubber, percentage readout,
 * and footer folio across V3 client, Library Work Reader, and Web surfaces.
 */

export interface ReadingProgressSnapshot {
  /** 0-based active chapter index. */
  readonly chapterOrdinal: number;
  /** Total chapters in the book. */
  readonly chapterCount: number;
  /** 1-based page number inside the active chapter (left page in 2-column spread). */
  readonly chapterPage: number;
  /** Total pages in the active chapter. */
  readonly chapterTotal: number;
  /** 1-based whole-book page number (left page in 2-column spread). */
  readonly bookPage: number;
  /** Right page in 2-column spread when visible (`bookPage + 1 <= bookTotal`), else null. */
  readonly spreadEndBookPage: number | null;
  /** Total whole-book pages under the current layout. */
  readonly bookTotal: number;
  /** Whole-book fraction based on the first visible page, interpolated in scroll mode. */
  readonly displayFraction: number;
  /** Whole-book percentage with 1 decimal place (e.g. `7.9`), decoupled from finished badge. */
  readonly percent: number;
  /** True while unmeasured chapters are still estimated from visual weight. */
  readonly isEstimated: boolean;
  /** Independent completion flag (re-reading earlier pages keeps `isFinished` while `percent` drops). */
  readonly isFinished: boolean;
  /** Per-chapter page counts used for prefix-sum binary search scrubbing. */
  readonly chapterPages: readonly number[];
}

export interface WholeBookProgressInput {
  readonly chapterOrdinal: number;
  readonly chapterPages: readonly number[];
  /** 0-based page slot (for spread mode, slot * 2 is the left page index). */
  readonly pageIndex?: number;
  readonly spread?: boolean;
  /** Scroll fraction in `[0, 1]` when in continuous scroll mode. */
  readonly scrollFraction?: number;
  readonly isEstimated: boolean;
  readonly isFinished?: boolean;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

export function roundTenths(percent: number): number {
  if (!Number.isFinite(percent)) return 0;
  const clamped = Math.max(0, Math.min(100, percent));
  return Math.round(clamped * 10) / 10;
}

function normalizeChapterPages(counts: readonly number[]): number[] {
  if (!counts.length) return [1];
  return Array.from(counts, (count) => {
    const pages = Math.round(count);
    return Number.isSafeInteger(pages) && pages > 0 ? pages : 1;
  });
}

function clampIndex(index: number, count: number): number {
  return Number.isFinite(index) ? Math.max(0, Math.min(count - 1, Math.trunc(index))) : 0;
}

export function buildWholeBookProgressSnapshot(
  input: WholeBookProgressInput,
): ReadingProgressSnapshot {
  const safeCounts = normalizeChapterPages(input.chapterPages);
  const chapterCount = safeCounts.length;
  const chapterOrdinal = clampIndex(input.chapterOrdinal, chapterCount);
  const chapterTotal = safeCounts[chapterOrdinal] ?? 1;

  let before = 0;
  let bookTotal = 0;
  for (let i = 0; i < chapterCount; i++) {
    const count = safeCounts[i]!;
    if (i < chapterOrdinal) before += count;
    bookTotal += count;
  }

  const spread = Boolean(input.spread && input.scrollFraction === undefined);
  const pagesPerSlot = spread ? 2 : 1;
  // A one-page chapter has no scroll distance. In spread mode clamp the slot
  // before converting to pages so a stale index cannot land on the right leaf.
  const offset =
    input.scrollFraction !== undefined
      ? clamp01(input.scrollFraction) * (chapterTotal - 1)
      : clampIndex(input.pageIndex ?? 0, Math.ceil(chapterTotal / pagesPerSlot)) * pagesPerSlot;
  const chapterPage = 1 + Math.round(offset);
  const bookPage = before + chapterPage;
  const displayFraction = (before + 1 + offset) / bookTotal;
  const spreadEndBookPage =
    spread && chapterPage < chapterTotal && bookPage < bookTotal ? bookPage + 1 : null;
  const percent = roundTenths(displayFraction * 100);

  return {
    chapterOrdinal,
    chapterCount,
    chapterPage,
    chapterTotal,
    bookPage,
    spreadEndBookPage,
    bookTotal,
    displayFraction,
    percent,
    isEstimated: input.isEstimated,
    isFinished: Boolean(input.isFinished),
    chapterPages: safeCounts,
  };
}

export interface BookFractionTarget {
  readonly chapterOrdinal: number;
  /** 1-based page inside `chapterOrdinal`. */
  readonly chapterPage: number;
  /** Normalized `[0, 1]` fraction within `chapterOrdinal`. */
  readonly chapterFraction: number;
  /** 1-based whole-book page target. */
  readonly bookPage: number;
}

/**
 * Inverse of `buildWholeBookProgressSnapshot`: binary-searches cumulative page prefix sums
 * so dragging the progress slider to `p%` lands on the true whole-book page and chapter.
 */
export function resolveFractionToBookTarget(
  chapterPages: readonly number[],
  fraction: number,
): BookFractionTarget {
  const safeCounts = normalizeChapterPages(chapterPages);
  const prefix: number[] = new Array(safeCounts.length);
  let total = 0;
  for (let i = 0; i < safeCounts.length; i++) {
    total += safeCounts[i]!;
    prefix[i] = total;
  }
  const f = clamp01(fraction);
  const targetBookPage = Math.max(1, Math.min(total, Math.round(f * total) || 1));

  let lo = 0;
  let hi = prefix.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (prefix[mid]! < targetBookPage) lo = mid + 1;
    else hi = mid;
  }
  const chapterOrdinal = lo;
  const before = chapterOrdinal > 0 ? prefix[chapterOrdinal - 1]! : 0;
  const chapterTotal = safeCounts[chapterOrdinal]!;
  const chapterPage = Math.max(1, Math.min(chapterTotal, targetBookPage - before));
  const chapterFraction =
    chapterTotal <= 1 ? (f >= 0.999 ? 1 : 0) : clamp01((chapterPage - 1) / (chapterTotal - 1));

  return {
    chapterOrdinal,
    chapterPage,
    chapterFraction,
    bookPage: targetBookPage,
  };
}

export function formatWholeBookPercent(percent: number): string {
  const rounded = roundTenths(percent);
  if (rounded >= 100) return "100%";
  if (rounded <= 0) return "0.0%";
  return `${rounded.toFixed(1)}%`;
}

export function formatWholeBookFolio(
  snapshot: Pick<
    ReadingProgressSnapshot,
    "bookPage" | "spreadEndBookPage" | "bookTotal" | "chapterPage" | "chapterTotal" | "isEstimated"
  >,
  mode: "book" | "chapter" | "off",
): string | null {
  if (mode === "off") return null;
  if (mode === "chapter") {
    return `${snapshot.chapterPage} / ${snapshot.chapterTotal}`;
  }
  const totalLabel = snapshot.isEstimated ? `≈${snapshot.bookTotal}` : String(snapshot.bookTotal);
  if (snapshot.spreadEndBookPage && snapshot.spreadEndBookPage > snapshot.bookPage) {
    return `${snapshot.bookPage}–${snapshot.spreadEndBookPage} / ${totalLabel}`;
  }
  return `${snapshot.bookPage} / ${totalLabel}`;
}

export const CUSTOM_FONT_SCALE_MIN = 0.88;
export const CUSTOM_FONT_SCALE_MAX = 1.15;

export function clampCustomFontScale(scale: number | undefined): number {
  if (scale === undefined || !Number.isFinite(scale)) return 1;
  return Math.max(
    CUSTOM_FONT_SCALE_MIN,
    Math.min(CUSTOM_FONT_SCALE_MAX, Math.round(scale * 1000) / 1000),
  );
}

/**
 * Computes the optically normalized CSS font size in px.
 * Combines built-in/measured font optical scale and optional user fine-tune (`0.88–1.15`).
 */
export function resolveOpticalFontSize(basePx: number, opticalScale = 1, customScale = 1): number {
  const safeBase = Number.isFinite(basePx) ? Math.max(10, Math.min(64, basePx)) : 18;
  const safeOptical =
    Number.isFinite(opticalScale) && opticalScale > 0
      ? Math.max(0.8, Math.min(1.25, opticalScale))
      : 1;
  const safeCustom = clampCustomFontScale(customScale);
  return Math.round(safeBase * safeOptical * safeCustom * 100) / 100;
}

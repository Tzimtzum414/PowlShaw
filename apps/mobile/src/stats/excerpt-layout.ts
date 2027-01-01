import {
  splitQuoteRows,
  wrapKinsokuLines,
} from "../../../../packages/reader-core/src/excerpt-card.ts";
export type MobileExcerptColumns = "auto" | "single" | "double";

export interface MobileExcerptTypography {
  columns: 1 | 2;
  fontSize: number;
  leading: number;
}

export function mobileExcerptTypography(
  charCount: number,
  requested: MobileExcerptColumns = "auto",
): MobileExcerptTypography {
  const n = charCount;
  const size = n <= 60 ? 21 : n <= 130 ? 19 : n <= 240 ? 17.5 : n <= 420 ? 16.5 : 15.5;
  const ratio = n <= 90 ? 1.78 : n <= 240 ? 1.84 : 1.88;
  const columns = requested === "double" || (requested === "auto" && n >= 220) ? 2 : 1;
  const fontSize = columns === 2 ? size * 0.96 : size;
  return { columns, fontSize, leading: fontSize * ratio };
}

export function mobileQuoteFont(size: number) {
  return `400 ${size}px "Newsreader", "Source Han Serif SC", "Noto Serif SC", serif`;
}

export function mobileQuoteMetrics(
  text: string,
  columns?: MobileExcerptColumns,
  measure?: (text: string, font: string) => number,
) {
  const quote = text.trim();
  const count = Array.from(quote).length;
  const metrics = mobileExcerptTypography(count, columns);
  if (
    metrics.columns === 2 &&
    measure &&
    !/[\r\n]/u.test(quote) &&
    measure(quote, mobileQuoteFont(metrics.fontSize)) <= MOBILE_EXCERPT.columnWidth
  ) {
    return mobileExcerptTypography(count, "single");
  }
  return metrics;
}

const width = 560;
const margin = 48;
const gap = 24;
const contentWidth = width - 2 * margin;
const quoteTop = 44;
const noteLeading = 22;
const scale = 2;

export const MOBILE_EXCERPT = {
  width,
  scale,
  margin,
  gap,
  contentWidth,
  columnWidth: Math.floor((contentWidth - gap) / 2),
  quoteTop,
  noteLeading,
} as const;

/** quoteRows is the height of the taller column in lines. */
export function mobileExcerptGeometry(quoteRows: number, leading: number, noteRows: number) {
  const quoteBottom = quoteTop + quoteRows * leading;
  const noteTop = quoteBottom + 18;
  const noteHeight = noteRows * noteLeading;
  const bottom = noteHeight ? noteTop + noteHeight : quoteBottom;
  const logicalH = Math.max(300, Math.ceil(bottom + 54));
  return { quoteBottom, noteTop, noteHeight, logicalH, footerY: logicalH - 36 };
}

// Keep the @2x backing store within the existing mobile WebView pixel budget.
export function mobileQuoteRowLimit(leading: number, noteRows: number) {
  const maxHeight = Math.floor((1080 * 1440) / (width * scale * scale));
  const reserved = quoteTop + (noteRows ? 18 + noteRows * noteLeading : 0) + 54;
  return Math.floor((maxHeight - reserved) / leading);
}

/** The preview and PNG share the same measured line budget, including notes. */
export function mobileExcerptLines(
  ctx: TextMeasurer & { font: string },
  options: { quote: string; note?: string | undefined; columns?: MobileExcerptColumns | undefined },
) {
  const { contentWidth, columnWidth } = MOBILE_EXCERPT;
  const noteFont = '400 13.5px "Zhuque Fangsong", "Source Han Serif SC", "Noto Serif SC", serif';
  ctx.font = noteFont;
  const measure = (s: string) => ctx.measureText(s).width;
  const notes = wrapKinsokuLines(measure, options.note ?? "", contentWidth - 14, { maxLines: 6 });
  const noteLines = notes.map((row) => row.text);
  const quote = options.quote.trim();
  const { fontSize, leading, columns } = mobileQuoteMetrics(
    quote,
    options.columns,
    (text, font) => {
      ctx.font = font;
      return ctx.measureText(text).width;
    },
  );
  const font = mobileQuoteFont(fontSize);
  ctx.font = font;
  const rowsPerColumn = mobileQuoteRowLimit(leading, noteLines.length);
  const limit = rowsPerColumn * columns;
  const width = columns === 2 ? columnWidth : contentWidth;
  let lines = wrapKinsokuLines(measure, quote, width, { maxLines: limit });
  // A stanza break exactly between two full columns costs no painted row.
  if (columns === 2 && lines[rowsPerColumn]?.isSpacer && lines.at(-1)?.truncated) {
    lines = wrapKinsokuLines(measure, quote, width, { maxLines: limit + 1 });
  }
  const split = columns === 2 ? splitQuoteRows(lines, rowsPerColumn) : undefined;
  const left = (split?.[0] ?? lines).map((row) => row.text);
  const right = (split?.[1] ?? []).map((row) => row.text);
  const truncated = !!(lines.at(-1)?.truncated || notes.at(-1)?.truncated);
  return { left, right, truncated, noteLines, font, noteFont, leading, fontSize, columns };
}

interface TextMeasurer {
  measureText: (text: string) => { width: number };
}

export function balanceCjkLines(ctx: TextMeasurer, text: string, maxWidth: number, maxLines = 4) {
  return wrapKinsokuLines((s) => ctx.measureText(s).width, text, maxWidth, { maxLines }).map(
    (row) => row.text,
  );
}

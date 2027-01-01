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
  return `400 ${size}px "Noto Serif SC", serif`;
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

/** Only contiguous splits preserve reading order. Prefer the longer left column on ties. */
export function balanceMobileColumns<T>(
  rows: readonly T[],
  weight: (row: T) => number,
): [T[], T[]] {
  if (rows.length < 2) return [rows.slice(), []];
  const weights = rows.map(weight);
  const total = weights.reduce((sum, value) => sum + value, 0);
  let left = 0;
  let best = 1;
  let difference = Infinity;
  for (let i = 1; i < rows.length; i++) {
    left += weights[i - 1]!;
    const delta = Math.abs(total - 2 * left);
    if (delta <= difference) {
      difference = delta;
      best = i;
    }
  }
  return [rows.slice(0, best), rows.slice(best)];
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

interface TextMeasurer {
  measureText: (text: string) => { width: number };
}

const noStart = /^[，。、；：？！…—―·》」』）】〉〕”’.,;:!?)\]}%]/u;
const noEnd = /[《「『（【〈〔“‘(\[{]$/u;
const han = /^\p{Script=Han}\p{M}*$/u;
const glyph = /.[\p{M}\p{Emoji_Modifier}]*(?:\u200d.[\p{M}\p{Emoji_Modifier}]*)*/gu;
const latin = String.raw`(?:[\p{Script=Latin}\d]\p{M}*)+`;
const token = new RegExp(`${latin}(?:['’]${latin})*|\\s+|${glyph.source}`, "gu");

/** Wrap each paragraph independently, without requiring a browser or a native bridge. */
export function balanceCjkLines(
  ctx: TextMeasurer,
  text: string,
  maxWidth: number,
  maxLines = 4,
): string[] {
  if (maxWidth <= 0 || maxLines < 1) return [];
  const fits = (s: string) => ctx.measureText(s).width <= maxWidth;
  const lines: string[] = [];
  for (const paragraph of text.trim().split(/\r\n?|\n/u)) {
    const tokens = paragraph.trim().match(token) ?? [];
    const words = tokens.flatMap((word, i) => {
      if (word.length === 1 || !word.trim()) return [word];
      // Account for all attached marks (e.g. ABC。”) before splitting a word.
      let from = i;
      let to = i + 1;
      while (from > 0 && (!tokens[from - 1]!.trim() || noEnd.test(tokens[from - 1]!))) from--;
      while (to < tokens.length && (!tokens[to]!.trim() || noStart.test(tokens[to]!))) to++;
      const group = tokens.slice(from, to).join("").trim();
      return fits(group) ? [word] : (word.match(glyph) ?? []);
    });
    if (!words.length) {
      if (lines.length && lines.at(-1) !== "") lines.push("");
      continue;
    }

    let last = words.length - 1;
    while (last > 0 && noStart.test(words[last]!)) last--;
    let start = 0;
    while (start < words.length) {
      if (!words[start]!.trim()) {
        start++;
        continue;
      }
      if (lines.length >= maxLines) {
        // A paragraph spacer may have consumed the final available row.
        while (lines.at(-1) === "") lines.pop();
        const tail = lines.pop()!.match(glyph) ?? [];
        while (tail.length && (!fits(tail.join("") + "…") || noEnd.test(tail.at(-1)!))) {
          tail.pop();
        }
        return [...lines, tail.join("").trimEnd() + "…"];
      }

      let end = start + 1;
      let row = words[start]!;
      while (end < words.length && fits(row + words[end]!)) row += words[end++]!;
      if (end < words.length) {
        const limit = end;
        // Spaces disappear at a soft break, so test the visible neighbours.
        while (end > start) {
          const after = words[end]!.trim() || words[end + 1] || "";
          const before = words[end - 1]!.trim() || words[end - 2] || "";
          if (!noStart.test(after) && !noEnd.test(before)) break;
          end--;
        }
        if (end === start) end = limit;
        // Pull back one Han character, keeping any closing marks with the widow.
        if (
          end - start >= 4 &&
          end === last &&
          han.test(words[end]!) &&
          han.test(words[end - 1]!) &&
          !noEnd.test(words[end - 2]!) &&
          fits(words.slice(end - 1).join(""))
        ) {
          end--;
        }
      }
      lines.push(words.slice(start, end).join("").trimEnd());
      start = end;
    }
  }
  return lines;
}

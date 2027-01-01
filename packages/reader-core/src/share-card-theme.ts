export type ShareCardPaperKey = "washi" | "vermilion" | "inkstone" | "celadon";

export interface ShareCardPalette {
  label: string;
  outerBg: string;
  cardBg: string;
  noteBg: string;
  inkPrimary: string;
  inkSecondary: string;
  inkMuted: string;
  accent: string;
  accentInk: string;
  borderHair: string;
  shadow: string;
}

// borderHair is purely decorative. Meaningful rules use accent.
export const SHARE_CARD_PALETTES = {
  washi: {
    label: "素白",
    outerBg: "#F3F1EB",
    cardBg: "#FFFEFA",
    noteBg: "#F5F3ED",
    inkPrimary: "#1B1A18",
    inkSecondary: "#4B4843",
    inkMuted: "#625E57",
    accent: "#B2342C",
    accentInk: "#9E2A22",
    borderHair: "#E1DED7",
    shadow: "rgba(27,26,24,0.16)",
  },
  vermilion: {
    label: "暖纸",
    outerBg: "#EFE7D9",
    cardBg: "#FBF3E5",
    noteBg: "#F3E8D6",
    inkPrimary: "#231E19",
    inkSecondary: "#4F463E",
    inkMuted: "#635A51",
    accent: "#9E2B23",
    accentInk: "#912D25",
    borderHair: "#E3D5C1",
    shadow: "rgba(35,30,25,0.16)",
  },
  inkstone: {
    label: "墨黑",
    outerBg: "#0E0E0F",
    cardBg: "#171718",
    noteBg: "#222120",
    inkPrimary: "#ECEAE6",
    inkSecondary: "#BFB9AF",
    inkMuted: "#9E988E",
    accent: "#CC6258",
    accentInk: "#E8897F",
    borderHair: "#2F2D2A",
    shadow: "rgba(0,0,0,0.52)",
  },
  celadon: {
    label: "浅青",
    outerBg: "#E3EEE9",
    cardBg: "#EDF6F2",
    noteBg: "#E1EFE9",
    inkPrimary: "#18201D",
    inkSecondary: "#43524D",
    inkMuted: "#53635E",
    accent: "#2B665B",
    accentInk: "#21544B",
    borderHair: "#CBE0D8",
    shadow: "rgba(24,32,29,0.15)",
  },
} as const satisfies Record<ShareCardPaperKey, ShareCardPalette>;

/** CSS font-family stacks. Callers load fonts and decode artwork before drawing. */
export interface ShareCardFonts {
  display?: string;
  ui?: string;
  mono?: string;
  note?: string;
  readingFont?: string;
  readingFontOpticalScale?: number;
}

export const SHARE_CARD_FONTS = {
  display: '"Noto Serif SC", "Songti SC", serif',
  ui: '"Noto Sans SC", "PingFang SC", sans-serif',
  mono: '"IBM Plex Mono", monospace',
  note: '"Zhuque Fangsong", FangSong, serif',
} as const;

export interface WrappedExcerptLine {
  text: string;
  indentPx: number;
  isSpacer: boolean;
  paragraphStart?: boolean;
  truncated?: boolean;
}

const noStart = /^[，。、；：？！…—―·》」』）】〉〕”’.,;:!?)\]}%]/u;
const noEnd = /[《「『（【〈〔“‘(\[{]$/u;
const oneHan = /^\p{Script=Han}\p{M}*$/u;
const glyph = /.[\p{M}\p{Emoji_Modifier}]*(?:\u200d.[\p{M}\p{Emoji_Modifier}]*)*/gu;
const latin = String.raw`(?:[\p{Script=Latin}\d]\p{M}*)+`;
const tokenPattern = new RegExp(`${latin}(?:[._:/’'-]${latin})*|\\s+|${glyph.source}`, "gu");

/** Move whole tokens to the next line before closing punctuation (追出し).
 * Split a run only when it cannot fit even on a fresh unindented line. */
export function wrapKinsokuLines(
  measureWidth: (text: string) => number,
  text: string,
  maxWidth: number,
  options: { firstLineIndentPx?: number; maxLines?: number } = {},
): WrappedExcerptLine[] {
  if (!(maxWidth > 0) || (options.maxLines ?? Infinity) < 1) return [];
  const lines: WrappedExcerptLine[] = [];
  for (const raw of text.replace(/\r\n?/g, "\n").trim().split("\n")) {
    // Expand oversized words before choosing a break so an opening quote
    // isn't stranded on a line by itself ahead of a long URL or title.
    const words = raw.trim().match(tokenPattern) ?? [];
    const tokens = words.flatMap((word, i) => {
      if (word.length === 1 || !word.trim()) return [word];
      // Include attached marks and intervening spaces, e.g. ABC。” or ABC ，
      let from = i;
      let to = i + 1;
      while (from > 0 && (!words[from - 1]!.trim() || noEnd.test(words[from - 1]!))) from--;
      while (to < words.length && (!words[to]!.trim() || noStart.test(words[to]!))) to++;
      return measureWidth(words.slice(from, to).join("").trim()) <= maxWidth
        ? [word]
        : (word.match(glyph) ?? []);
    });
    if (!tokens.length) {
      if (lines.length && !lines.at(-1)?.isSpacer)
        lines.push({ text: "", indentPx: 0, isSpacer: true });
      continue;
    }
    let indentPx = Math.max(0, options.firstLineIndentPx ?? 0);
    let finalToken = tokens.length - 1;
    while (finalToken > 0 && noStart.test(tokens[finalToken]!)) finalToken--;
    let start = 0;
    while (start < tokens.length) {
      const first = tokens[start]!;
      if (!first.trim()) {
        start++;
        continue;
      }
      if (options.maxLines && lines.length >= options.maxLines) {
        while (lines.at(-1)?.isSpacer) lines.pop();
        const last = lines.at(-1)!;
        last.text = fitLine(measureWidth, last.text, maxWidth - last.indentPx, true);
        last.truncated = true;
        return lines;
      }
      if (measureWidth(first) > maxWidth) throw new RangeError("A glyph exceeds the line width");
      if (measureWidth(first) > maxWidth - indentPx) indentPx = 0;
      const limit = maxWidth - indentPx;
      let end = start + 1;
      let row = first;
      while (end < tokens.length && measureWidth(row + tokens[end]!) <= limit)
        row += tokens[end++]!;
      const greedy = end;
      if (end < tokens.length) {
        while (end > start) {
          const after = tokens[end]!.trim() || tokens[end + 1] || "";
          const before = tokens[end - 1]!.trim() || tokens[end - 2] || "";
          if (!noStart.test(after) && !noEnd.test(before)) break;
          end--;
        }
        if (end === start) {
          // Retry at full width before breaking a quoted word or its closing marks.
          if (indentPx) {
            indentPx = 0;
            continue;
          }
          end = greedy;
        }
        // Include closing punctuation in the widow check, e.g. 真相》.
        if (
          end - start >= 4 &&
          oneHan.test(tokens[end]!) &&
          oneHan.test(tokens[end - 1]!) &&
          !noEnd.test(tokens[end - 2]!) &&
          end === finalToken &&
          measureWidth(tokens.slice(end - 1).join("")) <= maxWidth
        )
          end--;
      }
      lines.push({
        text: tokens.slice(start, end).join("").trimEnd(),
        indentPx,
        isSpacer: false,
        paragraphStart: start === 0,
      });
      start = end;
      indentPx = 0;
    }
  }
  return lines;
}

type Ctx = CanvasRenderingContext2D;

export function fitCardText(ctx: Ctx, text: string, width: number, forceEllipsis = false) {
  return fitLine((s) => ctx.measureText(s).width, text, width, forceEllipsis);
}

function fitLine(
  measure: (s: string) => number,
  text: string,
  width: number,
  forceEllipsis: boolean,
) {
  if ((!forceEllipsis || text.endsWith("…")) && measure(text) <= width) return text;
  if (measure("…") > width) return "";
  const chars = text.match(glyph) ?? [];
  let low = 0,
    high = chars.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (measure(chars.slice(0, mid).join("") + "…") <= width) low = mid;
    else high = mid - 1;
  }
  while (low && (!chars[low - 1]!.trim() || noEnd.test(chars[low - 1]!))) low--;
  return chars.slice(0, low).join("") + "…";
}

export function cardLines(ctx: Ctx, text: string, width: number, count: number) {
  return wrapKinsokuLines((s) => ctx.measureText(s).width, text, width, { maxLines: count }).map(
    (l) => l.text,
  );
}

export function drawShareSheet(ctx: Ctx, p: ShareCardPalette, height: number, rim: number) {
  ctx.fillStyle = p.outerBg;
  ctx.fillRect(0, 0, 1080, height);
  ctx.fillStyle = p.cardBg;
  ctx.fillRect(rim, rim, 1080 - 2 * rim, height - 2 * rim);
  ctx.strokeStyle = p.borderHair;
  ctx.lineWidth = 2;
  ctx.strokeRect(rim + 1, rim + 1, 1078 - 2 * rim, height - 2 * rim - 2);
  ctx.fillStyle = p.accent;
  ctx.fillRect(rim, rim, 1080 - 2 * rim, 5);
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";
}

/** Measure and paint the exact same runs, including the middle dot and spaces. */
export function cardImprint(ctx: Ctx, label: string, fonts: ShareCardFonts, maxWidth: number) {
  const f = { ...SHARE_CARD_FONTS, ...fonts };
  const runs = (label.match(/[\x20-\x7e·]+|[^\x20-\x7e·]+/gu) ?? []).map((text) => ({
    text,
    font: /^[\x20-\x7e·]/u.test(text) ? "400 27px " + f.mono : "500 29px " + f.ui,
  }));
  let width = 0;
  for (const run of runs) {
    ctx.font = run.font;
    run.text = fitCardText(ctx, run.text, maxWidth - width);
    width += ctx.measureText(run.text).width;
  }
  return {
    width,
    draw(right: number, y: number, color: string) {
      let x = right - width;
      ctx.fillStyle = color;
      ctx.textAlign = "left";
      for (const { text, font } of runs) {
        ctx.font = font;
        ctx.fillText(text, x, y);
        x += ctx.measureText(text).width;
      }
    },
  };
}

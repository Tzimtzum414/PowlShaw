import {
  excerptCanvasScale,
  excerptDate,
  excerptDisplayName,
  excerptMetadata,
  formatExcerptDate,
  resolveExcerptBrandLabel,
  type ExcerptColumnMode,
  type ExcerptSourceBrandKind,
} from "./excerpt.ts";
import { drawPhysicalBookCover, type ShareCoverImage } from "./share-card-cover.ts";
import {
  SHARE_CARD_FONTS,
  SHARE_CARD_PALETTES,
  cardImprint,
  cardLines,
  drawShareSheet,
  fitCardText,
  wrapKinsokuLines,
  type ShareCardFonts,
  type ShareCardPaperKey,
  type WrappedExcerptLine,
} from "./share-card-theme.ts";

export type { ExcerptColumnMode } from "./excerpt.ts";
export { wrapKinsokuLines, type WrappedExcerptLine } from "./share-card-theme.ts";

export interface ExcerptCardE1Input {
  quoteText: string;
  sourceTitle: string;
  sourceAuthor?: string | null;
  chapterTitle?: string | null;
  chapterNumber?: number | null;
  entries?: readonly { text: string; attribution?: string }[];
  paper?: ShareCardPaperKey;
  kind?: ExcerptSourceBrandKind;
  explicitBrandLabel?: string | null;
  firstLineIndent?: boolean;
  columns?: ExcerptColumnMode;
  includeChapter?: boolean;
  includeSource?: boolean;
  includeDate?: boolean;
  includeReader?: boolean;
  readerDisplayName?: string | null;
  dateLabel?: string | null;
  showCover?: boolean;
  coverImage?: ShareCoverImage | null;
  /** Caller supplies only a public Web permalink, never a reader/session URL. */
  publicUrlLabel?: string | null;
  includePublicUrl?: boolean;
}

// Compare hundredths of a line so a spacer exactly two lines away stays eligible.
const fullLine = 100;
const rowWeight = (row: WrappedExcerptLine) => (row.isSpacer ? 55 : fullLine);

export function splitQuoteRows(rows: WrappedExcerptLine[], maxRows = Infinity) {
  if (rows.length < 2) return;
  // Mobile allocates a full physical row per blank line and caps each column.
  const weight = Number.isFinite(maxRows) ? () => fullLine : rowWeight;
  const total = rows.reduce((sum, row) => sum + weight(row), 0);
  let height = 0;
  let cut = 1;
  let distance = Infinity;
  let lineCut: number | undefined;
  let lineDistance = Infinity;
  let paragraphCut: number | undefined;
  let paragraphDistance = Infinity;
  for (let i = 1; i < rows.length; i++) {
    const previous = rows[i - 1]!;
    height += weight(previous);
    if (previous.isSpacer) continue;

    // A paragraph break consumes no space on either side of the cut.
    const row = rows[i]!;
    const remaining = total - height - (row.isSpacer ? weight(row) : 0);
    if (Math.max(height, remaining) > maxRows * fullLine) continue;
    const offset = Math.abs(height - remaining) / 2;
    if (offset < distance) {
      distance = offset;
      cut = i;
    }
    if (
      row.paragraphStart &&
      offset <= fullLine &&
      offset < lineDistance &&
      Math.min(height, remaining) * 2 >= Math.max(height, remaining)
    ) {
      lineCut = i;
      lineDistance = offset;
    }
    if (row.isSpacer && offset <= 2 * fullLine && offset < paragraphDistance) {
      // On short quotes a nearby break can leave one column almost empty.
      if (Math.min(height, remaining) * 2 < Math.max(height, remaining)) continue;
      paragraphDistance = offset;
      paragraphCut = i;
    }
  }

  cut = paragraphCut ?? lineCut ?? cut;
  const left = rows.slice(0, cut);
  const right = rows.slice(rows[cut]!.isSpacer ? cut + 1 : cut);
  if (left.length && right.length) return [left, right] as const;
}

export function drawExcerptCardE1(
  canvas: HTMLCanvasElement,
  input: ExcerptCardE1Input,
  fonts: ShareCardFonts = {},
) {
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas 2D unavailable");
  const p = SHARE_CARD_PALETTES[input.paper ?? "washi"];
  const f = { ...SHARE_CARD_FONTS, ...fonts };
  const logicalWidth = 1080,
    rim = 24,
    x = rim + 44,
    width = logicalWidth - 2 * x,
    right = x + width;
  const measure = (s: string) => ctx.measureText(s).width;
  const quote = input.quoteText.trim();
  const n = Array.from(quote).length;
  const base = n <= 90 ? 52 : n <= 180 ? 48 : n <= 340 ? 44 : n <= 620 ? 40 : n <= 1000 ? 37 : 34;
  const leadingRatio = n <= 140 ? 1.78 : n <= 420 ? 1.82 : 1.88;
  const opticalScale = f.readingFontOpticalScale ?? 1;
  const quoteFont = (size: number) => "400 " + size + "px " + (f.readingFont || f.display);
  const wrapQuote = (size: number, maxWidth: number) => {
    ctx.font = quoteFont(size);
    return wrapKinsokuLines(measure, quote, maxWidth, {
      firstLineIndentPx: input.firstLineIndent ? 2 * size : 0,
    });
  };
  const quoteTop = 102;
  const columnGap = 56;
  const columnWidth = Math.floor((width - columnGap) / 2);
  const requested = input.columns ?? "auto";
  const fullSize = base * opticalScale;
  const fullRows = wrapQuote(fullSize, width);
  const doubleSize = base * 0.94 * opticalScale;
  const split =
    requested === "double" || (requested === "auto" && n >= 420 && fullRows.length >= 14)
      ? splitQuoteRows(wrapQuote(doubleSize, columnWidth))
      : undefined;
  const columns = split ?? ([fullRows] as const);
  const size = split ? doubleSize : fullSize;
  const leading = size * leadingRatio;
  const rowHeight = (row: WrappedExcerptLine) => leading * (rowWeight(row) / fullLine);
  const quoteHeight =
    Math.max(...columns.map((rows) => rows.reduce((y, row) => y + rowHeight(row), quoteTop))) -
    quoteTop;
  const afterQuote = Math.ceil(quoteTop + quoteHeight);

  const noteFont = "400 34px " + f.note;
  const noteLeading = 58;
  const signatureHeight = 44;
  const notePaddingTop = 26;
  const entryGap = 40;
  const signatureFont = "500 26px " + f.ui;
  const entries = (input.entries ?? [])
    .filter((entry) => entry.text.trim())
    .map((entry) => {
      ctx.font = noteFont;
      const lines = wrapKinsokuLines(measure, entry.text, width - 60);
      const attribution = entry.attribution?.trim() ?? "";
      const height = lines.length * noteLeading + (attribution ? signatureHeight : 0);
      return { lines, attribution, height };
    });
  const noteHeight = entries.length
    ? notePaddingTop +
      entries.reduce((sum, e) => sum + e.height, 0) +
      (entries.length - 1) * entryGap +
      24
    : 0;
  const sourceEnabled = input.includeSource !== false;
  const cover = sourceEnabled && input.showCover && input.coverImage;
  const sourceX = x + (cover ? 112 : 0);
  const sourceWidth = right - sourceX;
  const meta = excerptMetadata({
    ...input,
    includeChapter: input.includeChapter !== false,
    includeDate: false,
  });
  const titleFont = "500 36px " + f.display;
  const chapterFont = "500 29px " + f.ui;
  const urlFont = "400 24px " + f.mono;
  ctx.font = titleFont;
  const titles = cardLines(ctx, meta.source, sourceWidth, 2);
  ctx.font = chapterFont;
  const chapters = cardLines(ctx, meta.chapter, sourceWidth, 2);
  ctx.font = urlFont;
  const url =
    sourceEnabled && input.includePublicUrl !== false
      ? fitCardText(ctx, input.publicUrlLabel?.trim() ?? "", sourceWidth)
      : "";
  const sourceHeight = titles.length * 50 + chapters.length * 42 + (url ? 38 : 0);
  const footerHeight = Math.max(cover ? 129 : 0, sourceHeight);
  const dividerY = afterQuote + (noteHeight ? noteHeight + 40 : 0) + 46;
  const imprintY = dividerY + (footerHeight ? footerHeight + 72 : 48) + 18;
  const logicalHeight = imprintY + 64 + rim;
  const scale = excerptCanvasScale(logicalWidth, logicalHeight);
  // Release a previous tall preview before increasing its physical width.
  if (canvas.width < logicalWidth * scale) canvas.height = 0;
  canvas.width = Math.floor(logicalWidth * scale);
  canvas.height = Math.floor(logicalHeight * scale);
  ctx.scale(scale, scale);
  drawShareSheet(ctx, p, logicalHeight, rim);
  ctx.fillStyle = p.accent;
  ctx.fillRect(x, 72, 42, 3);
  ctx.fillStyle = p.inkPrimary;
  ctx.font = quoteFont(size);
  for (const [index, rows] of columns.entries()) {
    const columnX = x + index * (columnWidth + columnGap);
    let y = quoteTop;
    for (const row of rows) {
      if (!row.isSpacer) ctx.fillText(row.text, columnX + row.indentPx, y + leading / 2);
      y += rowHeight(row);
    }
  }
  if (split) {
    ctx.fillStyle = p.borderHair;
    ctx.fillRect(x + columnWidth + columnGap / 2 - 1, 96, 2, quoteTop + quoteHeight + 12 - 96);
  }

  if (noteHeight) {
    const top = afterQuote + 40;
    ctx.fillStyle = p.noteBg;
    ctx.fillRect(x, top, width, noteHeight);
    ctx.fillStyle = p.accent;
    ctx.fillRect(x, top, 5, noteHeight);
    let y = top + notePaddingTop;
    for (const [index, entry] of entries.entries()) {
      if (index) {
        ctx.fillStyle = p.borderHair;
        ctx.fillRect(x + 30, y + entryGap / 2, width - 60, 2);
        y += entryGap;
      }
      ctx.fillStyle = p.inkSecondary;
      ctx.font = noteFont;
      for (const line of entry.lines) {
        if (!line.isSpacer) ctx.fillText(line.text, x + 30, y + noteLeading / 2);
        y += noteLeading;
      }
      if (entry.attribution) {
        ctx.font = signatureFont;
        ctx.textAlign = "right";
        ctx.fillStyle = p.inkMuted;
        ctx.fillText(
          fitCardText(ctx, "—— " + entry.attribution, width - 60),
          right - 30,
          y + signatureHeight / 2,
        );
        ctx.textAlign = "left";
        y += signatureHeight;
      }
    }
  }
  ctx.fillStyle = p.borderHair;
  ctx.fillRect(x, dividerY, width, 2);
  const footerY = dividerY + 36;
  if (cover)
    drawPhysicalBookCover(
      ctx,
      { x, y: footerY + (footerHeight - 129) / 2, width: 86, height: 129 },
      {
        title: input.sourceTitle,
        author: input.sourceAuthor ?? null,
        coverImage: cover,
        palette: p,
        fonts,
      },
    );
  let y = footerY + (footerHeight - sourceHeight) / 2;
  ctx.fillStyle = p.inkPrimary;
  ctx.font = titleFont;
  for (const title of titles) {
    ctx.fillText(title, sourceX, y + 25);
    y += 50;
  }
  ctx.fillStyle = p.inkSecondary;
  ctx.font = chapterFont;
  for (const line of chapters) {
    ctx.fillText(line, sourceX, y + 21);
    y += 42;
  }
  ctx.fillStyle = p.inkMuted;
  ctx.font = urlFont;
  if (url) ctx.fillText(url, sourceX, y + 19);

  const date =
    input.includeDate === false ? "" : formatExcerptDate(input.dateLabel) || excerptDate();
  const reader = input.includeReader ? excerptDisplayName(input.readerDisplayName) : "";
  const signed = entries.some((e) => e.attribution.replace(/^[@＠]/u, "") === reader);
  const dateFont = "400 27px " + f.mono;
  ctx.font = dateFont;
  const dateWidth = date ? measure(date) + 22 : 0;
  const imprint = cardImprint(ctx, resolveExcerptBrandLabel(input), fonts, width - dateWidth);
  ctx.fillStyle = p.inkMuted;
  ctx.font = dateFont;
  if (date) ctx.fillText(date, x, imprintY);
  if (reader && !signed) {
    const left = x + dateWidth;
    ctx.font = "500 27px " + f.ui;
    const name = fitCardText(ctx, reader, right - imprint.width - 30 - left);
    if (name) ctx.fillText(name, left, imprintY);
  }
  imprint.draw(right, imprintY, p.accentInk);
  return { logicalWidth, logicalHeight, scale, columns: columns.length, fontSize: size, leading };
}

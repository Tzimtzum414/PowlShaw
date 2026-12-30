import {
  excerptCanvasScale,
  excerptDate,
  excerptDisplayName,
  excerptMetadata,
  formatExcerptDate,
  resolveExcerptBrandLabel,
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
} from "./share-card-theme.ts";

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
  const base = n <= 120 ? 50 : n <= 240 ? 46 : n <= 500 ? 42 : n <= 900 ? 38 : 36;
  const size = base * (f.readingFontOpticalScale ?? 1);
  const leading = size * 1.78;
  const quoteFont = "400 " + size + "px " + (f.readingFont || f.display);
  ctx.font = quoteFont;
  const rows = wrapKinsokuLines(measure, quote, width, {
    firstLineIndentPx: input.firstLineIndent ? 2 * size : 0,
  });
  const rowHeight = (spacer: boolean) => (spacer ? leading * 0.55 : leading);
  const quoteHeight = rows.reduce((sum, row) => sum + rowHeight(row.isSpacer), 0);

  const noteFont = "400 35px " + f.note;
  const signatureFont = "500 26px " + f.ui;
  const entries = (input.entries ?? [])
    .filter((entry) => entry.text.trim())
    .map((entry) => {
      ctx.font = noteFont;
      const lines = wrapKinsokuLines(measure, entry.text, width - 60);
      const attribution = entry.attribution?.trim() ?? "";
      const height = lines.length * 60 + (attribution ? 46 : 0);
      return { lines, attribution, height };
    });
  const noteHeight = entries.length
    ? 48 + entries.reduce((sum, e) => sum + e.height, 0) + (entries.length - 1) * 42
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
  const dividerY = Math.ceil(102 + quoteHeight + (noteHeight ? noteHeight + 40 : 0) + 46);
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
  ctx.font = quoteFont;
  let y = 102;
  for (const row of rows) {
    if (!row.isSpacer) ctx.fillText(row.text, x + row.indentPx, y + leading / 2);
    y += rowHeight(row.isSpacer);
  }

  if (noteHeight) {
    const top = Math.ceil(y) + 40;
    ctx.fillStyle = p.noteBg;
    ctx.fillRect(x, top, width, noteHeight);
    ctx.fillStyle = p.accent;
    ctx.fillRect(x, top, 5, noteHeight);
    y = top + 24;
    for (const [index, entry] of entries.entries()) {
      if (index) {
        ctx.fillStyle = p.borderHair;
        ctx.fillRect(x + 30, y + 20, width - 60, 2);
        y += 42;
      }
      ctx.fillStyle = p.inkSecondary;
      ctx.font = noteFont;
      for (const line of entry.lines) {
        if (!line.isSpacer) ctx.fillText(line.text, x + 30, y + 30);
        y += 60;
      }
      if (entry.attribution) {
        ctx.font = signatureFont;
        ctx.textAlign = "right";
        ctx.fillStyle = p.inkMuted;
        ctx.fillText(fitCardText(ctx, "—— " + entry.attribution, width - 60), right - 30, y + 23);
        ctx.textAlign = "left";
        y += 46;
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
  y = footerY + (footerHeight - sourceHeight) / 2;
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
  return { logicalWidth, logicalHeight, scale };
}

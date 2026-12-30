import {
  clampExcerptQuote,
  excerptDisplayName,
  formatExcerptDate,
  normalizeExcerptAuthor,
  resolveExcerptBrandLabel,
  type ExcerptSourceBrandKind,
} from "./excerpt.ts";
import {
  drawMiniSunBirdSeal,
  drawPhysicalBookCover,
  type PhysicalBookCoverOptions,
} from "./share-card-cover.ts";
import {
  SHARE_CARD_FONTS,
  SHARE_CARD_PALETTES,
  cardImprint,
  cardLines,
  drawShareSheet,
  fitCardText,
  type ShareCardFonts,
  type ShareCardPaperKey,
} from "./share-card-theme.ts";

export const BOOKPLATE_REFLECTION_MAX_CHARS = 90;

export function clampBookplateReflection(value: string) {
  return clampExcerptQuote(value, BOOKPLATE_REFLECTION_MAX_CHARS);
}

export function formatBookplateDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "";
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  if (!minutes) return "不足1分钟";
  if (!hours) return minutes + "分钟";
  return hours + "小时" + (minutes % 60 ? (minutes % 60) + "分" : "");
}

export interface BookplateB1Input extends Omit<PhysicalBookCoverOptions, "palette" | "fonts"> {
  paper?: ShareCardPaperKey;
  kind?: ExcerptSourceBrandKind;
  explicitBrandLabel?: string | null;
  finished: boolean;
  reflection?: string | null;
  durationSeconds?: number;
  includeDuration?: boolean;
  readerDisplayName?: string | null;
  includeReader?: boolean;
  dateLabel?: string | null;
  includeDate?: boolean;
}

export function drawBookplateB1(
  canvas: HTMLCanvasElement,
  input: BookplateB1Input,
  fonts: ShareCardFonts = {},
) {
  const logicalWidth = 1080,
    logicalHeight = 1440;
  canvas.width = logicalWidth;
  canvas.height = logicalHeight;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas 2D unavailable");
  const f = { ...SHARE_CARD_FONTS, ...fonts };
  const p = SHARE_CARD_PALETTES[input.paper ?? "washi"];
  const x = 98,
    right = logicalWidth - x,
    width = right - x,
    center = logicalWidth / 2;
  drawShareSheet(ctx, p, logicalHeight, 38);
  ctx.fillStyle = p.inkMuted;
  ctx.font = "400 22px " + f.mono;
  ctx.fillText("EX LIBRIS", x, 103);
  ctx.fillStyle = p.accentInk;
  ctx.font = "500 24px " + f.ui;
  ctx.textAlign = "right";
  ctx.fillText(input.finished ? "完读纪念" : "藏书票", right, 103);

  const titleFont = "500 54px " + f.display,
    noteFont = "400 33px " + f.note;
  ctx.font = titleFont;
  const title = cardLines(ctx, input.title, width, 2);
  const author = normalizeExcerptAuthor(input.author);
  const reflection = clampBookplateReflection(input.reflection ?? "");
  ctx.font = noteFont;
  const lines = cardLines(ctx, reflection.text, width, 3);
  const bookWidth = lines.length ? 396 : 444;
  const bookHeight = bookWidth * 1.5;
  const bodyHeight =
    bookHeight +
    48 +
    title.length * 72 +
    (author ? 54 : 0) +
    (lines.length ? 32 + lines.length * 54 : 0);
  // Center the entire group in the space between the colophon and ledger.
  let y = Math.round((150 + 1210 - bodyHeight) / 2);
  drawPhysicalBookCover(
    ctx,
    { x: center - bookWidth / 2, y, width: bookWidth, height: bookHeight },
    { ...input, palette: p, fonts },
  );
  y += bookHeight + 48;
  ctx.textAlign = "center";
  ctx.fillStyle = p.inkPrimary;
  ctx.font = titleFont;
  for (const line of title) {
    ctx.fillText(line, center, y + 36);
    y += 72;
  }
  ctx.fillStyle = p.inkSecondary;
  if (author) {
    ctx.font = "400 32px " + f.display;
    ctx.fillText(fitCardText(ctx, author, width), center, y + 31);
    y += 54;
  }
  ctx.font = noteFont;
  y += 32;
  for (const line of lines) {
    ctx.fillText(line, center, y + 27);
    y += 54;
  }

  const date = input.includeDate ? formatExcerptDate(input.dateLabel) : "";
  const duration = input.includeDuration ? formatBookplateDuration(input.durationSeconds ?? 0) : "";
  const reader = input.includeReader ? excerptDisplayName(input.readerDisplayName) : "";
  ctx.fillStyle = p.inkMuted;
  ctx.font = "400 28px " + f.mono;
  ctx.textAlign = "right";
  if (date) ctx.fillText(date, right, 1254);
  const available = width - (date ? ctx.measureText(date).width + 32 : 0);
  ctx.textAlign = "left";
  ctx.font = "500 28px " + f.ui;
  const ledger = [duration, reader].filter(Boolean).join(" · ");
  if (ledger) ctx.fillText(fitCardText(ctx, ledger, available), x, 1254);
  ctx.fillStyle = p.borderHair;
  ctx.fillRect(x, 1296, width, 2);
  drawMiniSunBirdSeal(ctx, x, 1325, 46, p);
  const brand = resolveExcerptBrandLabel({ ...input, isBookplate: true });
  cardImprint(ctx, brand, fonts, width - 76).draw(right, 1348, p.accentInk);
  return { logicalWidth, logicalHeight };
}

import { paperIndex } from "@powlshaw/contracts";
import { normalizeExcerptAuthor } from "./excerpt.ts";
import {
  cardLines,
  fitCardText,
  SHARE_CARD_FONTS,
  SHARE_CARD_PALETTES,
  type ShareCardFonts,
  type ShareCardPalette,
} from "./share-card-theme.ts";

const SUN_BIRD =
  "M375 195.8C415.6 211.5 455.5 202.2 494.6 208.6C525.3 213.6 546.6 229.3 560.9 249.2C576.5 231.4 590.8 220.7 602.1 215.1C592.2 211.5 582.2 208.6 573 205.1C599.3 200.1 620.7 191.6 639.2 192.3C658.4 193 675.5 201.5 689.7 211.5C668.4 211.5 653.4 223.6 642.7 248.5C627.1 286.3 609.3 330.4 569.4 358.9C543.1 377.4 513.9 386.6 486.8 395.9C474 410.1 458.3 425.8 437.7 434.3C445.5 420.8 454.8 407.3 466.2 395.9C446.9 411.6 427.7 427.9 408.5 434.3C424.1 413 443.4 393.1 466.9 376.7C496.8 356 524.5 334.7 531.7 316.9C536.6 305.5 532.4 294.8 517.4 289.1C488.9 278.4 452.6 275.6 419.9 273.4C404.2 272 394.2 264.9 388.5 252.8C409.2 254.9 429.8 252.1 447.6 246.4C412.8 242.1 387.8 223.6 375 195.8Z";
const SUN_BIRD_WING =
  "M472.6 157.4C516.7 169.5 550.9 195.8 565.8 232.9C548.7 213.6 525.3 201.5 494.6 198C488.2 197.3 483.2 197.3 478.3 197.3C471.1 183.7 469.7 170.2 472.6 157.4Z";
const CRESCENT = "M604.4 158.4A148 148 0 1 1 415.8 347A136 136 0 1 0 604.4 158.4Z";

type Ctx = CanvasRenderingContext2D;
export type ShareCoverImage = HTMLImageElement | ImageBitmap | HTMLCanvasElement;

export interface PhysicalBookCoverOptions {
  title: string;
  author?: string | null;
  stableIdentity?: string;
  format?: string;
  coverImage?: ShareCoverImage | null;
  coverStyle?: "real" | "typographic";
  palette?: ShareCardPalette;
  fonts?: ShareCardFonts;
}

export function drawMiniSunBirdSeal(
  ctx: Ctx,
  x: number,
  y: number,
  size: number,
  palette: ShareCardPalette,
) {
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(size / 330, size / 330);
  ctx.translate(-370, -137);
  ctx.fillStyle = palette.accent;
  ctx.fill(new Path2D(CRESCENT));
  ctx.strokeStyle = palette.cardBg;
  ctx.lineWidth = 11.4;
  ctx.stroke(new Path2D(SUN_BIRD));
  ctx.lineWidth = 20;
  ctx.stroke(new Path2D(SUN_BIRD_WING));
  ctx.fillStyle = palette.inkPrimary;
  ctx.fill(new Path2D(SUN_BIRD + SUN_BIRD_WING));
  ctx.restore();
}

// Same hash and pigment strengths as the bookshelf HardcoverCover.
const washes = [
  ["#c5933d", 0.19],
  ["#29836b", 0.18],
  ["#386698", 0.2],
  ["#b17515", 0.25],
  ["#625e72", 0.2],
] as const;

function typeCover(ctx: Ctx, opts: PhysicalBookCoverOptions, p: ShareCardPalette) {
  const f = { ...SHARE_CARD_FONTS, ...opts.fonts };
  const [ink, alpha] = washes[paperIndex(opts.stableIdentity || opts.title)];
  ctx.globalAlpha = alpha;
  ctx.fillStyle = ink;
  ctx.fillRect(0, 0, 400, 600);
  ctx.strokeStyle = p.inkSecondary;
  ctx.globalAlpha = 0.56;
  ctx.lineWidth = 1.6;
  ctx.strokeRect(48, 30, 324, 540);
  ctx.globalAlpha = 1;
  ctx.fillStyle = p.accentInk;
  ctx.fillRect(186, 96, 48, 3);
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillStyle = p.inkPrimary;
  ctx.font = "600 42px " + f.display;
  const title = cardLines(ctx, opts.title, 280, 5);
  title.forEach((line, i) => ctx.fillText(line, 210, 260 + (i - (title.length - 1) / 2) * 56));
  ctx.font = "500 26px " + f.display;
  const author = normalizeExcerptAuthor(opts.author);
  if (author) ctx.fillText(fitCardText(ctx, author, 280), 210, 446);
  const label =
    opts.format === "COREADING"
      ? "共读"
      : opts.format === "FIXED_EPUB"
        ? "EPUB"
        : opts.format || "POWLSHAW";
  ctx.fillStyle = p.inkSecondary;
  ctx.font = "500 20px " + f.mono + ", " + f.ui;
  ctx.fillText(fitCardText(ctx, label, 280), 210, 522);
}

/** The local coordinate system is always a 400 x 600 binding, including for thumbnails. */
export function drawPhysicalBookCover(
  ctx: Ctx,
  rect: { x: number; y: number; width: number; height: number },
  opts: PhysicalBookCoverOptions,
) {
  const p = opts.palette ?? SHARE_CARD_PALETTES.washi;
  const scale = Math.min(rect.width / 400, rect.height / 600);
  if (!(scale > 0)) return;
  ctx.save();
  ctx.translate(rect.x + (rect.width - 400 * scale) / 2, rect.y + (rect.height - 600 * scale) / 2);
  ctx.scale(scale, scale);
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(390, 0);
  ctx.quadraticCurveTo(400, 0, 400, 10);
  ctx.lineTo(400, 590);
  ctx.quadraticCurveTo(400, 600, 390, 600);
  ctx.lineTo(0, 600);
  ctx.closePath();
  ctx.save();
  // Canvas shadow units are device pixels, independent of the transform.
  const pixel = ctx.getTransform().a;
  ctx.shadowColor = p.shadow;
  ctx.shadowBlur = 24 * pixel;
  ctx.shadowOffsetY = 14 * pixel;
  ctx.shadowOffsetX = 5 * pixel;
  ctx.fillStyle = p.noteBg;
  ctx.fill();
  ctx.restore();
  ctx.clip();
  const img = opts.coverStyle === "typographic" ? null : opts.coverImage;
  const w = img && "naturalWidth" in img ? img.naturalWidth : (img?.width ?? 0);
  const h = img && "naturalHeight" in img ? img.naturalHeight : (img?.height ?? 0);
  if (img && w > 0 && h > 0) {
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    const mat = Math.abs(w / h - 2 / 3) > 0.16;
    const factor = mat ? Math.min(340 / w, 548 / h) : Math.max(400 / w, 600 / h);
    const width = w * factor,
      height = h * factor;
    if (mat) {
      ctx.strokeStyle = p.borderHair;
      ctx.lineWidth = 2;
      ctx.strokeRect(36, 18, 346, 564);
    }
    ctx.drawImage(img, (mat ? 209 : 200) - width / 2, 300 - height / 2, width, height);
  } else {
    ctx.fillStyle = p.cardBg;
    ctx.fillRect(0, 0, 400, 600);
    typeCover(ctx, opts, p);
  }
  const crease = ctx.createLinearGradient(0, 0, 36, 0);
  crease.addColorStop(0, "rgba(0,0,0,.28)");
  crease.addColorStop(0.21, "rgba(255,255,255,.18)");
  crease.addColorStop(0.54, "rgba(0,0,0,.06)");
  crease.addColorStop(0.68, "rgba(0,0,0,.23)");
  crease.addColorStop(0.8, "rgba(255,255,255,.17)");
  crease.addColorStop(1, "rgba(255,255,255,0)");
  ctx.fillStyle = crease;
  ctx.fillRect(0, 0, 36, 600);
  ctx.strokeStyle = p.inkMuted;
  ctx.globalAlpha = 0.46;
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.restore();
}

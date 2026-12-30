import type { HIGHLIGHT_SWATCHES, ReadingPalette } from "./v3-tokens.ts";

// Temporary washes are independent of the saved highlight colors. Use the
// resolved mode for both the CSS mixes and the custom stroke contrast checks.
function readingTints({ theme, extraDim }: ReadingPalette) {
  const dark = theme === "dark";
  const deepDim = extraDim >= 30;
  return {
    selectionHue: deepDim ? "#2f62bd" : dark ? "#658ac6" : "#94a5c1",
    selectionStrength: extraDim ? 13 : dark ? 22 : 32,
    jumpHue: deepDim ? "#a4690d" : dark ? "#db9f32" : "#d7b774",
    jumpStrength: extraDim ? 12 : 18,
    resumeStrength: dark ? 8 : 6,
  };
}

export function buildReadingSurfaceCssVars(
  palette: ReadingPalette,
  swatches: typeof HIGHLIGHT_SWATCHES,
  fillStrength: number,
): Record<string, string> {
  const dark = palette.theme === "dark";
  const tints = readingTints(palette);
  return {
    "--bg-page": palette.sheet,
    "--bg-sheet": palette.sheet,
    "--bg-whisper": palette.whisper,
    "--ink-primary": palette.ink1,
    "--ink-secondary": palette.ink2,
    "--ink-muted": palette.ink3,
    "--border-control": palette.borderControl,
    "--accent-vermilion": palette.redDisplay,
    "--accent-vermilion-ink": palette.redText,
    "--zone-salon-ink": palette.salonText,
    "--ps-mark-red": palette.redDisplay,
    "--ps-mark-green": palette.greenMark,
    "--ps-mark-yellow": palette.yellowMark,
    "--ps-mark-gray": palette.grayMark,
    ...Object.fromEntries(
      swatches.map((s) => ["--ps-fill-" + s.color, dark ? s.nightHex : s.dayHex]),
    ),
    "--ps-fill-strength": fillStrength + "%",
    "--reader-guide-strength": dark ? "4%" : "2.5%",
    "--reader-selection-hue": tints.selectionHue,
    "--sel-bg": `color-mix(in oklab, var(--reader-selection-hue) ${tints.selectionStrength}%, var(--bg-sheet))`,
    "--reader-jump-hue": tints.jumpHue,
    "--reader-jump-strength": tints.jumpStrength + "%",
    "--reader-resume-strength": tints.resumeStrength + "%",
    ...(palette.extraDim > 0 ? { "--ps-dim-panel": "var(--ps-surface-type)" } : {}),
  };
}

export function readingMarkStroke(palette: ReadingPalette, stroke: string, fill: string): string {
  const { sheet, ink1, redDisplay } = palette;
  const tints = readingTints(palette);
  const backgrounds = [
    sheet,
    fill,
    mixOklab(ink1, 6, sheet),
    mixOklab(tints.selectionHue, tints.selectionStrength, sheet),
    mixOklab(tints.jumpHue, tints.jumpStrength, sheet),
    mixOklab(redDisplay, tints.resumeStrength, sheet),
  ].map(luminance);

  // Each trial starts at the contract's solved stroke. Test the actual
  // 8-bit color that will be painted, including at the original 0% step.
  for (let percent = 0; percent <= 100; percent += 5) {
    const candidate = percent === 0 ? stroke : mixOklab(ink1, percent, stroke);
    const ink = luminance(candidate);
    if (backgrounds.every((bg) => (Math.max(ink, bg) + 0.05) / (Math.min(ink, bg) + 0.05) >= 3.15))
      return candidate;
  }
  throw new RangeError("No readable stroke on this reading palette");
}

// Match the contract solver's OKLab matrices and 8-bit sRGB rounding. Its
// private mix helpers are unavailable to the reader's transient washes.
function linearRgb(hex: string) {
  const rgb = parseInt(hex.slice(1), 16);
  const linear = (byte: number) => {
    const c = byte / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return [linear(rgb >> 16), linear((rgb >> 8) & 255), linear(rgb & 255)] as const;
}

function luminance(color: string) {
  const [r, g, b] = linearRgb(color);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function oklab(color: string) {
  const [r, g, b] = linearRgb(color);
  const l = Math.cbrt(0.412221469470763 * r + 0.5363325372617348 * g + 0.0514459932675022 * b);
  const m = Math.cbrt(0.2119034958178252 * r + 0.6806995506452344 * g + 0.1073969535369406 * b);
  const s = Math.cbrt(0.0883024591900564 * r + 0.2817188391361215 * g + 0.6299787016738222 * b);
  const gray = r === g && g === b;
  return {
    l: 0.210454268309314 * l + 0.7936177747023054 * m - 0.0040720430116193 * s,
    a: gray ? 0 : 1.9779985324311684 * l - 2.4285922420485799 * m + 0.450593709617411 * s,
    b: gray ? 0 : 0.0259040424655478 * l + 0.7827717124575296 * m - 0.8086757549230774 * s,
  };
}

function encoded(c: number) {
  const value = c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
  return Math.round(255 * Math.min(1, Math.max(0, value)))
    .toString(16)
    .padStart(2, "0");
}

function mixOklab(foreground: string, percent: number, background: string) {
  const fg = oklab(foreground);
  const bg = oklab(background);
  const w = percent / 100;
  const lightness = fg.l * w + bg.l * (1 - w),
    a = fg.a * w + bg.a * (1 - w),
    b = fg.b * w + bg.b * (1 - w);
  const l = (lightness + 0.3963377773761749 * a + 0.2158037573099136 * b) ** 3;
  const m = (lightness - 0.1055613458156586 * a - 0.0638541728258133 * b) ** 3;
  const s = (lightness - 0.0894841775298119 * a - 1.2914855480194092 * b) ** 3;
  return (
    "#" +
    encoded(4.0767416360759574 * l - 3.3077115392580616 * m + 0.2309699031821044 * s) +
    encoded(-1.2684379732850317 * l + 2.6097573492876887 * m - 0.3413193760026573 * s) +
    encoded(-0.0041960761386756 * l - 0.7034186179359362 * m + 1.7076146940746117 * s)
  );
}

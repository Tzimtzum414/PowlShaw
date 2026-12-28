import { describe, expect, it } from "vitest";
import {
  nearestMarkColor,
  normalizeCustomMarkColor,
} from "../packages/contracts/src/mobile/extra-dim";
import {
  HIGHLIGHT_SWATCHES,
  resolveReadingPaperPalette,
  getReadingSurfaceCssVars,
  customMarkPaint,
} from "../apps/client/src/lib/v3-tokens";
import { guideFragment } from "../apps/client/src/reader/useReadingFocus";

describe("reader appearance", () => {
  it.each(HIGHLIGHT_SWATCHES)("preserves the legacy key for $label", (s) => {
    expect(nearestMarkColor(normalizeCustomMarkColor(s.dayHex), HIGHLIGHT_SWATCHES)).toBe(s.color);
  });
  it.each([
    [false, 0, "24%"],
    [true, 0, "14%"],
    [true, 45, "7%"],
  ] as const)(
    "separates stroke, swatch and fill in dark=%s dim=%s",
    (isDark, extraDim, strength) => {
      const palette = resolveReadingPaperPalette({
        isDark,
        extraDim,
        dayPaper: "washi",
        nightPaper: "gallery",
      });
      const vars = getReadingSurfaceCssVars(palette);
      expect(vars["--ps-fill-strength"]).toBe(strength);
      for (const swatch of HIGHLIGHT_SWATCHES) {
        const hue = vars["--ps-fill-" + swatch.color];
        expect(hue).toBe(isDark ? swatch.nightHex : swatch.dayHex);
        expect(hue).not.toBe(vars["--ps-mark-" + swatch.color]);
      }
      const color = normalizeCustomMarkColor(palette.sheet);
      const paint = customMarkPaint(color, palette);
      expect(paint.stroke.toLowerCase()).not.toEqual(palette.sheet.toLowerCase());
      expect(paint.hue.toLowerCase()).not.toEqual(palette.sheet.toLowerCase());
      expect(vars["--ink-primary"]).toBe(palette.ink1);
    },
  );
  it("uses the active column and keeps the previous paragraph for one line only", () => {
    const rect = (left: number, top: number, width: number, height: number) =>
      ({ left, top, width, height, right: left + width, bottom: top + height }) as DOMRect;
    const box = rect(0, 0, 900, 600);
    const a = { node: {} as HTMLElement, rect: rect(0, 0, 400, 180) };
    const b = { node: {} as HTMLElement, rect: rect(0, 190, 400, 70) };
    const c = { node: {} as HTMLElement, rect: rect(480, 0, 400, 400) };
    const hidden = { node: {} as HTMLElement, rect: rect(-500, 0, 400, 600) };
    const fragments = [hidden, b, a, c];
    expect(guideFragment(fragments, box, false, 0, a.node, 30)).toBe(a);
    expect(guideFragment(fragments, box, false, 0, a.node, 18)).toBe(b);
    expect(guideFragment(fragments, box, false, 1, a.node, 30)).toBe(c);
    expect(guideFragment(fragments, box, true, null, null, 30)).toBe(c);
  });
});

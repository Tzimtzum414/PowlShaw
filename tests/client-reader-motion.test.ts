import { describe, expect, it } from "vitest";
import { releaseVelocity, rubberband, settle } from "../apps/client/src/lib/motion";
import type { ReaderTypographyPrefs } from "../apps/client/src/ports/types";
import {
  linePitch,
  marginOf,
  matchingPreset,
  sliderValue,
  SPACING_PRESETS,
  SPACING_RANGE,
} from "../apps/client/src/reader/spacing";

describe("reader gesture motion", () => {
  it("uses only the final stretch of the drag for release velocity", () => {
    const samples = [
      { at: 0, pos: 300 },
      { at: 100, pos: 180 },
      { at: 140, pos: 190 },
      { at: 180, pos: 230 },
    ];
    expect(releaseVelocity(samples, 180)).toBeGreaterThan(0);
    expect(releaseVelocity(samples, 400)).toBe(0);
    expect(releaseVelocity([], 0)).toBe(0);
  });

  it("resists progressively and never exceeds the available width", () => {
    const pulls = [20, 100, 300, 3000].map((distance) => rubberband(distance, 390));
    expect(pulls).toEqual([...pulls].sort((a, b) => a - b));
    expect(pulls.at(-1)).toBeLessThan(390);
    expect(rubberband(-100, 390)).toBeCloseTo(-rubberband(100, 390));
  });

  it("starts settling at the finger speed", () => {
    const distance = 300;
    const velocity = 1.2;
    const { ms, ease } = settle(distance, velocity);
    const [x1, y1] = ease.match(/[\d.]+/g)!.map(Number) as [number, number];
    expect(((y1 / x1) * distance) / ms).toBeCloseTo(velocity, 1);
    expect(settle(300, -2).ms).toBeLessThanOrEqual(320);
    expect(settle(0, 0).ease).toContain("0.000");
  });
});

describe("reader spacing", () => {
  const prefs = {
    lineHeight: 1.85,
    paragraphGap: 0.9,
    marginPreset: "standard",
    marginPx: 0,
  } as ReaderTypographyPrefs;

  it("opens on the standard preset and keeps older margin choices", () => {
    expect(matchingPreset(prefs)?.label).toBe("标准");
    expect(marginOf({ ...prefs, marginPreset: "wide" })).toBe(40);
    expect(marginOf({ ...prefs, marginPreset: "wide", marginPx: 20 })).toBe(20);
    expect(matchingPreset({ ...prefs, lineHeight: 2.08 })).toBeUndefined();
  });

  it("orders the presets and keeps them inside every slider", () => {
    for (const field of ["lineHeight", "paragraphGap", "marginPx"] as const) {
      const values = SPACING_PRESETS.map((preset) => preset[field]);
      expect(values).toEqual([...values].sort((a, b) => a - b));
      expect(values[0]).toBeGreaterThan(SPACING_RANGE[field].min);
      expect(values.at(-1)).toBeLessThan(SPACING_RANGE[field].max);
    }
  });

  it("settles on a nearby preset without swallowing the values between", () => {
    expect(sliderValue("lineHeight", 1.86, true)).toBe(1.85);
    expect(sliderValue("lineHeight", 1.78, true)).toBe(1.78);
    expect(sliderValue("marginPx", 30, true)).toBe(30);
  });

  it("can step away from every line-height preset with the keyboard", () => {
    for (const preset of SPACING_PRESETS) {
      for (const direction of [-1, 1]) {
        const next = preset.lineHeight + direction * SPACING_RANGE.lineHeight.step;
        expect(sliderValue("lineHeight", next, false)).toBe(next);
      }
    }
  });

  it("opens long lines, closes short ones and gives Latin text less leading", () => {
    const at = (chars: number, cjk = true) => linePitch(1.85, 18, { chars, cjk, dpr: 2 });
    expect(at(19)).toBe(33.5);
    expect(at(37)).toBeGreaterThan(at(19));
    expect(at(11)).toBeLessThan(at(19));
    expect(at(19, false)).toBeLessThan(at(19));
    expect((at(30) * 2) % 1).toBe(0);
  });
});

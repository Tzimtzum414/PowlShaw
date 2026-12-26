import { describe, expect, it } from "vitest";
import { releaseVelocity, rubberband, settle } from "../apps/client/src/lib/motion";
import {
  LINE_HEIGHTS,
  MARGIN_LEVELS,
  MARGIN_PX,
  PARAGRAPH_GAPS,
  stepValue,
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

describe("reader spacing steps", () => {
  it("keeps every previously stored value on a step", () => {
    for (const value of [1.65, 1.85, 2.08]) expect(LINE_HEIGHTS).toContain(value);
    expect(MARGIN_PX).toMatchObject({ compact: 18, standard: 26, wide: 40 });
    expect(PARAGRAPH_GAPS).toContain(0.9);
  });

  it("moves to the nearest neighbour and stops at both ends", () => {
    expect(stepValue(LINE_HEIGHTS, 1.85, 1)).toBe(1.95);
    expect(stepValue(LINE_HEIGHTS, 1.9, -1)).toBe(1.85);
    expect(stepValue(PARAGRAPH_GAPS, 0, -1)).toBeUndefined();
    expect(stepValue(PARAGRAPH_GAPS, 1.8, 1)).toBeUndefined();
    const widths = MARGIN_LEVELS.map((level) => MARGIN_PX[level]);
    expect(widths).toEqual([...widths].sort((a, b) => a - b));
  });
});

import { describe, expect, it } from "vitest";
import { intersect, selectionGeometry } from "../apps/client/src/reader/selectionGeometry";
const box = (left: number, top: number, right: number, bottom: number) => ({
  left,
  top,
  right,
  bottom,
});
const area = box(0, 0, 1100, 800);
describe("selection toolbar geometry", () => {
  it("uses the active column, independently of lines across the gutter", () => {
    const lines = [box(40, 620, 410, 760), box(610, 20, 840, 78)];
    const forward = selectionGeometry(area, lines, false, "mouse", 96)!;
    expect(forward.placement).toBe("bottom");
    expect(forward.x).toBeGreaterThan(500);
    const reverse = selectionGeometry(area, lines, true, "mouse", 96)!;
    expect(reverse.placement).toBe("top");
    expect(reverse.x + reverse.width).toBeLessThan(500);
  });
  it.each(["touch", "pen"])("keeps %s close on the unobstructed side", (pointer) => {
    const lines = [box(60, 220, 210, 252)];
    const touch = selectionGeometry(area, lines, false, pointer, 96)!;
    const mouse = selectionGeometry(area, lines, false, "mouse", 96)!;
    expect(220 - touch.y - 96).toBe(16);
    expect(220 - mouse.y - 96).toBe(10);
    expect(touch.x + touch.arrowOffsetX).toBe(135);
    const lower = selectionGeometry(area, [box(60, 12, 210, 45)], false, pointer, 96)!;
    expect(lower.y - 45).toBe(24);
    expect(mouse.y).toBeGreaterThan(touch.y);
  });
  it("uses the side before compacting and avoids off-screen fragments", () => {
    const lines = [box(-600, 0, -15, 780), box(100, 20, 510, 780)];
    const side = selectionGeometry(area, lines, false, "mouse", 96)!;
    expect(side.placement).toBe("side");
    expect(side.x).toBeGreaterThan(510);
    expect(side.compact).toBe(false);
  });
  it.each([1.25, 1.5, 2])(
    "clips once against keyboard, sidebar, safe area and panned viewport at %sx",
    (dpi) => {
      const available = intersect(
        box(0, 0, 1200 / dpi, 900 / dpi),
        box(22.5, 35.5, 1280, 310),
        box(0, 48, 1400, 295),
      );
      const layout = selectionGeometry(available, [box(20, 50, 1199, 265)], false, "pen", 96)!;
      expect(layout.compact).toBe(true);
      expect(layout.x).toBeGreaterThanOrEqual(30.5);
      expect(layout.x + layout.width).toBeLessThanOrEqual(1200 / dpi - 8);
      expect(layout.y + 52).toBeLessThanOrEqual(295 - 8);
    },
  );
  it("does not point at the top of a tall multi-line selection", () => {
    const layout = selectionGeometry(
      area,
      [box(300, 180, 640, 205), box(300, 380, 640, 405)],
      false,
      "touch",
      96,
    )!;
    expect(layout.placement).toBe("bottom");
    expect(layout.y - 405).toBe(24);
  });
  it("places a compact strip at the clear edge and hides fully clipped selections", () => {
    const small = box(0, 0, 300, 175);
    expect(selectionGeometry(small, [box(12, 100, 270, 170)], false, "touch", 96)).toMatchObject({
      compact: true,
      y: 8,
      width: 284,
    });
    expect(selectionGeometry(small, [box(12, 5, 270, 80)], false, "touch", 96)).toMatchObject({
      compact: true,
      y: 115,
    });
    expect(selectionGeometry(small, [box(12, 196, 280, 210)], false, "mouse", 96)).toBeNull();
    expect(selectionGeometry(box(0, 0, 0, 0), [], false, "pen", 96)).toBeNull();
  });
});

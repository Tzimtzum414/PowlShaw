import { describe, expect, it, vi } from "vitest";
import { parseBookLayout } from "../apps/web/src/lib/ui/book-layout";
import { queryInstalledLocalFonts } from "../apps/web/src/lib/ui/reading-fonts";
import { updateLocalMarks, localMarkKey } from "../packages/reader-core/src/local-marks";

describe("HTML readers", () => {
  it("keeps old leading presets and user gestures unless explicitly changed", () => {
    const legacy = parseBookLayout("{}");
    expect(legacy).toMatchObject({ turn: false, guide: true, leading: null });
    expect(parseBookLayout("broken")).toEqual(legacy);
    expect(parseBookLayout('{"width":9000,"leading":"2","gap":-1,"turn":1}')).toEqual(legacy);
    expect(
      parseBookLayout('{"width":520,"leading":1.75,"gap":0,"turn":true,"guide":false}'),
    ).toMatchObject({ width: 520, leading: 1.75, gap: 0, turn: true, guide: false });
  });
  it("separates accounts and revisions without keeping prose", () => {
    const key = localMarkKey("one", "第一行");
    expect(key).not.toContain("第一行");
    expect(localMarkKey("one", "第二行")).not.toEqual(key);
    expect(localMarkKey("two", "第一行")).not.toEqual(key);
  });
  it("accepts only numeric ranges and hex colors, and replaces or clears overlaps", () => {
    const marks = updateLocalMarks(
      [
        { start: 0, end: 2, color: "red);}" },
        { start: 1, end: 3, color: "#aaccee" },
      ],
      3,
      7,
      "#abcdef",
    );
    expect(marks).toHaveLength(2);
    expect(updateLocalMarks(marks, 4, 6, null)).toEqual([
      marks[0],
      { start: 3, end: 4, color: "#abcdef" },
      { start: 6, end: 7, color: "#abcdef" },
    ]);
    expect(updateLocalMarks(marks, 2, 6, "#00aaFF")).toEqual([
      { start: 1, end: 2, color: "#aaccee" },
      { start: 2, end: 6, color: "#00aaFF" },
      { start: 6, end: 7, color: "#abcdef" },
    ]);
  });
  it("queries the window receiver without reading font files during browsing", async () => {
    const blob = vi.fn();
    const host = {
      isSecureContext: true,
      queryLocalFonts() {
        expect(this).toBe(host);
        return Promise.resolve([
          { family: "Song", style: "Bold", blob },
          { family: "Song", style: "Regular", blob },
        ]);
      },
    };
    vi.stubGlobal("window", host);
    try {
      expect(await queryInstalledLocalFonts()).toMatchObject([
        { family: "Song", style: "Regular" },
      ]);
      expect(blob).not.toHaveBeenCalled();
      host.isSecureContext = false;
      expect(await queryInstalledLocalFonts()).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

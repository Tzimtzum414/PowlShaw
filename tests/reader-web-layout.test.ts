import { describe, expect, it, vi } from "vitest";
import { parseBookLayout } from "../apps/web/src/lib/ui/book-layout";
import { queryInstalledLocalFonts } from "../apps/web/src/lib/ui/reading-fonts";
import {
  updateLocalMarks,
  localMarkKey,
  localMarkHex,
  anchorLocalMarks,
  restoreLocalMarks,
} from "../packages/reader-core/src/local-marks";

describe("HTML readers", () => {
  it("keeps old leading presets and user gestures unless explicitly changed", () => {
    const legacy = parseBookLayout("{}");
    expect(legacy).toMatchObject({ turn: false, guide: false, leading: null });
    expect(parseBookLayout('{"guide":true}').guide).toBe(true);
    expect(parseBookLayout("broken")).toEqual(legacy);
    expect(parseBookLayout('{"width":9000,"leading":"2","gap":-1,"turn":1}')).toEqual(legacy);
    expect(
      parseBookLayout('{"width":520,"leading":1.75,"gap":0,"turn":true,"guide":false}'),
    ).toMatchObject({ width: 520, leading: 1.75, gap: 0, turn: true, guide: false });
  });
  it("reanchors presets and explicit swatch-colored custom marks across revisions", () => {
    const text = "前文标注，后文标注。";
    const first = updateLocalMarks([], 2, 4, "green");
    const marks = anchorLocalMarks(text, updateLocalMarks(first, 7, 9, { customColor: "#88b7a7" }));
    const restored = restoreLocalMarks("修订" + text, JSON.parse(JSON.stringify(marks)));
    expect(restored.orphans).toEqual([]);
    expect(restored.marks).toMatchObject([
      { start: 4, end: 6, color: "green" },
      { start: 9, end: 11, customColor: "#88b7a7" },
    ]);
    const [preset, custom] = restored.marks;
    expect(localMarkHex(preset!, true)).not.toBe(localMarkHex(preset!, false));
    expect(localMarkHex(custom!, true)).toBe("#88b7a7");
    expect(localMarkKey("one")).not.toBe(localMarkKey("two"));
  });
  it("preserves a legacy gray preset when migrating and saving it again", () => {
    const text = "旧版灰色划线";
    const legacy = [{ start: 0, end: 2, color: "gray" }];
    const anchored = anchorLocalMarks(text, updateLocalMarks(legacy, 0, 0, null));
    const { marks } = restoreLocalMarks(text, JSON.parse(JSON.stringify(anchored)));
    expect(marks).toEqual([{ start: 0, end: 2, color: "blue" }]);
    expect(localMarkHex(marks[0]!, true)).toBe(localMarkHex(legacy[0]!, true));
    expect(anchorLocalMarks(text, marks)).toEqual(anchored);
    const migrated = [{ ...anchored[0]!, color: "gray", customColor: "gray" }];
    expect(restoreLocalMarks(text, migrated)).toEqual({ marks, orphans: [] });
    expect(restoreLocalMarks(text, [{ ...migrated[0]!, customColor: "invalid" }]).marks).toEqual(
      [],
    );
  });
  it("keeps legacy storage keys separate without embedding prose", () => {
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
        { family: "Song", style: "Regular", faces: [{ style: "Regular" }, { style: "Bold" }] },
      ]);
      expect(blob).not.toHaveBeenCalled();
      host.isSecureContext = false;
      expect(await queryInstalledLocalFonts()).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

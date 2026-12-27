import { afterEach, expect, it, vi } from "vitest";
import {
  browseFonts,
  filterFaces,
  sampleSentence,
  validFace,
  weightOf,
  selectedLocalFont,
} from "../apps/client/src/lib/local-fonts";

const face = { family: "宋体", fullName: "SimSun", style: "Regular", postscriptName: "SimSun" };
afterEach(() => vi.unstubAllGlobals());
it("enumerates metadata on explicit request without touching a font blob", async () => {
  const blob = vi.fn(),
    queryLocalFonts = vi.fn(async () => [{ ...face, blob }]),
    native = vi.fn();
  vi.stubGlobal("window", { isSecureContext: true, queryLocalFonts });
  expect(queryLocalFonts).not.toHaveBeenCalled();
  const list = await browseFonts(native);
  expect(blob).not.toHaveBeenCalled();
  expect(native).not.toHaveBeenCalled();
  for (const q of ["宋", "simsun", "400", "宋 400"]) expect(filterFaces(list, q)).toHaveLength(1);
  expect(weightOf({ ...face, style: "Semi Bold" })).toBe(600);
});
it("respects permission denials and falls back when the web API is absent", async () => {
  const native = vi.fn(async () => [face]);
  vi.stubGlobal("window", {
    isSecureContext: true,
    queryLocalFonts: async () => {
      throw new DOMException("", "NotAllowedError");
    },
  });
  await expect(browseFonts(native)).rejects.toThrow(/权限/);
  vi.stubGlobal("window", { isSecureContext: true, queryLocalFonts: async () => [] });
  await expect(browseFonts(native)).rejects.toThrow(/权限/);
  expect(native).not.toHaveBeenCalled();
  vi.stubGlobal("window", { isSecureContext: false });
  await expect(browseFonts(native)).resolves.toEqual([face]);
  await expect(browseFonts()).rejects.toThrow(/不支持/);
});
it("rejects path-like metadata, preserves opaque IDs, and never previews concealed text", () => {
  for (const family of ["C:\\Windows\\test.ttf", "/opt/fonts", "a\nb", 'x";url(a)'])
    expect(validFace({ ...face, family })).toBe(false);
  const id = "4".repeat(32);
  vi.stubGlobal("localStorage", { getItem: () => JSON.stringify(face) });
  expect(selectedLocalFont(id)?.font.key).toBe(id);
  expect(selectedLocalFont("path")).toBeUndefined();
  expect(
    sampleSentence([
      { index: 0, id: "0", text: "隐藏。", hasHeimu: true },
      { index: 1, id: "1", text: "试读第一句。第二句。" },
    ]),
  ).toBe("试读第一句。");
});

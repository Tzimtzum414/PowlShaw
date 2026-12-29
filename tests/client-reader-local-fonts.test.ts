import { afterEach, expect, it, vi } from "vitest";
import {
  fontCoverage,
  glyphSample,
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
    native = vi.fn(async () => []);
  vi.stubGlobal("window", { isSecureContext: true, queryLocalFonts });
  expect(queryLocalFonts).not.toHaveBeenCalled();
  const list = await browseFonts(native);
  expect(blob).not.toHaveBeenCalled();
  expect(native).toHaveBeenCalledTimes(1);
  expect(queryLocalFonts).toHaveBeenCalledOnce();
  for (const q of ["宋", "simsun", "400", "宋 400"]) expect(filterFaces(list, q)).toHaveLength(1);
  expect(weightOf({ ...face, style: "Semi Bold" })).toBe(600);
});
it("prefers native OpenType metadata and respects permission denials on web fallback", async () => {
  const native = vi.fn(async () => [face]);
  vi.stubGlobal("window", {
    isSecureContext: true,
    queryLocalFonts: async () => {
      throw new DOMException("", "NotAllowedError");
    },
  });
  await expect(browseFonts(native)).resolves.toEqual([face]);
  await expect(browseFonts(async () => [])).rejects.toThrow(/权限/);
  vi.stubGlobal("window", { isSecureContext: true, queryLocalFonts: async () => [] });
  await expect(browseFonts()).rejects.toThrow(/权限/);
  expect(native).toHaveBeenCalledOnce();
  vi.stubGlobal("window", { isSecureContext: false });
  await expect(browseFonts(native)).resolves.toEqual([face]);
  await expect(browseFonts()).rejects.toThrow(/不支持/);
});
it("rejects path-like metadata, preserves opaque IDs, and never previews concealed text", () => {
  for (const family of ["C:\\Windows\\test.ttf", "/opt/fonts", "a\nb", 'x";url(a)'])
    expect(validFace({ ...face, family })).toBe(false);
  const id = "4".repeat(32);
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => (key === "ps_v3_local_face_" + id ? JSON.stringify(face) : null),
  });
  expect(selectedLocalFont(id)?.font.key).toBe(id);
  expect(selectedLocalFont("path")).toBeUndefined();
  expect(
    sampleSentence([
      { index: 0, id: "0", text: "隐藏。", hasHeimu: true },
      { index: 1, id: "1", text: "试读第一句。第二句。" },
    ]),
  ).toBe("试读第一句。");
});

it("grades the actual script and reuses the probe for the same family and glyphs", async () => {
  const load = vi.fn(async () => []);
  const ctx = {
    font: "",
    clearRect() {},
    fillText(_ch: string) {
      this.char = _ch;
    },
    char: "",
    getImageData() {
      const supported = this.font.includes("Trial") && this.char !== "あ";
      return { data: [supported ? 2 : this.font.includes("GenRyuMin") ? 1 : 0] };
    },
  };
  const doc = {
    fonts: { load },
    createElement: () => ({ getContext: () => ctx }),
  } as unknown as Document;
  expect(glyphSample("燈燈，あA1")).toBe("燈あA");
  const mixed = fontCoverage(doc, "Trial", "燈あ");
  expect(fontCoverage(doc, "Trial", "燈，あ！")).toBe(mixed);
  await expect(mixed).resolves.toBe("partial");
  expect(load).toHaveBeenCalledTimes(2);
  await expect(fontCoverage(doc, "Trial", "Books")).resolves.toBe("full");
  await expect(fontCoverage(doc, "Trial", "あ")).resolves.toBe("missing");
});

import { describe, expect, it } from "vitest";
import { isNoteMarker, verifiedFootnotes } from "../apps/client/src/reader/InlineNote";
import { alignMarkup, type MarkupNode } from "../apps/client/src/reader/rich-text";
import { pagedBoxMetrics, pagedHeight } from "../apps/client/src/reader/useReaderLayout";

function element(
  name: string,
  children: (MarkupNode | string)[],
  attributes: Record<string, string> = {},
): MarkupNode {
  return {
    nodeType: 1,
    nodeName: name,
    nodeValue: null,
    getAttribute: (key) => attributes[key] ?? null,
    childNodes: children.map((c) =>
      typeof c === "string" ? { nodeType: 3, nodeName: "#text", nodeValue: c, childNodes: [] } : c,
    ),
  };
}
describe("EPUB typography", () => {
  it("keeps parenthesized labels anchored after astral characters", () => {
    for (const label of ["(2)", "（2）", "(注1)", "（注1）", "〔2〕", "【2】", "[2]", "⑳"]) {
      const n = { id: "n", label, body: "正文", startUtf16: 2, endUtf16: 2 + label.length };
      expect(isNoteMarker(n)).toBe(true);
      expect(verifiedFootnotes("𠮷" + label, [n])).toEqual([n]);
    }
    for (const label of ["(1012—1077)", "(2）", "（注）"])
      expect(isNoteMarker({ id: "n", label, body: "正文" })).toBe(false);
  });
  it("recovers exact independent blocks and leaves mismatches unstyled", () => {
    const root = element("body", [
      element("h2", ["第一章"]),
      element("p", [element("strong", ["异文"])]),
      element(
        "blockquote",
        [
          element("p", [
            "𠮷",
            element("cite", ["山"]),
            element("ruby", ["水", element("rt", ["shui"])]),
          ]),
        ],
        { "epub:type": "epigraph" },
      ),
      ...["caption", "img-caption", "duokan-image-des", "pic-note"].map((cls) =>
        element("div", ["图"], { class: cls }),
      ),
      element("figcaption", ["图"]),
      element("div", ["引文"], { class: "citation" }),
    ]);
    const result = alignMarkup(
      root,
      ["第一章", "旧文", "𠮷 山水", "", "图", "图", "图", "图", "图", "引文"].map(
        (text, index) => ({ id: String(index), index, text }),
      ),
    );
    expect(result?.get(0)?.level).toBe(2);
    expect(result?.has(1)).toBe(false);
    expect(result?.get(2)).toMatchObject({
      quoted: true,
      epigraph: true,
      styles: [{ start: 3, end: 4, style: "cite" }],
      rubies: [{ start: 4, end: 5, text: "shui" }],
    });
    for (let i = 4; i <= 8; i++) expect(result?.get(i)?.caption).toBe(true);
    expect(result?.get(9)?.quoted).toBe(true);
  });

  it("keeps numbered chapter links out of the footnote channel", () => {
    for (const label of ["1", "⑨", "〔2〕"]) {
      const note = { id: "ref", label, body: "合成注释" };
      expect(isNoteMarker(note)).toBe(true);
      const link = { ...note, channel: "navigation" as const };
      expect(isNoteMarker(link)).toBe(false);
    }
  });
  it("keeps the legacy two-argument height calculation stable", () => {
    for (const h of [451.5, 702, 810.25, 980])
      for (const line of [24, 31.5, 37.125, 40.21]) {
        const height = pagedHeight(h, line);
        expect(height / line).toBeCloseTo(Math.round(height / line));
        expect(height).toBeLessThanOrEqual(h - 4);
        expect(height).toBe(pagedHeight(h, line));
        expect(height + line).toBeGreaterThan(h - 4);
      }
    expect(pagedHeight(400, NaN)).toBe(400);
  });

  it.each([
    [320, 568, 24],
    [390, 844, 47],
    [844, 390, 12],
    [1024, 768, 24],
    [1440, 900, 0],
  ])("keeps ink inside the stationary %i × %i frame after zoom and rotation", (w, h, top) => {
    const measure = (height: number, font: number) => {
      // The frame has already paid for the safe area, running title and folio.
      const available = height - top - 28 - 26 - 0.5;
      const line = font * 1.625;
      const box = pagedBoxMetrics(available, line, font);
      const { flowHeight, padTop, padBottom } = box;
      expect(padTop).toBeGreaterThanOrEqual(Math.max(4, Math.ceil(font / 4)));
      expect(padBottom).toBeGreaterThanOrEqual(padTop);
      expect(flowHeight).toBeGreaterThan(0);
      expect(flowHeight / line).toBeCloseTo(Math.floor(flowHeight / line));
      const used = flowHeight + padTop + padBottom;
      expect(used).toBeLessThanOrEqual(available);
      expect(used + line).toBeGreaterThan(available);
      expect(pagedHeight(available, line, font)).toBe(flowHeight);
      return box;
    };
    const first = measure(h, 18);
    expect(measure(h, 36).padTop).toBeGreaterThan(first.padTop);
    measure(w, 36);
    expect(measure(h, 18)).toEqual(first);
  });

  it("does not invent space while the frame is hidden or shorter than one line", () => {
    for (const height of [NaN, Infinity, -1, 0, 12, 48, 49]) {
      const { flowHeight, padTop, padBottom } = pagedBoxMetrics(height, 48, 32);
      for (const size of [flowHeight, padTop, padBottom]) expect(size).toBeGreaterThanOrEqual(0);
      const available = Number.isFinite(height) ? Math.max(0, height) : 0;
      expect(flowHeight + padTop + padBottom).toBe(available);
    }
  });
});

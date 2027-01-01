import { describe, expect, it } from "vitest";
import { isNoteMarker, verifiedFootnotes } from "../apps/client/src/reader/InlineNote";
import { alignMarkup, type MarkupNode } from "../apps/client/src/reader/rich-text";
import { pagedHeight } from "../apps/client/src/reader/useReaderLayout";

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
  it("snaps to whole fractional line heights with clearance and stable repeated measurements", () => {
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
});

import { describe, expect, it } from "vitest";
import type { ReaderChapter } from "../apps/client/src/ports/types";
import {
  publisherPresentation,
  publisherMode,
  uniformSemantics,
} from "../apps/client/src/reader/publisherStyles";
import { inlineGroups } from "../apps/client/src/reader/rich-text";

const token = "a".repeat(32);
const url = "http://psreader.localhost/v3/" + token + "/publisher_f0";
function fixture(): ReaderChapter {
  return {
    key: "letters",
    index: 0,
    title: "Letters",
    wordCount: 10,
    html: "",
    paragraphs: ["正文", "信𠮷甲乙", "诗行", "题记"].map((text, index) => ({
      text,
      index,
      id: String(index),
    })),
    publisher: {
      manifest: {
        version: 1,
        fontRefs: ["f0"],
        styles: {
          main: { fontRef: "f0", fallbackFamily: "serif" },
          letter: {
            semanticRole: "letter",
            fallbackFamily: "cursive",
            relativeFontSize: 1.5,
            blockSpacing: { before: 1, after: 2 },
          },
          voice: { fontRef: "f0", fontWeight: 650, relativeFontSize: 1.2, emphasis: "dot" },
          verse: { semanticRole: "verse", whiteSpace: "pre-wrap", writingMode: "vertical-rl" },
          epigraph: { semanticRole: "epigraph", textAlign: "right", fallbackFamily: "monospace" },
        },
      },
      fonts: { f0: url },
      layout: {
        paragraphs: {
          0: { styleId: "main" },
          1: { styleId: "letter", runs: [{ start: 3, end: 4, styleId: "voice" }] },
          2: { styleId: "verse", breaks: [1] },
          3: { styleId: "epigraph" },
        },
      },
    },
  };
}
describe("publisher presentation", () => {
  it("keeps font identity scoped to a window and restores special blocks and inline runs", () => {
    const ch = fixture();
    const shown = publisherPresentation(ch, "preserve")!;
    expect(shown.fonts).toEqual([{ family: "PSPub_" + token + "_f0", url }]);
    expect(shown.paragraphs.get(0)?.line.fontFamily).toContain(token);
    const letter = shown.paragraphs.get(1)!;
    expect(letter.line.fontFamily).toContain("cursive");
    expect(letter.container.marginBlockEnd).toBe("2em");
    expect(letter.runs[0]?.css).toMatchObject({ textEmphasisStyle: "dot", fontWeight: 650 });
    expect(shown.paragraphs.get(2)?.line.writingMode).toBe("vertical-rl");
    expect(shown.paragraphs.get(3)?.line.fontFamily).toContain("monospace");
    const groups = inlineGroups(
      0,
      5,
      {
        level: 0,
        quoted: true,
        rubies: [{ start: 1, end: 4, text: "字" }],
        styles: [{ start: 3, end: 5, style: "em" }],
      },
      undefined,
      [{ start: 1, end: 3 }],
      letter,
    );
    expect(groups.find((g) => g.ruby)?.pieces.at(-1)).toMatchObject({
      start: 3,
      end: 4,
      styles: ["em"],
      publisher: letter.runs[0],
    });
    expect(
      inlineGroups(0, 2, undefined, undefined, [], shown.paragraphs.get(2))[1]?.pieces[0]
        ?.breakBefore,
    ).toBe(true);
  });
  it("normalizes legacy body mode to smart and keeps structural semantics in uniform mode", () => {
    const ch = fixture();
    const smart = publisherPresentation(ch, "body")!;
    expect(smart.mode).toBe("smart");
    expect(smart.paragraphs.get(0)?.line.fontFamily).toBeUndefined();
    expect(smart.paragraphs.get(1)?.line.fontFamily).toBeUndefined();
    expect(publisherPresentation(ch, "uniform")).toBeNull();
    const structural = uniformSemantics(ch)!;
    expect(structural.get(0)?.special).toBe(false);
    expect(structural.get(2)).toMatchObject({
      special: true,
      breaks: new Set([1]),
      line: {},
      runs: [],
    });
    expect(structural.get(3)?.special).toBe(true);
    const initial = { fontKey: "default", usePublisherStyles: false };
    expect(publisherMode(initial)).toBe("smart");
    expect(publisherMode({ ...initial, usePublisherStyles: true })).toBe("preserve");
    expect(publisherMode({ ...initial, fontKey: "wenkai" })).toBe("smart");
    expect(
      publisherMode({
        ...initial,
        typographyV2: { version: 2, font: { publisherMode: "body" } },
      }),
    ).toBe("smart");
    expect(
      publisherMode({
        ...initial,
        typographyV2: { version: 2, font: { publisherMode: "uniform" } },
      }),
    ).toBe("uniform");
  });
  it("rejects stale ranges, arbitrary properties, external sessions and mismatched font IDs", () => {
    for (const value of [
      "https://invalid.test/f.ttf",
      url + "?cache",
      url.replace("f0", "f1"),
      url.replace("psreader.localhost", "psreader.localhost.evil"),
      "file:///x",
      url + '");body{color:red}',
    ]) {
      const ch = fixture();
      ch.publisher!.fonts.f0 = value;
      const shown = publisherPresentation(ch, "preserve")!;
      expect(shown.fonts).toEqual([]);
      expect(shown.paragraphs.get(0)?.line.fontFamily).toBe("var(--font-body-serif)");
    }
    const damaged = fixture();
    damaged.publisher!.layout.paragraphs[1]!.runs![0]!.start = 2;
    const partial = publisherPresentation(damaged, "preserve");
    expect(partial).not.toBeNull();
    expect(partial?.paragraphs.get(1)?.runs).toEqual([]);
    const raw = fixture();
    Object.assign(raw.publisher!.manifest.styles.main!, { position: "fixed" });
    expect(publisherPresentation(raw, "preserve")).toBeNull();
  });
  it("restricts positioned elements to validated logical pages", () => {
    const ch = fixture();
    ch.publisher!.layout.paragraphs[1]!.box = { x: 100, y: 200, width: 1200, height: 900 };
    expect(
      publisherPresentation(ch, "preserve")?.paragraphs.get(1)?.container.position,
    ).toBeUndefined();
    ch.publisher!.layout.canvas = { width: 800, height: 1000 };
    expect(publisherPresentation(ch, "preserve")?.paragraphs.get(1)?.container).toMatchObject({
      position: "absolute",
      left: 100,
      top: 200,
      width: 700,
      height: 800,
    });
  });
});

it("positions a fixed container once and leaves all child paragraphs in normal flow", () => {
  const ch = fixture();
  const layout = ch.publisher!.layout;
  layout.canvas = { width: 720, height: 960 };
  const box = { x: 30, y: 55, width: 540 };
  layout.fixedFlow = { canvas: layout.canvas, containers: [{ start: 0, endExclusive: 4, box }] };
  for (const row of Object.values(layout.paragraphs)) row.box = box;
  const shown = publisherPresentation(ch, "preserve")!;
  expect(shown.containers).toEqual([
    { start: 0, endExclusive: 4, style: { left: 30, top: 55, width: 540 } },
  ]);
  for (const row of shown.paragraphs.values()) expect(row.container.position).toBeUndefined();
});
it("applies explicit fields to paragraphs and runs while retaining publisher emphasis", () => {
  const shown = publisherPresentation(fixture(), "preserve", {
    version: 2,
    font: { size: 18 },
    layout: { writingDirection: "horizontal" },
    paragraph: { textAlign: "left", firstLineIndent: 1, letterSpacing: 0.1 },
  })!;
  const letter = shown.paragraphs.get(1)!;
  expect(letter.line.fontSize).toBeUndefined();
  expect(letter.runs[0]?.css.fontSize).toBeUndefined();
  expect(letter.runs[0]?.css.textEmphasisStyle).toBe("dot");
  expect(shown.paragraphs.get(2)?.line.writingMode).toBeUndefined();
  expect(shown.paragraphs.get(3)?.line).toMatchObject({
    textAlign: "left",
    textIndent: "var(--type-indent)",
    letterSpacing: "var(--type-letter)",
  });
});

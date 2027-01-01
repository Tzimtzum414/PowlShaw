import { describe, expect, it, vi, afterEach } from "vitest";
import type { PublisherChapter, PublisherStyle, TypographyOverride } from "@powlshaw/contracts";
import { isGraphemeRange } from "@powlshaw/reader-core";
import type { ReaderChapter, ReaderTypographyPrefs } from "../apps/client/src/ports/types";
import {
  bookFields,
  publisherEdits,
  resetReaderTypography,
  storedTypography,
} from "../apps/client/src/lib/typography";
import { applyBookTypographyPatch } from "../apps/client/src/lib/bookTypography";
import { publisherMode, publisherPresentation } from "../apps/client/src/reader/publisherStyles";
import { resolveChapterTypography } from "../apps/client/src/reader/typographyResolver";
import { resolveChapterTitleDisplay } from "../apps/client/src/reader/chapterTitle";
import { splitScriptEmphasis } from "../apps/client/src/reader/scriptEmphasis";
import { alignMarkup, type MarkupNode } from "../apps/client/src/reader/rich-text";
import { paragraphMap, verifiedSpans } from "../apps/client/src/reader/mark-ranges";
import { readSelection } from "../apps/client/src/reader/ReaderSelection";

vi.mock("@/components/primitives", () => ({}));
vi.mock("@/ports/client-port", () => ({}));
vi.mock("@/lib/v3-tokens", () => import("../apps/client/src/lib/v3-tokens"));

vi.mock("@/reader/mark-ranges", () => import("../apps/client/src/reader/mark-ranges"));

function chapter(
  lines: string[],
  styles: PublisherStyle[] = [],
): ReaderChapter & { publisher: PublisherChapter } {
  return {
    index: 1,
    key: "c",
    title: "第一章",
    wordCount: 32,
    html: "",
    paragraphs: lines.map((text, index) => ({ index, id: String(index), text })),
    publisher: {
      manifest: {
        version: 2,
        fontRefs: [],
        styles: Object.fromEntries(styles.map((s, i) => ["s" + i, s])),
      },
      fonts: {},
      layout: {
        paragraphs: Object.fromEntries(
          lines.map((_, i) => [i, styles[i] ? { styleId: "s" + i } : {}]),
        ),
      },
    },
  };
}
const edits: TypographyOverride = {
  version: 2,
  font: { size: 24, weight: 550 },
  paragraph: { textAlign: "justify", firstLineIndent: 2, lineHeight: 2 },
};
function tag(name: string, children: (MarkupNode | string)[], classes = ""): MarkupNode {
  return {
    nodeName: name,
    nodeType: 1,
    nodeValue: null,
    getAttribute: (key) => (key === "class" ? classes : null),
    childNodes: children.map((c) =>
      typeof c === "string" ? { nodeType: 3, nodeValue: c, nodeName: "#text", childNodes: [] } : c,
    ),
  };
}

describe("v3.9 排版偏好", () => {
  it("normalizes legacy switches and the old mode at read, edit and render boundaries", () => {
    for (const fontFamily of ["default", "wenkai", undefined]) {
      expect(
        bookFields({ ...(fontFamily && { fontFamily }), usePublisherStyles: false }).font
          ?.publisherMode,
      ).toBe("smart");
      expect(
        bookFields({ ...(fontFamily && { fontFamily }), usePublisherStyles: true }).font
          ?.publisherMode,
      ).toBe("preserve");
    }
    const typographyV2: TypographyOverride = { version: 2, font: { publisherMode: "body" } };
    expect(publisherMode({ typographyV2, fontKey: "default", usePublisherStyles: true })).toBe(
      "smart",
    );
    expect(
      applyBookTypographyPatch(null, { typographyV2 })?.typographyV2?.font?.publisherMode,
    ).toBe("smart");
    const c = chapter(["正文"], [{ fallbackFamily: "kaiti", relativeFontSize: 1.9 }]);
    expect(publisherPresentation(c, "body")).toEqual(publisherPresentation(c, "smart"));
  });
  it("removes fields and v1 mirrors instead of persisting default values", () => {
    const fields = ["size", "weight", "lineHeight", "firstLineIndent", "textAlign"] as const;
    const typographyV2: TypographyOverride = {
      ...edits,
      font: { ...edits.font, publisherMode: "preserve" },
    };
    const global = {
      fontSizePx: 24,
      lineHeight: 2,
      typographyV2,
      fontKey: "default",
      usePublisherStyles: true,
    } as ReaderTypographyPrefs;
    const next = storedTypography({ ...global, ...resetReaderTypography(global, fields) });
    const sparse = { version: 2, font: { publisherMode: "preserve" } };
    expect(next.typographyV2).toEqual(sparse);
    expect(publisherEdits(next)).toEqual(sparse);
    expect(
      applyBookTypographyPatch(
        { typographyV2, fontSizePx: 24, lineHeight: 2 },
        { resetFields: fields },
      ),
    ).toEqual({ typographyV2: sparse });
    const authored = {
      relativeFontSize: 1.2,
      relativeLineHeight: 1.6,
      textIndent: 0.5,
      fontWeight: 650,
    };
    expect(
      resolveChapterTypography(
        chapter(["正文"], [authored]),
        "preserve",
        publisherEdits(next),
      ).paragraphs.get(0)?.line,
    ).toMatchObject({ fontSize: "1.2em", lineHeight: 1.6, textIndent: "0.5em", fontWeight: 650 });
  });
});

describe("章名来源和行内语义", () => {
  const c = chapter(["山 上 亮起了灯。", "小节"]);
  const meta = { source: "toc", navigationTitle: "独立章名", display: "synthetic_toc" } as const;
  it("honors explicit decisions and renders a real heading in place", () => {
    const real = {
      ...c,
      titleMetadata: {
        ...meta,
        display: "existing_heading",
        headingParagraphIndex: 1,
        headingLevel: 4,
      } as const,
    };
    expect(resolveChapterTitleDisplay(real, "书名")).toEqual({
      display: "existing_heading",
      headingParagraphIndex: 1,
      headingLevel: 4,
    });
    expect(resolveChapterTypography(real, "smart").paragraphs.get(1)?.headingLevel).toBe(4);
    expect(
      resolveChapterTitleDisplay({ ...c, titleMetadata: { ...meta, display: "none" } }, "书名")
        .display,
    ).toBe("none");
    expect(resolveChapterTitleDisplay({ ...c, titleMetadata: meta }, "书名")).toEqual({
      display: "synthetic_toc",
      title: "独立章名",
    });
    expect(resolveChapterTitleDisplay(c, "书名").display).toBe("synthetic_toc");
  });
  it.each([
    "山上亮…",
    "山上亮...",
    "山上亮起了灯",
    "山上亮起了灯。第一节",
    "chapter01.xhtml",
    "a.HTML#s",
    "书名",
  ])("suppresses %s", (title) => {
    expect(resolveChapterTitleDisplay({ ...c, title }, "书名").display).toBe("none");
  });
  it("never synthesizes for spoilers, repeated TOC, fixed or image-only pages", () => {
    const fixed = chapter(["正文"]);
    fixed.publisher.layout.presentation = "fixed";
    for (const item of [
      fixed,
      chapter([""]),
      chapter(["[黑幕]秘密"]),
      chapter(["独立 章名！"]),
      { ...c, paragraphs: [{ ...c.paragraphs[0]!, hasHeimu: true }] },
    ])
      expect(resolveChapterTitleDisplay({ ...item, titleMetadata: meta }, "书名").display).toBe(
        "none",
      );
    const first = chapter(["标题"], [{ semanticRole: "heading", headingLevel: 3 }]);
    expect(resolveChapterTitleDisplay(first, "书名")).toMatchObject({
      display: "existing_heading",
      headingLevel: 3,
    });
  });
  it("does not promote inline classes or demote an entire heading level", () => {
    const book = chapter(["小标题", "他说，走吧。", "甲乙丙丁"]);
    const rich = alignMarkup(
      tag("body", [
        tag("h5", ["小标题"]),
        tag("h5", ["他说，走吧。"]),
        tag("p", [
          tag(
            "span",
            [tag("em", ["甲"]), tag("i", ["乙"]), tag("cite", ["丙"]), tag("dfn", ["丁"])],
            "quote caption epigraph",
          ),
        ]),
      ]),
      book.paragraphs,
    )!;
    expect(rich.get(0)?.level).toBe(5);
    expect(rich.has(1)).toBe(false);
    expect(rich.get(2)).toMatchObject({ quoted: false, caption: false, epigraph: false });
    expect(rich.get(2)?.styles.map((s) => s.style)).toEqual(["em", "i", "cite", "dfn"]);
    const { publisher, ...old } = book;
    expect(resolveChapterTitleDisplay(old, "书名", rich)).toMatchObject({
      display: "existing_heading",
      headingLevel: 5,
    });
    publisher.layout.paragraphs[1] = { role: "heading", headingLevel: 5 };
    expect(
      resolveChapterTypography(book, "smart", undefined, rich).paragraphs.get(1)?.headingLevel,
    ).toBe(5);
  });
  it("preserves every UTF-16 unit and cluster while isolating Western italics", () => {
    const text =
      "《童年》Detstvo i Otrochestvo É e\u0301 Ελληνικά Привет 3，65、1859 年 カナ 한글 𠮷👩🏽‍🔬";
    for (const voice of ["i", "em", "cite", "dfn", "italic"] as const) {
      const spans = splitScriptEmphasis(text, voice);
      expect(spans.map((s) => s.text).join("")).toBe(text);
      for (const span of spans) {
        expect(isGraphemeRange(text, span.start, span.end)).toBe(true);
        expect(text.slice(span.start, span.end)).toBe(span.text);
      }
      expect(spans.filter((s) => s.kind === "latin-italic").map((s) => s.text)).toEqual([
        "Detstvo i Otrochestvo É e\u0301 Ελληνικά Привет",
      ]);
      expect(spans.find((s) => s.text.includes("童"))?.kind).toBe(
        voice === "em" ? "cjk-emphasis" : "upright",
      );
    }
  });
});

describe("三模式、版面与分组", () => {
  it.each([
    "——作者",
    "海因里希……《论隐秘哲学》3, 65",
    "雷蒙德·斯穆里安《公元前五千年》1.3.8.",
    "1859 年",
    "佚名",
  ])("joins epigraph and attribution %s", (name) => {
    const c = chapter(
      ["题词", "下一行", name, "正文"],
      [{}, {}, name === "佚名" ? { textAlign: "right" } : {}],
    );
    c.publisher.layout.groups = [{ id: "ep", kind: "epigraph", start: 0, endExclusive: 2 }];
    const result = resolveChapterTypography(c, "smart", edits);
    expect(result.groups).toMatchObject([{ start: 0, endExclusive: 3, id: "ep", rule: "none" }]);
    expect(result.paragraphs.get(2)).toMatchObject({
      groupId: "ep",
      role: "attribution",
      line: { textAlign: "right", textIndent: "0em" },
    });
    expect(result.paragraphs.get(3)?.groupId).toBeUndefined();
    for (const block of result.paragraphs.values())
      expect(block.container.borderInlineStart).toBeUndefined();
  });
  it("allows one rule on an embedded quote only", () => {
    const q = { semanticRole: "quote", relativeFontSize: 2, fallbackFamily: "kaiti" } as const;
    const c = chapter(["前言", "引文一", "引文二", "——作者", "后文"], [{}, q, q]);
    const smart = resolveChapterTypography(c, "smart", edits);
    expect(smart.groups).toMatchObject([{ rule: "subtle", start: 1, endExclusive: 4 }]);
    expect(smart.paragraphs.get(1)?.line).toEqual({ textIndent: "0em" });
    for (const mode of ["preserve", "uniform"] as const)
      expect(resolveChapterTypography(c, mode).groups[0]?.rule).toBe("none");
    expect(
      resolveChapterTypography(chapter(["一", "二", "三"], [q, q, q]), "smart").groups[0]?.rule,
    ).toBe("none");
    expect(
      resolveChapterTypography(chapter(["一", "二", "正文"], [q, q]), "smart").groups[0]?.rule,
    ).toBe("none");
  });
  it("retains basic structure and alignment without publisher decoration", () => {
    const styles: PublisherStyle[] = [
      "verse",
      "stanza",
      "letter",
      "closing",
      "table",
      "table",
      "list_item",
      "list_item",
      "caption",
      "date",
      "toc",
      "copyright",
      "title_page",
      "separator",
      "monologue",
      "salutation",
      "dedication",
    ].map((role) => ({
      semanticRole: role as NonNullable<PublisherStyle["semanticRole"]>,
      fallbackFamily: "kaiti",
      borderLeft: { width: 3, style: "dotted" },
    }));
    styles.push({ textAlign: "right" }, { textAlign: "center" });
    const c = chapter(
      styles.map((_, i) => String(i) + "正文"),
      styles,
    );
    c.publisher.layout.paragraphs[0]!.breaks = [1];
    for (const mode of ["smart", "uniform"] as const) {
      const result = resolveChapterTypography(c, mode, edits);
      expect(result.groups.slice(0, 4).map((g) => g.kind)).toEqual([
        "verse",
        "letter",
        "table",
        "list",
      ]);
      expect(result.groups.every((g) => g.rule === "none")).toBe(true);
      expect(result.paragraphs.get(0)?.breaks.has(1)).toBe(true);
      for (const block of result.paragraphs.values()) {
        expect(block.line.textIndent).toBe("0em");
        expect(block.line.fontFamily).toBeUndefined();
        expect(block.container.borderLeft).toBeUndefined();
      }
      expect(result.paragraphs.get(8)?.line.textAlign).toBe("center");
      expect(result.paragraphs.get(9)?.line.textAlign).toBe("right");
      expect(result.paragraphs.get(17)?.line.textAlign).toBe("right");
      expect(result.paragraphs.get(18)?.line.textAlign).toBe("center");
    }
  });

  it("restores only unedited dimensions, including group boxes", () => {
    const side = { width: 2, style: "solid" } as const;
    const c = chapter(
      ["正文", "字体"],
      [
        {
          fallbackFamily: "fangsong",
          relativeFontSize: 1.3,
          relativeLineHeight: 1.4,
          textAlign: "center",
          marginLeft: 1,
          marginRight: 2,
          marginLeftPercent: 8,
          marginRightPercent: 7,
          textIndentPercent: -5,
          paddingTop: 1,
          paddingRight: 2,
          paddingBottom: 3,
          paddingLeft: 4,
          borderTop: side,
          borderRight: side,
          borderBottom: side,
          borderLeft: side,
          wordSpacing: 0.2,
          textDecoration: "underline",
          verticalAlign: "middle",
          listStyleType: "decimal",
          breakBefore: "page",
          breakAfter: "column",
          breakInside: "avoid",
        },
        { fallbackFamily: "kaiti" },
      ],
    );
    c.publisher.manifest.styles.g = { marginLeft: 1, marginRight: 2 };
    c.publisher.layout.groups = [
      { id: "g", kind: "letter", start: 0, endExclusive: 2, styleId: "g" },
    ];
    const result = resolveChapterTypography(c, "preserve");
    expect(result.groups[0]?.style).toMatchObject({ marginLeft: "1em", marginRight: "2em" });
    expect(result.paragraphs.get(0)?.container).toMatchObject({
      marginLeft: "8%",
      marginRight: "7%",
      paddingTop: "1em",
      paddingRight: "2em",
      paddingBottom: "3em",
      paddingLeft: "4em",
      borderLeft: "2px solid currentColor",
      borderTop: "2px solid currentColor",
      borderRight: "2px solid currentColor",
      borderBottom: "2px solid currentColor",
      breakBefore: "page",
      breakAfter: "column",
      breakInside: "avoid",
      listStyleType: "decimal",
    });
    expect(result.paragraphs.get(0)?.line).toMatchObject({
      textIndent: "-5%",
      textAlign: "center",
      fontFamily: expect.stringContaining("Zhuque Fangsong"),
      lineHeight: 1.4,
      wordSpacing: "0.2em",
      textDecoration: "underline",
      verticalAlign: "middle",
    });
    expect(result.paragraphs.get(1)?.line.fontFamily).toContain("LXGW WenKai");
    expect(result.usesPublisherBaseFont).toBe(true);
    const custom = resolveChapterTypography(c, "preserve", {
      version: 2,
      font: { family: "wenkai" },
      paragraph: { wordSpacing: 0 },
    });
    expect(custom.usesPublisherBaseFont).toBe(false);
    expect(custom.paragraphs.get(0)?.line.fontFamily).toBeUndefined();
    expect(custom.paragraphs.get(0)?.line).toMatchObject({
      fontSize: "1.3em",
      lineHeight: 1.4,
      wordSpacing: "var(--type-word)",
    });
  });
  it("protects both kinds of fixed presentation in all three modes", () => {
    const c = chapter(
      ["正文"],
      [{ relativeFontSize: 1.6, textAlign: "right", textIndent: 0.75, relativeLineHeight: 1.5 }],
    );
    c.publisher.layout.presentation = "fixed";
    for (const mode of ["preserve", "smart", "uniform"] as const) {
      const result = resolveChapterTypography(c, mode, edits);
      expect(result.fixed).toBe(true);
      expect(result.paragraphs.get(0)?.line).toMatchObject({
        fontSize: "1.6em",
        textAlign: "right",
        textIndent: "0.75em",
        lineHeight: 1.5,
      });
    }
    delete c.publisher.layout.presentation;
    c.publisher.layout.canvas = { width: 600, height: 800 };
    c.publisher.layout.paragraphs[0]!.box = { x: 90, y: 125, width: 530 };
    expect(resolveChapterTypography(c, "uniform", edits).paragraphs.get(0)).toMatchObject({
      container: { position: "absolute", left: 90, top: 125, width: 510 },
      line: { fontSize: "1.6em" },
    });
  });
  it("uses six heading sizes, narrowing only large type, without repeating the multiplier", () => {
    const c = chapter(
      Array(6).fill("标题"),
      Array.from({ length: 6 }, (_, i) => ({
        semanticRole: "heading",
        headingLevel: i + 1,
        relativeFontSize: 2,
      })),
    );
    c.publisher.layout.paragraphs[0]!.runs = [
      { start: 0, end: 2, styleId: "s0", semantic: "strong" },
    ];
    for (const mode of ["smart", "uniform"] as const) {
      const result = resolveChapterTypography(c, mode);
      expect([...result.paragraphs.values()].map((p) => p.line.fontSize)).toEqual([
        "1.38em",
        "1.24em",
        "1.14em",
        "1.06em",
        "1.02em",
        "1em",
      ]);
      expect(result.paragraphs.get(0)?.runs[0]?.css.fontSize).toBeUndefined();
      expect(
        parseFloat(
          String(
            resolveChapterTypography(c, mode, { version: 2, font: { size: 32 } }).paragraphs.get(0)
              ?.line.fontSize,
          ),
        ),
      ).toBeLessThan(1.38);
    }
  });
  it("skips malformed, stale and split-cluster runs while retaining ruby and good neighbors", () => {
    const c = chapter(
      ["𠮷e\u0301山Abc3，65", "仍有效"],
      [{ semanticRole: "ruby", ruby: "over" }, { fallbackFamily: "kaiti" }],
    );
    c.publisher.manifest.styles.i = { fontStyle: "italic" };
    c.publisher.layout.paragraphs[0]!.runs = [
      { start: -1, end: 1, styleId: "i" },
      { start: 1, end: 2, styleId: "i" },
      { start: 2, end: 3, styleId: "i" },
      { start: 0, end: 2, styleId: "missing" },
      { start: 4, end: 12, styleId: "i", semantic: "em" },
    ];
    for (const mode of ["smart", "uniform", "preserve"] as const) {
      const result = resolveChapterTypography(c, mode);
      expect(result.invalidPublisher).toBe(false);
      expect(result.paragraphs.get(0)?.line.fontSize).toBeUndefined();
      expect(result.paragraphs.get(0)?.runs.map((r) => [r.start, r.end, r.css.fontStyle])).toEqual([
        [4, 5, "normal"],
        [5, 8, "italic"],
        [8, 12, "normal"],
      ]);
      expect(result.paragraphs.has(1)).toBe(true);
    }
  });
});

// A tiny DOM adapter keeps this suite runnable in the repository's Node pool.
// The Range supplies document-order intersections independently of drag direction.
afterEach(() => vi.unstubAllGlobals());
describe("跨容器正文选区", () => {
  function fixture() {
    const c = chapter(["前𠮷", "引文", "e\u0301", "表格", "——作者", "末尾"]);
    const elements = c.paragraphs.map((p) => {
      const text = { nodeType: 3, nodeValue: p.text, length: p.text.length };
      const skip = {
        nodeType: 1,
        matches: () => true,
        contains: () => false,
        childNodes: [{ nodeType: 3, nodeValue: "译文", length: 2 }],
      };
      const source = {
        nodeType: 1,
        childNodes: [skip, text],
        dataset: { paraIndex: String(p.index) },
        parentElement: {},
        flow: null as object | null,
        hidden: false,
        copy: false,
        matches: () => false,
        contains: (node: unknown) => node === text,
        closest: (selector: string): unknown =>
          selector === ".publisher-flow"
            ? source.flow
            : (selector.includes("data-revealed") && source.hidden) ||
                (selector.includes("data-ps-skip") && source.copy)
              ? {}
              : null,
      };
      return source;
    });
    const copy = { ...elements[0]!, closest: () => ({}) };
    const root = {
      nodeType: 1,
      contains: () => true,
      closest: () => null,
      querySelector: () => null,
      querySelectorAll: () => [elements[0], copy, ...elements.slice(1)],
    };
    const range = {
      commonAncestorContainer: root,
      startContainer: elements[0]!.childNodes[1] as unknown,
      startOffset: 2,
      endContainer: elements.at(-1)!.childNodes[1] as unknown,
      endOffset: 1,
      intersectsNode: () => true,
      cloneRange: () => range,
    };
    const selection = {
      rangeCount: 1,
      isCollapsed: false,
      getRangeAt: () => range,
      get focusNode() {
        return range.startContainer;
      },
      get focusOffset() {
        return range.startOffset;
      },
      toString: () => "译文注音翻页副本",
    };
    vi.stubGlobal("window", { getSelection: () => selection });
    return {
      c,
      range,
      elements,
      root,
      read: () => readSelection(root as unknown as HTMLElement, c, []),
    };
  }
  it("round trips a reverse drag across paragraphs, groups, table cells and signature", () => {
    const { read, c } = fixture();
    const selected = read()!;
    expect(selected.exact).toBe("𠮷\n引文\ne\u0301\n表格\n——作者\n末");
    expect(selected.dockAnchor).toMatchObject({ backward: true });
    expect(selected.excerptText).toBeUndefined();
    expect(selected.spans).toHaveLength(6);
    expect(
      verifiedSpans({ ...selected, spans: selected.spans! }, paragraphMap(c.paragraphs)),
    ).toHaveLength(6);
    expect(
      verifiedSpans(
        { ...selected, spans: selected.spans!, exact: "不匹配" },
        paragraphMap(c.paragraphs),
      ),
    ).toBeNull();
  });
  it("accepts element boundary gaps, rejects stale text and concealed sources", () => {
    const { range, elements, root, read } = fixture();
    range.startContainer = root;
    range.endContainer = root;
    range.startOffset = 0;
    range.endOffset = 6;
    expect(read()?.exact).toBe("前𠮷\n引文\ne\u0301\n表格\n——作者\n末尾");
    elements[2]!.hidden = true;
    expect(read()).toBeNull();
    elements[2]!.hidden = false;
    Object.assign(elements[2]!.childNodes[1]!, { nodeValue: "过期" });
    expect(read()).toBeNull();
  });
  it("allows one fixed flow and disables annotations across independent boxes", () => {
    const { elements, read } = fixture();
    const flow = {};
    for (const element of elements) element.flow = flow;
    expect(read()?.excerptOnly).toBeUndefined();
    elements.at(-1)!.flow = {};
    expect(read()?.excerptOnly).toBe(true);
  });
});

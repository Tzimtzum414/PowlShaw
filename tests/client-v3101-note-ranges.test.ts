import { createRequire } from "node:module";
import {
  readerAnnotationBodySchema,
  type ReaderAnnotationBody,
  type ReaderAnnotationRef,
  type ReaderCatalog,
  type ReaderDefinitionLocation,
  type ReaderDefinitionRange,
} from "@powlshaw/contracts";
import { describe, expect, it, vi } from "vitest";
import type { ReaderChapter } from "../apps/client/src/ports/types";
import {
  chapterDefinitionRanges,
  collectDefinitionHideRanges,
  isUtf16Boundary,
  type DefinitionRangeInput,
} from "../apps/client/src/reader/definitionRanges";
import { isNoteMarker } from "../apps/client/src/reader/InlineNote";
import {
  formatNoteHeading,
  isNextNoteBoundary,
  leadingNoteMarker,
  parseNoteMarker,
} from "../apps/client/src/reader/noteMarkerLexicon";
import { ReaderCanvas } from "../apps/client/src/reader/ReaderCanvas";

const client = createRequire(new URL("../apps/client/package.json", import.meta.url));
const { createElement } = client("react");
const { renderToStaticMarkup } = client("react-dom/server");

const owner = { chapterKey: "ceremony", chapterIndex: 2 };
const generation = 7;
const printed = "① 古代祭神、祭祖时穿的白衣。";
const prose = ["因为睡眠不足的缘故……", "来宾们敬献玉串过后……"];
const location: ReaderDefinitionLocation = {
  ...owner,
  startParagraphIndex: 1,
  endParagraphIndex: 1,
  startUtf16: 0,
  endUtf16: printed.length,
};
const exact: ReaderDefinitionRange = {
  ...location,
  evidence: "explicit_container",
  hideEligible: true,
};
const reference: ReaderAnnotationRef = {
  channel: "annotation",
  kind: "endnote",
  id: "ref-1",
  definitionId: "white",
  anchor: { type: "text", label: "①", startUtf16: 2, endUtf16: 3 },
  semanticGeneration: generation,
};
const definition = {
  id: reference.definitionId,
  kind: "endnote",
  body: printed.slice(2),
  semanticVersion: 4,
  semanticGeneration: generation,
  ownerChapterKey: owner.chapterKey,
  trustedMarker: "①",
  resolution: "confirmed",
  completeness: "complete",
} satisfies ReaderAnnotationBody;

function chapter(note: ReaderAnnotationBody, lines = [printed, ...prose]): ReaderChapter {
  return {
    index: owner.chapterIndex,
    key: owner.chapterKey,
    title: "仪式",
    html: "",
    wordCount: 50,
    contentVersion: 5,
    semanticGeneration: generation,
    paragraphs: [
      { id: "source", index: 0, text: "白衣①", inlineRefs: [reference] },
      ...lines.map((text, i) => ({ id: "line-" + i, index: i + 1, text })),
    ],
    annotationBodies: { [note.id]: note },
  };
}

// Only compare source paragraphs. A duplicate in a dialog or an endnote row cannot
// compensate for a missing line, a changed index or a reordered paragraph.
function renderSource(
  section: ReaderChapter,
  logicalToc?: ReaderCatalog,
  chapters: readonly ReaderChapter[] = [section],
) {
  const html: string = renderToStaticMarkup(
    createElement(ReaderCanvas, {
      chapter: section,
      ordinal: 0,
      reader: {
        chapters,
        logicalToc,
        book: { id: "book", title: "仪式" },
        marks: [],
        prefs: {
          fontSizePx: 18,
          lineHeight: 1.8,
          marginPreset: "standard",
          pageTurnMode: "scroll",
        },
      },
      display: { chrome: {}, smartGlyph: {}, folioMode: "off" },
      position: { chapterIndex: section.index },
      viewport: { current: null },
      activeFont: { key: "default", cssFamily: "serif", opticalScale: 1 },
      onNavigateInternal: vi.fn(),
    }),
  );
  const rows = [];
  for (const [line] of html.matchAll(/<(p|h[1-6])\b[^>]*>[\s\S]*?<\/\1>/gu)) {
    const index = /data-para-index="(\d+)"/u.exec(line)?.[1];
    if (index && index !== "0") rows.push([Number(index), line.replace(/<[^>]*>/gu, "")]);
  }
  return { html, rows };
}

describe("printed definitions and their neighbouring source paragraphs", () => {
  it.each([
    { kind: "section", role: "section", titleSource: "nav" },
    { kind: "auxiliary", role: "continuation", titleSource: "page_role" },
    { kind: "auxiliary", role: "page", titleSource: "continuation" },
  ] as const)("puts a folded $role ($titleSource) only at its parent's last file", (child) => {
    const opening = chapter({ ...definition, ownerNodeId: "child" });
    const last: ReaderChapter = {
      ...opening,
      key: "last",
      index: 3,
      paragraphs: [{ id: "last-p", index: 0, text: "章末。" }],
      annotationBodies: {},
    };
    const parent = {
      id: "parent",
      parentId: null,
      order: 0,
      depth: 0,
      kind: "chapter",
      title: "仪式",
      titleSource: "nav",
      target: owner,
      countAsChapter: true,
      defaultCollapsed: true,
    } as const;
    const catalog: ReaderCatalog = {
      version: 1,
      generation: 2,
      chapterCount: 1,
      nodes: [
        parent,
        {
          ...parent,
          id: "child",
          parentId: parent.id,
          depth: 1,
          order: 1,
          ...child,
          title: "一",
          countAsChapter: false,
          target: { chapterKey: last.key, chapterIndex: last.index },
        },
      ],
    };
    const files = [opening, last];
    expect(renderSource(opening, catalog, files).html).not.toContain("章末注释");
    expect(renderSource(last, catalog, files).html).toContain("章末注释（1）");
    const foreign = chapter({ ...definition, ownerNodeId: "next-chapter" });
    expect(renderSource(last, catalog, [foreign, last]).html).not.toContain("章末注释");
    // A section may start in the parent file and extend over a page break.
    // An exclusive stop at the next file's start must not include that file.
    const spanning: ReaderCatalog = {
      ...catalog,
      nodes: [
        parent,
        {
          ...catalog.nodes[1]!,
          target: { ...owner, paragraphIndex: 1 },
          endTarget: { chapterKey: "after", chapterIndex: 4, paragraphIndex: 0 },
        },
      ],
    };
    expect(renderSource(opening, spanning, files).html).not.toContain("章末注释");
    expect(renderSource(last, spanning, files).html).toContain("章末注释（1）");
  });

  const tail = [
    [2, prose[0]],
    [3, prose[1]],
  ];
  const point = { ...location, endUtf16: 0 };
  // An older extraction may itself contain the following paragraphs. Its text
  // and paragraph count must never be used to infer a missing endpoint.
  const overlong = [printed, ...prose].join("\n\n");
  const unverified: [string, ReaderAnnotationBody][] = [
    ["missing coordinates", { ...definition, body: overlong }],
    ["start only", { ...definition, body: overlong, definitionLocation: point }],
    ["matching V3 location", { ...definition, semanticVersion: 3, definitionLocation: location }],
    ["location without eligibility", { ...definition, definitionLocation: location }],
    ["ineligible range", { ...definition, definitionRanges: [{ ...exact, hideEligible: false }] }],
    ["no verification flag", { ...definition, definitionRanges: [exact] }],
    [
      "failed verification",
      { ...definition, definitionRanges: [exact], definitionRangeVerified: false },
    ],
  ];

  it.each(unverified)("retains all three lines with %s", (_, note) => {
    const section = chapter(note);
    expect(chapterDefinitionRanges(section, [note]).size).toBe(0);
    expect(renderSource(section).rows).toEqual([[1, printed], ...tail]);
  });

  it("removes just the verified printed line without renumbering the following prose", () => {
    const note = { ...definition, definitionRanges: [exact], definitionRangeVerified: true };
    const section = chapter(note);
    expect([...chapterDefinitionRanges(section, [note])]).toEqual([
      [1, [{ start: 0, end: printed.length }]],
    ]);
    const { html, rows } = renderSource(section);
    expect(rows).toEqual(tail);
    expect(html).toContain('data-para-index="0"');
    expect(html).toContain("章末注释（1）");
  });

  it("uses independent directory and definition generations for a live chapter", () => {
    const note = { ...definition, definitionRanges: [exact], definitionRangeVerified: true };
    const { html, rows } = renderSource(chapter(note), {
      version: 1,
      generation: 2,
      chapterCount: 1,
      nodes: [
        {
          id: "ceremony-node",
          parentId: null,
          order: 0,
          depth: 0,
          kind: "chapter",
          title: "仪式",
          titleSource: "nav",
          countAsChapter: true,
          target: owner,
          defaultCollapsed: false,
        },
      ],
    });
    expect(html).toContain("章末注释（1）");
    expect(rows).toEqual(tail);
  });

  it("keeps both sides of a mid-paragraph cut, including astral characters and spaces", () => {
    const before = "𠮷说： ";
    const after = " 又接着说。";
    const start = before.length;
    const end = start + printed.length;
    const note = {
      ...definition,
      definitionRanges: [{ ...exact, startUtf16: start, endUtf16: end }],
      definitionRangeVerified: true,
    };
    const section = chapter(note, [before + printed + after, ...prose]);
    expect(chapterDefinitionRanges(section, [note]).get(1)).toEqual([{ start, end }]);
    expect(renderSource(section).rows).toEqual([[1, before + after], ...tail]);
  });

  it("does not promote old semantic data even if a stale producer supplied a positive flag", () => {
    const legacy = readerAnnotationBodySchema.parse({
      ...definition,
      semanticVersion: 3,
      definitionRangeVerified: true,
      definitionRanges: [exact],
    });
    expect(legacy.definitionRanges?.some((range) => range.hideEligible)).toBeFalsy();
    expect(chapterDefinitionRanges(chapter(legacy), [legacy]).size).toBe(0);
  });

  it("keeps a manual spoiler in its original control without copying it into the endnotes", () => {
    const concealed = "幕内文字仅此一处";
    const note = {
      ...definition,
      body: concealed,
      hasHeimu: true,
      definitionRanges: [{ ...exact, endUtf16: concealed.length }],
    };
    const section = chapter(note, [concealed, ...prose]);
    const guarded = {
      ...section,
      paragraphs: section.paragraphs.map((p) => (p.index === 1 ? { ...p, hasHeimu: true } : p)),
    };
    expect(chapterDefinitionRanges(guarded, [note]).size).toBe(0);
    const { html, rows } = renderSource(guarded);
    expect(rows.slice(-2)).toEqual(tail);
    expect(html).toMatch(/class="ps-heimu[^"]*"[^>]*data-revealed="false"/u);
    const outside = html.replace(/<span data-para-index="1">[^<]*<\/span>/u, "");
    expect(outside).not.toContain(concealed);
  });
});

describe("the inline marker and the start of the next printed definition", () => {
  it.each([
    ["①", 1],
    ["[3]", 3],
    ["［３］", 3],
    ["【３】", 3],
    ["〔３〕", 3],
    ["（３）", 3],
    ["³", 3],
    ["㉑", 21],
    ["❸", 3],
    ["注3", 3],
  ] as const)("recognizes %s and stops the preceding definition before it", (label, number) => {
    const next = "　" + label + " 下一条注文。";
    const parsed = parseNoteMarker(label);
    expect(parsed).toMatchObject({ raw: label, number, trustedMarker: label });
    expect(isNoteMarker({ id: "ref", label, body: "" })).toBe(true);
    expect(leadingNoteMarker(next)).toEqual(parsed);
    expect(isNextNoteBoundary(next)).toBe(true);
    expect(formatNoteHeading(parsed)).toBe("注释 [" + number + "]");
  });

  it.each(["1984", "1984年", "[1984]", "x²", "10³", "1. 普通列表", "2、第二项", "①、第一项"])(
    "does not terminate a definition at %s",
    (line) => {
      expect(parseNoteMarker(line)).toBeNull();
      expect(isNextNoteBoundary(line)).toBe(false);
    },
  );

  it("checks the original context before detaching superscripts or list markers", () => {
    expect(parseNoteMarker("²", { before: "x" })).toBeNull();
    expect(parseNoteMarker("³", { before: "10" })).toBeNull();
    expect(isNextNoteBoundary("³ + 1", { inFormula: true })).toBe(false);
    expect(isNextNoteBoundary("（３） 第三项", { inList: true })).toBe(false);
    expect(parseNoteMarker("³", { before: "白衣" })?.number).toBe(3);
    expect(formatNoteHeading(null)).toBe("注释");
    expect(formatNoteHeading("插图 3")).toBe("注释");
  });
});

describe("half-open definition range validation", () => {
  const input: DefinitionRangeInput = {
    ...owner,
    semanticVersion: 4,
    generation,
    currentGeneration: generation,
    paragraphs: ["白衣①", printed, ...prose],
    definitionId: definition.id,
    definitionRanges: [exact],
    resolution: "confirmed",
  };

  it.each([
    { semanticVersion: 3 },
    { semanticVersion: 5 },
    { generation: generation - 1 },
    { resolution: "ambiguous" as const },
    { resolution: "unavailable" as const },
    { chapterKey: "other" },
    { chapterIndex: 3 },
    { definitionRanges: [{ ...exact, endUtf16: 0 }] },
    { definitionRanges: [{ ...exact, endUtf16: printed.length + 1 }] },
    { definitionRanges: [{ ...exact, startUtf16: 0.5 }] },
    { definitionRanges: [{ ...exact, definitionId: "other" }] },
    { definitionRanges: [{ ...exact, hideEligible: false }] },
  ])("rejects unsafe input %j", (patch) => {
    expect(collectDefinitionHideRanges({ ...input, ...patch })).toEqual([]);
  });

  it("refuses either endpoint inside a UTF-16 surrogate pair but accepts both outside", () => {
    const line = "甲𠮷乙";
    const paragraphs = ["", line];
    expect([1, 2, 3].map((offset) => isUtf16Boundary(line, offset))).toEqual([true, false, true]);
    for (const [startUtf16, endUtf16] of [
      [1, 2],
      [2, 3],
    ] as const) {
      const bad = { ...exact, startUtf16, endUtf16 };
      expect(
        collectDefinitionHideRanges({ ...input, paragraphs, definitionRanges: [bad] }),
      ).toEqual([]);
    }
    const good = { ...exact, startUtf16: 1, endUtf16: 3 };
    expect(collectDefinitionHideRanges({ ...input, paragraphs, definitionRanges: [good] })).toEqual(
      [
        {
          definitionId: definition.id,
          startParagraphIndex: 1,
          endParagraphIndex: 1,
          startUtf16: 1,
          endUtf16: 3,
        },
      ],
    );
  });

  it("protects both the contents and delimiters of a literal manual spoiler", () => {
    const line = "前[黑幕]遮住[/黑幕]后";
    for (const [startUtf16, endUtf16] of [
      [0, line.length],
      [5, 7],
      [1, 5],
    ] as const) {
      expect(
        collectDefinitionHideRanges({
          ...input,
          paragraphs: ["", line],
          definitionRanges: [{ ...exact, startUtf16, endUtf16 }],
        }),
      ).toEqual([]);
    }
  });

  it("rejects a whole multi-paragraph cut touching protected prose, even at just one endpoint", () => {
    const protectedRanges = [{ paragraphIndex: 2, startUtf16: 0, endUtf16: prose[0]!.length }];
    const range = { ...exact, endParagraphIndex: 2, endUtf16: 1 };
    expect(
      collectDefinitionHideRanges({ ...input, definitionRanges: [range], protectedRanges }),
    ).toEqual([]);
    expect(collectDefinitionHideRanges({ ...input, protectedRanges })).toHaveLength(1);
  });

  it("deduplicates an identical range but rejects the entire chain of overlapping ranges", () => {
    const cut = (startUtf16: number, endUtf16: number) => ({ ...exact, startUtf16, endUtf16 });
    const other = cut(8, 10);
    expect(
      collectDefinitionHideRanges({
        ...input,
        definitionRanges: [cut(4, 7), other, cut(0, 3), cut(2, 5), other],
      }),
    ).toEqual([
      {
        definitionId: definition.id,
        startParagraphIndex: 1,
        endParagraphIndex: 1,
        startUtf16: 8,
        endUtf16: 10,
      },
    ]);
  });
});

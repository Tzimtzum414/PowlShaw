import { readFileSync } from "node:fs";
import type { ReaderTocNode } from "@powlshaw/contracts";
import { describe, expect, it } from "vitest";
import type { ReaderChapter } from "../apps/client/src/ports/types";
import { readerTitleContextAt } from "../apps/client/src/reader/ReaderHud";
import { resolveChapterTitleDisplay } from "../apps/client/src/reader/chapterTitle";
import { resolveReaderTitle, type ReaderTitleInput } from "../apps/client/src/reader/readerTitles";

const dedication = "我们撰写本书，只献给你们——教义与学识的宠儿。请继续读下去。";
const opening = dedication.slice(0, 24);
const parent: ReaderTocNode = {
  id: "one",
  parentId: null,
  order: 0,
  depth: 0,
  kind: "chapter",
  title: "第一章 凯特尔",
  titleSource: "nav",
  target: { chapterKey: "a", chapterIndex: 0 },
  countAsChapter: true,
  defaultCollapsed: false,
};
const section: ReaderTocNode = {
  ...parent,
  id: "two",
  parentId: parent.id,
  order: 1,
  depth: 1,
  kind: "section",
  title: "二",
  target: { chapterKey: "a", chapterIndex: 0, paragraphIndex: 4 },
  countAsChapter: false,
};

function page(title: string, text = "这里是另一段正文。"): ReaderChapter {
  return {
    index: 1,
    key: "b",
    title,
    html: "",
    wordCount: text.length,
    paragraphs: [{ index: 0, id: "p", text }],
  };
}

const legacy: ReaderChapter = {
  ...page(opening, dedication),
  titleMetadata: {
    source: "opening",
    display: "synthetic_toc",
    navigationTitle: opening,
    independentTitle: opening,
  },
};

describe("reader labels", () => {
  it("ignores a punctuation-free cut of the opening but preserves an explicit nav title", () => {
    const prose = "从那天清晨开始漫长的山路一直延伸到远方的村落直到最后一片屋顶也消失在雾里";
    const title = prose.slice(0, 24);
    const chapter = page(title, prose);
    expect(resolveReaderTitle({ chapter })).toBe("未命名章节 2");
    expect(resolveReaderTitle({ chapter, surface: "body" })).toBe("");
    const node = { ...parent, title, target: { chapterKey: "b", chapterIndex: 1 } };
    expect(resolveReaderTitle({ chapter, node })).toBe(title);
  });

  it.each(["toc", "header", "bookmark", "navigation"] as const)(
    "never promotes an opening on the %s surface, including deferred and legacy records",
    (surface) => {
      const inputs: ReaderTitleInput[] = [
        { chapter: legacy },
        { chapter: { index: 1, title: opening, titleSource: "opening" } },
        { chapter: page(opening) },
        { chapter: page(opening + "...") },
        { chapter: page(opening + "…") },
        { chapter: legacy, node: { ...section, title: opening, titleSource: "opening" } },
      ];
      for (const input of inputs) {
        expect(resolveReaderTitle({ ...input, surface, parentPath: [parent] })).toBe(
          "第一章 凯特尔（续）",
        );
        expect(resolveReaderTitle({ ...input, surface })).not.toContain("我们撰写本书");
      }
    },
  );

  it("gives an orphaned opening a neutral one-based label without inventing a chapter number", () => {
    for (const surface of ["toc", "header", "bookmark", "navigation"] as const) {
      expect(resolveReaderTitle({ chapter: legacy, surface })).toBe("未命名章节 2");
    }
  });

  it("keeps missing titles and orphan continuations neutral, including legacy excerpt data", () => {
    const node = {
      ...section,
      parentId: null,
      titleSource: "continuation",
      title: "续页",
    } as const;
    for (const surface of ["toc", "header", "bookmark", "navigation"] as const) {
      expect(resolveReaderTitle({ chapter: { index: 4 }, surface })).toBe("未命名章节 5");
      expect(resolveReaderTitle({ chapter: page("续页"), surface })).toBe("未命名章节 2");
      expect(resolveReaderTitle({ chapter: page("续页"), parentPath: [parent], surface })).toBe(
        "第一章 凯特尔（续）",
      );
      expect(resolveReaderTitle({ chapter: page(""), node, surface })).toBe("未命名章节 2");
      expect(resolveReaderTitle({ chapter: page(""), node, parentPath: [parent], surface })).toBe(
        "第一章 凯特尔（续）",
      );
    }
    expect(resolveReaderTitle({ chapter: { index: 4 }, surface: "body" })).toBe("");
    expect(resolveReaderTitle({ chapter: page("续页"), surface: "body" })).toBe("");
  });

  it("resolves a real header and note anchor in a shared XHTML without using its stored opening", () => {
    const catalog = {
      version: 1,
      generation: 1,
      chapterCount: 1,
      nodes: [parent, section],
    } as const;
    const chapter = { ...legacy, index: 0, key: "a" };
    const before = readerTitleContextAt(catalog, chapter, 3, 10);
    const at = readerTitleContextAt(catalog, chapter, 4, 0);
    expect(resolveReaderTitle({ chapter, ...before, surface: "header" })).toBe(parent.title);
    expect(resolveReaderTitle({ chapter, ...at, surface: "bookmark" })).toBe("第一章 凯特尔 · 二");
    expect(resolveReaderTitle({ chapter, ...at, surface: "navigation" })).toBe(
      "第一章 凯特尔 · 二",
    );
    expect(resolveChapterTitleDisplay(chapter, "书名", null, at)).toEqual({ display: "none" });
  });

  it("uses a known page role without extracting or changing the dedication", () => {
    const node = {
      ...section,
      role: "dedication",
      title: opening,
      titleSource: "generated",
    } as const;
    expect(resolveReaderTitle({ node, chapter: legacy, surface: "toc" })).toBe("献词");
    expect(legacy.paragraphs[0]?.text).toBe(dedication);
    expect(legacy.titleMetadata?.navigationTitle).toBe(opening);
  });

  it("keeps a short section label in the tree and supplies context elsewhere", () => {
    const context = { node: section, parentPath: [parent] };
    expect(resolveReaderTitle({ ...context, surface: "toc" })).toBe("二");
    for (const surface of ["bookmark", "header", "navigation"] as const) {
      expect(resolveReaderTitle({ ...context, surface })).toBe("第一章 凯特尔 · 二");
    }
    expect(
      resolveReaderTitle({ ...context, node: { ...section, title: "第一章 凯特尔 · 二" } }),
    ).toBe("第一章 凯特尔 · 二");
  });

  it("uses the closest chapter once, skipping containers, intervening sections and file names", () => {
    const node = { ...section, id: "part", titleSource: "continuation", title: "" } as const;
    const parentPath = [
      { ...parent, id: "volume", kind: "volume", title: "卷一" } as const,
      { ...parent, title: "第一章 凯特尔（续）" },
      section,
    ];
    expect(resolveReaderTitle({ node, parentPath })).toBe("第一章 凯特尔（续）");
    expect(resolveReaderTitle({ chapter: page("Text/P2.xhtml#id"), parentPath })).toBe(
      "第一章 凯特尔（续）",
    );
    expect(resolveReaderTitle({ chapter: page("  "), node: parent })).toBe("第一章 凯特尔（续）");
    expect(resolveReaderTitle({ chapter: page("  "), node: parent, surface: "toc" })).toBe(
      parent.title,
    );
  });

  it.each(["[黑幕]隐藏内容[/黑幕]", "［黑幕］隐藏内容", "[黑\u200b幕]隐藏内容"])(
    "masks protected text in %s even when supplied by a catalog node",
    (title) => {
      for (const input of [{ chapter: page(title) }, { node: { ...parent, title } }]) {
        expect(resolveReaderTitle(input)).toBe("[黑幕]");
        expect(resolveReaderTitle({ ...input, surface: "toc" })).toBe("[黑幕]");
        expect(resolveReaderTitle({ ...input, surface: "body" })).toBe("");
      }
    },
  );
});

// These private drawer rows can receive v3 search results and marks. Body excerpts
// remain searchable, but the stored chapterTitle must not be rendered as a label.
describe("legacy drawer labels", () => {
  const drawer = readFileSync(
    new URL("../apps/client/src/reader/ReaderSideDrawers.tsx", import.meta.url),
    "utf8",
  );
  it.each([
    ["search hit", /\{\s*hit\.chapterTitle\s*\}/u],
    ["note group", /\{\s*items\[0\]!?\.chapterTitle\s*\}/u],
    ["saved bookmark", /\{\s*b\.chapterTitle\s*(?:\|\||\?\?|\})/u],
  ] as const)("does not interpolate a raw %s title", (_, unsafeLabel) => {
    expect(unsafeLabel.test(drawer)).toBe(false);
  });
});

describe("printed chapter titles", () => {
  it("suppresses old synthetic openings even after an edit changes the first paragraph", () => {
    const changed = { ...legacy, paragraphs: page("").paragraphs };
    for (const chapter of [legacy, changed]) {
      expect(resolveReaderTitle({ chapter, surface: "body" })).toBe("");
      expect(resolveChapterTitleDisplay(chapter, "书名", null)).toEqual({ display: "none" });
    }
  });

  it("does not print a continuation, a fallback label, an image title or protected text", () => {
    const chapter = page("新标题");
    expect(resolveChapterTitleDisplay(chapter, "书名", null, { node: parent })).toEqual({
      display: "none",
    });
    for (const candidate of [
      page(""),
      page("[黑幕]隐藏内容[/黑幕]"),
      page("新标题", "[黑幕]原文[/黑幕]"),
      { ...chapter, paragraphs: [{ ...chapter.paragraphs[0]!, hasHeimu: true }] },
      { ...chapter, imageUrl: "cover", paragraphs: [] },
    ]) {
      expect(resolveChapterTitleDisplay(candidate, "书名", null)).toEqual({ display: "none" });
    }
  });

  it("preserves a genuine h1 following a dedication and only synthesizes a missing title", () => {
    const chapter = page(parent.title, dedication);
    const heading = { index: 1, id: "heading", text: parent.title };
    const rich = new Map([[1, { level: 1, quoted: false, styles: [], rubies: [] }]]);
    expect(
      resolveChapterTitleDisplay(
        { ...chapter, paragraphs: [...chapter.paragraphs, heading] },
        "书名",
        rich,
      ),
    ).toEqual({ display: "existing_heading", headingParagraphIndex: 1, headingLevel: 1 });
    expect(resolveChapterTitleDisplay(chapter, "书名", null)).toEqual({
      display: "synthetic_toc",
      title: parent.title,
    });
  });
});

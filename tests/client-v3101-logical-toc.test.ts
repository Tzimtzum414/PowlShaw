import { createRequire } from "node:module";
import type { ReaderCatalog, ReaderTocNode, ReaderTocTarget } from "@powlshaw/contracts";
import { describe, expect, it } from "vitest";
import type { ReaderChapter } from "../apps/client/src/ports/types";
import { LogicalContents, useLogicalContents } from "../apps/client/src/reader/LogicalContents";
import { BookWindow } from "../apps/client/src/reader/book-window";
import {
  buildVisibleTocRows,
  initialTocExpandedIds,
  locateCurrentTocNode,
  selfTestContentsIndex,
  tocWindow,
} from "../apps/client/src/reader/contentsIndex";
import {
  buildFallbackCatalogFromChapters,
  buildTocTree,
  computeLogicalCounts,
  findAncestors,
  findCurrentTocPath,
  flattenVisibleToc,
  getNodeTarget,
  isNodeRead,
  selfTestLogicalToc,
} from "../apps/client/src/reader/logicalToc";

const client = createRequire(new URL("../apps/client/package.json", import.meta.url));
const { createElement } = client("react");
const { renderToStaticMarkup } = client("react-dom/server");

function file(chapterIndex: number) {
  return { chapterKey: `file-${chapterIndex}`, chapterIndex };
}

function point(chapterIndex: number, paragraphIndex: number, startUtf16 = 0) {
  return { ...file(chapterIndex), paragraphIndex, startUtf16 };
}

function entry(
  order: number,
  id: string,
  target: ReaderTocTarget | null,
  overrides: Partial<ReaderTocNode> = {},
): ReaderTocNode {
  return {
    id,
    order,
    title: id,
    titleSource: "nav",
    kind: "chapter",
    parentId: null,
    target,
    depth: 0,
    countAsChapter: true,
    defaultCollapsed: false,
    ...overrides,
  };
}

function catalog(nodes: ReaderTocNode[], chapterCount: number): ReaderCatalog {
  return { version: 1, generation: 7, chapterCount, nodes };
}

function spine(titles: readonly string[]): ReaderChapter[] {
  return titles.map((title, index) => ({
    key: file(index).chapterKey,
    index,
    title,
    wordCount: 0,
    html: "",
    paragraphs: [],
    deferred: true,
  }));
}

// Render the actual drawer hook so legacy inference is exercised before tree flattening.
function directory(titles: readonly string[], current = 0, source?: ReaderCatalog) {
  const chapters = spine(titles);
  let result: ReturnType<typeof useLogicalContents> | undefined;
  function Probe() {
    result = useLogicalContents({
      bookId: "fig-4",
      catalog: source,
      chapters,
      chapter: chapters[current]!,
      firstParagraph: undefined,
      bookmarks: [],
      completed: new Set<string>(),
      query: "",
      bookmarkedOnly: false,
      reverse: false,
    });
    return null;
  }
  renderToStaticMarkup(createElement(Probe));
  if (!result) throw new Error("The contents drawer did not render");
  return result;
}

const figure = ["第一章 凯特尔", "二", "第二章 贺克玛", "四", "五", "六", "第三章 比纳", "八"];

describe("legacy directories", () => {
  it("recognizes the native generation-zero physical projection, including old openings", async () => {
    const titles = ["那天清晨天才刚亮", ...figure];
    const chapters = spine(titles);
    const toc = chapters.map((ch) =>
      ch.index
        ? ch
        : {
            ...ch,
            titleMetadata: {
              source: "opening" as const,
              navigationTitle: ch.title,
              display: "none" as const,
            },
          },
    );
    const logicalToc: ReaderCatalog = {
      version: 1,
      generation: 0,
      chapterCount: toc.length,
      nodes: toc.map((ch, order) =>
        entry(order, "physical:" + ch.index + ":" + ch.key, file(ch.index), {
          title: ch.title,
          titleSource: "inferred",
          role: "chapter",
          endTarget: null,
          fragment: null,
          defaultCollapsed: false,
        }),
      ),
    };
    const view = new BookWindow(
      { loadBookChapters: async () => [], loadBookWindow: async () => ({ toc, logicalToc }) },
      "old-native-book",
    );
    try {
      await view.open({ mode: "open", chapterIndex: 5 });
      const drawer = directory(titles, 5, view.logicalToc);
      expect(drawer.chapterCount).toBe(3);
      expect(drawer.rows.find((row) => row.isCurrent)?.parentPath).toEqual(["第二章 贺克玛"]);
      expect(drawer.rows[0]?.node.title).toBe("未命名章节 1");
      expect(view.chapters[0]?.title).toBe(titles[0]);
    } finally {
      view.close();
    }
  });

  it("groups the actual figure 4 sequence without changing the physical jump targets", () => {
    const { catalog: source, chapterCount, rows } = directory(figure, 4);
    const roots = buildTocTree(source);
    expect(chapterCount).toBe(3);
    expect(roots.map((node) => [node.title, node.children.map((child) => child.title)])).toEqual([
      ["第一章 凯特尔", ["二"]],
      ["第二章 贺克玛", ["四", "五", "六"]],
      ["第三章 比纳", ["八"]],
    ]);
    expect(flattenVisibleToc(roots).map(getNodeTarget)).toEqual(figure.map((_, i) => file(i)));
    expect(rows.filter((row) => row.isCurrent).map((row) => row.node.title)).toEqual(["五"]);
    expect(rows.find((row) => row.node.title === "五")?.parentPath).toEqual(["第二章 贺克玛"]);
  });

  it("keeps a numbers-only book flat, with no implicit parent for 二 or 三", () => {
    const titles = ["一", "二", "三"];
    const { rows, chapterCount } = directory(titles);
    expect(chapterCount).toBe(3);
    expect(rows.map(({ node, depth }) => [node.title, depth])).toEqual([
      ["一", 0],
      ["二", 0],
      ["三", 0],
    ]);
  });

  it("keeps all 125 physical slices without counting continuations as chapters", async () => {
    const pages = spine(Array.from({ length: 125 }, (_, i) => (i < 60 ? "第一章" : "第二章")));
    const view = new BookWindow(
      { loadBookChapters: async () => [], loadBookWindow: async () => ({ toc: pages }) },
      "slices",
    );
    try {
      expect(await view.open({ mode: "open", chapterIndex: 0 })).toBe(true);
      expect(view.chapters).toHaveLength(125);
      expect(view.logicalToc?.chapterCount).toBe(2);
      expect(view.logicalToc?.nodes[124]?.target).toEqual(file(124));
    } finally {
      view.close();
    }
  });

  it("keeps legacy grouping when the book window receives only a physical directory", async () => {
    const chapters = spine(figure);
    const view = new BookWindow(
      { loadBookChapters: async () => [], loadBookWindow: async () => ({ toc: chapters }) },
      "fig-4",
    );
    try {
      await view.open({ mode: "open", chapterIndex: 4 });
      expect(view.chapters).toHaveLength(8);
      const drawer = directory(figure, 4, view.logicalToc);
      expect(drawer.chapterCount).toBe(3);
      expect(drawer.rows.find((row) => row.isCurrent)?.parentPath).toEqual(["第二章 贺克玛"]);
    } finally {
      view.close();
    }
  });

  it("does not count a repeated title, continuation or discarded opening as another chapter", () => {
    const prose = "我们撰写本书，只献给你们——教义与学识的宠儿。请";
    const chapters = spine(["第一章", "第一章", "第一章（续）", prose, "第二章"]);
    const source = buildFallbackCatalogFromChapters(
      chapters.map((chapter) =>
        chapter.index === 3 ? { ...chapter, titleMetadata: { source: "opening" } } : chapter,
      ),
    );
    expect(computeLogicalCounts(source)).toEqual({
      chapterCount: 2,
      sectionCount: 0,
      nodeCount: 5,
    });
    expect(source.nodes.map(getNodeTarget)).toEqual(chapters.map((ch) => file(ch.index)));
    expect(source.nodes[3]?.title).not.toContain(prose);
    expect(chapters[3]?.title).toBe(prose);
  });

  it("keeps an old dedication out of rendered rows and detached bookmark labels", () => {
    const prose = "我们撰写本书，只献给你们——教义与学识的宠儿。请";
    const source = catalog(
      [
        entry(0, "dedication", file(0), {
          kind: "frontmatter",
          role: "dedication",
          titleSource: "generated",
          title: prose,
          countAsChapter: false,
        }),
      ],
      0,
    );
    const drawer = directory([prose], 0, source);
    const markup = renderToStaticMarkup(
      createElement(LogicalContents, {
        catalog: drawer.catalog,
        rows: drawer.rows,
        counts: new Map(),
        searching: false,
        reverse: false,
        onToggle: () => undefined,
        jump: () => undefined,
      }),
    );
    expect(markup).not.toContain(prose);
    expect(markup).toContain("献词");
    expect(
      drawer.bookmarkTitle({
        id: "legacy",
        bookId: "fig-4",
        chapterKey: "removed",
        chapterIndex: 8,
        chapterTitle: prose,
        excerpt: "保留的书签原文",
        createdAt: "2026-01-01T00:00:00Z",
      }),
    ).not.toContain(prose);
  });
});

const child = { kind: "section", countAsChapter: false, depth: 1 } as const;
const cover = entry(0, "封面", file(0), {
  kind: "frontmatter",
  role: "cover",
  countAsChapter: false,
});
const first = entry(1, "甲", point(1, 0), { endTarget: point(1, 9) });
const a = entry(2, "甲一", point(1, 2), {
  ...child,
  parentId: first.id,
  endTarget: point(1, 2, 8),
});
const b = entry(3, "甲二", point(1, 2, 8), {
  ...child,
  parentId: first.id,
  fragment: "part-b",
  endTarget: point(1, 9),
});
const second = entry(4, "乙", point(1, 9), { endTarget: point(4, 0) });
const third = entry(5, "丙", file(4));
const mixed = catalog([cover, first, a, b, second, third], 3);

describe("logical destinations and read evidence", () => {
  it("labels bookmarks in the next physical file as a continuation of the chapter", () => {
    const drawer = directory(["封面", "甲", "", "", "丙"], 2, mixed);
    expect(
      drawer.bookmarkTitle({
        id: "continued",
        bookId: "fig-4",
        ...file(2),
        chapterTitle: "旧标题",
        excerpt: "书签原文",
        createdAt: "2026-01-01T00:00:00Z",
      }),
    ).toBe("乙（续）");
  });

  it("retains a cover without a text anchor and counts chapters independently of spine entries", () => {
    expect(getNodeTarget(cover)).toEqual(file(0));
    expect(getNodeTarget(cover)).not.toHaveProperty("paragraphIndex");
    expect(getNodeTarget(entry(0, "卷", null))).toBeUndefined();
    expect(findCurrentTocPath(mixed, file(0)).currentNode?.id).toBe("封面");
    expect(computeLogicalCounts(mixed)).toEqual({ chapterCount: 3, sectionCount: 2, nodeCount: 6 });
  });

  it.each([
    [1, 0, 0, "甲", []],
    [1, 2, 7, "甲一", ["甲"]],
    [1, 2, 8, "甲二", ["甲"]],
    [1, 9, 0, "乙", []],
    [2, 0, 0, "乙", []],
    [3, 5, 4, "乙", []],
    [4, 0, 0, "丙", []],
  ] as const)(
    "locates file %i, paragraph %i, UTF-16 offset %i",
    (index, paragraphIndex, offsetUtf16, id, path) => {
      const position = { ...file(index), paragraphIndex, offsetUtf16 };
      const { currentNode, ancestorIds } = findCurrentTocPath(mixed, position);
      expect(currentNode?.id).toBe(id);
      expect(ancestorIds).toEqual(path);
      expect(findAncestors(mixed, id)).toEqual(path);
    },
  );

  it("requires an explicit node or a covering range for sections, even in a completed file", () => {
    expect(isNodeRead(third, ["file-4"])).toBe(true);
    expect(isNodeRead(a, ["file-1"])).toBe(false);
    expect(isNodeRead(b, [{ nodeId: a.id }])).toBe(false);
    expect(isNodeRead(b, [{ nodeId: b.id }])).toBe(true);
    expect(isNodeRead(a, [{ ...point(1, 2), endUtf16: 7 }])).toBe(false);
    expect(isNodeRead(a, [{ ...point(1, 2), endUtf16: 8 }])).toBe(true);
    expect(isNodeRead(second, ["file-1"])).toBe(false);
    expect(isNodeRead(second, [{ ...point(1, 9), endTarget: point(4, 0) }])).toBe(true);
  });

  it("repairs orphans and cycles without losing distinct rows sharing a destination", () => {
    const orphan = entry(0, "orphan", file(0), { parentId: "missing" });
    const left = entry(1, "left", file(1), { parentId: "right" });
    const right = entry(2, "right", file(1), { parentId: "left" });
    const self = entry(3, "self", file(2), { parentId: "self" });
    const broken = catalog([right, orphan, left, self, { ...left, order: 4 }], 4);
    const roots = buildTocTree(broken);
    const rows = flattenVisibleToc(roots);
    expect(rows.map((row) => row.id).sort()).toEqual(["left", "orphan", "right", "self"]);
    expect(roots.map((row) => row.id)).toEqual(expect.arrayContaining(["orphan", "self"]));
    expect(rows.filter((row) => row.target?.chapterKey === "file-1")).toHaveLength(2);
    for (const row of rows) {
      expect(findAncestors(broken, row.id)).not.toContain(row.id);
    }
    expect(orphan.parentId).toBe("missing");
  });

  it("prefers the most specific node when parent and section share an anchor", () => {
    const sameStart = catalog([first, { ...a, target: first.target! }], 1);
    expect(findCurrentTocPath(sameStart, file(1))).toMatchObject({
      currentNode: { id: a.id },
      ancestorIds: [first.id],
    });
  });
});

const front = entry(0, "书前", null, {
  kind: "frontmatter",
  countAsChapter: false,
  defaultCollapsed: true,
});
const volume = entry(1, "卷一", null, { kind: "volume", countAsChapter: false });
const hierarchy = catalog(
  [
    front,
    { ...cover, parentId: front.id },
    volume,
    { ...first, parentId: volume.id },
    a,
    b,
    { ...second, parentId: volume.id },
    third,
  ],
  3,
);

describe("visible rows", () => {
  it("opens the current chapter and its ancestors while leaving front matter folded", () => {
    const expanded = initialTocExpandedIds(hierarchy, { currentNodeId: first.id });
    expect(expanded).toEqual(new Set(["卷一", "甲"]));
    const rows = buildVisibleTocRows(hierarchy, { currentNodeId: first.id });
    expect(rows.map(({ node }) => node.id)).toEqual([
      "书前",
      "卷一",
      "甲",
      "甲一",
      "甲二",
      "乙",
      "丙",
    ]);
    expect(rows[0]).toMatchObject({ hasChildren: true, isExpanded: false });
    expect(rows[2]).toMatchObject({ isCurrent: true, isExpanded: true, depth: 1 });
    expect(rows[4]?.parentPath).toEqual(["卷一", "甲"]);
    const folded = buildVisibleTocRows(hierarchy, { currentNodeId: b.id, expandedIds: [first.id] });
    expect(folded.map(({ node }) => node.id)).toEqual(["书前", "卷一", "丙"]);
    expect(
      flattenVisibleToc(buildTocTree(hierarchy), new Set([first.id])).map((n) => n.id),
    ).toEqual(["书前", "卷一", "丙"]);
  });

  it("retains the user's per-book choices without writing automatic reveals into them", () => {
    const saved = new Set([front.id]);
    const expandedByBook = new Map([["book", saved]]);
    const options = { currentNodeId: b.id, expandedByBook };
    expect(initialTocExpandedIds(hierarchy, { ...options, bookId: "book" })).toEqual(
      new Set(["书前", "卷一", "甲"]),
    );
    expect(initialTocExpandedIds(hierarchy, { ...options, bookId: "other" })).toEqual(
      new Set(["卷一", "甲"]),
    );
    expect(saved).toEqual(new Set(["书前"]));
  });

  it("reverses siblings at every level without changing ancestry, targets or the input", () => {
    const options = { expandedIds: [volume.id, first.id, front.id] };
    const normal = buildVisibleTocRows(hierarchy, options);
    const reversed = buildVisibleTocRows(hierarchy, { ...options, reverseOrder: true });
    expect(reversed.map(({ node }) => node.id)).toEqual([
      "丙",
      "卷一",
      "乙",
      "甲",
      "甲二",
      "甲一",
      "书前",
      "封面",
    ]);
    for (const row of reversed) {
      const original = normal.find(({ node }) => node.id === row.node.id)!;
      expect(row.parentPath).toEqual(original.parentPath);
      expect(row.node.target).toEqual(original.node.target);
    }
    expect(buildVisibleTocRows(hierarchy, options)).toEqual(normal);
  });

  it("finds a folded section and opens only its path for the duration of the search", () => {
    const expandedIds = new Set<string>();
    const rows = buildVisibleTocRows(hierarchy, { expandedIds, query: " 甲二 " });
    expect(rows.map(({ node, isExpanded }) => [node.id, isExpanded])).toEqual([
      ["卷一", true],
      ["甲", true],
      ["甲二", false],
    ]);
    expect(rows[2]?.node.target).toEqual(point(1, 2, 8));
    expect(buildVisibleTocRows(hierarchy, { expandedIds }).map((row) => row.node.id)).toEqual([
      "书前",
      "卷一",
      "丙",
    ]);
    expect(buildVisibleTocRows(hierarchy, { query: "没有这一节" })).toEqual([]);
  });
});

describe("bookmarks", () => {
  it("counts each physical bookmark once across the files of a single logical chapter", () => {
    const chapters = spine(["封面", "甲", "乙", "", "丙"]);
    const bookmarks = [
      point(1, 9),
      { chapterKey: "file-2" },
      { chapterIndex: 3 },
      { ...point(2, 1), bookId: "other" },
      { chapterKey: "missing", chapterIndex: 3 },
    ];
    const rows = buildVisibleTocRows(mixed, {
      chapters,
      bookmarks,
      bookId: "book",
      bookmarkedOnly: true,
    });
    expect(rows.map(({ node, bookmarkCount }) => [node.id, bookmarkCount])).toEqual([["乙", 3]]);
    expect(
      locateCurrentTocNode(mixed, { chapters, current: { chapterKey: "file-3" } })?.node.id,
    ).toBe("乙");
  });

  it("uses UTF-16 boundaries and leaves ambiguous legacy bookmarks at their common parent", () => {
    const oneFile = catalog([{ ...first, endTarget: null }, a, b], 1);
    const bookmarks = [
      point(1, 2, 7),
      point(1, 2, 8),
      { ...file(1), paragraphIndex: 2 },
      { chapterKey: "file-1" },
    ];
    const options = {
      bookmarks,
      expandedIds: [first.id],
      readState: { completedChapterKeys: ["file-1"] },
    };
    const rows = buildVisibleTocRows(oneFile, options);
    expect(rows.map(({ node, bookmarkCount }) => [node.id, bookmarkCount])).toEqual([
      ["甲", 4],
      ["甲一", 1],
      ["甲二", 1],
    ]);
    expect(rows.slice(1).map((row) => row.isRead)).toEqual([false, false]);
    const collapsed = buildVisibleTocRows(oneFile, { ...options, expandedIds: [] });
    expect(collapsed).toHaveLength(1);
    expect(collapsed[0]?.bookmarkCount).toBe(4);
    const filtered = buildVisibleTocRows(oneFile, {
      ...options,
      bookmarks: bookmarks.slice(2),
      bookmarkedOnly: true,
    });
    expect(filtered.map((row) => row.node.id)).toEqual(["甲"]);
  });
});

describe("directory window", () => {
  it("passes the catalog and contents index's built-in checks", () => {
    expect(selfTestLogicalToc()).toEqual([]);
    expect(selfTestContentsIndex()).toEqual([]);
  });

  it.each([125, 500])("bounds the first, middle and final windows of %i visible rows", (size) => {
    const chapters = spine(Array.from({ length: size }, (_, index) => String(index + 1)));
    const rows = buildVisibleTocRows(undefined, { chapters });
    expect(tocWindow(rows)).toEqual({ start: 0, end: 80, focus: null, rows: rows.slice(0, 80) });
    for (const [number, start] of [
      [80, 39],
      [81, 40],
      [124, size === 125 ? 45 : 83],
      [size, size - 80],
    ] as const) {
      const index = number - 1;
      const page = tocWindow(rows, rows[index]!.node.id);
      expect(page).toEqual({
        start,
        end: start + 80,
        focus: index,
        rows: rows.slice(start, start + 80),
      });
      expect(page.rows[index - start]?.node.target).toEqual(file(index));
      expect(tocWindow(rows, index)).toEqual(page);
    }
    const reversed = buildVisibleTocRows(undefined, {
      chapters,
      reverseOrder: true,
      current: file(80),
    });
    const active = tocWindow(reversed);
    expect(active.focus).toBe(size - 81);
    expect(active.rows.find((row) => row.isCurrent)?.node.target).toEqual(file(80));
    expect(tocWindow(rows, "unknown").focus).toBeNull();
    expect(tocWindow([], 0)).toEqual({ start: 0, end: 0, focus: null, rows: [] });
  });
});

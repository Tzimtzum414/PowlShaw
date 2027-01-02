import { describe, expect, it, vi } from "vitest";
import {
  READER_CATALOG_VERSION,
  READER_SEMANTIC_VERSION,
  readerAnnotationBodySchema,
  readerCatalogSchema,
  readerDefinitionLocationSchema,
  readerDefinitionRangeSchema,
  readerInlineNoteSchema,
  readerTocNodeSchema,
  type ReaderCatalog,
  type ReaderDefinitionRange,
  type ReaderTocNode,
} from "../packages/contracts/src/mobile/reader-protocol";
import {
  getClientPort,
  getCurrentAppVersion,
  readerWindowBindings,
} from "../apps/client/src/ports/client-port";
import type {
  ReaderChapter,
  ReaderWindow,
  ReaderWindowRequest,
} from "../apps/client/src/ports/types";
import { BookWindow } from "../apps/client/src/reader/book-window";
import { collectChapterEndnotes } from "../apps/client/src/reader/chapterEndnotes";
import { confirmedEndnotes } from "../apps/client/src/reader/EndnoteList";
import { resolveLocation } from "../apps/client/src/reader/readerAnchor";

const textChapter = { chapterKey: "spine-1", chapterIndex: 1 };
const location = {
  ...textChapter,
  startParagraphIndex: 0,
  endParagraphIndex: 0,
  startUtf16: 2,
  endUtf16: 4,
};
const range: ReaderDefinitionRange = {
  ...location,
  evidence: "reciprocal_anchor",
  hideEligible: true,
};
const definition = {
  id: "note-1",
  body: "原注",
  semanticVersion: 4,
  semanticGeneration: 7,
  definitionLocation: location,
  definitionRanges: [range],
  definitionRangeVerified: true,
  resolution: "confirmed",
  ownerChapterKey: textChapter.chapterKey,
  ownerNodeId: "part-1",
  trustedMarker: "①",
} as const;

describe("v3.10.1 · 注释定义范围", () => {
  it("旧版点定位仍可解码，不能把它当成可隐藏的非空定义", () => {
    const point = { ...location, endUtf16: location.startUtf16 };
    const legacy = { id: "old", body: "原注", semanticVersion: 3, definitionLocation: point };
    expect(readerDefinitionLocationSchema.parse(point)).toEqual(point);
    expect(readerAnnotationBodySchema.parse(legacy)).toEqual(legacy);
    expect(readerDefinitionRangeSchema.safeParse({ ...range, ...point }).success).toBe(false);
  });

  it.each([
    { startParagraphIndex: 2, endParagraphIndex: 1 },
    { startUtf16: 4, endUtf16: 3 },
    { startUtf16: 2, endUtf16: 2 },
    { startUtf16: 0.5 },
    { endUtf16: 4.5 },
    { startParagraphIndex: 0.5, endParagraphIndex: 1 },
    { endParagraphIndex: 1.5 },
    { chapterIndex: 1.5 },
    { startUtf16: -1 },
  ])("拒收非法范围 %o，嵌入正文时也不放行", (invalid) => {
    const value = { ...range, ...invalid };
    expect(readerDefinitionRangeSchema.safeParse(value).success).toBe(false);
    expect(
      readerAnnotationBodySchema.safeParse({ ...definition, definitionRanges: [value] }).success,
    ).toBe(false);
  });

  it("跨段的 UTF-16 偏移从各自段首计算，v4 保留证据和归属", () => {
    const spanning = { ...range, endParagraphIndex: 1, endUtf16: 0 };
    expect(readerDefinitionRangeSchema.parse(spanning)).toEqual(spanning);
    expect(READER_SEMANTIC_VERSION).toBe(4);
    expect(readerAnnotationBodySchema.parse(definition)).toEqual(definition);
    const inline = { ...definition, label: "①" };
    expect(readerInlineNoteSchema.parse(inline)).toEqual(inline);
  });

  it("v3 即使带有 v4 标志也只保留定位，候选项不能越过外层版本", () => {
    const legacy = { ...definition, semanticVersion: 3 };
    const downgraded = {
      definitionRangeVerified: false,
      definitionRanges: [{ ...range, hideEligible: false }],
    };
    const candidate = {
      ...definition,
      label: "①",
      target: { type: "chapter", ...textChapter },
      previewKind: "definition",
    };
    const preview = readerAnnotationBodySchema.parse({ ...legacy, candidates: [candidate] });
    expect(preview).toMatchObject({ ...downgraded, candidates: [downgraded] });
    expect(readerInlineNoteSchema.parse({ ...legacy, label: "①" })).toMatchObject(downgraded);
    const mixed = readerAnnotationBodySchema.parse({
      ...definition,
      candidates: [{ ...candidate, semanticVersion: 3 }],
    });
    expect(mixed.candidates).toEqual([expect.objectContaining(downgraded)]);
  });
});

const cover: ReaderTocNode = {
  id: "cover",
  parentId: null,
  order: 0,
  depth: 0,
  kind: "frontmatter",
  role: "cover",
  title: "封面",
  titleSource: "page_role",
  target: { chapterKey: "spine-0", chapterIndex: 0 },
  endTarget: null,
  fragment: null,
  countAsChapter: false,
  defaultCollapsed: false,
};
const part: ReaderTocNode = {
  id: "part-1",
  parentId: null,
  order: 1,
  depth: 0,
  kind: "chapter",
  role: "chapter",
  title: "第一章",
  titleSource: "nav",
  target: { ...textChapter, paragraphIndex: 0, startUtf16: 0 },
  endTarget: { chapterKey: "spine-2", chapterIndex: 2, paragraphIndex: 0, startUtf16: 2 },
  fragment: "opening",
  countAsChapter: true,
  defaultCollapsed: true,
};
const section: ReaderTocNode = {
  ...part,
  id: "section-1",
  parentId: part.id,
  order: 2,
  depth: 1,
  kind: "section",
  role: "section",
  title: "小节",
  titleSource: "heading",
  target: { ...textChapter, paragraphIndex: 0, startUtf16: 2 },
  fragment: "section",
  countAsChapter: false,
  defaultCollapsed: false,
};

function catalog(generation: number): ReaderCatalog {
  return { version: 1, generation, chapterCount: 1, nodes: [cover, part, section] };
}

function spine(generation: number) {
  return ["封面页", "正文页", "续页", "附页"].map((title, index) => ({
    index,
    key: "spine-" + index,
    title,
    contentVersion: 5,
    semanticGeneration: generation,
    titleMetadata: { navigationTitle: title, source: "toc", display: "none", depth: 1 } as const,
  }));
}

function page(index: number, generation: number, windowId: string): ReaderWindow {
  const chapter: ReaderChapter = {
    ...spine(generation)[index]!,
    html: "",
    wordCount: index === 0 ? 0 : 4,
    paragraphs: index === 0 ? [] : [{ id: "p", index: 0, text: "𠮷原注" }],
    ...(index === 0 && { imageUrl: "psreader://cover/page" }),
  };
  return { windowId, windowGeneration: "bind-" + windowId, chapters: [chapter] };
}

function opening(generation: number, windowId: string): ReaderWindow {
  return {
    ...page(1, generation, windowId),
    toc: spine(generation),
    logicalToc: catalog(generation),
  };
}

const request = { mode: "open", chapterIndex: 1 } as const;

function pendingWindow() {
  let resolve!: (value: ReaderWindow) => void;
  const promise = new Promise<ReaderWindow>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function port() {
  return {
    loadBookChapters: async () => {
      throw new Error("unexpected full book");
    },
    loadBookWindow: vi.fn<(book: string, req: ReaderWindowRequest) => Promise<ReaderWindow>>(),
    releaseBookWindow: vi
      .fn<(bookId: string, windowId: string) => Promise<void>>()
      .mockResolvedValue(undefined),
  };
}

describe("v3.10.1 · 逻辑目录与物理窗口", () => {
  it.each(["close", "reopen", "switch-back", "invalidate", "cancel", "same"] as const)(
    "guards pending annotation bodies and the owner index across %s",
    async (action) => {
      const note = { ...definition, kind: "endnote" } as const;
      const invalidation = new AbortController();
      const read = new AbortController();
      const initial = opening(7, "first");
      const client = port();
      client.loadBookWindow
        .mockResolvedValueOnce({
          ...initial,
          chapters: [{ ...initial.chapters![0]!, windowInvalidated: invalidation.signal }],
        })
        .mockResolvedValueOnce(opening(7, "replacement"));
      const loadChapterEndnotes = vi.fn().mockResolvedValue([note]);
      const loadAnnotationBody = vi.fn().mockResolvedValue(note);
      const view = new BookWindow({ ...client, loadChapterEndnotes, loadAnnotationBody }, "book");
      try {
        expect(await view.open(request)).toBe(true);
        const query = { logicalNodeId: part.id };
        const notes = view.loadChapterEndnotes(query, read.signal);
        const body = view.loadAnnotationBody(
          { definitionId: note.id, semanticGeneration: 7 },
          read.signal,
        );
        if (action === "close") view.close();
        if (action === "reopen") await view.open(request);
        if (action === "switch-back") view.activate(2);
        if (action === "switch-back" || action === "same") view.activate(1);
        if (action === "invalidate") invalidation.abort();
        if (action === "cancel") read.abort();
        expect(await Promise.all([notes, body])).toEqual(
          action === "same" ? [[note], note] : [undefined, undefined],
        );
        if (action === "invalidate") {
          expect(await view.loadChapterEndnotes(query)).toBeUndefined();
          expect(loadChapterEndnotes).toHaveBeenCalledTimes(1);
        }
      } finally {
        view.close();
      }
    },
  );

  it("末章通过 annotationBodies 找回已逐出小节的注文，排除相邻章和异代定义", async () => {
    const note = { ...definition, kind: "endnote", ownerNodeId: section.id } as const;
    const invoke = vi.fn().mockResolvedValue({
      semanticGeneration: 7,
      annotationBodies: {
        [note.id]: note,
        adjacent: { ...note, id: "adjacent", ownerNodeId: "next" },
        stale: { ...note, id: "stale", semanticGeneration: 6 },
      },
    });
    vi.stubGlobal("window", { __TAURI_INTERNALS__: { invoke } });
    const client = port();
    client.loadBookWindow.mockResolvedValue({
      ...page(2, 7, "last"),
      toc: spine(7),
      logicalToc: catalog(2),
    });
    const view = new BookWindow(
      { ...client, loadChapterEndnotes: getClientPort().loadChapterEndnotes! },
      "book",
    );
    try {
      expect(await view.open({ mode: "open", chapterIndex: 2 })).toBe(true);
      const chapters = view.chapters;
      const chapter = chapters[2]!;
      expect(chapters[1]?.deferred).toBe(true);
      const endnotes = await view.loadChapterEndnotes({ logicalNodeId: section.id });
      expect(invoke.mock.calls[0]?.slice(0, 2)).toEqual([
        "reader_load_window",
        {
          bookId: "book",
          request: { mode: "annotationBodies", logicalNodeId: section.id, semanticGeneration: 7 },
        },
      ]);
      expect(endnotes?.map((entry) => entry.id)).toEqual([note.id]);
      const scope = {
        logicalNodeId: part.id,
        sectionIds: new Set([section.id]),
        windows: [{ logicalNodeId: part.id, chapter }],
      };
      const notes = collectChapterEndnotes(chapter, { ...scope, endnotes: endnotes! });
      expect(confirmedEndnotes({ chapter, ...scope, notes })).toMatchObject([
        { id: note.id, chapterKey: chapter.key, body: "原注" },
      ]);
      expect(view.chapters).toBe(chapters);
      expect(client.loadBookWindow).toHaveBeenCalledTimes(1);
      expect(client.releaseBookWindow).not.toHaveBeenCalled();
    } finally {
      view.close();
      vi.unstubAllGlobals();
    }
  });

  it("解码节点层级、页角色和区间，章节计数独立于节点数与物理页数", () => {
    expect(READER_CATALOG_VERSION).toBe(1);
    expect(readerTocNodeSchema.parse(cover)).toEqual(cover);
    expect(readerCatalogSchema.parse(catalog(7))).toEqual(catalog(7));
    expect(readerCatalogSchema.safeParse({ ...catalog(7), version: 2 }).success).toBe(false);
    expect(readerTocNodeSchema.safeParse({ ...section, depth: -1 }).success).toBe(false);
    expect(
      readerTocNodeSchema.safeParse({ ...section, target: { ...textChapter, startUtf16: 0.5 } })
        .success,
    ).toBe(false);
  });

  it("端口绑定保留目录、标题和注释原文，释放只使对应正文失效", () => {
    expect(getCurrentAppVersion()).toBe("3.10.1");
    const bindings = readerWindowBindings();
    const raw = { ...opening(7, "first"), semanticVersion: 4 };
    const body = { ...raw.chapters![0]!, annotationBodies: { [definition.id]: definition } };
    const bound = bindings.bind("book", { ...raw, chapters: [body] });
    expect(bound).toMatchObject({ semanticVersion: 4 });
    expect(bound.toc).toEqual(spine(7));
    expect(bound.logicalToc).toEqual(catalog(7));
    expect(bound.chapters?.[0]).toMatchObject(body);
    const signal = bound.chapters?.[0]?.windowInvalidated;
    expect(signal?.aborted).toBe(false);
    bindings.release("book", "first");
    expect(signal?.aborted).toBe(true);
    expect(bound.logicalToc).toEqual(catalog(7));
    const contents = { toc: spine(7), logicalToc: catalog(7) };
    expect(bindings.bind("book", contents)).toEqual(contents);
    const invalid = { ...contents, logicalToc: { ...catalog(7), generation: -1 } };
    expect(bindings.bind("book", invalid)).toEqual({ toc: spine(7) });
  });

  it("增量窗口只换正文，保留同页多目标、跨页终点与无文字封面", async () => {
    const client = port();
    client.loadBookWindow
      .mockResolvedValueOnce(opening(7, "start"))
      .mockResolvedValueOnce(page(0, 7, "cover"))
      .mockResolvedValueOnce(page(2, 7, "continuation"))
      .mockResolvedValueOnce(page(3, 7, "last"));
    const view = new BookWindow(client, "book");
    expect(await view.open(request)).toBe(true);
    const target = view.logicalToc!.nodes[2]!.target!;
    expect(resolveLocation(target, view.chapters)).toMatchObject({
      kind: "sentence",
      position: { ...textChapter, paragraphIndex: 0, startUtf16: 2 },
    });
    const image = view.logicalToc!.nodes[0]!.target!;
    expect(await view.load(image.chapterIndex)).toMatchObject({
      key: "spine-0",
      imageUrl: "psreader://cover/page",
      paragraphs: [],
    });
    expect(resolveLocation(image, view.chapters)).toMatchObject({
      kind: "chapter",
      position: { chapterKey: "spine-0", chapterIndex: 0 },
    });
    for (const index of [2, 3]) {
      expect(await view.load(index)).toMatchObject({ index, key: "spine-" + index });
      expect(view.logicalToc).toEqual(catalog(7));
      expect(view.chapters.map(({ index, key }) => [index, key])).toEqual([
        [0, "spine-0"],
        [1, "spine-1"],
        [2, "spine-2"],
        [3, "spine-3"],
      ]);
    }
    expect(view.chapters[0]).toMatchObject({ ...spine(7)[0], deferred: true });
    expect(client.releaseBookWindow).toHaveBeenCalledWith("book", "cover");
    view.close();
  });

  it("切书后旧书的同键回包只能释放自己的窗口", async () => {
    const client = port();
    const late = pendingWindow();
    client.loadBookWindow
      .mockResolvedValueOnce(opening(7, "old"))
      .mockReturnValueOnce(late.promise)
      .mockResolvedValueOnce(opening(1, "new"));
    const old = new BookWindow(client, "old-book");
    const next = new BookWindow(client, "new-book");
    await old.open(request);
    const pending = old.load(2);
    expect(await next.open(request)).toBe(true);
    old.close();
    const current = next.chapters;
    late.resolve({ ...page(2, 7, "late"), toc: spine(7), logicalToc: catalog(7) });
    expect(await pending).toBeUndefined();
    expect(old.chapters).toEqual([]);
    expect(old.logicalToc).toBeUndefined();
    expect(next.chapters).toBe(current);
    expect(next.logicalToc).toEqual(catalog(1));
    expect(client.releaseBookWindow.mock.calls).toEqual([
      ["old-book", "old"],
      ["old-book", "late"],
    ]);
    next.close();
  });

  it("同书重解析原子替换，旧回包不能抢占新版同一章的在途请求", async () => {
    const client = port();
    const oldPage = pendingWindow();
    const reparse = pendingWindow();
    const newPage = pendingWindow();
    client.loadBookWindow
      .mockResolvedValueOnce(opening(7, "old"))
      .mockReturnValueOnce(oldPage.promise)
      .mockReturnValueOnce(reparse.promise)
      .mockReturnValueOnce(newPage.promise);
    const view = new BookWindow(client, "book");
    await view.open(request);
    const previous = view.chapters;
    const pending = view.load(2);
    const switching = view.open(request);
    expect(view.chapters).toBe(previous);
    expect(view.logicalToc).toEqual(catalog(7));
    expect(client.releaseBookWindow).not.toHaveBeenCalled();

    // 释放旧资源会同步触发 abort，观察者此时也必须看到同代的目录和正文。
    const observed: unknown[] = [];
    client.releaseBookWindow.mockImplementation(async (_, id) => {
      observed.push([id, view.logicalToc?.generation, view.chapters[1]?.semanticGeneration]);
    });
    reparse.resolve(opening(8, "current"));
    expect(await switching).toBe(true);
    expect(observed).toEqual([["old", 8, 8]]);
    expect(view.chapters.map((chapter) => chapter.semanticGeneration)).toEqual([8, 8, 8, 8]);
    const current = view.chapters;
    const latest = view.load(2);
    oldPage.resolve(page(2, 7, "late"));
    expect(await pending).toBeUndefined();
    expect(view.chapters).toBe(current);
    expect(view.logicalToc).toEqual(catalog(8));
    expect(client.releaseBookWindow).toHaveBeenCalledWith("book", "late");
    newPage.resolve(page(2, 8, "fresh"));
    expect(await latest).toMatchObject({ index: 2, semanticGeneration: 8 });
    expect(view.chapters[2]?.windowGeneration).toBe("bind-fresh");
    view.close();
  });

  it("重开时物理目录和正文代次冲突，不能提交混合快照", async () => {
    const client = port();
    client.loadBookWindow.mockResolvedValueOnce(opening(7, "original")).mockResolvedValueOnce({
      ...opening(8, "mixed"),
      chapters: page(1, 7, "stale").chapters!,
    });
    const view = new BookWindow(client, "book");
    await view.open(request);
    const previous = view.chapters;
    // 旧回包可被丢弃或报告读取失败，两条路径都应保留一致的旧快照。
    expect(await view.open(request).catch(() => false)).toBe(false);
    expect(view.chapters).toBe(previous);
    expect(view.logicalToc).toEqual(catalog(7));
    expect(client.releaseBookWindow.mock.calls).toEqual([["book", "mixed"]]);
    view.close();
  });

  it("正文携带异代注释时拒收整窗并保留旧快照", async () => {
    const client = port();
    const mixed = opening(8, "mixed-body");
    const old = { id: "old", body: "旧注", semanticGeneration: 7 };
    client.loadBookWindow.mockResolvedValueOnce(opening(7, "original")).mockResolvedValueOnce({
      ...mixed,
      chapters: [{ ...mixed.chapters![0]!, annotationBodies: { old } }],
    });
    const view = new BookWindow(client, "book");
    await view.open(request);
    const before = view.chapters;
    expect(await view.open(request)).toBe(false);
    expect(view.chapters).toBe(before);
    expect(client.releaseBookWindow.mock.calls).toEqual([["book", "mixed-body"]]);
    view.close();
  });

  it("增量目录含异代条目时保留当前窗口，解析器版本不升级旧注释", async () => {
    const client = port();
    const current = opening(7, "start");
    const old = { id: "old", body: "旧注", semanticVersion: 3 as const };
    client.loadBookWindow
      .mockResolvedValueOnce({
        ...current,
        semanticVersion: 4,
        chapters: [{ ...current.chapters![0]!, annotationBodies: { old } }],
      })
      .mockResolvedValueOnce({
        ...page(1, 7, "mixed-increment"),
        toc: spine(7).map((entry) =>
          entry.index === 2 ? { ...entry, semanticGeneration: 8 } : entry,
        ),
      });
    const view = new BookWindow(client, "book");
    expect(await view.open(request)).toBe(true);
    const before = view.chapters;
    expect(before[1]?.annotationBodies?.old).toEqual(old);
    expect(before[1]?.semanticVersion).toBeUndefined();
    expect(await view.refreshChapter(1)).toBeUndefined();
    expect(view.chapters).toBe(before);
    expect(client.releaseBookWindow.mock.calls).toEqual([["book", "mixed-increment"]]);
    view.close();
  });

  it("拒收跨代增量与回退目录，仅完整的新代快照可替换旧缓存", async () => {
    const client = port();
    client.loadBookWindow
      .mockResolvedValueOnce(opening(7, "start"))
      .mockResolvedValueOnce(page(2, 7, "cached"))
      .mockResolvedValueOnce(page(1, 8, "partial"))
      .mockResolvedValueOnce(opening(6, "rollback"))
      .mockResolvedValueOnce(opening(8, "complete"));
    const view = new BookWindow(client, "book");
    await view.open(request);
    await view.load(2);
    const before = view.chapters;
    for (const id of ["partial", "rollback"]) {
      expect(await view.refreshChapter(1)).toBeUndefined();
      expect(view.chapters).toBe(before);
      expect(view.logicalToc).toEqual(catalog(7));
      expect(client.releaseBookWindow).toHaveBeenCalledWith("book", id);
    }
    expect(await view.refreshChapter(1)).toMatchObject({ index: 1, semanticGeneration: 8 });
    expect(view.logicalToc).toEqual(catalog(8));
    expect(view.chapters[2]).toMatchObject({ deferred: true, semanticGeneration: 8 });
    expect(client.releaseBookWindow).toHaveBeenCalledWith("book", "cached");
    expect(client.releaseBookWindow).toHaveBeenCalledWith("book", "start");
    expect(client.releaseBookWindow).not.toHaveBeenCalledWith("book", "complete");
    view.close();
  });
});

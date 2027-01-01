import { afterPageTurn, watchReturnHint } from "../apps/client/src/reader/ReaderHud";
import { discussionItems } from "../apps/client/src/reader/ReaderSideDrawers";
import type { CoReadingBubbleItem } from "../apps/client/src/ports/types";
import { isUtf8 } from "node:buffer";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bookFromRow, readingPredicates } from "../apps/web/src/server/reading/permissions";
import { changeTheme, solveExtraDim } from "../packages/contracts/src/mobile/extra-dim";
import { getClientPort, onImportFailures } from "../apps/client/src/ports/client-port";
import { importFailureNotice } from "../apps/client/src/features/bookshelf/bookshelf-import";
import type {
  ReaderChapter,
  ReaderHighlightMark,
  ReaderWindow,
  ReaderWindowRequest,
  SearchHit,
} from "../apps/client/src/ports/types";
import { BookWindow } from "../apps/client/src/reader/book-window";
import { splitHits } from "../apps/client/src/reader/earlier-hits";
import { sentenceFrom } from "../apps/client/src/reader/last-sentence";
import { projectMarks, selectionText } from "../apps/client/src/reader/mark-ranges";
import {
  buildReaderNoteLocation,
  resolveLocation,
  validateReaderNoteLocation,
} from "../apps/client/src/reader/readerAnchor";
import { alignMarkup, inlineGroups, type MarkupNode } from "../apps/client/src/reader/rich-text";
import { quoteIsVisible, readerExcerptProps } from "../apps/client/src/reader/ReaderSelection";
import { validateExcerptSource } from "../apps/client/src/reader/ExcerptAndLightbox";
import { conflictPreview } from "../apps/client/src/features/profile/conflictPreview";
import {
  deriveEffectiveTheme,
  getReadingSurfaceCssVars,
  INTERFACE_PAPERS,
  resolveRailSurfaceHex,
  resolveReadingPaperPalette,
  resolveShellSurfaceHex,
} from "../apps/client/src/lib/v3-tokens";

// Root Vitest has package aliases but no client @/ alias. Keep the real implementations.
vi.mock("@/reader/mark-ranges", () => import("../apps/client/src/reader/mark-ranges"));
vi.mock("@/ports/client-port", () => import("../apps/client/src/ports/client-port"));
vi.mock("@/lib/v3-tokens", () => import("../apps/client/src/lib/v3-tokens"));
vi.mock("@/components/primitives", () => ({}));

const clientSource = (relativePath: string) =>
  readFileSync(join("apps/client/src", relativePath), "utf8");

afterEach(() => vi.unstubAllGlobals());

describe("Wave 3.6 reader", () => {
  it("expires a hint after seven seconds or two turns and cancels obsolete timers", () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal("window", { setTimeout });
      vi.stubGlobal("requestAnimationFrame", (fn: () => void) => {
        fn();
        return 1;
      });
      vi.stubGlobal("cancelAnimationFrame", vi.fn());
      const dismiss = vi.fn();
      const cancel = watchReturnHint(null, dismiss);
      vi.advanceTimersByTime(6999);
      expect(dismiss).not.toHaveBeenCalled();
      cancel();
      const cleanup = watchReturnHint(null, dismiss);
      vi.advanceTimersByTime(1);
      expect(dismiss).not.toHaveBeenCalled();
      vi.advanceTimersByTime(6999);
      expect(dismiss).toHaveBeenCalledTimes(1);
      cleanup();
      const once = afterPageTurn({ chapter: 2, turns: 0 });
      expect(once).toEqual({ chapter: 2, turns: 1 });
      expect(afterPageTurn(once)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
  const bubble = {
    id: "note",
    bookId: "book",
    chapterIndex: 0,
    paragraphIndex: 1,
    body: "批注正文",
    visibility: "public",
    authorName: "林舟",
    quoteText: "纸上",
    charOffsetStart: 0,
    charOffsetEnd: 2,
  } as CoReadingBubbleItem;
  const mine = { ...bubble, id: "mine", isMine: true, visibility: "private_self" as const };
  const hidden = { ...mine, isMine: false };
  it("filters independently by chapter, paragraph, ownership and whole chapter", () => {
    const items = [
      bubble,
      mine,
      hidden,
      { ...bubble, paragraphIndex: -1 },
      { ...bubble, paragraphIndex: 2 },
      { ...bubble, chapterIndex: 1 },
    ];
    expect(discussionItems(items, 0, 1, false, false).visible).toEqual([bubble, mine]);
    expect(discussionItems(items, 0, 1, false, true).visible).toEqual([mine]);
    expect(discussionItems(items, 0, 2, false, true).hasMine).toBe(false);
    expect(discussionItems(items, 0, null, true, false).visible).toHaveLength(1);
    expect(discussionItems(items, 0, null, false, false).visible).toHaveLength(3);
    const css = clientSource("reader/reader.css");
    expect(css).not.toMatch(/\.reader-inline-bubble::after\s*\{[^}]*width: 44px;/);
    expect(clientSource("reader/inlineHitTest.ts")).toContain("44 - width");
    expect(clientSource("reader/ReaderCanvas.tsx")).toContain("!book.hideAnnotations");
  });
  it("revalidates local, covered, private, revoked and withdrawn attachments against live text", () => {
    const target = {
      chapterKey: "ch",
      paragraphIndex: 1,
      startUtf16: 0,
      endUtf16: 4,
      exact: "纸上的风",
      revealed: true,
      mark: null,
    };
    const local = {
      ...target,
      chapterIndex: 0,
      id: "local",
      bookId: "book",
      note: "笔记",
      anchorState: "attached",
      visibility: "private_self",
    };
    const resolve = (b: CoReadingBubbleItem | null, revoked = false, direct = false) =>
      readerExcerptProps(
        {
          book: {
            id: "book",
            bindingStatus: "ready",
            origin: b ? "coreading" : "local",
            coReadingTakenDown: revoked,
          },
          isLoggedIn: true,
          marks: b ? [] : [local],
          chapters: [{ key: "ch", index: 0, paragraphs: [{ index: 1, text: "纸上的风" }] }],
          coReadingBubbles: b ? [b] : [],
        } as unknown as Parameters<typeof readerExcerptProps>[0],
        { ...target, ...(direct && { bubbleId: "note" }) },
      );
    expect(resolve(null)).toMatchObject({
      note: "笔记",
      personalNote: true,
      source: { canShareNote: true },
    });
    expect(resolve(bubble)).toMatchObject({ note: "批注正文", noteAuthor: "林舟" });
    expect(resolve(mine)).toMatchObject({ note: "批注正文", privateNote: true, noteAuthor: "" });
    expect(resolve(hidden).note).toBeUndefined();
    expect(resolve({ ...bubble, body: "[黑幕]" }).note).toBeUndefined();
    expect(resolve({ ...bubble, quoteText: "别处" }).note).toBeUndefined();
    expect(resolve(bubble, true).source.available).toBe(false);
    expect(resolve({ ...bubble, isWithdrawnPlaceholder: true }, false, true).source.available).toBe(
      false,
    );
  });
});

function browserPort() {
  const data = new Map<string, string>();
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => data.set(key, value),
      removeItem: (key: string) => data.delete(key),
    },
  });
  return getClientPort();
}

const toc = Array.from({ length: 9 }, (_, i) => ({
  index: 2 * i,
  key: `chapter-${i}`,
  title: `第${i + 1}章`,
}));
function chapter(index: number, lines = [`正文第${index}段`]): ReaderChapter {
  return {
    ...toc[index / 2]!,
    paragraphs: lines.map((text, i) => ({ index: i, id: String(i), text })),
    wordCount: lines.join("").length,
    html: "",
  };
}

function nativeWindow(opening: ReaderWindow = { chapters: [chapter(2)] }) {
  const acquired = ["opening"];
  const released: string[] = [];
  const requests: number[] = [];
  let active = 0;
  let peak = 0;
  const view = new BookWindow(
    {
      async loadBookChapters() {
        throw new Error("Windowed readers must not load the full book");
      },
      async loadBookWindow(_, request: ReaderWindowRequest) {
        if (request.mode === "contents") return { toc };
        if (request.mode === "open") return { toc, windowId: "opening", ...opening };
        const index = request.chapterIndex;
        requests.push(index);
        const windowId = `body-${index}-${requests.length}`;
        acquired.push(windowId);
        peak = Math.max(peak, ++active);
        // All requests in the same navigation burst contend before any IPC result returns.
        await Promise.resolve();
        active--;
        return { chapters: [chapter(index)], windowId };
      },
      async releaseBookWindow(bookId, id) {
        released.push(`${bookId}/${id}`);
      },
    },
    "book",
  );
  return {
    view,
    requests,
    released,
    peak: () => peak,
    close() {
      view.close();
      view.close();
      expect(released.slice().sort()).toEqual(acquired.map((id) => "book/" + id).sort());
      expect(view.chapters).toEqual([]);
    },
  };
}

const opening = { mode: "open", chapterIndex: 2 } as const;

describe("从导入到换章", () => {
  it("keeps both readable books and reports every failed selection, even when all fail", async () => {
    const port = browserPort();
    const reports: string[] = [];
    const stop = onImportFailures((report) => reports.push(importFailureNotice(report)));
    const empty = new File([], "空.txt");
    const invalid = new File(["x"], "图片.png");
    try {
      const books = await port.importBrowserFiles(
        [new File(["开篇"], "第一本.txt"), invalid, empty, new File(["结尾"], "第二本.md")],
        "copy",
      );
      expect(books.map((book) => book.title)).toEqual(["第一本", "第二本"]);
      await expect(port.importBrowserFiles([invalid, empty], "copy")).rejects.toThrow();
      const details = "\n图片.png · 不支持此文件格式\n空.txt · 文件没有可读内容";
      expect(reports).toEqual([
        "已导入 2 本书，另有 2 个文件未导入" + details,
        "2 个文件未导入" + details,
      ]);
    } finally {
      stop();
    }
  });

  it("opens both persisted TXT bytes and Markdown chapters and relocates a search hit", async () => {
    const port = browserPort();
    const imported = await port.importBrowserFiles(
      [
        new File(["\uFEFF第一章 起\r\n河边\r\n第二章 归\r\n𠮷野的灯塔"], "归途.txt"),
        new File(["# 起\n河边\n\n## 归\n𠮷野的灯塔"], "夜航.md"),
      ],
      "copy",
    );
    expect(imported.map((b) => b.format)).toEqual(["TXT", "MD"]);
    const shelf = await port.listShelfBooks();
    expect(shelf.map((b) => b.id).sort()).toEqual(imported.map((b) => b.id).sort());
    for (const book of shelf) {
      const view = new BookWindow(port, book.id);
      expect(await view.open({ mode: "open", chapterIndex: 0 })).toBe(true);
      expect(view.chapters).toHaveLength(2);
      expect((await view.load(1))?.paragraphs.at(-1)?.text).toBe("𠮷野的灯塔");
      const hits = await port.searchFullText("灯塔", book.id);
      expect(hits).toHaveLength(1);
      expect(resolveLocation(hits[0]!, view.chapters)).toMatchObject({
        kind: "sentence",
        position: { chapterIndex: 1, startUtf16: "𠮷野的".length },
      });
      view.close();
    }
  });

  it("prefetches by directory order, coalesces demand and releases only the cold body", async () => {
    const { view, requests, released, close } = nativeWindow();
    await view.open(opening);
    await view.load({ from: 0, prefetch: 1 });
    const backwards = view.load({ from: 2, prefetch: -1 });
    const duplicate = view.load({ from: 2, prefetch: -1 });
    await Promise.all([backwards, duplicate, view.load(0)]);
    expect(requests).toEqual([0]);
    view.activate(2);
    expect((await view.load({ from: 2, prefetch: 1 }))?.index).toBe(4);
    view.activate(4);
    await view.load({ from: 4, prefetch: 1 });
    expect(requests).toEqual([0, 4, 6]);
    expect(released).toEqual(["book/body-0-1"]);
    expect(view.chapters.map((c) => c.key)).toEqual(toc.map((c) => c.key));
    expect(view.chapters.filter((c) => !c.deferred).map((c) => c.index)).toEqual([2, 4, 6]);
    close();
  });

  it("discards superseded prefetch results when the reader reverses direction", async () => {
    const { view, requests, released, peak, close } = nativeWindow();
    await view.open(opening);
    const next = view.load({ from: 2, prefetch: 1 });
    const previous = view.load({ from: 2, prefetch: -1 });
    expect(await next).toBeUndefined();
    expect((await previous)?.index).toBe(0);
    expect(requests).toEqual([4, 0]);
    expect(peak()).toBeLessThanOrEqual(2);
    expect(released).toEqual(["book/body-4-1"]);
    expect(view.chapters.find((c) => c.index === 4)?.deferred).toBe(true);
    close();
  });

  it("bounds concurrent misses, honors the last jump and releases late replies after closing", async () => {
    const { view, peak, requests, close } = nativeWindow();
    await view.open(opening);
    const burst = [4, 6, 8, 10, 12, 14, 16].map((index) => view.load(index));
    const results = await Promise.all(burst);
    expect(results.slice(0, -1).every((result) => result === undefined)).toBe(true);
    expect(requests).toEqual([4, 16]);
    expect(results.at(-1)?.index).toBe(16);
    expect(view.chapters.filter((c) => !c.deferred).length).toBeLessThanOrEqual(3);
    const pending = view.load(0);
    view.close();
    expect(await pending).toBeUndefined();
    close();
    expect(peak()).toBe(1);
  });

  it.each([
    ["empty", []],
    ["deferred", [{ ...chapter(2, []), deferred: true }]],
  ] as const)(
    "recovers the %s opening from the directory without leaking its handle",
    async (_, chapters) => {
      const { view, close } = nativeWindow({ chapters });
      expect(await view.open(opening)).toBe(true);
      const body = await view.load(2);
      expect(body?.deferred).toBeFalsy();
      expect(body?.paragraphs[0]?.text).toBe("正文第2段");
      close();
    },
  );
});

const part = (paragraphIndex: number, startUtf16: number, endUtf16: number) => ({
  paragraphIndex,
  startUtf16,
  endUtf16,
});

function markedPassage() {
  const body = chapter(2, ["𠮷野的风", "藏在树后", "直到天亮"]);
  const paragraphs = body.paragraphs.map((p) => ({ ...p, hasHeimu: p.index !== 0 }));
  const lines = new Map(paragraphs.map((p) => [p.index, p]));
  const quote = selectionText(lines, [part(0, 2, 5), part(1, 0, 4), part(2, 0, 2)])!;
  const mark: ReaderHighlightMark = {
    id: "m",
    bookId: "book",
    bookTitle: "夜航",
    bookAuthor: "",
    chapterIndex: body.index,
    chapterKey: body.key,
    chapterTitle: body.title,
    note: "保留这条笔记",
    color: "red",
    style: "fill",
    visibility: "private_self",
    anchorState: "attached",
    createdAt: "2026-01-01",
    updatedAt: "2026-01-01",
    ...quote,
  };
  return { body: { ...body, paragraphs }, mark };
}

describe("选区、原文与书摘", () => {
  it("retains the legacy color and anchors when a custom color is unavailable", async () => {
    const port = browserPort();
    const { mark } = markedPassage();
    window.localStorage.setItem("ps_v3_marks", JSON.stringify([mark]));
    expect(await port.listMarks("book")).toEqual([mark]);
    await port.upsertMark({ ...mark, customColor: "#f1ac08" });
    expect(await port.listMarks("book")).toMatchObject([
      { color: "red", customColor: "#F1AC08", spans: mark.spans },
    ]);
    await expect(port.upsertMark({ ...mark, customColor: "#123;" })).rejects.toThrow();
    window.localStorage.setItem(
      "ps_v3_marks",
      JSON.stringify([{ ...mark, customColor: "url(x)" }]),
    );
    expect(await port.listMarks("book")).toEqual([mark]);
  });
  it("keeps sibling bookmarks when adding twice or removing an exact ID", async () => {
    const port = browserPort();
    const [book] = await port.importBrowserFiles(
      [new File(["# 归途\n𠮷野的风\n山间的灯塔"], "夜航.md")],
      "copy",
    );
    const [body] = await port.loadBookChapters(book!.id);
    const ref = {
      bookId: book!.id,
      chapterIndex: body!.index,
      chapterKey: body!.key,
      chapterTitle: body!.title,
    };
    const first = { ...ref, paragraphIndex: 0, startUtf16: 2, offsetUtf16: 1, excerpt: "野的风" };
    const sibling = { ...ref, paragraphIndex: 1, offsetUtf16: 3, excerpt: "灯塔" };
    await port.toggleBookmark(first);
    await port.toggleBookmark(sibling);
    await port.toggleBookmark(first);
    const bookmarks = await port.listBookmarks(book!.id);
    expect(bookmarks).toHaveLength(2);
    const original = bookmarks.find((item) => item.paragraphIndex === 0)!;
    const retained = bookmarks.find((item) => item.paragraphIndex === 1)!;
    expect(original.startUtf16).toBe(2);
    expect(retained.startUtf16).toBe(3);
    // An explicit ID takes precedence even if the viewport has moved to the sibling.
    await port.toggleBookmark({ ...sibling, bookmarkId: original.id });
    await port.toggleBookmark({ ...sibling, bookmarkId: original.id });
    expect(await port.listBookmarks(book!.id)).toEqual([retained]);
  });

  it("round-trips a cross-paragraph anchor in UTF-16 and refuses drift in a later span", () => {
    const { body, mark } = markedPassage();
    const saved: ReaderHighlightMark = JSON.parse(JSON.stringify(mark));
    expect(saved.exact).toBe("野的风\n藏在树后\n直到");
    expect(projectMarks(body, [saved]).map((m) => m.exact)).toEqual(saved.exact.split("\n"));
    const locator = buildReaderNoteLocation(saved);
    expect(locator.spans).not.toBe(saved.spans);
    expect(validateReaderNoteLocation(locator, body)).toMatchObject({
      exact: saved.exact,
      startUtf16: 2,
      spans: saved.spans,
    });
    const jump = resolveLocation({ ...locator, chapterIndex: saved.chapterIndex }, [body]);
    expect(jump).toMatchObject({
      kind: "sentence",
      position: { paragraphIndex: 0, startUtf16: 2 },
    });
    expect(body.paragraphs[0]!.text.slice(jump.position?.startUtf16)).toBe("野的风");
    const edited = chapter(2, ["𠮷野的风", "藏在树后", "不同的文字"]);
    expect(validateReaderNoteLocation(locator, edited)).toBeNull();
    expect(resolveLocation(saved, [edited]).kind).toBe("chapter");
    expect(projectMarks(edited, [saved])).toEqual([]);
  });

  it("keeps the whole ruby base under a single reading across style and cue boundaries", () => {
    const text = "望𠮷野山";
    function element(nodeName: string, ...children: (string | MarkupNode)[]): MarkupNode {
      return {
        nodeName,
        nodeType: 1,
        nodeValue: null,
        childNodes: children.map((child) =>
          typeof child === "string"
            ? { nodeType: 3, nodeName: "#text", nodeValue: child, childNodes: [] }
            : child,
        ),
      };
    }
    const base = element(
      "ruby",
      element("em", "𠮷"),
      "野",
      element("rp", "("),
      element("rt", "よしの"),
      element("rp", ")"),
    );
    const rich = alignMarkup(element("p", "望", base, "山"), chapter(2, [text]).paragraphs)?.get(0);
    expect(rich?.rubies).toEqual([{ start: 1, end: 4, text: "よしの" }]);
    const groups = inlineGroups(0, text.length, rich, { start: 3, end: 5 });
    const ruby = groups.filter((g) => g.ruby);
    expect(ruby.map((g) => g.ruby)).toEqual(["よしの"]);
    expect(ruby[0]!.pieces.map((p) => text.slice(p.start, p.end))).toEqual(["𠮷", "野"]);
    expect(
      groups
        .flatMap((g) => g.pieces)
        .map((p) => text.slice(p.start, p.end))
        .join(""),
    ).toBe(text);
  });

  it.each(["𠮷", "e\u0301", "👩‍👧", "🇨🇳"])("snaps both sentence edges at %s", (cluster) => {
    const text = cluster + "灯火映在远处的海面上。";
    const boundaries = new Intl.Segmenter("zh", { granularity: "grapheme" });
    for (const [line, offset] of [
      [text, 1],
      ["海".repeat(159) + text, 0],
    ] as const) {
      const cue = sentenceFrom(line, offset)!;
      const stops = new Set([...boundaries.segment(line)].map((s) => s.index).concat(line.length));
      expect(stops.has(cue.start) && stops.has(cue.end)).toBe(true);
      if (offset) expect(line.slice(cue.start, cue.end)).toContain("灯火");
      else expect(cue.end).toBe(159);
      expect(cue.end - cue.start).toBeLessThanOrEqual(160);
    }
  });

  it("keeps capped search results distinct from proof of a first occurrence", async () => {
    const port = browserPort();
    const [book] = await port.importBrowserFiles(
      [new File([Array.from({ length: 90 }, (_, i) => `灯塔在第${i}段`).join("\n")], "海岸.md")],
      "copy",
    );
    const hits = await port.searchFullText("灯塔", book!.id);
    expect(hits).toHaveLength(80);
    const unsorted: SearchHit[] = hits.slice().reverse();
    const split = splitHits(unsorted, hits[42]!);
    expect(split.earlier).toEqual(hits.slice(0, 42).reverse());
    expect(split.later).toEqual(hits.slice(43));
    expect(unsorted[0]).toBe(hits.at(-1));
    expect(splitHits(hits, hits[0]!)).toMatchObject({ earlier: [], earlierUnknown: true });
    const short = hits.slice(0, 2);
    expect(splitHits(short, hits[0]!).earlierUnknown).toBe(false);
    expect(splitHits(Object.assign(short, { hasMore: true }), hits[0]!).earlierUnknown).toBe(true);
  });

  it("rechecks every manual 黑幕 at share time and blocks withdrawn books immediately", () => {
    const { body, mark } = markedPassage();
    const revealed = new Set([1]);
    const track = {
      querySelector(selector: string) {
        const line = body.paragraphs.find((p) => selector === `[data-para-index="${p.index}"]`);
        if (!line) return null;
        return {
          closest: (parent: string) =>
            parent === ".ps-heimu" && line.hasHeimu
              ? { dataset: { revealed: String(revealed.has(line.index)) } }
              : null,
        };
      },
    };
    const canvas = {
      dataset: { readerBook: mark.bookId, readerChapter: String(body.index) },
      querySelector: (selector: string) => (selector === ".reader-track" ? track : null),
    };
    vi.stubGlobal("document", {
      querySelectorAll: (selector: string) =>
        selector === ".ps-reader-root .reader-canvas" ? [canvas] : [],
    });
    const preview = (withdrawn: boolean, marks: ReaderHighlightMark[] = [mark]) =>
      readerExcerptProps(
        {
          book: {
            id: mark.bookId,
            origin: "coreading",
            bindingStatus: "ready",
            coReadingTakenDown: withdrawn,
          },
          chapters: [body],
          marks,
          isLoggedIn: true,
        } as unknown as Parameters<typeof readerExcerptProps>[0],
        { ...mark, revealed: true, mark },
      );
    expect(quoteIsVisible("book", body, mark)).toBe(false);
    expect(preview(false).source.heimuLocked).toBe(true);
    revealed.add(2);
    const { source, quote, note } = preview(false);
    expect(note).toBeUndefined();
    expect(validateExcerptSource({ ...source, quote })).toBeNull();
    expect(preview(false, []).source.available).toBe(false);
    canvas.dataset.readerBook = "other-book";
    expect(validateExcerptSource({ ...source, quote })).not.toBeNull();
    canvas.dataset.readerBook = mark.bookId;
    revealed.delete(1);
    expect(source.isVisible?.()).toBe(false);
    expect(validateExcerptSource({ ...source, quote })).not.toBeNull();
    revealed.add(1);
    const denied = preview(true);
    expect(denied.source).toMatchObject({ revoked: true, available: false });
    expect(validateExcerptSource({ ...denied.source, quote })).not.toBeNull();
    expect(denied.note).toBeUndefined();
    expect(mark.note).toBe("保留这条笔记");
  });

  it("D94 permits late enrollment and soft-deleted member access, with no revocation grace", () => {
    const book = bookFromRow({ status: "concluded", id: "book" });
    expect(readingPredicates(book, true, false).enrollment).toBe(true);
    const hidden = { ...book, deleted_at: "2026-01-01" };
    expect(readingPredicates(hidden, true, true)).toMatchObject({
      public: false,
      body: true,
      enrollment: false,
      interaction: true,
    });
    expect(readingPredicates(hidden, true, false).body).toBe(false);
    for (const override of [
      { status: "taken_down" },
      { taken_down_at: "now" },
      { deleted_from_status: "taken_down" },
    ] as const) {
      expect(readingPredicates({ ...book, ...override }, true, true)).toEqual({
        public: false,
        overview: false,
        body: false,
        enrollment: false,
        interaction: false,
      });
    }
  });
});

function preview(entityLabel: string, localText: string, remoteText: string) {
  return conflictPreview({
    id: "edit",
    entityLabel,
    bookTitle: "夜航",
    localText,
    remoteText,
    localUpdatedAt: "2026-01-01",
    remoteUpdatedAt: "2026-01-02",
  });
}

describe("同步冲突与纸色", () => {
  it.each(["2026", "https://example.invalid/notes/8", "const page_index = 1;"])(
    "preserves plain note %s and extracts a readable structured summary",
    (text) => {
      expect(
        preview("marks", text, JSON.stringify({ book_title: "夜航", exact: "海风", note: "再读" })),
      ).toMatchObject({
        label: "划线与笔记",
        local: text,
        remote: "《夜航》\n「海风」\n再读",
        copyOnly: false,
      });
    },
  );
  it("summarizes non-note records and never exposes serialized rows or SQL", () => {
    expect(preview("reading_progress", '{"fraction":0.375}', '{"deleted_at":"now"}')).toMatchObject(
      { local: "已读 37.5%", remote: "此记录已删除", copyOnly: true },
    );
    expect(preview("reading_sessions", '{"reading_seconds":125}', "raw")).toMatchObject({
      local: "阅读 2 分 5 秒",
      remote: "阅读时长发生变化",
    });
    const safe = preview("notes", "SELECT * FROM reading_progress", '{"row_id":"hidden"}');
    for (const side of [safe.local, safe.remote]) {
      expect(side).toMatch(/\p{Script=Han}/u);
      expect(side).not.toMatch(/SELECT|reading_progress|row_id|hidden|[{}]/i);
    }
  });
  it("preserves sparse v2 preferences across legacy saves, per-field resets and old clients", async () => {
    const port = browserPort();
    const ls = window.localStorage;
    ls.setItem("ps_v3_books", JSON.stringify([{ id: "illustrated", origin: "local" }]));
    ls.setItem("ps_v3_typography", JSON.stringify({ twoColumnDesktop: false, fontSizePx: 21 }));
    const old = await port.getTypographyPrefs();
    expect(old.typographyV2).toBeUndefined();
    await port.saveTypographyPrefs({
      ...old,
      typographyV2: { version: 2, font: { weight: 550 }, layout: { columns: "auto" } },
    });
    await port.saveTypographyPrefs({ ...old, dayPaper: "sage" });
    expect((await port.getTypographyPrefs()).typographyV2?.font?.weight).toBe(550);
    await port.patchBookTypography("illustrated", {
      spreadColumns: 2,
      typographyV2: { version: 2, layout: { columns: "double", margins: { left: 0 } } },
    });
    await port.patchBookTypography("illustrated", {
      typographyV2: { version: 2, layout: { margins: { right: 15 } } },
    });
    await port.patchBookTypography("illustrated", { fontSizePx: 20 });
    expect(await port.patchBookTypography("illustrated", { resetField: "columns" })).toEqual({
      fontSizePx: 20,
      typographyV2: { version: 2, layout: { margins: { left: 0, right: 15 } } },
    });
    expect(await port.patchBookTypography("illustrated", null)).toBeNull();
    expect(await port.getBookTypography("illustrated")).toBeNull();
    const future = JSON.stringify({ version: 3, unknown: true });
    ls.setItem("ps_v3_typography.v2", future);
    await port.saveTypographyPrefs(await port.getTypographyPrefs());
    expect(ls.getItem("ps_v3_typography.v2")).toBe(future);
  });
  it("syncs new readers with the APP interface paper across both Bookshelf and Library readers", async () => {
    const port = browserPort();
    const fresh = await port.getTypographyPrefs();
    expect(fresh.dayPaper).toBe("app");
    expect(fresh.nightPaper).toBe("app");
    const appDay = resolveReadingPaperPalette({
      ...fresh,
      isDark: false,
      interfacePaper: "porcelain",
    });
    expect(appDay.key).toBe("porcelain");
    expect(appDay.followsApp).toBe(true);
    expect(appDay.sheet).toBe("#f2ede4");
    expect(resolveShellSurfaceHex("porcelain", false)).toBe("#efebe3");
    const fixed = { ...fresh, dayPaper: "porcelain" as const, isDark: false };
    expect(resolveReadingPaperPalette({ ...fixed, interfacePaper: "porcelain" }).followsApp).toBe(
      false,
    );
    expect(resolveReadingPaperPalette({ ...fixed, interfacePaper: "gallery" }).sheet).toBe(
      appDay.sheet,
    );
    await port.saveTypographyPrefs({ ...fresh, dayPaper: "sage" });
    const saved = await port.getTypographyPrefs();
    expect(saved.dayPaper).toBe("sage");
    expect(resolveShellSurfaceHex("gallery", true)).toBe("#0b0b0c");
    expect(
      resolveReadingPaperPalette({ ...saved, isDark: false, interfacePaper: "washi" }).key,
    ).toBe("sage");
  });
  it("switches effective palettes with the system and clears Extra-Dim on return to day", () => {
    const prefs = {
      themePreference: "system",
      dayPaper: "app",
      nightPaper: "app",
      extraDim: 0,
      appearanceRevision: 0,
    } as const;
    const dim = changeTheme(prefs, { type: "dim", value: 45 });
    const day = changeTheme(dim, { type: "theme", value: "light" });
    for (const [state, systemTheme, expectedTheme] of [
      [prefs, "light", "light"],
      [prefs, "dark", "dark"],
      [dim, "light", "dark"],
      [day, "dark", "light"],
    ] as const) {
      const theme = deriveEffectiveTheme({ ...state, systemTheme });
      expect(theme).toBe(expectedTheme);
      const palette = resolveReadingPaperPalette({
        ...state,
        isDark: theme === "dark",
        interfacePaper: "gallery",
      });
      expect(palette.key).toBe("gallery");
      expect(palette.followsApp).toBe(true);
      expect(palette.theme).toBe(theme);
      expect(palette.extraDim).toBe(state.extraDim);
      if (state === dim) {
        const vars = getReadingSurfaceCssVars(palette);
        expect(vars["--zone-salon-ink"]).toBe(palette.salonText);
        for (const background of [palette.sheet, palette.whisper]) {
          expect(
            (luminance(palette.salonText) + 0.05) / (luminance(background) + 0.05),
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });
});

// Locked Proposal B paper palettes, independent of the runtime token tables.
// Colors: page, sheet, whisper, rail, primary, secondary, muted, control.
// prettier-ignore
const interfacePapers = [
  { key: "washi", isDark: false, label: "暖白", colors: ["#f5f4f0", "#fcfbf8", "#eae9e3", "#efeee9", "#1c1c1a", "#4b4b48", "#605f5b", "#767570"] },
  { key: "washi", isDark: true, label: "暖灰", colors: ["#181716", "#222120", "#2b2a28", "#131211", "#e7e5e1", "#b9b7b3", "#a4a29e", "#898783"] },
  { key: "porcelain", isDark: false, label: "浅米", colors: ["#efebe3", "#f8f5ef", "#e5dfd4", "#e8e3d9", "#1f1d1a", "#4d4944", "#5d5851", "#716c65"] },
  { key: "porcelain", isDark: true, label: "深灰", colors: ["#141416", "#1e1e21", "#27272b", "#101012", "#e5e5e7", "#b7b7bc", "#a0a0a6", "#85858b"] },
  { key: "dawn", isDark: false, label: "冷白", colors: ["#eef2f6", "#f8fafc", "#e3e9f0", "#e7ecf2", "#191e23", "#464c52", "#5b6167", "#70777d"] },
  { key: "dawn", isDark: true, label: "冷灰", colors: ["#13171c", "#1c2128", "#252b33", "#0f1217", "#e1e7ee", "#b4bcc4", "#9aa3ac", "#838c95"] },
  { key: "gallery", isDark: false, label: "纯白", colors: ["#f4f4f5", "#ffffff", "#e9e9ec", "#ececee", "#18181b", "#49494e", "#606065", "#76767b"] },
  { key: "gallery", isDark: true, label: "纯黑", colors: ["#0b0b0c", "#161618", "#202024", "#070708", "#e6e7e9", "#b4b5b9", "#96979c", "#7b7c81"] },
] as const;

// Colors: sheet, whisper, primary, secondary, muted, control, display red, text red, salon, yellow.
// prettier-ignore
const readingPapers = [
  { key: "washi", isDark: false, label: "暖白", colors: ["#faf8f4", "#f1efe9", "#1c1c1a", "#4b4b48", "#605f5b", "#767570", "#ad322a", "#972720", "#255b51", "#845c00"] },
  { key: "porcelain", isDark: false, label: "浅米", colors: ["#f2ede4", "#eae4da", "#1f1d1a", "#4d4944", "#5d5851", "#716c65", "#ad322a", "#962720", "#245a51", "#835b00"] },
  { key: "dawn", isDark: false, label: "冷白", colors: ["#f1f4f8", "#e8ecf1", "#191e23", "#464c52", "#595f65", "#70777d", "#ad322a", "#972720", "#255b52", "#845c00"] },
  { key: "gallery", isDark: false, label: "素白", colors: ["#ffffff", "#f4f4f6", "#18181b", "#49494e", "#606065", "#76767b", "#b0322a", "#982820", "#265d53", "#865d00"] },
  { key: "warm", isDark: false, label: "米黄", colors: ["#f4ebd5", "#ece2cb", "#211e17", "#4d493f", "#5d584d", "#716b5e", "#aa3028", "#94251e", "#23574e", "#805800"] },
  { key: "sepia", isDark: false, label: "浅棕", colors: ["#eae0d1", "#e2d7c7", "#211d18", "#4b443e", "#595249", "#6c655c", "#a52e26", "#90231c", "#21544a", "#7c5500"] },
  { key: "sage", isDark: false, label: "浅绿", colors: ["#e9f2ec", "#e0eae3", "#19201c", "#444e49", "#545f58", "#6f7973", "#ad322a", "#962720", "#245a51", "#835b00"] },
  { key: "mist", isDark: false, label: "浅灰", colors: ["#e9ecef", "#e0e4e8", "#1b1e22", "#474c51", "#565b61", "#70757b", "#aa3028", "#94251e", "#23574e", "#805800"] },
  { key: "washi", isDark: true, label: "暖灰", colors: ["#1a1816", "#242220", "#e7e5e1", "#b9b7b3", "#9c9a96", "#83817d", "#d67066", "#f4aaa1", "#89cabd", "#ddb052"] },
  { key: "porcelain", isDark: true, label: "深灰", colors: ["#141415", "#1e1e20", "#e5e5e7", "#b7b7bc", "#99999f", "#808086", "#d46d63", "#f2a79e", "#86c7ba", "#ddb052"] },
  { key: "dawn", isDark: true, label: "冷灰", colors: ["#14181d", "#1d2228", "#e1e7ee", "#b4bcc4", "#969fa8", "#7e8790", "#d46d63", "#f2a79e", "#86c7ba", "#ddb052"] },
  { key: "gallery", isDark: true, label: "纯黑", colors: ["#0b0b0c", "#161618", "#e6e7e9", "#b4b5b9", "#96979c", "#7b7c81", "#cc645a", "#eea197", "#80c1b4", "#ddb052"] },
  { key: "charcoal", isDark: true, label: "炭灰", colors: ["#202124", "#2a2b2f", "#e6e7eb", "#bbbdc3", "#a1a3a9", "#87898f", "#d9746a", "#f5afa6", "#8ecec1", "#dfb45a"] },
  { key: "warm", isDark: true, label: "暖褐", colors: ["#221e1a", "#2c2722", "#e9e4dd", "#c0b9b1", "#a49e96", "#89837b", "#da756b", "#f6b0a7", "#8fcfc2", "#e0b55c"] },
  { key: "sage", isDark: true, label: "墨绿", colors: ["#19201d", "#222b27", "#e2e9e5", "#b8c1bc", "#9da6a1", "#838c87", "#d77268", "#f4aca3", "#8ccdc0", "#deb257"] },
  { key: "indigo", isDark: true, label: "深蓝", colors: ["#171c24", "#20262f", "#e1e7ef", "#b6bec8", "#9ba3ad", "#818a94", "#d77268", "#f4aca3", "#8ccdc0", "#deb257"] },
] as const;

function cssRule(css: string, selector: string) {
  const body = css.split(selector)[1]?.match(/^[^{}]*\{([^{}]*)\}/)?.[1];
  expect(body, selector).toBeDefined();
  return body!;
}

describe("locked interface and reading papers", () => {
  const css = clientSource("styles/v3-tokens.css");

  it.each(interfacePapers)(
    "matches shell and rail colors for $key ($label)",
    ({ key, isDark, label, colors }) => {
      const paper = INTERFACE_PAPERS.find((entry) => entry.key === key)!;
      const mode = isDark ? "night" : "day";
      const [page, sheet, whisper, rail, ink] = colors;
      expect(paper[isDark ? "nightLabel" : "dayLabel"]).toBe(label);
      expect(paper[mode]).toMatchObject({ page, sheet, whisper, ink });
      expect(resolveShellSurfaceHex(key, isDark)).toBe(page);
      expect(resolveRailSurfaceHex(key, isDark)).toBe(rail);

      const selector = `:root${isDark ? '[data-theme="dark"]' : ""}[data-paper="${key}"]`;
      const rule = cssRule(css, selector);
      const properties = [
        "--bg-page",
        "--bg-sheet",
        "--bg-whisper",
        "--ps-surface-rail",
        "--ink-primary",
        "--ink-secondary",
        "--ink-muted",
        "--border-control",
      ];
      expect(
        properties.map((name) => rule.match(new RegExp(name + ":\\s*(#[a-f0-9]+)"))?.[1]),
      ).toEqual(colors);
    },
  );

  it.each(readingPapers)("binds all reading colors for $key ($label)", (paper) => {
    const { isDark, key, label, colors } = paper;
    const palette = resolveReadingPaperPalette({
      isDark,
      dayPaper: isDark ? "default" : key,
      nightPaper: isDark ? key : "default",
      extraDim: 0,
    });
    const [
      sheet,
      whisper,
      ink1,
      ink2,
      ink3,
      borderControl,
      redDisplay,
      redText,
      salonText,
      yellowMark,
    ] = colors;
    expect(palette).toMatchObject({
      key,
      label,
      sheet,
      whisper,
      ink1,
      ink2,
      ink3,
      borderControl,
      redDisplay,
      redText,
      salonText,
      yellowMark,
    });
    expect(getReadingSurfaceCssVars(palette)).toMatchObject({
      "--bg-page": sheet,
      "--bg-sheet": sheet,
      "--bg-whisper": whisper,
      "--ink-primary": ink1,
      "--ink-secondary": ink2,
      "--ink-muted": ink3,
      "--border-control": borderControl,
      "--accent-vermilion": redDisplay,
      "--accent-vermilion-ink": redText,
      "--zone-salon-ink": salonText,
      "--ps-mark-yellow": yellowMark,
    });
  });

  for (const paper of readingPapers) {
    if (!paper.isDark) continue;
    const nightPaper = paper.key;
    it.each([15, 30, 45] as const)(`solves ${nightPaper} at %i%% Extra-Dim`, (extraDim) => {
      const prefs = { isDark: true, dayPaper: "default", nightPaper } as const;
      const base = resolveReadingPaperPalette({ ...prefs, extraDim: 0 });
      const solved = solveExtraDim(base, extraDim);
      const palette = resolveReadingPaperPalette({ ...prefs, extraDim });
      expect(palette).toMatchObject({
        key: nightPaper,
        extraDim,
        sheet: solved.sheet,
        ink1: solved.body,
        ink2: solved.secondary,
        ink3: solved.muted,
        redText: solved.shared,
        salonText: solveExtraDim({ ...base, ink1: base.salonText }, extraDim).body,
      });
      const vars = getReadingSurfaceCssVars(palette);
      expect(vars["--ps-fill-strength"]).toBe("7%");
      expect(vars["--zone-salon-ink"]).toBe(palette.salonText);
      for (const bg of [palette.sheet, palette.whisper]) {
        expect(contrast(palette.salonText, bg)).toBeGreaterThanOrEqual(4.5);
      }
      expect(new Set(solved.states.map(({ color }) => color))).toEqual(
        new Set(["red", "green", "yellow", "gray"]),
      );
      for (const { color, stroke, bg } of solved.states) {
        expect(vars[`--ps-mark-${color}`]).toBe(stroke);
        expect(vars[`--ps-fill-${color}`]).toBe(
          { red: "#d7a6a2", green: "#91c0b0", yellow: "#d6bf8a", gray: "#afb6c3" }[color],
        );
        expect(contrast(stroke, bg)).toBeGreaterThanOrEqual(3);
        for (const ink of [palette.ink1, palette.ink2, palette.ink3]) {
          expect(contrast(ink, bg)).toBeGreaterThanOrEqual(4.5);
        }
      }
    });
  }
});

function contrast(a: string, b: string) {
  const l1 = luminance(a);
  const l2 = luminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function luminance(hex: string) {
  expect(hex).toMatch(/^#[0-9a-f]{6}$/i);
  return [0.2126, 0.7152, 0.0722].reduce((sum, weight, i) => {
    const value = parseInt(hex.slice(1 + 2 * i, 3 + 2 * i), 16) / 255;
    return sum + weight * (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  }, 0);
}

describe("Wave 8 bookshelf, community and profile journeys", () => {
  it("keeps the redesigned shelf, community and catalog copy direct", () => {
    const emptyHero = clientSource("features/bookshelf/BookshelfEmptyHero.tsx");
    expect(emptyHero).toContain("书架还是空的");
    expect(emptyHero).toContain("浏览器支持 TXT 和 Markdown");
    expect(emptyHero).toContain("支持 EPUB、TXT、MD、MOBI、AZW3、CBZ、ZIP");
    expect(emptyHero).toContain("导入本地电子书");
    expect(emptyHero).toContain("去共读室看看");
    expect(emptyHero).toContain("从云盘恢复");
    const importButton = emptyHero.match(/<button\b[^>]*onClick=\{onImport\}[^>]*>/)?.[0];
    expect(importButton).toContain("ps-cta--hero");
    expect(importButton).not.toContain("bg-[var(--ink-primary)]");
    expect(emptyHero).not.toContain("ArictiaButton");

    const toolbar = clientSource("features/bookshelf/BookshelfToolbar.tsx");
    for (const label of [
      "书架",
      "导入",
      "搜索书架",
      "视图与排序",
      "显示视图",
      "排序方式",
      "管理分组",
    ]) {
      expect(toolbar).toContain(label);
    }
    expect(toolbar).toContain("rounded-[5px]");
    expect(toolbar).toContain("min-h-[44px]");

    const coReading = clientSource("features/coreading/CoReadingView.tsx");
    for (const label of [
      "共读",
      "想读",
      "共读分区",
      "刷新共读大厅",
      "刷新书友圈",
      "发摘句短评",
      "新建书单",
    ]) {
      expect(coReading).toContain(label);
    }

    const space = clientSource("features/powlshaw/PowlshawSpaceView.tsx");
    for (const label of [
      "破晓",
      "展厅",
      "文库",
      "搜索破晓内容",
      "刷新破晓内容",
      "搜索篇名或笔名",
    ]) {
      expect(space).toContain(label);
    }

    const catalog = clientSource("features/powlshaw/LibraryCatalogView.tsx");
    for (const label of [
      "筛选赛道",
      "全部赛道",
      "最近阅读",
      "正在加载文库…",
      "没有匹配的作品",
      "暂无作品",
      "刷新目录",
      "查看全部作品",
    ]) {
      expect(catalog).toContain(label);
    }
  });

  it("includes linked works in both thread and collection previews and detail views", () => {
    const entry = clientSource("features/powlshaw/SalonEntry.tsx");
    expect(entry).toContain('post.kind === "thread"');
    expect(entry).toContain("(post.linkedWorks ?? []).filter(");
    expect(entry).toContain("!isDeniedWork?.(work.slug.trim())");
    expect(entry).toMatch(/showLinkedWorks\s*=\s*collection\s*\|\|\s*thread/);
    expect(entry).toMatch(/showLinkedWorks\s*&&\s*inclusions\.length > 0/);
    expect(entry).toContain("preview ? works.slice(0, 3) : works");
    expect(entry).toContain("ps-salon-inclusions-preview");
    expect(entry).toContain("共 {works.length} 篇");
    expect(entry).toContain('className="ps-salon-inclusions"');
    expect(entry).toContain("onOpenWork(item)");
    expect(entry).toContain("item.curatorNote?.trim()");
    expect(entry).toContain("{item.curatorNote}");
  });

  it("uses pure typographic library rows with right-aligned word counts and keeps one-sided navigation directional", () => {
    const catalog = clientSource("features/powlshaw/LibraryCatalogView.tsx");
    const css = clientSource("features/powlshaw/powlshaw-editorial.css");
    const meta = catalog.match(/className="ps-entry-meta\b([\s\S]*?)<\/button>/)?.[1];
    expect(catalog).toContain('className="ps-library-subline');
    expect(catalog).not.toContain("ps-library-track");
    expect(catalog).toContain('part !== "佚名"');
    expect(meta).toContain("ps-library-author");
    expect(meta).toContain('work.wordCount.toLocaleString("zh-CN")');
    expect(cssRule(css, ".ps-library-entry .ps-entry-meta")).toMatch(/text-align:\s*(right|end);/);

    const drawers = clientSource("features/powlshaw/LibraryReaderDrawers.tsx");
    const adjacent = drawers.match(/className="ps-adjacent-works"([\s\S]*?)<\/div>/)?.[1];
    expect(adjacent).toContain("data-direction={key}");
    expect(adjacent).toContain('key === "prev" ? "上一篇" : "下一篇"');
    expect(adjacent).toContain("onRead(item)");
    expect(cssRule(css, '.ps-adjacent-works button[data-direction="prev"]')).toMatch(
      /text-align:\s*(left|start);/,
    );
    expect(cssRule(css, '.ps-adjacent-works button[data-direction="next"]')).toMatch(
      /text-align:\s*(right|end);/,
    );
  });

  it("keeps the typographic chapter ending outside the paginated reader track", () => {
    const canvas = clientSource("reader/ReaderCanvas.tsx");
    const reader = clientSource("reader/reader.css");
    expect(canvas).toContain('data-reader-ready="true"');
    expect(cssRule(reader, '.reader-canvas[data-reader-ready="true"] .reader-frame')).toContain(
      "var(--reader-inset-bottom)",
    );
    expect(cssRule(reader, ".reader-finis-title")).toContain("text-overflow: ellipsis");
    const track = canvas.indexOf('"reader-track"');
    const trackEnd = canvas.indexOf("</article>", track);
    expect(track).toBeGreaterThan(-1);
    expect(trackEnd).toBeGreaterThan(track);
    expect(canvas.match(/className="reader-finis"/g)).toHaveLength(1);
    expect(canvas.indexOf('className="reader-finis"')).toBeGreaterThan(trackEnd);
    const footer = canvas.match(/<footer\s+className="reader-finis"([\s\S]*?)<\/footer>/)?.[1];
    expect(footer).toContain("inert={!showFinis}");
    expect(footer).toContain("isLastChapter ? onFinish : onNext");
    expect(footer).not.toContain("reader-finis-kicker");
    expect(footer).toContain('isLastChapter ? "读完" : "下一章"');
    expect(footer).toContain("reader-finis-title");
    expect(footer).toContain('isLastChapter ? "check" : "arrow-right"');
    expect(footer).toContain("onDiscuss([-1])");
    expect(canvas).toContain("!showFinis &&");
    expect(reader).not.toContain("--reader-finis-h");
    expect(cssRule(reader, ".reader-finis button")).toContain("height: 26px");
    expect(cssRule(reader, ".reader-finis button::after")).toContain("min-height: 44px");
    expect(cssRule(reader, ".reader-folio")).toContain("height: 22px");
  });

  it("defaults WarmDrawer to browsing height and lifts the sheet above the keyboard", () => {
    const primitives = clientSource("components/primitives/index.tsx");
    const drawer = primitives.split("export function WarmDrawer(")[1]?.split("export function ")[0];
    expect(drawer).toContain('mobileHeight?: "browse" | "compact"');
    expect(drawer).toContain('mobileHeight = "browse"');
    expect(drawer).toContain("data-mobile-height={mobileHeight}");
    expect(drawer).toContain('paddingBottom: "var(--ps-overlay-bottom)"');
    const tokens = clientSource("styles/v3-tokens.css");
    expect(tokens).toMatch(
      /--ps-overlay-bottom:\s*max\(\s*var\(--ps-safe-bottom\),\s*var\(--ps-ime-bottom\),\s*var\(--ps-viewport-occlusion, 0px\)\s*\)/,
    );
    expect(tokens).toMatch(
      /--ps-overlay-available:\s*max\(0px,\s*calc\(100dvh - var\(--ps-overlay-top\) - var\(--ps-overlay-bottom\)\)/,
    );
    const styles = clientSource("styles/v3-client.css");
    for (const [mode, min, max] of [
      ["browse", 56, 92],
      ["compact", 34, 85],
    ] as const) {
      const panel = cssRule(styles, `.ps-sheet-panel[data-mobile-height="${mode}"]`);
      expect(panel).toContain(`min-height: min(${min}dvh, var(--ps-overlay-available))`);
      expect(panel).toContain(`max-height: min(${max}dvh, var(--ps-overlay-available))`);
    }
  });

  it("opens the settings index from the profile gear and uses the locked paper and archive labels", () => {
    const profile = clientSource("features/profile/ProfileDashboardView.tsx");
    const identity = clientSource("features/profile/ProfileIdentityCard.tsx");
    const settings = clientSource("features/profile/SettingsSheets.tsx");
    expect(identity).toContain('aria-label="设置"');
    expect(identity).toContain('name="settings"');
    expect(identity).toContain("onClick={onSettings}");
    expect(profile).toContain('onSettings={() => setPage("settings")}');
    expect(profile).toContain('settings: "设置与系统"');
    expect(profile).toMatch(/<SettingsSheets\b[^>]*\bonOpen=\{setPage\}/);
    expect(settings).toMatch(/page === "settings" && <SettingsIndex/);
    const index = settings
      .split("function SettingsIndex(")[1]
      ?.split("export function SettingsSheets")[0];
    for (const page of ["backup", "restore", "storage", "privacy", "about"]) {
      expect(index).toContain(`onOpen("${page}")`);
    }
    expect(settings).toContain('aria-label="返回设置与系统"');
    expect(profile).toContain('fromSettings={pageStack.at(-2) === "settings"}');
    expect(profile).toContain("setPageStack((stack) => stack.slice(0, -1))");
    expect(settings).toMatch(
      /fromSettings && \([\s\S]*?aria-label="返回设置与系统"\s+onClick=\{onClose\}/,
    );
    expect(profile).toContain('about: "关于破晓"');
    expect(profile).toContain('fonts: "本地阅读字体"');
    expect(profile).toContain('aria-label="界面纸色"');
    expect(profile).toContain("isDark ? paper.nightLabel : paper.dayLabel");
    expect(INTERFACE_PAPERS.find(({ key }) => key === "washi")?.nightLabel).toBe("暖灰");
    expect(profile + settings).not.toContain("炭灰");
    expect(clientSource("features/profile/ReadingCalendarCard.tsx")).toContain("全部笔记与划线");
    expect(clientSource("features/profile/AllNotesSheet.tsx")).toContain("全部笔记与划线");
  });

  it("exposes safe mirrors, fonts and cloud settings", () => {
    const settings = clientSource("features/profile/SettingsSheets.tsx");
    for (const label of [
      "高级 / 网络连接",
      "当前服务器",
      "服务器地址",
      "测试连接",
      "保存",
      "恢复默认",
      "导入字体文件 ＋",
    ]) {
      expect(settings).toContain(label);
    }
    expect(settings).toContain('placeholder={info.defaultOrigin || "https://powlshaw.com"}');
    expect(settings).toContain('aria-describedby="mirror-help"');
    expect(settings).toContain("请只使用可信的镜像。测试连接不会更改当前服务器。");
    expect(settings).toContain(
      'accept=".ttf,.otf,.woff,.woff2,.ttc,font/*,application/octet-stream"',
    );
    expect(settings).toContain("<LocalFontPicker");
    expect(settings).toContain("支持 TTF、OTF、WOFF、WOFF2 和 TTC 字体");
    expect(settings).toContain("每个文件不超过 96 MiB");
    expect(settings).toContain("[--ps-radius-drawer:18px]");

    const byos = clientSource("features/profile/ByosSyncSheet.tsx");
    expect(byos).toContain('title="跨设备云同步"');
    expect(byos).toContain("立即同步");
    expect(byos).toContain("选择你的个人云盘，在多台设备间同步进度、划线与笔记");
    expect(byos).toContain("PowlShaw 只能访问它在 Google Drive 中创建的文件");
    expect(byos).toContain("min-h-12");
  });

  it("keeps Ex-Libris on four papers with accessible coarse-pointer controls", () => {
    const excerpt = clientSource("reader/ExcerptAndLightbox.tsx");
    const bookplate = readFileSync(
      new URL("../packages/reader-core/src/bookplate.ts", import.meta.url),
      "utf8",
    );
    const tokens = clientSource("styles/v3-tokens.css");
    const clientStyles = clientSource("styles/v3-client.css");
    const themes = /const EXCERPT_THEMES\b[^=]*=\s*\[([\s\S]*?)\];/u.exec(excerpt)?.[1] ?? "";
    expect(Array.from(themes.matchAll(/key:\s*"([^"]+)"/gu), (match) => match[1])).toEqual([
      "washi",
      "vermilion",
      "inkstone",
      "celadon",
    ]);
    expect(Array.from(themes.matchAll(/label:\s*"([^"]+)"/gu), (match) => match[1])).toEqual([
      "素白",
      "暖纸",
      "墨黑",
      "浅青",
    ]);
    expect(excerpt).toContain('role="group" aria-label="纸色"');
    expect(excerpt).toContain("grid-cols-4");
    expect(excerpt).toContain("min-h-[44px] min-w-[44px]");
    expect(excerpt).toContain("rounded-[5px]");
    expect(excerpt).not.toContain("rounded-[5px]!");
    expect(bookplate).toContain("EX LIBRIS");
    expect(excerpt).not.toContain("素纸刊页");
    expect(tokens).toContain("--ps-touch-target: 44px");
    expect(tokens).toContain("--ps-radius-control: 5px");
    expect(tokens).toContain("--ps-radius-modal: 6px");
    expect(tokens).toContain("--ps-radius-drawer: 18px");
    expect(tokens).toContain("--ps-radius-switch: 9999px");
    expect(tokens).toContain("color-mix(in oklab");
    expect(clientStyles).toContain("@media (pointer: coarse)");
  });

  it("keeps journey sources in valid UTF-8 without a byte order mark", () => {
    for (const relativePath of [
      "features/bookshelf/BookshelfEmptyHero.tsx",
      "features/bookshelf/BookshelfToolbar.tsx",
      "features/coreading/CoReadingView.tsx",
      "features/powlshaw/PowlshawSpaceView.tsx",
      "features/powlshaw/LibraryCatalogView.tsx",
      "features/powlshaw/LibraryReaderDrawers.tsx",
      "features/powlshaw/SalonEntry.tsx",
      "features/profile/ProfileDashboardView.tsx",
      "features/profile/ProfileIdentityCard.tsx",
      "features/profile/ProfileShared.tsx",
      "features/profile/ReadingCalendarCard.tsx",
      "features/profile/AllNotesSheet.tsx",
      "features/profile/SettingsSheets.tsx",
      "features/profile/ByosSyncSheet.tsx",
      "features/profile/cloudPresets.ts",
      "features/coreading/readingDownloadFailure.ts",
      "components/primitives/index.tsx",
      "reader/ReaderCanvas.tsx",
      "reader/ExcerptAndLightbox.tsx",
    ]) {
      const bytes = readFileSync(join("apps/client/src", relativePath));
      expect(isUtf8(bytes), relativePath).toBe(true);
      expect(bytes.toString("utf8").charCodeAt(0), relativePath).not.toBe(0xfeff);
    }
  });
});

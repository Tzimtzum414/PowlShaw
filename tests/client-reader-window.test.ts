import { describe, expect, it, vi } from "vitest";
import { BookWindow, validChapter } from "../apps/client/src/reader/book-window";
import { resolveLocation } from "../apps/client/src/reader/readerAnchor";
import type {
  ReaderChapter,
  ReaderWindow,
  ReaderWindowRequest,
} from "../apps/client/src/ports/types";

function heading(index: number) {
  return {
    index,
    key: "k" + index,
    stableChapterKey: "k" + index,
    headingLevel: 2,
    depth: 1,
    title: "第" + index + "章",
    titleMetadata: {
      navigationTitle: "目录标题 " + index,
      source: "heading",
      display: "existing_heading",
      headingParagraphIndex: 0,
      headingLevel: 2,
      depth: 1,
    },
    contentVersion: 5,
    semanticGeneration: 7,
  } as const;
}

function chapter(index: number): ReaderChapter {
  return {
    ...heading(index),
    html: "",
    wordCount: 4,
    paragraphs: [{ id: "p", index: 0, text: "海上.灯光" }],
  };
}
const toc = Array.from({ length: 6 }, (_, i) => ({
  ...heading(i),
  wordCount: 100 + i,
}));
function load(index: number) {
  return { chapters: [chapter(index)], windowId: "img" + index };
}
function session(fetch: (index: number) => Promise<ReaderWindow> = async (i) => load(i)) {
  const release = vi.fn(async () => {});
  const view = new BookWindow(
    {
      async loadBookChapters() {
        throw new Error("unexpected full book");
      },
      async loadBookWindow(_, request: ReaderWindowRequest) {
        if (request.mode === "contents") return { toc };
        if (request.mode === "open") return { toc, ...load(request.chapterIndex) };
        return fetch(request.chapterIndex);
      },
      releaseBookWindow: release,
    },
    "local",
  );
  return { release, view };
}

describe("Reader windows", () => {
  it("evicts cold chapters without invalidating the previous page or changing directory order", async () => {
    const { view, release } = session();
    await view.open({ mode: "open", chapterIndex: 1 });
    expect(view.chapters.filter((ch) => !ch.deferred)).toEqual([chapter(1)]);
    expect(view.chapters[2]).toMatchObject({ ...heading(2), deferred: true, wordCount: 102 });
    await view.load(2);
    await view.load(3);
    view.activate(1);
    await view.load(4);
    expect(view.chapters[2]).toMatchObject({
      ...heading(2),
      deferred: true,
      wordCount: 4,
      html: "",
      paragraphs: [],
    });
    expect(view.chapters.map((ch) => ch.index)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(view.chapters.filter((ch) => !ch.deferred).map((ch) => ch.index)).toEqual([1, 3, 4]);
    expect(release).toHaveBeenCalledExactlyOnceWith("local", "img2");
    view.close();
    view.close();
    expect(release).toHaveBeenCalledTimes(4);
    expect(view.chapters).toEqual([]);
  });
  it("retains only lightweight chapter data after invalidation", () => {
    const owner = new AbortController();
    const loaded: ReaderChapter = {
      ...chapter(2),
      windowId: "page-2",
      windowGeneration: "bind-2",
      windowInvalidated: owner.signal,
      imageUrl: "psreader://page-2/cover",
      html: "<p>海上.灯光</p>",
      annotationBodies: { note: { id: "note", body: "原注" } },
    };
    expect(validChapter(loaded)).toBe(loaded);
    owner.abort();
    const entry = validChapter(loaded);
    expect(entry).toMatchObject({
      ...heading(2),
      deferred: true,
      wordCount: 4,
      html: "",
      paragraphs: [],
    });
    expect(entry.imageUrl).toBeUndefined();
    expect(entry.windowId).toBeUndefined();
    expect(entry.windowGeneration).toBeUndefined();
    expect(entry.windowInvalidated).toBeUndefined();
    expect(entry.annotationBodies).toBeUndefined();
  });

  it("drops and releases stale results after both a cached jump and closing the book", async () => {
    const { view, release } = session();
    await view.open({ mode: "open", chapterIndex: 1 });
    const slow = view.load(3);
    view.activate(1);
    expect(await slow).toBeUndefined();
    expect(view.chapters[3]!.deferred).toBe(true);
    const later = view.load(4);
    view.close();
    expect(await later).toBeUndefined();
    expect(release.mock.calls).toEqual([
      ["local", "img3"],
      ["local", "img1"],
      ["local", "img4"],
    ]);
  });
  it("keeps the current page on an error and rejects a newer file with a different chapter key", async () => {
    let attempt = 0;
    const { view, release } = session(async (index) => {
      attempt++;
      if (attempt === 1) throw new Error("offline");
      if (attempt === 2)
        return { ...load(index), chapters: [{ ...chapter(index), key: "changed" }] };
      return load(index);
    });
    await view.open({ mode: "open", chapterIndex: 1 });
    await expect(view.load(2)).rejects.toThrow("offline");
    await expect(view.load(2)).rejects.toThrow("directory");
    expect(release).toHaveBeenCalledExactlyOnceWith("local", "img2");
    expect(view.chapters[1]).toEqual(chapter(1));
    expect(await view.load(2)).toEqual(chapter(2));
  });
  it("uses the full adapter for browser imports and never allocates an image session", async () => {
    const view = new BookWindow(
      {
        async loadBookChapters() {
          return [chapter(2), chapter(3)];
        },
      },
      "web",
    );
    expect(await view.open({ mode: "open", chapterIndex: 3 })).toBe(true);
    expect(await view.load(2)).toEqual(chapter(2));
    view.close();
  });
  it("validates search terms and note ranges against the loaded text", () => {
    const base = { chapterIndex: 0, chapterKey: "k2", paragraphIndex: 0 };
    expect(resolveLocation({ ...base, matchTerm: ".灯" }, [chapter(2)])).toMatchObject({
      kind: "sentence",
      position: { chapterIndex: 2, startUtf16: 2 },
    });
    expect(
      resolveLocation({ ...base, startUtf16: 2, endUtf16: 3, exact: "字" }, [chapter(2)]).kind,
    ).toBe("chapter");
    expect(resolveLocation({ ...base, status: "detached" }, [chapter(2)]).kind).toBe("detached");
  });
});

it("reloads the second chapter with a new image token after ten successive turns", async () => {
  const toc = Array.from({ length: 12 }, (_, i) => chapter(i));
  const live = new Map<string, AbortController>();
  let generation = 0;
  const view = new BookWindow(
    {
      loadBookChapters: async () => {
        throw Error("unexpected full read");
      },
      async loadBookWindow(_, request) {
        if (request.mode === "contents") return { toc };
        const token = "token" + ++generation;
        const signal = new AbortController();
        live.set(token, signal);
        const body = {
          ...chapter(request.chapterIndex),
          imageUrl: "psreader://" + token + "/page",
          windowInvalidated: signal.signal,
        };
        return { toc, windowId: token, windowGeneration: token, chapters: [body] };
      },
      async releaseBookWindow(_, id) {
        live.get(id)?.abort();
        live.delete(id);
      },
    },
    "book",
  );
  await view.open({ mode: "open", chapterIndex: 0 });
  const second = (await view.load(1))!;
  view.activate(1);
  for (let i = 2; i <= 11; i++) {
    const ready = await view.load(i);
    expect(ready?.index).toBe(i);
    view.activate(i);
    expect(live.size).toBeLessThanOrEqual(3);
  }
  expect(second.windowInvalidated?.aborted).toBe(true);
  expect(view.chapters[1]).toMatchObject({ ...heading(1), deferred: true });
  expect(view.chapters[1]?.imageUrl).toBeUndefined();
  const rebound = (await view.load(1))!;
  expect(rebound.imageUrl).not.toBe(second.imageUrl);
  expect(rebound.windowGeneration).not.toBe(second.windowGeneration);
  expect(rebound.windowInvalidated?.aborted).toBe(false);
  expect(live.has(rebound.windowGeneration!)).toBe(true);
  view.close();
  expect(rebound.windowInvalidated?.aborted).toBe(true);
  expect(live.size).toBe(0);
});

it("rejects a response carrying a stale generation and releases its token", async () => {
  const released: string[] = [];
  const view = new BookWindow(
    {
      loadBookChapters: async () => [],
      loadBookWindow: async () => ({
        windowId: "new",
        windowGeneration: "generation-2",
        chapters: [{ ...chapter(0), windowGeneration: "generation-1" }],
      }),
      releaseBookWindow: async (_, id) => {
        released.push(id);
      },
    },
    "book",
  );
  await expect(view.open({ mode: "open", chapterIndex: 0 })).rejects.toThrow(
    "Chapter window expired",
  );
  expect(view.chapters).toEqual([]);
  expect(released).toEqual(["new"]);
});

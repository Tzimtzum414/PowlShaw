import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { BookWindow } from "../apps/client/src/reader/book-window";
import {
  dictionaryLinkTerm,
  dictionaryTabs,
} from "../apps/client/src/reader/ReaderDictionaryPanel";
import { relocateReadingAnchor } from "../apps/client/src/reader/readerAnchor";
import type { ReaderChapter, ReaderWindow } from "../apps/client/src/ports/types";

vi.mock("@/components/primitives", () => ({}));
vi.mock("@/ports/client-port", () => ({}));

const source = (file: string) =>
  readFileSync(new URL("../apps/client/src/" + file, import.meta.url), "utf8");
const reader = source("reader/UnifiedReaderView.tsx");
describe("reader overlays", () => {
  it("keeps lazy settings over the live reader and refreshes the underlying panel", () => {
    const app = source("App.tsx");
    expect(app).not.toMatch(/onOpen(?:Dictionary|Translation)Settings/);
    expect(app).toContain("onSettingsOpened={() => setOpenSettingsNonce(0)}");
    for (const panel of ["DictionaryManagerPanel", "TranslationSettingsPanel"]) {
      expect(reader).toContain(`const ${panel} = lazy(`);
      expect(reader.split("{settings && (")[1]?.split("</WarmDrawer>")[0]).toContain(`<${panel}`);
    }
    expect(reader).not.toContain("leaveReader(");
    expect(reader).toContain("setDictionaryRefresh(");
    expect(reader).toContain("translation.reloadSettings()");
    expect(source("reader/ReaderSideDrawers.tsx")).toContain("refreshKey={dictionary?.refreshKey");
    expect(source("reader/ReaderTranslationSheet.tsx")).toMatch(
      /!isConfigured && value !== "off"\s*\? onOpenSettings\(\)/,
    );
  });
  it("keeps all senses behind one selector per dictionary and navigates words locally", () => {
    const entries = ["a", "a", "b"].map((dictionaryId, n) => ({
      dictionaryId,
      dictionaryName: dictionaryId,
      headword: "行",
      definitionText: String(n),
      definitionHtml: "",
    }));
    expect(dictionaryTabs(entries.slice(0, 2))).toHaveLength(1);
    expect(dictionaryTabs(entries).map((item) => item.dictionaryId)).toEqual(["a", "b"]);
    const panel = source("reader/ReaderDictionaryPanel.tsx");
    expect(panel).toContain("uniqueDictionaries.length > 1");
    expect(panel).toMatch(
      /response.entries\s*\.filter\(\(entry\) => entry.dictionaryId === activeId\)/,
    );
    expect(panel).toContain("[port, query, refreshKey]");
    expect(dictionaryLinkTerm("entry://%E8%A1%8C")).toBe("行");
    expect(panel).toContain("onClick={backTerm}");
    expect(panel).toContain("onSelectTerm?.(previous.word)");
    expect(reader).toContain('navigate(location, "jump", location)');
    expect(reader).toContain("setHistory((stack) => [...stack, point])");
  });
  it("connects both HUD controls and selected text to the translation hook", () => {
    const hud = source("reader/ReaderHud.tsx");
    expect(hud.match(/run\(openTranslation\)/g)).toHaveLength(2);
    expect(hud).toContain('name="globe"');
    expect(source("reader/SelectionDock.tsx")).toMatch(/onClick=\{onTranslate\}[^>]*>\s*翻译/);
    expect(source("reader/ReaderSelection.tsx")).toContain("translate();");
    expect(reader).toContain("translateSelection(paragraphIndex, startUtf16, endUtf16, exact)");
    expect(reader).toContain("controls={translation.controls}");
  });
});

function pendingWindow() {
  let resolve!: (view: ReaderWindow) => void;
  const promise = new Promise<ReaderWindow>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function body(index: number, text: string): ReaderChapter {
  return {
    index,
    key: "k" + index,
    title: "chapter",
    html: "",
    wordCount: text.length,
    paragraphs: [{ id: "p", index: 0, text }],
  };
}
function loaded(index: number, token: string): ReaderWindow {
  return { chapters: [body(index, token)], windowId: token, windowGeneration: token };
}
async function fixture(reload: () => Promise<ReaderWindow>) {
  const release = vi.fn(async () => {});
  const view = new BookWindow(
    {
      loadBookChapters: async () => {
        throw new Error("Unexpected full read");
      },
      loadBookWindow: async (_, req) => {
        if (req.mode === "open")
          return { ...loaded(0, "old"), toc: [0, 1, 2, 3].map((i) => body(i, "")) };
        if (req.mode !== "chapter") throw new Error("Unexpected directory read");
        return req.chapterIndex === 0 ? reload() : loaded(req.chapterIndex, "w" + req.chapterIndex);
      },
      releaseBookWindow: release,
    },
    "local",
  );
  await view.open({ mode: "open", chapterIndex: 0 });
  return { view, release };
}
describe("live EPUB upgrades", () => {
  it("replaces a resident window even at capacity without evicting another chapter", async () => {
    const { view, release } = await fixture(async () => loaded(0, "new"));
    await view.load(1);
    await view.load(2);
    const before = view.chapters;
    expect(await view.refreshChapter(3)).toBeUndefined();
    const upgraded = await view.refreshChapter(0);
    expect(upgraded?.paragraphs[0]?.text).toBe("new");
    expect(upgraded?.windowGeneration).toBe("new");
    expect(view.chapters[0]).toBe(upgraded);
    expect(view.chapters.slice(1)).toEqual(before.slice(1));
    expect(release).toHaveBeenCalledExactlyOnceWith("local", "old");
    view.close();
    expect(release).toHaveBeenCalledWith("local", "new");
  });
  it("discards stale or late responses after replacement and close", async () => {
    const first = pendingWindow();
    const last = pendingWindow();
    const reads = [first.promise, Promise.resolve(loaded(0, "new")), last.promise];
    const { view, release } = await fixture(() => reads.shift()!);
    const stale = view.refreshChapter(0);
    await view.refreshChapter(0);
    first.resolve(loaded(0, "stale"));
    expect(await stale).toBeUndefined();
    expect(view.chapters[0]?.windowGeneration).toBe("new");
    const late = view.refreshChapter(0);
    view.close();
    last.resolve(loaded(0, "late"));
    expect(await late).toBeUndefined();
    expect(view.chapters).toHaveLength(0);
    expect(release.mock.calls).toEqual(["old", "stale", "new", "late"].map((id) => ["local", id]));
  });
  it("does not resurrect an evicted chapter after navigation", async () => {
    const read = pendingWindow();
    const { view, release } = await fixture(() => read.promise);
    const refresh = view.refreshChapter(0);
    for (const index of [1, 2, 3]) {
      await view.load(index);
      view.activate(index);
    }
    read.resolve(loaded(0, "late"));
    expect(await refresh).toBeUndefined();
    expect(view.chapters[0]?.deferred).toBe(true);
    expect(release).toHaveBeenCalledWith("local", "late");
    view.close();
  });
  it("preserves a character and its height when a glyph merge renumbers paragraphs", () => {
    const point = { chapterIndex: 0, paragraphIndex: 2, startUtf16: 1, viewportRatio: 0.42 };
    const old = [{ index: 2, id: "p", text: "甲乙丙" }];
    expect(relocateReadingAnchor(point, old, [{ index: 1, id: "q", text: "𠮷甲乙丙" }])).toEqual({
      ...point,
      paragraphIndex: 1,
      startUtf16: 3,
    });
    const app = source("App.tsx").replace(/\s+\./g, ".");
    expect(app).toContain('"ps-book-upgraded"');
    expect(app).toContain("source.refreshChapter(index)");
    expect(app).toContain("retainChapterAnchor.current?.(index)");
    expect(app).toContain("port.listMarks(bookId)");
    expect(app).toContain("port.listBookmarks(bookId)");
  });
});

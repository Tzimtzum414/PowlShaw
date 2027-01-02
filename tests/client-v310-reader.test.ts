import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import {
  READER_CATALOG_VERSION,
  READER_CLASSIFIER_VERSION,
  READER_CONTENT_VERSION,
  READER_SEMANTIC_VERSION,
  readerSemanticVersionsSchema,
} from "@powlshaw/contracts";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { ReaderChapter } from "../apps/client/src/ports/types";
import {
  AnnotationModal,
  type AnnotationModalProps,
} from "../apps/client/src/reader/AnnotationModal";
import { inlineImageMetrics, isBlockImage } from "../apps/client/src/reader/book-pages";
import { EndnoteList, type EndnoteListProps } from "@/reader/EndnoteList";
import {
  InlineNote,
  InlineNoteBody,
  type InlineFootnote,
} from "../apps/client/src/reader/InlineNote";
import { getNoteContent } from "../apps/client/src/reader/noteContent";
import {
  createNoteHistory,
  type NoteMove,
  type NoteReturnPoint,
} from "../apps/client/src/reader/noteHistory";
import { imageDoubleTapMs } from "../apps/client/src/reader/readerGestures";
import { ReaderCanvas } from "../apps/client/src/reader/ReaderCanvas";
import { useReaderInputs } from "../apps/client/src/reader/ReaderNavigation";

const client = createRequire(new URL("../apps/client/package.json", import.meta.url));
const { act, createElement } = client("react");
const { createRoot } = client("react-dom/client");
const { renderToStaticMarkup } = client("react-dom/server");

function modalMarkup(props: Pick<AnnotationModalProps, "candidates" | "originalNote">): string {
  return renderToStaticMarkup(
    createElement(AnnotationModal, {
      marker: "7",
      onClose: vi.fn(),
      onViewOriginal: vi.fn(),
      onReparse: vi.fn(),
      ...props,
    } satisfies AnnotationModalProps),
  );
}

it("keeps v3 annotations readable after adding the v1 catalog to v4 semantics", () => {
  const versions = {
    contentVersion: READER_CONTENT_VERSION,
    semanticVersion: READER_SEMANTIC_VERSION,
    classifierVersion: READER_CLASSIFIER_VERSION,
  };
  expect(versions).toEqual({ contentVersion: 5, semanticVersion: 4, classifierVersion: 3 });
  expect(READER_CATALOG_VERSION).toBe(1);
  expect(readerSemanticVersionsSchema.parse(versions)).toEqual(versions);
  const legacy = { ...versions, semanticVersion: 3 };
  expect(readerSemanticVersionsSchema.parse(legacy)).toEqual(legacy);
  expect(readerSemanticVersionsSchema.safeParse({ ...versions, semanticVersion: 5 }).success).toBe(
    false,
  );
});

// Vitest runs in Node. Supply the host operations needed by React's delegated
// clicks and dialog/focus effects, keeping the note components and history real.
function noteHost() {
  const document = Object.assign(new EventTarget(), {
    activeElement: null as HostElement | null,
    createElement: (tag: string): HostElement => new HostElement(tag),
    createElementNS: (_ns: string, tag: string): HostElement => new HostElement(tag),
    createTextNode: (textContent: string) => ({ nodeType: 3, textContent }),
  });
  class HostElement extends EventTarget {
    nodeType = 1;
    ownerDocument = document;
    isConnected = true;
    style = {};
    attributes = new Map<string, string>();
    open = false;
    children: (HostElement | { textContent: string })[] = [];
    constructor(readonly tagName: string) {
      super();
    }
    get textContent(): string {
      return this.children.map((child) => child.textContent).join("");
    }
    set textContent(textContent: string) {
      this.children = [{ textContent }];
    }
    get elements(): HostElement[] {
      return this.children.flatMap((child) =>
        child instanceof HostElement ? [child, ...child.elements] : [],
      );
    }
    setAttribute(name: string, value: string) {
      this.attributes.set(name, value);
    }
    removeAttribute(name: string) {
      this.attributes.delete(name);
    }
    get dataset() {
      return { endnoteFocus: this.attributes.get("data-endnote-focus") };
    }
    querySelectorAll(selector: string) {
      return this.elements.filter(
        (el) => selector === "[data-endnote-focus]" && el.dataset.endnoteFocus,
      );
    }
    closest() {
      return null;
    }
    contains(node: HostElement) {
      return node === this || this.elements.includes(node);
    }
    appendChild(child: HostElement) {
      this.children.push(child);
    }
    removeChild(child: HostElement) {
      this.children = this.children.filter((el) => el !== child);
    }
    focus() {
      document.activeElement = this;
    }
    showModal() {
      this.open = true;
    }
    close() {
      this.open = false;
    }
  }
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("document", document);
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), { document, HTMLIFrameElement: class {} }),
  );
  vi.stubGlobal("HTMLElement", HostElement);
  vi.stubGlobal(
    "MutationObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  const container = new HostElement("div");
  const root = createRoot(container);
  onTestFinished(async () => {
    try {
      await act(() => root.unmount());
    } finally {
      vi.unstubAllGlobals();
    }
  });
  return {
    document,
    container,
    render: (element: unknown) => act(() => root.render(element)),
    async click(label: RegExp) {
      const target = container.elements.find(
        (el) =>
          el.tagName === "button" && label.test(el.attributes.get("aria-label") ?? el.textContent),
      );
      if (!target) throw new Error(`No button matching ${label}`);
      await act(async () => {
        const event = Object.assign(new Event("click", { bubbles: true, cancelable: true }), {
          detail: 0,
        });
        container.dispatchEvent(Object.defineProperty(event, "target", { value: target }));
      });
      return target;
    },
  };
}

describe("annotation cards", () => {
  const target = {
    type: "text",
    chapterKey: "c1",
    chapterIndex: 1,
    paragraphIndex: 2,
    startUtf16: 3,
  } as const;
  const long = "注释起始" + "整段译注𠮷".repeat(200) + "注释末尾";

  it("centers a scrollable modal and keeps the entire note past the old excerpt limit", () => {
    const html = modalMarkup({ candidates: [{ id: "a", source: "译注", body: long, target }] });
    expect(html).toMatch(/<dialog\b[^>]*class="[^"]*\bps-dialog\b/);
    const css = readFileSync(
      new URL("../apps/client/src/styles/v3-client.css", import.meta.url),
      "utf8",
    );
    expect(css).toMatch(/dialog\.ps-dialog\s*\{[^}]*margin:\s*auto\s*;/);
    expect(html).toContain("overflow-y-auto");
    expect(html).toContain(long);
    expect(html).not.toMatch(/line-clamp|text-overflow:ellipsis/);
    const note = { id: "a", label: "[7]", kind: "reference", body: long };
    expect(renderToStaticMarkup(createElement(InlineNoteBody, { note }))).toContain(long);
  });

  it("opens a printed index reference in the centered annotation dialog without jumping", async () => {
    const host = noteHost();
    const onJump = vi.fn();
    const note: InlineFootnote = {
      id: "idx",
      kind: "index",
      label: "xiv",
      printedPageLabel: "xiv",
      body: "索引词条原文",
      target,
    };
    await host.render(createElement(InlineNote, { note, triggerId: "index-xiv", onJump }));
    await host.click(/^索引$/);
    const dialog = host.container.elements.find((el) => el.tagName === "dialog");
    expect(dialog?.open).toBe(true);
    expect(dialog?.attributes.get("class")).toMatch(/\bps-dialog\b/);
    expect(dialog?.textContent).toContain(note.body);
    expect(onJump).not.toHaveBeenCalled();
  });

  it("offers locations before revealing a same-label candidate or its action", () => {
    const html = modalMarkup({
      candidates: [
        { id: "a", label: "7", source: "甲卷", body: "甲段", target },
        {
          id: "b",
          label: "7",
          source: "乙卷",
          body: "乙段",
          target: { ...target, paragraphIndex: 8 },
        },
      ],
    });
    const entries = html.match(/<li\b[^>]*>[\s\S]*?<\/li>/g) ?? [];
    expect(entries).toHaveLength(2);
    expect(html).toContain("选择注释");
    expect(entries[0]).not.toEqual(entries[1]);
    expect(entries[1]).toContain("第 9 段");
    expect(html).not.toMatch(/甲卷|甲段|乙卷|乙段|查看原文|1\.\s*封面/);
  });

  it("retains the original note and offers reparsing without copying a placeholder or guessing a jump", () => {
    const legacy = "暂无可用的注释内容。";
    const html = modalMarkup({
      originalNote: "原书保留的译注",
      candidates: [{ id: "missing", body: legacy, previewKind: "unavailable" }],
    });
    expect(html).toContain("原书保留的译注");
    expect(html).toMatch(/<p[^>]*role="status"[^>]*select-none[^>]*>[^<]*未能/);
    expect(html).toContain("重新解析");
    expect(html).not.toMatch(/暂无可用的注释内容|复制|查看原文/);
    expect(getNoteContent({ body: legacy })).toMatchObject({ missing: true, text: "" });
    const literal = "原书写道「" + legacy + "」";
    expect(getNoteContent({ body: literal }).text).toBe(literal);
  });
});

describe("endnote navigation", () => {
  const chapter: ReaderChapter = {
    index: 2,
    key: "ch-2",
    title: "第二章",
    html: "",
    wordCount: 4,
    paragraphs: [{ index: 7, id: "para", text: "𠮷的原文" }],
  };
  const original = {
    type: "text",
    chapterKey: chapter.key,
    chapterIndex: chapter.index,
    paragraphIndex: 7,
    startUtf16: 3,
    exact: "原文",
  } as const;
  const from: NoteReturnPoint = {
    chapterKey: chapter.key,
    chapterIndex: chapter.index,
    page: 12,
    entry: { kind: "endnote", noteId: "note-2", focusId: "number-2", scrollTop: 246 },
  };

  function navigation(section = chapter) {
    const apply = vi.fn<(move: NoteMove, chapter: ReaderChapter) => boolean>(() => true);
    const history = createNoteHistory({
      bookId: "book",
      isCurrent: (id) => id === "book",
      loadChapter: async () => section,
      apply,
    });
    return { history, apply };
  }

  function renderArticle(section: ReaderChapter) {
    const html: string = renderToStaticMarkup(
      createElement(ReaderCanvas, {
        chapter: section,
        ordinal: 0,
        reader: {
          chapters: [section],
          book: { id: "book", title: "测试书" },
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
    return html.match(/<article\b[\s\S]*?<\/article>/)?.[0] ?? "";
  }

  it.each(["nav", "toc", "chapter_nav"] as const)(
    "keeps an unloaded %s destination on the navigation channel",
    (kind) => {
      const article = renderArticle({
        ...chapter,
        paragraphs: [
          {
            index: 0,
            id: "contents",
            text: "①",
            inlineRefs: [
              {
                id: "link",
                channel: "navigation",
                kind,
                anchor: { type: "text", label: "①", startUtf16: 0, endUtf16: 1 },
                target: { type: "chapter", chapterIndex: 5, chapterKey: "unloaded" },
              },
            ],
          },
        ],
      });
      expect(article).toContain('class="reader-internal-link"');
      expect(article).toContain('data-inline-ref-id="link"');
      expect(article).not.toMatch(
        /inline-note-trigger|inline-note-anchor|data-note-marker|章末注释/,
      );
    },
  );

  it("renders both chapter-end entries in full before any marker is activated", () => {
    const entries = ["第一条译注", "第二条校注"].map((text, i) => ({
      id: "end-" + i,
      index: 8 + i,
      text: `[${i + 1}]${text}`,
      inlineRefs: [
        {
          channel: "navigation" as const,
          kind: "backlink" as const,
          id: "return-" + i,
          anchor: { type: "text" as const, label: `[${i + 1}]`, startUtf16: 0, endUtf16: 3 },
          target: i ? original : { ...original, startUtf16: 0, exact: "𠮷" },
        },
      ],
    }));
    const section: ReaderChapter = { ...chapter, paragraphs: [...chapter.paragraphs, ...entries] };
    const article = renderArticle(section);
    expect(article).toMatch(/第一条译注[\s\S]*第二条校注/);
    expect(article).not.toMatch(/<details\b|<summary\b|aria-expanded="false"/);
  });

  const anchor = { type: "text", label: "[1]", startUtf16: 3, endUtf16: 6 } as const;
  const reference = {
    id: "ref-1",
    channel: "annotation",
    kind: "endnote",
    definitionId: "n1",
    resolution: "confirmed",
    semanticGeneration: 7,
    anchor,
  } as const;
  const annotated = {
    ...chapter,
    contentVersion: READER_CONTENT_VERSION,
    semanticGeneration: 7,
    paragraphs: [{ index: 0, id: "source", text: "𠮷的[1]原文", inlineRefs: [reference] }],
    annotationBodies: {
      n1: {
        id: "n1",
        kind: "endnote",
        body: "第一条译注",
        resolution: "confirmed",
        ownerChapterKey: chapter.key,
        semanticGeneration: 7,
        trustedMarker: "[1]",
        backlinks: [
          {
            refId: reference.id,
            chapterKey: chapter.key,
            chapterIndex: chapter.index,
            paragraphIndex: 0,
            semanticGeneration: 7,
            anchor,
          },
        ],
      },
    },
  } satisfies ReaderChapter;

  it("does not hide unrelated prose left at an extracted note's source coordinates", () => {
    const article = renderArticle({
      ...annotated,
      paragraphs: [...annotated.paragraphs, { id: "body", index: 1, text: "新段落正文" }],
      annotationBodies: {
        n1: {
          ...annotated.annotationBodies.n1,
          definitionLocation: {
            chapterKey: chapter.key,
            chapterIndex: chapter.index,
            startParagraphIndex: 1,
            endParagraphIndex: 1,
            startUtf16: 0,
            endUtf16: 5,
          },
        },
        locator: { id: "locator", kind: "index", body: "索引摘录" },
      },
    });
    expect(article).toContain("新段落正文");
    expect(article).toContain("章末注释（1）");
    expect(article).not.toContain("第一条译注");
    expect(article).not.toMatch(/索引摘录|<details\b|<summary\b/);
  });

  it("renders repeated block art in one paragraph in occurrence order", () => {
    const article = renderArticle({
      ...chapter,
      paragraphs: [
        {
          id: "art",
          index: 0,
          text: "",
          imageKind: "illustration",
          imageUrl: "map.png",
          imageAlt: "首图",
          additionalBlockImages: [
            {
              occurrence: 4,
              ordinal: 1,
              paragraph: 0,
              kind: "illustration",
              url: "map.png",
              alt: "次图",
            },
          ],
        },
      ],
    });
    expect(article).toMatch(/alt="首图"[\s\S]*alt="次图"/);
  });

  it.each(["footnote", "endnote"] as const)(
    "retains both printed paragraphs for point-only %s definitions without consuming adjacent prose",
    (kind) => {
      const article = renderArticle({
        ...annotated,
        paragraphs: [
          { ...annotated.paragraphs[0]!, inlineRefs: [{ ...reference, kind }] },
          { id: "first", index: 1, text: "独立注释" },
          { id: "tail", index: 2, text: "注释续段" },
          { id: "after", index: 3, text: "下一段正文" },
        ],
        annotationBodies: {
          n1: {
            ...annotated.annotationBodies.n1,
            kind,
            body: "独立注释\n\n注释续段",
            definitionLocation: {
              chapterKey: chapter.key,
              chapterIndex: chapter.index,
              startParagraphIndex: 1,
              endParagraphIndex: 1,
              startUtf16: 0,
              endUtf16: 0,
            },
          },
        },
      });
      expect(article.match(/独立注释/g)).toHaveLength(1);
      expect(article.match(/注释续段/g)).toHaveLength(1);
      expect(article).toContain("下一段正文");
      expect(article).not.toContain("查看原文");
      expect(article).toContain('data-para-index="1"');
      expect(article).toContain('data-para-index="2"');
    },
  );

  it("renders a printed note and its structured endnote only once, keeping unrelated notes", () => {
    const article = renderArticle({
      ...annotated,
      paragraphs: [
        ...annotated.paragraphs,
        { id: "heading", index: 1, text: "注释" },
        { id: "printed", index: 2, text: "[1] 第一条译注" },
      ],
      annotationBodies: {
        n1: {
          ...annotated.annotationBodies.n1,
          target: {
            type: "text",
            chapterKey: chapter.key,
            chapterIndex: chapter.index,
            paragraphIndex: 2,
            startUtf16: 4,
            endUtf16: 9,
          },
          definitionLocation: {
            chapterKey: chapter.key,
            chapterIndex: chapter.index,
            startParagraphIndex: 2,
            endParagraphIndex: 2,
            startUtf16: 4,
            endUtf16: 9,
          },
        },
        n2: {
          id: "n2",
          kind: "endnote",
          body: "仅有结构化的校注",
          resolution: "confirmed",
          ownerChapterKey: chapter.key,
          semanticGeneration: 7,
        },
      },
    });
    expect(article.match(/第一条译注/g)).toHaveLength(1);
    expect(article).toContain("章末注释（2）");
    expect(article).not.toContain("仅有结构化的校注");
    expect(article).toContain('data-para-index="2"');
    expect(article).toContain("𠮷的");
  });

  it.each([
    ["number", /^注释 1 查看原文$/],
    ["view original", /^查看原文 注释 1/],
  ] as const)("jumps from the %s button and restores that control on return", async (_, label) => {
    const host = noteHost();
    const { history, apply } = navigation(annotated);
    const props: EndnoteListProps = {
      chapter: annotated,
      capturePosition: () => ({ page: 12, scrollOffset: 246 }),
      onJump: history.jump,
      onReparse: vi.fn(),
    };
    await host.render(createElement(EndnoteList, props));
    expect(host.container.textContent).not.toContain("第一条译注");
    await host.click(/^章末注释（1）/);
    expect(host.container.textContent).toContain("第一条译注");
    const control = await host.click(label);
    expect(apply).toHaveBeenCalledWith(
      {
        kind: "jump",
        position: { chapterIndex: 2, chapterKey: "ch-2", paragraphIndex: 0, startUtf16: 3 },
      },
      annotated,
    );

    expect(await history.back()).toBe("applied");
    const move = apply.mock.lastCall?.[0];
    if (move?.kind !== "back") throw new Error("Missing endnote return point");
    expect(move.position).toMatchObject({
      chapterKey: "ch-2",
      chapterIndex: 2,
      page: 12,
      scrollOffset: 246,
      semanticGeneration: 7,
      entry: { kind: "endnote", noteId: "n1" },
    });
    await host.render(createElement(EndnoteList, { ...props, returnPoint: move.position }));
    expect(host.document.activeElement).toBe(control);
    expect(history.canGoBack).toBe(false);
  });

  it("omits an unconfirmed endnote and keeps recovery in the note dialog", () => {
    const missing = {
      id: "n1",
      kind: "endnote",
      body: "暂无可用的注释内容。",
      previewKind: "unavailable",
    } as const;
    const article = renderArticle({ ...chapter, annotationBodies: { n1: missing } });
    expect(article).not.toContain("章末注释");
    const dialog = modalMarkup({ candidates: [missing] });
    expect(dialog).toMatch(/role="status"[^>]*select-none/);
    expect(dialog).toContain("重新解析");
    expect(dialog).not.toMatch(/暂无可用的注释内容|复制|查看原文/);
    expect(article).not.toMatch(/暂无可用的注释内容|复制|查看原文/);
    expect(getNoteContent(missing).text).toBe("");
  });

  it("visits the exact UTF-16 source and restores the endnote, page, scroll and focus once", async () => {
    const { history, apply } = navigation();
    expect(await history.jump(original, from)).toBe("applied");
    expect(apply).toHaveBeenCalledWith(
      {
        kind: "jump",
        position: { chapterIndex: 2, chapterKey: "ch-2", paragraphIndex: 7, startUtf16: 3 },
      },
      chapter,
    );
    expect(history.canGoBack).toBe(true);
    expect(await history.back()).toBe("applied");
    expect(apply).toHaveBeenLastCalledWith({ kind: "back", position: from }, chapter);
    expect(await history.back()).toBe("empty");
    expect(apply).toHaveBeenCalledTimes(2);
  });

  it("never guesses from a stale chapter, split surrogate or changed quotation", async () => {
    const { history, apply } = navigation();
    for (const target of [
      { ...original, chapterKey: "another-chapter" },
      { ...original, startUtf16: 1, exact: "\udfb7" },
      { ...original, exact: "异文" },
    ]) {
      expect(await history.jump(target, from)).toBe("unavailable");
    }
    expect(history.canGoBack).toBe(false);
    expect(apply).not.toHaveBeenCalled();
  });
});

describe("wide illustrations", () => {
  const scan = { kind: "inline", width: 1200, height: 300, displayHeightEm: 1.15 };

  it("overrides stale icon sizing for legacy scans and explicit block illustrations", () => {
    for (const slot of [scan, { ...scan, semantic: "illustration", placement: "block" }]) {
      expect(isBlockImage(slot)).toBe(true);
      const { style } = inlineImageMetrics(slot.kind, slot);
      expect(style).toMatchObject({
        display: "block",
        width: "100%",
        height: "auto",
        objectFit: "contain",
      });
    }
  });

  it("does not promote a real glyph or note marker solely because its source is wide", () => {
    for (const kind of ["glyph", "note-icon"]) {
      const slot = { ...scan, kind };
      expect(isBlockImage(slot)).toBe(false);
      expect(inlineImageMetrics(kind, slot).style.height).toMatch(/em$/);
    }
  });
});

// Render the actual hook with the client's React. Deliver pointer releases and
// the browser's subsequent click separately, since both can reach the stage.
function illustration() {
  vi.useFakeTimers();
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), { getSelection: () => null, setTimeout, clearTimeout }),
  );
  const modal = { open: false };
  vi.stubGlobal("document", {
    querySelector: (selector: string) =>
      modal.open && selector.includes("dialog[open]") ? modal : null,
  });
  class Picture {
    isConnected = true;
    currentSrc = "chapter-map.png";
    alt = "地图";
    setPointerCapture = vi.fn();
    closest(selector: string) {
      return selector === "[data-reader-image]" ? this : null;
    }
  }
  vi.stubGlobal("HTMLImageElement", Picture);
  const image = new Picture();
  const stage = {
    clientWidth: 300,
    setPointerCapture: vi.fn(),
    getBoundingClientRect: () => ({ left: 0, width: 300 }),
  };
  const turn = vi.fn(() => true);
  const toggle = vi.fn();
  const zoomImage = vi.fn();
  const motion = { reset: vi.fn(), rollback: vi.fn(), drag: vi.fn() };
  let handlers!: ReturnType<typeof useReaderInputs>;
  function Stage() {
    handlers = useReaderInputs({
      rtl: false,
      swipe: true,
      oneHand: false,
      volume: false,
      blocked: false,
      turn,
      toggle,
      zoomImage,
      back: vi.fn(),
      dismissSelection: () => false,
      motion: () => motion,
      queue: { interrupt: () => true } as Parameters<typeof useReaderInputs>[0]["queue"],
    });
    return null;
  }
  renderToStaticMarkup(createElement(Stage));
  function event(x: number) {
    return {
      pointerId: 1,
      isPrimary: true,
      pointerType: "touch",
      button: 0,
      detail: 1,
      timeStamp: performance.now(),
      clientX: x,
      clientY: 80,
      target: image,
      currentTarget: stage,
      stopPropagation: vi.fn(),
      preventDefault: vi.fn(),
    } as unknown as Parameters<typeof handlers.onPointerDown>[0];
  }
  function gesture(start: number, end = start) {
    const down = event(start);
    handlers.onPointerDownCapture(down);
    handlers.onPointerDown(down);
    if (start !== end) handlers.onPointerMove(event(end));
    handlers.onPointerUp(event(end));
    const click = event(end);
    handlers.onClickCapture(click);
    expect(click.preventDefault).toHaveBeenCalledOnce();
    expect(click.stopPropagation).toHaveBeenCalledOnce();
  }
  return { gesture, turn, toggle, zoomImage, modal };
}

describe("illustration input arbitration", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each([
    [25, -1],
    [150, 1],
    [275, 1],
  ] as const)("turns only once at x=%i without opening the viewer or HUD", (x, direction) => {
    const { gesture, turn, zoomImage, toggle } = illustration();
    gesture(x);
    expect(turn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(imageDoubleTapMs + 1);
    expect(turn.mock.calls).toEqual([[direction]]);
    expect(zoomImage).not.toHaveBeenCalled();
    expect(toggle).not.toHaveBeenCalled();
  });

  it("zooms on a double tap and cancels the first tap's pending turn", () => {
    const { gesture, turn, zoomImage, toggle } = illustration();
    gesture(275);
    vi.advanceTimersByTime(100);
    gesture(278);
    vi.runAllTimers();
    expect(zoomImage).toHaveBeenCalledOnce();
    expect(zoomImage.mock.calls[0]?.slice(0, 2)).toEqual(["chapter-map.png", "地图"]);
    expect(turn).not.toHaveBeenCalled();
    expect(toggle).not.toHaveBeenCalled();
  });

  it("commits a horizontal swipe immediately without replaying its trailing click", () => {
    const { gesture, turn, zoomImage, toggle } = illustration();
    gesture(260, 40);
    expect(turn.mock.calls).toEqual([[1]]);
    vi.runAllTimers();
    expect(turn).toHaveBeenCalledOnce();
    expect(zoomImage).not.toHaveBeenCalled();
    expect(toggle).not.toHaveBeenCalled();
  });

  it("freezes taps and swipes under a modal, including a pending single tap", () => {
    const { gesture, turn, zoomImage, toggle, modal } = illustration();
    gesture(275);
    modal.open = true;
    vi.runAllTimers();
    expect(turn).not.toHaveBeenCalled();

    gesture(275);
    gesture(260, 40);
    vi.runAllTimers();
    expect(turn).not.toHaveBeenCalled();
    expect(zoomImage).not.toHaveBeenCalled();
    expect(toggle).not.toHaveBeenCalled();

    modal.open = false;
    gesture(260, 40);
    expect(turn.mock.calls).toEqual([[1]]);
  });
});

import { createRequire } from "node:module";
import type {
  ReaderAnnotationBacklink,
  ReaderAnnotationBody,
  ReaderAnnotationRef,
} from "@powlshaw/contracts";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { ReaderChapter } from "../apps/client/src/ports/types";
import {
  AnnotationModal,
  type AnnotationModalCandidate,
  type AnnotationModalProps,
} from "../apps/client/src/reader/AnnotationModal";
import { collectChapterEndnotes } from "../apps/client/src/reader/chapterEndnotes";
import { EndnoteList, type EndnoteListProps } from "../apps/client/src/reader/EndnoteList";
import { resolveInlineHit } from "../apps/client/src/reader/inlineHitTest";
import { InlineNote, openInlineNoteGroup } from "../apps/client/src/reader/InlineNote";
import { mergeNoteBacklinks, resolveNoteReference } from "../apps/client/src/reader/noteResolution";

const client = createRequire(new URL("../apps/client/package.json", import.meta.url));
const { act, createElement } = client("react");
const { createRoot } = client("react-dom/client");

// The suite runs under Node. Supply host operations for React DOM, leaving the real
// event handlers, effects, focus restoration and dialog state in the components.
function mountReader() {
  const doc = Object.assign(new EventTarget(), {
    activeElement: null as HostElement | null,
    createElement: (tag: string): HostElement => new HostElement(tag),
    createElementNS: (_namespace: string, tag: string): HostElement => new HostElement(tag),
    createTextNode: (textContent: string) => ({ nodeType: 3, textContent }),
  });
  type Child = HostElement | { textContent: string };
  class HostElement extends EventTarget {
    nodeType = 1;
    ownerDocument = doc;
    isConnected = true;
    style = {};
    open = false;
    children: Child[] = [];
    attributes = new Map<string, string>();
    constructor(readonly tagName: string) {
      super();
    }
    get textContent(): string {
      return this.children.map((child) => child.textContent).join("");
    }
    set textContent(text: string) {
      this.children = text ? [{ textContent: text }] : [];
    }
    get elements(): HostElement[] {
      return this.children.flatMap((child) =>
        child instanceof HostElement ? [child, ...child.elements] : [],
      );
    }
    get dataset() {
      return {
        inlineRefId: this.attributes.get("data-inline-ref-id"),
        endnoteFocus: this.attributes.get("data-endnote-focus"),
      };
    }
    setAttribute(name: string, value: string) {
      this.attributes.set(name, String(value));
    }
    getAttribute(name: string) {
      return this.attributes.get(name) ?? null;
    }
    removeAttribute(name: string) {
      this.attributes.delete(name);
    }
    querySelectorAll(selector: string) {
      return this.elements.filter((el) =>
        selector.includes("[data-inline-ref-id]")
          ? el.dataset.inlineRefId
          : selector === "[data-endnote-focus]" && el.dataset.endnoteFocus,
      );
    }
    closest() {
      return null;
    }
    contains(element: HostElement) {
      return element === this || this.elements.includes(element);
    }
    appendChild(child: Child) {
      this.children.push(child);
    }
    insertBefore(child: Child, before: Child) {
      this.children.splice(this.children.indexOf(before), 0, child);
    }
    removeChild(child: Child) {
      this.children = this.children.filter((el) => el !== child);
    }
    focus() {
      doc.activeElement = this;
    }
    showModal() {
      this.open = true;
    }
    close() {
      this.open = false;
    }
  }

  vi.stubGlobal("document", doc);
  const invoke = vi.fn();
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), {
      document: doc,
      HTMLIFrameElement: class {},
      __TAURI_INTERNALS__: { invoke },
    }),
  );
  vi.stubGlobal("HTMLElement", HostElement);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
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

  function dialog() {
    const dialogs = container.elements.filter((el) => el.tagName === "dialog" && el.open);
    expect(dialogs).toHaveLength(1);
    return dialogs[0]!;
  }
  function buttons(parent = container) {
    return parent.elements.filter((el) => el.tagName === "button");
  }
  async function click(button: HostElement) {
    await act(async () => {
      const event = Object.assign(new Event("click", { bubbles: true, cancelable: true }), {
        detail: 0,
      });
      container.dispatchEvent(Object.defineProperty(event, "target", { value: button }));
    });
  }
  return {
    container,
    doc,
    dialog,
    buttons,
    click,
    invoke,
    render: (element: unknown) => act(() => root.render(element)),
  };
}

const context = { bookId: "ceremony", semanticGeneration: 7 };
const here = { chapterKey: "chapter-a", chapterIndex: 0 };
const elsewhere = { chapterKey: "chapter-b", chapterIndex: 1 };
const anchor = { type: "text", startUtf16: 0, endUtf16: 3, label: "[1]" } as const;
const link: ReaderAnnotationBacklink = {
  ...here,
  paragraphIndex: 0,
  refId: "r1",
  anchor,
  semanticGeneration: 7,
};

describe("definition identity and return points", () => {
  it.each(["[1]", "①"])("resolves %s only in the current chapter, regardless of order", (label) => {
    const ref = { ...context, ...here, id: "r1", label };
    const a = {
      ...context,
      ...here,
      definitionId: "a",
      label,
      paragraphIndex: 4,
      startUtf16: 0,
      endUtf16: 9,
    };
    const b = { ...a, ...elsewhere, definitionId: "b" };
    for (const definitions of [
      [a, b],
      [b, a],
    ]) {
      expect(resolveNoteReference(ref, definitions, context)).toMatchObject({
        status: "confirmed",
        definitionId: "a",
        range: here,
      });
      expect(resolveNoteReference({ ...ref, ...elsewhere }, definitions, context)).toMatchObject({
        status: "confirmed",
        definitionId: "b",
        range: elsewhere,
      });
    }
    expect(resolveNoteReference(ref, [b], context)).toEqual({ status: "unavailable" });
    expect(resolveNoteReference(ref, [{ ...a, semanticGeneration: 6 }], context)).toEqual({
      status: "unavailable",
    });
  });

  it("merges citations without duplicating a return point or retaining stale ones", () => {
    const next = { ...link, refId: "r2", paragraphIndex: 1 };
    const links = mergeNoteBacklinks(
      7,
      [link],
      [{ ...link }, next, { ...next, refId: "r3", semanticGeneration: 6 }],
    );
    expect(links).toEqual([link, next]);
    const target = {
      ...context,
      ...here,
      definitionId: "a",
      paragraphIndex: 4,
      startUtf16: 0,
      endUtf16: 9,
    };
    const ref = { ...context, ...here, id: "r1", anchor };
    expect(
      resolveNoteReference(ref, [target, { ...target, backlinks: links }], context),
    ).toMatchObject({
      status: "confirmed",
      definitionId: "a",
    });
  });
});

const first = {
  id: "a",
  trustedMarker: "[1]",
  source: "封面",
  chapterTitle: "封面",
  body: "白衣的第一条注文",
  target: { type: "text", ...here, paragraphIndex: 2, startUtf16: 0 },
} satisfies AnnotationModalCandidate;
const second = {
  ...first,
  id: "b",
  source: "正文",
  chapterTitle: "正文",
  body: "玉串的第二条注文",
  target: { ...first.target, paragraphIndex: 5 },
};

function modal(props: Partial<AnnotationModalProps>) {
  return createElement(AnnotationModal, {
    onClose: vi.fn(),
    onViewOriginal: vi.fn(),
    ...props,
  } satisfies AnnotationModalProps);
}

describe("one note at a time", () => {
  it("keeps duplicate printed index pages actionable without exposing note choices or spoilers", async () => {
    const host = mountReader();
    const onViewOriginal = vi.fn();
    const pages = [here, elsewhere].map((file, index) => {
      const excerpt = index ? "西岸新渡" : "东岸旧渡";
      return {
        id: file.chapterKey,
        source: file.chapterKey,
        printedPageLabel: "12",
        excerpt,
        target: { ...first.target, ...file, exact: excerpt },
      };
    });
    await host.render(modal({ candidates: pages, onViewOriginal }));
    const choices = host.buttons(host.dialog()).filter((el) => el.textContent.includes("查看原文"));
    expect(choices).toHaveLength(2);
    await host.click(choices[1]!);
    expect(onViewOriginal).toHaveBeenCalledExactlyOnceWith(pages[1]!.target, pages[1]);
    for (const change of [
      { hasHeimu: true },
      { body: first.body },
      { trustedMarker: "①" },
      { label: "①", source: "1. 封面" },
      { source: "1. 封面" },
      { resolution: "ambiguous" as const },
      { excerpt: "不匹配的摘录" },
      { previewKind: "unavailable" as const },
    ]) {
      await host.render(modal({ candidates: [{ ...pages[0]!, ...change }, pages[1]!] }));
      expect(host.dialog().textContent).not.toMatch(/东岸旧渡|西岸新渡|白衣|查看原文|1\. 封面/u);
    }
  });

  it("does not revive concatenated text for an unresolved candidate container", async () => {
    const host = mountReader();
    const originalNote = first.body + second.body;
    await host.render(
      modal({
        candidate: { id: "both", previewKind: "candidates", body: originalNote },
        originalNote,
      }),
    );
    expect(host.dialog().textContent).not.toMatch(/白衣|玉串|查看原文/u);
    expect(host.dialog().textContent).toContain("未找到对应注文");
  });

  it("uses the unique exact destination before showing choices and rejects stale candidates", async () => {
    const host = mountReader();
    const target = { ...second.target, endUtf16: 12 };
    const note = {
      id: "ref",
      definitionId: "d",
      label: "[1]",
      body: "合并正文",
      previewKind: "candidates",
      resolution: "ambiguous",
      semanticGeneration: 7,
      target,
      candidates: [
        { ...first, target: { ...first.target, endUtf16: 12 } },
        { ...second, target, semanticGeneration: 7 },
        { ...first, id: "stale", target, semanticGeneration: 6, body: "旧代正文" },
      ],
    } as const;
    await host.render(createElement(InlineNote, { triggerId: "ref", note }));
    await host.click(host.buttons()[0]!);
    expect(host.dialog().textContent).toContain(second.body);
    expect(host.dialog().textContent).not.toMatch(/选择注释|白衣|合并正文|旧代正文/u);
  });

  it("never presents a rejected v4 body as the original note", async () => {
    const host = mountReader();
    const note = {
      id: "ref",
      definitionId: "d",
      kind: "footnote",
      label: "[1]",
      semanticVersion: 4,
      semanticGeneration: 7,
      resolution: "unavailable",
      body: "因为睡眠不足的缘故……",
    } as const;
    await host.render(createElement(InlineNote, { triggerId: "ref", note }));
    await host.click(host.buttons()[0]!);
    expect(host.dialog().textContent).not.toContain(note.body);
    expect(host.dialog().textContent).toContain("未找到对应注文");
  });

  it("opens a single confirmed definition on the first click without navigating", async () => {
    const host = mountReader();
    const onJump = vi.fn();
    await host.render(
      createElement(InlineNote, {
        triggerId: "ref-a",
        note: { ...first, label: "[1]", kind: "endnote", resolution: "confirmed" },
        onJump,
      }),
    );
    await host.click(host.buttons()[0]!);
    const dialog = host.dialog();
    expect(dialog.textContent.split(first.body)).toHaveLength(2);
    expect(dialog.textContent).not.toMatch(/选择注释|玉串|1\.\s*封面/u);
    expect(onJump).not.toHaveBeenCalled();
  });

  it("opens the inline picker without using a parent body or a sibling's destination", async () => {
    const host = mountReader();
    const onViewOriginal = vi.fn();
    const note = {
      id: "both",
      label: "[1]",
      body: first.body + second.body,
      previewKind: "candidates",
      resolution: "ambiguous",
      semanticGeneration: 7,
      candidates: [first, second],
    } as const;
    await host.render(createElement(InlineNote, { triggerId: "both", note, onViewOriginal }));
    await host.click(host.buttons()[0]!);
    const picker = host.dialog();
    expect(picker.textContent).toContain("选择注释");
    expect(picker.textContent).not.toMatch(/白衣|玉串|封面|查看原文/u);
    expect(host.invoke).not.toHaveBeenCalled();
    await host.click(host.buttons(picker).filter((el) => el.textContent !== "关闭")[1]!);
    expect(host.dialog().textContent).toContain(second.body);
    expect(host.dialog().textContent).not.toContain(first.body);
    await host.click(host.buttons(host.dialog()).find((el) => el.textContent === "查看原文")!);
    expect(onViewOriginal).toHaveBeenCalledExactlyOnceWith(
      second.target,
      expect.objectContaining({ id: "b" }),
    );
  });

  it("dismisses the old card when a marker id is reused after reparsing", async () => {
    const host = mountReader();
    const card = (semanticGeneration: number) =>
      createElement(InlineNote, {
        triggerId: "ref",
        note: { id: "ref", label: "①", body: first.body, semanticGeneration },
      });
    await host.render(card(7));
    await host.click(host.buttons()[0]!);
    expect(host.dialog().textContent).toContain(first.body);
    await host.render(card(8));
    expect(host.container.textContent).not.toContain(first.body);
    expect(host.buttons()[0]?.getAttribute("aria-expanded")).toBe("false");
  });

  it("picks a location before showing its text and exposes only the chosen destination", async () => {
    const host = mountReader();
    const onViewOriginal = vi.fn();
    await host.render(
      modal({ candidates: [first, second], originalNote: first.body, onViewOriginal }),
    );
    const picker = host.dialog();
    expect(picker.textContent).toContain("选择注释");
    expect(picker.textContent).not.toMatch(/1\.\s*封面|白衣|玉串|查看原文/u);
    const choices = host.buttons(picker).filter((el) => el.textContent !== "关闭");
    expect(choices).toHaveLength(2);
    expect(choices[0]!.textContent).not.toBe(choices[1]!.textContent);
    expect(host.invoke).not.toHaveBeenCalled();
    await host.click(choices[1]!);
    const dialog = host.dialog();
    expect(dialog.textContent).toContain(second.body);
    expect(dialog.textContent).not.toContain(first.body);
    expect(dialog.textContent).not.toMatch(/选择注释|1\.\s*封面/u);
    const originals = host.buttons(dialog).filter((el) => el.textContent === "查看原文");
    expect(originals).toHaveLength(1);
    await host.click(originals[0]!);
    expect(onViewOriginal).toHaveBeenCalledExactlyOnceWith(second.target, second);
  });

  it("retains the original text with an explicit missing-definition message and no guessed jump", async () => {
    const host = mountReader();
    await host.render(modal({ candidate: null, originalNote: "原书残存的注文" }));
    const dialog = host.dialog();
    expect(dialog.textContent).toContain("原书残存的注文");
    expect(dialog.textContent).toContain("未找到对应注文");
    expect(dialog.textContent).not.toContain("查看原文");
  });

  it("does not expose manual spoiler text in a choice, heading or unopened card", async () => {
    const host = mountReader();
    const covered = { ...first, hasHeimu: true, body: "黑幕中的结局", source: "黑幕中的出处" };
    await host.render(modal({ candidates: [covered, second] }));
    expect(host.dialog().textContent).not.toContain("黑幕中的");
    await host.render(modal({ candidate: covered }));
    expect(host.dialog().textContent).not.toContain("黑幕中的");
    const reveal = host.buttons(host.dialog()).find((el) => el.textContent.includes("揭开"));
    expect(reveal).toBeDefined();
    await host.click(reveal!);
    expect(host.dialog().textContent).toContain(covered.body);
  });

  it("ignores a late reply for the same definition after the active generation changed", async () => {
    const host = mountReader();
    let finish!: (body: ReaderAnnotationBody) => void;
    const pending = new Promise<ReaderAnnotationBody>((resolve) => {
      finish = resolve;
    });
    host.invoke.mockReturnValueOnce(pending);
    const request = { ...context, definitionId: "a" };
    await host.render(modal({ candidate: { id: "a", request } }));
    await vi.waitFor(() => expect(host.invoke).toHaveBeenCalledOnce());
    const current = { id: "a", semanticGeneration: 8, body: "本代确认的注文" };
    await host.render(modal({ candidate: current }));
    expect(host.dialog().textContent).toContain(current.body);
    await act(async () => {
      finish({ id: "a", semanticGeneration: 7, body: "上一代返回的注文" });
      await pending;
    });
    expect(host.dialog().textContent).toContain(current.body);
    expect(host.dialog().textContent).not.toContain("上一代返回的注文");
  });
});

async function tapPair(x: number) {
  const host = mountReader();
  const triggers = [first, second].map(({ id, body }, i) => {
    const label = i === 0 ? "[1]" : "[2]";
    return createElement(InlineNote, {
      key: id,
      triggerId: "trigger-" + id,
      note: { id, body, label, trustedMarker: label, resolution: "confirmed", kind: "endnote" },
    });
  });
  await host.render(createElement("div", null, ...triggers));
  const controls = host.buttons();
  expect(controls.map((el) => el.dataset.inlineRefId)).toEqual(["a", "b"]);
  controls.forEach((control, index) => {
    const left = index === 0 ? 10 : 30;
    Object.assign(control, {
      getClientRects: () => [
        { left, top: 20, width: 10, height: 10, right: left + 10, bottom: 30 },
      ],
    });
  });
  const hit = resolveInlineHit(host.container as unknown as HTMLElement, x, 25, true);
  if (!hit) throw new Error("Expected a hit inside the 44px touch area");
  const choices = hit.kind === "ambiguous" ? hit.candidates : [hit];
  await act(async () => {
    expect(openInlineNoteGroup(choices, x, 25)).toBe(true);
  });
  return { host, hit };
}

describe("44px inline touch targets", () => {
  it.each([
    [19, "exact", first, second],
    [21, "closest", first, second],
    [29, "closest", second, first],
    [31, "exact", second, first],
  ] as const)("opens only the winning marker at x=%i (%s)", async (x, kind, winner, other) => {
    const { host, hit } = await tapPair(x);
    expect(hit).toMatchObject({ kind, refId: winner.id });
    const dialog = host.dialog();
    expect(dialog.textContent).toContain(winner.body);
    expect(dialog.textContent).not.toContain(other.body);
    expect(dialog.textContent).not.toContain("选择注释");
  });

  it("offers both numbers at the true midpoint, then opens only the selected note", async () => {
    const { host, hit } = await tapPair(25);
    expect(hit.kind === "ambiguous" && hit.candidates.map((item) => item.refId)).toEqual([
      "a",
      "b",
    ]);
    const picker = host.dialog();
    expect(picker.textContent).not.toMatch(/白衣|玉串|1\.\s*封面/u);
    const options = host.buttons(picker).filter((el) => el.textContent !== "关闭");
    expect(options).toHaveLength(2);
    expect(options[0]!.textContent).toContain("[1]");
    expect(options[1]!.textContent).toContain("[2]");
    await host.click(options[1]!);
    expect(host.dialog().textContent).toContain(second.body);
    expect(host.dialog().textContent).not.toContain(first.body);
  });
});

const citation: ReaderAnnotationRef = {
  id: "r1",
  kind: "endnote",
  channel: "annotation",
  definitionId: "white",
  resolution: "confirmed",
  anchor,
  semanticGeneration: 7,
};
const white = {
  id: "white",
  kind: "endnote",
  body: first.body,
  trustedMarker: "[1]",
  ownerChapterKey: here.chapterKey,
  semanticGeneration: 7,
  resolution: "confirmed",
  backlinks: [link],
} satisfies ReaderAnnotationBody;
const excluded = {
  foreign: { ...white, id: "foreign", ownerChapterKey: elsewhere.chapterKey, body: "外章注文" },
  ambiguous: { ...white, id: "ambiguous", resolution: "ambiguous", body: "待选注文" },
  stale: { ...white, id: "stale", semanticGeneration: 6, body: "旧版注文" },
  orphan: { id: "orphan", kind: "endnote", resolution: "confirmed", body: "无归属注文" },
} satisfies Record<string, ReaderAnnotationBody>;
const chapter: ReaderChapter = {
  index: here.chapterIndex,
  key: here.chapterKey,
  title: "第一章",
  semanticGeneration: 7,
  html: "",
  wordCount: 12,
  paragraphs: [
    { id: "p0", index: 0, text: "[1]第一处", inlineRefs: [citation] },
    { id: "p1", index: 1, text: "[1]第二处", inlineRefs: [{ ...citation, id: "r2" }] },
  ],
  annotationBodies: { white, ...excluded },
};

function listProps(section: ReaderChapter) {
  return {
    chapter: section,
    capturePosition: () => ({ page: 2, scrollOffset: 180 }),
    onJump: vi.fn<EndnoteListProps["onJump"]>(async () => "applied" as const),
    onReparse: vi.fn(),
    onLayoutChange: vi.fn(),
  } satisfies EndnoteListProps;
}

describe("chapter-end notes", () => {
  it("keeps a single local entry with both return points in source order", () => {
    const notes = collectChapterEndnotes(chapter);
    expect(notes.map((note) => note.id)).toEqual(["white"]);
    expect(notes[0]?.backlinks).toEqual([link, { ...link, refId: "r2", paragraphIndex: 1 }]);
  });

  it("omits the entire section when no confirmed definition belongs to this chapter", async () => {
    const host = mountReader();
    for (const annotationBodies of [{}, excluded]) {
      await host.render(createElement(EndnoteList, listProps({ ...chapter, annotationBodies })));
      expect(host.container.elements).toHaveLength(0);
    }
  });

  it("starts collapsed, remeasures both transitions and restores the exact return control", async () => {
    const host = mountReader();
    const props = listProps(chapter);
    await host.render(createElement(EndnoteList, props));
    const toggle = host.buttons().find((button) => button.textContent.includes("章末注释（1）"));
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
    expect(host.container.textContent).not.toContain(first.body);
    props.onLayoutChange.mockClear();

    await host.click(toggle!);
    expect(toggle!.getAttribute("aria-expanded")).toBe("true");
    expect(host.doc.activeElement).toBe(toggle);
    expect(props.onLayoutChange).toHaveBeenCalledOnce();
    expect(host.container.textContent.split(first.body)).toHaveLength(2);
    expect(host.container.textContent).not.toMatch(/外章注文|待选注文|旧版注文|无归属注文/u);
    const links = () => host.buttons().filter((button) => button.textContent === "查看原文");
    expect(links()).toHaveLength(2);
    await host.click(links()[1]!);
    expect(props.onJump).toHaveBeenCalledOnce();
    const [destination, returnPoint] = props.onJump.mock.calls[0]!;
    expect(destination).toMatchObject({ refId: "r2", ...here, paragraphIndex: 1 });
    expect(returnPoint).toMatchObject({
      ...here,
      page: 2,
      scrollOffset: 180,
      entry: { kind: "endnote", noteId: white.id, candidateId: "r2" },
    });

    await host.click(toggle!);
    expect(toggle!.getAttribute("aria-expanded")).toBe("false");
    expect(props.onLayoutChange).toHaveBeenCalledTimes(2);
    expect(host.doc.activeElement).toBe(toggle);
    expect(host.container.textContent).not.toContain(first.body);
    await host.render(createElement(EndnoteList, { ...props, returnPoint }));
    expect(toggle!.getAttribute("aria-expanded")).toBe("true");
    expect(links()).toHaveLength(2);
    expect(host.doc.activeElement).toBe(links()[1]);
    expect(props.onLayoutChange).toHaveBeenCalledTimes(3);
  });

  it("never derives a number from image order, occurrence or alt text", async () => {
    const image: ReaderAnnotationRef = {
      ...citation,
      id: "art-ref",
      definitionId: "art",
      anchor: { type: "image", occurrence: 5, offsetUtf16: 0, label: "[37]" },
    };
    const section: ReaderChapter = {
      ...chapter,
      paragraphs: [
        ...chapter.paragraphs,
        { id: "p2", index: 2, text: "图注", inlineRefs: [image] },
      ],
      annotationBodies: {
        white,
        art: {
          id: "art",
          kind: "endnote",
          body: "图片注文",
          resolution: "confirmed",
          semanticGeneration: 7,
        },
      },
    };
    const notes = collectChapterEndnotes(section);
    expect(notes.map((note) => note.id)).toEqual(["white", "art"]);
    expect(notes[1]?.label).toBeUndefined();
    const host = mountReader();
    await host.render(createElement(EndnoteList, listProps(section)));
    const toggle = host.buttons().find((button) => button.textContent.includes("章末注释（2）"));
    expect(toggle).toBeDefined();
    await host.click(toggle!);
    const row = host.container.elements.find(
      (el) => el.tagName === "li" && el.textContent.includes("图片注文"),
    );
    expect(row).toBeDefined();
    const marker = host.buttons(row).find((el) => el.dataset.endnoteFocus === "marker");
    expect(marker?.textContent).toBe("");
    expect(marker?.getAttribute("aria-label")).toContain("注");
    expect(marker?.getAttribute("aria-label")).not.toMatch(/\d/u);
    expect(row!.textContent).not.toMatch(/\[(?:2|5|6|37)\]/u);
  });
});

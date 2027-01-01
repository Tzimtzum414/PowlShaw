import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";
import { InlineNote, InlineNoteBody } from "../apps/client/src/reader/InlineNote";
import {
  activateReaderPreview,
  bindPreviewDismissal,
  chapterNavigation,
  galleryBlockResource,
  previewImage,
  previewTargetHidden,
  readerIndexEntries,
  selectIndexPages,
  watchPreviewImage,
  type ReaderPreviewScope,
} from "../apps/client/src/reader/rich-text";

const client = createRequire(new URL("../apps/client/src/reader/InlineNote.tsx", import.meta.url));
const { renderToStaticMarkup } = client("react-dom/server");
const { createElement } = client("react");

const row = { index: 2, id: "p", text: "Term, iv" };
const target = { type: "image", chapterIndex: 1, chapterKey: "c", occurrence: 7 } as const;
const http = "http://psreader.localhost/v3/demo/";
const native = "psreader://localhost/v3/demo/";
const image = "image1_3";

function fixture(prefix = http, hidden = false) {
  const controller = new AbortController();
  const { signal } = controller;
  const paragraph = {
    ...row,
    imageMetadata: { occurrence: 7, ordinal: 3, paragraph: 2, alt: "block" },
    imageUrl: prefix + image,
    hasHeimu: hidden,
  };
  const chapter = {
    index: 1,
    key: "c",
    title: "chapter",
    html: "",
    wordCount: 0,
    windowId: "demo",
    windowInvalidated: signal,
    imageUrl: prefix + "first",
    paragraphs: [
      { ...row, index: 0, imageUrl: prefix + "first", imageMetadata: { occurrence: 5 } },
      {
        ...row,
        index: 1,
        inlineImages: [
          {
            occurrence: 2,
            kind: "inline" as const,
            url: prefix + image,
            offsetUtf16: 0,
            alt: "inline",
          },
        ],
      },
      paragraph,
    ],
  };
  const binding = { bookId: "book", chapterKey: "c", chapterIndex: 1, windowId: "demo", signal };
  const scope: ReaderPreviewScope = {
    bookId: "book",
    chapters: [chapter],
    getPreviewWindow: () => binding,
  };
  return { controller, scope, chapter, binding, paragraph };
}

describe("reader preview boundaries", () => {
  it("selects nested pages, repeated terms and legacy printed labels", () => {
    const entries = [
      { id: "one", term: "Term", printedLabel: "x", excerpt: "old" },
      {
        subentries: [
          {
            subentries: [
              {
                id: "two",
                term: "Term",
                pages: [{ printedPageLabel: " iv " }, { printedPageLabel: "5–7", target }],
              },
            ],
          },
        ],
      },
    ];
    const pages = readerIndexEntries(entries, row, "two")[0]!.pages;
    expect(pages.map((p) => p.printedPageLabel)).toEqual(["iv", "5–7"]);
    expect(pages[1]?.target).toEqual(target);
    expect(readerIndexEntries(entries, row)[0]?.pages[0]).toMatchObject({
      printedPageLabel: "x",
      excerpt: "old",
    });
    expect(readerIndexEntries(entries, row, "unknown")).toEqual([]);
  });

  it("bounds cycles and retains unresolved, see-also and partially damaged rows", () => {
    const entries: unknown[] = [
      null,
      { id: "a", paragraphIndex: 2, seeAlso: [1, "Other"] },
      { id: "b", term: "Term", pages: [] },
      {
        id: "c",
        term: "Term",
        pages: [
          null,
          {},
          { printedPageLabel: 1 },
          { printedLabel: "  " },
          { printedPageLabel: "v", candidates: [null] },
        ],
      },
    ];
    entries.push({ subentries: entries });
    expect(readerIndexEntries(entries, row)[0]).toMatchObject({
      term: "索引",
      pages: [],
      seeAlso: ["Other"],
    });
    expect(readerIndexEntries(entries, row, "b")[0]?.pages).toEqual([]);
    expect(readerIndexEntries(entries, row, "c")[0]?.pages).toEqual([{ printedPageLabel: "v" }]);
    expect(readerIndexEntries({}, row)).toEqual([]);
    let nested: unknown = entries;
    for (let i = 0; i < 100; i++) nested = [{ subentries: nested }];
    expect(readerIndexEntries(nested, row)).toEqual([]);
  });

  it.each([http, native])("matches only a mounted occurrence on %s", (prefix) => {
    const { scope, controller, chapter } = fixture(prefix);
    expect(previewImage(scope, target)).toMatchObject({ src: prefix + image, alt: "block" });
    expect(previewImage(scope, { ...target, occurrence: 2 })?.alt).toBe("inline");
    expect(previewImage(scope, { ...target, occurrence: 0 })).toBeUndefined();
    expect(previewImage(scope, { ...target, paragraphIndex: 0 })).toBeUndefined();
    expect(previewImage(scope, { ...target, chapterKey: "other" })).toBeUndefined();
    expect(previewImage({ ...scope, bookId: "other" }, target)).toBeUndefined();
    expect(previewImage({ ...scope, getPreviewWindow: undefined }, target)).toBeUndefined();
    chapter.paragraphs.push(chapter.paragraphs[2]!);
    expect(previewImage(scope, target)).toBeUndefined();
    chapter.paragraphs.pop();
    controller.abort();
    expect(previewImage(scope, target)).toBeUndefined();
  });

  it("rejects mixed authorities, stale signals, external URLs and encoded traversal", () => {
    const { scope, binding, paragraph } = fixture();
    const stale = { ...binding, signal: new AbortController().signal };
    expect(previewImage({ ...scope, getPreviewWindow: () => stale }, target)).toBeUndefined();
    for (const prefix of [
      "http://psreader.localhost.invalid/v3/demo/",
      "http://psreader.localhost:80/v3/demo/",
      "psreader://localhost:7/v3/demo/",
      "psreader://x@localhost/v3/demo/",
      "https://example.invalid/v3/demo/",
      "psreader://localhost/v3/other/",
      http + "%2e%2e/",
      native + "a%252f",
      native + "../",
      http + "?",
    ]) {
      paragraph.imageUrl = prefix + image;
      expect(previewImage(scope, target)).toBeUndefined();
    }
  });

  it.each(["mouse", "keyboard", "touch"])(
    "isolates %s preview activation and permits 下章",
    (input) => {
      const { chapter } = fixture();
      const destination = { type: "chapter", chapterKey: "c", chapterIndex: 1 } as const;
      const button = new EventTarget();
      const close = vi.fn();
      const open = vi.fn(() => {
        bindPreviewDismissal(button, chapter.windowInvalidated, close);
        return true;
      });
      const navigate = vi.fn();
      const progress = vi.fn();
      let channel = "annotation";
      let kind = "glossary";
      button.addEventListener("click", (event) => {
        if (
          activateReaderPreview(
            event,
            () => !chapterNavigation({ channel, kind, target: destination }, chapter) && open(),
          )
        )
          return;
        navigate();
      });
      const click = () => {
        const event = Object.assign(new Event("click", { cancelable: true }), {
          detail: input === "keyboard" ? 0 : 1,
          pointerType: input,
        });
        if (button.dispatchEvent(event)) progress();
        else {
          const escape = Object.assign(new Event("keydown", { cancelable: true }), {
            key: "Escape",
          });
          expect(button.dispatchEvent(escape)).toBe(false);
        }
      };
      for (kind of ["footnote", "annotation", "glossary", "index", "page_reference"]) click();
      channel = "navigation";
      kind = "index_reference";
      click();
      expect(open).toHaveBeenCalledTimes(6);
      expect(close).toHaveBeenCalledTimes(6);
      expect(navigate).not.toHaveBeenCalled();
      expect(progress).not.toHaveBeenCalled();
      kind = "nav";
      click();
      expect(navigate).toHaveBeenCalledOnce();
    },
  );

  it("reports load errors once and discards callbacks after leaving the image", () => {
    const { controller } = fixture();
    const failed = vi.fn();
    const first = watchPreviewImage(controller.signal, failed);
    first.error();
    first.error();
    expect(failed).toHaveBeenCalledOnce();
    const late = watchPreviewImage(controller.signal, failed);
    late.dispose();
    late.error();
    expect(failed).toHaveBeenCalledOnce();
    const active = watchPreviewImage(controller.signal, failed);
    controller.abort();
    active.error();
    expect(failed).toHaveBeenCalledTimes(2);
    active.dispose();
  });

  it.each([http, native])("rejects held resources across a W03 rebind on %s", (prefix) => {
    const old = fixture(prefix);
    const current = fixture(prefix);
    const { chapter, paragraph, binding, scope } = current;
    const held = previewImage(old.scope, target)!;
    chapter.windowId = "new";
    binding.windowId = "new";
    const block = () => ({ ...paragraph, imageKind: "illustration" as const });
    expect(previewImage(scope, target)).toBeUndefined();
    expect(galleryBlockResource(chapter, block())).toBe(false);
    expect(
      previewImage({ ...scope, getPreviewWindow: old.scope.getPreviewWindow }, target),
    ).toBeUndefined();
    paragraph.imageUrl = prefix.replace("/demo/", "/new/") + image;
    expect(previewImage(scope, target)?.src).toBe(paragraph.imageUrl);
    expect(galleryBlockResource(chapter, block())).toBe(true);
    old.controller.abort();
    expect(held.signal.aborted).toBe(true);
    expect(previewImage(old.scope, target)).toBeUndefined();
    expect(previewImage(scope, target)?.signal).toBe(chapter.windowInvalidated);
    chapter.windowId = "later";
    expect(previewImage(scope, target)).toBeUndefined();
    expect(galleryBlockResource(chapter, block())).toBe(false);
    current.controller.abort();
    expect(previewImage(scope, target)).toBeUndefined();
  });

  it("separates reflow ordinals, occurrence IDs and fixed-page keys", () => {
    const { chapter, paragraph, scope } = fixture();
    for (const key of ["image7_3", "image1_7", "item1", "gallery_1", "glyph_mask_1_3"]) {
      paragraph.imageUrl = http + key;
      expect(previewImage(scope, target)).toBeUndefined();
    }
    const fixed = { ...paragraph, imageUrl: http + "item1", imageKind: "fixed-page" as const };
    const fixedChapter = { ...chapter, paragraphs: [fixed] };
    const fixedScope = { ...scope, chapters: [fixedChapter] };
    expect(previewImage(fixedScope, target)?.src).toBe(fixed.imageUrl);
    expect(galleryBlockResource(fixedChapter, fixed)).toBe(true);
    expect(previewImage(fixedScope, { ...target, occurrence: 0 })).toBeUndefined();
    fixed.imageUrl = http + "item2";
    expect(previewImage(fixedScope, target)).toBeUndefined();
    expect(galleryBlockResource(fixedChapter, fixed)).toBe(false);
  });

  it("keeps W02 duplicate labels distinct and tolerates malformed target fields", () => {
    const entries = readerIndexEntries(
      [
        { id: "other", term: "Term", paragraphIndex: 1, pages: [] },
        {
          id: "here",
          term: "Term",
          paragraphIndex: 2,
          pages: [
            { printedPageLabel: "12", definitionId: "a", target },
            { printedPageLabel: "12", definitionId: "b", hasHeimu: true },
            { printedPageLabel: "xiv", target: { ...target, caption: {} } },
          ],
        },
      ],
      row,
    );
    expect(entries.length).toBe(1);
    expect(selectIndexPages(entries, "Term").length).toBe(3);
    expect(selectIndexPages(entries, "12", "b")).toEqual([entries[0]!.pages[1]]);
    expect(selectIndexPages(entries, "12", "stale")).toEqual([]);
    expect(selectIndexPages(entries, "xiv")[0]?.target).toBeUndefined();
  });

  it("blocks hidden source and destination jumps without swallowing explicit chapter nav", () => {
    const { chapter, paragraph } = fixture(http, true);
    const ref = {
      channel: "navigation",
      kind: "toc",
      target: {
        type: "text" as const,
        chapterKey: "c",
        chapterIndex: 1,
        paragraphIndex: 2,
        startUtf16: 0,
      },
    };
    expect(chapterNavigation(ref, chapter)).toBe(false);
    expect(galleryBlockResource(chapter, { ...paragraph, imageKind: "illustration" })).toBe(false);
    paragraph.hasHeimu = false;
    expect(chapterNavigation({ ...ref, hasHeimu: true }, chapter)).toBe(false);
    expect(chapterNavigation(ref, chapter)).toBe(true);
  });

  it("dismisses once on release and ignores events from the detached window", () => {
    const owner = new EventTarget();
    const { controller } = fixture();
    const close = vi.fn();
    const detach = bindPreviewDismissal(owner, controller.signal, close);
    controller.abort();
    owner.dispatchEvent(Object.assign(new Event("keydown"), { key: "Escape" }));
    detach();
    expect(close).toHaveBeenCalledOnce();
  });

  it("hides body, title, source, image and alt until manual reveal", () => {
    const { scope } = fixture(http, true);
    const note = {
      id: "n",
      label: "covered-label",
      term: "covered-term",
      hasHeimu: true,
      body: "covered-body",
      alt: "covered-alt",
      source: "covered-source",
      target,
    };
    expect(previewTargetHidden(scope.chapters, target)).toBe(true);
    const trigger = renderToStaticMarkup(createElement(InlineNote, { note, triggerId: "test" }));
    const closed = renderToStaticMarkup(createElement(InlineNoteBody, { note, scope }));
    expect(trigger + closed).not.toMatch(/covered-|<img|psreader/);
    const opened = renderToStaticMarkup(
      createElement(InlineNoteBody, { note, scope, revealed: true }),
    );
    expect(opened).toContain("covered-alt");
    expect(opened).toContain("covered-body");
    expect(opened).toContain(http + image);
  });

  it("resolves a redacted body only after reveal in its live reader window", () => {
    const { scope, controller } = fixture(http, true);
    const note = {
      id: "n",
      label: "n",
      body: "[黑幕]",
      hasHeimu: true,
      target: {
        type: "text" as const,
        chapterIndex: 1,
        chapterKey: "c",
        paragraphIndex: 2,
        startUtf16: 0,
        endUtf16: 4,
        exact: "Term",
      },
    };
    const render = (revealed: boolean) =>
      renderToStaticMarkup(createElement(InlineNoteBody, { note, scope, revealed }));
    expect(render(false)).not.toContain("Term");
    expect(render(true)).toContain("Term, iv");
    controller.abort();
    expect(render(true)).toContain("未能定位");
    expect(render(true)).not.toMatch(/Term|黑幕/);
  });

  it("conceals the target's paragraph even without a note-level flag", () => {
    const { scope, controller } = fixture(http, true);
    const note = {
      id: "n",
      label: "covered-label",
      body: "covered-body",
      target: { ...target, caption: "covered-caption" },
    };
    const trigger = renderToStaticMarkup(
      createElement(InlineNote, { note, scope, triggerId: "test" }),
    );
    const body = () => renderToStaticMarkup(createElement(InlineNoteBody, { note, scope }));
    expect(trigger + body()).not.toMatch(/covered-|<img|psreader/);
    controller.abort();
    expect(body()).toContain("未能定位");
    expect(body()).not.toMatch(/covered-|<img|psreader/);
  });

  it("ignores annotation URLs and fails closed after release or a late old-book lookup", () => {
    const { scope, controller } = fixture();
    const note = {
      id: "n",
      label: "picture",
      body: "",
      target: { ...target, url: http + "first" },
    };
    const render = (active: ReaderPreviewScope) =>
      renderToStaticMarkup(createElement(InlineNoteBody, { note, scope: active }));
    expect(render(scope)).not.toContain(http + "first");
    const oldLookup = scope.getPreviewWindow;
    const next = fixture();
    expect(render({ ...next.scope, getPreviewWindow: oldLookup })).toContain("未能定位");
    controller.abort();
    expect(render(scope)).not.toContain("<img");
    expect(render(scope)).toContain("未能定位");
    expect(render(next.scope)).toContain("<img");
  });
});

import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";
import {
  READER_CLASSIFIER_VERSION,
  isValidReaderInlineAnchor,
  readerAnnotationBodySchema,
  readerImageOccurrencesSchema,
  readerInternalTargetSchema,
  type ReaderAnnotationRef,
} from "../packages/contracts/src/mobile/reader-protocol";
import { readingBookStateSchema } from "../packages/contracts/src/mobile/v3/revocation";
import {
  READING_SEMANTICS_VERSION,
  readingChapterSemanticsSchema,
} from "../packages/contracts/src/mobile/v3/reading-semantics";
import {
  READER_CONTENT_VERSION,
  READER_SEMANTIC_VERSION,
} from "../packages/contracts/src/reader/annotation-semantics";
import { projectReadingChapter } from "../packages/contracts/src/dto/reading-projection";
import { bookFromRow, readingPredicates } from "../apps/web/src/server/reading/permissions";
import {
  createImageTapArbiter,
  IMAGE_DOUBLE_TAP_MS,
} from "../apps/web/src/components/reading/readingImageGestures";
import type { ReaderChapter, ReaderWindow } from "../apps/client/src/ports/types";
import {
  AnnotationModal,
  type AnnotationModalProps,
} from "../apps/client/src/reader/AnnotationModal";
import { getNoteContent } from "../apps/client/src/reader/noteContent";
import { createNoteHistory, type NoteMove } from "../apps/client/src/reader/noteHistory";
import { BookWindow, validChapter } from "../apps/client/src/reader/book-window";
import {
  inlineImageMetrics,
  isBlockImage,
  legacyInlineKind,
} from "../apps/client/src/reader/book-pages";
import { resolveChapterTitleDisplay } from "../apps/client/src/reader/chapterTitle";
import { resolveInlineHit } from "../apps/client/src/reader/inlineHitTest";
import {
  annotationNote,
  InlineNoteBody,
  isNoteMarker,
  segmentInlineReferences,
  verifiedFootnotes,
  type InlineFootnote,
} from "../apps/client/src/reader/InlineNote";
import { resolveLocation } from "../apps/client/src/reader/readerAnchor";
import {
  gestureStart,
  isImageDoubleTap,
  moveGesture,
  tapTurn,
} from "../apps/client/src/reader/readerGestures";
import {
  activateReaderPreview,
  alignMarkup,
  bindPreviewDismissal,
  galleryBlockResource,
  previewChapter,
  previewImage,
  readerIndexEntries,
  selectIndexPages,
  type MarkupNode,
} from "../apps/client/src/reader/rich-text";
import fixtures from "./fixtures/reader-v310.json";

// S01–S05 是五张截图的等价输入。expected 也供各端渲染、手势和原生存储测试复用。
// 本套件验证可离线调用的生产接口，像素、焦点和落盘结果须由对应宿主采集。
const { cases, modal } = fixtures;
const client = createRequire(new URL("../apps/client/src/reader/InlineNote.tsx", import.meta.url));
const { createElement } = client("react");
const { renderToStaticMarkup } = client("react-dom/server");

function render(note: InlineFootnote, revealed = false): string {
  return renderToStaticMarkup(createElement(InlineNoteBody, { note, revealed }));
}

function card(props: Pick<AnnotationModalProps, "candidates" | "originalNote" | "marker">): string {
  return renderToStaticMarkup(
    createElement(AnnotationModal, {
      ...props,
      onClose: vi.fn(),
      onViewOriginal: vi.fn(),
      onReparse: vi.fn(),
    }),
  );
}

function plain(markup: string) {
  return markup.replace(/<br\s*\/?>/gu, "\n").replace(/<[^>]+>/gu, "");
}

function chapter(key: string, texts: string[], index = 0): ReaderChapter {
  return {
    key,
    index,
    title: "",
    html: "",
    wordCount: 0,
    paragraphs: texts.map((text, i) => ({ id: key + "-" + i, index: i, text })),
  };
}

function reference(
  anchor: { label: string; startUtf16: number; endUtf16: number },
  definitionId: string,
) {
  return {
    channel: "annotation",
    kind: "footnote",
    id: "ref-" + definitionId,
    definitionId,
    anchor: { type: "text", ...anchor },
  } satisfies ReaderAnnotationRef;
}

function markup(tags: string[], text: string) {
  return tags.reduceRight<MarkupNode>(
    (node, tag) => ({ nodeType: 1, nodeName: tag, nodeValue: null, childNodes: [node] }),
    { nodeType: 3, nodeName: "#text", nodeValue: text, childNodes: [] },
  );
}

describe("v3.10.0 · 五图验收", () => {
  it("固定样本编号、坐标和所有注释共用的模态卡标准", () => {
    expect(fixtures).toMatchObject({
      version: "3.10.0",
      schemaVersion: 1,
      coordinates: "zero-based, UTF-16 [startUtf16,endUtf16)",
    });
    expect(Object.keys(cases)).toEqual([
      "S01",
      "S02",
      "S03",
      "S04",
      "S05",
      ...Array.from({ length: 12 }, (_, i) => "E" + String(i + 1).padStart(2, "0")),
    ]);
    expect(modal).toEqual({
      placement: "center",
      paper: "inherit",
      marker: "vermilion",
      font: "Zhuque Fangsong",
      borderLayers: 1,
      minHitPx: 44,
      restoreFocus: "trigger",
      overflow: "scroll",
      truncate: false,
      dk2MinContrast: { text: 4.5, control: 3 },
    });
    for (const { expected } of [cases.S01, cases.S05, cases.E02])
      expect(expected.surface).toBe("modal");
  });

  it("S01 · 空 body 从原始 runs 渲染全文，点击注号不翻页", () => {
    const { input, expected } = cases.S01;
    expect(input.definition.body).toBe("");
    const ref = reference(input.anchor, input.definition.id);
    const { id, body, runs } = readerAnnotationBodySchema.parse(input.definition);
    const note = annotationNote(ref, { id, body, ...(runs && { runs }) });
    expect(verifiedFootnotes(input.text, [note])).toEqual([note]);
    expect(plain(render(note))).toBe(expected.body);
    const modalBody = card({
      marker: input.anchor.label,
      candidates: [{ id, body, ...(runs && { runs }) }],
    });
    expect(plain(modalBody)).toContain(expected.body);
    expect(modalBody).toContain("overflow-y-auto");
    const turn = vi.fn();
    const target = new EventTarget();
    target.addEventListener("click", (event) => activateReaderPreview(event, () => true));
    if (target.dispatchEvent(new Event("click", { cancelable: true }))) turn();
    expect(turn).toHaveBeenCalledTimes(expected.pageTurns);
  });

  it("S01 · 12px 注号周围的粗指针热区达到 44px", () => {
    const rect = { left: 44, top: 44, right: 56, bottom: 56, width: 12, height: 12 };
    const element = { id: "f1", closest: () => null, getClientRects: () => [rect] };
    const container = { querySelectorAll: () => [element] } as unknown as HTMLElement;
    for (const delta of [-modal.minHitPx / 2, modal.minHitPx / 2]) {
      expect(resolveInlineHit(container, 50 + delta, 50 + delta, true)).toMatchObject({
        kind: "nearby",
        refId: "f1",
      });
      expect(resolveInlineHit(container, 50 + delta, 50 + delta, false)).toBeNull();
    }
  });

  it("S02 · 非 BMP 字与组合音标之后的注号不漂移，错标 h5 不提升为章名", () => {
    const { input, expected } = cases.S02;
    const book = chapter("bridge", [input.text]);
    const rich = alignMarkup(markup(["body", input.tag], input.text), book.paragraphs);
    expect(rich?.get(0)?.level ? "heading" : "body").toBe(expected.role);
    expect(resolveChapterTitleDisplay(book, "渡口", rich).display).toBe(expected.title);
    const heading = alignMarkup(
      markup(["body", "h2"], "第二章"),
      chapter("toc", ["第二章"]).paragraphs,
    );
    expect(heading?.get(0)?.level).toBe(2);
    const ref = reference(input.anchor, "bridge");
    expect(isValidReaderInlineAnchor(input.text, ref.anchor)).toBe(true);
    const { segments, fallback } = segmentInlineReferences(input.text, [ref]);
    expect(segments.map((s) => s.text)).toEqual(expected.parts);
    expect(segments[1]?.annotations).toEqual([ref]);
    expect(fallback).toEqual([]);
    for (const startUtf16 of input.badStartsUtf16) {
      const bad = reference(
        { ...input.anchor, startUtf16, endUtf16: startUtf16 + input.anchor.label.length },
        "bad",
      );
      expect(isValidReaderInlineAnchor(input.text, bad.anchor)).toBe(false);
      const result = segmentInlineReferences(input.text, [bad]);
      expect(result.fallback).toEqual([bad]);
      expect(result.segments.map((s) => s.text).join("")).toBe(input.text);
    }
  });

  it("S03 · 宽图保持比例，拒绝旧方框，修复后的插图可进图库", () => {
    const { input, expected } = cases.S03;
    expect([input.width, input.height, input.legacyBoxEm]).toEqual([1200, 180, 1.15]);
    const legacy = {
      imageKind: input.legacyKind,
      imageWidth: input.width,
      imageHeight: input.height,
      displayWidthEm: input.legacyBoxEm,
      displayHeightEm: input.legacyBoxEm,
    };
    expect(legacyInlineKind(legacy)).toBeUndefined();
    const metrics = inlineImageMetrics(input.legacyKind, legacy);
    expect(metrics.block).toBe(true);
    expect(metrics.style).toMatchObject({ width: "100%", height: "auto", objectFit: "contain" });
    const width = input.availableWidthPx;
    expect({ width, height: width * metrics.ratio! }).toEqual(expected.fitPx);
    expect(expected.fitPx.height).toBeGreaterThan(input.legacyBoxEm * input.fontPx);
    const book = chapter("river", [""]);
    const block = {
      ...book.paragraphs[0]!,
      imageKind: "illustration" as const,
      imageWidth: input.width,
      imageHeight: input.height,
      imageAlt: input.alt,
      imageUrl: "asset://localhost/" + input.asset,
    };
    expect(block.imageKind).toBe(expected.kind);
    expect(galleryBlockResource(book, block)).toBe(true);
  });

  it("S03 · 同图双击、单击、横滑、双指缩放各自独立", () => {
    const { input, expected } = cases.S03;
    const tap = { image: {} as HTMLElement, x: input.tapX, y: 20, pointerType: "touch", time: 100 };
    const second = { ...tap, x: tap.x - 2, time: 250 };
    expect(isImageDoubleTap(null, tap)).toBe(expected.singleTap.zoom);
    expect(isImageDoubleTap(tap, second)).toBe(expected.doubleTap.zoom);
    expect(isImageDoubleTap(tap, { ...second, image: {} as HTMLElement })).toBe(false);
    expect(tapTurn(tap.x, { left: 0, width: input.availableWidthPx }, false, false)).toBe(
      expected.singleTap.turns,
    );
    vi.useFakeTimers();
    try {
      const turn = vi.fn();
      const zoom = vi.fn();
      const taps = createImageTapArbiter(turn, zoom);
      taps.start(tap.image, tap);
      taps.end(tap);
      vi.advanceTimersByTime(IMAGE_DOUBLE_TAP_MS);
      expect(turn).toHaveBeenCalledTimes(expected.singleTap.turns);
      expect(zoom).not.toHaveBeenCalled();
      turn.mockClear();
      taps.start(tap.image, tap);
      taps.end(tap);
      vi.advanceTimersByTime(second.time - tap.time);
      taps.start(second.image, second);
      vi.advanceTimersByTime(IMAGE_DOUBLE_TAP_MS);
      taps.end(second);
      vi.runOnlyPendingTimers();
      expect(turn).toHaveBeenCalledTimes(expected.doubleTap.turns);
      expect(zoom).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
    const start = gestureStart(false, false, false);
    const drag = moveGesture(start, input.swipe.dx, input.swipe.dy, false);
    expect(drag).toBe(expected.swipe);
    expect(moveGesture(drag, 0, 0, false, 2)).toBe(expected.pinch);
  });

  it("S04 · 五个编号都可精确往返，拒绝把出现次序当编号", async () => {
    const { input, expected } = cases.S04;
    const { endnotes, paragraphs, chapterKey } = input;
    expect(expected).toMatchObject({
      expanded: true,
      separatorLines: 1,
      numbering: "hanging",
      jumpTriggers: ["number", "查看原文"],
      returnTo: "endnote",
    });
    expect(endnotes.map((n) => n.label)).toEqual(["[1]", "[2]", "[3]", "[4]", "[5]"]);
    const book = chapter(chapterKey, [
      ...paragraphs,
      ...endnotes.map((n) => n.label + " " + n.body),
    ]);
    const moves: NoteMove[] = [];
    const history = createNoteHistory({
      bookId: "river",
      isCurrent: () => true,
      loadChapter: async () => book,
      apply: (move) => {
        moves.push(move);
        return true;
      },
    });
    for (const [i, { label, body }] of endnotes.entries()) {
      const backlinks = paragraphs.flatMap((text, paragraphIndex) => {
        const startUtf16 = text.indexOf(label);
        if (startUtf16 < 0) return [];
        const ref = reference({ label, startUtf16, endUtf16: startUtf16 + label.length }, label);
        return [{ refId: ref.id, chapterIndex: 0, chapterKey, paragraphIndex, anchor: ref.anchor }];
      });
      const note = readerAnnotationBodySchema.parse({
        id: label,
        kind: "endnote",
        body,
        backlinks,
      });
      const link = note.backlinks?.[0];
      if (note.backlinks?.length !== 1 || link?.anchor.type !== "text")
        throw new Error("失联 " + label);
      const target = { paragraphIndex: link.paragraphIndex, startUtf16: link.anchor.startUtf16 };
      expect(target).toEqual(expected.targets[i]);
      const back = { paragraphIndex: paragraphs.length + i, startUtf16: 0 };
      expect(body.trim()).not.toBe("");
      expect(isNoteMarker({ id: label, label, body })).toBe(true);
      const from = {
        chapterIndex: 0,
        chapterKey,
        ...back,
        entry: { kind: "endnote" as const, noteId: label },
      };
      expect(await history.jump(link, from)).toBe("applied");
      expect(moves.at(-1)).toMatchObject({ kind: "jump", position: { chapterKey, ...target } });
      expect(await history.back()).toBe("applied");
      expect(moves.at(-1)).toEqual({ kind: "back", position: from });
      expect(await history.jump({ ...link, chapterKey: "wrong" }, from)).toBe("unavailable");
      expect(history.canGoBack).toBe(false);
    }
    history.dispose();
  });

  it("S05 · 嵌套引文只渲染一次注释内容，卡内不继承原书框层", () => {
    const { input, expected } = cases.S05;
    const book = chapter("nested", [input.body]);
    const rich = alignMarkup(
      markup(["body", ...input.ancestors, "p"], input.body),
      book.paragraphs,
    );
    expect(rich?.get(0)?.quoted).toBe(true);
    const body = card({ candidates: [{ id: "quote", body: input.body }] });
    expect(plain(body).split(input.body)).toHaveLength(2);
    expect(body.match(/<dialog\b/gu)).toHaveLength(1);
    expect(body).not.toMatch(/<(?:blockquote|aside)\b/u);
    expect(expected.outerBorderLayers + expected.innerBorderLayers).toBe(modal.borderLayers);
    expect(expected.innerBorderLayers + expected.grayPanels).toBe(0);
    expect(expected.outerBorderLayers).toBeLessThan(input.legacyBorderLayers);
  });
});

describe("v3.10.0 · 注释、索引和图像身份", () => {
  it("E01 · 章键和序号必须同时匹配，同号不能替代缺失目标", () => {
    const { input, expected } = cases.E01;
    const chapters = input.chapters.map(({ key, body }, index) => ({
      ...chapter(key, [input.label], index),
      annotationBodies: { [input.definitionId]: { id: input.definitionId, body } },
    }));
    const ref = reference(
      { label: input.label, startUtf16: 0, endUtf16: input.label.length },
      input.definitionId,
    );
    const lookup = (chapterKey: string, chapterIndex: number) => {
      const match = previewChapter(chapters, { type: "chapter", chapterKey, chapterIndex });
      const result = getNoteContent(ref, match?.annotationBodies);
      return result.missing ? null : result.text;
    };
    expect(chapters.map((c) => lookup(c.key, c.index))).toEqual(expected.bodies);
    expect(lookup(input.mismatch.chapterKey, input.mismatch.chapterIndex)).toBe(
      expected.mismatchedTarget,
    );
    expect(lookup("missing", 0)).toBeNull();
  });

  it("E02 · 万字注释逐字保留，末尾组合字不被省略", () => {
    const { input, expected } = cases.E02;
    const body = input.prefix + input.unit.repeat(input.repeat) + input.suffix;
    expect(body.length).toBeGreaterThan(10000);
    const output = plain(render({ id: "long", label: "[1]", body }));
    expect(output).toBe(body);
    expect(plain(card({ candidates: [{ id: "long", body }] }))).toContain(body);
    expect(output.includes("…")).toBe(expected.ellipsis);
  });

  it("E03 · 损坏位置只留下页码，原注与不可复制的提示分开", () => {
    const { input, expected } = cases.E03;
    const entries = readerIndexEntries(
      [{ id: "row", term: "附图", pages: [input.page] }],
      undefined,
      "row",
    );
    const [page] = selectIndexPages(entries, input.page.printedPageLabel, input.page.definitionId);
    expect(page?.printedPageLabel).toBe(input.page.printedPageLabel);
    expect(page?.target ?? null).toBe(expected.target);
    const note = annotationNote(
      {
        ...reference({ label: "xiv", startUtf16: 0, endUtf16: 3 }, input.page.definitionId),
        previewKind: "unavailable",
      },
      { id: input.page.definitionId, body: input.original },
    );
    expect(note.body).toBe(input.original);
    const output = render(note);
    expect(plain(output)).toContain(expected.notice);
    expect(plain(output)).toContain(input.original);
    expect(plain(output)).toContain("重新解析");
    expect(output).toContain("user-select:none");
    expect(note.body).not.toContain(expected.notice);
    const missing = card({ candidates: [], originalNote: input.original });
    expect(plain(missing).includes(input.original)).toBe(expected.keepOriginal);
    expect(plain(missing).includes("重新解析")).toBe(expected.manualReparse);
    expect(plain(missing)).not.toContain("查看原文");
    const placeholder = getNoteContent({ body: "暂无可用的注释内容", previewKind: "unavailable" });
    expect(Boolean(placeholder.text)).toBe(expected.copyPlaceholder);
    expect(readerInternalTargetSchema.safeParse(input.page.target).success).toBe(false);
    expect(
      readerAnnotationBodySchema.safeParse({
        id: note.id,
        body: note.body,
        completeness: "missing",
      }).success,
    ).toBe(false);
  });

  it("E04 · 同资源不同出现编号能区分，同编号冲突和过期资源均拒绝", () => {
    const { input, expected } = cases.E04;
    const controller = new AbortController();
    const binding = {
      bookId: "album",
      windowId: "images",
      chapterKey: "maps",
      chapterIndex: 0,
      signal: controller.signal,
    };
    const url = "psreader://localhost/v3/images/image0_" + input.assetOrdinal;
    const lookup = (slots: typeof input.slots, occurrence: number) => {
      const book = {
        ...chapter(binding.chapterKey, []),
        windowId: binding.windowId,
        windowInvalidated: binding.signal,
        paragraphs: slots.map((slot, index) => ({
          index,
          id: "map-" + index,
          text: "",
          imageUrl: url,
          imageKind: "illustration" as const,
          imageMetadata: { ...slot, ordinal: input.assetOrdinal, paragraph: index },
        })),
      };
      return previewImage(
        { bookId: binding.bookId, chapters: [book], getPreviewWindow: () => binding },
        { type: "image", chapterIndex: 0, chapterKey: book.key, occurrence },
      );
    };
    expect(input.slots.map((slot) => lookup(input.slots, slot.occurrence)?.alt)).toEqual(
      expected.alts,
    );
    const first = input.slots[0]!;
    expect(lookup([...input.slots, first], first.occurrence) ?? null).toBe(
      expected.ambiguousTarget,
    );
    controller.abort();
    expect(lookup(input.slots, first.occurrence)).toBeUndefined();
  });

  it("E09 · 重复印刷页码按出处分条，失效 ID 不回退到同页其他项", () => {
    const { input, expected } = cases.E09;
    const entries = readerIndexEntries([{ id: "ferry", ...input }], undefined, "ferry");
    const label = input.pages[0]!.printedPageLabel;
    const pages = selectIndexPages(entries, label);
    const targets = pages.map((p) => (p.target?.type === "text" ? p.target : null));
    expect(targets.map((t) => t?.chapterKey)).toEqual(expected.sources);
    expect(targets.map((t) => t?.exact)).toEqual(expected.excerpts);
    const choices = input.pages.map(({ definitionId, target, printedPageLabel }) => ({
      id: definitionId,
      target: readerInternalTargetSchema.parse(target),
      printedPageLabel,
      source: target.chapterKey,
      excerpt: target.exact,
    }));
    const items = card({ candidates: choices }).match(/<li\b[^>]*>[\s\S]*?<\/li>/gu) ?? [];
    expect(items).toHaveLength(choices.length);
    for (const [i, item] of items.entries()) {
      expect(plain(item)).toContain(expected.sources[i]);
      expect(plain(item)).toContain(expected.excerpts[i]);
      expect(plain(item)).toContain("查看原文");
    }
    for (const [index, page] of input.pages.entries()) {
      expect(selectIndexPages(entries, label, page.definitionId)).toEqual([pages[index]]);
    }
    expect(selectIndexPages(entries, label, "removed")).toEqual(expected.unknownDefinition);
  });

  it("E10 · 相同尺寸有不同语义，图库只接收内容插图", () => {
    const { input, expected } = cases.E10;
    const book = chapter("matrix", []);
    const slots = readerImageOccurrencesSchema.parse(
      input.images.map(({ semantic, action, alt }, occurrence) => ({
        semantic,
        action,
        alt,
        occurrence,
        classifierVersion: READER_CLASSIFIER_VERSION,
      })),
    );
    expect(slots.map((slot) => slot.semantic)).toEqual(expected.kinds);
    expect(readerImageOccurrencesSchema.safeParse([...slots, slots[0]]).success).toBe(false);
    expect(new Set(input.images.map((image) => [image.width, image.height].join("x"))).size).toBe(
      2,
    );
    const blocks = input.images.flatMap((image, index) => (isBlockImage(image) ? [index] : []));
    expect(blocks).toEqual(expected.blockIndices);
    const gallery = input.images.flatMap((image, index) => {
      const kind = slots[index]!.semantic;
      const block = {
        index,
        id: image.context,
        text: "",
        imageUrl: "asset://localhost/" + image.context + ".png",
        imageAlt: image.alt,
        imageWidth: image.width,
        imageHeight: image.height,
        imageSemantic: kind,
        ...(kind === "illustration" && { imageKind: kind }),
      };
      return galleryBlockResource(book, block) ? [index] : [];
    });
    expect(gallery).toEqual(expected.galleryIndices);
  });

  it("E11 · 只有手动揭开黑幕后才显示原注", () => {
    const { input, expected } = cases.E11;
    const note = { id: "hidden", ...input };
    expect(plain(render(note))).toBe(expected.beforeReveal);
    expect(plain(render(note, true))).toBe(expected.afterReveal);
  });
});

describe("E10 · 下载契约逐次绑定同一资源的图像角色", () => {
  const { input, expected } = cases.E10;
  const marker = {
    id: "ref-1",
    channel: "annotation",
    kind: "footnote",
    paragraphIndex: 0,
    definitionId: "fn1",
    anchor: { type: "image", occurrence: 1, offsetUtf16: 2, label: "[1]" },
  };
  const images = input.images.map(({ semantic, action, alt }, occurrence) => ({
    mediaRef: "shared.webp",
    paragraphIndex: 0,
    offsetUtf16: 2,
    classifierVersion: READER_CLASSIFIER_VERSION,
    occurrence,
    semantic,
    action,
    alt,
    ...(occurrence === 1 && { targetRefId: marker.id }),
  }));
  const payload = {
    version: READING_SEMANTICS_VERSION,
    classifierVersion: READER_CLASSIFIER_VERSION,
    contentVersion: READER_CONTENT_VERSION,
    semanticVersion: READER_SEMANTIC_VERSION,
    inlineRefs: [marker],
    annotationBodies: { fn1: { id: "fn1", body: "渡口旧称。" } },
    indexEntries: [],
    imageOccurrences: images,
  };

  it.each([3, 4])(
    "语义 v%i 保留五次出现及各自的动作，兼容原生 note-icon 别名",
    (semanticVersion) => {
      const semantics = readingChapterSemanticsSchema.parse({ ...payload, semanticVersion });
      expect(semantics.semanticVersion).toBe(semanticVersion);
      const projection = projectReadingChapter({ chapterIndex: 1, semantics });
      expect(projection?.imageOccurrences).toEqual(
        images.map((image, i) => ({ ...image, semantic: expected.kinds[i] })),
      );
      expect(projection?.originalNotes).toMatchObject([
        { status: "resolved", definitionId: "fn1", references: [marker] },
      ]);
    },
  );

  it.each([
    [0, "zoom"],
    [1, "none"],
    [2, "annotation"],
    [3, "annotation"],
    [4, "none"],
  ] as const)("拒绝 occurrence %i 错配的动作 %s", (index, action) => {
    const imageOccurrences = images.map((image, i) => (i === index ? { ...image, action } : image));
    expect(readingChapterSemanticsSchema.safeParse({ ...payload, imageOccurrences }).success).toBe(
      false,
    );
  });

  it.each(["image", "point"])("兼容无反向 ID 的旧注标，拒绝 %s 指向同位置的非注标", (type) => {
    const imageOccurrences = structuredClone(images);
    delete imageOccurrences[1]!.targetRefId;
    const parse = (occurrence: number) =>
      readingChapterSemanticsSchema.safeParse({
        ...payload,
        imageOccurrences,
        inlineRefs: [{ ...marker, anchor: { ...marker.anchor, type, occurrence } }],
      });
    expect(parse(1).success).toBe(true);
    for (const occurrence of [0, 2, 3, 4]) {
      expect(parse(occurrence).success, expected.kinds[occurrence]).toBe(false);
    }
  });

  it.each([0, 2, 3, 4])("拒绝非注标 occurrence %i 借用合法的 targetRefId", (index) => {
    const imageOccurrences = images.map((image, i) =>
      i === index ? { ...image, targetRefId: marker.id } : image,
    );
    expect(readingChapterSemanticsSchema.safeParse({ ...payload, imageOccurrences }).success).toBe(
      false,
    );
  });

  it("拒绝未知图片角色和没有对应注标的反向链接", () => {
    const imageOccurrences = [{ ...images[0], semantic: "unknown" }, ...images.slice(1)];
    expect(readingChapterSemanticsSchema.safeParse({ ...payload, imageOccurrences }).success).toBe(
      false,
    );
    expect(readingChapterSemanticsSchema.safeParse({ ...payload, inlineRefs: [] }).success).toBe(
      false,
    );
  });

  it.each(["absent", "ref-2"])("拒绝注标 targetRefId 错指 %s", (targetRefId) => {
    const other = { ...marker, id: "ref-2", anchor: { ...marker.anchor, occurrence: 5 } };
    const two = {
      ...payload,
      inlineRefs: [marker, other],
      imageOccurrences: [...images, { ...images[1]!, occurrence: 5, targetRefId: other.id }],
    };
    expect(readingChapterSemanticsSchema.safeParse(two).success).toBe(true);
    two.imageOccurrences[1] = { ...images[1]!, targetRefId };
    expect(readingChapterSemanticsSchema.safeParse(two).success).toBe(false);
  });

  it("缺失注标时保留原注位置与正文，禁止把正文开头伪造为跳转目标", () => {
    const definitionLocation = {
      chapterKey: "chapter-2",
      chapterIndex: 1,
      startParagraphIndex: 3,
      endParagraphIndex: 3,
      startUtf16: 4,
      endUtf16: 9,
    };
    const fn1 = {
      ...payload.annotationBodies.fn1,
      definitionLocation,
      missingReason: "target_missing",
    };
    const detached = {
      ...payload,
      annotationBodies: { fn1 },
      inlineRefs: [],
      imageOccurrences: [],
    };
    const semantics = readingChapterSemanticsSchema.parse(detached);
    expect(projectReadingChapter({ chapterIndex: 2, semantics })?.originalNotes).toMatchObject([
      {
        status: "missing",
        missingReason: "target_missing",
        definitionLocation,
        definition: fn1,
        references: [],
      },
    ]);
    const target = {
      type: "text",
      chapterKey: "chapter-1",
      chapterIndex: 0,
      paragraphIndex: 0,
      startUtf16: 0,
    };
    expect(readerInternalTargetSchema.safeParse(target).success).toBe(true);
    expect(
      readingChapterSemanticsSchema.safeParse({
        ...detached,
        annotationBodies: { fn1: { ...fn1, target } },
      }).success,
    ).toBe(false);
  });
});

describe("v3.10.0 · 切书、渐进升级与共读撤书", () => {
  const opening = { mode: "open", chapterIndex: 0 } as const;
  const loadBookChapters = async () => {
    throw new Error("unexpected full-book load");
  };

  it("E05 · 旧书迟到的同章回包只能释放自己的窗口", async () => {
    const { input, expected } = cases.E05;
    let resolveOld!: (window: ReaderWindow) => void;
    const late = new Promise<ReaderWindow>((resolve) => {
      resolveOld = resolve;
    });
    const view = (book: typeof input.old) => ({
      windowId: book.windowId,
      chapters: [chapter(input.chapterKey, [book.text])],
    });
    const port = {
      loadBookChapters,
      loadBookWindow: async (id: string) => (id === input.old.bookId ? late : view(input.next)),
      releaseBookWindow: vi
        .fn<(bookId: string, windowId: string) => Promise<void>>()
        .mockResolvedValue(undefined),
    };
    const old = new BookWindow(port, input.old.bookId);
    const next = new BookWindow(port, input.next.bookId);
    const pending = old.open(opening);
    old.close();
    expect(await next.open(opening)).toBe(true);
    resolveOld(view(input.old));
    expect(await pending).toBe(expected.oldAccepted);
    expect(old.chapters).toEqual([]);
    expect(next.chapters[0]?.paragraphs[0]?.text).toBe(expected.visible);
    expect(port.releaseBookWindow.mock.calls).toEqual(expected.released);
    next.close();
  });

  it("E06 · 重建中断后旧版可读，重试切换代次，原定位仍可解析", async () => {
    const { input, expected } = cases.E06;
    const { saved } = input;
    const view = (semanticGeneration: number) => ({
      chapters: [{ ...chapter("river", [input.source]), semanticGeneration }],
    });
    // 重解析提交整书快照。单章增量回包不能单独推进全书代次。
    const loadBookWindow = vi
      .fn<() => Promise<ReaderWindow>>()
      .mockResolvedValueOnce(view(input.fromGeneration))
      .mockRejectedValueOnce(new Error(input.interrupt))
      .mockResolvedValueOnce(view(input.toGeneration));
    const book = new BookWindow({ loadBookChapters, loadBookWindow }, "old-book");
    expect(await book.open(opening)).toBe(true);
    const previous = book.chapters[0];
    await expect(book.open(opening)).rejects.toThrow(input.interrupt);
    expect(book.chapters[0]).toBe(previous);
    expect(previous?.semanticGeneration).toBe(expected.afterInterrupt);
    expect(Object.keys(saved)).toEqual(expected.preserve);
    const checkAnchors = () => {
      for (const point of [saved.bookmark, saved.highlight, saved.progress]) {
        expect(
          resolveLocation({ chapterIndex: 0, chapterKey: "river", ...point }, book.chapters).kind,
        ).toBe("sentence");
      }
      expect(
        resolveLocation(
          { chapterIndex: 0, paragraphIndex: saved.bubble.paragraphIndex },
          book.chapters,
        ),
      ).toMatchObject({ kind: "chapter", position: { paragraphIndex: -1 } });
    };
    checkAnchors();
    expect(await book.open(opening)).toBe(true);
    expect(book.chapters[0]?.semanticGeneration).toBe(expected.afterRetry);
    checkAnchors();
    book.close();
  });

  it("E07 · 下架同时拒绝 Web、移动准入和已挂载章节，关闭预览", () => {
    const { input, expected } = cases.E07;
    const { state, cached } = input;
    expect(readingBookStateSchema.parse(state).canRead).toBe(false);
    expect(readingBookStateSchema.safeParse({ ...state, canRead: true }).success).toBe(false);
    expect(readingPredicates(bookFromRow(state), true, true)).toEqual({
      public: false,
      overview: false,
      body: false,
      enrollment: false,
      interaction: false,
    });
    const controller = new AbortController();
    const dismiss = vi.fn();
    bindPreviewDismissal(new EventTarget(), controller.signal, dismiss);
    const active = {
      ...chapter("closed", [cached.body]),
      html: `<p>${cached.body}</p>`,
      imageUrl: cached.image,
      annotationBodies: cached.annotationBodies,
      windowInvalidated: controller.signal,
    };
    expect(validChapter(active)).toBe(active);
    controller.abort();
    expect(dismiss).toHaveBeenCalledTimes(1);
    const cleared = validChapter(active);
    expect(cleared).toMatchObject({ deferred: true, paragraphs: [], html: "" });
    expect(cleared.annotationBodies).toBeUndefined();
    expect(cleared.imageUrl).toBeUndefined();
    expect(
      previewChapter([active], { type: "chapter", chapterKey: active.key, chapterIndex: 0 }),
    ).toBeUndefined();
    expect(expected).toMatchObject({ webBlockMs: 0, onlineStopMaxMs: 1000 });
    expect(JSON.stringify(cleared)).not.toContain(cached.body);
    expect(JSON.stringify(cleared)).not.toContain(cached.annotationBodies.fn1.body);
  });

  it("E08 · 无源时保留当前代次和原注，提示重新提供源文件", async () => {
    const { input, expected } = cases.E08;
    expect(input.source).toBeNull();
    expect(expected).toMatchObject({ autoRebuild: false, keepOriginal: true, requestSource: true });
    const original = {
      ...chapter("legacy", [input.text]),
      semanticGeneration: input.generation,
      annotationBodies: { fn: { id: "fn", body: input.note } },
    };
    const book = new BookWindow(
      {
        loadBookChapters,
        loadBookWindow: async (_, request) => {
          if (request.mode !== "open") throw new Error("missing source");
          return { chapters: [original] };
        },
      },
      "legacy",
    );
    await book.open(opening);
    await expect(book.refreshChapter(0)).rejects.toThrow("missing source");
    expect(book.chapters[0]).toMatchObject({
      ...original,
      semanticGeneration: expected.generation,
    });
    book.close();
  });

  it("E12 · 软删老成员保留读写，结营仍可补报名", () => {
    const { input, expected } = cases.E12;
    for (const key of ["softDeleted", "concluded"] as const) {
      const row = input[key];
      const book = bookFromRow({
        status: row.status,
        deleted_at: row.deletedAt,
        access_mode: "enrolled_only",
      });
      expect(readingPredicates(book, true, row.enrolled)).toMatchObject(expected[key]);
      expect(readingPredicates(book, true, true).interaction).toBe(true);
    }
  });
});

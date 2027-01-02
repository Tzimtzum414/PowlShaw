import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReaderAnnotationRef, ReaderNavigationRef } from "@powlshaw/contracts";
import { BookWindow } from "../apps/client/src/reader/book-window";
import {
  annotationNote,
  InlineNoteBody,
  isNoteMarker,
  segmentInlineFootnotes,
  segmentInlineReferences,
} from "../apps/client/src/reader/InlineNote";
import { inlineAnchorRect, resolveInlineHit } from "../apps/client/src/reader/inlineHitTest";
import { noteJumpLocation, useReaderInputs } from "../apps/client/src/reader/ReaderNavigation";
import { moveGesture } from "../apps/client/src/reader/readerGestures";
import {
  createWheelTurnState,
  handleNormalizedWheelTurn,
} from "../apps/client/src/reader/wheelTurn";

const client = createRequire(new URL("../apps/client/package.json", import.meta.url));
const { renderToStaticMarkup } = client("react-dom/server");
const { createRoot } = client("react-dom/client");
const { act, createElement } = client("react");

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.unstubAllGlobals();
});

function annotation(id: string, label: string, startUtf16 = 0) {
  return {
    id,
    channel: "annotation",
    definitionId: id,
    kind: "endnote",
    anchor: { type: "text", label, startUtf16, endUtf16: startUtf16 + label.length },
  } satisfies ReaderAnnotationRef;
}

function navigation(label: string, startUtf16 = 0): ReaderNavigationRef {
  return {
    id: "toc",
    channel: "navigation",
    kind: "toc",
    anchor: { type: "text", label, startUtf16, endUtf16: startUtf16 + label.length },
    target: { type: "chapter", chapterIndex: 2, chapterKey: "p2" },
  };
}

describe("inline references and copy filtering", () => {
  it("recognizes legacy and annotation markers without stripping navigation labels", () => {
    const labels = [
      ..."⁰¹²³⁴⁵⁶⁷⁸⁹①⑳㉑㉟㊱㊿❶❿⑴⒇†‡§¶※",
      "⁴⁵",
      "*",
      "**",
      "***",
      "[^书]",
      "[1]",
      "［1］",
      "【1】",
      "〔1〕",
      "(1)",
      "（1）",
      "{1}",
      "「1」",
      "〈1〉",
      "〖1〗",
      "注1",
      "译注2",
      "编注3",
      "校注4",
      "原注5",
      "作者注6",
      "按7",
      "脚注8",
      "尾注9",
      "註１",
      "譯註2",
      "編註3",
      "校註4",
      "原註5",
      "作者註6",
      "腳註8",
      "尾註9",
      "【譯註 12】",
    ];
    for (const label of labels) {
      expect(isNoteMarker({ id: "legacy", label, body: "" }), label).toBe(true);
      expect(isNoteMarker(annotation("n", label)), label).toBe(true);
      expect(isNoteMarker(navigation(label)), label).toBe(false);
    }
    for (const label of [
      "目录",
      "1.2",
      "1. 正文",
      "1984",
      "x²",
      "10³",
      "〈1】",
      "按",
      "（注）",
      "[5]⁴",
      "****",
    ])
      expect(isNoteMarker(annotation("n", label)), label).toBe(false);
  });

  it("splits adjacent markers around astral text and retains both channels and every overlap", () => {
    const text = "🌱[5]⁴目录1𠮷";
    const refs = [
      annotation("a", "[5]", 2),
      annotation("b", "⁴", 5),
      annotation("c", "5]", 3),
      navigation("目录1", 6),
      annotation("d", "1", 8),
    ];
    const { segments, fallback } = segmentInlineReferences(text, refs);
    expect(segments.map((s) => s.text)).toEqual(["🌱", "[", "5]", "⁴", "目录", "1", "𠮷"]);
    expect(segments.map((s) => s.text).join("")).toBe(text);
    for (const s of segments) expect(s.text).toBe(text.slice(s.start, s.end));
    expect(segments[2]?.annotations.map((ref) => ref.id)).toEqual(["a", "c"]);
    expect(segments[3]?.refs).toEqual([refs[1]]);
    expect(segments[5]?.navigation).toEqual([refs[3]]);
    expect(segments[5]?.annotations).toEqual([refs[4]]);
    expect(fallback).toEqual([]);
    expect(
      segmentInlineReferences("[5]⁴", [
        annotation("a", "[5]"),
        annotation("b", "⁴", 3),
      ]).segments.map((s) => s.text),
    ).toEqual(["[5]", "⁴"]);
  });

  it("preserves both overlapping anchors for selection without changing the primary body", () => {
    const a = { id: "a", label: "词条", startUtf16: 0, endUtf16: 2, body: "甲" };
    const b = { id: "b", label: "条", startUtf16: 1, endUtf16: 2, body: "乙" };
    const { segments } = segmentInlineFootnotes("词条", [a, b]);
    expect(segments[0]?.notes[0]).toBe(segments[1]?.notes[0]);
    expect(segments[1]?.notes.map(({ id, body }) => [id, body])).toEqual([
      ["a", "甲"],
      ["b", "乙"],
    ]);
    expect(a).not.toHaveProperty("alternatives");
  });

  it("keeps a point after an astral character at its exact zero-width boundary", () => {
    const point: ReaderAnnotationRef = {
      ...annotation("point", "*"),
      anchor: { type: "point", offsetUtf16: 2, label: "*" },
    };
    const text = "🌱文";
    const { segments, fallback } = segmentInlineReferences(text, [point]);
    expect(fallback).toEqual([]);
    expect(segments.map((s) => s.text)).toEqual(["🌱", "", "文"]);
    expect(segments[1]).toMatchObject({ start: 2, end: 2, annotations: [point], navigation: [] });
    expect(segments.flatMap((s) => s.refs)).toEqual([point]);
    expect(segments.map((s) => s.text).join("")).toBe(text);
  });

  it("keeps stale labels, unpositioned images and damaged UTF-16 anchors out of prose", () => {
    const base = annotation("n", "旧");
    const refs: ReaderAnnotationRef[] = [
      base,
      annotation("broken", "\ud83c"),
      { ...base, anchor: { type: "image", occurrence: 1, label: "*" } },
      ...[-1, 1, 2.5, 4].map((offsetUtf16): ReaderAnnotationRef => ({
        ...annotation(String(offsetUtf16), "*"),
        anchor: { type: "point", offsetUtf16, label: "*" },
      })),
    ];
    const result = segmentInlineReferences("🌱文", refs);
    expect(result.fallback).toEqual(refs);
    expect(result.segments.map((s) => s.text)).toEqual(["🌱文"]);
    expect(
      segmentInlineReferences("", [])
        .segments.map((s) => s.text)
        .join(""),
    ).toBe("");
  });

  it.each(["[37]", "译注 8", "卷二插图"])("never uses image alt %s as a note heading", (label) => {
    for (const type of ["image", "point"] as const) {
      const ref: ReaderAnnotationRef = {
        ...annotation("art", label),
        anchor: { type, occurrence: 2, offsetUtf16: 0, label },
      };
      expect(annotationNote(ref).label).toBe("注");
      expect(isNoteMarker(ref)).toBe(false);
    }
  });

  it("ignores a definition and its destination when the reference points elsewhere", () => {
    const note = annotationNote(annotation("ref", "⑴"), {
      id: "other",
      body: "unrelated",
      target: { type: "chapter", chapterIndex: 3, chapterKey: "c3" },
    });
    expect(note.body).toBe("");
    expect(note.targetChapterIndex).toBeUndefined();
  });

  it("keeps only literal run content, truncation and the exact destination offset", () => {
    const ref = { ...annotation("ref", "⑴"), definitionId: "definition" };
    const note = annotationNote(ref, {
      id: "definition",
      body: "plain",
      truncated: true,
      target: {
        type: "text",
        chapterIndex: 3,
        chapterKey: "c3",
        paragraphIndex: 7,
        startUtf16: 13,
      },
      runs: [
        { type: "em", text: "em" },
        { type: "strong", text: "bold" },
        { type: "break" },
        { type: "sup", text: "1" },
        { type: "sub", text: "2" },
        { type: "text", text: "<img>" },
      ],
    });
    expect(note).toMatchObject({ kind: "endnote", truncated: true, targetOffsetUtf16: 13 });
    expect(renderToStaticMarkup(createElement(InlineNoteBody, { note }))).toBe(
      "<em>em</em><strong>bold</strong><br/><sup>1</sup><sub>2</sub>&lt;img&gt;",
    );
    expect(
      noteJumpLocation(
        note.targetChapterIndex!,
        note.targetParagraphIndex!,
        note.targetOffsetUtf16!,
      ),
    ).toEqual({ chapterIndex: 3, paragraphIndex: 7, startUtf16: 13, status: "attached" });
    expect(noteJumpLocation(3, 7).startUtf16).toBe(0);
  });
});

describe("annotation body reads", () => {
  const request = { definitionId: "d1", semanticGeneration: 7, candidateId: "choice" };

  it("reads a candidate through the native port without disturbing the active chapter", async () => {
    const body = {
      id: "d1",
      body: "完整注文",
      semanticGeneration: 7,
      definitionLocation: {
        chapterIndex: 0,
        chapterKey: "chapter",
        startParagraphIndex: 1,
        endParagraphIndex: 1,
        startUtf16: 0,
        endUtf16: 4,
      },
    };
    const response = { ...body, candidateId: request.candidateId };
    const invoke = vi
      .fn()
      .mockResolvedValueOnce({
        windowId: "active",
        chapters: [
          { index: 0, key: "chapter", title: "正文", paragraphs: [], html: "", wordCount: 0 },
        ],
      })
      .mockResolvedValueOnce(response)
      .mockResolvedValueOnce({ ...response, semanticGeneration: 6 })
      .mockResolvedValueOnce(body)
      .mockResolvedValueOnce({ ...response, definitionLocation: undefined });
    vi.stubGlobal("window", {
      __TAURI_INTERNALS__: { invoke },
      location: { hostname: "localhost" },
    });
    vi.resetModules();
    cleanups.push(() => vi.resetModules());
    const { getClientPort } = await import("../apps/client/src/ports/client-port");
    const view = new BookWindow(getClientPort(), "book");
    await view.open({ mode: "open", chapterIndex: 0 });
    const chapters = view.chapters;
    const { signal } = new AbortController();
    expect(await view.loadAnnotationBody(request, signal)).toEqual(body);
    expect(await view.loadAnnotationBody(request, signal)).toBeUndefined();
    expect(await view.loadAnnotationBody(request, signal)).toBeUndefined();
    expect(await view.loadAnnotationBody(request, signal)).toBeUndefined();
    expect(view.chapters).toBe(chapters);
    expect(chapters[0]?.windowInvalidated?.aborted).toBe(false);
    expect(invoke).toHaveBeenCalledTimes(5);
    expect(invoke.mock.calls[1]?.slice(0, 2)).toEqual([
      "reader_load_window",
      { bookId: "book", request: { mode: "annotationBody", ...request } },
    ]);
    view.close();
    expect(chapters[0]?.windowInvalidated?.aborted).toBe(true);
  });

  it.each(["abort", "close"])("discards a late definition after %s", async (action) => {
    const loadAnnotationBody = vi.fn(async () => ({ id: "d1", body: "原注" }));
    const view = new BookWindow({ loadBookChapters: async () => [], loadAnnotationBody }, "book");
    const controller = new AbortController();
    const pending = view.loadAnnotationBody(request, controller.signal);
    if (action === "abort") controller.abort();
    else view.close();
    expect(await pending).toBeUndefined();
    expect(await view.loadAnnotationBody(request, controller.signal)).toBeUndefined();
    expect(loadAnnotationBody).toHaveBeenCalledOnce();
  });
});

function rect(left: number, top: number, width = 10, height = 10) {
  return { left, top, right: left + width, bottom: top + height, width, height } as DOMRect;
}
function marker(id: string, ...rects: DOMRect[]) {
  return {
    dataset: { inlineRefId: id },
    getClientRects: () => rects,
    contains: () => false,
    closest: () => null,
  } as unknown as HTMLElement;
}
function host(...elements: HTMLElement[]) {
  return { querySelectorAll: () => elements } as unknown as HTMLElement;
}
describe("fragment-local hit arbitration", () => {
  const a = marker("[5]", rect(10, 20));
  const b = marker("⁴", rect(28, 20));
  it("prefers exact hits over overlapping padding and only expands for coarse input", () => {
    expect(resolveInlineHit(host(a, b), 30, 25, true)).toEqual({
      kind: "exact",
      element: b,
      refId: "⁴",
    });
    expect(resolveInlineHit(host(a), 37, 47, true)).toEqual({
      kind: "nearby",
      element: a,
      refId: "[5]",
    });
    expect(resolveInlineHit(host(a), 37.01, 25, true)).toBeNull();
    expect(resolveInlineHit(host(a), 37, 25, false)).toBeNull();
    expect(resolveInlineHit(host(a), 20, 25, false)?.kind).toBe("exact");
  });
  it("offers both at the midpoint, picks the closest at an 8px advantage", () => {
    const hit = resolveInlineHit(host(a, b), 24, 25, true);
    expect(hit?.kind === "ambiguous" && hit.candidates.map((c) => c.refId)).toEqual(["[5]", "⁴"]);
    expect(resolveInlineHit(host(a, marker("2", rect(30, 20))), 21, 25, true)).toMatchObject({
      kind: "closest",
      refId: "[5]",
    });
    expect(resolveInlineHit(host(a, marker("2", rect(26, 20))), 21, 25, true)?.kind).toBe(
      "ambiguous",
    );
  });
  it("never fills a multi-line bounding box or counts the same element twice", () => {
    const last = rect(105, 80);
    const link = marker("link", rect(10, 20), rect(10, 32), last);
    expect(resolveInlineHit(host(link), 60, 52, true)).toBeNull();
    // Multiple fragments of the same control still represent one expanded target.
    expect(resolveInlineHit(host(link), 25, 32, true)).toEqual({
      kind: "nearby",
      element: link,
      refId: "link",
    });
    expect(inlineAnchorRect(link, { x: 108, y: 83 })).toBe(last);
  });
  it("rejects hidden, inert, occluded and offscreen fragments", () => {
    const hidden = Object.assign(marker("hidden", rect(10, 20)), { closest: () => ({}) });
    const covered = Object.assign(marker("covered", rect(10, 20)), {
      ownerDocument: { elementFromPoint: () => ({}) },
    });
    expect(resolveInlineHit(host(hidden, covered), 14, 24, true)).toBeNull();
    expect(resolveInlineHit(host(marker("other", rect(-13, 20))), 1, 24, true)).toBeNull();
  });
});

function inputs() {
  const doc = new EventTarget();
  const win = Object.assign(new EventTarget(), {
    document: doc,
    HTMLIFrameElement: class {},
    getSelection: () => null,
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", win);
  vi.stubGlobal("document", doc);
  const preview = { reset: vi.fn(), rollback: vi.fn(), drag: vi.fn() };
  const turn = vi.fn(() => false);
  const toggle = vi.fn();
  const onInlineHit = vi.fn(() => false);
  // Mount the hook so layout listeners run without mocking React for other test files.
  let handlers!: ReturnType<typeof useReaderInputs>;
  function Stage() {
    handlers = useReaderInputs({
      rtl: false,
      swipe: true,
      oneHand: false,
      blocked: false,
      volume: false,
      queue: { interrupt: () => true } as Parameters<typeof useReaderInputs>[0]["queue"],
      motion: () => preview,
      dismissSelection: () => false,
      back: vi.fn(),
      zoomImage: vi.fn(),
      turn,
      toggle,
      onInlineHit,
    });
    return null;
  }
  const root = createRoot(
    Object.assign(new EventTarget(), { nodeType: 1, tagName: "DIV", ownerDocument: doc }),
  );
  cleanups.push(() => act(() => root.unmount()));
  act(() => root.render(createElement(Stage)));
  const stage = {
    matches: () => true,
    closest: () => null,
    clientWidth: 300,
    setPointerCapture: vi.fn(),
    getBoundingClientRect: () => rect(0, 0, 300, 400),
  };
  const event = (x = 0, y = 0, pointerId = 1) =>
    ({
      pointerId,
      isPrimary: true,
      pointerType: "touch",
      button: 0,
      timeStamp: 4,
      clientX: x,
      clientY: y,
      currentTarget: stage,
      target: stage,
      detail: 1,
      stopPropagation: vi.fn(),
      preventDefault: vi.fn(),
    }) as unknown as Parameters<typeof handlers.onPointerDown>[0];
  handlers.onPointerDown(event());
  return { handlers, preview, turn, toggle, onInlineHit, event, win, doc };
}
describe("input ownership", () => {
  it("resets the previous preview before accepting a new primary pointer", () => {
    const { handlers, preview, event, turn } = inputs();
    handlers.onPointerMove(event(90));
    expect(preview.drag).toHaveBeenCalledOnce();
    handlers.onPointerDown(event(0, 0, 2));
    expect(preview.reset).toHaveBeenCalledOnce();
    handlers.onPointerUp(event(90));
    expect(turn).not.toHaveBeenCalled();
    handlers.onPointerMove(event(90, 0, 2));
    turn.mockReturnValue(true);
    handlers.onPointerUp(event(90, 0, 2));
    expect(turn).toHaveBeenCalledOnce();
    expect(preview.rollback).not.toHaveBeenCalled();
  });
  it("rolls back a refused turn synchronously", () => {
    const { handlers, preview, event, turn } = inputs();
    handlers.onPointerMove(event(-90));
    handlers.onPointerUp(event(-90));
    expect(turn).toHaveBeenCalledWith(1);
    expect(preview.rollback).toHaveBeenCalledOnce();
  });
  it.each([
    "blur",
    "resize",
    "pagehide",
    "visibilitychange",
    "pointercancel",
    "lostpointercapture",
  ])("releases the preview on %s", (type) => {
    const { handlers, preview, event, win, doc, turn } = inputs();
    handlers.onPointerMove(event(90));
    if (type === "pointercancel") handlers.onPointerCancel(event(90));
    else if (type === "lostpointercapture") handlers.onLostPointerCapture(event(90));
    else (type === "visibilitychange" ? doc : win).dispatchEvent(new Event(type));
    handlers.onPointerUp(event(90));
    expect(preview.reset).toHaveBeenCalledOnce();
    expect(turn).not.toHaveBeenCalled();
  });
  it.each([
    [60, 55],
    [13, 12],
    [9, 9],
  ])("never requalifies a %i × %i diagonal as a tap", (x, y) => {
    const { handlers, event, turn } = inputs();
    expect(moveGesture("TapCandidate", 60, 55, false)).not.toBe("TapCandidate");
    handlers.onPointerMove(event(x, y));
    handlers.onPointerUp(event());
    const click = event();
    handlers.onClickCapture(click);
    expect(click.preventDefault).toHaveBeenCalledOnce();
    expect(turn).not.toHaveBeenCalled();
  });
  it("rechecks the release axis after a 13px horizontal start", () => {
    const { handlers, preview, event, turn } = inputs();
    handlers.onPointerMove(event(13));
    handlers.onPointerUp(event(90, 150));
    expect(turn).not.toHaveBeenCalled();
    expect(preview.rollback).toHaveBeenCalledOnce();
  });
  it("lets inline hits consume the tap before page or HUD actions", () => {
    const { handlers, event, turn, toggle, onInlineHit } = inputs();
    onInlineHit.mockReturnValue(true);
    handlers.onClick(event(15, 20));
    expect(onInlineHit).toHaveBeenCalledWith(15, 20, true);
    expect(turn).not.toHaveBeenCalled();
    expect(toggle).not.toHaveBeenCalled();
  });
});

it("retains the wheel lock across diagonal axis jitter and restarts after silence or reversal", () => {
  class Frame extends EventTarget {
    closest(selector: string) {
      return selector === ".frame" ? this : null;
    }
  }
  vi.stubGlobal("Element", Frame);
  const target = new Frame();
  const state = createWheelTurnState();
  const onTurn = vi.fn(() => true);
  function send(deltaX: number, deltaY: number, timeStamp: number, cancelable = true) {
    return handleNormalizedWheelTurn(
      state,
      {
        target,
        cancelable,
        timeStamp,
        deltaX,
        deltaY,
        deltaMode: 0,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        defaultPrevented: false,
        preventDefault: vi.fn(),
      },
      700,
      { allowedFrameSelector: ".frame", onTurn },
    );
  }
  expect(send(50, 49, 0)).toBe(true);
  expect(send(49, 50, 12)).toBe(false);
  expect(send(0, 60, 24)).toBe(false);
  expect(send(10, 9, 30, false)).toBe(false);
  expect(send(50, 49, 36)).toBe(false);
  expect(onTurn).toHaveBeenCalledOnce();
  expect(send(49, 50, 300)).toBe(true);
  expect(send(-49, -50, 320)).toBe(true);
});

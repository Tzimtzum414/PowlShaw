import { afterEach, describe, expect, it, vi } from "vitest";
import {
  captureReadingAnchor,
  firstVisible,
  findFullLineScrollTarget,
  measureColumnGeometry,
  measureReaderSpread,
  normalizeCrossAxis,
  originForPage,
  pageForOffset,
  placeReaderPosition,
} from "../apps/client/src/reader/readerAnchor";
import {
  pagedBoxMetrics,
  pagedHeight,
  readerScrollDelta,
} from "../apps/client/src/reader/useReaderLayout";
import { createPageMotion, offset } from "../apps/client/src/reader/pageMotion";
import { createTurnQueue } from "../apps/client/src/reader/pageTurn";
import { layoutFingerprint, measureBookPages } from "../apps/client/src/reader/book-pages";
import { useLibraryPages } from "../apps/client/src/features/powlshaw/useLibraryPages";

// Mount the library's actual layout effects with a deterministic fractional DOM.
const effects = vi.hoisted(() => [] as Array<() => void | (() => void)>);
vi.mock("react", async (load) => ({
  ...(await load<Record<string, unknown>>()),
  useLayoutEffect: (fn: () => void) => effects.push(fn),
  useEffectEvent: (fn: unknown) => fn,
  useCallback: (fn: unknown) => fn,
  useRef: (current: unknown) => ({ current }),
  useState: (value: unknown) => [value, vi.fn()],
}));

afterEach(() => {
  effects.length = 0;
  vi.unstubAllGlobals();
});

function rect(left: number, top: number, width = 10, height = 20) {
  return { left, top, width, height, right: left + width, bottom: top + height };
}
function element(data: object) {
  return Object.assign(
    new EventTarget(),
    {
      dataset: {},
      style: { removeProperty: vi.fn(), setProperty: vi.fn() },
      querySelector: () => null,
      querySelectorAll: () => [],
      scrollLeft: 0,
      scrollTop: 0,
      hasAttribute: () => false,
      toggleAttribute: vi.fn(),
      closest: () => null,
    },
    data,
  ) as unknown as HTMLElement;
}

describe("scroll ownership and complete lines", () => {
  it("ignores both the cross-axis event and its correction before reporting progress", () => {
    const frame = element({ dataset: { mode: "scroll" }, scrollLeft: 29, scrollTop: 75 });
    const publish = vi.fn();
    const scroll = () => {
      const delta = readerScrollDelta(frame, false, 75);
      if (delta) publish(Math.sign(delta));
    };
    scroll();
    expect(frame.scrollLeft).toBe(0);
    scroll();
    expect(publish).not.toHaveBeenCalled();
    frame.scrollTop = 86;
    frame.scrollLeft = 3;
    scroll();
    expect(publish).toHaveBeenCalledWith(1);
    frame.scrollLeft = 11;
    placeReaderPosition(frame, { chapterIndex: 0, atEnd: true });
    expect(frame.scrollLeft).toBe(0);
    frame.scrollLeft = -235;
    frame.scrollTop = 17;
    normalizeCrossAxis(frame, "vertical");
    expect(frame.scrollLeft).toBe(-235);
    expect(frame.scrollTop).toBe(0);
    expect(readerScrollDelta(frame, true, -230)).toBe(5);
  });

  it("skips a two-pixel remnant even within the same UTF-16 run", () => {
    vi.stubGlobal("NodeFilter", { SHOW_TEXT: 4 });
    const partial = rect(0, -18),
      complete = rect(0, 6),
      box = rect(0, 0, 200, 100);
    expect(firstVisible([partial, complete], box)).toBe(complete);
    expect(firstVisible([partial], box)).toBe(partial);
    const text = { data: "甲乙丙丁", length: 4 };
    const ownerDocument = {
      createTreeWalker: () => {
        const nodes = [text];
        return { nextNode: () => nodes.pop() };
      },
      createRange: () => {
        let start = 0,
          end = 4;
        return {
          selectNodeContents: vi.fn(),
          setStart: (_: unknown, n: number) => {
            start = n;
          },
          setEnd: (_: unknown, n: number) => {
            end = n;
          },
          getClientRects: () => [...(start < 2 ? [partial] : []), ...(end > 2 ? [complete] : [])],
        };
      },
    };
    const source = element({
      ownerDocument,
      dataset: { paraIndex: "5" },
      getClientRects: () => [partial, complete],
    });
    const frame = element({
      ownerDocument,
      dataset: { mode: "scroll" },
      getBoundingClientRect: () => box,
      querySelectorAll: () => [source],
    });
    expect(captureReadingAnchor(frame, { index: 1, key: "c" })).toMatchObject({
      paragraphIndex: 5,
      startUtf16: 2,
      viewportRatio: 0.06,
    });
  });

  it("uses translated line boxes while preserving only original offsets", () => {
    const ownerDocument = {
      createRange: () => ({ selectNodeContents: vi.fn(), getClientRects: () => [rect(0, 10)] }),
    };
    const translation = element({ ownerDocument, getBoundingClientRect: () => rect(0, 10) });
    const hidden = element({ parentElement: element({ querySelector: () => translation }) });
    const source = element({
      dataset: { paraIndex: "3" },
      closest: () => hidden,
      getClientRects: () => [],
    });
    const frame = element({
      dataset: { mode: "scroll" },
      querySelectorAll: () => [source],
      getBoundingClientRect: () => rect(0, 0, 200, 100),
    });
    const chapter = { index: 1, key: "c" };
    expect(captureReadingAnchor(frame, chapter)).toMatchObject({
      paragraphIndex: 3,
      startUtf16: 0,
      viewportRatio: 0.1,
    });
    expect(
      captureReadingAnchor(frame, chapter, undefined, {
        chapterIndex: 1,
        paragraphIndex: 3,
        startUtf16: 8,
      }),
    ).toMatchObject({ startUtf16: 8 });
  });

  it("aligns both directions to line starts and falls back on an image", () => {
    const lines = [-96, -72, 70, 94].map((y) => rect(0, y));
    const block = element({ getBoundingClientRect: () => rect(0, -96, 180, 210) });
    const frame = element({
      dataset: { mode: "scroll" },
      scrollTop: 300,
      scrollHeight: 1000,
      clientHeight: 100,
      getBoundingClientRect: () => rect(0, 0, 200, 100),
      querySelectorAll: () => [block],
      ownerDocument: {
        createRange: () => ({ selectNodeContents: vi.fn(), getClientRects: () => lines }),
      },
    });
    expect(findFullLineScrollTarget(frame, 1)).toBe(392);
    expect(findFullLineScrollTarget(frame, -1)).toBe(226);
    lines.length = 0;
    expect(findFullLineScrollTarget(frame, 1)).toBe(385);
    frame.scrollTop = 875;
    expect(findFullLineScrollTarget(frame, 1)).toBe(900);
  });
});

describe("fractional columns", () => {
  it("reserves ink above and below an integral line count, even on a small frame", () => {
    const box = pagedBoxMetrics(703.5, 31.5, 25);
    expect(box.padTop).toBe(7);
    expect(box.padBottom).toBe(7);
    expect(box.flowHeight % 31.5).toBe(0);
    expect(box.flowHeight + box.padTop + box.padBottom).toBeLessThanOrEqual(703.5);
    expect(pagedHeight(703.5, 31.5, 25)).toBe(box.flowHeight);
    expect(pagedHeight(400, NaN)).toBe(400);
    expect(pagedBoxMetrics(33, 31, 32)).toEqual({ flowHeight: 31, padTop: 1, padBottom: 1 });
  });

  it.each([false, true])(
    "maps 200 translated spreads without drift or overflow tails (double=%s)",
    (spread) => {
      const width = 709.375,
        gap = 42.5,
        start = -871.25;
      const n = spread ? 2 : 1;
      const step = (width + gap) / n + 1 / 64;
      const fragments = Array.from({ length: 200 * n }, (_, i) =>
        rect(start + i * step, 0, step - gap, 150),
      );
      const track = element({
        scrollWidth: Math.ceil(202 * (width + gap)),
        getBoundingClientRect: () => rect(start, 0, width),
        querySelectorAll: () => [{ getClientRects: () => fragments }],
      });
      const { spreadOrigins, leaves, stride, total } = measureColumnGeometry(
        element({}),
        track,
        spread,
        gap,
      );
      expect(total).toBe(200);
      expect(leaves).toBe(200 * n);
      expect(stride).toBe(width + gap);
      for (let i = 0; i < 200; i++) {
        const x = i * n * step;
        expect(originForPage(spreadOrigins, i, stride)).toBeCloseTo(x, 8);
        expect(pageForOffset(spreadOrigins, x, stride)).toBe(i);
        if (i) expect(pageForOffset(spreadOrigins, x - 0.01, stride)).toBe(i - 1);
      }
    },
  );

  it("uses the theoretical stride for inset-only content", () => {
    const track = element({
      getBoundingClientRect: () => rect(-100, 0, 300.625),
      querySelectorAll: () => [{ getClientRects: () => [rect(265.625, 0, 120)] }],
    });
    expect(measureColumnGeometry(element({}), track, false, 40).spreadOrigins).toEqual([
      0, 340.625,
    ]);
  });

  it("checks the widest annotation when choosing two columns", () => {
    vi.stubGlobal("getComputedStyle", () => ({ fontSize: "20px", marginInlineStart: "2px" }));
    const content = element({
      clientWidth: 820,
      querySelectorAll: () => [{ offsetWidth: 10 }, { offsetWidth: 24 }],
    });
    expect(measureReaderSpread(element({ clientWidth: 820 }), content, "auto", true, 56)).toBe(
      false,
    );
  });
});

function installWindow() {
  const reduced = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), {
      matchMedia: () => reduced,
      clearTimeout,
    }),
  );
  vi.stubGlobal("document", new EventTarget());
  vi.stubGlobal("getComputedStyle", () => ({ getPropertyValue: () => "1", left: "0", right: "0" }));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  const raf: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => raf.push(cb));
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  return { reduced, raf };
}

describe("gesture receipts and track ownership", () => {
  function setup() {
    const env = installWindow();
    const state = { page: 1, stride: 310, total: 3, origins: [0, 310.25, 620.75] };
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<void>((accept, fail) => {
      resolve = accept;
      reject = fail;
    });
    const finished = { resolve, reject };
    const animation = { finished: promise, cancel: vi.fn() };
    const track = element({ ownerDocument: document, animate: vi.fn(() => animation) });
    const motion = createPageMotion(track, "slide", () => state);
    return { ...env, state, track, animation, motion, finished };
  }

  it("rejects a saturated burst and releases an unclaimed pointer preview", () => {
    const { motion, track, raf } = setup();
    const queue = createTurnQueue(() => "chapter");
    for (let i = 0; i < 3; i++) expect(queue.push(1)).toBe(true);
    motion.drag(1, -90);
    raf[0]!(1);
    expect(track.style.transform).toBe(offset(-400.25));
    window.dispatchEvent(new Event("pointerup"));
    expect(queue.push(1)).toBe(false);
    raf[1]!(2);
    expect(track.dataset.turning).toBeUndefined();
    expect(track.style.transform).toBe(offset(-310.25));
    motion.dispose();
  });

  it("cancels a running turn and ignores its late completion and stale RAF", async () => {
    const { motion, track, animation, raf, finished } = setup();
    motion.drag(1, -80);
    motion.turn(1);
    expect(track.animate).toHaveBeenCalledWith(
      [{ transform: offset(-310.25) }, { transform: offset(-620.75) }],
      expect.anything(),
    );
    motion.place(1, 310);
    raf[0]!(1);
    finished.resolve();
    await Promise.resolve();
    expect(animation.cancel).toHaveBeenCalledOnce();
    expect(track.dataset.turning).toBeUndefined();
    expect(track.style.transform).toBe(offset(-310.25));
    motion.dispose();
  });

  it("settles an unexpectedly rejected native animation at its accepted page", async () => {
    const { motion, state, track, finished } = setup();
    motion.turn(1);
    state.page = 2;
    finished.reject(new Error("canceled"));
    await Promise.resolve();
    expect(track.dataset.turning).toBeUndefined();
    expect(track.style.transform).toBe(offset(-620.75));
    motion.dispose();
  });

  it.each(["rollback", "reset", "invalidate", "blur", "visibilitychange", "reduce"] as const)(
    "clears previews on %s",
    (reason) => {
      const { motion, track, reduced, raf } = setup();
      motion.drag(-1, 62);
      if (reason === "blur") window.dispatchEvent(new Event(reason));
      else if (reason === "visibilitychange") document.dispatchEvent(new Event(reason));
      else if (reason === "reduce") {
        reduced.matches = true;
        reduced.dispatchEvent(new Event("change"));
      } else motion[reason]();
      raf[0]!(0);
      expect(motion.phase).toBe("idle");
      expect(track.dataset.turning).toBeUndefined();
      expect(track.style.transform).toBe(offset(-310.25));
      motion.dispose();
    },
  );
});

it("places a library work at its measured fractional origin after 24 pages", () => {
  installWindow();
  const width = 300.4375,
    gap = 56,
    step = width + gap + 1 / 64;
  const fragments = Array.from({ length: 25 }, (_, i) => rect(i * step, 0, width, 500));
  const work = { slug: "long", toc: [], paragraphs: [], sanitizedHtml: "text", wordCount: 4 };
  const library = useLibraryPages(
    work as unknown as Parameters<typeof useLibraryPages>[0],
    1,
    { pageTurnMode: "slide", twoColumnDesktop: false } as Parameters<typeof useLibraryPages>[2],
    "serif",
  );
  const viewport = element({
    clientWidth: 300,
    clientHeight: 500,
    dataset: { mode: "paged" },
    parentElement: element({ getBoundingClientRect: () => rect(0, 0, 600) }),
    getBoundingClientRect: () => rect(0, 0, width, 500),
  });
  const article = element({
    ownerDocument: document,
    clientWidth: 300,
    scrollWidth: Math.ceil(27 * step),
    getBoundingClientRect: () => rect(0, 0, width, 500),
    querySelectorAll: (selector: string) =>
      selector.includes("img") ? [{ getClientRects: () => fragments }] : [],
  });
  library.frame.current = viewport as HTMLDivElement;
  library.article.current = article;
  const cleanup = effects.map((fn) => fn());
  try {
    expect(article.style.transform).toBe(offset(-24 * step));
    library.motion.current?.turn(-1);
    expect(article.style.transform).toBe(offset(-23 * step));
  } finally {
    for (const fn of cleanup.reverse()) fn?.();
  }
});

describe("whole-book sample invalidation", () => {
  function chapter(key: string, size: number, contentVersion = 1) {
    return {
      key,
      wordCount: 100,
      contentVersion,
      html: "",
      paragraphs: [{ index: 0, id: "p", text: "字".repeat(size) }],
    };
  }
  it("retires stale weights as well as counts on body growth or revision", () => {
    const a = chapter("a", 100),
      b = chapter("b", 100);
    measureBookPages("growth", [a, b], 0, "layout", 6);
    const changed = measureBookPages("growth", [chapter("a", 50000), b], 1, "layout", 1);
    expect(changed.chapterPages).toEqual([500, 1]);
    expect(changed.estimated).toBe(true);
    measureBookPages("revision", [a, b], 0, "layout", 6);
    expect(
      measureBookPages("revision", [chapter("a", 100, 2), b], 1, "layout", 2).chapterPages,
    ).toEqual([2, 2]);
    measureBookPages("semantic", [a, b], 0, "layout", 6);
    expect(
      measureBookPages("semantic", [{ ...a, semanticGeneration: 2 }, b], 1, "layout", 3)
        .chapterPages,
    ).toEqual([3, 3]);
  });

  it("separates fractional sizes, translations, annotations and content versions", () => {
    const fingerprint = (extra: Parameters<typeof layoutFingerprint>[4]) =>
      layoutFingerprint(
        { clientWidth: 400, clientHeight: 600 },
        {} as Parameters<typeof layoutFingerprint>[1],
        false,
        1,
        extra,
      );
    const keys = [
      { width: 400.1 },
      { width: 400.2 },
      { height: 599.9 },
      { translationMode: "translation_only" },
      { annotationsVisible: true },
      { chapter: chapter("a", 100) },
      { chapter: chapter("a", 100, 2) },
    ].map(fingerprint);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

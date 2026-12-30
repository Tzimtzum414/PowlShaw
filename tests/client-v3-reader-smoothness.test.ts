import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReaderChapter } from "../apps/client/src/ports/types";
import { measureBookPages } from "../apps/client/src/reader/book-pages";
import { paragraphMap, projectMarks } from "../apps/client/src/reader/mark-ranges";
import {
  createNoteEdits,
  noteEditKey,
  type NoteEditsConfirmation,
} from "../apps/client/src/reader/noteEdits";
import { createDragFrame } from "../apps/client/src/reader/pageMotion";
import {
  createTurnQueue,
  type TurnDirection,
  type TurnResult,
} from "../apps/client/src/reader/pageTurn";
import {
  resolveNoteJumpTarget,
  validateReaderNoteLocation,
  type ReaderNoteLocation,
} from "../apps/client/src/reader/readerAnchor";
import { inlineGroups, type RichParagraph } from "../apps/client/src/reader/rich-text";
import {
  createWheelTurnState,
  handleNormalizedWheelTurn,
} from "../apps/client/src/reader/wheelTurn";

afterEach(() => vi.unstubAllGlobals());

function deferred() {
  let resolve!: () => void;
  let reject!: () => void;
  const promise = new Promise<void>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function passage(middle = "藏在树后"): ReaderChapter {
  return {
    index: 0,
    key: "chapter",
    title: "夜航",
    html: "",
    wordCount: 12,
    paragraphs: ["𠮷野的风", middle, "直到天亮"].map((text, index) => ({
      id: String(index),
      index,
      text,
    })),
  };
}

describe("reader anchors and idle work", () => {
  const first = { paragraphIndex: 0, startUtf16: 2, endUtf16: 5 };
  const second = { paragraphIndex: 1, startUtf16: 0, endUtf16: 4 };
  const last = { paragraphIndex: 2, startUtf16: 0, endUtf16: 2 };
  const location = {
    chapterKey: "chapter",
    ...first,
    exact: "野的风\n藏在树后\n直到",
    spans: [first, second, last],
  };

  it("keeps the first UTF-16 end through repeated validation and persistence", () => {
    const chapter = passage();
    const validated = validateReaderNoteLocation(location, chapter);
    expect(validated).toStrictEqual(location);
    const saved: ReaderNoteLocation = JSON.parse(JSON.stringify(validated));
    expect(saved.endUtf16).toBe(first.endUtf16);
    expect(validateReaderNoteLocation(saved, chapter)).toStrictEqual(location);
    expect(
      resolveNoteJumpTarget({ ...saved, chapterIndex: 0, anchorState: "attached" }, [chapter]),
    ).toMatchObject({ kind: "sentence", position: { paragraphIndex: 0, startUtf16: 2 } });
  });

  it("rejects drift in just the middle span and a last-span legacy end", () => {
    const chapter = passage();
    const changed = { ...location, spans: [first, { ...second, endUtf16: 3 }, last] };
    expect(validateReaderNoteLocation(changed, chapter)).toBeNull();
    expect(validateReaderNoteLocation(location, passage("藏在门后"))).toBeNull();
    expect(
      validateReaderNoteLocation({ ...location, endUtf16: last.endUtf16 }, chapter),
    ).toBeNull();
  });

  it("skips paragraph indexing for an empty mark list", () => {
    const chapter = passage();
    const index = vi.fn(() => 0);
    const paragraphs = [
      {
        ...chapter.paragraphs[0]!,
        get index() {
          return index();
        },
      },
    ];
    expect(projectMarks({ ...chapter, paragraphs }, [])).toEqual([]);
    expect(index).not.toHaveBeenCalled();
    expect(paragraphMap(paragraphs).get(0)).toBe(paragraphs[0]);
    expect(index).toHaveBeenCalledOnce();
  });

  it("exits focus setup before probing the viewport when the guide is off", async () => {
    // Run the hook's layout effects synchronously in the Node test environment.
    vi.doMock("react", async (original) => ({
      ...(await original<object>()),
      useEffectEvent: (callback: unknown) => callback,
      useRef: (current: unknown) => ({ current }),
      useLayoutEffect: (setup: () => void) => setup(),
    }));
    try {
      const { useReadingFocus } = await import("../apps/client/src/reader/useReadingFocus");
      const probe = vi.fn(() => null);
      const frame = { current: { closest: probe, querySelector: probe } as unknown as HTMLElement };
      useReadingFocus(frame, "off", false, true, false, passage());
      expect(probe).not.toHaveBeenCalled();
      useReadingFocus(frame, "hint", false, true, false, passage());
      expect(probe).toHaveBeenCalled();
    } finally {
      vi.doUnmock("react");
    }
  });
});

it("reuses page snapshots and scans only replaced chapter bodies across measurements", () => {
  let reads = 0;
  function body(index: number, weight = 100) {
    const text = "字".repeat(weight);
    return {
      key: String(index),
      html: "",
      wordCount: 0,
      paragraphs: [
        {
          id: "p",
          index: 0,
          get text() {
            reads++;
            return text;
          },
        },
      ],
    };
  }
  const chapters = Array.from({ length: 101 }, (_, i) => body(i));
  const measure = (entries: typeof chapters, leaves: number) =>
    measureBookPages("smoothness", entries, 0, "wide", leaves);

  const initial = measure(chapters, 2);
  expect(initial.bookTotal).toBe(202);
  expect(reads).toBe(101);
  const repeated = measure(chapters, 2);
  expect(repeated).toBe(initial);
  expect(repeated.chapterPages).toBe(initial.chapterPages);
  expect(reads).toBe(101);

  // Force snapshot misses while keeping the previously measured bodies.
  const resized = measure(chapters, 3);
  expect(resized.bookTotal).toBe(303);
  expect(reads).toBe(101);
  const hydrated = chapters.slice();
  hydrated[1] = body(1, 200);
  expect(measure(hydrated, 3).chapterPages[1]).toBe(6);
  expect(reads).toBe(102);
  expect(resized.chapterPages[1]).toBe(3);
  expect(initial.chapterPages[1]).toBe(2);
});

describe("inline style intervals", () => {
  it("matches source-order filtering for crossing, nested, duplicate and adjacent styles", () => {
    const styles: RichParagraph["styles"] = [
      { start: 6, end: 13, style: "strong" },
      { start: 0, end: 12, style: "em" },
      { start: 6, end: 9, style: "small" },
      { start: 6, end: 13, style: "strong" },
      { start: 13, end: 22, style: "code" },
    ];
    const cue = { start: 4, end: 15 };
    const rich = { styles, level: 0, quoted: false, rubies: [{ start: 8, end: 14, text: "音" }] };
    const groups = inlineGroups(2, 20, rich, cue, [{ start: 7, end: 11 }]);
    const cuts = [2, 4, 6, 7, 8, 9, 11, 12, 13, 14, 15, 20];
    const expected = cuts.slice(1).map((end, i) => {
      const start = cuts[i]!;
      return {
        start,
        end,
        styles: styles.filter((s) => s.start <= start && s.end >= end).map((s) => s.style),
        cue: cue.start <= start && cue.end >= end,
      };
    });
    expect(groups.flatMap((group) => group.pieces)).toEqual(expected);
    expect(groups.find((group) => group.ruby === "音")?.pieces).toEqual(expected.slice(4, 9));
  });

  it("bounds endpoint reads as the number of disjoint styles quadruples", () => {
    function count(size: number) {
      let reads = 0;
      const styles = Array.from({ length: size }, (_, i) => ({
        get start() {
          reads++;
          return i * 2;
        },
        get end() {
          reads++;
          return i * 2 + 1;
        },
        style: "em" as const,
      }));
      const groups = inlineGroups(
        0,
        2 * size,
        { styles, level: 0, quoted: false, rubies: [] },
        undefined,
      );
      expect(groups).toHaveLength(2 * size);
      return reads;
    }
    const small = count(256);
    expect(small).toBeGreaterThan(0);
    expect(count(1024)).toBeLessThanOrEqual(5 * small);
  });
});

describe("wheel ownership", () => {
  function wheel() {
    const allowedFrameSelector = ".reader-frame";
    class Frame extends EventTarget {
      closest(selector: string) {
        return selector === allowedFrameSelector ? this : null;
      }
    }
    vi.stubGlobal("Element", Frame);
    const target = new Frame();
    const state = createWheelTurnState();
    const onTurn = vi.fn<(delta: TurnDirection) => boolean>().mockReturnValue(true);
    const preventDefault = vi.fn();
    let timeStamp = 0;
    function send(deltaY: number, deltaX = 0) {
      return handleNormalizedWheelTurn(
        state,
        {
          target,
          deltaY,
          deltaX,
          timeStamp: (timeStamp += 12),
          deltaMode: 0,
          ctrlKey: false,
          metaKey: false,
          altKey: false,
          defaultPrevented: false,
          preventDefault,
        },
        800,
        { allowedFrameSelector, onTurn },
      );
    }
    return { state, onTurn, preventDefault, send };
  }

  it("starts a fresh horizontal accumulation after Y30 → X20", () => {
    const { send, onTurn, preventDefault } = wheel();
    expect(send(30)).toBe(false);
    expect(send(0, 20)).toBe(false);
    expect(onTurn).not.toHaveBeenCalled();
    expect(preventDefault).not.toHaveBeenCalled();
    expect(send(0, 28)).toBe(true);
    expect(onTurn).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("passes a refused turn through without locking the next gesture", () => {
    const { state, send, onTurn, preventDefault } = wheel();
    onTurn.mockReturnValueOnce(false);
    expect(send(-60)).toBe(false);
    expect(onTurn).toHaveBeenCalledExactlyOnceWith(-1);
    expect(preventDefault).not.toHaveBeenCalled();
    expect(state).toStrictEqual(createWheelTurnState());
    expect(send(-48)).toBe(true);
    expect(preventDefault).toHaveBeenCalledOnce();
  });

  it("consumes only the initial turn of a decaying trackpad fling", () => {
    const { send, onTurn, preventDefault } = wheel();
    expect([60, 40, 12, 5, 2].map((dy) => send(dy))).toEqual([true, false, false, false, false]);
    expect(onTurn).toHaveBeenCalledExactlyOnceWith(1);
    expect(preventDefault).toHaveBeenCalledOnce();
  });
});

describe("page motion and turn queue", () => {
  function motion() {
    const done = deferred();
    const animation = {
      finished: done.promise,
      playbackRate: 1,
      cancel: vi.fn(),
    } as unknown as Animation;
    return { ...done, animation };
  }

  it("paints only the latest drag sample and ignores a canceled frame delivered late", () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => frames.push(fn));
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    const paint = vi.fn();
    const drag = createDragFrame(paint);
    for (let i = 1; i <= 80; i++) drag.schedule(-i);
    expect(frames).toHaveLength(1);
    expect(paint).not.toHaveBeenCalled();
    frames[0]!(16);
    expect(paint).toHaveBeenCalledExactlyOnceWith(-80);
    drag.schedule(-90);
    drag.cancel();
    drag.schedule(12);
    frames[1]!(32);
    expect(paint).toHaveBeenCalledOnce();
    frames[2]!(48);
    expect(paint.mock.calls).toEqual([[-80], [12]]);
  });

  it("accelerates a burst to 3× and buffers only two turns across a chapter boundary", async () => {
    const active = motion();
    const turn = vi
      .fn<(delta: TurnDirection) => TurnResult>()
      .mockReturnValueOnce(active.animation)
      .mockReturnValueOnce("chapter");
    const queue = createTurnQueue(turn);
    for (let i = 0; i < 10; i++) queue.push(1);
    expect(active.animation.playbackRate).toBe(3);
    expect(queue.interrupt()).toBe(false);
    expect(turn.mock.calls).toEqual([[1]]);
    active.resolve();
    await active.promise;
    expect(turn.mock.calls).toEqual([[1], [1]]);
    queue.mounted();
    queue.mounted();
    expect(turn.mock.calls).toEqual([[1], [1], [1]]);
    queue.push(-1);
    expect(turn).toHaveBeenLastCalledWith(-1);
  });

  it("holds a canceled animation's pending turn until placement resumes", async () => {
    const active = motion();
    const turn = vi
      .fn<(delta: TurnDirection) => TurnResult>()
      .mockReturnValueOnce(active.animation);
    const queue = createTurnQueue(turn);
    queue.push(1);
    queue.push(-1);
    active.reject();
    await Promise.resolve();
    expect(turn.mock.calls).toEqual([[1]]);
    queue.resume();
    queue.resume();
    expect(turn.mock.calls).toEqual([[1], [-1]]);
  });

  it("resets pending input and prevents a late completion from draining a newer burst", async () => {
    const old = motion();
    const live = motion();
    const turn = vi
      .fn<(delta: TurnDirection) => TurnResult>()
      .mockReturnValueOnce(old.animation)
      .mockReturnValueOnce(live.animation);
    const queue = createTurnQueue(turn);
    queue.push(1);
    queue.push(1);
    queue.reset();
    expect(old.animation.cancel).toHaveBeenCalledOnce();
    queue.push(-1);
    queue.push(-1);
    old.resolve();
    await old.promise;
    expect(turn.mock.calls).toEqual([[1], [-1]]);
    live.resolve();
    await live.promise;
    expect(turn.mock.calls).toEqual([[1], [-1], [-1]]);
  });
});

describe("session note drafts", () => {
  const key = noteEditKey("book", "personal", "mark");

  it("retains a dirty draft while its row detaches and remounts", () => {
    const confirm = vi.fn();
    const edits = createNoteEdits(confirm);
    const oldRow = vi.fn();
    const detach = edits.subscribe(key, oldRow);
    edits.begin(key, "original");
    edits.update(key, "draft");
    const dirty = edits.getSnapshot(key);
    detach();
    oldRow.mockClear();
    const newRow = vi.fn();
    const unmount = edits.subscribe(key, newRow);
    edits.begin(key, "server copy");
    expect(edits.getSnapshot(key)).toBe(dirty);
    expect(dirty).toMatchObject({ initial: "original", text: "draft" });
    edits.requestClose(vi.fn());
    expect(confirm).toHaveBeenCalledOnce();
    edits.update(key, "another edit");
    expect(oldRow).not.toHaveBeenCalled();
    expect(newRow).toHaveBeenCalledOnce();
    unmount();
  });

  it("rebases the latest edit on the trimmed text that finished saving", async () => {
    const edits = createNoteEdits();
    const write = deferred();
    const persist = vi.fn(() => write.promise);
    edits.begin(key, "original");
    edits.update(key, "  submitted  ");
    const saving = edits.save(key, edits.getSnapshot(key)!, persist);
    expect(persist).toHaveBeenCalledExactlyOnceWith("submitted");
    edits.update(key, "still typing");
    write.resolve();
    expect(await saving).toBe(true);
    expect(edits.getSnapshot(key)).toMatchObject({ initial: "submitted", text: "still typing" });
    const close = vi.fn();
    edits.requestClose(close);
    expect(close).not.toHaveBeenCalled();
    edits.update(key, "submitted");
    edits.requestClose(close);
    expect(close).toHaveBeenCalledOnce();
  });

  it("ignores stale or canceled approvals and continues a valid close exactly once", () => {
    const decisions: NoteEditsConfirmation[] = [];
    const edits = createNoteEdits((decision) => decisions.push(decision));
    const proceed = vi.fn();
    const competing = vi.fn();
    edits.begin(key, "original");
    edits.update(key, "draft");
    let live = true;
    edits.requestClose(proceed, () => live);
    edits.requestClose(competing);
    expect(decisions).toHaveLength(1);
    live = false;
    decisions[0]!.accept();
    expect(edits.getSnapshot(key)?.text).toBe("draft");

    edits.requestClose(proceed);
    edits.update(key, "revised");
    decisions[1]!.accept();
    edits.requestClose(proceed);
    decisions[2]!.cancel();
    edits.requestClose(proceed);
    decisions[2]!.accept();
    expect(proceed).not.toHaveBeenCalled();
    expect(competing).not.toHaveBeenCalled();
    expect(edits.getSnapshot(key)?.text).toBe("revised");
    decisions[3]!.accept();
    decisions[3]!.accept();
    expect(proceed).toHaveBeenCalledOnce();
    expect(edits.getSnapshot(key)).toBeNull();
  });
});

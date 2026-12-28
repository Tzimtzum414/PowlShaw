import { describe, expect, it, vi } from "vitest";
import {
  commitDrag,
  createTurnQueue,
  turnDistance,
  turnDuration,
  turnEase,
  turnMode,
  type TurnDirection,
} from "../apps/client/src/reader/pageTurn";
import { pageBlocks } from "../apps/client/src/reader/readerAnchor";
import {
  createWheelTurnState,
  handleNormalizedWheelTurn,
} from "../apps/client/src/reader/wheelTurn";

describe("page turns", () => {
  it.each([
    ["cover", 180, 210],
    ["slide", 200, 230],
    ["none", 0, 0],
    ["scroll", 0, 0],
  ] as const)(
    "times %s at each speed and drops all movement under reduce",
    (mode, desktop, mobile) => {
      for (const speed of [0.65, 1, 1.55]) {
        expect(turnDuration(mode, false, speed, false)).toBeCloseTo(desktop * speed);
        expect(turnDuration(mode, true, speed, false)).toBeCloseTo(mobile * speed);
        expect(turnDuration(mode, false, speed, true)).toBe(0);
      }
      expect(turnEase).toBe("cubic-bezier(0.22, 0.70, 0.20, 1)");
    },
  );
  it("falls back only for covers with unavailable image geometry", () => {
    expect(turnMode("cover", true)).toBe("cover");
    expect(turnMode("cover", false)).toBe("slide");
    for (const mode of ["slide", "none", "scroll"] as const)
      expect(turnMode(mode, false)).toBe(mode);
  });
  it("tracks 1:1, limits overshoot and resists either boundary", () => {
    for (const sign of [-1, 1]) {
      expect(turnDistance(sign * 78, 350, false)).toBe(sign * 78);
      expect(turnDistance(sign * 500, 350, false)).toBe(sign * 350);
      const edge = turnDistance(sign * 90, 350, true);
      expect(Math.sign(edge)).toBe(sign);
      expect(Math.abs(edge)).toBeLessThan(16);
    }
    expect(commitDrag(12, 390, true)).toBe(false);
    expect(commitDrag(13, 390, true)).toBe(true);
    expect(commitDrag(24, 390, false)).toBe(false);
    expect(commitDrag(60, 390, false)).toBe(true);
    expect(commitDrag(80, 1280, false)).toBe(true);
  });
  it("orders both directions through animation and chapter changes, invalidates stale callbacks", async () => {
    const order: TurnDirection[] = [];
    const first = Promise.resolve();
    const animation = {
      finished: first,
      playbackRate: 1,
      cancel: vi.fn(),
    } as unknown as Animation;
    const queue = createTurnQueue((direction) => {
      order.push(direction);
      if (order.length === 1) return animation;
      if (order.length === 2) return "chapter";
    });
    queue.push(1);
    queue.push(1);
    queue.push(-1);
    expect(animation.playbackRate).toBeGreaterThan(1);
    expect(queue.interrupt()).toBe(false);
    expect(order).toEqual([1]);
    await first;
    expect(order).toEqual([1, 1]);
    queue.mounted();
    queue.mounted();
    expect(order).toEqual([1, 1, -1]);
    order.length = 0;
    queue.push(-1);
    queue.push(1);
    queue.reset();
    await Promise.resolve();
    expect(animation.cancel).toHaveBeenCalledOnce();
    expect(order).toEqual([-1]);
  });
  it("inspects only the spread and a logarithmic number of other blocks in a long chapter", () => {
    let reads = 0;
    const children = Array.from({ length: 20000 }, (_, i) => ({
      getBoundingClientRect() {
        reads++;
        const left = Math.floor(i / 10) * 400;
        return { left, right: left + 360 };
      },
    }));
    const frame = { children } as unknown as Element;
    expect(pageBlocks(frame, 400000, 400760)).toEqual(children.slice(10000, 10020));
    expect(reads).toBeLessThan(40);
  });
  it("accepts repeated wheel ticks but consumes a trackpad tail only once", () => {
    const state = createWheelTurnState();
    const turns: TurnDirection[] = [];
    class Target {
      closest(s: string) {
        return s === ".reader-frame" ? this : null;
      }
    }
    vi.stubGlobal("Element", Target);
    try {
      let timeStamp = 0;
      for (const deltaY of [120, 120, 120, -20, -31, -27, -12, -6, -1, 29, 23]) {
        handleNormalizedWheelTurn(
          state,
          {
            target: new Target() as unknown as Element,
            deltaY,
            deltaX: 0,
            deltaMode: 0,
            timeStamp: (timeStamp += 12),
            ctrlKey: false,
            metaKey: false,
            altKey: false,
            defaultPrevented: false,
            preventDefault: vi.fn(),
          },
          700,
          {
            allowedFrameSelector: ".reader-frame",
            onTurn: (d) => {
              turns.push(d);
            },
          },
        );
      }
      expect(turns).toEqual([1, 1, 1, -1, 1]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

it("bounds pending turns and cancels a queued turn on reversal", () => {
  const turns: number[] = [];
  const queue = createTurnQueue((delta) => {
    turns.push(delta);
    return "chapter";
  });
  for (let i = 0; i < 100; i++) queue.push(1);
  queue.push(-1);
  for (let i = 0; i < 100; i++) queue.mounted();
  expect(turns).toEqual([1, 1]);
});

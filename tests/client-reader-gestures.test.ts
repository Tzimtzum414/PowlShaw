import { it, expect } from "vitest";
import {
  gestureStart,
  imageDoubleTapMs,
  isImageDoubleTap,
  moveGesture,
  tapTurn,
} from "../apps/client/src/reader/readerGestures";

it("only pairs nearby taps on the same illustration from the same input device", () => {
  const first = { image: {} as HTMLElement, x: 50, y: 80, pointerType: "touch", time: 100 };
  const second = { ...first, time: first.time + imageDoubleTapMs - 1, x: 54 };
  expect(isImageDoubleTap(first, second)).toBe(true);
  expect(isImageDoubleTap(first, { ...second, time: second.time + 1 })).toBe(false);
  expect(isImageDoubleTap(first, { ...second, image: {} as HTMLElement })).toBe(false);
  expect(isImageDoubleTap(first, { ...second, pointerType: "mouse" })).toBe(false);
  expect(isImageDoubleTap(first, { ...second, x: 70, y: 100 })).toBe(false);
});

it("measures edge zones relative to the stage with a pinned pane", () => {
  const stage = { left: 100, width: 1000 };
  expect([379, 380, 820, 821].map((x) => tapTurn(x, stage, false, false))).toEqual([-1, 0, 0, 1]);
  expect(tapTurn(379, stage, true, false)).toBe(1);
  expect(tapTurn(379, stage, false, true)).toBe(1);
});
it("changes both tap zones without moving the HUD center or losing the pinned offset", () => {
  const stage = { left: 100, width: 1000 };
  for (const [zone, offset] of [
    ["narrow", 200],
    ["normal", 280],
    ["wide", 360],
  ] as const) {
    const left = stage.left + offset;
    const right = stage.left + stage.width - offset;
    expect(
      [left - 1, left, 600, right, right + 1].map((x) => tapTurn(x, stage, false, false, zone)),
    ).toEqual([-1, 0, 0, 0, 1]);
  }
});
it("locks an image drag only beyond 12px and keeps native scroll vertical", () => {
  const tap = gestureStart(false, false, false);
  expect(moveGesture(tap, 12, 0, false)).toBe(tap);
  expect(moveGesture(tap, -13, 12, false)).toBe(tap);
  expect(moveGesture(tap, 9, 14, false)).toBe("NativeScroll");
  const drag = moveGesture(tap, -13, 1, false);
  expect(drag).toBe("PageDrag");
  expect(moveGesture(drag, 0, 60, false)).toBe("PageDrag");
  expect(moveGesture(drag, 30, 0, true)).toBe("TextSelection");
});
it("leaves active selections, zoom, controls and long scrolls alone", () => {
  const states = [
    gestureStart(true, false, false),
    gestureStart(false, true, false),
    gestureStart(false, false, true),
    moveGesture("TapCandidate", 0, 20, false),
  ];
  expect(states).toEqual(["TextSelection", "InteractiveControl", "ImageZoom", "NativeScroll"]);
  for (const state of states) expect(moveGesture(state, 100, 0, false)).toBe(state);
});

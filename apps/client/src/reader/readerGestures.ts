/// <reference types="vite/client" />
/// <reference types="vitest/importMeta" />

import type { InlineHit } from "./inlineHitTest";

export type ReaderGesture =
  | "TapCandidate"
  | "InlineTap"
  | "Cancelled"
  | "Undecided"
  | "PageDrag"
  | "TextSelection"
  | "ImageZoom"
  | "InteractiveControl"
  | "NativeScroll";

export interface ReaderGestureContext {
  /** Resolve once at pointer down. Moving across a reference must not claim a drag. */
  readonly inlineHit?: InlineHit | null;
  /** Includes momentum scrolling that started before this contact. */
  readonly scrolling?: boolean;
  /** Time since pointer down, including on the final move check at release. */
  readonly elapsedMs?: number;
}

export function gestureStart(
  selection: boolean,
  control: boolean,
  zoom: boolean,
  pointerCount = 1,
  context?: ReaderGestureContext,
): ReaderGesture {
  if (zoom || pointerCount >= 2) return "ImageZoom";
  if (context?.scrolling) return "NativeScroll";
  if (control) return "InteractiveControl";
  if (selection) return "TextSelection";
  return context?.inlineHit ? "InlineTap" : "TapCandidate";
}

export function withinTapSlop(dx: number, dy: number) {
  return Math.hypot(dx, dy) <= 12;
}

export const imageDoubleTapMs = 280;

export interface ImageTap {
  image: HTMLElement;
  x: number;
  y: number;
  pointerType: string;
  time: number;
}

// The interval ends at the second press. Its release may arrive after the deadline.
export function isImageDoubleTap(first: ImageTap | null, second: ImageTap) {
  return (
    first?.image === second.image &&
    first.pointerType === second.pointerType &&
    second.time - first.time < imageDoubleTapMs &&
    Math.hypot(first.x - second.x, first.y - second.y) < 24
  );
}

export function horizontalDrag(dx: number, dy: number) {
  return Math.abs(dx) > 12 && Math.abs(dx) >= Math.abs(dy) * 1.2;
}

/** Recheck at pointer up too. Only a surviving InlineTap can activate its original hit. */
export function moveGesture(
  state: ReaderGesture,
  dx: number,
  dy: number,
  selection: boolean,
  pointerCount = 1,
  zoom = false,
  context?: ReaderGestureContext,
): ReaderGesture {
  if (
    state !== "TapCandidate" &&
    state !== "InlineTap" &&
    state !== "Undecided" &&
    state !== "PageDrag"
  )
    return state;
  // Latch ownership until a new gesture starts, even after one contact lifts.
  if (zoom || pointerCount >= 2) return "ImageZoom";
  if (context?.scrolling) return "NativeScroll";
  if (state === "InlineTap") {
    // Never hand a retired note press to paging, long-press selection or axis detection.
    if (selection || !withinTapSlop(dx, dy) || (context?.elapsedMs ?? 0) > 450) return "Cancelled";
    return state;
  }
  if (selection) return "TextSelection";
  // Captured drags keep ownership until release, which rechecks the final axis.
  if (state === "PageDrag" || withinTapSlop(dx, dy)) return state;
  if (Math.abs(dy) > Math.abs(dx)) return "NativeScroll";
  if (horizontalDrag(dx, dy)) return "PageDrag";
  // For legacy axis-only consumers keep the prior state while just one
  // component crosses the threshold without a clear horizontal lead.
  // The pointer owner has already retired the tap at the radial limit.
  return Math.abs(dx) > 12 && Math.abs(dy) <= 12 ? state : "Undecided";
}

export function tapTurn(
  x: number,
  stage: Pick<DOMRect, "left" | "width">,
  rtl: boolean,
  oneHand: boolean,
  zone: "narrow" | "normal" | "wide" = "normal",
  state: ReaderGesture = "TapCandidate",
): 1 | -1 | 0 {
  if (state !== "TapCandidate") return 0;
  const ratio = (x - stage.left) / Math.max(1, stage.width);
  const edge = zone === "narrow" ? 0.2 : zone === "wide" ? 0.36 : 0.28;
  if (ratio >= edge && ratio <= 1 - edge) return 0;
  const left = ratio < edge;
  return oneHand || left === rtl ? 1 : -1;
}

if (import.meta.vitest && import.meta.env.DEV) {
  const { it, expect } = import.meta.vitest;
  const a = { refId: "A", element: {} as HTMLElement };
  const b = { refId: "B", element: {} as HTMLElement };
  const context = { inlineHit: { kind: "closest", ...a } } as const;
  const press = gestureStart(false, false, false, 1, context);
  const edge = (state: ReaderGesture) =>
    tapTurn(1, { left: 0, width: 400 }, false, false, "normal", state);

  it("reserves exact, expanded and picker taps even at a page edge", () => {
    const hits: InlineHit[] = [
      { kind: "exact", ...a },
      context.inlineHit,
      { kind: "ambiguous", candidates: [a, b] },
    ];
    for (const inlineHit of hits) {
      const state = gestureStart(false, false, false, 1, { inlineHit });
      expect(moveGesture(state, 3, 4, false)).toBe("InlineTap");
      expect(edge(state)).toBe(0);
    }
  });

  it("keeps swipes and long presses cancelled after returning to the origin", () => {
    for (const state of [
      moveGesture(press, 64, 0, false),
      moveGesture(press, 0, 20, false),
      moveGesture(press, 0, 0, false, 1, false, { elapsedMs: 451 }),
      moveGesture(press, 0, 0, true),
    ]) {
      expect(state).toBe("Cancelled");
      expect(moveGesture(state, 0, 0, false)).toBe(state);
      expect(edge(state)).toBe(0);
    }
  });

  it("ignores taps during scrolling or zoom even after a second contact lifts", () => {
    const scrolling = { ...context, scrolling: true };
    expect(gestureStart(false, false, false, 1, scrolling)).toBe("NativeScroll");
    expect(gestureStart(false, false, true, 1, context)).toBe("ImageZoom");
    const scroll = moveGesture(press, 0, 0, false, 1, false, scrolling);
    const pinch = moveGesture(press, 0, 0, false, 2);
    expect(moveGesture(scroll, 0, 0, false)).toBe("NativeScroll");
    expect(moveGesture(pinch, 0, 0, false)).toBe("ImageZoom");
    expect(edge(scroll)).toBe(0);
    expect(edge(pinch)).toBe(0);
  });

  it("keeps ordinary taps and page drags outside references", () => {
    const start = gestureStart(false, false, false, 1, { inlineHit: null });
    expect(edge(start)).toBe(-1);
    expect(moveGesture(start, 60, 2, false, 1, false, context)).toBe("PageDrag");
  });
}

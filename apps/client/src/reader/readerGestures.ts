export type ReaderGesture =
  | "TapCandidate"
  | "Undecided"
  | "PageDrag"
  | "TextSelection"
  | "ImageZoom"
  | "InteractiveControl"
  | "NativeScroll";
export function gestureStart(
  selection: boolean,
  control: boolean,
  zoom: boolean,
  pointerCount = 1,
): ReaderGesture {
  if (zoom || pointerCount >= 2) return "ImageZoom";
  if (control) return "InteractiveControl";
  return selection ? "TextSelection" : "TapCandidate";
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

export function moveGesture(
  state: ReaderGesture,
  dx: number,
  dy: number,
  selection: boolean,
  pointerCount = 1,
  zoom = false,
): ReaderGesture {
  if (state !== "TapCandidate" && state !== "Undecided" && state !== "PageDrag") return state;
  // Latch ownership until a new gesture starts, even after one contact lifts.
  if (zoom || pointerCount >= 2) return "ImageZoom";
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
): 1 | -1 | 0 {
  const ratio = (x - stage.left) / Math.max(1, stage.width);
  const edge = zone === "narrow" ? 0.2 : zone === "wide" ? 0.36 : 0.28;
  if (ratio >= edge && ratio <= 1 - edge) return 0;
  const left = ratio < edge;
  return oneHand || left === rtl ? 1 : -1;
}

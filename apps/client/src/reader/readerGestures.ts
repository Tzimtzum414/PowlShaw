export type ReaderGesture =
  | "TapCandidate"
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
export function moveGesture(
  state: ReaderGesture,
  dx: number,
  dy: number,
  selection: boolean,
  pointerCount = 1,
  zoom = false,
): ReaderGesture {
  if (state !== "TapCandidate" && state !== "PageDrag") return state;
  // Latch ownership until a new gesture starts, even after one contact lifts.
  if (zoom || pointerCount >= 2) return "ImageZoom";
  if (selection) return "TextSelection";
  if (state === "PageDrag") return state;
  if (Math.abs(dy) > 12 && Math.abs(dy) > Math.abs(dx)) return "NativeScroll";
  return Math.abs(dx) > 12 && Math.abs(dx) >= Math.abs(dy) * 1.2 ? "PageDrag" : state;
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

export type ReaderGesture =
  | "TapCandidate"
  | "PageDrag"
  | "TextSelection"
  | "ImageZoom"
  | "InteractiveControl"
  | "NativeScroll";
export function gestureStart(selection: boolean, control: boolean, zoom: boolean): ReaderGesture {
  if (zoom) return "ImageZoom";
  if (control) return "InteractiveControl";
  return selection ? "TextSelection" : "TapCandidate";
}
export function moveGesture(
  state: ReaderGesture,
  dx: number,
  dy: number,
  selection: boolean,
): ReaderGesture {
  if (state !== "TapCandidate" && state !== "PageDrag") return state;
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
): 1 | -1 | 0 {
  const ratio = (x - stage.left) / Math.max(1, stage.width);
  if (ratio >= 0.28 && ratio <= 0.72) return 0;
  const left = ratio < 0.28;
  return oneHand || left === rtl ? 1 : -1;
}

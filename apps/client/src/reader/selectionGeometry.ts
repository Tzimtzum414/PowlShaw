export type Box = Pick<DOMRect, "left" | "right" | "top" | "bottom">;

export function intersect(...boxes: Box[]): Box {
  return {
    left: Math.max(...boxes.map((b) => b.left)),
    right: Math.min(...boxes.map((b) => b.right)),
    top: Math.max(...boxes.map((b) => b.top)),
    bottom: Math.min(...boxes.map((b) => b.bottom)),
  };
}
const positive = (b: Box) => b.right > b.left && b.bottom > b.top;
const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));
export const hasHandles = (pointerType: string) => pointerType === "touch" || pointerType === "pen";

// All measurements are layout-viewport CSS pixels. In particular, never scale
// client rects a second time by devicePixelRatio or VisualViewport.scale.
export function selectionGeometry(
  bounds: Box,
  rects: readonly Box[],
  backward: boolean,
  pointerType: string,
  height: number,
  maxWidth = 332,
) {
  const left = bounds.left + 8,
    right = bounds.right - 8,
    top = bounds.top + 8,
    bottom = bounds.bottom - 8;
  const width = Math.min(maxWidth, right - left);
  const maxHeight = bottom - top;
  const visible = rects.map((rect) => intersect(rect, bounds)).filter(positive);
  const focus = visible.at(backward ? 0 : -1);
  if (!focus || width <= 0 || maxHeight <= 0) return null;
  const center = (focus.left + focus.right) / 2;
  const mid = (focus.top + focus.bottom) / 2;
  const x = clamp(center - width / 2, left, right - width);
  // A range can wrap across a gutter. Only lines under this candidate
  // contribute to its vertical clearance; never use the union bounding box.
  const column = visible.filter((r) => r.left < x + width && r.right > x);
  const first = column.reduce((a, r) => Math.min(a, r.top), focus.top);
  const last = column.reduce((a, r) => Math.max(a, r.bottom), focus.bottom);
  const touch = hasHandles(pointerType);
  const gap = touch ? 96 : 10;
  function place(x: number, y: number, placement: "top" | "bottom" | "side", compact = false) {
    return {
      x,
      y,
      width,
      maxHeight,
      placement,
      compact,
      arrowOffsetX: clamp(center - x, 14, width - 14),
    };
  }
  if (first - gap - height >= top) return place(x, first - gap - height, "top");
  if (last + gap + height <= bottom) return place(x, last + gap, "bottom");
  if (height <= maxHeight) {
    const y = clamp(mid - height / 2, top, bottom - height);
    const row = visible.filter((r) => r.bottom > y - gap && r.top < y + height + gap);
    const sideGap = touch ? 44 : 10;
    const after = row.reduce((a, r) => Math.max(a, r.right), focus.right) + sideGap;
    const before = row.reduce((a, r) => Math.min(a, r.left), focus.left) - sideGap - width;
    if (after + width <= right) return place(after, y, "side");
    if (before >= left) return place(before, y, "side");
  }
  // Prefer a clear edge. For a selection taller than the viewport protect
  // the active handle and allow horizontal scrolling through the actions.
  const upper =
    first - top > bottom - last || (first - top === bottom - last && mid > (top + bottom) / 2);
  return place(
    (left + right - width) / 2,
    upper ? top : bottom - Math.min(maxHeight, 52),
    upper ? "top" : "bottom",
    true,
  );
}

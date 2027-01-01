/** Range is in document order, while the dock follows the moving handle. */
export function selectionIsBackward(selection: Selection, range: Range) {
  return (
    selection.focusNode === range.startContainer && selection.focusOffset === range.startOffset
  );
}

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
  const gap = touch ? 16 : 10;
  // A selection handle protrudes below the endpoint, never above both lines.
  const below =
    gap +
    (touch && rects.some((r) => r.bottom === last && (r === rects[0] || r === rects.at(-1)))
      ? 8
      : 0);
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
  const aligned = center >= x + 14 && center <= x + width - 14;
  const aboveFits = aligned && focus.top === first && first - gap - height >= top;
  const belowFits = aligned && focus.bottom === last && last + below + height <= bottom;
  if (aboveFits) return place(x, first - gap - height, "top");
  if (belowFits) return place(x, last + below, "bottom");
  if (height <= maxHeight) {
    const y = clamp(mid - height / 2, top, bottom - height);
    const row = visible.filter((r) => r.bottom > y - gap && r.top < y + height + gap);
    const sideGap = gap;
    const after = row.reduce((a, r) => Math.max(a, r.right), focus.right) + sideGap;
    const before = row.reduce((a, r) => Math.min(a, r.left), focus.left) - sideGap - width;
    if (after + width <= right && after - focus.right <= 24) return place(after, y, "side");
    if (before >= left && focus.left - before - width <= 24) return place(before, y, "side");
  }
  const strip = Math.min(maxHeight, 52);
  // Keep the bottom dock unless it would cover the active line and the top is clear.
  const upper = focus.bottom > bottom - strip && first >= top + strip;
  return place(
    (left + right - width) / 2,
    upper ? top : bottom - strip,
    upper ? "top" : "bottom",
    true,
  );
}

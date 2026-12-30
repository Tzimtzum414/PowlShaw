/**
 * Shared normalized mouse-wheel & trackpad pagination recognizer used by both
 * UnifiedReaderView and LibraryWorkReader so desktop scrolling feels identical
 * across Windows mice, Linux mice, and macOS precision trackpads.
 */
export interface WheelTurnState {
  lastEvent: number;
  distance: number;
  locked: boolean;
  magnitude: number;
  axis?: "x" | "y";
}

export function createWheelTurnState(): WheelTurnState {
  return { lastEvent: -Infinity, distance: 0, locked: false, magnitude: 0 };
}

function nestedScroll(target: Element, frame: Element, axis: "x" | "y", delta: number) {
  for (let el: Element | null = target; el && el !== frame; el = el.parentElement) {
    const horizontal = axis === "x";
    const range = horizontal ? el.scrollWidth - el.clientWidth : el.scrollHeight - el.clientHeight;
    if (!(range > 0)) continue;
    const style = getComputedStyle(el);
    const overflow = horizontal ? style.overflowX : style.overflowY;
    if (overflow !== "auto" && overflow !== "scroll") continue;
    const position = horizontal
      ? el.scrollLeft + (style.direction === "rtl" ? range : 0)
      : el.scrollTop;
    if (delta < 0 ? position > 0 : position < range) return true;
  }
  return false;
}

export function handleNormalizedWheelTurn(
  state: WheelTurnState,
  event: Pick<
    WheelEvent,
    | "defaultPrevented"
    | "ctrlKey"
    | "metaKey"
    | "altKey"
    | "deltaX"
    | "deltaY"
    | "deltaMode"
    | "timeStamp"
    | "target"
    | "preventDefault"
  > &
    Partial<Pick<WheelEvent, "shiftKey" | "cancelable">>,
  viewportHeight: number,
  options: {
    readonly allowedFrameSelector: string;
    readonly onTurn: (delta: -1 | 1) => boolean | void;
  },
): boolean {
  function reset() {
    state.lastEvent = -Infinity;
    state.distance = state.magnitude = 0;
    state.locked = false;
    delete state.axis;
    return false;
  }
  if (
    event.defaultPrevented ||
    event.cancelable === false ||
    event.ctrlKey ||
    event.metaKey ||
    event.altKey ||
    event.shiftKey ||
    (typeof window !== "undefined" && (window.visualViewport?.scale ?? 1) > 1) ||
    (typeof window !== "undefined" && window.getSelection()?.isCollapsed === false) ||
    typeof Element === "undefined" ||
    !(event.target instanceof Element)
  ) {
    return reset();
  }

  const frame = event.target.closest(options.allowedFrameSelector);
  const axis = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? "x" : "y";
  const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewportHeight : 1;
  const delta = (axis === "x" ? event.deltaX : event.deltaY) * unit;
  if (
    !frame ||
    !delta ||
    !Number.isFinite(delta) ||
    event.target.closest(
      'pre, code, table, button, a, input, select, textarea, [role=button], [data-reader-interactive], [contenteditable]:not([contenteditable="false"])',
    ) ||
    nestedScroll(event.target, frame, axis, delta)
  )
    return reset();
  if (state.axis !== axis) reset();
  state.axis = axis;

  const pauseMs = 220;
  // Discrete wheel ticks can arrive much closer together than the tail
  // of a precision trackpad fling. Never retrigger on a decaying tail.
  const magnitude = Math.abs(delta);
  const tick =
    event.deltaMode !== 0 || ([100, 120].includes(magnitude) && magnitude === state.magnitude);
  const renewed =
    magnitude >= 48 && state.magnitude < 12 && event.timeStamp - state.lastEvent >= 60;
  state.magnitude = magnitude;
  if (
    event.timeStamp - state.lastEvent >= pauseMs ||
    (state.distance * delta < 0 && (!state.locked || magnitude >= 8)) ||
    (state.locked && (tick || renewed))
  ) {
    state.distance = 0;
    state.locked = false;
  }
  state.lastEvent = event.timeStamp;
  if (state.locked) return false;

  state.distance += delta;
  if (Math.abs(state.distance) < 48) return false;

  const direction: -1 | 1 = state.distance > 0 ? 1 : -1;
  if (options.onTurn(direction) === false) return reset();
  state.locked = true;
  event.preventDefault();
  return true;
}

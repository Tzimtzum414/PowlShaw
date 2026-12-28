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
}

export function createWheelTurnState(): WheelTurnState {
  return { lastEvent: -Infinity, distance: 0, locked: false, magnitude: 0 };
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
  >,
  viewportHeight: number,
  options: {
    readonly allowedFrameSelector: string;
    readonly onTurn: (delta: -1 | 1) => boolean | void;
  },
): boolean {
  if (
    event.defaultPrevented ||
    event.ctrlKey ||
    event.metaKey ||
    event.altKey ||
    (typeof window !== "undefined" && (window.visualViewport?.scale ?? 1) > 1) ||
    (typeof window !== "undefined" && window.getSelection()?.isCollapsed === false) ||
    !(event.target instanceof Element) ||
    !event.target.closest(options.allowedFrameSelector) ||
    event.target.closest("pre, code, table")
  ) {
    return false;
  }

  const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
  if (!delta) return false;
  event.preventDefault();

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

  const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewportHeight : 1;
  state.distance += delta * unit;
  if (Math.abs(state.distance) < 48) return false;

  state.locked = true;
  const direction: -1 | 1 = state.distance > 0 ? 1 : -1;
  options.onTurn(direction);
  return true;
}

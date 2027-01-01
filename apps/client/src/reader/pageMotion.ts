import type { ReaderTypographyPrefs } from "@/ports/types";
import { originForPage } from "./readerAnchor";
import {
  turnControls,
  turnDistance,
  turnDuration,
  turnEase,
  turnMode,
  type MotionOutcome,
  type TurnDirection,
} from "./pageTurn";

type Mode = ReaderTypographyPrefs["pageTurnMode"];
type Geometry = { page: number; total: number; stride: number; origins?: readonly number[] };
type MotionPhase = "idle" | "dragging" | "settling" | "disposed";
type Preview = Geometry & {
  ticket: number;
  target: number;
  delta: TurnDirection;
  boundary: boolean;
  dx: number;
};

export const turnSettled = "ps-turn-settled";
export const offset = (x: number) => `translate3d(${x}px, 0, 0)`;

// Keep only the latest sample. A callback already selected for this frame
// may still run after cancellation, so check its identity before painting.
export function createDragFrame(paint: (dx: number) => void) {
  let frame: number | undefined;
  let latest = 0;
  return {
    schedule(dx: number) {
      latest = dx;
      if (frame !== undefined) return;
      const id = requestAnimationFrame(() => {
        if (frame !== id) return;
        frame = undefined;
        paint(latest);
      });
      frame = id;
    },
    cancel() {
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = undefined;
    },
  };
}

export function createPageMotion(track: HTMLElement, mode: Mode, geometry: () => Geometry) {
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  const mobile = window.matchMedia("(max-width: 639px), (pointer: coarse)");
  const preference = Number(getComputedStyle(track).getPropertyValue("--type-speed"));
  const speed = Number.isFinite(preference) && preference > 0 ? preference : 1;
  // Neither viewport supplies a prepared, paint-equivalent outgoing spread.
  // Choose the fallback once. Even a reversal must not build or swap a sheet.
  const effect = turnMode(mode, false);
  const animated = effect !== "none" && effect !== "scroll" && typeof track.animate === "function";
  let disposed = false;
  let generation = 0;
  let animation: Animation | undefined;
  let preview: Preview | undefined;
  let releaseFrame: number | undefined;
  function cancelRelease() {
    if (releaseFrame !== undefined) cancelAnimationFrame(releaseFrame);
    releaseFrame = undefined;
  }
  const origin = (state: Geometry, page = state.page) =>
    originForPage(state.origins, page, state.stride);
  const frame = createDragFrame((dx) => {
    if (!preview || animation) return;
    const width = Math.abs(origin(preview, preview.page + preview.delta) - origin(preview));
    preview.dx = turnDistance(dx, width, preview.boundary);
    track.style.transform = offset(-origin(preview) + preview.dx);
  });

  function settle(outcome: MotionOutcome, position?: number) {
    cancelRelease();
    frame.cancel();
    const prior = preview;
    const final = position ?? (prior ? -origin(prior, prior.target) : -origin(geometry()));
    const running = animation;
    preview = undefined;
    animation = undefined;
    delete track.dataset.turning;
    if (Number.isFinite(final)) track.style.transform = offset(final);
    if (running) {
      const control = turnControls.get(running);
      if (control) control.outcome = outcome;
      running.cancel();
    }
    if (!prior) return;
    track.dispatchEvent(
      new CustomEvent(turnSettled, {
        bubbles: true,
        detail: { outcome, generation: prior.ticket },
      }),
    );
  }

  function place(page: number, stride: number, origins = geometry().origins) {
    if (disposed) return;
    if (!Number.isFinite(page * stride) || stride <= 0 || page < 0) return reset();
    settle("invalidated", -originForPage(origins, page, stride));
  }

  function start(delta: TurnDirection) {
    cancelRelease();
    if (animation) settle("interrupted");
    if (disposed) return;
    const ticket = ++generation;
    if (!preview) {
      const state = geometry();
      const { page, stride, total } = state;
      if (
        !Number.isFinite(total * stride) ||
        stride <= 0 ||
        !Number.isInteger(page) ||
        page < 0 ||
        page >= total
      )
        return;
      preview = { ...state, ticket, target: page, delta, boundary: false, dx: 0 };
    }
    preview.ticket = ticket;
    preview.delta = delta;
    preview.boundary = preview.page + delta < 0 || preview.page + delta >= preview.total;
    track.dataset.turning = preview.boundary ? "edge" : effect;
    return preview;
  }

  function play(commit: boolean) {
    if (!preview) return;
    frame.cancel();
    const { page, stride, delta, dx } = preview;
    const outcome = commit ? "committed" : "rolled-back";
    preview.target = commit ? page + delta : page;
    const from = -origin(preview) + dx;
    const to = -origin(preview, preview.target);
    const duration = turnDuration(effect, mobile.matches, speed, reduced.matches);
    const distance = Math.abs(to - from);
    if (!animated || distance < 0.5 || !duration) {
      settle(outcome);
      return;
    }
    const time = duration * Math.max(0.35, Math.min(1, distance / stride));
    let running: Animation;
    try {
      running = track.animate([{ transform: offset(from) }, { transform: offset(to) }], {
        duration: time,
        easing: turnEase,
        fill: "both",
      });
    } catch {
      settle(outcome);
      return;
    }
    animation = running;
    const ticket = preview.ticket;
    const finish = (result: MotionOutcome) => {
      if (ticket === generation && animation === running) settle(result);
    };
    turnControls.set(running, {
      interrupt: () => finish("interrupted"),
      invalidate: () => finish("invalidated"),
    });
    running.finished.then(
      () => finish(outcome),
      () => finish("interrupted"),
    );
    return running;
  }

  function reset() {
    if (disposed) return;
    settle("invalidated", -origin(geometry()));
  }
  function rollback() {
    if (!disposed) settle("rolled-back", -origin(geometry()));
  }
  // A rejected or blocked pointer release may never call turn(). Capture
  // runs before React's handler, so check for an unclaimed drag before paint.
  function released() {
    if (!preview || animation) return;
    const ticket = preview.ticket;
    cancelRelease();
    releaseFrame = requestAnimationFrame(() => {
      if (preview?.ticket === ticket && !animation) rollback();
    });
  }
  function reduce() {
    if (reduced.matches && preview)
      settle(preview.target === preview.page ? "rolled-back" : "committed");
  }
  reduced.addEventListener("change", reduce);
  window.addEventListener("pagehide", reset);
  window.addEventListener("blur", reset);
  window.addEventListener("pointerup", released, true);
  window.addEventListener("pointercancel", released, true);
  track.ownerDocument?.addEventListener("visibilitychange", reset);
  return {
    get phase(): MotionPhase {
      if (disposed) return "disposed";
      if (animation) return "settling";
      return preview ? "dragging" : "idle";
    },
    isActive: () => !!preview,
    place,
    drag(delta: TurnDirection, dx: number) {
      if (!animated || reduced.matches) return;
      if (start(delta)) frame.schedule(dx);
    },
    turn(delta: TurnDirection) {
      const wasDragging = preview && !animation;
      const state = start(delta);
      if (!state) return;
      if (state.boundary && !wasDragging) state.dx = turnDistance(-delta * 64, state.stride, true);
      return play(!state.boundary);
    },
    rollback,
    interrupt: () => settle("interrupted"),
    invalidate: reset,
    reset,
    dispose() {
      if (disposed) return;
      reduced.removeEventListener("change", reduce);
      window.removeEventListener("pagehide", reset);
      window.removeEventListener("blur", reset);
      window.removeEventListener("pointerup", released, true);
      window.removeEventListener("pointercancel", released, true);
      track.ownerDocument?.removeEventListener("visibilitychange", reset);
      if (preview) settle("invalidated", -origin(geometry()));
      disposed = true;
      if (!track.closest('[data-mode="paged"]')) track.style.removeProperty("transform");
    },
  };
}
export type PageMotion = ReturnType<typeof createPageMotion>;

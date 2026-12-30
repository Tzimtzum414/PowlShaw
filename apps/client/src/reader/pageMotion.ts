import type { ReaderTypographyPrefs } from "@/ports/types";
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
type Geometry = { page: number; total: number; stride: number };
type MotionPhase = "idle" | "dragging" | "settling" | "disposed";
type Preview = Geometry & {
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
  const frame = createDragFrame((dx) => {
    if (!preview || animation) return;
    preview.dx = turnDistance(dx, preview.stride, preview.boundary);
    track.style.transform = offset(-preview.page * preview.stride + preview.dx);
  });

  function settle(outcome: MotionOutcome, position?: number) {
    if (!preview) return;
    frame.cancel();
    const final = position ?? -preview.target * preview.stride;
    const running = animation;
    preview = undefined;
    animation = undefined;
    track.style.transform = offset(final);
    if (running) {
      const control = turnControls.get(running);
      if (control) control.outcome = outcome;
      running.cancel();
    }
    delete track.dataset.turning;
    track.dispatchEvent(
      new CustomEvent(turnSettled, { bubbles: true, detail: { outcome, generation } }),
    );
  }

  function place(page: number, stride: number) {
    if (disposed || !Number.isFinite(page * stride) || stride <= 0 || page < 0) return;
    // Measurement can repeat during both drag and accepted-page settlement.
    if (preview?.target === page && preview.stride === stride) return;
    if (preview) settle("interrupted", -page * stride);
    else track.style.transform = offset(-page * stride);
  }

  function start(delta: TurnDirection) {
    if (animation) settle("interrupted");
    if (disposed) return;
    if (!preview) {
      const { page, stride, total } = geometry();
      if (
        !Number.isFinite(total * stride) ||
        stride <= 0 ||
        !Number.isInteger(page) ||
        page < 0 ||
        page >= total
      )
        return;
      generation++;
      preview = { page, stride, total, target: page, delta, boundary: false, dx: 0 };
    } else if (preview.delta === delta) return preview;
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
    const from = -page * stride + dx;
    const to = -preview.target * stride;
    const duration = turnDuration(effect, mobile.matches, speed, reduced.matches);
    const distance = Math.abs(to - from);
    if (!animated || distance < 0.5 || !duration) {
      settle(outcome);
      return;
    }
    const time = duration * Math.max(0.35, Math.min(1, distance / stride));
    const running = track.animate([{ transform: offset(from) }, { transform: offset(to) }], {
      duration: time,
      easing: turnEase,
      fill: "both",
    });
    animation = running;
    const ticket = generation;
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
    settle("invalidated");
  }
  function reduce() {
    if (reduced.matches && preview)
      settle(preview.target === preview.page ? "rolled-back" : "committed");
  }
  reduced.addEventListener("change", reduce);
  window.addEventListener("pagehide", reset);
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
    rollback() {
      if (!animation) play(false);
    },
    interrupt: () => settle("interrupted"),
    invalidate: reset,
    reset,
    dispose() {
      disposed = true;
      reduced.removeEventListener("change", reduce);
      window.removeEventListener("pagehide", reset);
      reset();
      if (!track.closest('[data-mode="paged"]')) track.style.removeProperty("transform");
    },
  };
}
export type PageMotion = ReturnType<typeof createPageMotion>;

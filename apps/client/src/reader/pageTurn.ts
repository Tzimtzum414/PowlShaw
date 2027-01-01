import type { ReaderTypographyPrefs } from "@/ports/types";

export type TurnDirection = 1 | -1;
type Mode = ReaderTypographyPrefs["pageTurnMode"];
export const turnEase = "cubic-bezier(0.22, 0.70, 0.20, 1)";

export function turnDuration(mode: Mode, mobile: boolean, speed: number, reduced: boolean) {
  if (reduced || mode === "none" || mode === "scroll") return 0;
  return ((mode === "cover" ? 180 : 200) + (mobile ? 30 : 0)) * speed;
}

export function turnDistance(dx: number, width: number, boundary: boolean) {
  if (boundary) return Math.sign(dx) * 16 * (1 - Math.exp(-Math.abs(dx) / 96));
  return Math.max(-width, Math.min(width, dx));
}

export function commitDrag(distance: number, width: number, image: boolean) {
  return image ? distance > 12 : distance >= Math.min(80, Math.max(32, width * 0.15));
}

export function turnMode(mode: Mode, imagesReady: boolean) {
  return mode === "cover" && !imagesReady ? "slide" : mode;
}

export type TurnResult = Animation | "chapter" | void;
export type MotionOutcome = "committed" | "rolled-back" | "interrupted" | "invalidated";

// Keep the native Animation return type used by both reader viewports. A
// controlled turn must release its underlying transform before WAAPI is stopped.
export const turnControls = new WeakMap<
  Animation,
  {
    outcome?: MotionOutcome;
    rebased?: boolean;
    interrupt: () => void;
    invalidate: () => void;
  }
>();

// Hold subsequent inputs until the spread has settled or the next chapter
// has actually mounted. Speed up the running turn rather than dropping keys.
export function createTurnQueue(perform: (delta: TurnDirection) => TurnResult) {
  const pending: TurnDirection[] = [];
  let active: TurnResult | "interrupted";
  let generation = 0;
  function drain() {
    while (!active && pending.length) {
      const ticket = ++generation;
      const result = perform(pending.shift()!);
      if (ticket !== generation) return;
      active = result;
      if (result && result !== "chapter") {
        const control = turnControls.get(result);
        const settle = (fallback: MotionOutcome) => {
          if (ticket !== generation || active !== result) return;
          const outcome = control?.outcome ?? fallback;
          if (outcome === "interrupted" && !control?.rebased) {
            active = "interrupted";
            return;
          }
          active = undefined;
          if (outcome === "invalidated") {
            pending.length = 0;
            return;
          }
          drain();
        };
        result.finished.then(
          () => settle("committed"),
          () => settle("interrupted"),
        );
        if (pending.length) result.playbackRate = 3;
      }
    }
  }
  function resume() {
    // A synchronous placement inside ps-turn-settled can precede the rejection
    // microtask. Let that callback drain only after the listener has returned.
    if (active && typeof active !== "string") {
      const control = turnControls.get(active);
      if (control?.outcome === "interrupted") control.rebased = true;
      return;
    }
    if (active !== "interrupted") return;
    active = undefined;
    drain();
  }
  function supersedeInterrupted() {
    if (active !== "interrupted") return;
    pending.length = 0;
    active = undefined;
  }
  return {
    push(delta: TurnDirection): boolean {
      // A new gesture after an unexpected cancellation supersedes the old burst.
      supersedeInterrupted();
      if (pending.length >= 2) {
        if (pending.at(-1) !== delta) pending.pop();
        return false;
      }
      pending.push(delta);
      if (active && typeof active !== "string") active.playbackRate = 3;
      drain();
      return true;
    },
    resume,
    mounted() {
      if (active === "interrupted") return resume();
      if (active !== "chapter") return;
      active = undefined;
      drain();
    },
    interrupt() {
      // A fresh drag can take over an already committed page.
      supersedeInterrupted();
      if (typeof active === "string" || pending.length) return false;
      generation++;
      const last = active;
      active = undefined;
      if (last) {
        const control = turnControls.get(last);
        if (control) control.interrupt();
        else last.finish();
      }
      return true;
    },
    reset() {
      generation++;
      pending.length = 0;
      const last = active;
      active = undefined;
      if (last && typeof last !== "string") {
        const control = turnControls.get(last);
        if (control) control.invalidate();
        else last.cancel();
      }
    },
  };
}

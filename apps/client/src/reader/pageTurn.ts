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

// Hold subsequent inputs until the spread has settled or the next chapter
// has actually mounted. Speed up the running turn rather than dropping keys.
export function createTurnQueue(perform: (delta: TurnDirection) => TurnResult) {
  const pending: TurnDirection[] = [];
  let active: TurnResult;
  function drain() {
    while (!active && pending.length) {
      const result = perform(pending.shift()!);
      active = result;
      if (result && result !== "chapter") {
        const settled = () => {
          if (active !== result) return;
          active = undefined;
          drain();
        };
        result.finished.then(settled, settled);
        if (pending.length) result.playbackRate = 3;
      }
    }
  }
  return {
    push(delta: TurnDirection) {
      if (pending.length >= 2) {
        if (pending.at(-1) !== delta) pending.pop();
        return;
      }
      pending.push(delta);
      if (active && active !== "chapter") active.playbackRate = 3;
      drain();
    },
    mounted() {
      if (active !== "chapter") return;
      active = undefined;
      drain();
    },
    interrupt() {
      // A fresh drag can take over an already committed page.
      if (active === "chapter" || pending.length) return false;
      const last = active;
      active = undefined;
      last?.finish();
      return true;
    },
    reset() {
      pending.length = 0;
      const last = active;
      active = undefined;
      if (last && last !== "chapter") last.cancel();
    },
  };
}

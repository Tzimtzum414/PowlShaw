import type { ByosStatus } from "../../ports/types";

export function retryDeadline(attempt: ByosStatus["latestAttempt"]) {
  const { finishedAt, retryAfterSeconds } = attempt ?? {};
  if (
    typeof finishedAt !== "number" ||
    !Number.isSafeInteger(finishedAt) ||
    typeof retryAfterSeconds !== "number" ||
    !Number.isInteger(retryAfterSeconds) ||
    retryAfterSeconds <= 0 ||
    retryAfterSeconds > 86400
  )
    return 0;
  return Math.min(Date.now() + 86400000, finishedAt + retryAfterSeconds * 1000);
}

// Keep one trailing read across cooldown, offline and an in-flight transfer.
// A session change discards the captured owner along with its timer.
export class ReadingSync {
  private timer: number | undefined;
  private pending: (() => void) | undefined;
  lastAuto = 0;
  retryAt = 0;

  clear() {
    if (this.timer !== undefined) window.clearTimeout(this.timer);
    this.timer = undefined;
    this.pending = undefined;
  }

  resume() {
    if (this.timer === undefined) this.pending?.();
  }

  schedule(current: () => boolean, busy: () => boolean, run: () => void) {
    this.clear();
    if (!current()) return;
    const arm = (delay: number) => {
      if (!current() || !navigator.onLine) return;
      this.timer = window.setTimeout(() => {
        this.timer = undefined;
        if (!current() || !navigator.onLine || busy()) return;
        const now = Date.now();
        const remaining = Math.max(this.lastAuto + 180_000, this.retryAt) - now;
        if (remaining > 0) {
          arm(remaining);
          return;
        }
        this.pending = undefined;
        this.lastAuto = now;
        run();
      }, delay);
    };
    this.pending = () => arm(20_000);
    this.resume();
  }
}

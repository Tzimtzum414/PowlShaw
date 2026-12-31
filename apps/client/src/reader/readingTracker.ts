import type { ReadingInterval } from "@/ports/types";

export type ReadingIdleMinutes = 0 | 3 | 5 | 10;

const IDLE_PREF_KEY = "ps_v3_reading_idle_min";
const MAX_SEGMENT_SECONDS = 300;

export function loadReadingIdleMinutes(): ReadingIdleMinutes {
  try {
    const raw = localStorage.getItem(IDLE_PREF_KEY);
    // Explicitly check for null/empty so Number(null) === 0 never disables idle pause for new users.
    if (raw === null || raw.trim() === "") return 5;
    const value = Number(raw);
    if (value === 0 || value === 3 || value === 5 || value === 10) return value;
  } catch {
    // Default 5 minutes idle pause.
  }
  return 5;
}

export function saveReadingIdleMinutes(minutes: ReadingIdleMinutes) {
  try {
    localStorage.setItem(IDLE_PREF_KEY, String(minutes));
  } catch {
    // Ignore storage quota / private mode failures.
  }
}

export function formatLocalDay(epochMs: number): string {
  const date = new Date(epochMs);
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function nextLocalMidnightMs(epochMs: number): number {
  const date = new Date(epochMs);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1, 0, 0, 0, 0).getTime();
}

function localTimezoneId(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
}

function makeSessionId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `rs_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Split a continuous foreground reading span [startMs, endMs] into idempotent
 * <= 300 s segments that never cross local midnight and strictly conserve total seconds.
 */
export function splitReadingIntervals(
  sessionId: string,
  startSegmentIndex: number,
  startMs: number,
  endMs: number,
  readChars = 0,
): { intervals: ReadingInterval[]; nextSegmentIndex: number; remainderMs: number } {
  const span = endMs - startMs;
  const totalMs =
    Number.isFinite(span) && startMs >= 0 ? Math.min(86_400_000, Math.max(0, span)) : 0;
  const chars = Number.isFinite(readChars) ? Math.max(0, Math.trunc(readChars)) : 0;
  const totalSeconds = Math.floor(totalMs / 1000);
  if (totalSeconds <= 0) {
    return { intervals: [], nextSegmentIndex: startSegmentIndex, remainderMs: totalMs };
  }

  const creditedEndMs = startMs + totalSeconds * 1000;
  const remainderMs = totalMs - totalSeconds * 1000;
  const tz = localTimezoneId();
  const intervals: ReadingInterval[] = [];
  let cursor = startMs;
  let segmentIndex = startSegmentIndex;
  let remainingSeconds = totalSeconds;
  let allocatedChars = 0;

  while (cursor < creditedEndMs && remainingSeconds > 0) {
    const midnight = nextLocalMidnightMs(cursor);
    let chunkEnd = Math.min(creditedEndMs, midnight, cursor + MAX_SEGMENT_SECONDS * 1000);
    const offset = new Date(cursor).getTimezoneOffset();
    // Split at a DST boundary so the stored offset describes the whole segment.
    if (new Date(chunkEnd - 1).getTimezoneOffset() !== offset) {
      let lo = cursor;
      while (chunkEnd - lo > 1) {
        const mid = Math.floor((lo + chunkEnd) / 2);
        if (new Date(mid).getTimezoneOffset() === offset) lo = mid;
        else chunkEnd = mid;
      }
    }
    if (!(chunkEnd > cursor)) break;
    const credited = Math.floor((chunkEnd - startMs) / 1000);
    const seconds = credited - (totalSeconds - remainingSeconds);
    if (seconds <= 0) {
      // Sub-second fragment right before midnight rolls into the next day without double-counting.
      cursor = chunkEnd;
      continue;
    }
    remainingSeconds -= seconds;
    const chunkChars = Math.round((chars * credited) / totalSeconds) - allocatedChars;
    allocatedChars += chunkChars;

    intervals.push({
      sessionId,
      segmentIndex,
      startedAtMs: cursor,
      endedAtMs: chunkEnd,
      creditedSeconds: seconds,
      localDay: formatLocalDay(cursor),
      utcOffsetMin: -offset,
      ...(tz ? { timezoneId: tz } : {}),
      ...(chunkChars > 0 ? { readChars: chunkChars } : {}),
    });
    segmentIndex += 1;
    cursor = chunkEnd;
  }

  return { intervals, nextSegmentIndex: segmentIndex, remainderMs };
}

export class ReadingSessionTracker {
  private readonly sessionId = makeSessionId();
  private segmentIndex = 0;
  private activeStartMs: number | null = null;
  private remainderMs = 0;
  private pendingReadChars = 0;
  private queued: ReadingInterval[] = [];
  private totalSessionSeconds = 0;
  private lastActivityMs: number;
  private idleMinutes: ReadingIdleMinutes;
  private paused = false;
  private readonly now: () => number;

  constructor(idleMinutes: ReadingIdleMinutes = loadReadingIdleMinutes(), now = () => Date.now()) {
    this.idleMinutes = idleMinutes;
    this.now = now;
    this.lastActivityMs = now();
  }

  setIdleMinutes(minutes: ReadingIdleMinutes) {
    this.idleMinutes = minutes;
  }

  touchActivity(readChars = 0) {
    const t = this.now();
    if (this.paused) return;
    if (this.activeStartMs !== null && this.effectiveEndMs(t).idledOut) {
      this.queued = this.drain();
    }
    this.lastActivityMs = t;
    if (Number.isFinite(readChars) && readChars > 0)
      this.pendingReadChars = Math.min(
        0xffffffff,
        this.pendingReadChars + Math.min(Math.trunc(readChars), 20000),
      );
    if (this.activeStartMs === null) {
      this.activeStartMs = t;
    }
  }

  pause(): ReadingInterval[] {
    const drained = this.drain(true);
    this.paused = true;
    this.activeStartMs = null;
    return drained;
  }

  resume() {
    if (!this.paused && this.activeStartMs !== null) return;
    this.paused = false;
    const t = this.now();
    this.lastActivityMs = t;
    this.activeStartMs ??= t;
  }

  private effectiveEndMs(now: number): { endMs: number; idledOut: boolean } {
    if (this.idleMinutes <= 0) return { endMs: now, idledOut: false };
    const idleDeadline = this.lastActivityMs + this.idleMinutes * 60_000;
    if (now > idleDeadline) {
      return { endMs: Math.max(this.activeStartMs ?? idleDeadline, idleDeadline), idledOut: true };
    }
    return { endMs: now, idledOut: false };
  }

  drain(force = false): ReadingInterval[] {
    const t = this.now();
    const queued = this.queued;
    this.queued = [];
    if (this.activeStartMs === null) return queued;
    if (t < this.activeStartMs) {
      this.activeStartMs = this.lastActivityMs = t;
      return queued;
    }
    const { endMs, idledOut } = this.effectiveEndMs(t);
    const effectiveStart = this.activeStartMs - this.remainderMs;
    // Leave the fractional start in place until a whole second is available or we pause.
    if (!force && !idledOut && endMs - effectiveStart < 1000) return queued;
    const { intervals, nextSegmentIndex, remainderMs } = splitReadingIntervals(
      this.sessionId,
      this.segmentIndex,
      effectiveStart,
      endMs,
      this.pendingReadChars,
    );
    this.segmentIndex = nextSegmentIndex;
    this.remainderMs = remainderMs;
    if (intervals.length > 0) this.pendingReadChars = 0;
    for (const item of intervals) this.totalSessionSeconds += item.creditedSeconds;

    if (idledOut) {
      this.activeStartMs = null;
    } else if (!this.paused) {
      this.activeStartMs = endMs;
    }
    return queued.concat(intervals);
  }

  liveSeconds(): number {
    if (this.activeStartMs === null) {
      return this.totalSessionSeconds + Math.floor(this.remainderMs / 1000);
    }
    const { endMs } = this.effectiveEndMs(this.now());
    const liveMs = Math.max(0, endMs - this.activeStartMs) + this.remainderMs;
    return this.totalSessionSeconds + Math.floor(liveMs / 1000);
  }
}

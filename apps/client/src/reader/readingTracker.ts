import type { ReadingHabitsPort, ReadingInterval } from "@/ports/types";

const IDLE_PREF_KEY = "ps_v3_reading_idle_min";
const MAX_SEGMENT_SECONDS = 300;

let currentMinutes: number | undefined;
let revision = 0;
let pending = Promise.resolve();
const listeners = new Set<() => void>();

function legacyMinutes(): number | null {
  try {
    const raw = localStorage.getItem(IDLE_PREF_KEY);
    if (raw && /^(0|3|5|10)$/.test(raw.trim())) return Number(raw);
  } catch {
    // Storage is optional in private webviews.
  }
  return null;
}

export function loadReadingIdleMinutes(): number {
  return currentMinutes ?? legacyMinutes() ?? 5;
}

export function subscribeReadingHabits(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function publish(minutes: number | null) {
  const next = minutes ?? 5;
  if (!Number.isInteger(next) || next < 0 || next > 65535) throw new Error("invalid_reading_idle");
  if (currentMinutes === next) return;
  currentMinutes = next;
  revision++;
  for (const listener of listeners) listener();
}

// Serialize migration, replay refreshes and user edits. A slow read cannot
// overwrite a later edit, and a rejected write must not block the next one.
function enqueue(operation: () => Promise<void>) {
  const result = pending.then(operation);
  pending = result.catch(() => undefined);
  return result;
}

export function refreshReadingHabits(port: ReadingHabitsPort) {
  return enqueue(async () => {
    const saved = await port.read();
    if (!saved) return;
    const legacy = legacyMinutes();
    const habits =
      saved.idlePauseMinutes === null && legacy !== null ? await port.save(legacy, true) : saved;
    publish(habits.idlePauseMinutes);
    if (legacy !== null) {
      try {
        localStorage.removeItem(IDLE_PREF_KEY);
      } catch {
        // The native preference has already been confirmed.
      }
    }
  });
}

export function saveReadingIdleMinutes(minutes: number, port?: ReadingHabitsPort) {
  return enqueue(async () => {
    if (port && (await port.read())) {
      publish((await port.save(minutes, false)).idlePauseMinutes);
      return;
    }
    try {
      localStorage.setItem(IDLE_PREF_KEY, String(minutes));
    } catch {
      // Web fallback still works for this session.
    }
    publish(minutes);
  });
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
  private idleMinutes: number;
  private idleRevision = revision;
  private paused = false;
  private readonly now: () => number;

  constructor(idleMinutes = loadReadingIdleMinutes(), now = () => Date.now()) {
    this.idleMinutes = idleMinutes;
    this.now = now;
    this.lastActivityMs = now();
  }

  setIdleMinutes(minutes: number) {
    this.idleMinutes = minutes;
    this.idleRevision = revision;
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
    if (this.idleRevision !== revision) this.setIdleMinutes(loadReadingIdleMinutes());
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

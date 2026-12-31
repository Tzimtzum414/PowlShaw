import { describe, expect, it } from "vitest";
import {
  ReadingSessionTracker,
  loadReadingIdleMinutes,
  splitReadingIntervals,
} from "../apps/client/src/reader/readingTracker";

describe("client-v3 ReadingSessionTracker", () => {
  it("defaults idle pause to 5 minutes when storage has no value", () => {
    expect(loadReadingIdleMinutes()).toBe(5);
  });

  it("preserves short sub-10s sessions on exit flush without dropping time", () => {
    let now = new Date(2026, 11, 31, 14, 0, 0).getTime();
    let total = 0;
    for (let i = 0; i < 10; i++) {
      const tracker = new ReadingSessionTracker(5, () => now);
      tracker.resume();
      now += 9_000;
      const intervals = tracker.pause();
      expect(intervals).toHaveLength(1);
      expect(intervals[0]!.creditedSeconds).toBe(9);
      total += intervals[0]!.creditedSeconds;
    }
    expect(total).toBe(90);
  });

  it("splits intervals across local midnight cleanly and strictly conserves seconds", () => {
    const start = new Date(2026, 11, 31, 23, 58, 0).getTime();
    const end = new Date(2027, 0, 1, 0, 3, 0).getTime();
    const { intervals } = splitReadingIntervals("sess-1", 0, start, end, 600);
    expect(intervals).toHaveLength(2);
    expect(intervals[0]!.localDay).toBe("2026-12-31");
    expect(intervals[0]!.creditedSeconds).toBe(120);
    expect(intervals[1]!.localDay).toBe("2027-01-01");
    expect(intervals[1]!.creditedSeconds).toBe(180);
    expect((intervals[0]!.readChars ?? 0) + (intervals[1]!.readChars ?? 0)).toBe(600);

    // 1-second span straddling midnight (23:59:59.500 -> 00:00:00.500) must total 1s, never 2s.
    const edgeStart = new Date(2026, 11, 31, 23, 59, 59, 500).getTime();
    const edgeEnd = new Date(2027, 0, 1, 0, 0, 0, 500).getTime();
    const edge = splitReadingIntervals("sess-2", 0, edgeStart, edgeEnd);
    expect(edge.intervals.reduce((s, item) => s + item.creditedSeconds, 0)).toBe(1);
  });

  it("pauses automatically after inactivity threshold and resumes on interaction", () => {
    let now = new Date(2026, 11, 31, 10, 0, 0).getTime();
    const tracker = new ReadingSessionTracker(5, () => now);
    tracker.resume();
    now += 12 * 60_000;
    const first = tracker.drain();
    expect(first.reduce((sum, item) => sum + item.creditedSeconds, 0)).toBe(300);

    now += 10 * 60_000;
    expect(tracker.drain()).toHaveLength(0);

    tracker.touchActivity(320);
    now += 45_000;
    const second = tracker.pause();
    expect(second).toHaveLength(1);
    expect(second[0]!.creditedSeconds).toBe(45);
    expect(second[0]!.readChars).toBe(320);
  });

  it("produces monotonically increasing idempotent segment indices", () => {
    let now = new Date(2026, 11, 31, 11, 0, 0).getTime();
    const tracker = new ReadingSessionTracker(5, () => now);
    tracker.resume();
    now += 30_000;
    const a = tracker.drain();
    now += 30_000;
    const b = tracker.drain();
    expect(a[0]!.sessionId).toBe(b[0]!.sessionId);
    expect(a[0]!.segmentIndex).toBe(0);
    expect(b[0]!.segmentIndex).toBe(1);
  });
});

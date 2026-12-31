import { describe, expect, it } from "vitest";
import {
  ReadingSessionTracker,
  splitReadingIntervals,
} from "../apps/client/src/reader/readingTracker";
import {
  buildArchive,
  changeScope,
  localMonth,
  stepPeriod,
} from "../apps/client/src/features/profile/readingArchive";
import {
  DEFAULT_UPDATE_PREFS,
  isAutoCheckDue,
  updateFailureMessage,
} from "../apps/client/src/features/update/useAppUpdater";
import {
  extractCanonicalAuthors,
  bookMatchesAuthorFacet,
} from "../apps/client/src/features/bookshelf/authorNormalize";

describe("archive and updater regression cases", () => {
  it("does not revive idle time on the first turn after a pause", () => {
    let now = 1700000000000;
    const tracker = new ReadingSessionTracker(3, () => now);
    tracker.resume();
    now += 200000;
    tracker.touchActivity(12);
    now += 1400;
    const saved = tracker.pause();
    expect(saved.map((i) => i.creditedSeconds)).toEqual([180, 1]);
    expect(saved.at(-1)?.readChars).toBe(12);
    tracker.resume();
    now += 600;
    expect(tracker.pause()[0]?.creditedSeconds).toBe(1);
    expect(tracker.liveSeconds()).toBe(182);
  });
  it("allocates characters and whole seconds once across local midnight", () => {
    const start = new Date(2026, 11, 31, 23, 59, 59, 780).getTime();
    const { intervals, remainderMs } = splitReadingIntervals(
      "midnight",
      0,
      start,
      start + 1201599,
      2,
    );
    expect(intervals.reduce((n, i) => n + i.creditedSeconds, 0)).toBe(1201);
    expect(intervals.reduce((n, i) => n + (i.readChars ?? 0), 0)).toBe(2);
    expect(remainderMs).toBe(599);
    for (const i of intervals) {
      expect(i.localDay).toBe("2027-01-01");
      expect(i.creditedSeconds).toBeLessThanOrEqual(
        Math.ceil((i.endedAtMs - i.startedAtMs) / 1000),
      );
    }
  });
  it("keeps week anchors and book titles when stepping across years", () => {
    const date = new Date(2027, 0, 1);
    const week = changeScope(localMonth(date), "week", date);
    expect(week.weekStart).toBe("2026-12-28");
    expect(stepPeriod(week, 1).weekStart).toBe("2027-01-04");
    const archive = buildArchive(
      {
        days: [{ date: "2026-12-31", seconds: 9, minutes: 0, booksRead: ["b"] }],
        bookStats: [
          { bookId: "b", title: "短篇", activeDays: 1, totalSeconds: 9, charsPerMinute: null },
        ],
        totalMinutes: 1,
        monthActiveDays: 0,
        finishedCount: 0,
        notesCount: 0,
        undatedRemoteSeconds: 60,
      },
      [],
      week,
    );
    expect(archive.ranking[0]).toMatchObject({ title: "短篇", seconds: 9, charsPerMinute: null });
    expect(archive.undatedRemoteSeconds).toBe(0);
    expect(archive.heatmapDays).toHaveLength(364);
  });
  it("distinguishes launch, background and retry timers", () => {
    const prefs = { ...DEFAULT_UPDATE_PREFS, lastCheckedAtMs: 1000 };
    const now = 3601000;
    expect(isAutoCheckDue(prefs, now, true)).toBe(true);
    expect(isAutoCheckDue(prefs, now)).toBe(false);
    expect(isAutoCheckDue({ ...prefs, versionChanged: true }, 1100, true)).toBe(true);
    expect(
      isAutoCheckDue({ ...prefs, versionChanged: true, autoCheckOnLaunch: false }, 1100, true),
    ).toBe(false);
    expect(isAutoCheckDue({ ...prefs, nextRetryAtMs: now + 100 }, now, true)).toBe(false);
    expect(isAutoCheckDue({ ...prefs, nextRetryAtMs: now }, now)).toBe(true);
    expect(updateFailureMessage("update_http_503")).toContain("503");
  });
  it("keeps name dots, splits explicit bylines and removes translator credits", () => {
    expect(extractCanonicalAuthors("［宋］苏轼 · [明]吴承恩、【清】曹雪芹；[宋]苏轼")).toEqual([
      "苏轼",
      "吴承恩",
      "曹雪芹",
    ]);
    expect(extractCanonicalAuthors("【阿根廷】豪尔赫·路易斯·博尔赫斯 / 王某（译）")).toEqual([
      "豪尔赫·路易斯·博尔赫斯",
    ]);
    expect(extractCanonicalAuthors("[意]卡尔维诺（译者：张三）")).toEqual(["卡尔维诺"]);
    expect(bookMatchesAuthorFacet("苏轼", "［宋］苏轼")).toBe(true);
    expect(extractCanonicalAuthors("李白 / 张译")).toEqual(["李白", "张译"]);
  });
});

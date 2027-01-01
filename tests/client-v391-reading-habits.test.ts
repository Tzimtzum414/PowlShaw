import { afterEach, expect, it, vi } from "vitest";
import type { ReadingHabitsPort } from "../apps/client/src/ports/types";

const key = "ps_v3_reading_idle_min";

function storage(value: string | null) {
  const local = {
    getItem: vi.fn(() => value),
    removeItem: vi.fn(() => {
      value = null;
    }),
    setItem: vi.fn(),
  };
  vi.stubGlobal("localStorage", local);
  return local;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

it("migrates an explicit zero once and refreshes a live session after replay", async () => {
  const tracker = await import("../apps/client/src/reader/readingTracker");
  const local = storage("0");
  let idlePauseMinutes: number | null = null;
  const save = vi.fn(async (minutes: number) => {
    idlePauseMinutes = minutes;
    return { idlePauseMinutes };
  });
  const port: ReadingHabitsPort = { read: async () => ({ idlePauseMinutes }), save };
  const changed = vi.fn();
  const unsubscribe = tracker.subscribeReadingHabits(changed);
  await tracker.refreshReadingHabits(port);
  expect(save).toHaveBeenCalledWith(0, true);
  expect(local.removeItem).toHaveBeenCalledWith(key);
  let now = 0;
  const session = new tracker.ReadingSessionTracker(tracker.loadReadingIdleMinutes(), () => now);
  session.resume();
  now = 600_000;
  expect(session.liveSeconds()).toBe(600);
  idlePauseMinutes = null;
  await tracker.refreshReadingHabits(port);
  expect(tracker.loadReadingIdleMinutes()).toBe(5);
  expect(session.liveSeconds()).toBe(300);
  expect(save).toHaveBeenCalledTimes(1);
  expect(changed).toHaveBeenCalledTimes(2);
  unsubscribe();
});

it("keeps SQLite authoritative and serializes a user edit after an outstanding read", async () => {
  const tracker = await import("../apps/client/src/reader/readingTracker");
  const local = storage("10");
  const save = vi.fn(async (idlePauseMinutes: number) => ({ idlePauseMinutes }));
  const port = { read: async () => ({ idlePauseMinutes: 8 }), save };
  await Promise.all([tracker.refreshReadingHabits(port), tracker.saveReadingIdleMinutes(0, port)]);
  expect(save).toHaveBeenCalledTimes(1);
  expect(save).toHaveBeenCalledWith(0, false);
  expect(local.setItem).not.toHaveBeenCalled();
  expect(tracker.loadReadingIdleMinutes()).toBe(0);
});

it("retains the legacy value on migration failure and supports an older shell", async () => {
  const tracker = await import("../apps/client/src/reader/readingTracker");
  const local = storage("3");
  const save = vi.fn().mockRejectedValue(new Error("busy"));
  const port = { read: async () => ({ idlePauseMinutes: null }), save };
  await expect(tracker.refreshReadingHabits(port)).rejects.toThrow("busy");
  expect(local.removeItem).not.toHaveBeenCalled();
  expect(tracker.loadReadingIdleMinutes()).toBe(3);
  await tracker.saveReadingIdleMinutes(0, { read: async () => null, save });
  expect(local.setItem).toHaveBeenCalledWith(key, "0");
  expect(save).toHaveBeenCalledTimes(1);
});

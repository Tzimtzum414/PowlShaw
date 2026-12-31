import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readStartupLock } from "../apps/client/src/startupLock";

const config = {
  enabled: true,
  hasPin: true,
  biometricEnabled: false,
  idleLockSeconds: 300,
  privacyMaskOnBackground: true,
  hideTitleInShortcuts: false,
};

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

it("keeps fast launches quiet and cancels the deadline", async () => {
  const slow = vi.fn();
  await expect(readStartupLock(async () => config, slow)).resolves.toBe(config);
  expect(vi.getTimerCount()).toBe(0);
  expect(slow).not.toHaveBeenCalled();
});

it("announces a slow upgrade only after 1.2s and preserves the PIN requirement", async () => {
  const slow = vi.fn();
  const request = readStartupLock(
    () => new Promise((resolve) => setTimeout(() => resolve(config), 1500)),
    slow,
  );
  await vi.advanceTimersByTimeAsync(1199);
  expect(slow).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(slow).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(300);
  await expect(request).resolves.toEqual(config);
  expect(vi.getTimerCount()).toBe(0);
});

it("fails closed on a hung request, allows retry and ignores late success", async () => {
  let finish!: (value: typeof config) => void;
  const slow = vi.fn();
  const commit = vi.fn();
  const request = readStartupLock(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
    slow,
  ).then(commit);
  const failed = expect(request).rejects.toThrow("applock_timeout");
  await vi.advanceTimersByTimeAsync(30000);
  await failed;
  await readStartupLock(async () => config, slow).then(commit);
  finish({ ...config, enabled: false });
  await vi.runAllTimersAsync();
  expect(commit).toHaveBeenCalledTimes(1);
  expect(commit).toHaveBeenCalledWith(config);
  expect(vi.getTimerCount()).toBe(0);
});

it("rejects incomplete settings and IPC failures without leaving a hint timer", async () => {
  const slow = vi.fn();
  await expect(readStartupLock(async () => ({ ...config, hasPin: false }), slow)).rejects.toThrow();
  await expect(
    readStartupLock(async () => {
      throw new Error("ipc");
    }, slow),
  ).rejects.toThrow("ipc");
  expect(vi.getTimerCount()).toBe(0);
});

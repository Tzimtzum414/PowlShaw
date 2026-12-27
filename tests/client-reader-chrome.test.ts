import { describe, expect, it, vi } from "vitest";
import { createReaderChrome } from "../apps/client/src/reader/useReaderChrome";
import type { SystemChromeState } from "../apps/client/src/ports/types";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((ready) => {
    resolve = ready;
  });
  return { promise, resolve };
}

function fixture() {
  let hidden = false;
  const applySystemChrome = vi.fn(async (s: SystemChromeState) => {
    if (s.reconcile) hidden = s.hideStatusBar;
  });
  const readSystemChrome = vi.fn(async () => hidden);
  const controller = createReaderChrome({ applySystemChrome, readSystemChrome }, "android");
  const root = {} as HTMLElement;
  const session = { surfaceHex: "#fafafa", isDarkIcons: true, preferred: true, report: vi.fn() };
  return {
    controller,
    root,
    session,
    applySystemChrome,
    readSystemChrome,
    actual: () => hidden,
    change: (v: boolean) => {
      hidden = v;
    },
  };
}

describe("reader system chrome", () => {
  it("keeps desktop fullscreen independent of mobile status bar and restores the previous owner", async () => {
    const { session, root } = fixture();
    const modal = {} as HTMLElement;
    const applySystemChrome = vi
      .fn<(s: SystemChromeState) => Promise<void>>()
      .mockResolvedValue(undefined);
    const controller = createReaderChrome(
      { applySystemChrome, readSystemChrome: async () => false },
      "desktop",
    );
    await controller.shell("#ffffff", true);
    await controller.acquire(root, session);
    await controller.acquire(modal, { ...session, preferred: false });
    await controller.release(modal);
    expect(applySystemChrome.mock.calls.map(([s]) => [s.fullscreen, s.hideStatusBar])).toEqual([
      [false, false],
      [true, false],
      [false, false],
      [true, false],
    ]);
    await controller.release(root);
  });

  it("restores and re-enters ten times without mutating preferences", async () => {
    const { controller, session, root, actual, applySystemChrome } = fixture();
    await controller.shell("#ffffff", true);
    for (let i = 0; i < 10; i++) {
      await controller.acquire(root, session);
      expect(actual()).toBe(true);
      expect(session.report).toHaveBeenLastCalledWith(true);
      await controller.release(root);
      expect(actual()).toBe(false);
      expect(session.preferred).toBe(true);
    }
    const ids = applySystemChrome.mock.calls.map(([state]) => state.revision);
    expect(ids.every((id, i) => i === 0 || id > ids[i - 1]!)).toBe(true);
  });
  it("captures the original status, keeps transient bars on drawer updates and rechecks on resume", async () => {
    const { controller, session, root, actual, change, applySystemChrome } = fixture();
    await controller.shell("#ffffff", true);
    change(true);
    await controller.acquire(root, session);
    change(false);
    await controller.block(true);
    expect(actual()).toBe(false);
    expect(session.report).toHaveBeenLastCalledWith(false);
    await controller.resume(root);
    expect(actual()).toBe(true);
    await controller.acquire(root, { ...session, preferred: false });
    await controller.shell("#111111", false);
    expect(actual()).toBe(false);
    await controller.release(root);
    expect(actual()).toBe(true);
    expect(applySystemChrome.mock.lastCall?.[0]).toMatchObject({
      reader: false,
      surfaceHex: "#111111",
    });
  });
  it("does not let a stale read or cleanup take control from a modal reader", async () => {
    const { controller, session, root, applySystemChrome, readSystemChrome } = fixture();
    await controller.shell("#ffffff", true);
    const snapshot = deferred<boolean>();
    readSystemChrome.mockImplementationOnce(() => snapshot.promise);
    const first = controller.acquire(root, session);
    await Promise.resolve();
    const modal = {} as HTMLElement;
    const report = vi.fn();
    const next = controller.acquire(modal, { ...session, preferred: false, report });
    controller.release(root);
    controller.resume(root);
    snapshot.resolve(false);
    await Promise.all([first, next]);
    expect(session.report).not.toHaveBeenCalled();
    expect(report).toHaveBeenCalledWith(false);
    expect(applySystemChrome.mock.calls).toHaveLength(2);
    await controller.release(modal);
  });
  it("serializes an in-flight hide with a release and discards the old result", async () => {
    const { controller, session, root, applySystemChrome, actual, change } = fixture();
    await controller.shell("#ffffff", true);
    const gate = deferred<void>();
    const entered = deferred<void>();
    applySystemChrome.mockImplementationOnce(async () => {
      entered.resolve();
      await gate.promise;
      change(true);
    });
    const start = controller.acquire(root, session);
    await entered.promise;
    const release = controller.release(root);
    gate.resolve();
    await Promise.all([start, release]);
    expect(actual()).toBe(false);
    expect(session.report).not.toHaveBeenCalled();
  });
  it("keeps an unavailable native result unknown, and retries", async () => {
    const { controller, session, root, applySystemChrome } = fixture();
    await controller.shell("#ffffff", true);
    applySystemChrome.mockRejectedValueOnce(new Error("window unavailable"));
    await controller.acquire(root, session);
    expect(session.report).toHaveBeenLastCalledWith(null);
    await controller.resume(root);
    expect(session.report).toHaveBeenLastCalledWith(true);
    await controller.release(root);
  });
});

import {
  cloudError,
  syncStageLabel,
  syncFeedback,
} from "../apps/client/src/features/profile/cloudPresets";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ReadingSync, retryDeadline } from "../apps/client/src/features/profile/readingSync";
import { mergeSyncHistory } from "../apps/client/src/features/profile/SyncHistoryPanel";

vi.mock("@/components/primitives", () => ({}));
vi.mock("../apps/client/src/features/profile/ProfileShared", () => ({}));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  vi.stubGlobal("window", globalThis);
  vi.stubGlobal("navigator", { onLine: true });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("keeps only the trailing read through debounce, cooldown and server backoff", () => {
  const scheduler = new ReadingSync();
  const run = vi.fn();
  const read = () =>
    scheduler.schedule(
      () => true,
      () => false,
      run,
    );
  read();
  vi.advanceTimersByTime(19000);
  read();
  vi.advanceTimersByTime(19999);
  expect(run).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  read();
  vi.advanceTimersByTime(179999);
  expect(run).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(1);
  scheduler.retryAt = retryDeadline({ finishedAt: Date.now(), retryAfterSeconds: 240 });
  expect(retryDeadline({ finishedAt: Date.now(), retryAfterSeconds: 86401 })).toBe(0);
  read();
  vi.advanceTimersByTime(239999);
  expect(run).toHaveBeenCalledTimes(2);
  vi.advanceTimersByTime(1);
  expect(run).toHaveBeenCalledTimes(3);
});

it("resumes after reconnect and busy transfer once, dropping an old owner", () => {
  const scheduler = new ReadingSync();
  let busy = true;
  let active = true;
  const run = vi.fn();
  const read = () =>
    scheduler.schedule(
      () => active,
      () => busy,
      run,
    );
  vi.stubGlobal("navigator", { onLine: false });
  read();
  vi.runAllTimers();
  vi.stubGlobal("navigator", { onLine: true });
  scheduler.resume();
  vi.runAllTimers();
  expect(run).not.toHaveBeenCalled();
  busy = false;
  scheduler.resume();
  scheduler.resume();
  vi.runAllTimers();
  expect(run).toHaveBeenCalledTimes(1);
  read();
  active = false;
  vi.runAllTimers();
  active = true;
  read();
  scheduler.clear();
  scheduler.resume();
  vi.runAllTimers();
  expect(run).toHaveBeenCalledTimes(1);
});

it("limits the combined history and preserves attempt metrics with legacy bytes", () => {
  const entries = Array.from({ length: 32 }, (_, i) => ({
    id: String(i),
    startedAt: Date.now() + i,
    bytesTransferred: 42,
  }));
  const history = mergeSyncHistory(entries, [
    {
      attemptId: "31",
      outcome: "partial",
      uploadCount: 5,
      downloadCount: 4,
      omittedCount: 1,
      retryAfterSeconds: 60,
    },
    { attemptId: "other", startedAt: Date.now() + 31, outcome: "error" },
  ]);
  expect(history).toHaveLength(30);
  expect(history[0]).toMatchObject({
    uploaded: 5,
    downloaded: 4,
    omitted: 1,
    bytes: 42,
    retryAfterSeconds: 60,
  });
  expect(history[1]?.outcome).toBe("error");
});

it("labels an interrupted attempt and rejects an out-of-range cooldown in raw history", () => {
  const [row] = mergeSyncHistory(
    [],
    [
      {
        attemptId: "stopped",
        outcome: "interrupted",
        errorCode: "interrupted",
        retryAfterSeconds: 86401,
      },
    ],
  );
  expect(row?.label).toBe("已中断");
  expect(row?.failure?.message).toContain("上次同步意外中断");
  expect(row?.retryAfterSeconds).toBeUndefined();
});

it("passes the Android direct callback to Rust under a distinct OneDrive key", () => {
  const plugin = readFileSync(
    "apps/client/src-tauri/gen/android/app/src/main/java/com/powlshaw/app/SystemChromePlugin.kt",
    "utf8",
  );
  const capture = plugin.slice(
    plugin.indexOf("fun captureOAuth"),
    plugin.indexOf("fun prepare(window"),
  );
  for (const check of [
    "if (params.put(key, value) != null) return",
    'if (direct && uri.encodedPath != "/onedrive") return',
    'if (direct) "state" else "nonce"',
    "params.keys.any { it !in allowed }",
    'if (direct) "direct_pkce:mobile:$state" else state',
    "pendingOAuth[nonce] = PendingOAuth(url",
  ])
    expect(capture).toContain(check);
});

it("does not announce a successful sync when only deletion reconciliation failed", () => {
  for (const single of [true, false]) {
    const status = { conflicts: [], omittedBookFiles: 0, latestAttempt: { outcome: "partial" } };
    expect(syncFeedback(status, false, single).state).toBe("neutral");
    expect(
      syncFeedback({ ...status, latestAttempt: { outcome: "success" } }, false, single).state,
    ).toBe("success");
  }
});

it("shows native failure codes and phases without assuming a repair command", () => {
  for (const [code, hint] of [
    ["invalid_translation_key_envelope", "翻译密钥同步文件无效"],
    ["extension_listing_incomplete", "未完整列出"],
    ["journal_invalid", "格式无效"],
    ["journal_gap", "检查云盘目录"],
    ["journal_collision", "冲突"],
    ["original_integrity", "校验失败"],
    ["service_unavailable", "暂时不可用"],
    ["timeout", "超时"],
  ] as const) {
    const failure = cloudError({ failure: { code, stage: "deletion", retryable: false } }, "失败");
    expect(failure.message).toContain(hint);
    expect(failure.message).not.toContain("修复同步索引");
    expect(syncStageLabel(failure.phase)).toBe("删除云端原书");
  }
});

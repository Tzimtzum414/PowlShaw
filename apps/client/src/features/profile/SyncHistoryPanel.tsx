import { useState } from "react";
import { ActionButton, PaperCard } from "@/components/primitives";
import type { ByosSyncHistoryEntry } from "@/ports/types";
import { cloudError, safeCloudSummary, syncStageLabel } from "./cloudPresets";
import { normalizeSyncTime } from "./conflictPreview";
import {
  formatBytes,
  formatTime,
  ProgressLabel,
  readerCopy,
  SectionHeading,
} from "./ProfileShared";

const previewCount = 5;
const triggers: Record<ByosSyncHistoryEntry["trigger"], string> = {
  manual: "手动同步",
  auto_launch: "启动自动同步",
  auto_debounced: "阅读后自动同步",
  book: "单本同步",
  prune: "碎片清理",
  audit: "云端核查",
  delete: "删除云端原书",
};
const HISTORY_LIMIT = 30;
const outcomes = {
  success: "已完成",
  partial: "部分未同步",
  cancelled: "已取消",
  interrupted: "已中断",
  error: "失败",
  running: "同步中",
  unknown: "结果未知",
};

function historyTime(value: unknown) {
  return typeof value === "string" || typeof value === "number" ? normalizeSyncTime(value) : null;
}

export function syncCount(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function outcomeKey(value: unknown): keyof typeof outcomes {
  switch (value) {
    case "ok":
    case "completed":
    case "succeeded":
    case "success":
      return "success";
    case "error":
    case "failure":
    case "failed":
      return "error";
    case "canceled":
    case "cancelled":
      return "cancelled";
    case "partial":
    case "interrupted":
    case "running":
      return value;
    default:
      return "unknown";
  }
}

type HistoryData = Record<string, unknown>;

// Keep the legacy transfer metrics when a durable attempt describes the same job.
// A timestamp can match across the two sources, never coalesce two distinct attempts by time.
export function mergeSyncHistory(entries: readonly unknown[], attempts: readonly unknown[] = []) {
  const rows: HistoryData[] = [];
  const ids = new Map<string, number>();
  const legacyTimes = new Map<string, number>();
  const matched = new Set<number>();
  function add(value: unknown, durable: boolean) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const row = value as HistoryData;
    const nested = row.failure as { attemptId?: unknown } | null;
    const keys = [row.attemptId, nested?.attemptId, row.id, row.jobId].filter(
      (key): key is string => typeof key === "string" && !!key.trim(),
    );
    const time = historyTime(row.startedAt);
    if (!keys.length && !time && !historyTime(row.finishedAt) && !row.outcome && !row.failure)
      return;
    let index = keys.map((key) => ids.get(key)).find((id) => id !== undefined);
    if (durable && index === undefined && time) {
      const candidate = legacyTimes.get(time);
      if (candidate !== undefined && !matched.has(candidate)) {
        const previous = rows[candidate];
        if (!previous?.trigger || !row.trigger || previous.trigger === row.trigger)
          index = candidate;
      }
    }
    index ??= rows.length;
    rows[index] = { ...rows[index], ...row };
    for (const key of keys) ids.set(key, index);
    if (durable) matched.add(index);
    else if (time && !keys.length) legacyTimes.set(time, index);
  }
  if (Array.isArray(entries)) entries.forEach((row) => add(row, false));
  if (Array.isArray(attempts)) attempts.forEach((row) => add(row, true));

  return rows
    .map((row, index) => {
      const time = historyTime(row.startedAt) ?? historyTime(row.finishedAt);
      const trigger =
        typeof row.trigger === "string" && Object.hasOwn(triggers, row.trigger)
          ? triggers[row.trigger as keyof typeof triggers]
          : "云盘同步";
      const outcome = outcomeKey(row.outcome ?? row.status);
      const failed =
        outcome === "error" ||
        (outcome !== "success" &&
          outcome !== "cancelled" &&
          !!(row.failure || row.errorSummary || row.errorCode || row.error));
      const failure = failed ? cloudError(row, "操作未能完成，请稍后重试。") : null;
      const phase = syncStageLabel(
        failure?.phase ?? (typeof row.phase === "string" ? row.phase : undefined),
      );
      const retryAfter = failure?.retryAfterSeconds ?? syncCount(row.retryAfterSeconds);
      return {
        key: index,
        trigger,
        outcome,
        label: outcomes[outcome],
        time,
        ended: historyTime(row.finishedAt) ?? time,
        phase,
        failure,
        duration: syncCount(row.durationMs),
        uploaded: syncCount(row.uploadedBooks) ?? syncCount(row.uploadCount),
        downloaded: syncCount(row.downloadedBooks) ?? syncCount(row.downloadCount),
        bytes: syncCount(row.bytesTransferred),
        omitted: syncCount(row.omittedCount),
        conflicts: syncCount(row.conflictsCount),
        retryAfterSeconds: retryAfter !== undefined && retryAfter <= 86400 ? retryAfter : undefined,
      };
    })
    .sort((a, b) => (b.time ? Date.parse(b.time) : 0) - (a.time ? Date.parse(a.time) : 0))
    .slice(0, HISTORY_LIMIT);
}

const historyTests = (import.meta as ImportMeta & { vitest?: typeof import("vitest") }).vitest;
if (historyTests) {
  const { it, expect } = historyTests;

  it("keeps legacy counts while preferring the durable failure for a shared attempt", () => {
    const rows = mergeSyncHistory(
      [{ id: "a", uploadedBooks: 2, outcome: "partial" }],
      [{ attemptId: "a", outcome: "failed", phase: "read_local", retryable: false }],
    );
    expect(rows.length).toBe(1);
    expect(rows[0]?.uploaded).toBe(2);
    expect(rows[0]?.label).toBe("失败");
    expect(rows[0]?.phase).toBe("读取本机数据");
    expect(rows[0]?.failure?.retryable).toBe(false);
  });

  it("sorts by attempt time and tolerates invalid dates, counts and missing entries", () => {
    const rows = mergeSyncHistory(
      [null, {}, { id: "a", startedAt: "bad", durationMs: -1 }],
      [{ id: "b", startedAt: "2025-01-02", outcome: "failed", errorSummary: "<REDACTED>" }],
    );
    expect(rows.length).toBe(2);
    expect(rows[0]?.failure?.message).toBe("操作未能完成，请稍后重试。");
    expect(rows[1]?.duration).toBe(undefined);
    expect(rows[1]?.time).toBe(null);
  });

  it("does not collapse two distinct durable attempts starting in the same millisecond", () => {
    const startedAt = "2025-01-01T00:00:00Z";
    const rows = mergeSyncHistory(
      [{ id: "legacy", startedAt }],
      [
        { attemptId: "a", startedAt },
        { attemptId: "b", startedAt },
      ],
    );
    expect(rows.length).toBe(3);
  });
}

function formatDuration(durationMs: number) {
  const tenths = Math.round(durationMs / 100);
  if (tenths < 600) return `${(tenths / 10).toFixed(1)} 秒`;
  const seconds = Math.round(durationMs / 1000);
  return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
}

export function SyncErrorNotice({
  message,
  live = false,
}: Readonly<{
  message: string;
  live?: boolean;
}>) {
  const summary = safeCloudSummary(message);
  const safeTerm =
    "(?:Google Drive|OneDrive|WebDAV|SOCKS5h?|HTTPS?|DNS|TLS|SSL|VPN|Wi-Fi|Client ID|PAC|S3|R2)";
  // Only show short reader-facing sentences, never raw service diagnostics, URLs, or credentials.
  const readable =
    !!summary &&
    readerCopy(summary) &&
    !/口令|私钥|密钥内容|解密结果|明文|密文|passphrase|ciphertext/i.test(summary) &&
    summary.length <= 160 &&
    !/https?:\/\/|@|stack|error:|exception|traceback|0x[0-9a-f]+/i.test(summary) &&
    new RegExp(
      `^(?:[\\p{Script=Han}，。！？、：；（）「」《》“”·—\\- ]|${safeTerm}|\\d{1,4}(?= ?[本份项次秒条处毫秒]))+$`,
      "u",
    ).test(summary) &&
    !/调试|联调|开发(?:模式|专用|中)|占位|(?:模拟|演示|假)数据|待接入/.test(summary) &&
    !/零网页|零演示|实色净纸|官方精选|让第一本书|离线写下的随笔|精选书单/.test(summary);

  return (
    <p className="profile-status" data-state="error" role={live ? "alert" : undefined}>
      {readable ? summary : "操作未能完成，请稍后重试。"}
    </p>
  );
}

export function SyncHistoryPanel({
  entries,
  attempts,
  readError = false,
  loading,
  onRefresh,
  onClear,
  busy,
}: Readonly<{
  entries: readonly ByosSyncHistoryEntry[];
  attempts?: readonly unknown[];
  readError?: boolean;
  loading: boolean;
  onRefresh: () => void;
  onClear: () => void;
  busy: boolean;
}>) {
  const [confirm, setConfirm] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const history = mergeSyncHistory(entries, attempts);
  const visible = expanded ? history : history.slice(0, previewCount);

  return (
    <PaperCard className="profile-sync-card p-4">
      <SectionHeading
        title="同步记录"
        action={
          <ActionButton
            appearance="quiet"
            className="min-h-[44px] min-w-[44px]"
            disabled={loading || busy}
            onClick={onRefresh}
          >
            {loading ? <ProgressLabel>正在刷新记录</ProgressLabel> : "刷新记录"}
          </ActionButton>
        }
      />
      <div className="profile-stack">
        {!history.length && !loading && !readError && (
          <p className="profile-hint">还没有同步记录。</p>
        )}
        <ol className="divide-y divide-[var(--border-hair)]" aria-busy={loading}>
          {visible.map((entry) => (
            <li key={entry.key} className="space-y-1 py-3 first:pt-0 last:pb-0">
              <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                <h3>{entry.trigger}</h3>
                <span className="text-[var(--ink-primary)]">
                  {entry.outcome === "error" ? "同步失败" : entry.label}
                </span>
              </div>
              <div className="profile-hint ps-tabular flex flex-wrap gap-x-3">
                {entry.time ? (
                  <time dateTime={entry.time}>{formatTime(entry.time)}</time>
                ) : (
                  "时间未知"
                )}
                {entry.duration != null && <span>用时 {formatDuration(entry.duration)}</span>}
                {entry.phase && <span>阶段 · {entry.phase}</span>}
                {!!entry.retryAfterSeconds && (
                  <span>建议等待 {entry.retryAfterSeconds} 秒后重试</span>
                )}
                {entry.failure?.retryable != null && (
                  <span className="rounded border border-current px-1 text-[12px]">
                    {entry.failure.retryable ? "可重试" : "需先处理"}
                  </span>
                )}
              </div>
              <div className="ps-tabular flex flex-wrap gap-x-3">
                {entry.uploaded != null && <span>上传 {entry.uploaded} 本</span>}
                {entry.downloaded != null && <span>下载 {entry.downloaded} 本</span>}
                {!!entry.bytes && <span>传输 {formatBytes(entry.bytes)}</span>}
                {!!entry.omitted && <span>跳过 {entry.omitted} 项</span>}
                {!!entry.conflicts && <span>冲突 {entry.conflicts} 处</span>}
              </div>
              {entry.failure && <SyncErrorNotice message={entry.failure.message} />}
            </li>
          ))}
        </ol>
        {!!history.length && (
          <div className="border-t border-[var(--border-hair)] pt-3">
            <p className="profile-hint">只清除本机当前云盘的同步记录，不会删除云盘文件与笔记。</p>
            {confirm && (
              <button type="button" className="profile-link mr-4" onClick={() => setConfirm(false)}>
                取消
              </button>
            )}
            <button
              type="button"
              className="profile-link"
              disabled={loading || busy}
              onClick={() => {
                if (confirm) onClear();
                setConfirm(!confirm);
              }}
            >
              {confirm ? "确认清除" : "清除本机同步记录"}
            </button>
          </div>
        )}
        {history.length > previewCount && (
          <ActionButton
            appearance="quiet"
            className="min-h-[44px] min-w-[44px] self-center"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            {expanded ? "收起" : `展开全部（${history.length} 条）`}
          </ActionButton>
        )}
      </div>
    </PaperCard>
  );
}

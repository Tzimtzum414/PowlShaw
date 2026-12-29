import { useState } from "react";
import { ActionButton, PaperCard } from "@/components/primitives";
import type { ByosSyncHistoryEntry } from "@/ports/types";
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
};
const outcomes: Record<ByosSyncHistoryEntry["outcome"], string> = {
  success: "已完成",
  partial: "部分未同步",
  cancelled: "已取消",
  error: "同步失败",
};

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
  const summary = message.trim();
  const safeTerm =
    "(?:Google Drive|OneDrive|WebDAV|SOCKS5h?|HTTPS?|DNS|TLS|SSL|VPN|Wi-Fi|Client ID|PAC|S3|R2)";
  // Only show short reader-facing sentences, never raw service diagnostics, URLs, or credentials.
  const readable =
    readerCopy(summary) &&
    summary.length <= 160 &&
    !/https?:\/\/|@|stack|error:|exception|traceback|0x[0-9a-f]+/i.test(summary) &&
    new RegExp(
      `^(?:[\\p{Script=Han}，。！？、：；（）「」《》·—\\-/ ]|${safeTerm}|\\d{1,4}(?= ?[本份项次秒条处毫秒]))+$`,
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
  loading,
  onRefresh,
  onClear,
  busy,
}: Readonly<{
  entries: readonly ByosSyncHistoryEntry[];
  loading: boolean;
  onRefresh: () => void;
  onClear: () => void;
  busy: boolean;
}>) {
  const [confirm, setConfirm] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const visible = expanded ? entries : entries.slice(0, previewCount);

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
        {!entries.length && !loading && <p className="profile-hint">还没有同步记录。</p>}
        <ol className="divide-y divide-[var(--border-hair)]" aria-busy={loading}>
          {visible.map((entry) => (
            <li key={entry.id} className="space-y-1 py-3 first:pt-0 last:pb-0">
              <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                <h3>{triggers[entry.trigger]}</h3>
                <span
                  className={
                    entry.outcome === "success"
                      ? "text-[var(--zone-salon-ink)]"
                      : entry.outcome === "cancelled"
                        ? "text-[var(--ink-secondary)]"
                        : "text-[var(--accent-vermilion-ink)]"
                  }
                >
                  {outcomes[entry.outcome]}
                </span>
              </div>
              <div className="profile-hint ps-tabular flex flex-wrap gap-x-3">
                <time dateTime={entry.startedAt}>{formatTime(entry.startedAt)}</time>
                <span>用时 {formatDuration(entry.durationMs)}</span>
              </div>
              <div className="ps-tabular flex flex-wrap gap-x-3">
                <span>上传 {entry.uploadedBooks} 本</span>
                <span>下载 {entry.downloadedBooks} 本</span>
                {entry.bytesTransferred > 0 && (
                  <span>传输 {formatBytes(entry.bytesTransferred)}</span>
                )}
                {entry.omittedCount > 0 && <span>跳过 {entry.omittedCount} 项</span>}
                {entry.conflictsCount > 0 && <span>冲突 {entry.conflictsCount} 处</span>}
              </div>
              {entry.errorSummary && <SyncErrorNotice message={entry.errorSummary} />}
            </li>
          ))}
        </ol>
        {!!entries.length && (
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
        {entries.length > previewCount && (
          <ActionButton
            appearance="quiet"
            className="min-h-[44px] min-w-[44px] self-center"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            {expanded ? "收起" : `展开全部（${entries.length} 条）`}
          </ActionButton>
        )}
      </div>
    </PaperCard>
  );
}

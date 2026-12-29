import { ActionButton, PaperCard } from "@/components/primitives";
import type { ByosSyncPhase, ByosSyncProgress } from "@/ports/types";
import { formatBytes } from "./ProfileShared";

const phaseLabels: Record<ByosSyncPhase, string> = {
  preparing: "正在准备同步",
  metadataUpload: "正在上传进度与笔记",
  metadataDownload: "正在拉取云端变动",
  originalsUpload: "正在上传原书文件",
  originalsDownload: "正在下载原书文件",
  auditing: "正在核查云端空间",
  pruning: "正在清理未完成碎片",
  deleting: "正在删除云端原书",
  failed: "同步失败",
  partial: "部分同步未完成",
  completed: "同步已完成",
  cancelled: "已取消同步",
};

export function SyncProgressPanel({
  progress,
  syncing,
  cancelling,
  onCancel,
}: Readonly<{
  progress: ByosSyncProgress | null;
  syncing: boolean;
  cancelling: boolean;
  onCancel?: () => void;
}>) {
  if (!syncing && !progress) return null;

  const phase = progress?.queued ? "正在排队" : phaseLabels[progress?.phase ?? "preparing"];
  const title = progress?.bookTitle?.trim();
  const {
    completedBytes = 0,
    totalBytes = 0,
    completedItems = 0,
    totalItems = 0,
    bytesPerSec = 0,
  } = progress ?? {};
  const byBytes = totalBytes > 0;
  const total = byBytes ? totalBytes : totalItems;
  const completed = byBytes ? completedBytes : completedItems;
  const value = total > 0 ? Math.max(0, Math.min(completed, total)) : undefined;
  const hasReadout = total > 0 || completedBytes > 0 || bytesPerSec > 0;

  return (
    <PaperCard className="profile-sync-card profile-stack p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div role="status" className="min-w-0">
          <h3 className="ps-display-title">{phase}</h3>
          {title && <p className="profile-hint">《{title}》</p>}
        </div>
        {syncing && progress?.cancellable && onCancel && (
          <ActionButton
            appearance="quiet"
            className="min-h-[44px] min-w-[44px]"
            disabled={cancelling}
            onClick={onCancel}
          >
            {cancelling ? "正在取消同步" : "取消同步"}
          </ActionButton>
        )}
      </div>
      <progress
        className="ps-sync-progress w-full"
        aria-label={phase}
        max={total > 0 ? total : undefined}
        value={value}
      />
      {hasReadout && (
        <div className="profile-hint ps-tabular flex flex-wrap items-baseline gap-x-4 gap-y-1">
          {byBytes ? (
            <span>
              {formatBytes(completedBytes)} / {formatBytes(totalBytes)}
            </span>
          ) : totalItems > 0 ? (
            <span>
              {completedItems} / {totalItems} 项
            </span>
          ) : completedBytes > 0 ? (
            <span>已传输 {formatBytes(completedBytes)}</span>
          ) : null}
          {bytesPerSec > 0 && <span>{formatBytes(bytesPerSec)}/s</span>}
          {value !== undefined && (
            <span className="ml-auto text-[var(--ink-primary)]">
              {Math.floor((value * 100) / total)}%
            </span>
          )}
        </div>
      )}
      {syncing && (
        <p className="profile-hint m-0">可关闭此窗口在后台继续同步，切换页面或阅读不会中断传输。</p>
      )}
    </PaperCard>
  );
}

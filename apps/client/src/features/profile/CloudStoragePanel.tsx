import { getClientPort } from "@/ports/client-port";
import type { ByosCloudAudit, ByosQuota } from "@/ports/types";
import { useEffect, useId, useState } from "react";
import { ActionButton, PaperCard } from "@/components/primitives";
import { formatBytes, formatTime, ProgressLabel, SectionHeading } from "./ProfileShared";
import { SyncErrorNotice } from "./SyncHistoryPanel";

export function CloudStoragePanel({
  audit,
  auditing,
  pruning,
  busy,
  error,
  onAudit,
  onPrune,
  onClear,
}: Readonly<{
  audit: ByosCloudAudit | null;
  auditing: boolean;
  pruning: boolean;
  busy: boolean;
  error?: string;
  onAudit: () => void;
  onPrune: () => void;
  onClear: () => void;
}>) {
  const disabled = busy || auditing || pruning;
  const [quota, setQuota] = useState<ByosQuota | null>(null);
  const [failed, setFailed] = useState(false);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let current = true;
    setFailed(false);
    // Read the cached audit first. A brief delay also avoids starting
    // network requests for tabs passed through with the keyboard.
    const timer = window.setTimeout(() => {
      void getClientPort()
        .getByosCloudQuota()
        .then((result) => {
          if (current) setQuota(result);
        })
        .catch(() => {
          if (current) setFailed(true);
        });
    }, 1000);
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [refresh]);

  return (
    <PaperCard className="profile-sync-card p-4">
      <div className="ps-cloud-quota">
        <h3 className="ps-display-title">云盘容量</h3>
        {quota && (
          <>
            <p className="tabular-nums">
              {quota.usedBytes != null
                ? "已用 " + formatBytes(quota.usedBytes)
                : quota.localBytes != null
                  ? "本机原书 " + formatBytes(quota.localBytes)
                  : "未提供已用容量"}
              {quota.totalBytes != null && " / 共 " + formatBytes(quota.totalBytes)}
              {quota.remainingBytes != null && " · 剩余 " + formatBytes(quota.remainingBytes)}
            </p>
            {quota.totalBytes != null && quota.totalBytes > 0 && quota.usedBytes != null && (
              <progress
                className="ps-sync-progress w-full"
                aria-label="云盘已用容量"
                value={quota.usedBytes}
                max={quota.totalBytes}
              />
            )}
            <p className="profile-hint">
              {quota.totalBytes == null ? "云盘未提供总容量 · " : ""}更新于{" "}
              {formatTime(quota.checkedAt)}
            </p>
          </>
        )}
        {failed ? (
          <button className="profile-link" type="button" onClick={() => setRefresh((n) => n + 1)}>
            容量读取失败，重试
          </button>
        ) : (
          !quota && <ProgressLabel>正在读取云盘容量…</ProgressLabel>
        )}
      </div>
      <SectionHeading
        title="云端文件"
        action={
          audit?.auditedAt && (
            <time className="profile-hint ps-tabular" dateTime={audit.auditedAt}>
              上次检查 {formatTime(audit.auditedAt)}
            </time>
          )
        }
      />
      <div className="profile-stack">
        {audit ? (
          <dl className="ps-tabular grid grid-cols-2 gap-x-3 gap-y-4 lg:grid-cols-4">
            <div>
              <dt className="profile-hint">完整云端原书</dt>
              <dd>{audit.completeBookCount} 本</dd>
            </div>
            <div>
              <dt className="profile-hint">预计占用</dt>
              <dd>{formatBytes(audit.estimatedBookBytes)}</dd>
            </div>
            <div>
              <dt className="profile-hint">同步日志段</dt>
              <dd>{audit.journalSegmentCount} 份</dd>
            </div>
            <div>
              <dt className="profile-hint">未完成碎片</dt>
              <dd>
                {audit.orphanBookCount} 处 · {formatBytes(audit.estimatedOrphanBytes)}
              </dd>
            </div>
          </dl>
        ) : (
          <p className="profile-hint">点击下方按钮，核查云盘中的原书占用与未完成分块。</p>
        )}
        {(auditing || pruning) && (
          <p className="profile-hint m-0" role="status">
            核查与清理会在后台继续进行，可随时切回阅读。
          </p>
        )}
        {error && <SyncErrorNotice message={error} live />}
        <div className="flex flex-wrap items-center gap-2">
          <ActionButton
            className="min-h-[44px] min-w-[44px] px-3"
            disabled={disabled}
            onClick={onAudit}
          >
            {auditing ? <ProgressLabel>正在核查云端空间</ProgressLabel> : "检查云端文件"}
          </ActionButton>
          {audit && (
            <button className="profile-link" type="button" disabled={disabled} onClick={onClear}>
              清除上次检查缓存
            </button>
          )}
          {audit && audit.orphanChunkCount > 0 && (
            <PruneControls
              key={disabled ? "busy" : `${audit.auditedAt}-${audit.orphanChunkCount}`}
              disabled={disabled}
              pruning={pruning}
              onPrune={onPrune}
            />
          )}
        </div>
      </div>
    </PaperCard>
  );
}

function PruneControls({
  disabled,
  pruning,
  onPrune,
}: Readonly<{
  disabled: boolean;
  pruning: boolean;
  onPrune: () => void;
}>) {
  const [confirming, setConfirming] = useState(false);
  const warningId = useId();

  if (!confirming) {
    return (
      <ActionButton
        appearance="quiet"
        className="min-h-[44px] min-w-[44px]"
        disabled={disabled}
        onClick={() => setConfirming(true)}
      >
        {pruning ? <ProgressLabel>正在清理未完成碎片</ProgressLabel> : "清理未完成文件"}
      </ActionButton>
    );
  }

  return (
    <div className="flex w-full flex-wrap gap-2 border-t border-[var(--border-hair)] pt-3">
      <p id={warningId} role="status" className="w-full">
        仅清理未传完的残留分块，绝不影响已同步的原书和笔记。
      </p>
      <ActionButton
        className="min-h-[44px] min-w-[44px] px-3"
        aria-describedby={warningId}
        disabled={disabled}
        onClick={() => {
          setConfirming(false);
          onPrune();
        }}
      >
        确认清理
      </ActionButton>
      <ActionButton
        appearance="quiet"
        className="min-h-[44px] min-w-[44px]"
        onClick={() => setConfirming(false)}
      >
        取消
      </ActionButton>
    </div>
  );
}

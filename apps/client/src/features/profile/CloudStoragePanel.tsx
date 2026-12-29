import { useId, useState } from "react";
import { ActionButton, PaperCard } from "@/components/primitives";
import type { ByosCloudAudit } from "@/ports/types";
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
}: Readonly<{
  audit: ByosCloudAudit | null;
  auditing: boolean;
  pruning: boolean;
  busy: boolean;
  error?: string;
  onAudit: () => void;
  onPrune: () => void;
}>) {
  const disabled = busy || auditing || pruning;

  return (
    <PaperCard className="profile-sync-card p-4">
      <SectionHeading
        title="云端空间"
        action={
          audit?.auditedAt && (
            <time className="profile-hint ps-tabular" dateTime={audit.auditedAt}>
              上次核查 {formatTime(audit.auditedAt)}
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
            {auditing ? <ProgressLabel>正在核查云端空间</ProgressLabel> : "核查云端空间"}
          </ActionButton>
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
        {pruning ? <ProgressLabel>正在清理未完成碎片</ProgressLabel> : "清理未完成碎片"}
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

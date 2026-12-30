import { useEffect, useRef, useState } from "react";
import { Icon } from "@/components/primitives";
import type { ByosSyncProgress, LibraryOpProgress } from "@/ports/types";
import type { PrimaryTab } from "./AppShell";

export type CloudSyncFocusTarget = "overview" | "books" | "storage" | "history" | "settings";

export interface BackgroundJobsPillProps {
  readonly activeTab: PrimaryTab;
  readonly readerOpen?: boolean;
  readonly libraryOp: LibraryOpProgress | null;
  readonly ftsPendingBooks: number;
  readonly byosSyncing: boolean;
  readonly byosProgress: ByosSyncProgress | null;
  readonly onGoShelf: () => void;
  readonly onOpenCloudSync: (section?: CloudSyncFocusTarget) => void;
  readonly onCancelLibraryOp: () => void;
  readonly onCancelByosSync: () => void | Promise<void>;
}

const indexDismissKey = "ps.indexNoticeDismissed";
const libraryLabels = {
  scanning: "正在扫描文件夹",
  importing: "正在导入书籍",
  removing: "正在移除书籍",
  done: null,
  cancelled: null,
};

const actionClass =
  "ps-ui-label min-h-[40px] min-w-[40px] [@media(pointer:coarse)]:min-h-[44px] [@media(pointer:coarse)]:min-w-[44px] cursor-pointer rounded-[var(--ps-radius-control)] border-0 bg-transparent px-2.5 text-[13px] text-[var(--ink-secondary)] hover:bg-[var(--bg-whisper)] hover:text-[var(--ink-primary)] disabled:opacity-45";

function cloudLabel(phase: ByosSyncProgress["phase"] | undefined) {
  switch (phase) {
    case "originalsUpload":
      return "正在后台上传原书";
    case "originalsDownload":
      return "正在后台下载原书";
    case "auditing":
      return "正在后台检查云端文件";
    case "pruning":
      return "正在后台清理未完成文件";
    case "preparing":
      return "正在连接云盘";
    default:
      return "正在后台同步云盘";
  }
}

function cloudTargetSection(phase: ByosSyncProgress["phase"] | undefined): CloudSyncFocusTarget {
  if (phase === "auditing" || phase === "pruning") return "storage";
  if (phase === "originalsUpload" || phase === "originalsDownload") return "books";
  return "overview";
}

function isTerminalPhase(phase: string | undefined): boolean {
  return (
    phase === "completed" || phase === "cancelled" || phase === "failed" || phase === "partial"
  );
}

function JobCard({
  label,
  title,
  count,
  completed,
  total,
  cancelling,
  onView,
  onCancel,
  onCollapse,
  onHide,
}: {
  label: string;
  title: string | null | undefined;
  count: string;
  completed: number;
  total: number;
  cancelling?: boolean;
  onView: () => void;
  onCancel: (() => void) | undefined;
  onCollapse: () => void;
  onHide: () => void;
}) {
  return (
    <section aria-label={label} className="px-4 pt-3 pb-2">
      <div className="flex items-center justify-between gap-2 text-[14px]">
        <span className="ps-ui-label min-w-0 truncate font-medium text-[var(--ink-primary)]">
          {cancelling ? "正在停止…" : label}
        </span>
        <div className="flex shrink-0 items-center gap-1">
          {count && (
            <span className="ps-ui-label ps-tabular text-[12.5px] text-[var(--ink-secondary)]">
              {count}
            </span>
          )}
          <button
            type="button"
            aria-label="收起任务浮窗"
            title="收起为迷你胶囊"
            className="flex h-8 w-8 [@media(pointer:coarse)]:min-h-[44px] [@media(pointer:coarse)]:min-w-[44px] cursor-pointer items-center justify-center rounded-[var(--ps-radius-control)] border-0 bg-transparent text-[var(--ink-secondary)] hover:bg-[var(--bg-whisper)]"
            onClick={onCollapse}
          >
            <Icon name="minimize" size={14} />
          </button>
          <button
            type="button"
            aria-label="隐藏任务浮窗（后台静默继续）"
            title="隐藏（后台静默继续）"
            className="flex h-8 w-8 [@media(pointer:coarse)]:min-h-[44px] [@media(pointer:coarse)]:min-w-[44px] cursor-pointer items-center justify-center rounded-[var(--ps-radius-control)] border-0 bg-transparent text-[var(--ink-secondary)] hover:bg-[var(--bg-whisper)]"
            onClick={onHide}
          >
            <Icon name="x" size={15} />
          </button>
        </div>
      </div>
      <div className="ps-op-track mt-2">
        <progress
          className="ps-op-progress w-full"
          aria-label={label}
          value={total > 0 ? completed : undefined}
          max={total > 0 ? total : undefined}
        />
      </div>
      <div className="-mx-1 mt-1 flex items-center gap-1">
        <span className="ps-ui-label min-w-0 flex-1 truncate pl-1 text-[12.5px] text-[var(--ink-secondary)]">
          {title || "离开此页面后仍会在后台继续"}
        </span>
        <button type="button" className={actionClass} onClick={onView}>
          查看
        </button>
        {onCancel && (
          <button
            type="button"
            disabled={cancelling}
            className={`${actionClass} text-[var(--accent-vermilion-ink)]!`}
            onClick={onCancel}
          >
            {cancelling ? "停止中" : "取消"}
          </button>
        )}
      </div>
    </section>
  );
}

/**
 * Three-state background job capsule:
 * - expanded: full progress card with View / Cancel / Collapse / Hide-to-silent
 * - collapsed: compact corner pill (`↑ 正在上传 · 64% · 展开`)
 * - hidden: completely out of view while the task continues silently in background
 */
export function BackgroundJobsPill({
  activeTab,
  readerOpen,
  libraryOp,
  ftsPendingBooks,
  byosSyncing,
  byosProgress,
  onGoShelf,
  onOpenCloudSync,
  onCancelLibraryOp,
  onCancelByosSync,
}: BackgroundJobsPillProps) {
  const [indexDismissed, setIndexDismissed] = useState(() => {
    try {
      return sessionStorage.getItem(indexDismissKey) === "1";
    } catch {
      return false;
    }
  });
  const [mode, setMode] = useState<"expanded" | "collapsed" | "hidden">("expanded");
  const [hiddenJobKey, setHiddenJobKey] = useState<string>("");
  const [cancellingJobKey, setCancellingJobKey] = useState<string | null>(null);
  const cancelTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  const clearCancelTimer = () => {
    if (cancelTimerRef.current !== null) {
      window.clearTimeout(cancelTimerRef.current);
      cancelTimerRef.current = null;
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearCancelTimer();
    };
  }, []);

  const libraryLabel = activeTab !== "shelf" && libraryOp ? libraryLabels[libraryOp.phase] : null;
  const sync = isTerminalPhase(byosProgress?.phase) ? null : byosProgress;
  const showCloud = byosSyncing || !!sync;
  const showIndex = !libraryLabel && !showCloud && ftsPendingBooks > 0 && !indexDismissed;
  const cloudJobKey = showCloud ? `cloud:${sync?.jobId || sync?.phase || "active"}` : "";
  const cancellingCloud = !!cloudJobKey && cancellingJobKey === cloudJobKey;
  const activeJobKey = [libraryLabel ? `lib:${libraryOp?.phase}` : "", cloudJobKey]
    .filter(Boolean)
    .join("|");

  // Reset silent/cancelling state whenever the active cloud job changes or ends.
  useEffect(() => {
    if (!cloudJobKey || (cancellingJobKey && cancellingJobKey !== cloudJobKey)) {
      clearCancelTimer();
      setCancellingJobKey(null);
    }
  }, [cloudJobKey, cancellingJobKey]);

  useEffect(() => {
    if (!activeJobKey) {
      setHiddenJobKey("");
      if (mode === "hidden") setMode("expanded");
    } else if (hiddenJobKey && hiddenJobKey !== activeJobKey) {
      setHiddenJobKey("");
      setMode("expanded");
    }
  }, [activeJobKey, hiddenJobKey, mode]);

  if (readerOpen) return null;
  if (!libraryLabel && !showCloud && !showIndex) return null;
  if ((libraryLabel || showCloud) && mode === "hidden" && hiddenJobKey === activeJobKey) {
    return null;
  }

  const useBytes = sync && sync.totalBytes > 0;
  const completed = useBytes ? sync.completedBytes : (sync?.completedItems ?? 0);
  const total = useBytes ? sync.totalBytes : (sync?.totalItems ?? 0);
  const cloudCount =
    total > 0
      ? `${Math.min(100, Math.floor((completed / total) * 100))}%`
      : sync && sync.bytesPerSec > 0
        ? `${Math.ceil(sync.bytesPerSec / 1024)} KB/s`
        : "";
  const cloudCancellable = sync?.cancellable !== false;

  const hideCurrent = () => {
    setHiddenJobKey(activeJobKey);
    setMode("hidden");
  };

  if ((libraryLabel || showCloud) && mode === "collapsed") {
    const summaryLabel = showCloud
      ? `${cloudLabel(sync?.phase)}${cloudCount ? ` · ${cloudCount}` : ""}`
      : `${libraryLabel} · ${libraryOp?.completed ?? 0}/${libraryOp?.total ?? 0}`;
    return (
      <aside
        aria-label="后台任务胶囊"
        className="fixed right-4 bottom-[calc(var(--ps-bottom-nav-h)+var(--ps-safe-bottom)+10px)] z-40 flex items-center gap-1 rounded-full border border-[var(--border-control)] bg-[var(--bg-sheet)] py-1 pr-1.5 pl-3.5 text-[var(--ink-primary)] shadow-[var(--ps-shadow-float)] sm:right-6 sm:bottom-6"
      >
        <button
          type="button"
          className="ps-ui-label flex min-h-[36px] cursor-pointer items-center gap-2 border-0 bg-transparent p-0 text-[13px] text-[var(--ink-primary)]"
          onClick={() => setMode("expanded")}
        >
          <span className="size-2 rounded-full bg-[var(--accent-vermilion)]" aria-hidden="true" />
          <span className="max-w-[200px] truncate ps-tabular">{summaryLabel}</span>
          <span className="text-[12px] text-[var(--ink-secondary)]">展开</span>
        </button>
        <button
          type="button"
          aria-label="隐藏任务胶囊（后台静默继续）"
          className="flex h-8 w-8 [@media(pointer:coarse)]:min-h-[44px] [@media(pointer:coarse)]:min-w-[44px] cursor-pointer items-center justify-center rounded-full border-0 bg-transparent text-[var(--ink-secondary)] hover:bg-[var(--bg-whisper)]"
          onClick={hideCurrent}
        >
          <Icon name="x" size={14} />
        </button>
      </aside>
    );
  }

  return (
    <aside
      aria-label="后台任务"
      className="fixed inset-x-4 bottom-[calc(var(--ps-bottom-nav-h)+var(--ps-safe-bottom)+10px)] z-40 divide-y divide-[var(--border-hair)] rounded-2xl border border-[var(--border-hair)] bg-[var(--bg-sheet)] text-[var(--ink-primary)] shadow-[var(--ps-shadow-float)] sm:right-6 sm:bottom-6 sm:left-auto sm:w-[368px]"
    >
      {libraryLabel && libraryOp && (
        <JobCard
          label={libraryLabel}
          title={libraryOp.currentTitle}
          count={`${libraryOp.completed} / ${libraryOp.total}`}
          completed={libraryOp.completed}
          total={libraryOp.total}
          onView={onGoShelf}
          onCancel={libraryOp.cancellable ? onCancelLibraryOp : undefined}
          onCollapse={() => setMode("collapsed")}
          onHide={hideCurrent}
        />
      )}
      {showCloud && (
        <JobCard
          label={cloudLabel(sync?.phase)}
          title={sync?.bookTitle || sync?.message}
          count={cloudCount}
          completed={completed}
          total={total}
          cancelling={cancellingCloud}
          onView={() => onOpenCloudSync(cloudTargetSection(sync?.phase))}
          onCancel={
            cloudCancellable
              ? () => {
                  if (cancellingCloud || !cloudJobKey) return;
                  const targetJobKey = cloudJobKey;
                  clearCancelTimer();
                  setCancellingJobKey(targetJobKey);
                  void Promise.resolve(onCancelByosSync()).finally(() => {
                    if (!mountedRef.current) return;
                    // Keep cancelling indicator briefly only for this exact job.
                    clearCancelTimer();
                    cancelTimerRef.current = window.setTimeout(() => {
                      cancelTimerRef.current = null;
                      setCancellingJobKey((current) => (current === targetJobKey ? null : current));
                    }, 1800);
                  });
                }
              : undefined
          }
          onCollapse={() => setMode("collapsed")}
          onHide={hideCurrent}
        />
      )}
      {showIndex && (
        <div className="flex items-center gap-1 pr-1 pl-4 text-[13px] text-[var(--ink-secondary)]">
          <span className="flex-1 py-2.5">正在后台为 {ftsPendingBooks} 本新书建立全文索引</span>
          <button
            type="button"
            aria-label="隐藏索引进度"
            className={`${actionClass} grid place-items-center`}
            onClick={() => {
              setIndexDismissed(true);
              try {
                sessionStorage.setItem(indexDismissKey, "1");
              } catch {
                // In-memory dismissal still works when session storage is unavailable.
              }
            }}
          >
            <Icon name="x" size={16} />
          </button>
        </div>
      )}
    </aside>
  );
}

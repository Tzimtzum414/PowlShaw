import { useCallback, useEffect, useState, type Ref } from "react";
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
  readonly cloudTucked?: boolean;
  readonly onTuckCloud?: () => void;
  readonly libraryTucked?: boolean;
  readonly onTuckLibrary?: () => void;
  readonly ftsSuppressed?: boolean;
  readonly inStack?: boolean;
  readonly viewButtonRef?: Ref<HTMLButtonElement>;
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
  "ps-ui-label min-h-[44px] min-w-[44px] cursor-pointer rounded-[var(--ps-radius-control)] border-0 bg-transparent px-2.5 text-[13px] enabled:hover:bg-[var(--bg-whisper)] disabled:cursor-default";

function cloudLabel(phase: ByosSyncProgress["phase"] | undefined) {
  switch (phase) {
    case "originalsUpload":
      return "正在后台上传原书";
    case "originalsDownload":
      return "正在后台下载原书";
    case "deleting":
      return "正在删除云端原书";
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
  if (phase === "originalsUpload" || phase === "originalsDownload" || phase === "deleting")
    return "books";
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
  viewButtonRef,
  onView,
  onCancel,
  onTuck,
}: {
  label: string;
  title: string | null | undefined;
  count: string;
  completed: number;
  total: number;
  viewButtonRef?: Ref<HTMLButtonElement> | undefined;
  onView: () => void;
  onCancel: (() => void | Promise<void>) | undefined;
  onTuck: () => void;
}) {
  // Cards are keyed by operation. A late reply cannot change the next card.
  const [cancelling, setCancelling] = useState(false);
  const [cancelFailed, setCancelFailed] = useState(false);
  async function cancel() {
    if (!onCancel || cancelling) return;
    setCancelling(true);
    setCancelFailed(false);
    try {
      await onCancel();
    } catch {
      setCancelFailed(true);
    } finally {
      setCancelling(false);
    }
  }

  return (
    <section aria-label={label} className="px-4 pt-3 pb-2">
      <div className="flex flex-wrap items-center justify-between gap-x-2 text-[14px]">
        <span className="ps-ui-label font-medium text-[var(--ink-primary)]">
          {cancelling ? "正在停止…" : label}
        </span>
        {count && (
          <span className="ps-ui-label ps-tabular text-[12.5px] text-[var(--ink-secondary)]">
            {count}
          </span>
        )}
      </div>
      <div className="ps-op-track mt-2">
        <progress
          className="ps-op-progress w-full"
          aria-label={label}
          value={total > 0 ? completed : undefined}
          max={total > 0 ? total : undefined}
        />
      </div>
      {title && (
        <div className="ps-ui-label mt-2 truncate text-[12.5px] text-[var(--ink-secondary)]">
          {title}
        </div>
      )}
      <div className="-mx-2 mt-1 flex flex-wrap items-center gap-x-1">
        <button
          type="button"
          className={`${actionClass} mr-auto text-[var(--ink-secondary)]`}
          onClick={onTuck}
        >
          收起至后台
        </button>
        <button
          type="button"
          ref={viewButtonRef}
          className={`${actionClass} text-[var(--ink-primary)]`}
          onClick={onView}
        >
          查看
        </button>
        {onCancel && (
          <button
            type="button"
            disabled={cancelling}
            className={`${actionClass} text-[var(--accent-vermilion-ink)]`}
            onClick={cancel}
          >
            取消
          </button>
        )}
      </div>
      {cancelFailed && onCancel && <div role="alert">取消失败，请重试</div>}
    </section>
  );
}

// Older callers keep local dismissal for one operation, across phase changes.
function useTuck(key: string | null, controlled?: boolean, onTuck?: () => void) {
  const [local, setLocal] = useState<string | null>(null);
  useEffect(() => {
    if (key !== local) setLocal(null);
  }, [key, local]);
  return {
    tucked: controlled ?? (key !== null && key === local),
    tuck() {
      if (controlled === undefined) setLocal(key);
      onTuck?.();
    },
  };
}

export function BackgroundJobsPill({
  activeTab,
  readerOpen,
  libraryOp,
  ftsPendingBooks,
  byosSyncing,
  byosProgress,
  cloudTucked,
  onTuckCloud,
  libraryTucked,
  onTuckLibrary,
  ftsSuppressed,
  inStack = false,
  viewButtonRef,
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
  const [insideStack, setInsideStack] = useState(false);
  const attach = useCallback((node: HTMLElement | null) => {
    if (node) setInsideStack(!!node.closest(".ps-shell-bottom-stack"));
  }, []);

  const libraryLabel = libraryOp && libraryLabels[libraryOp.phase];
  const libraryKey = libraryLabel ? (libraryOp.opId ?? libraryOp.kind) : null;
  const sync = isTerminalPhase(byosProgress?.phase) ? null : byosProgress;
  const cloudKey = sync?.jobId ?? (byosSyncing && !byosProgress ? "starting" : null);
  const cloud = useTuck(cloudKey, cloudTucked, onTuckCloud);
  const library = useTuck(libraryKey, libraryTucked, onTuckLibrary);
  // Keep the index work immediately following a tucked import quiet, too.
  const [quietIndex, setQuietIndex] = useState(false);
  useEffect(() => {
    if (library.tucked && libraryOp?.kind === "import") setQuietIndex(true);
    else if (!libraryLabel && !ftsPendingBooks) setQuietIndex(false);
  }, [library.tucked, libraryOp?.kind, libraryLabel, ftsPendingBooks]);
  const showLibrary = activeTab !== "shelf" && libraryLabel && !library.tucked;
  const showCloud = cloudKey !== null && !cloud.tucked;
  const showIndex =
    !libraryLabel &&
    cloudKey === null &&
    !(ftsSuppressed ?? quietIndex) &&
    ftsPendingBooks > 0 &&
    !indexDismissed;

  if (readerOpen || (!showLibrary && !showCloud && !showIndex)) return null;

  const useBytes = sync && sync.totalBytes > 0;
  const completed = useBytes ? sync.completedBytes : (sync?.completedItems ?? 0);
  const total = useBytes ? sync.totalBytes : (sync?.totalItems ?? 0);
  const cloudCount =
    total > 0
      ? `${Math.min(100, Math.floor((completed / total) * 100))}%`
      : sync && sync.bytesPerSec > 0
        ? `${Math.ceil(sync.bytesPerSec / 1024)} KB/s`
        : "";

  return (
    <aside
      ref={inStack ? undefined : attach}
      aria-label="后台任务"
      className={`pointer-events-auto min-w-0 shrink-0 divide-y divide-[var(--border-hair)] rounded-2xl border border-[var(--border-hair)] bg-[var(--bg-sheet)] text-[var(--ink-primary)] shadow-[var(--ps-shadow-float)] ${
        inStack || insideStack
          ? "w-full max-w-[368px] self-center sm:self-end"
          : "fixed inset-x-4 bottom-[calc(var(--ps-bottom-nav-h)+var(--ps-safe-bottom)+10px)] z-40 sm:right-6 sm:bottom-6 sm:left-auto sm:w-[368px]"
      }`}
    >
      {showLibrary && libraryOp && (
        <JobCard
          key={`library:${libraryKey}`}
          label={libraryLabel}
          title={libraryOp.currentTitle}
          count={libraryOp.total > 0 ? `${libraryOp.completed} / ${libraryOp.total}` : ""}
          completed={libraryOp.completed}
          total={libraryOp.total}
          onView={onGoShelf}
          onCancel={libraryOp.cancellable ? onCancelLibraryOp : undefined}
          onTuck={library.tuck}
        />
      )}
      {showCloud && (
        <JobCard
          key={`cloud:${cloudKey}`}
          label={sync?.queued ? "正在排队" : cloudLabel(sync?.phase)}
          title={sync?.bookTitle || sync?.message}
          count={cloudCount}
          completed={completed}
          total={total}
          viewButtonRef={viewButtonRef}
          onView={() => onOpenCloudSync(cloudTargetSection(sync?.phase))}
          onCancel={sync?.cancellable ? onCancelByosSync : undefined}
          onTuck={cloud.tuck}
        />
      )}
      {showIndex && (
        <div className="ps-ui-label flex items-center gap-1 pr-1 pl-4 text-[13px] text-[var(--ink-secondary)]">
          <span className="min-w-0 flex-1 py-2.5">
            正在后台为 {ftsPendingBooks} 本新书建立全文索引
          </span>
          <button
            type="button"
            className={`${actionClass} shrink-0`}
            onClick={() => {
              setIndexDismissed(true);
              try {
                sessionStorage.setItem(indexDismissKey, "1");
              } catch {
                // In-memory dismissal still works when session storage is unavailable.
              }
            }}
          >
            收起至后台
          </button>
        </div>
      )}
    </aside>
  );
}

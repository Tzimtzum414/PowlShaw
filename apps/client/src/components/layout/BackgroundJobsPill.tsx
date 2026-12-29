import { useState } from "react";
import { Icon } from "@/components/primitives";
import type { ByosSyncProgress, LibraryOpProgress } from "@/ports/types";
import type { PrimaryTab } from "./AppShell";

export interface BackgroundJobsPillProps {
  readonly activeTab: PrimaryTab;
  readonly readerOpen?: boolean;
  readonly libraryOp: LibraryOpProgress | null;
  readonly ftsPendingBooks: number;
  readonly byosSyncing: boolean;
  readonly byosProgress: ByosSyncProgress | null;
  readonly onGoShelf: () => void;
  readonly onOpenCloudSync: () => void;
  readonly onCancelLibraryOp: () => void;
  readonly onCancelByosSync: () => void;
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
  "min-h-[44px] min-w-[44px] cursor-pointer rounded-full border-0 bg-transparent px-2 text-[13px] hover:bg-[var(--bg-page)]";

function cloudLabel(phase: ByosSyncProgress["phase"] | undefined) {
  switch (phase) {
    case "originalsUpload":
      return "正在后台上传原书";
    case "originalsDownload":
      return "正在后台下载原书";
    case "auditing":
      return "正在后台核查云端空间";
    case "pruning":
      return "正在后台清理云端";
    default:
      return "正在后台同步云盘";
  }
}

function JobCard({
  label,
  title,
  count,
  completed,
  total,
  onView,
  onCancel,
}: {
  label: string;
  title: string | null | undefined;
  count: string;
  completed: number;
  total: number;
  onView: () => void;
  onCancel: (() => void) | undefined;
}) {
  return (
    <section aria-label={label} className="px-4 pt-3">
      <div className="flex items-center justify-between gap-2 text-[14px]">
        <span className="font-medium">{label}</span>
        <span className="ps-tabular text-[var(--ink-secondary)]">{count}</span>
      </div>
      <div className="ps-op-track mt-2">
        <progress
          className="ps-op-progress w-full"
          aria-label={label}
          value={total > 0 ? completed : undefined}
          max={total > 0 ? total : undefined}
        />
      </div>
      <div className="-mr-2 flex items-center gap-1 text-[var(--ink-secondary)]">
        <span className="min-w-0 flex-1 truncate text-[13px]">{title}</span>
        <button type="button" className={actionClass} onClick={onView}>
          查看
        </button>
        {onCancel && (
          <button type="button" className={actionClass} onClick={onCancel}>
            取消
          </button>
        )}
      </div>
    </section>
  );
}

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
  if (readerOpen) return null;

  const libraryLabel = activeTab !== "shelf" && libraryOp ? libraryLabels[libraryOp.phase] : null;
  const sync =
    byosProgress?.phase === "completed" || byosProgress?.phase === "cancelled"
      ? null
      : byosProgress;
  const showCloud = byosSyncing || !!sync;
  const showIndex = !libraryLabel && !showCloud && ftsPendingBooks > 0 && !indexDismissed;
  if (!libraryLabel && !showCloud && !showIndex) return null;

  const useBytes = sync && sync.totalBytes > 0;
  const completed = useBytes ? sync.completedBytes : (sync?.completedItems ?? 0);
  const total = useBytes ? sync.totalBytes : (sync?.totalItems ?? 0);
  const cloudCount =
    total > 0
      ? `${Math.min(100, Math.floor((completed / total) * 100))}%`
      : sync && sync.bytesPerSec > 0
        ? `${Math.ceil(sync.bytesPerSec / 1024)} 千字节/秒`
        : "";

  return (
    <aside
      aria-label="后台任务"
      className="fixed inset-x-4 bottom-[calc(var(--ps-bottom-nav-h)+var(--ps-safe-bottom)+10px)] z-40 divide-y divide-[var(--border-hair)] rounded-2xl border border-[var(--border-hair)] bg-[var(--bg-sheet)] text-[var(--ink-primary)] shadow-[var(--ps-shadow-float)] sm:right-6 sm:bottom-6 sm:left-auto sm:w-[360px]"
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
        />
      )}
      {showCloud && (
        <JobCard
          label={cloudLabel(sync?.phase)}
          title={sync?.bookTitle}
          count={cloudCount}
          completed={completed}
          total={total}
          onView={onOpenCloudSync}
          onCancel={onCancelByosSync}
        />
      )}
      {showIndex && (
        <div className="flex items-center gap-1 pr-1 pl-4 text-[13px] text-[var(--ink-secondary)]">
          <span className="flex-1">正在后台为 {ftsPendingBooks} 本新书建立全文索引</span>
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

import { useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { isTauriRuntime } from "@/ports/client-port";
import type { LibraryOpProgress } from "@/ports/types";

const overlayButton =
  "ps-ui-label min-h-[44px] min-w-[44px] shrink-0 cursor-pointer rounded-[var(--ps-radius-control)] border-0 bg-transparent px-2 text-[13px] text-[var(--ink-primary)] enabled:hover:bg-[var(--bg-whisper)] disabled:cursor-default disabled:text-[var(--ink-secondary)]";

function operationLabel({ phase, completed, total }: LibraryOpProgress) {
  const count = total > 0 ? `${completed} / ${total}` : completed;
  switch (phase) {
    case "scanning":
      return `正在扫描文件夹…（已发现 ${completed} 本）`;
    case "importing":
      return `正在导入 ${count} 本`;
    case "removing":
      return `正在移除 ${count} 本…`;
    case "cancelled":
      return `已取消，已处理 ${completed} 本`;
    case "done":
      return `已完成，共处理 ${completed} 本`;
  }
}

function CancelOperation({ onCancel }: Readonly<{ onCancel: () => void }>) {
  const requested = useRef(false);
  const [cancelling, setCancelling] = useState(false);
  const [failed, setFailed] = useState(false);

  async function cancel() {
    if (requested.current) return;
    requested.current = true;
    setCancelling(true);
    setFailed(false);
    try {
      // A successful request stays disabled until the operation finishes or is replaced.
      await onCancel();
    } catch {
      requested.current = false;
      setCancelling(false);
      setFailed(true);
    }
  }

  return (
    <div className="max-w-[45%] shrink-0 text-center [overflow-wrap:anywhere]">
      <button
        type="button"
        className={overlayButton}
        aria-live="polite"
        disabled={cancelling}
        onClick={cancel}
      >
        {cancelling ? "正在取消…" : "取消"}
      </button>
      {failed && <div role="alert">取消失败，请重试</div>}
    </div>
  );
}

function DropReport({ notice, onDismiss }: Readonly<{ notice: string; onDismiss: () => void }>) {
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();
  const [summary, ...details] = notice.trim().split(/\r\n?|\n/);
  const collapsible = details.length > 2;
  return (
    <div className="ps-ui-label min-w-0 text-[13px] text-[var(--ink-primary)] [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center gap-x-1">
        <span role="status" className="min-w-[8ch] flex-1 font-medium [overflow-wrap:anywhere]">
          {summary}
        </span>
        {collapsible && (
          <button
            type="button"
            className={overlayButton}
            aria-controls={detailsId}
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            {expanded ? "收起详情" : "查看详情"}
          </button>
        )}
        <button type="button" className={overlayButton} onClick={onDismiss}>
          关闭
        </button>
      </div>
      {details.length > 0 && (
        <div
          id={detailsId}
          hidden={collapsible && !expanded}
          tabIndex={0}
          role="region"
          aria-label="处理详情"
          className="max-h-[30dvh] overflow-y-auto overscroll-contain pb-2 leading-relaxed whitespace-pre-line text-[var(--ink-secondary)] [overflow-wrap:anywhere]"
        >
          {details.join("\n")}
        </div>
      )}
    </div>
  );
}

export function BookshelfDropOverlay({
  isDraggingFiles,
  importingNote,
  dropNotice,
  opProgress,
  onCancelOp,
  onDismiss,
  reportContainer,
}: Readonly<{
  isDraggingFiles: boolean;
  importingNote: string | null;
  dropNotice: string | null;
  opProgress?: LibraryOpProgress | null;
  onCancelOp?: () => void;
  onDismiss: () => void;
  reportContainer?: HTMLElement | null;
}>) {
  const label = opProgress ? operationLabel(opProgress) : importingNote;
  const active = opProgress?.phase !== "done" && opProgress?.phase !== "cancelled";
  const determinate = opProgress && opProgress.phase !== "scanning" && opProgress.total > 0;
  const report =
    label || dropNotice ? (
      <div
        className={`max-w-[460px] rounded-[5px] border border-[var(--border-hair)] bg-[var(--bg-sheet)] px-4 py-1 shadow-[var(--ps-shadow-float)] ${
          reportContainer
            ? "pointer-events-auto w-full min-w-0 shrink-0 mx-auto sm:mr-0"
            : "fixed inset-x-4 bottom-[calc(var(--ps-bottom-nav-h)+var(--ps-safe-bottom)+10px)] z-50 mx-auto max-h-[min(65dvh,var(--ps-overlay-available))] overflow-y-auto overscroll-contain sm:bottom-[calc(var(--ps-safe-bottom)+1.25rem)]"
        }`}
      >
        {label && (
          <div className="ps-ui-label flex min-h-[44px] items-center gap-3 py-2 text-[13px] text-[var(--ink-primary)]">
            <div className="grid min-w-0 flex-1 grid-cols-1 gap-1.5">
              <span
                role="status"
                aria-live="polite"
                aria-atomic="true"
                className="ps-tabular [overflow-wrap:anywhere]"
              >
                {label}
              </span>
              {active && opProgress?.currentTitle && (
                <span
                  className="min-w-0 truncate text-[var(--ink-secondary)]"
                  title={opProgress.currentTitle}
                >
                  {opProgress.currentTitle}
                </span>
              )}
              {active && (
                <div className="ps-op-track">
                  <progress
                    aria-label={label}
                    className="ps-op-progress"
                    {...(determinate && { value: opProgress.completed, max: opProgress.total })}
                  />
                </div>
              )}
            </div>
            {active && opProgress?.cancellable && onCancelOp && (
              <CancelOperation key={opProgress.opId ?? opProgress.kind} onCancel={onCancelOp} />
            )}
          </div>
        )}
        {dropNotice && <DropReport key={dropNotice} notice={dropNotice} onDismiss={onDismiss} />}
      </div>
    ) : null;

  return (
    <>
      {isDraggingFiles ? (
        <div className="pointer-events-none fixed inset-0 z-50 flex flex-col items-center justify-center bg-[var(--bg-page)]/95 px-6 text-center">
          <p className="ps-display-title mt-0 mb-1 text-[24px] text-[var(--ink-primary)]">
            松开文件即可导入
          </p>
          <p className="ps-ui-label m-0 max-w-[42ch] text-[13px] text-[var(--ink-secondary)]">
            {isTauriRuntime()
              ? "支持 EPUB、TXT、MD、CBZ、ZIP、MOBI 和 AZW3。文件将复制到本机。"
              : "浏览器支持 TXT 和 Markdown。"}
          </p>
        </div>
      ) : null}
      {report && reportContainer ? createPortal(report, reportContainer) : report}
    </>
  );
}

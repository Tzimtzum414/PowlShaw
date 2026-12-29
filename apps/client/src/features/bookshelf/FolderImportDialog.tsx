import { useId, useLayoutEffect, useRef, useState } from "react";
import { WarmDialog, WarmSwitch } from "@/components/primitives";
import type { FolderCommitOptions, FolderScanPreview, StorageMode } from "@/ports/types";
import { importFailureMessage } from "./bookshelf-import";

export interface FolderImportDialogProps {
  readonly preview: FolderScanPreview | null;
  readonly busy?: boolean;
  readonly onClose: () => void;
  readonly onConfirm: (options: FolderCommitOptions) => void | Promise<void>;
}

function ScanSummary({ preview }: { readonly preview: FolderScanPreview }) {
  const { totalFound, newCount, alreadyImportedCount, skippedCount, truncated, subfolders } =
    preview;
  return (
    <div className="grid min-w-0 gap-2">
      <p className="m-0 text-[15px] font-medium">发现 {totalFound} 本支持格式的电子书</p>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-[13px] text-[var(--ink-secondary)]">
        <span className="font-medium text-[var(--ink-primary)]">可新导入 {newCount} 本</span>
        <span>书架已有 {alreadyImportedCount} 本</span>
        {skippedCount > 0 && <span>跳过 {skippedCount} 个无法读取项</span>}
        {truncated && <span>已达单次扫描上限 5,000 本</span>}
      </div>
      {subfolders.length > 0 && (
        <ul
          aria-label="一级子文件夹"
          className="m-0 flex list-none flex-wrap gap-1.5 p-0 text-[12px] text-[var(--ink-secondary)]"
        >
          {subfolders.slice(0, 8).map(({ name, count }) => (
            <li
              key={name}
              className="flex min-w-0 max-w-full gap-1 rounded-[var(--ps-radius-control)] bg-[var(--bg-whisper)] px-2 py-1"
            >
              <span className="truncate" title={name}>
                {name}
              </span>
              <span className="shrink-0">· {count} 本</span>
            </li>
          ))}
          {subfolders.length > 8 && <li className="py-1">等共 {subfolders.length} 个子文件夹</li>}
        </ul>
      )}
    </div>
  );
}

const storageOptions = [
  { mode: "link", label: "关联原文件（推荐）", hint: "不复制大文件，导入更快、节省空间" },
  { mode: "copy", label: "复制到本机书库", hint: "独立保存副本，原文件移动后仍可阅读" },
] as const;

export function FolderImportDialog({ preview, ...props }: FolderImportDialogProps) {
  if (!preview) return null;
  return <FolderImportForm key={preview.scanId} preview={preview} {...props} />;
}

function FolderImportForm({
  preview,
  busy: parentBusy = false,
  onClose,
  onConfirm,
}: FolderImportDialogProps & { readonly preview: FolderScanPreview }) {
  const name = useId();
  const titleId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const [mode, setMode] = useState<StorageMode>("link");
  const [groupBySubfolder, setGroupBySubfolder] = useState(false);
  const [watchFolder, setWatchFolder] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const busy = parentBusy || submitting;
  const canGroup = preview.subfolders.length > 0;
  const canWatch = preview.canWatch && mode === "link";
  const empty = preview.newCount === 0;
  const title = preview.rootName.trim() || "导入文件夹";

  // WarmDialog supplies aria-label, but the empty view renders its own heading.
  useLayoutEffect(() => {
    const dialog = heading.current?.closest("dialog");
    if (!dialog) return;
    dialog.setAttribute("aria-labelledby", titleId);
    return () => dialog.removeAttribute("aria-labelledby");
  }, [empty, titleId]);

  useLayoutEffect(() => cancel.current?.focus(), []);

  async function confirm() {
    if (busy || empty) return;
    setSubmitting(true);
    setError("");
    try {
      await onConfirm({
        mode,
        groupBySubfolder: canGroup && groupBySubfolder,
        watchFolder: canWatch && watchFolder,
      });
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      setError(importFailureMessage(message));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <WarmDialog
      open
      title={title}
      subtitle={preview.rootPath}
      hideHeader={empty}
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      <div
        aria-busy={busy}
        className="ps-ui-label grid min-w-0 grid-cols-1 gap-4 text-[14px] leading-relaxed text-[var(--ink-primary)]"
      >
        {empty && (
          <div className="min-w-0">
            <h2
              id={titleId}
              ref={heading}
              className="ps-display-title m-0 text-[20px] leading-snug [overflow-wrap:anywhere]"
            >
              {title}
            </h2>
            <p className="mt-1 mb-0 line-clamp-2 text-[13px] text-[var(--ink-secondary)] [overflow-wrap:anywhere]">
              {preview.rootPath}
            </p>
          </div>
        )}
        <ScanSummary preview={preview} />
        {empty ? (
          <p className="m-0 bg-[var(--bg-whisper)] p-3">该文件夹中没有需要新导入的电子书</p>
        ) : (
          <>
            <fieldset
              aria-label="存储方式"
              disabled={busy}
              className="m-0 grid min-w-0 gap-2 border-0 p-0"
            >
              {storageOptions.map((option) => (
                <label key={option.mode} className="ps-library-choice min-h-[44px] min-w-[44px]">
                  <input
                    type="radio"
                    name={name}
                    value={option.mode}
                    checked={mode === option.mode}
                    onChange={() => {
                      setMode(option.mode);
                      setWatchFolder(false);
                    }}
                  />
                  <span>
                    {option.label}
                    <span className="ps-library-hint">{option.hint}</span>
                  </span>
                </label>
              ))}
            </fieldset>
            {canGroup && (
              <WarmSwitch
                label="按一级子文件夹自动分组"
                description="自动创建同名书架分组，并将子文件夹内的书籍归入对应分组"
                checked={groupBySubfolder}
                onCheckedChange={setGroupBySubfolder}
                disabled={busy}
              />
            )}
            {canWatch && (
              <WarmSwitch
                label="持续关注此文件夹"
                description="下次回到应用时自动发现新增电子书"
                checked={watchFolder}
                onCheckedChange={setWatchFolder}
                disabled={busy}
              />
            )}
          </>
        )}
        {error && <div role="alert">{error}</div>}
        <div className="ps-library-footer">
          <button
            ref={cancel}
            autoFocus
            type="button"
            className="ps-cta ps-cta--compact ps-cta--quiet min-h-[44px] min-w-[44px]"
            disabled={busy}
            onClick={onClose}
          >
            {empty ? "关闭" : "取消"}
          </button>
          {!empty && (
            <button
              type="button"
              className="ps-cta ps-cta--compact min-h-[44px] min-w-[44px]"
              disabled={busy}
              onClick={confirm}
            >
              开始导入（{preview.newCount} 本）
            </button>
          )}
        </div>
      </div>
    </WarmDialog>
  );
}

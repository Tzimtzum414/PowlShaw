import { useId, useLayoutEffect, useRef, useState } from "react";
import { Icon, WarmDialog } from "@/components/primitives";
import type { BookRemoveMode, ShelfBook } from "@/ports/types";

export interface BookRemoveConfirmPlan {
  readonly mode: BookRemoveMode;
  readonly deleteDiskFile: boolean;
  readonly deleteCloudCopy: boolean;
  readonly purgeReadingData?: boolean;
  readonly withdrawCoReadingBookId?: string;
  readonly clearOfflineAfterWithdraw?: boolean;
}

export interface BookRemoveDialogProps {
  readonly open: boolean;
  readonly books: readonly ShelfBook[];
  readonly byosConnected: boolean;
  /** Deprecated here: initiator withdrawal now lives in Co-reading management. */
  readonly canWithdrawCoReading?: boolean;
  readonly busy?: boolean;
  readonly onClose: () => void;
  readonly onConfirm: (plan: BookRemoveConfirmPlan) => void | Promise<void>;
}

function formatSize(bytes?: number): string {
  if (!bytes || bytes <= 0) return "";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function OptionCard({
  name,
  checked,
  onChange,
  title,
  description,
  badge,
  tone = "normal",
}: Readonly<{
  name?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  title: string;
  description: string;
  badge?: string;
  tone?: "normal" | "danger";
}>) {
  return (
    <label
      className="flex min-h-[54px] min-w-[44px] cursor-pointer items-start gap-3 rounded-[var(--ps-radius-control)] border px-3.5 py-3 transition-colors"
      style={{
        borderColor: checked
          ? tone === "danger"
            ? "var(--accent-vermilion)"
            : "var(--border-control)"
          : "var(--border-hair)",
        backgroundColor: checked ? "var(--bg-whisper)" : "transparent",
      }}
    >
      <input
        type={name ? "radio" : "checkbox"}
        name={name}
        checked={checked}
        onChange={(event) => onChange(event.currentTarget.checked)}
        className="mt-1 shrink-0"
      />
      <span className="min-w-0 flex-1 space-y-0.5">
        <span className="flex flex-wrap items-center gap-2">
          <span
            className="ps-ui-label text-[14px] font-medium"
            style={{
              color:
                tone === "danger" && checked ? "var(--accent-vermilion-ink)" : "var(--ink-primary)",
            }}
          >
            {title}
          </span>
          {badge && (
            <span className="ps-ui-label rounded-[4px] border border-[var(--border-hair)] bg-[var(--bg-sheet)] px-1.5 py-0.5 text-[11px] text-[var(--ink-secondary)]">
              {badge}
            </span>
          )}
        </span>
        <span className="ps-ui-label block text-[12.5px] leading-relaxed text-[var(--ink-secondary)]">
          {description}
        </span>
      </span>
    </label>
  );
}

export function BookRemoveDialog(props: BookRemoveDialogProps) {
  const first = props.books[0];
  if (!props.open || !first) return null;
  const selection = props.books.map((book) => [
    book.id,
    book.origin,
    book.storageMode,
    book.localFileReleased,
    book.coReadingBookId,
  ]);
  return (
    <RemovalForm key={JSON.stringify([selection, props.byosConnected])} {...props} first={first} />
  );
}

function RemovalForm({
  books,
  first,
  byosConnected,
  busy: parentBusy = false,
  onClose,
  onConfirm,
}: BookRemoveDialogProps & { readonly first: ShelfBook }) {
  const radioName = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);

  let shared = 0;
  let links = 0;
  let remainingCopies = 0;
  let totalLocalBytes = 0;
  for (const book of books) {
    if (book.origin === "coreading") {
      shared++;
    } else if (book.storageMode === "link") {
      links++;
    } else if (!book.localFileReleased) {
      remainingCopies++;
      totalLocalBytes += (book as { fileSizeBytes?: number }).fileSizeBytes ?? 0;
    }
  }
  const copies = books.length - shared - links;
  const batch = books.length > 1;
  const onlyShared = shared === books.length;
  const onlyCopies = copies === books.length;
  const canRelease = onlyCopies && remainingCopies > 0;
  // Only default to "仅删除本机文件" when this specific selection is confirmed stored in cloud
  // (never risk deleting the sole local copy of an unuploaded or excluded book!).
  const allCloudConfirmed =
    byosConnected &&
    books.every(
      (book) =>
        book.origin !== "coreading" &&
        (
          book as {
            cloudAvailable?: boolean;
            remoteStored?: boolean;
            cloudDeleted?: boolean;
            deletePending?: boolean;
          }
        ).cloudAvailable === true &&
        !(book as { cloudDeleted?: boolean }).cloudDeleted &&
        !(book as { deletePending?: boolean }).deletePending,
    );
  const [releasing, setReleasing] = useState(allCloudConfirmed && canRelease);
  const [deleteDiskFile, setDeleteDiskFile] = useState(false);
  const [deleteCloudCopy, setDeleteCloudCopy] = useState(false);
  const [purgeReadingData, setPurgeReadingData] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [error, setError] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const busy = parentBusy || submitting;
  const sizeLabel = formatSize(totalLocalBytes);

  const title = batch
    ? `管理所选的 ${books.length} 本书`
    : onlyShared
      ? `清除《${first.title.trim() || "共读书目"}》离线内容`
      : first.title.trim()
        ? `移出《${first.title}》`
        : "移出书籍";

  const primaryActionLabel = onlyShared
    ? "清除离线内容"
    : releasing
      ? "仅删除本机文件"
      : deleteDiskFile
        ? "移出并删除原文件"
        : deleteCloudCopy
          ? "移出并删除云端原书"
          : "确认移出书架";

  useLayoutEffect(() => cancelRef.current?.focus(), []);

  async function confirm() {
    if (busy) return;
    setSubmitting(true);
    setError(false);
    try {
      await onConfirm({
        mode: releasing ? "release_copy" : deleteDiskFile ? "delete_with_file" : "remove_entry",
        deleteDiskFile: !releasing && deleteDiskFile,
        deleteCloudCopy: !releasing && deleteCloudCopy,
        purgeReadingData: !releasing && purgeReadingData,
      });
      if (cancelRef.current) onClose();
    } catch {
      setError(true);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <WarmDialog
      open
      hideHeader
      title={title}
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      <div className="mb-3 flex min-w-0 items-start gap-3 border-b border-[var(--border-hair)] pb-3">
        <div className="min-w-0 flex-1 py-1">
          <h2 className="ps-display-title m-0 text-[19px] leading-snug text-[var(--ink-primary)] [overflow-wrap:anywhere]">
            {title}
          </h2>
          {sizeLabel && !onlyShared && (
            <p className="ps-ui-label ps-tabular m-0 mt-1 text-[12px] text-[var(--ink-muted)]">
              本机已占 {sizeLabel}
              {byosConnected ? " · 已连接云同步" : " · 仅存于本机"}
            </p>
          )}
        </div>
        <button
          type="button"
          aria-label="关闭"
          disabled={busy}
          onClick={onClose}
          className="flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center rounded-[var(--ps-radius-control)] border-0 bg-transparent text-[var(--ink-secondary)] enabled:hover:bg-[var(--bg-whisper)]"
        >
          <Icon name="x" size={18} />
        </button>
      </div>

      <fieldset
        disabled={busy}
        aria-busy={busy}
        aria-label={title}
        className="m-0 grid min-w-0 grid-cols-1 gap-3 border-0 p-0"
      >
        {onlyShared ? (
          <div className="space-y-2 rounded-[var(--ps-radius-control)] border border-[var(--border-hair)] bg-[var(--bg-whisper)]/45 p-3.5">
            <p className="ps-ui-label m-0 text-[14px] leading-relaxed text-[var(--ink-primary)]">
              将删除这台设备上缓存的正文与插图以释放空间。
            </p>
            <ul className="ps-ui-label m-0 list-disc space-y-1 pl-5 text-[12.5px] text-[var(--ink-secondary)]">
              <li>保留你的共读报名、阅读进度、个人笔记与云端批注</li>
              <li>随时可在共读室重新下载整本书离线阅读</li>
              <li>如需撤下自己发起的共读书目，请前往共读详情页的「管理书目」</li>
            </ul>
          </div>
        ) : (
          <>
            {batch && (
              <div className="rounded-[var(--ps-radius-control)] border border-[var(--border-hair)] bg-[var(--bg-whisper)]/40 px-3.5 py-2.5">
                <p className="ps-ui-label m-0 text-[12.5px] text-[var(--ink-secondary)]">
                  {[
                    copies > 0 && `本机副本 ${copies} 本`,
                    links > 0 && `关联原文件 ${links} 本`,
                    shared > 0 && `共读书目 ${shared} 本（仅清离线缓存，不退报名）`,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </p>
              </div>
            )}

            {canRelease && (
              <OptionCard
                name={radioName}
                checked={releasing}
                onChange={() => {
                  setReleasing(true);
                  setDeleteCloudCopy(false);
                  setPurgeReadingData(false);
                }}
                title="仅删除本机文件"
                {...(allCloudConfirmed ? { badge: "推荐" } : {})}
                description={
                  allCloudConfirmed
                    ? "释放本机空间，保留书架条目、阅读进度、书签、划线与笔记；云盘原书不受影响，需要时可随时重新下载。"
                    : "释放本机空间，保留书架条目、阅读进度、书签、划线与笔记；若尚未备份到云盘，需重新导入原文件才能继续阅读。"
                }
              />
            )}

            <OptionCard
              {...(canRelease ? { name: radioName } : {})}
              checked={!releasing}
              onChange={() => setReleasing(false)}
              title="从书架移出"
              description={
                links > 0 && copies === 0
                  ? "移出书架条目，设备上的原文件保持不动。你的划线、笔记、书签与阅读进度都会完整保留，重新导入同一本书时自动恢复。"
                  : byosConnected
                    ? "移出书架并删除本机副本（同步后其他设备也会移出书架）。你的划线、笔记、书签与阅读进度完整保留，重新导入可自动恢复。"
                    : "移出书架并删除本机副本。你的划线、笔记、书签与阅读进度完整保留，重新导入同一本书时自动恢复。"
              }
            />

            {!releasing && links > 0 && (
              <OptionCard
                checked={deleteDiskFile}
                onChange={setDeleteDiskFile}
                tone="danger"
                title={batch ? `同时删除这 ${links} 本书的设备原文件` : "同时删除设备上的原文件"}
                description="默认不勾选。勾选后会尝试将原文件移入回收站或直接删除；若系统未授权删除，将仅移出书架并提示。"
              />
            )}

            {!releasing && byosConnected && (
              <OptionCard
                checked={deleteCloudCopy}
                onChange={setDeleteCloudCopy}
                tone="danger"
                title={batch ? "同时删除云盘中的原书副本" : "同时删除云盘中的原书副本"}
                description="默认不勾选，云盘备份的原书不会受影响。勾选后会立即记录云端删除任务并在后台执行。"
              />
            )}

            {!releasing && (
              <div className="border-t border-[var(--border-hair)] pt-2">
                <button
                  type="button"
                  aria-expanded={showAdvanced}
                  onClick={() => setShowAdvanced((v) => !v)}
                  className="ps-ui-label inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center gap-1 border-0 bg-transparent p-0 text-[12.5px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                >
                  <Icon name={showAdvanced ? "chevron-down" : "chevron-right"} size={14} />
                  更多清除选项
                </button>
                {showAdvanced && (
                  <div className="mt-2">
                    <OptionCard
                      checked={purgeReadingData}
                      onChange={setPurgeReadingData}
                      tone="danger"
                      title="同时彻底清除本书的划线、笔记、书签与进度"
                      description="危险操作：清除后无法恢复，也不会在「全部笔记」中保留。"
                    />
                  </div>
                )}
              </div>
            )}
          </>
        )}

        {error && (
          <p
            role="alert"
            className="ps-ui-label m-0 text-[13px] text-[var(--accent-vermilion-ink)]"
          >
            操作未完成，请稍后重试。
          </p>
        )}

        <div className="ps-library-footer pt-1">
          <button
            ref={cancelRef}
            autoFocus
            type="button"
            className="ps-cta ps-cta--compact min-h-[44px] min-w-[44px]"
            onClick={onClose}
          >
            取消
          </button>
          <button
            type="button"
            disabled={busy}
            className="ps-ui-label min-h-[44px] min-w-[44px] cursor-pointer rounded-[var(--ps-radius-control)] border-0 bg-transparent px-3 text-[14px] font-medium text-[var(--accent-vermilion-ink)] enabled:hover:bg-[var(--bg-whisper)]"
            onClick={confirm}
          >
            {busy ? "处理中…" : primaryActionLabel}
          </button>
        </div>
      </fieldset>
    </WarmDialog>
  );
}

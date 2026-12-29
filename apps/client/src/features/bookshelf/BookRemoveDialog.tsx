import { useId, useLayoutEffect, useRef, useState } from "react";
import { Icon, WarmDialog } from "@/components/primitives";
import type { BookRemoveMode, ShelfBook } from "@/ports/types";

export interface BookRemoveConfirmPlan {
  readonly mode: BookRemoveMode;
  readonly deleteDiskFile: boolean;
  readonly deleteCloudCopy: boolean;
  readonly withdrawCoReadingBookId?: string;
  readonly clearOfflineAfterWithdraw?: boolean;
}

export interface BookRemoveDialogProps {
  readonly open: boolean;
  readonly books: readonly ShelfBook[];
  readonly byosConnected: boolean;
  readonly canWithdrawCoReading?: boolean;
  readonly busy?: boolean;
  readonly onClose: () => void;
  readonly onConfirm: (plan: BookRemoveConfirmPlan) => void | Promise<void>;
}

function Choice({
  name,
  checked,
  onChange,
  label,
  description,
}: Readonly<{
  name?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  description?: string;
}>) {
  return (
    <label className="ps-library-choice min-h-[44px] min-w-[44px]">
      <input
        type={name ? "radio" : "checkbox"}
        name={name}
        checked={checked}
        onChange={(event) => onChange(event.currentTarget.checked)}
      />
      <span>
        {label}
        {description && <span className="ps-library-hint">{description}</span>}
      </span>
    </label>
  );
}

function CoReadingChoices({
  canWithdraw,
  withdrawing,
  onWithdraw,
  clearOffline,
  onClearOffline,
}: Readonly<{
  canWithdraw: boolean;
  withdrawing: boolean;
  onWithdraw: (withdraw: boolean) => void;
  clearOffline: boolean;
  onClearOffline: (clear: boolean) => void;
}>) {
  const name = useId();
  const label = "清除本机离线内容";
  const description =
    "仅删除本机缓存的正文与插图以释放空间，不退出共读报名，不删除个人笔记与云端批注。随时可在共读室重新下载。";
  if (!canWithdraw) {
    return (
      <div>
        {label}
        <p className="ps-library-hint">{description}</p>
      </div>
    );
  }
  return (
    <>
      <Choice
        name={name}
        label={label}
        description={description}
        checked={!withdrawing}
        onChange={() => onWithdraw(false)}
      />
      <div className="border-t border-[var(--border-hair)] pt-3">
        <Choice
          name={name}
          label="撤下我发起的共读书目（需联网）"
          description="将从共读大厅隐藏本书并停止新成员报名，已报名的书友仍可继续阅读与讨论。此操作与版权下架不同，不会清空他人的本地内容。"
          checked={withdrawing}
          onChange={() => onWithdraw(true)}
        />
        {withdrawing && (
          <Choice
            label="同时清除我本机的离线缓存"
            checked={clearOffline}
            onChange={onClearOffline}
          />
        )}
      </div>
    </>
  );
}

function BatchSummary({
  copies,
  remainingCopies,
  links,
  shared,
  releasing,
}: Readonly<{
  copies: number;
  remainingCopies: number;
  links: number;
  shared: number;
  releasing: boolean;
}>) {
  return (
    <ul className="m-0 grid list-none gap-3 p-0">
      {copies > 0 && (
        <li>
          本地书（本机副本）· {copies} 本
          <span className="ps-library-hint">
            {remainingCopies === 0
              ? "本机副本已释放，仅从书架移除条目并保留笔记。"
              : releasing
                ? `仅释放 ${remainingCopies} 本书的本机副本，保留书架条目、进度与笔记。`
                : "从书架移除并清理本机副本，笔记自动保留。"}
          </span>
        </li>
      )}
      {links > 0 && (
        <li>
          本地书（关联原文件）· {links} 本
          <span className="ps-library-hint">
            仅从书架移除条目并保留笔记，默认不删除磁盘原文件。
          </span>
        </li>
      )}
      {shared > 0 && (
        <li>
          共读书目 · {shared} 本
          <span className="ps-library-hint">
            仅清除本机离线缓存，不退报名，不撤下共读大厅书目，笔记保留。
          </span>
        </li>
      )}
    </ul>
  );
}

export function BookRemoveDialog(props: BookRemoveDialogProps) {
  const first = props.books[0];
  if (!props.open || !first) return null;
  // Never carry deletion consent across selections, even if the dialog stays open.
  const selection = props.books.map((book) => [
    book.id,
    book.origin,
    book.storageMode,
    book.localFileReleased,
    book.coReadingBookId,
  ]);
  return (
    <RemovalForm
      key={JSON.stringify([selection, props.byosConnected, props.canWithdrawCoReading])}
      {...props}
      first={first}
    />
  );
}

function RemovalForm({
  books,
  first,
  byosConnected,
  canWithdrawCoReading = false,
  busy: parentBusy = false,
  onClose,
  onConfirm,
}: BookRemoveDialogProps & { readonly first: ShelfBook }) {
  const name = useId();
  const cancel = useRef<HTMLButtonElement>(null);
  const [releasing, setReleasing] = useState(false);
  const [deleteDiskFile, setDeleteDiskFile] = useState(false);
  const [deleteCloudCopy, setDeleteCloudCopy] = useState(false);
  const [withdrawing, setWithdrawing] = useState(false);
  const [clearOffline, setClearOffline] = useState(true);
  const [error, setError] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const busy = parentBusy || submitting;
  const batch = books.length > 1;
  let shared = 0;
  let links = 0;
  let remainingCopies = 0;
  for (const book of books) {
    if (book.origin === "coreading") shared++;
    else if (book.storageMode === "link") links++;
    else if (!book.localFileReleased) remainingCopies++;
  }
  const copies = books.length - shared - links;
  const onlyShared = shared === books.length;
  const onlyCopies = copies === books.length;
  const canRelease = onlyCopies && remainingCopies > 0;
  const title = batch
    ? `移除所选的 ${books.length} 本书`
    : onlyShared
      ? "管理共读书目"
      : first.title.trim()
        ? `移除《${first.title}》`
        : "移除书籍";
  const action = withdrawing
    ? "确认撤下书目"
    : onlyShared
      ? "清除离线内容"
      : releasing
        ? "释放本机副本"
        : deleteDiskFile
          ? "移除并删除原文件"
          : "确认移除";

  // WarmDialog calls showModal after React's initial autoFocus pass.
  useLayoutEffect(() => cancel.current?.focus(), []);

  async function confirm() {
    if (busy) return;
    setSubmitting(true);
    setError(false);
    try {
      await onConfirm({
        mode: releasing ? "release_copy" : deleteDiskFile ? "delete_with_file" : "remove_entry",
        deleteDiskFile,
        deleteCloudCopy,
        ...(withdrawing && {
          withdrawCoReadingBookId: first.coReadingBookId ?? first.id,
          clearOfflineAfterWithdraw: clearOffline,
        }),
      });
      // The parent may already have dismissed or replaced this selection.
      if (cancel.current) onClose();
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
        <h2 className="ps-display-title m-0 min-w-0 flex-1 py-2 text-[20px] leading-snug text-[var(--ink-primary)] [overflow-wrap:anywhere]">
          {title}
        </h2>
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
        className="ps-ui-label m-0 grid min-w-0 grid-cols-1 gap-3 border-0 p-0 text-[14px] leading-relaxed text-[var(--ink-primary)]"
      >
        {batch ? (
          <BatchSummary
            copies={copies}
            remainingCopies={remainingCopies}
            links={links}
            shared={shared}
            releasing={releasing}
          />
        ) : onlyShared ? (
          <CoReadingChoices
            canWithdraw={canWithdrawCoReading}
            withdrawing={withdrawing}
            onWithdraw={setWithdrawing}
            clearOffline={clearOffline}
            onClearOffline={setClearOffline}
          />
        ) : links > 0 ? (
          <p className="m-0">默认仅从书架移除条目并保留你的笔记，不会删除设备上的原文件。</p>
        ) : null}
        {onlyCopies && (
          <div className="grid gap-2">
            <Choice
              name={name}
              checked={!releasing}
              onChange={() => setReleasing(false)}
              label="从书架移除"
              {...(!batch && {
                description: first.localFileReleased
                  ? "本机副本已释放。移出书架后，你的划线与笔记自动转为独立笔记安全保留。"
                  : "移出书架并清理本机副本，你的划线与笔记自动转为独立笔记安全保留。",
              })}
            />
            {canRelease && (
              <Choice
                name={name}
                checked={releasing}
                onChange={() => {
                  setDeleteCloudCopy(false);
                  setReleasing(true);
                }}
                label={batch ? "仅释放本机副本（保留条目、进度与笔记）" : "仅释放本机副本"}
                {...(!batch && {
                  description:
                    "清理本机存储空间，保留书架条目、阅读进度与笔记，稍后可重新关联文件或从云盘恢复。",
                })}
              />
            )}
          </div>
        )}
        {links > 0 && (
          <div>
            <Choice
              checked={deleteDiskFile}
              onChange={setDeleteDiskFile}
              label={batch ? `同时删除这 ${links} 本关联书的磁盘原文件` : "同时删除设备上的原文件"}
            />
            {(deleteDiskFile || batch) && (
              <p className="m-0 rounded-[var(--ps-radius-control)] border border-[var(--accent-vermilion)]/40 bg-[var(--bg-whisper)] p-3 text-[13px] text-[var(--ink-secondary)]">
                {batch && !deleteDiskFile && "勾选后，"}
                将尝试把原文件移入回收站或直接删除。若系统未授予删除权限，将仅移除书架条目并给出提示。
              </p>
            )}
          </div>
        )}
        {byosConnected &&
          !onlyShared &&
          (releasing ? (
            <p className="ps-library-hint">仅释放本机文件，云盘原书副本与同步记录均不受影响。</p>
          ) : (
            <Choice
              label={batch ? "同时删除云盘中的对应原书副本" : "同时删除云盘中的原书副本"}
              description={
                links > 0
                  ? "不勾选则云盘原书副本不受影响。同步后其他设备将收到书架移除记录。"
                  : "不勾选则仅从本机书架移除，云端备份的原书不受影响；同步后其他设备将收到书架移除记录。"
              }
              checked={deleteCloudCopy}
              onChange={setDeleteCloudCopy}
            />
          ))}
        {error && (
          <p role="alert" className="m-0">
            操作未完成，请稍后重试。
          </p>
        )}
        <div className="ps-library-footer">
          <button
            ref={cancel}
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
            className="ps-ui-label min-h-[44px] min-w-[44px] cursor-pointer rounded-[var(--ps-radius-control)] border-0 bg-transparent px-3 text-[var(--ink-secondary)] enabled:hover:bg-[var(--bg-whisper)] enabled:hover:text-[var(--accent-vermilion-ink)]"
            onClick={confirm}
          >
            {action}
          </button>
        </div>
      </fieldset>
    </WarmDialog>
  );
}

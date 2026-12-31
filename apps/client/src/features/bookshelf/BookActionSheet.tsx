import { AsyncActionButton, Icon, WarmDrawer } from "@/components/primitives";
import { readingDownloadFailure } from "@/features/coreading/readingDownloadFailure";
import type { CoReadingDownloadProgress, ShelfBook } from "@/ports/types";

export type BookActionHandlers = Readonly<{
  onEditMetadata: () => void;
  onManageGroups: () => void;
  onSubmitToCoReading?: () => void;
  hideSubmitToCoReading?: boolean;
  onShareBookFile?: () => Promise<void> | void;
  onSaveBookFile?: () => Promise<void> | void;
  onUpgradeEpub?: () => Promise<void> | void;
  onDownload: () => Promise<void>;
  onRelink: () => void;
  onToggleFinished: () => void;
  onResetProgress: () => void;
  onRemove: () => void | Promise<void>;
  removeBusy: boolean;
}>;

// The shared async button's unlayered styles take precedence over Tailwind utilities.
const rowProps = {
  className:
    "group/book-action ps-ui-label ps-focus-inset ps-pressable inline-flex min-w-[44px] w-full cursor-pointer items-center border-solid bg-transparent text-left text-[var(--ink-primary)] enabled:hover:bg-[var(--bg-whisper)] enabled:active:bg-[var(--bg-whisper)] disabled:cursor-default disabled:opacity-60",
  style: {
    minHeight: 48,
    justifyContent: "flex-start",
    padding: "10px 12px",
    borderRadius: 0,
    borderWidth: "0 0 1px",
    borderColor: "var(--border-hair)",
    fontSize: "0.875rem",
    lineHeight: 1.35,
  },
} as const;

export function isCoReadingSubmissionEligible(book: ShelfBook) {
  return (
    book.origin !== "coreading" &&
    (book.format === "EPUB" ||
      book.format === "FIXED_EPUB" ||
      book.format === "TXT" ||
      book.format === "MD" ||
      book.format === "CBZ" ||
      book.format === "ZIP" ||
      book.format === "MOBI" ||
      book.format === "AZW3")
  );
}

function CoReadingLaunchButton({
  onClick,
  disabled,
}: Readonly<{
  onClick: () => void;
  disabled: boolean;
}>) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="ps-bracket-btn ps-bracket-btn--row min-h-[44px] w-full min-w-[44px]"
    >
      <Icon name="book-marked" size={16} className="shrink-0" />
      <span className="min-w-0">
        <span className="ps-ui-label block text-[14px] text-[var(--ink-primary)]">发起共读</span>
        <span className="ps-ui-label mt-0.5 block text-[12px] text-[var(--ink-secondary)]">
          分享到共读室与书友同读
        </span>
      </span>
    </button>
  );
}

function ActionRow({
  label,
  onClick,
  destructive = false,
}: Readonly<{
  label: string;
  onClick: () => void;
  destructive?: boolean;
}>) {
  return (
    <button type="button" onClick={onClick} {...rowProps}>
      {destructive ? (
        <span className="text-[var(--ink-secondary)] group-hover/book-action:text-[var(--accent-vermilion-ink)]">
          {label}
        </span>
      ) : (
        label
      )}
    </button>
  );
}

function downloadStateFor(
  book: ShelfBook,
  downloadStates: Readonly<Record<string, CoReadingDownloadProgress>> | undefined,
) {
  return (
    downloadStates?.[book.coReadingBookId ?? book.id] ??
    downloadStates?.[book.id] ??
    (book.coReadingSlug ? downloadStates?.[book.coReadingSlug] : undefined)
  );
}

function downloadLabel(state: CoReadingDownloadProgress | undefined) {
  if (!state) return;
  switch (state.phase) {
    case "checking":
      return "正在校验…";
    case "chapters":
      return state.totalChapters > 0
        ? `下载正文 ${state.completedChapters}/${state.totalChapters} 章`
        : "正在下载正文…";
    case "media":
      return state.totalMedia > 0
        ? `正在同步插图 ${state.completedMedia}/${state.totalMedia}…`
        : "正在同步封面与插图…";
    case "committing":
      return "正在写入书架…";
    case "error":
      return "重新下载";
    case "ready":
      return;
  }
}

export function BookActions({
  book,
  onOpenDetail,
  onEditMetadata,
  onManageGroups,
  onSubmitToCoReading,
  hideSubmitToCoReading,
  onShareBookFile,
  onSaveBookFile,
  onUpgradeEpub,
  onDownload,
  onRelink,
  onToggleFinished,
  onResetProgress,
  onRemove,
  removeBusy,
  downloadStates,
}: BookActionHandlers &
  Readonly<{
    book: ShelfBook;
    onOpenDetail?: () => void;
    downloadStates?: Readonly<Record<string, CoReadingDownloadProgress>>;
  }>) {
  const coreading = book.origin === "coreading";
  const canShareFile =
    !book.coReadingTakenDown &&
    (coreading ? book.offlineReady : !book.localFileReleased && book.bindingStatus === "ready");
  const isEpub = book.format === "EPUB" || book.format === "FIXED_EPUB";
  const canSubmitCoReading = isCoReadingSubmissionEligible(book) && Boolean(onSubmitToCoReading);
  const showCoReadingFormatHint =
    !coreading && !isCoReadingSubmissionEligible(book) && Boolean(onSubmitToCoReading);
  const downloadState = coreading ? downloadStateFor(book, downloadStates) : undefined;
  const progressLabel = downloadLabel(downloadState);
  const downloadActive =
    downloadState?.phase === "checking" ||
    downloadState?.phase === "chapters" ||
    downloadState?.phase === "media" ||
    downloadState?.phase === "committing";
  return (
    <fieldset
      disabled={removeBusy}
      aria-label="书籍操作"
      className="m-0 flex min-w-0 flex-col border-0 p-0"
    >
      {onOpenDetail && <ActionRow label="书籍详情" onClick={onOpenDetail} />}
      {canSubmitCoReading && !hideSubmitToCoReading && onSubmitToCoReading ? (
        <div className="border-b border-[var(--border-hair)] py-2.5">
          <CoReadingLaunchButton onClick={onSubmitToCoReading} disabled={removeBusy} />
        </div>
      ) : null}
      <ActionRow label="编辑书籍信息" onClick={onEditMetadata} />
      <ActionRow label="管理分组" onClick={onManageGroups} />
      {canShareFile && onShareBookFile && (
        <ActionRow
          label={coreading ? "分享电子书（导出 EPUB）" : "分享电子书文件"}
          onClick={() => void onShareBookFile()}
        />
      )}
      {canShareFile && onSaveBookFile && (
        <ActionRow
          label={coreading ? "另存为 EPUB" : "另存电子书副本"}
          onClick={() => void onSaveBookFile()}
        />
      )}
      {!coreading && isEpub && onUpgradeEpub && (
        <ActionRow label="重新解析排版与注释" onClick={() => void onUpgradeEpub()} />
      )}
      {coreading && (
        <AsyncActionButton
          action={onDownload}
          pendingLabel="下载中…"
          doneLabel="已下载"
          errorLabel={readingDownloadFailure}
          disabled={downloadActive}
          {...rowProps}
        >
          {progressLabel ?? "更新离线内容"}
        </AsyncActionButton>
      )}
      {!coreading && (book.bindingStatus !== "ready" || book.localFileReleased) && (
        <ActionRow label="重新关联文件" onClick={onRelink} />
      )}
      <ActionRow label={book.isFinished ? "标记未读完" : "标记已读完"} onClick={onToggleFinished} />
      <ActionRow label="重置进度" onClick={onResetProgress} />
      <ActionRow
        label={coreading ? "清除离线内容…" : "从书架移除…"}
        onClick={onRemove}
        destructive
      />
      {showCoReadingFormatHint ? (
        <p className="ps-ui-label m-0 px-3 pt-2.5 pb-1 text-[12px] leading-relaxed text-[var(--ink-muted)]">
          当前格式不支持发起共读
        </p>
      ) : null}
    </fieldset>
  );
}

export function BookActionSheet({
  book,
  open,
  onClose,
  ...actions
}: BookActionHandlers &
  Readonly<{
    book: ShelfBook | null;
    open: boolean;
    onClose: () => void;
    onOpenDetail: () => void;
    downloadStates?: Readonly<Record<string, CoReadingDownloadProgress>>;
  }>) {
  return (
    <WarmDrawer
      open={open}
      onClose={onClose}
      title={book?.title ?? "书籍操作"}
      mobileHeight="compact"
      maxHeightClass="max-h-[78dvh] [--ps-radius-drawer:18px]"
    >
      {book && <BookActions book={book} {...actions} />}
    </WarmDrawer>
  );
}

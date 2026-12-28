import { useEffect, useId, useMemo, useState, type FormEvent } from "react";
import { Icon, TopProgressThread, WarmDrawer } from "@/components/primitives";
import { HardcoverCover } from "@/features/bookshelf/HardcoverCover";
import { isTauriRuntime, useBackHandler } from "@/ports/client-port";
import type {
  CoReadingSubmitInput,
  CoReadingSubmitPickedFile,
  CoReadingSubmitResult,
  CoReadingSubmitStage,
  ShelfBook,
} from "@/ports/types";
import { Feedback, field } from "./CommunityControls";

const ELIGIBLE_FORMATS = new Set<ShelfBook["format"]>([
  "EPUB",
  "FIXED_EPUB",
  "TXT",
  "MD",
  "CBZ",
  "ZIP",
  "MOBI",
  "AZW3",
]);
const MAX_MB = 100;

const STAGE_LABELS: Record<CoReadingSubmitStage, string> = {
  preparing: "正在准备书籍文件…",
  uploading: "正在上传书籍…",
  processing: "正在解析章节与插图…",
  done: "提交完成",
};

function formatFileSize(bytes: number): string {
  if (bytes <= 0) return "未知大小";
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function submitErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? "");
  if (raw.includes("source_missing")) return "本地原文件不可用，请重新选择本地文件。";
  if (raw.includes("drm_encrypted")) return "该书籍带有加密保护，不支持上传到共读室。";
  if (raw.includes("unsupported_format"))
    return "仅支持 EPUB、TXT、MD、CBZ、ZIP、MOBI、AZW3 格式，不支持 PDF。";
  if (raw.includes("file_too_large")) return `单本书籍请不超过 ${MAX_MB} MB。`;
  if (raw.includes("rate_limited")) return "今日提交次数已达上限，请明天再试。";
  if (raw.includes("upload_failed")) return "上传或解析失败，请检查文件后重试。";
  if (raw.includes("unauthorized") || raw.includes("forbidden"))
    return "请先登录破晓账号后再提交。";
  if (raw.includes("timeout") || raw.includes("network_error")) return "网络连接不稳定，请重试。";
  return "提交失败，请稍后重试。";
}

function eligibleShelfBooks(books: readonly ShelfBook[]): readonly ShelfBook[] {
  return books.filter((b) => b.origin === "local" && ELIGIBLE_FORMATS.has(b.format));
}

export interface CoReadingSubmitDrawerProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly initialLocalBook?: ShelfBook | null;
  readonly shelfBooks: readonly ShelfBook[];
  readonly onPickFile: () => Promise<CoReadingSubmitPickedFile | null>;
  readonly onSubmit: (input: CoReadingSubmitInput) => Promise<CoReadingSubmitResult>;
  readonly onSubmitted: (result: CoReadingSubmitResult) => void | Promise<void>;
}

export function CoReadingSubmitDrawer({
  open,
  onClose,
  initialLocalBook = null,
  shelfBooks,
  onPickFile,
  onSubmit,
  onSubmitted,
}: CoReadingSubmitDrawerProps) {
  const eligible = useMemo(() => eligibleShelfBooks(shelfBooks), [shelfBooks]);
  const initialBook =
    initialLocalBook &&
    initialLocalBook.origin === "local" &&
    ELIGIBLE_FORMATS.has(initialLocalBook.format)
      ? initialLocalBook
      : null;

  const [sourceKind, setSourceKind] = useState<"shelf" | "file">(
    initialBook || eligible.length > 0 ? "shelf" : "file",
  );
  const [selectedBookId, setSelectedBookId] = useState<string>(
    initialBook?.id ?? eligible[0]?.id ?? "",
  );
  const [pickedFile, setPickedFile] = useState<CoReadingSubmitPickedFile | null>(null);
  const [title, setTitle] = useState<string>(initialBook?.title ?? eligible[0]?.title ?? "");
  const [bookAuthor, setBookAuthor] = useState<string>(
    initialBook?.author ?? eligible[0]?.author ?? "",
  );
  const [introMarkdown, setIntroMarkdown] = useState<string>("");
  const [status, setStatus] = useState<"active" | "recruiting">("active");
  const [copyrightBasis, setCopyrightBasis] = useState<
    "club_internal_study" | "public_domain" | "licensed"
  >("club_internal_study");
  const [acknowledged, setAcknowledged] = useState<boolean>(false);
  const [picking, setPicking] = useState<boolean>(false);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [stage, setStage] = useState<CoReadingSubmitStage | null>(null);
  const [uploadProgress, setUploadProgress] = useState<{
    readonly uploadedBytes: number;
    readonly totalBytes: number;
    readonly chunkIndex: number;
    readonly totalChunks: number;
  } | null>(null);
  const [processingProgress, setProcessingProgress] = useState<{
    readonly processedCount: number;
    readonly totalCount: number;
  } | null>(null);
  const [error, setError] = useState<string>("");

  const titleId = useId();
  const authorId = useId();
  const introId = useId();
  const ackId = useId();

  const selectedShelfBook = useMemo(
    () => eligible.find((b) => b.id === selectedBookId) ?? null,
    [eligible, selectedBookId],
  );

  useEffect(() => {
    if (!open || !submitting || !isTauriRuntime()) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void import("@tauri-apps/api/event")
      .then(({ listen }) =>
        listen<{
          stage?: CoReadingSubmitStage;
          uploadedBytes?: number;
          totalBytes?: number;
          chunkIndex?: number;
          totalChunks?: number;
          processedCount?: number;
          totalCount?: number;
        }>("ps-reading-submit-progress", (event) => {
          if (disposed || !event.payload) return;
          if (event.payload.stage) setStage(event.payload.stage);
          if (typeof event.payload.totalBytes === "number" && event.payload.totalBytes > 0) {
            setUploadProgress({
              uploadedBytes: event.payload.uploadedBytes ?? 0,
              totalBytes: event.payload.totalBytes,
              chunkIndex: event.payload.chunkIndex ?? 0,
              totalChunks: event.payload.totalChunks ?? 1,
            });
          }
          if (typeof event.payload.totalCount === "number" && event.payload.totalCount > 0) {
            setProcessingProgress({
              processedCount: event.payload.processedCount ?? 0,
              totalCount: event.payload.totalCount,
            });
          }
        }),
      )
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [open, submitting]);

  const handleClose = () => {
    if (submitting) return;
    onClose();
  };
  useBackHandler(open, handleClose);

  function selectShelfBook(book: ShelfBook) {
    setSourceKind("shelf");
    setSelectedBookId(book.id);
    setTitle(book.title);
    setBookAuthor(book.author);
    setError("");
  }

  async function handlePickFile() {
    if (picking || submitting) return;
    setPicking(true);
    setError("");
    try {
      const picked = await onPickFile();
      if (!picked) return;
      setSourceKind("file");
      setPickedFile(picked);
      setTitle(picked.title);
      if (picked.author) setBookAuthor(picked.author);
    } catch (err) {
      setError(submitErrorMessage(err));
    } finally {
      setPicking(false);
    }
  }

  const hasSource = sourceKind === "shelf" ? Boolean(selectedShelfBook) : Boolean(pickedFile);
  const canSubmit =
    !submitting &&
    !picking &&
    hasSource &&
    title.trim().length > 0 &&
    bookAuthor.trim().length > 0 &&
    acknowledged;

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSubmit) return;
    setSubmitting(true);
    setStage("preparing");
    setUploadProgress(null);
    setProcessingProgress(null);
    setError("");
    try {
      const result = await onSubmit({
        ...(sourceKind === "shelf" && selectedShelfBook
          ? { localBookId: selectedShelfBook.id }
          : pickedFile
            ? { filePath: pickedFile.path }
            : {}),
        title: title.trim(),
        bookAuthor: bookAuthor.trim(),
        ...(introMarkdown.trim() ? { introMarkdown: introMarkdown.trim() } : {}),
        status,
        copyrightBasis,
        copyrightAcknowledged: true,
      });
      setStage("done");
      await onSubmitted(result);
      onClose();
    } catch (err) {
      setError(submitErrorMessage(err));
      setStage(null);
    } finally {
      setSubmitting(false);
    }
  }

  const segmentBtn = (active: boolean) =>
    `ps-ui-label ps-focus-inset ps-pressable min-h-[44px] min-w-[44px] flex-1 cursor-pointer rounded-[var(--ps-radius-control)] border px-1 py-2 text-[13px] text-balance motion-safe:transition-colors ${
      active
        ? "border-[var(--accent-vermilion)] bg-[color-mix(in_oklab,var(--accent-vermilion)_8%,var(--bg-sheet))] text-[var(--accent-vermilion-ink)]"
        : "border-[var(--border-hair)] bg-[var(--bg-sheet)] text-[var(--ink-secondary)] hover:bg-[var(--bg-whisper)] hover:text-[var(--ink-primary)]"
    }`;

  return (
    <WarmDrawer
      open={open}
      onClose={handleClose}
      title="发起共读"
      mobileHeight="browse"
      desktopFloating
    >
      <div className="relative">
        <TopProgressThread active={submitting} />
        <form onSubmit={(event) => void handleSubmit(event)} className="space-y-5 pb-1">
          <div className="ps-double-rule pt-4">
            <p className="ps-marginalia m-0 text-[13.5px] leading-relaxed text-[var(--ink-secondary)]">
              上传本地书籍或漫画到共读室（支持 EPUB、TXT、MD、CBZ、ZIP、MOBI、AZW3，上限 {MAX_MB}{" "}
              MB，每日最多提交 3 本），提交后将自动加入共读并开放所有书友报名阅读。
            </p>
          </div>

          <section aria-label="选择书籍来源" className="space-y-3">
            <div className="flex items-center gap-2" role="group" aria-label="书籍来源方式">
              <button
                type="button"
                aria-pressed={sourceKind === "shelf"}
                disabled={submitting}
                className={segmentBtn(sourceKind === "shelf")}
                onClick={() => {
                  setSourceKind("shelf");
                  if (!selectedShelfBook && eligible[0]) selectShelfBook(eligible[0]);
                }}
              >
                从书架选择
              </button>
              <button
                type="button"
                aria-pressed={sourceKind === "file"}
                disabled={submitting}
                className={segmentBtn(sourceKind === "file")}
                onClick={() => {
                  setSourceKind("file");
                  if (!pickedFile) void handlePickFile();
                }}
              >
                选择本地文件
              </button>
            </div>

            {sourceKind === "shelf" ? (
              eligible.length > 0 ? (
                <div className="max-h-44 space-y-1.5 overflow-y-auto rounded-[var(--ps-radius-card)] border border-[var(--border-hair)] bg-[color-mix(in_oklab,var(--bg-whisper)_45%,var(--bg-sheet))] p-2">
                  {eligible.map((book) => {
                    const active = book.id === selectedBookId;
                    return (
                      <button
                        key={book.id}
                        type="button"
                        disabled={submitting}
                        aria-pressed={active}
                        onClick={() => selectShelfBook(book)}
                        className={`ps-focus-inset flex min-h-11 w-full cursor-pointer items-center justify-between gap-3 rounded-[var(--ps-radius-control)] border px-3 py-2 text-left transition-colors ${
                          active
                            ? "border-[var(--accent-vermilion)] bg-[var(--bg-sheet)] text-[var(--ink-primary)]"
                            : "border-transparent bg-transparent text-[var(--ink-secondary)] hover:bg-[var(--bg-sheet)] hover:text-[var(--ink-primary)]"
                        }`}
                      >
                        <span className="min-w-0 flex-1">
                          <span className="ps-ui-label block truncate text-[13.5px] text-[var(--ink-primary)]">
                            {book.title}
                          </span>
                          <span className="ps-ui-label block truncate text-[12px] text-[var(--ink-muted)]">
                            {[
                              book.author || "未知作者",
                              book.format,
                              formatFileSize(book.fileSizeBytes),
                            ]
                              .filter(Boolean)
                              .join(" · ")}
                          </span>
                        </span>
                        {active && (
                          <Icon
                            name="check"
                            size={16}
                            className="shrink-0 text-[var(--accent-vermilion-ink)]"
                          />
                        )}
                      </button>
                    );
                  })}
                </div>
              ) : (
                <div className="rounded-[var(--ps-radius-card)] border border-[var(--border-hair)] bg-[var(--bg-whisper)] p-3.5 text-center">
                  <p className="ps-ui-label m-0 text-[13px] text-[var(--ink-secondary)]">
                    书架里暂无可提交的本地书，可直接从本机选择书籍文件。
                  </p>
                  <button
                    type="button"
                    disabled={picking || submitting}
                    onClick={() => void handlePickFile()}
                    className="ps-cta ps-cta--compact mt-3"
                  >
                    {picking ? "正在打开文件…" : "选择本地文件"}
                  </button>
                </div>
              )
            ) : (
              <div className="flex items-center justify-between gap-3 rounded-[var(--ps-radius-card)] border border-[var(--border-hair)] bg-[color-mix(in_oklab,var(--bg-whisper)_45%,var(--bg-sheet))] px-3.5 py-3">
                <div className="min-w-0 flex-1">
                  <p className="ps-ui-label m-0 truncate text-[13.5px] text-[var(--ink-primary)]">
                    {pickedFile ? pickedFile.filename : "尚未选择本地电子书"}
                  </p>
                  <p className="ps-ui-label mt-0.5 mb-0 text-[12px] text-[var(--ink-muted)]">
                    {pickedFile
                      ? `${formatFileSize(pickedFile.byteLength)} · 支持全部阅读器格式`
                      : `支持 EPUB / TXT / MD / CBZ / ZIP / MOBI / AZW3，上限 ${MAX_MB} MB`}
                  </p>
                </div>
                <button
                  type="button"
                  disabled={picking || submitting}
                  onClick={() => void handlePickFile()}
                  className="ps-cta ps-cta--quiet ps-cta--compact shrink-0"
                >
                  {picking ? "选择中…" : pickedFile ? "更换文件" : "选择文件"}
                </button>
              </div>
            )}
          </section>

          <section aria-label="书目信息" className="ps-double-rule space-y-3.5 pt-4">
            <div className="grid grid-cols-[76px_minmax(0,1fr)] items-start gap-4">
              {sourceKind === "shelf" && selectedShelfBook ? (
                <div className="w-[76px] shrink-0">
                  <HardcoverCover book={selectedShelfBook} size="detail" />
                </div>
              ) : (
                <div
                  aria-hidden="true"
                  className="ps-book-cover flex aspect-[2/3] w-[76px] shrink-0 flex-col justify-between rounded-[1px_4px_4px_1px] border border-[var(--border-hair)] bg-[var(--bg-whisper)] px-2 py-2.5 text-center"
                >
                  <span className="ps-display-title line-clamp-3 text-[12px] leading-snug text-[var(--ink-primary)]">
                    {title.trim() || "共读新书"}
                  </span>
                  <span className="ps-ui-label truncate text-[12px] text-[var(--ink-muted)]">
                    {bookAuthor.trim() || "作者"}
                  </span>
                </div>
              )}
              <div className="min-w-0 space-y-2.5">
                <div>
                  <label
                    htmlFor={titleId}
                    className="ps-ui-label mb-1 block text-[12px] text-[var(--ink-secondary)]"
                  >
                    书名
                  </label>
                  <input
                    id={titleId}
                    type="text"
                    required
                    maxLength={120}
                    disabled={submitting}
                    value={title}
                    onChange={(event) => setTitle(event.currentTarget.value)}
                    placeholder="填写书名"
                    className={field}
                  />
                </div>
                <div>
                  <label
                    htmlFor={authorId}
                    className="ps-ui-label mb-1 block text-[12px] text-[var(--ink-secondary)]"
                  >
                    作者
                  </label>
                  <input
                    id={authorId}
                    type="text"
                    required
                    maxLength={80}
                    disabled={submitting}
                    value={bookAuthor}
                    onChange={(event) => setBookAuthor(event.currentTarget.value)}
                    placeholder="填写作者名"
                    className={field}
                  />
                </div>
              </div>
            </div>

            <div>
              <label
                htmlFor={introId}
                className="ps-ui-label mb-1 block text-[12px] text-[var(--ink-secondary)]"
              >
                推荐导语（选填）
              </label>
              <textarea
                id={introId}
                rows={3}
                maxLength={2000}
                disabled={submitting}
                value={introMarkdown}
                onChange={(event) => setIntroMarkdown(event.currentTarget.value)}
                placeholder="写一句推荐理由或共读说明…"
                className={`${field} min-h-[84px] resize-y py-2.5`}
              />
            </div>

            <div className="space-y-2">
              <span className="ps-ui-label block text-[12px] text-[var(--ink-secondary)]">
                共读状态
              </span>
              <div className="flex gap-2" role="group" aria-label="共读状态">
                {(
                  [
                    ["active", "立即开读"],
                    ["recruiting", "招募中"],
                  ] as const
                ).map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    disabled={submitting}
                    aria-pressed={status === value}
                    className={segmentBtn(status === value)}
                    onClick={() => setStatus(value)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div className="space-y-2">
              <span className="ps-ui-label block text-[12px] text-[var(--ink-secondary)]">
                版权来源声明
              </span>
              <div
                className="grid grid-cols-[1.4fr_0.8fr_1fr] gap-1.5"
                role="group"
                aria-label="版权来源声明"
              >
                {(
                  [
                    ["club_internal_study", "社团内部研读"],
                    ["public_domain", "公版书"],
                    ["licensed", "已获授权"],
                  ] as const
                ).map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    disabled={submitting}
                    aria-pressed={copyrightBasis === value}
                    className={segmentBtn(copyrightBasis === value)}
                    onClick={() => setCopyrightBasis(value)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <label
              htmlFor={ackId}
              className="flex min-h-11 cursor-pointer items-center gap-2.5 rounded-[var(--ps-radius-control)] border border-[var(--border-hair)] bg-[color-mix(in_oklab,var(--bg-whisper)_35%,var(--bg-sheet))] px-3 py-2"
            >
              <input
                id={ackId}
                type="checkbox"
                disabled={submitting}
                checked={acknowledged}
                onChange={(event) => setAcknowledged(event.currentTarget.checked)}
                className="h-4 w-4 shrink-0 accent-[var(--accent-vermilion)]"
              />
              <span className="ps-ui-label text-[13px] leading-snug text-[var(--ink-primary)]">
                确认具备分享许可，知悉如遇版权要求将即时下架。
              </span>
            </label>
          </section>

          {stage && submitting && (
            <div className="space-y-1.5">
              <p
                role="status"
                className="ps-ui-label ps-tabular m-0 text-[13px] text-[var(--accent-vermilion-ink)]"
              >
                {stage === "uploading" && uploadProgress && uploadProgress.totalBytes > 0
                  ? `正在上传书籍 ${Math.min(100, Math.round((uploadProgress.uploadedBytes / uploadProgress.totalBytes) * 100))}%（${formatFileSize(uploadProgress.uploadedBytes)} / ${formatFileSize(uploadProgress.totalBytes)} · 第 ${Math.max(1, uploadProgress.chunkIndex)}/${uploadProgress.totalChunks} 片）`
                  : stage === "processing" &&
                      processingProgress &&
                      processingProgress.totalCount > 0
                    ? `正在解析与优化图片 ${Math.min(processingProgress.processedCount, processingProgress.totalCount)} / ${processingProgress.totalCount}…`
                    : STAGE_LABELS[stage]}
              </p>
              {stage === "uploading" && uploadProgress && uploadProgress.totalBytes > 0 && (
                <div
                  role="progressbar"
                  aria-label="书籍上传进度"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.min(
                    100,
                    Math.round((uploadProgress.uploadedBytes / uploadProgress.totalBytes) * 100),
                  )}
                  className="h-[2px] w-full overflow-hidden bg-[var(--bg-whisper)]"
                >
                  <div
                    className="h-full origin-left bg-[var(--accent-vermilion)] motion-safe:transition-transform motion-safe:duration-200"
                    style={{
                      transform: `scaleX(${Math.min(1, uploadProgress.uploadedBytes / uploadProgress.totalBytes)})`,
                    }}
                  />
                </div>
              )}
              {stage === "processing" &&
                processingProgress &&
                processingProgress.totalCount > 0 && (
                  <div
                    role="progressbar"
                    aria-label="书籍解析进度"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={Math.min(
                      100,
                      Math.round(
                        (processingProgress.processedCount / processingProgress.totalCount) * 100,
                      ),
                    )}
                    className="h-[2px] w-full overflow-hidden bg-[var(--bg-whisper)]"
                  >
                    <div
                      className="h-full origin-left bg-[var(--accent-vermilion)] motion-safe:transition-transform motion-safe:duration-200"
                      style={{
                        transform: `scaleX(${Math.min(1, processingProgress.processedCount / processingProgress.totalCount)})`,
                      }}
                    />
                  </div>
                )}
            </div>
          )}
          <Feedback error={error} />

          <div className="grid grid-cols-[minmax(64px,1fr)_minmax(0,2.5fr)] items-center gap-3 border-t border-[var(--border-hair)] pt-3">
            <button
              type="button"
              disabled={submitting}
              onClick={handleClose}
              className="ps-ui-label ps-focus-inset ps-pressable min-h-[44px] cursor-pointer rounded-[var(--ps-radius-control)] border-0 bg-transparent text-[13px] text-[var(--ink-secondary)] enabled:hover:bg-[var(--bg-whisper)] disabled:cursor-default disabled:text-[var(--ink-muted)]"
            >
              取消
            </button>
            <button type="submit" disabled={!canSubmit} className="ps-cta w-full">
              {submitting ? "正在提交…" : "发起共读"}
            </button>
          </div>
        </form>
      </div>
    </WarmDrawer>
  );
}

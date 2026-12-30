import {
  useCallback,
  useDeferredValue,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from "react";
import { ConfirmDialog, useConfirmIntent } from "../../components/ConfirmDialog";
import { Icon } from "@/components/primitives";
import {
  HIGHLIGHT_STYLES,
  HIGHLIGHT_SWATCHES,
  type HighlightColor,
  type HighlightStyle,
} from "@/lib/v3-tokens";
import { getClientPort, isTauriRuntime, useBackHandler } from "@/ports/client-port";
import type { NotesExportResult, ReaderHighlightMark } from "@/ports/types";
import { ExcerptCardModal, type ExcerptCardModalProps } from "@/reader/ExcerptAndLightbox";
import type { ProfileDashboardViewProps, ReaderNoteLocation } from "./ProfileDashboardView";
import {
  canOpenNoteLocation,
  type PaletteChapter,
  type PaletteCommand,
} from "../auth/commandResults";
import { ProfileSwitch, useProfileAction } from "./ProfileShared";
import {
  bookKey,
  filterNotes,
  getAllNoteMeta,
  indexNotes,
  isLibraryMark,
  isUnanchoredMark,
  loadLibraryLocalMarks,
  noteMetaKey,
  noteSearch,
  notesJson,
  notesMarkdown,
  notesPlainText,
  setNoteTags,
  toggleNoteStar,
  type NoteCollection,
  type NoteKind,
  type NoteMetaRecord,
  type NotesExportFormat,
  type NotesExportOptions,
  type NoteSortMode,
} from "./notesIndex";

type Props = Pick<
  ProfileDashboardViewProps,
  "onUpdateMark" | "onDeleteMark" | "onOpenBookAtLocation" | "onNotify" | "isDark"
> &
  Partial<Pick<ProfileDashboardViewProps, "books" | "session">> &
  Pick<ExcerptCardModalProps, "onSharePng" | "onCopyPng"> & {
    marks?: readonly ReaderHighlightMark[];
    commands?: readonly PaletteCommand[];
    activeChapters?: readonly PaletteChapter[];
    onNavigateLocation?: ProfileDashboardViewProps["onNavigateLocation"];
    savePng: ProfileDashboardViewProps["onSavePng"];
    onClose: () => void;
  };

type NotesExportOutcome =
  NotesExportResult | { readonly status: "blocked"; readonly reason: "account-quote" };

function buildLocalExportBody(
  marks: readonly ReaderHighlightMark[],
  format: NotesExportFormat,
  options: NotesExportOptions,
  meta: Record<string, NoteMetaRecord>,
): string {
  if (format === "txt") return notesPlainText(marks, options, meta);
  if (format === "json") return notesJson(marks, options, meta);
  return notesMarkdown(marks, options, meta);
}

function downloadTextFallback(body: string, format: NotesExportFormat): NotesExportResult {
  if (typeof document === "undefined") return { status: "cancelled" };
  const ext = format === "txt" ? "txt" : format === "json" ? "json" : "md";
  const mime =
    format === "json"
      ? "application/json;charset=utf-8"
      : format === "txt"
        ? "text/plain;charset=utf-8"
        : "text/markdown;charset=utf-8";
  const filename = `powlshaw-notes-${new Date().toISOString().slice(0, 10)}.${ext}`;
  const blob = new Blob([body], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  return { status: "saved", filename };
}

async function exportSelection(
  marks: readonly ReaderHighlightMark[],
  format: NotesExportFormat,
  options: NotesExportOptions,
  meta: Record<string, NoteMetaRecord>,
  session: Props["session"],
): Promise<NotesExportOutcome> {
  const port = getClientPort();
  const nonLibrary = marks.filter((m) => !isLibraryMark(m));
  if (!isTauriRuntime()) {
    const body = buildLocalExportBody(marks, format, options, meta);
    if (format === "markdown") return port.exportNotes(body);
    return downloadTextFallback(body, format);
  }
  const records = nonLibrary.map(({ id, partition = "personal" }) => ({ id, partition }));
  const hasAccount = records.some((record) => record.partition === "account");
  const owner = hasAccount ? await port.getCachedSession() : session;
  if (
    hasAccount &&
    session !== undefined &&
    (!session?.authenticated ||
      session.accountScope !== owner?.accountScope ||
      session.userId !== owner?.userId)
  )
    throw new Error("账号已切换");
  const accountScope = owner?.authenticated ? owner.accountScope : null;
  if (hasAccount && !accountScope) throw new Error("账号已切换");
  if (port.exportNotesSnapshot && records.length === marks.length) {
    const fields: import("@/ports/types").SnapshotField[] = ["note"];
    if (options.includeQuotes) fields.push("quote");
    if (options.includeMeta)
      fields.push("title", "id", "bookId", "kind", "visibility", "updatedAt");
    return port.exportNotesSnapshot({
      records: records.map(({ id, partition }) => ({
        id,
        partition,
        kind: "mark",
        scopeKey: partition === "account" ? accountScope! : "device",
      })),
      format,
      fields,
      public: false,
    });
  }
  if (hasAccount) {
    if (marks.some((mark) => mark.partition === "account" && mark.exact?.trim())) {
      return { status: "blocked", reason: "account-quote" };
    }
    const fresh = new Map((await port.listMarks()).map((mark) => [markKey(mark), mark]));
    const current = await port.getCachedSession();
    if (
      !current?.authenticated ||
      current.accountScope !== accountScope ||
      current.userId !== owner?.userId
    )
      throw new Error("账号已切换");
    const checked = marks.map((mark) => {
      if (mark.partition !== "account") return mark;
      const live = fresh.get(markKey(mark));
      if (!live || !live.note?.trim() || live.note !== mark.note) throw new Error("笔记已变化");
      return { ...live, exact: "", bookId: null, bookTitle: "", bookAuthor: "", chapterTitle: "" };
    });
    return port.exportNotes(buildLocalExportBody(checked, format, options, meta));
  }
  return port.exportNotes(buildLocalExportBody(marks, format, options, meta));
}

const NOTE_KINDS = [
  ["all", "全部"],
  ["noted", "有笔记"],
  ["highlight", "仅划线"],
] as const;

const COLLECTIONS: readonly { key: NoteCollection; label: string }[] = [
  { key: "all", label: "全部笔记" },
  { key: "starred", label: "收藏" },
  { key: "recent", label: "近 14 日" },
  { key: "unanchored", label: "未定位" },
  { key: "library", label: "文库划线" },
];

const CONTROL_RADIUS_STYLE = { borderRadius: "var(--ps-radius-control)" } as const;

function markKey(mark: ReaderHighlightMark) {
  return JSON.stringify([mark.partition, mark.id]);
}

function formatShortDate(iso?: string): string {
  if (!iso || iso.startsWith("1970-01-01")) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getDate()).padStart(2, "0")}`;
}

function NotesEmptyState({
  title,
  description,
  action,
}: {
  title: string;
  description: string;
  action?: ReactNode;
}) {
  return (
    <div className="mx-auto flex w-full max-w-[30rem] flex-col items-center px-6 py-16 text-center">
      <h3 className="ps-display-title m-0 text-[19px] leading-snug text-[var(--ink-primary)]">
        {title}
      </h3>
      <p className="m-0 mt-2.5 max-w-[26em] text-[14px] leading-relaxed text-pretty text-[var(--ink-secondary)]">
        {description}
      </p>
      {action ? <div className="mt-5">{action}</div> : null}
    </div>
  );
}

type DeskEditorHandle = {
  dirty: boolean;
  busy: boolean;
  revision: symbol;
  discard: () => void;
};

type NoteExit = { kind: "back" | "close" | "location" } | { kind: "switch"; target: string };

const discardLabels = {
  back: "放弃修改并返回列表",
  close: "放弃修改并关闭",
  location: "放弃修改并查看原文",
  switch: "放弃修改并切换笔记",
};

function NoteDetailPane({
  ref,
  mark,
  meta,
  isDark,
  onToggleStar,
  onSaveTags,
  onUpdateMark,
  onDeleteMark,
  onOpenLocation,
  onOpenExcerpt,
  onNotify,
  onBackMobile,
  onDeleted,
  onEditingChange,
}: {
  ref?: Ref<DeskEditorHandle>;
  mark: ReaderHighlightMark;
  meta: NoteMetaRecord | undefined;
  isDark: boolean;
  onToggleStar: () => void;
  onSaveTags: (tags: readonly string[]) => void;
  onUpdateMark: Props["onUpdateMark"];
  onDeleteMark: Props["onDeleteMark"];
  onOpenLocation?: () => void;
  onOpenExcerpt?: () => void;
  onNotify: Props["onNotify"];
  onBackMobile: () => void;
  onDeleted: () => void;
  onEditingChange: (key: string | null) => void;
}) {
  const readonlyLibrary = isLibraryMark(mark);
  const [note, setNote] = useState(mark.note);
  const [color, setColor] = useState<HighlightColor | "custom">(
    mark.customColor ? "custom" : mark.color,
  );
  const [style, setStyle] = useState<HighlightStyle>(mark.style ?? "fill");
  const [tagInput, setTagInput] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const { run, busy, status } = useProfileAction();
  const dirty =
    !readonlyLibrary &&
    (note !== mark.note ||
      color !== (mark.customColor ? "custom" : mark.color) ||
      style !== (mark.style ?? "fill"));

  const key = markKey(mark);
  const discard = useCallback(() => {
    setNote(mark.note);
    setColor(mark.customColor ? "custom" : mark.color);
    setStyle(mark.style ?? "fill");
    setConfirmDelete(false);
    setTagInput("");
  }, [mark.note, mark.color, mark.customColor, mark.style]);

  useEffect(discard, [discard]);
  useLayoutEffect(() => {
    onEditingChange(dirty ? key : null);
  }, [dirty, key, onEditingChange]);
  useImperativeHandle(ref, () => ({ dirty, busy, revision: Symbol(), discard }), [
    dirty,
    busy,
    discard,
    note,
    color,
    style,
  ]);

  const swatch = HIGHLIGHT_SWATCHES.find(
    (item) => item.color === (color === "custom" ? mark.color : color),
  );
  const accentHex =
    color === "custom"
      ? (mark.customColor ?? (isDark ? swatch?.nightHex : swatch?.dayHex))
      : isDark
        ? swatch?.nightHex
        : swatch?.dayHex;
  const removed = mark.anchorState === "detached" || !mark.bookId?.trim();
  const tags = meta?.tags ?? [];

  async function save() {
    if (readonlyLibrary || busy) return;
    const source = { ...mark, style };
    if (color !== "custom") delete source.customColor;
    const done = await run("正在保存…", "", "保存失败，修改仍在，请重试。", () =>
      onUpdateMark(source, {
        note: note.trim(),
        color: color === "custom" ? mark.color : color,
        visibility: mark.visibility,
      }),
    );
    if (done) onNotify("笔记已保存", "success");
  }

  async function remove() {
    if (readonlyLibrary || busy) return;
    const done = await run("正在删除…", "", "删除失败，请重试。", () =>
      onDeleteMark(mark.id, mark.partition),
    );
    if (done) {
      discard();
      onNotify("笔记已删除", "success");
      onDeleted();
    }
  }

  function addTag() {
    const clean = tagInput.trim().replace(/^#+/, "");
    if (!clean) return;
    onSaveTags([...tags, clean]);
    setTagInput("");
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--bg-sheet)]">
      {/* Detail header */}
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-hair)] px-5 py-3 lg:px-8">
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={onBackMobile}
            className="ps-ui-label inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center gap-1 border-0 bg-transparent px-1 text-[13px] text-[var(--ink-secondary)] lg:hidden"
          >
            <Icon name="chevron-left" size={18} />
            返回列表
          </button>
          <span className="ps-ui-label truncate text-[12px] text-[var(--ink-muted)]">
            {readonlyLibrary
              ? "破晓文库划线"
              : removed
                ? "原书已移除 · 独立笔记"
                : mark.anchorState === "needs_relocation"
                  ? "原文位置已变化"
                  : formatShortDate(mark.updatedAt || mark.createdAt) || "阅读笔记"}
          </span>
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            aria-label={meta?.starred ? "取消收藏" : "收藏此笔记"}
            aria-pressed={Boolean(meta?.starred)}
            onClick={onToggleStar}
            className="flex min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center rounded-[var(--ps-radius-control)] border-0 bg-transparent text-[var(--ink-secondary)] hover:bg-[var(--bg-whisper)]"
          >
            <Icon
              name="star"
              size={17}
              className={meta?.starred ? "text-[var(--accent-vermilion-ink)]" : ""}
            />
          </button>
          {onOpenExcerpt && (
            <button
              type="button"
              onClick={onOpenExcerpt}
              className="ps-ui-label inline-flex min-h-[44px] cursor-pointer items-center gap-1.5 rounded-[var(--ps-radius-control)] border-0 bg-transparent px-2.5 text-[13px] text-[var(--ink-secondary)] hover:bg-[var(--bg-whisper)] hover:text-[var(--ink-primary)]"
            >
              <Icon name="image" size={15} />
              书摘图
            </button>
          )}
          {onOpenLocation && (
            <button
              type="button"
              onClick={onOpenLocation}
              className="ps-ui-label inline-flex min-h-[44px] cursor-pointer items-center gap-1.5 rounded-[var(--ps-radius-control)] border-0 bg-transparent px-2.5 text-[13px] text-[var(--accent-vermilion-ink)] hover:bg-[var(--bg-whisper)]"
            >
              <Icon name="arrow-right" size={15} />
              跳回原文
            </button>
          )}
        </div>
      </header>

      {/* Scrollable reading desk */}
      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-6 lg:px-10 lg:py-8">
        <div className="mx-auto max-w-[42em] space-y-6">
          {/* Book & chapter colophon */}
          <div className="space-y-1">
            <h2 className="ps-display-title m-0 text-[20px] leading-snug text-[var(--ink-primary)]">
              {mark.bookTitle ? `《${mark.bookTitle}》` : removed ? "原书已移除" : "未命名书籍"}
            </h2>
            <p className="ps-ui-label m-0 text-[13px] text-[var(--ink-secondary)]">
              {[mark.bookAuthor, mark.chapterTitle].filter(Boolean).join(" · ") || "无章节信息"}
            </p>
          </div>

          {/* Quoted passage in Zhuque Fangsong marginalia feel */}
          {mark.exact?.trim() && (
            <figure className="m-0">
              <figcaption className="ps-ui-label mb-2 text-[12px] text-[var(--ink-muted)]">
                摘录原文
              </figcaption>
              <blockquote
                className="ps-marginalia m-0 border-l-2 bg-[var(--bg-whisper)]/45 py-3 pr-4 pl-4 text-[16px] leading-[1.9] whitespace-pre-wrap text-[var(--ink-primary)]"
                style={{ borderColor: accentHex }}
              >
                {mark.exact}
              </blockquote>
            </figure>
          )}

          {/* Note reflection editor */}
          {readonlyLibrary ? (
            <p className="ps-ui-label m-0 rounded-[var(--ps-radius-control)] border border-[var(--border-hair)] bg-[var(--bg-whisper)]/40 px-4 py-3 text-[13px] text-[var(--ink-secondary)]">
              此条目来自破晓文库本地划线，可收藏、打标签、生成书摘图与统一导出。
            </p>
          ) : (
            <div className="space-y-3">
              <div className="flex items-baseline justify-between gap-2">
                <label
                  htmlFor="ps-note-desk-editor"
                  className="ps-ui-label text-[12px] text-[var(--ink-muted)]"
                >
                  我的笔记
                </label>
                {dirty && (
                  <span className="ps-ui-label text-[12px] text-[var(--accent-vermilion-ink)]">
                    未保存修改 · Ctrl/⌘ + Enter 保存
                  </span>
                )}
              </div>
              <textarea
                id="ps-note-desk-editor"
                rows={6}
                disabled={busy}
                value={note}
                placeholder="写下你的思考、旁批或延伸线索…"
                onChange={(e) => setNote(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && dirty) {
                    e.preventDefault();
                    void save();
                  }
                }}
                className="ps-prose w-full resize-y rounded-[var(--ps-radius-control)] border border-[var(--border-control)] bg-[var(--bg-page)] px-4 py-3 text-[15.5px] leading-[1.85] text-[var(--ink-primary)] focus-visible:outline-2 focus-visible:outline-[var(--accent-vermilion)] focus-visible:outline-offset-2"
              />

              {/* Highlight color & line style strip */}
              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border-hair)] pt-3">
                <div
                  className="flex flex-wrap items-center gap-1.5"
                  role="group"
                  aria-label="划线颜色"
                >
                  {HIGHLIGHT_SWATCHES.map((item) => {
                    const active = color === item.color;
                    return (
                      <button
                        key={item.color}
                        type="button"
                        aria-pressed={active}
                        onClick={() => setColor(item.color)}
                        className="ps-ui-label inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center gap-1.5 rounded-[var(--ps-radius-control)] border px-3 text-[12px]"
                        style={{
                          borderColor: active ? "var(--accent-vermilion)" : "var(--border-hair)",
                          backgroundColor: active ? "var(--bg-whisper)" : "transparent",
                          color: active ? "var(--ink-primary)" : "var(--ink-secondary)",
                        }}
                      >
                        <span
                          aria-hidden
                          className="size-2.5 rounded-[2px]"
                          style={{ backgroundColor: isDark ? item.nightHex : item.dayHex }}
                        />
                        {item.label}
                      </button>
                    );
                  })}
                  {mark.customColor && (
                    <button
                      type="button"
                      aria-pressed={color === "custom"}
                      onClick={() => setColor("custom")}
                      className="ps-ui-label inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center gap-1.5 rounded-[var(--ps-radius-control)] border px-3 text-[12px]"
                      style={{
                        borderColor:
                          color === "custom" ? "var(--accent-vermilion)" : "var(--border-hair)",
                        backgroundColor: color === "custom" ? "var(--bg-whisper)" : "transparent",
                      }}
                    >
                      <span
                        aria-hidden
                        className="size-2.5 rounded-[2px]"
                        style={{ backgroundColor: mark.customColor }}
                      />
                      自选色
                    </button>
                  )}
                </div>
                <div className="flex items-center gap-1" role="group" aria-label="划线样式">
                  {HIGHLIGHT_STYLES.map((item) => {
                    const active = style === item.style;
                    return (
                      <button
                        key={item.style}
                        type="button"
                        aria-pressed={active}
                        onClick={() => setStyle(item.style)}
                        className="ps-ui-label min-h-[44px] min-w-[44px] cursor-pointer rounded-[var(--ps-radius-control)] border px-3 text-[12px]"
                        style={{
                          borderColor: active ? "var(--accent-vermilion)" : "var(--border-hair)",
                          backgroundColor: active ? "var(--bg-whisper)" : "transparent",
                          color: active ? "var(--ink-primary)" : "var(--ink-secondary)",
                        }}
                      >
                        {item.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          )}

          {/* Flat tags strip (restrained washi hairline tags) */}
          <div className="space-y-2 border-t border-[var(--border-hair)] pt-4">
            <span className="ps-ui-label block text-[12px] text-[var(--ink-muted)]">标签</span>
            <div className="flex flex-wrap items-center gap-2">
              {tags.map((tag) => (
                <span
                  key={tag}
                  className="ps-ui-label inline-flex items-center gap-1 rounded-[var(--ps-radius-control)] border border-[var(--border-hair)] bg-[var(--bg-whisper)]/55 px-2.5 py-1 text-[12px] text-[var(--ink-primary)]"
                >
                  #{tag}
                  <button
                    type="button"
                    aria-label={`移除标签 ${tag}`}
                    onClick={() => onSaveTags(tags.filter((t) => t !== tag))}
                    className="ml-0.5 inline-flex cursor-pointer items-center border-0 bg-transparent p-0.5 text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                  >
                    <Icon name="x" size={12} />
                  </button>
                </span>
              ))}
              {tags.length < 8 && (
                <form
                  className="inline-flex items-center gap-1.5"
                  onSubmit={(e) => {
                    e.preventDefault();
                    addTag();
                  }}
                >
                  <input
                    type="text"
                    maxLength={16}
                    placeholder="+ 添加标签"
                    aria-label="添加笔记标签"
                    value={tagInput}
                    onChange={(e) => setTagInput(e.target.value)}
                    className="ps-ui-label h-8 w-28 rounded-[var(--ps-radius-control)] border border-[var(--border-hair)] bg-transparent px-2 text-[12px] text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)]"
                  />
                  {tagInput.trim() && (
                    <button
                      type="submit"
                      className="ps-ui-label h-8 cursor-pointer rounded-[var(--ps-radius-control)] border border-[var(--border-control)] bg-transparent px-2.5 text-[12px] text-[var(--ink-primary)]"
                    >
                      添加
                    </button>
                  )}
                </form>
              )}
            </div>
          </div>

          {status}

          {/* Bottom desk actions */}
          {!readonlyLibrary && (
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border-hair)] pt-4">
              {confirmDelete ? (
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    role="alert"
                    className="ps-ui-label text-[13px] text-[var(--accent-vermilion-ink)]"
                  >
                    删除后不可恢复，确认删除？
                  </span>
                  <button
                    type="button"
                    className="ps-ui-label min-h-[40px] cursor-pointer rounded-[var(--ps-radius-control)] border border-[var(--border-control)] bg-transparent px-3 text-[13px] text-[var(--ink-primary)]"
                    onClick={() => setConfirmDelete(false)}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    className="ps-ui-label min-h-[40px] cursor-pointer rounded-[var(--ps-radius-control)] border border-[var(--accent-vermilion)] bg-transparent px-3 text-[13px] text-[var(--accent-vermilion-ink)]"
                    onClick={() => void remove()}
                  >
                    确认删除
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setConfirmDelete(true)}
                  className="ps-ui-label min-h-[44px] cursor-pointer border-0 bg-transparent px-2 text-[13px] text-[var(--ink-muted)] hover:text-[var(--accent-vermilion-ink)]"
                >
                  删除此条笔记
                </button>
              )}
              <button
                type="button"
                disabled={busy || !dirty}
                onClick={() => void save()}
                className="ps-cta ps-cta--compact min-h-[44px] px-5 disabled:opacity-45"
              >
                {busy ? "保存中…" : dirty ? "保存修改" : "已保存"}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

const emptyMarks: readonly ReaderHighlightMark[] = [];

function useLibraryMarks(scope: string | null | undefined) {
  const [snapshot, setSnapshot] = useState<{
    scope: typeof scope;
    marks: readonly ReaderHighlightMark[];
  } | null>(null);
  useEffect(() => {
    // Give the native dialog a paint before enumerating storage.
    let frame: number;
    function schedule() {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => {
          setSnapshot({ scope, marks: loadLibraryLocalMarks(scope) });
        });
      });
    }
    function storageChanged(event: StorageEvent) {
      if (event.key === null || event.key.startsWith("ps_local_marks_v2:")) schedule();
    }
    schedule();
    window.addEventListener("storage", storageChanged);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("storage", storageChanged);
    };
  }, [scope]);
  return snapshot && snapshot.scope === scope ? snapshot.marks : null;
}

export function AllNotesSheet({
  marks: source = emptyMarks,
  books: shelf,
  session,
  savePng,
  onSharePng,
  onCopyPng,
  onClose,
  onOpenBookAtLocation,
  onNavigateLocation,
  ...actions
}: Props) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const deskRef = useRef<DeskEditorHandle>(null);

  const [collection, setCollection] = useState<NoteCollection>("all");
  const [query, setQuery] = useState("");
  const [color, setColor] = useState<HighlightColor | "custom" | "all">("all");
  const [styleFilter, setStyleFilter] = useState<HighlightStyle | "all">("all");
  const [book, setBook] = useState("");
  const [chapter, setChapter] = useState("");
  const [tagFilter, setTagFilter] = useState("");
  const [kind, setKind] = useState<NoteKind>("all");
  const [sort, setSort] = useState<NoteSortMode>("recent");
  const [showFilters, setShowFilters] = useState(false);
  const [showExportPanel, setShowExportPanel] = useState(false);
  const [exportFormat, setExportFormat] = useState<NotesExportFormat>("markdown");
  const [includeQuotes, setIncludeQuotes] = useState(true);
  const [includeMeta, setIncludeMeta] = useState(true);
  const [includeTagsAndStyle, setIncludeTagsAndStyle] = useState(true);
  const [metaMap, setMetaMap] = useState<Record<string, NoteMetaRecord>>(() => getAllNoteMeta());

  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const owner = JSON.stringify([session?.authenticated, session?.accountScope, session?.userId]);
  const { pending, request, take, dismiss, invalidate } = useConfirmIntent<{
    owner: string;
    source: string;
    revision: symbol;
    exit: NoteExit;
  }>();
  useLayoutEffect(() => invalidate, [owner, invalidate]);
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false);
  const [excerptKey, setExcerptKey] = useState<string | null>(null);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!dialog.open) {
      if (typeof dialog.showModal === "function") dialog.showModal();
      else dialog.setAttribute("open", "");
    }
    return () => {
      if (dialog.open) {
        if (typeof dialog.close === "function") dialog.close();
        else dialog.removeAttribute("open");
      }
    };
  }, []);

  const libraryMarks = useLibraryMarks(session?.accountScope);
  const combinedSource = useMemo(
    () => (libraryMarks?.length ? [...source, ...libraryMarks] : source),
    [source, libraryMarks],
  );

  const { marks, books, bookCounts } = useMemo(() => {
    const revoked = new Set(
      shelf?.filter((item) => item.coReadingTakenDown).map((item) => item.id),
    );
    if (!revoked.size) return indexNotes(combinedSource);
    return indexNotes(
      combinedSource.map((mark) => {
        if (!mark.bookId || !revoked.has(mark.bookId) || mark.partition === "personal") return mark;
        const note = { ...mark };
        delete note.spans;
        return {
          ...note,
          anchorState: "detached" as const,
          bookId: null,
          bookTitle: "",
          bookAuthor: "",
          chapterTitle: "",
          chapterKey: "",
          prefix: "",
          suffix: "",
          exact: "",
          originLabel: "",
        };
      }),
    );
  }, [combinedSource, shelf]);

  const allTags = useMemo(() => {
    const tally = new Map<string, number>();
    for (const mark of marks) {
      const tags = metaMap[noteMetaKey(mark)]?.tags ?? [];
      for (const t of tags) tally.set(t, (tally.get(t) ?? 0) + 1);
    }
    return [...tally.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "zh"));
  }, [marks, metaMap]);

  const chaptersForBook = useMemo(() => {
    if (!book) return [];
    const seen = new Set<string>();
    for (const m of marks) {
      if ((bookKey(m) ?? "原书已移除") === book) {
        const label = m.chapterTitle || m.chapterKey;
        if (label) seen.add(label);
      }
    }
    return [...seen];
  }, [marks, book]);

  const collectionCounts = useMemo(() => {
    const cutoff = Date.now() - 14 * 86400_000;
    let starred = 0;
    let recent = 0;
    let unanchored = 0;
    let library = 0;
    for (const m of marks) {
      if (metaMap[noteMetaKey(m)]?.starred) starred++;
      const ts = Date.parse(m.updatedAt || m.createdAt || "");
      if (Number.isFinite(ts) && ts >= cutoff) recent++;
      if (isUnanchoredMark(m)) unanchored++;
      if (isLibraryMark(m)) library++;
    }
    return { all: marks.length, starred, recent, unanchored, library };
  }, [marks, metaMap]);

  const deferredQuery = useDeferredValue(query);
  const updating = query !== deferredQuery || libraryMarks === null;
  const search = useMemo(() => noteSearch(deferredQuery), [deferredQuery]);
  const results = useMemo(
    () =>
      filterNotes(marks, {
        book,
        chapter,
        collection,
        color,
        style: styleFilter,
        tag: tagFilter,
        kind,
        sort,
        meta: metaMap,
        search,
      }),
    [marks, book, chapter, collection, color, styleFilter, tagFilter, kind, sort, metaMap, search],
  );

  const activeMark = useMemo(() => {
    // A filter or the delayed library scan must not replace an unsaved editor.
    // Only retain the key, so takedown and account changes still apply immediately.
    if (editingKey) {
      const edited = marks.find((m) => markKey(m) === editingKey);
      if (edited) return edited;
    }
    if (selectedKey) {
      const found = results.find((m) => markKey(m) === selectedKey);
      if (found) return found;
    }
    return results[0];
  }, [results, selectedKey, editingKey, marks]);
  const activeKey = activeMark && markKey(activeMark);

  const excerpt = useMemo(() => {
    if (!excerptKey) return undefined;
    const target = results.find((m) => markKey(m) === excerptKey);
    return target?.exact?.trim() ? target : undefined;
  }, [results, excerptKey]);

  const { run: runExport, busy: saving, status: exportStatus } = useProfileAction();
  const exportMarks = useMemo(() => {
    if (!showExportPanel || updating) return [];
    return results.flatMap((mark) => {
      const removed = mark.anchorState === "detached" || !mark.bookId;
      if (includeQuotes && !removed) return [mark];
      if (!mark.note?.trim()) return [];
      return [
        {
          ...mark,
          exact: "",
          ...(removed && { bookId: null, bookTitle: "", bookAuthor: "", chapterTitle: "" }),
        },
      ];
    });
  }, [showExportPanel, updating, includeQuotes, results]);

  const activeFilterCount =
    (kind !== "all" ? 1 : 0) +
    (color !== "all" ? 1 : 0) +
    (styleFilter !== "all" ? 1 : 0) +
    (chapter ? 1 : 0) +
    (sort !== "recent" ? 1 : 0);

  const sourceBook = excerpt && shelf?.find((item) => item.id === excerpt.bookId);
  const personalNote =
    sourceBook?.origin === "local" || (!sourceBook && excerpt?.partition === "personal");
  const available =
    !sourceBook?.coReadingTakenDown &&
    (personalNote || (!!excerpt?.bookId?.trim() && (!shelf || !!sourceBook)));
  const canShareNote = available && !!excerpt?.note?.trim();

  const guard = useCallback(
    (exit: NoteExit) => {
      const editor = deskRef.current;
      if (editor?.busy) return false;
      if (!editor?.dirty || !activeKey) return true;
      request({ owner, source: activeKey, revision: editor.revision, exit });
      return false;
    },
    [activeKey, owner, request],
  );

  const selectNote = useCallback(
    (target: string) => {
      if (target !== activeKey && !guard({ kind: "switch", target })) return;
      setSelectedKey(target);
      setMobileDetailOpen(true);
    },
    [activeKey, guard],
  );

  function returnToList() {
    if (guard({ kind: "back" })) setMobileDetailOpen(false);
  }

  function closeWorkspace() {
    if (guard({ kind: "close" })) onClose();
  }

  function guardedClose() {
    if (excerptKey) setExcerptKey(null);
    else if (mobileDetailOpen && !window.matchMedia?.("(min-width: 1024px)").matches)
      returnToList();
    else closeWorkspace();
  }
  useBackHandler(true, guardedClose);

  function approveExit(id: number) {
    const intent = take(id);
    const editor = deskRef.current;
    if (
      !intent ||
      intent.owner !== owner ||
      intent.source !== activeKey ||
      !editor?.dirty ||
      editor.busy ||
      editor.revision !== intent.revision ||
      !activeMark
    )
      return;

    const { exit } = intent;
    switch (exit.kind) {
      case "back":
        editor.discard();
        setMobileDetailOpen(false);
        break;
      case "close":
        onClose();
        break;
      case "location":
        if (!isLibraryMark(activeMark) && canOpenNoteLocation(activeMark))
          openNoteLocation(activeMark);
        break;
      case "switch":
        if (!results.some((mark) => markKey(mark) === exit.target)) return;
        setEditingKey(null);
        setSelectedKey(exit.target);
        setMobileDetailOpen(true);
        break;
    }
  }

  const { isDark } = actions;
  const noteRows = useMemo(() => {
    function highlight(value: string) {
      return search.split(value).map(({ text, matched }, index) =>
        matched ? (
          <mark key={index} className="profile-note-match">
            {text}
          </mark>
        ) : (
          text
        ),
      );
    }

    return results.map((m) => {
      const key = markKey(m);
      const isActive = activeKey === key;
      const swatch = HIGHLIGHT_SWATCHES.find((item) => item.color === m.color);
      const info = metaMap[noteMetaKey(m)];
      const borderHex = m.customColor ?? (isDark ? swatch?.nightHex : swatch?.dayHex);
      return (
        <button
          key={key}
          type="button"
          aria-current={isActive ? "true" : undefined}
          onClick={() => selectNote(key)}
          className="profile-note-row block w-full cursor-pointer border-0 border-l-2 bg-transparent px-4 py-3.5 text-left transition-colors hover:bg-[var(--bg-whisper)]/45"
          style={{
            borderLeftColor: isActive ? "var(--accent-vermilion)" : "transparent",
            backgroundColor: isActive ? "var(--bg-whisper)" : "transparent",
          }}
        >
          <div className="flex items-baseline justify-between gap-2">
            <span className="ps-display-title min-w-0 truncate text-[14.5px] text-[var(--ink-primary)]">
              {m.bookTitle ? highlight(`《${m.bookTitle}》`) : "原书已移除"}
            </span>
            <span className="ps-ui-label ps-tabular shrink-0 text-[11.5px] text-[var(--ink-muted)]">
              {info?.starred ? "★ " : ""}
              {formatShortDate(m.updatedAt || m.createdAt)}
            </span>
          </div>
          {m.chapterTitle && (
            <p className="ps-ui-label m-0 mt-0.5 truncate text-[12px] text-[var(--ink-muted)]">
              {highlight(m.chapterTitle)}
            </p>
          )}
          {m.exact?.trim() && (
            <p
              className="ps-marginalia m-0 mt-2 line-clamp-2 border-l-2 pl-2.5 text-[13.5px] leading-relaxed text-[var(--ink-secondary)]"
              style={{ borderColor: borderHex }}
            >
              {highlight(m.exact)}
            </p>
          )}
          {m.note?.trim() && (
            <p className="ps-prose m-0 mt-1.5 line-clamp-2 text-[13.5px] leading-relaxed text-[var(--ink-primary)]">
              {highlight(m.note)}
            </p>
          )}
          {(info?.tags?.length ?? 0) > 0 && (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {info!.tags!.slice(0, 3).map((t) => (
                <span key={t} className="ps-ui-label text-[11.5px] text-[var(--ink-muted)]">
                  #{t}
                </span>
              ))}
            </div>
          )}
        </button>
      );
    });
  }, [results, activeKey, isDark, metaMap, search, selectNote]);

  function resetAll() {
    setCollection("all");
    setBook("");
    setChapter("");
    setTagFilter("");
    setQuery("");
    setColor("all");
    setStyleFilter("all");
    setKind("all");
    setSort("recent");
  }

  function download() {
    const count = exportMarks.length;
    if (saving || updating || !count) return;
    const opts: NotesExportOptions = { includeQuotes, includeMeta, includeTagsAndStyle };
    void runExport(
      `正在导出 ${count} 条笔记…`,
      (result) => {
        if (result.status === "blocked" && result.reason === "account-quote")
          return {
            state: "error",
            message: "共读原文需要再次核对。请关闭「包含原文书摘」后重试，自己的笔记仍可导出。",
          };
        if (result.status === "cancelled") return { state: "neutral", message: "已取消导出。" };
        return { state: "success", message: `已导出 ${count} 条笔记。` };
      },
      "导出失败，请确认账号、书籍状态和存储空间后重试。",
      () => exportSelection(exportMarks, exportFormat, opts, metaMap, session),
    );
  }

  function openNoteLocation(m: ReaderHighlightMark) {
    if (!m.bookId || !onOpenBookAtLocation) return;
    const location: ReaderNoteLocation = {
      paragraphIndex: m.paragraphIndex,
      startUtf16: m.startUtf16,
      endUtf16: m.endUtf16,
      exact: m.exact,
      ...(m.spans && { spans: m.spans }),
      chapterKey: m.chapterKey,
      status: m.anchorState,
    };
    onClose();
    onOpenBookAtLocation(m.bookId, m.chapterIndex, location);
    onNavigateLocation?.({
      bookId: m.bookId,
      chapterIndex: m.chapterIndex,
      ...location,
    });
  }

  return (
    <>
      <dialog
        ref={dialogRef}
        aria-label="全部笔记与划线"
        className="fixed inset-0 z-50 m-0 flex h-dvh max-h-none w-full max-w-none items-stretch justify-center border-0 bg-transparent p-0 lg:items-center lg:p-6"
        onCancel={(event) => {
          if (event.target !== event.currentTarget) return;
          event.preventDefault();
          guardedClose();
        }}
      >
        <div
          aria-hidden="true"
          className="fixed inset-0 bg-[var(--ps-scrim,rgba(11,11,12,0.52))]"
          onClick={guardedClose}
        />
        <section
          className="relative z-10 flex h-full w-full flex-col overflow-hidden bg-[var(--bg-sheet)] text-[var(--ink-primary)] lg:h-[88dvh] lg:max-w-[1320px] lg:rounded-2xl lg:border lg:border-[var(--border-hair)] lg:shadow-[var(--ps-shadow-float)]"
          style={{
            paddingTop: "var(--ps-safe-top, 0px)",
            paddingBottom: "var(--ps-safe-bottom, 0px)",
          }}
        >
          {/* Serene Top Bar */}
          <header className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--border-hair)] px-4 py-3 lg:px-6">
            <div className="flex min-w-0 items-baseline gap-2.5">
              <h1 className="ps-display-title m-0 text-[19px] font-medium text-[var(--ink-primary)]">
                笔记与划线
              </h1>
              <span className="ps-ui-label ps-tabular text-[12px] text-[var(--ink-muted)]">
                共 {marks.length} 条
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              {marks.length > 0 && (
                <button
                  type="button"
                  aria-expanded={showExportPanel}
                  onClick={() => setShowExportPanel((v) => !v)}
                  className="ps-ui-label inline-flex min-h-[44px] cursor-pointer items-center gap-1.5 rounded-[var(--ps-radius-control)] border border-[var(--border-hair)] bg-transparent px-3 text-[13px] text-[var(--ink-primary)] hover:bg-[var(--bg-whisper)]"
                >
                  <Icon name="download" size={15} />
                  导出
                </button>
              )}
              <button
                type="button"
                aria-label="关闭笔记工作区"
                onClick={closeWorkspace}
                className="flex min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center rounded-[var(--ps-radius-control)] border-0 bg-transparent text-[var(--ink-secondary)] hover:bg-[var(--bg-whisper)]"
              >
                <Icon name="x" size={19} />
              </button>
            </div>
          </header>

          {/* Optional Export Bar */}
          {showExportPanel && marks.length > 0 && (
            <div className="shrink-0 border-b border-[var(--border-hair)] bg-[var(--bg-whisper)]/45 px-4 py-3 lg:px-6">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div
                  className="flex flex-wrap items-center gap-2"
                  role="group"
                  aria-label="导出格式"
                >
                  <span className="ps-ui-label text-[12px] text-[var(--ink-secondary)]">格式</span>
                  {(
                    [
                      ["markdown", "Markdown (.md)"],
                      ["txt", "纯文本 (.txt)"],
                      ["json", "结构化 JSON"],
                    ] as const
                  ).map(([fmt, label]) => (
                    <button
                      key={fmt}
                      type="button"
                      aria-pressed={exportFormat === fmt}
                      onClick={() => setExportFormat(fmt)}
                      className="ps-ui-label min-h-[44px] min-w-[44px] cursor-pointer rounded-[var(--ps-radius-control)] border px-3 text-[12px]"
                      style={{
                        borderColor:
                          exportFormat === fmt ? "var(--accent-vermilion)" : "var(--border-hair)",
                        backgroundColor: exportFormat === fmt ? "var(--bg-sheet)" : "transparent",
                        color: exportFormat === fmt ? "var(--ink-primary)" : "var(--ink-secondary)",
                      }}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <div className="flex flex-wrap items-center gap-4">
                  <ProfileSwitch
                    label="包含原文书摘"
                    checked={includeQuotes}
                    onChange={setIncludeQuotes}
                    disabled={saving}
                  />
                  <ProfileSwitch
                    label="书名与章节"
                    checked={includeMeta}
                    onChange={setIncludeMeta}
                    disabled={saving}
                  />
                  <ProfileSwitch
                    label="标签与样式"
                    checked={includeTagsAndStyle}
                    onChange={setIncludeTagsAndStyle}
                    disabled={saving}
                  />
                  <button
                    type="button"
                    disabled={updating || !exportMarks.length || saving}
                    onClick={download}
                    className="ps-cta ps-cta--compact"
                  >
                    {saving
                      ? "导出中…"
                      : updating
                        ? "正在更新…"
                        : `导出当前 ${exportMarks.length} 条`}
                  </button>
                </div>
              </div>
              {exportStatus && <div className="mt-2">{exportStatus}</div>}
            </div>
          )}

          {/* Workspace Body */}
          {!marks.length && !libraryMarks ? (
            <p role="status" className="profile-hint p-4">
              正在读取文库划线…
            </p>
          ) : !marks.length ? (
            <div className="flex flex-1 items-center justify-center">
              <NotesEmptyState
                title="案头尚未记下笔记"
                description="在阅读正文时选中文字，即可划线或写下旁批；移出书架后，你的划线与笔记仍会完整保留在这里。"
              />
            </div>
          ) : (
            <div className="flex min-h-0 flex-1 divide-x divide-[var(--border-hair)]">
              {/* Pane 1 (Desktop >= 1024px): Quiet Left Spine */}
              <aside
                aria-label="笔记分类与书目"
                className="hidden w-[228px] shrink-0 flex-col overflow-y-auto bg-[var(--bg-whisper)]/35 py-4 lg:flex"
              >
                <nav className="space-y-0.5 px-2" aria-label="视图">
                  {COLLECTIONS.map((item) => {
                    const active = collection === item.key && !book && !tagFilter;
                    const count = collectionCounts[item.key];
                    return (
                      <button
                        key={item.key}
                        type="button"
                        aria-current={active ? "page" : undefined}
                        onClick={() => {
                          setCollection(item.key);
                          setBook("");
                          setChapter("");
                          setTagFilter("");
                        }}
                        className="ps-ui-label flex min-h-[44px] w-full cursor-pointer items-center justify-between rounded-[var(--ps-radius-control)] border-0 border-l-2 bg-transparent px-3 text-left text-[13px]"
                        style={{
                          borderLeftColor: active ? "var(--accent-vermilion)" : "transparent",
                          backgroundColor: active ? "var(--bg-sheet)" : "transparent",
                          color: active ? "var(--ink-primary)" : "var(--ink-secondary)",
                          fontWeight: active ? 600 : 500,
                        }}
                      >
                        <span className="truncate">{item.label}</span>
                        <span className="ps-tabular text-[12px] text-[var(--ink-muted)]">
                          {count}
                        </span>
                      </button>
                    );
                  })}
                </nav>

                {books.size > 0 && (
                  <div className="mt-5 border-t border-[var(--border-hair)] px-2 pt-4">
                    <p className="ps-ui-label m-0 mb-1.5 px-3 text-[12px] text-[var(--ink-muted)]">
                      我的书目（{books.size}）
                    </p>
                    <div className="space-y-0.5">
                      {Array.from(books, ([key, title]) => {
                        const active = book === key;
                        return (
                          <button
                            key={key}
                            type="button"
                            onClick={() => {
                              setCollection("all");
                              setTagFilter("");
                              setBook(active ? "" : key);
                              setChapter("");
                            }}
                            className="ps-ui-label flex min-h-[44px] w-full cursor-pointer items-center justify-between gap-2 rounded-[var(--ps-radius-control)] border-0 border-l-2 bg-transparent px-3 text-left text-[13px]"
                            style={{
                              borderLeftColor: active ? "var(--accent-vermilion)" : "transparent",
                              backgroundColor: active ? "var(--bg-sheet)" : "transparent",
                              color: active ? "var(--ink-primary)" : "var(--ink-secondary)",
                            }}
                          >
                            <span className="min-w-0 truncate">{title}</span>
                            <span className="ps-tabular shrink-0 text-[12px] text-[var(--ink-muted)]">
                              {bookCounts.get(key) ?? 0}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                {allTags.length > 0 && (
                  <div className="mt-5 border-t border-[var(--border-hair)] px-2 pt-4">
                    <p className="ps-ui-label m-0 mb-1.5 px-3 text-[12px] text-[var(--ink-muted)]">
                      标签（{allTags.length}）
                    </p>
                    <div className="flex flex-wrap gap-1.5 px-2">
                      {allTags.map(([t, count]) => {
                        const active = tagFilter === t;
                        return (
                          <button
                            key={t}
                            type="button"
                            aria-pressed={active}
                            onClick={() => {
                              setCollection("all");
                              setTagFilter(active ? "" : t);
                            }}
                            className="ps-ui-label min-h-[44px] min-w-[44px] cursor-pointer rounded-[var(--ps-radius-control)] border px-3 text-[12px]"
                            style={{
                              borderColor: active
                                ? "var(--accent-vermilion)"
                                : "var(--border-hair)",
                              backgroundColor: active ? "var(--bg-sheet)" : "transparent",
                              color: active ? "var(--ink-primary)" : "var(--ink-secondary)",
                            }}
                          >
                            #{t} · {count}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </aside>

              {/* Pane 2: Search, Filter & Note Stream (Mobile hides when detail is open) */}
              <div
                className={`${mobileDetailOpen ? "hidden lg:flex" : "flex"} min-h-0 w-full flex-col lg:w-[376px] lg:shrink-0`}
              >
                {/* Mobile Horizontal View Strip */}
                <div className="flex shrink-0 gap-1 overflow-x-auto border-b border-[var(--border-hair)] px-3 py-2 lg:hidden">
                  {COLLECTIONS.map((item) => {
                    const active = collection === item.key && !book && !tagFilter;
                    return (
                      <button
                        key={item.key}
                        type="button"
                        aria-pressed={active}
                        onClick={() => {
                          setCollection(item.key);
                          setBook("");
                          setChapter("");
                          setTagFilter("");
                        }}
                        className="ps-ui-label min-h-[44px] min-w-[44px] shrink-0 cursor-pointer rounded-[var(--ps-radius-control)] border px-3 text-[12px] whitespace-nowrap"
                        style={{
                          borderColor: active ? "var(--accent-vermilion)" : "var(--border-hair)",
                          backgroundColor: active ? "var(--bg-whisper)" : "transparent",
                          color: active ? "var(--ink-primary)" : "var(--ink-secondary)",
                        }}
                      >
                        {item.label} ({collectionCounts[item.key]})
                      </button>
                    );
                  })}
                </div>

                {/* Search & Filter Toolbar */}
                <div className="shrink-0 space-y-2.5 border-b border-[var(--border-hair)] p-3.5">
                  <div className="flex items-center gap-2">
                    <input
                      type="search"
                      aria-label="搜索笔记"
                      placeholder="搜索书名、原文、笔记或标签…"
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      className="ps-ui-label min-h-[44px] min-w-0 flex-1 rounded-[var(--ps-radius-control)] border border-[var(--border-control)] bg-[var(--bg-page)] px-3 text-[13.5px] text-[var(--ink-primary)]"
                    />
                    <button
                      type="button"
                      aria-expanded={showFilters}
                      onClick={() => setShowFilters((v) => !v)}
                      className="ps-ui-label inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-[var(--ps-radius-control)] border border-[var(--border-control)] bg-transparent px-3 text-[12.5px] text-[var(--ink-secondary)]"
                    >
                      <Icon name="sliders" size={15} />
                      {activeFilterCount > 0 ? activeFilterCount : "筛选"}
                    </button>
                  </div>

                  {showFilters && (
                    <div className="space-y-3 rounded-[var(--ps-radius-control)] border border-[var(--border-hair)] bg-[var(--bg-whisper)]/40 p-3">
                      <div className="lg:hidden">
                        <label className="ps-ui-label block text-[12px] text-[var(--ink-muted)]">
                          书籍
                          <select
                            value={book}
                            onChange={(e) => {
                              setBook(e.target.value);
                              setChapter("");
                            }}
                            className="mt-1 min-h-[44px] w-full rounded-[var(--ps-radius-control)] border border-[var(--border-control)] bg-[var(--bg-sheet)] px-3 text-[13px] text-[var(--ink-primary)]"
                          >
                            <option value="">全部书目</option>
                            {Array.from(books, ([k, t]) => (
                              <option key={k} value={k}>
                                {t}
                              </option>
                            ))}
                          </select>
                        </label>
                      </div>
                      {chaptersForBook.length > 1 && (
                        <label className="ps-ui-label block text-[12px] text-[var(--ink-muted)]">
                          章节
                          <select
                            value={chapter}
                            onChange={(e) => setChapter(e.target.value)}
                            className="mt-1 min-h-[44px] w-full rounded-[var(--ps-radius-control)] border border-[var(--border-control)] bg-[var(--bg-sheet)] px-3 text-[13px] text-[var(--ink-primary)]"
                          >
                            <option value="">全部章节</option>
                            {chaptersForBook.map((ch) => (
                              <option key={ch} value={ch}>
                                {ch}
                              </option>
                            ))}
                          </select>
                        </label>
                      )}
                      <div className="flex flex-wrap gap-1.5" role="group" aria-label="类型">
                        {NOTE_KINDS.map(([k, label]) => (
                          <button
                            key={k}
                            type="button"
                            aria-pressed={kind === k}
                            onClick={() => setKind(k)}
                            className="ps-ui-label min-h-[44px] min-w-[44px] cursor-pointer rounded-[var(--ps-radius-control)] border px-3 text-[12px]"
                            style={{
                              borderColor:
                                kind === k ? "var(--accent-vermilion)" : "var(--border-hair)",
                              backgroundColor: kind === k ? "var(--bg-sheet)" : "transparent",
                            }}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                      <div className="flex flex-wrap gap-1.5" role="group" aria-label="颜色">
                        {(["all", "red", "green", "yellow", "gray", "custom"] as const).map((c) => {
                          const sw = HIGHLIGHT_SWATCHES.find((s) => s.color === c);
                          const label =
                            c === "all" ? "全部色" : c === "custom" ? "自选色" : (sw?.label ?? c);
                          return (
                            <button
                              key={c}
                              type="button"
                              aria-pressed={color === c}
                              onClick={() => setColor(c)}
                              className="ps-ui-label inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center gap-1.5 rounded-[var(--ps-radius-control)] border px-3 text-[12px]"
                              style={{
                                borderColor:
                                  color === c ? "var(--accent-vermilion)" : "var(--border-hair)",
                                backgroundColor: color === c ? "var(--bg-sheet)" : "transparent",
                              }}
                            >
                              {sw && (
                                <span
                                  aria-hidden
                                  className="size-2 rounded-[2px]"
                                  style={{
                                    backgroundColor: actions.isDark ? sw.nightHex : sw.dayHex,
                                  }}
                                />
                              )}
                              {label}
                            </button>
                          );
                        })}
                      </div>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex gap-1" role="group" aria-label="划线样式">
                          {(["all", "fill", "line", "wave"] as const).map((s) => (
                            <button
                              key={s}
                              type="button"
                              aria-pressed={styleFilter === s}
                              onClick={() => setStyleFilter(s)}
                              className="ps-ui-label min-h-[44px] min-w-[44px] cursor-pointer rounded-[var(--ps-radius-control)] border px-3 text-[12px]"
                              style={{
                                borderColor:
                                  styleFilter === s
                                    ? "var(--accent-vermilion)"
                                    : "var(--border-hair)",
                                backgroundColor:
                                  styleFilter === s ? "var(--bg-sheet)" : "transparent",
                              }}
                            >
                              {{ all: "全部样式", fill: "底色", line: "直线", wave: "波浪线" }[s]}
                            </button>
                          ))}
                        </div>
                        <button
                          type="button"
                          onClick={() => setSort(sort === "recent" ? "book_order" : "recent")}
                          className="ps-ui-label min-h-[44px] cursor-pointer border-0 bg-transparent px-2 text-[12px] text-[var(--accent-vermilion-ink)]"
                        >
                          {sort === "recent" ? "排序：最近编辑" : "排序：书内顺序"}
                        </button>
                      </div>
                      {activeFilterCount > 0 && (
                        <button
                          type="button"
                          onClick={resetAll}
                          className="ps-ui-label cursor-pointer border-0 bg-transparent p-0 text-[12px] text-[var(--ink-muted)] underline underline-offset-4"
                        >
                          清除全部筛选
                        </button>
                      )}
                    </div>
                  )}
                </div>

                {/* Note List Stream */}
                <div
                  aria-busy={updating}
                  className="min-h-0 flex-1 overflow-y-auto divide-y divide-[var(--border-hair)]"
                >
                  {!results.length ? (
                    <NotesEmptyState
                      title="没有匹配的笔记"
                      description="换个关键词，或清除当前筛选条件。"
                      action={
                        <button
                          type="button"
                          className="ps-cta ps-cta--compact"
                          style={CONTROL_RADIUS_STYLE}
                          onClick={resetAll}
                        >
                          清除筛选
                        </button>
                      }
                    />
                  ) : (
                    noteRows
                  )}
                </div>
              </div>

              {/* Pane 3: Desk Detail & Multi-Line Editor */}
              <div
                className={`${mobileDetailOpen ? "flex" : "hidden lg:flex"} min-h-0 flex-1 flex-col`}
              >
                {activeMark ? (
                  <NoteDetailPane
                    key={activeKey}
                    ref={deskRef}
                    mark={activeMark}
                    meta={metaMap[noteMetaKey(activeMark)]}
                    isDark={actions.isDark}
                    onToggleStar={() => setMetaMap(toggleNoteStar(activeMark))}
                    onSaveTags={(tags) => setMetaMap(setNoteTags(activeMark, tags))}
                    onUpdateMark={actions.onUpdateMark}
                    onDeleteMark={actions.onDeleteMark}
                    onNotify={actions.onNotify}
                    onBackMobile={returnToList}
                    onEditingChange={setEditingKey}
                    onDeleted={() => {
                      setEditingKey(null);
                      setSelectedKey(null);
                      setMobileDetailOpen(false);
                    }}
                    {...(activeMark.bookId &&
                    !isLibraryMark(activeMark) &&
                    canOpenNoteLocation(activeMark) &&
                    onOpenBookAtLocation
                      ? {
                          onOpenLocation: () => {
                            if (guard({ kind: "location" })) openNoteLocation(activeMark);
                          },
                        }
                      : {})}
                    {...(activeMark.exact?.trim()
                      ? { onOpenExcerpt: () => setExcerptKey(markKey(activeMark)) }
                      : {})}
                  />
                ) : (
                  <div className="flex flex-1 items-center justify-center">
                    <NotesEmptyState
                      title="选择一条笔记阅读或修订"
                      description="左侧按书目、收藏或标签浏览，点选条目即可在此查看完整引文并继续批注。"
                    />
                  </div>
                )}
              </div>
            </div>
          )}
        </section>
      </dialog>

      {pending && (
        <ConfirmDialog
          key={pending.id}
          title="放弃未保存的修改？"
          message="当前笔记的修改尚未保存，放弃后无法恢复。"
          cancelLabel="继续编辑"
          actions={[
            { value: "discard", label: discardLabels[pending.value.exit.kind], tone: "danger" },
          ]}
          onDismiss={() => dismiss(pending.id)}
          onChoose={() => approveExit(pending.id)}
        />
      )}
      {excerpt && (
        <ExcerptCardModal
          open
          onClose={() => setExcerptKey(null)}
          brandKind={
            sourceBook?.origin === "coreading"
              ? "coreading"
              : personalNote
                ? "local"
                : "library_work"
          }
          quote={excerpt.exact}
          source={{
            visibility: personalNote
              ? "local"
              : sourceBook?.origin === "coreading"
                ? "circle"
                : "public",
            ...(sourceBook?.origin === "coreading" && {
              bookId: sourceBook.id,
              ...(sourceBook.coReadingScope && { bookScope: sourceBook.coReadingScope }),
              bookKey: sourceBook.coReadingBookId || sourceBook.id,
              bookSlug: sourceBook.coReadingSlug ?? "",
            }),
            available,
            revoked: !!sourceBook?.coReadingTakenDown,
            canShareNote,
            mark: {
              exact: excerpt.exact,
              bookId: excerpt.bookId,
              anchorState: excerpt.anchorState,
            },
          }}
          personalNote={personalNote}
          privateNote={excerpt.visibility === "private_self"}
          bookTitle={excerpt.bookTitle}
          author={excerpt.bookAuthor}
          {...(canShareNote && excerpt.note ? { note: excerpt.note } : {})}
          {...(excerpt.chapterTitle ? { chapterTitle: excerpt.chapterTitle } : {})}
          {...(savePng ? { onSavePng: savePng } : {})}
          {...(onSharePng ? { onSharePng: onSharePng } : {})}
          {...(onCopyPng ? { onCopyPng: onCopyPng } : {})}
        />
      )}
    </>
  );
}

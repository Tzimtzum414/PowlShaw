import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { Icon } from "@/components/primitives";
import { useBackHandler } from "@/ports/client-port";
import { CustomColorButton, MarkColorPicker } from "./MarkColorPicker";
import type { CustomMarkColor } from "@powlshaw/contracts";
import { HIGHLIGHT_SWATCHES, type HighlightColor, type HighlightStyle } from "@/lib/v3-tokens";

export const BUBBLE_BODY_MAX_LENGTH = 1000;
export const PERSONAL_NOTE_MAX_LENGTH = 2000;

export function noteCapabilities(
  coReading: boolean,
  crossParagraph: boolean,
  visibility: "private_self" | "public",
) {
  const canPublish = coReading && !crossParagraph;
  const isPublic = canPublish && visibility === "public";
  return {
    canPublish,
    visibility: isPublic ? ("public" as const) : ("private_self" as const),
    limit: isPublic ? BUBBLE_BODY_MAX_LENGTH : PERSONAL_NOTE_MAX_LENGTH,
  };
}

export interface NoteQuickEditorProps {
  readonly open: boolean;
  readonly isDark: boolean;
  readonly isCoReading: boolean;
  readonly crossParagraph?: boolean;
  readonly published?: boolean;
  readonly quoteText: string;
  readonly initialNote: string;
  readonly initialColor: HighlightColor;
  readonly initialCustomColor: CustomMarkColor | undefined;
  readonly initialStyle: HighlightStyle;
  readonly initialVisibility: "private_self" | "public";
  readonly onSave: (payload: {
    note: string;
    color: HighlightColor;
    customColor: CustomMarkColor | undefined;
    style: HighlightStyle;
    visibility: "private_self" | "public";
  }) => Promise<string | void> | void;
  readonly onDelete?: () => Promise<void> | void;
  readonly onClose: () => void;
}

/**
 * Direct-connect lightweight single-note / co-reading annotation editor (`D7`).
 * Opens smoothly above keyboard/bottom while keeping the reader text & highlight visible.
 */
export function NoteQuickEditor({
  open,
  isDark,
  isCoReading,
  crossParagraph = false,
  published = false,
  quoteText,
  initialNote,
  initialColor,
  initialCustomColor,
  initialStyle,
  initialVisibility,
  onSave,
  onDelete,
  onClose,
}: NoteQuickEditorProps) {
  const [note, setNote] = useState(initialNote);
  const [customColor, setCustomColor] = useState(initialCustomColor);
  const [style, setStyle] = useState(initialStyle);
  const [picking, setPicking] = useState(false);
  const [color, setColor] = useState<HighlightColor>(initialColor);
  const [visibility, setVisibility] = useState<"private_self" | "public">(initialVisibility);
  const [saving, setSaving] = useState(false);
  const inFlight = useRef<symbol | null>(null);
  useLayoutEffect(
    () => () => {
      inFlight.current = null;
    },
    [open],
  );
  const [error, setError] = useState("");
  const [draftSaved, setDraftSaved] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const initialDraftRef = useRef(initialNote);
  // Hash key with FNV-1a and keep in sessionStorage so raw quote text never persists in
  // localStorage across accounts or after a D94 takedown.
  const draftKey = (() => {
    let h = 2166136261;
    const seed = `${isCoReading ? "co" : "loc"}|${initialColor}|${quoteText.length}|${quoteText}`;
    for (let i = 0; i < seed.length; i++) {
      h ^= seed.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return `ps_v3_note_draft_${(h >>> 0).toString(16)}`;
  })();

  useEffect(() => {
    if (!open) return;
    let restored = initialNote;
    try {
      const saved = sessionStorage.getItem(draftKey);
      if (!initialNote.trim() && saved && saved.trim()) {
        restored = saved;
        setDraftSaved(true);
      } else {
        setDraftSaved(false);
      }
    } catch {
      setDraftSaved(false);
    }
    setNote(restored);
    setError("");
    initialDraftRef.current = initialNote;
    setColor(initialColor);
    setCustomColor(initialCustomColor);
    setStyle(initialStyle);
    setVisibility(initialVisibility);
    const id = window.setTimeout(() => textareaRef.current?.focus(), 60);
    return () => window.clearTimeout(id);
  }, [
    open,
    initialNote,
    initialColor,
    initialVisibility,
    initialCustomColor,
    initialStyle,
    draftKey,
  ]);

  useEffect(() => {
    if (!open) return;
    const timer = window.setTimeout(() => {
      try {
        if (note.trim() && note !== initialDraftRef.current) {
          sessionStorage.setItem(draftKey, note);
          setDraftSaved(true);
        } else {
          sessionStorage.removeItem(draftKey);
          setDraftSaved(false);
        }
      } catch {
        /* ignore storage restrictions */
      }
    }, 350);
    return () => window.clearTimeout(timer);
  }, [open, note, draftKey]);

  useLayoutEffect(() => {
    if (!open) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const fallback = dialogRef.current
      ?.closest<HTMLElement>(".ps-reader-root")
      ?.querySelector<HTMLElement>(".reader-stage");
    restoreFocusRef.current = opener;
    return () => {
      const target = opener?.isConnected ? opener : fallback?.isConnected ? fallback : null;
      target?.focus({ preventScroll: true });
      if (restoreFocusRef.current === opener) restoreFocusRef.current = null;
    };
  }, [open]);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!open || !dialog) return;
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
  }, [open]);

  const isDirty =
    note !== initialDraftRef.current ||
    color !== initialColor ||
    customColor !== initialCustomColor ||
    style !== initialStyle ||
    visibility !== initialVisibility;
  const requestClose = () => {
    if (saving || inFlight.current) return;
    if (isDirty && !window.confirm("笔记尚未保存，确定要关闭吗？")) return;
    onClose();
  };

  useBackHandler(open, requestClose);

  if (!open) return null;

  const activeSwatch = HIGHLIGHT_SWATCHES.find((s) => s.color === color) ?? HIGHLIGHT_SWATCHES[0]!;
  const swatchHex = customColor ?? (isDark ? activeSwatch.nightHex : activeSwatch.dayHex);
  const {
    limit,
    canPublish,
    visibility: effectiveVisibility,
  } = noteCapabilities(isCoReading, crossParagraph, visibility);
  const tooLong = note.length > limit;

  const handleSubmit = async (remove = false) => {
    if (saving || inFlight.current || (!remove && tooLong)) return;
    const hasInitialNote = initialDraftRef.current.trim().length > 0;
    const hasUnsavedNote = !hasInitialNote && note.trim().length > 0;
    if (
      remove &&
      (hasInitialNote || hasUnsavedNote) &&
      !window.confirm(
        hasUnsavedNote
          ? "删除划线并丢弃尚未保存的笔记？"
          : `删除划线和笔记？${published ? "讨论中的公开批注仍会保留。" : ""}`,
      )
    )
      return;
    const request = Symbol();
    inFlight.current = request;
    setSaving(true);
    try {
      setError("");
      const warning = remove
        ? await onDelete?.()
        : await onSave({
            note: note.trim(),
            color,
            customColor,
            style,
            visibility: effectiveVisibility,
          });
      if (inFlight.current !== request) return;
      if (warning) setError(warning);
      else {
        try {
          sessionStorage.removeItem(draftKey);
        } catch {
          /* ignore */
        }
        onClose();
      }
    } catch {
      if (inFlight.current === request)
        setError(remove ? "删除失败，请重试。" : "笔记未能保存，请重试。");
    } finally {
      if (inFlight.current === request) {
        inFlight.current = null;
        setSaving(false);
      }
    }
  };

  const onDialogKeyDown = (event: ReactKeyboardEvent<HTMLDialogElement>) => {
    if (
      picking ||
      event.defaultPrevented ||
      !(event.ctrlKey || event.metaKey) ||
      event.key !== "Enter" ||
      event.nativeEvent.isComposing ||
      event.keyCode === 229
    )
      return;
    event.preventDefault();
    if (!saving) void handleSubmit();
  };

  return (
    <dialog
      ref={dialogRef}
      aria-label={canPublish ? "写共读批注" : "写笔记"}
      className="fixed inset-0 z-50 m-0 flex h-dvh max-h-none w-full max-w-none items-end justify-center border-0 bg-transparent p-0 sm:items-center sm:px-4"
      style={{
        paddingTop: "var(--ps-overlay-top, var(--ps-safe-top, 0px))",
        paddingBottom: "var(--ps-overlay-bottom, var(--ps-ime-bottom))",
      }}
      onKeyDown={onDialogKeyDown}
      onCancel={(event) => {
        event.preventDefault();
        requestClose();
      }}
    >
      <button
        type="button"
        aria-label="收起编辑器"
        disabled={saving}
        onClick={requestClose}
        className="fixed inset-0 border-0 bg-[var(--ps-reader-scrim)] p-0 cursor-default"
      />
      <div
        className="reader-note ps-surface-mist relative z-10 w-full max-w-[540px] border border-[var(--ps-border-card-strong)] shadow-[var(--ps-shadow-float)]"
        style={{ maxHeight: "100%" }}
      >
        <div className="p-4">
          {error && (
            <p role="alert" className="ps-ui-label mb-2 text-[var(--accent-vermilion-ink)]">
              {error}
            </p>
          )}
          <div className="mb-3 flex items-start justify-between gap-3">
            <blockquote
              className="ps-marginalia m-0 line-clamp-2 flex-1 rounded-r-[4px] border-l-[2px] bg-[var(--bg-whisper)] py-2 pr-3 pl-3 text-[13.5px] leading-relaxed text-[var(--ink-secondary)]"
              style={{ borderColor: swatchHex }}
            >
              {quoteText}
            </blockquote>
            <button
              type="button"
              aria-label="关闭笔记编辑器"
              disabled={saving}
              onClick={requestClose}
              className="ps-action-btn flex h-11 w-11 shrink-0 items-center justify-center rounded-[var(--ps-radius-control)] border border-[var(--border-control)] bg-[var(--bg-sheet)] text-[var(--ink-secondary)] cursor-pointer hover:bg-[var(--bg-whisper)]"
            >
              <Icon name="x" size={17} />
            </button>
          </div>

          {/* Textarea */}
          <textarea
            aria-label={canPublish ? "批注内容" : "笔记内容"}
            ref={textareaRef}
            autoFocus
            readOnly={saving}
            rows={4}
            aria-invalid={tooLong}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder={canPublish ? "写下批注…" : "写下笔记…"}
            className="ps-prose w-full resize-none rounded-[var(--ps-radius-control)] border border-[var(--border-control)] bg-[var(--bg-page)] p-3 text-[16px] leading-relaxed text-[var(--ink-primary)] focus-visible:outline-2 focus-visible:outline-[var(--border-control)] focus-visible:outline-offset-2"
          />
          <div
            className="ps-ui-label mt-1 flex items-center justify-between gap-2 ps-tabular text-[12px] text-[var(--ink-secondary)]"
            aria-live="polite"
          >
            <span>{draftSaved ? "草稿已自动暂存本机" : ""}</span>
            <span>
              {tooLong && "内容过长，请缩短后再保存。"}
              {note.length} / {limit}
            </span>
          </div>
          {published && effectiveVisibility === "public" && note.trim() && (
            <p className="ps-ui-label mt-1">修改本机笔记不会更改已发布的批注。</p>
          )}
          {isCoReading &&
            effectiveVisibility === "private_self" &&
            (!canPublish || note.length > BUBBLE_BODY_MAX_LENGTH) && (
              <p className="ps-ui-label mt-1">跨段或超过 1000 字的私密笔记仅保存在本机。</p>
            )}

          {/* Highlight and visibility controls */}
          <div className="mt-3 flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-1.5">
              {HIGHLIGHT_SWATCHES.map((s) => {
                const hex = isDark ? s.nightHex : s.dayHex;
                const active = !customColor && s.color === color;
                return (
                  <button
                    key={s.color}
                    type="button"
                    aria-label={s.label}
                    aria-pressed={active}
                    disabled={saving}
                    onClick={() => {
                      setColor(s.color);
                      setCustomColor(undefined);
                    }}
                    className="ps-ink-button"
                  >
                    <span className="ps-ink-dot" style={{ backgroundColor: hex }}>
                      {active && <Icon name="check" size={15} />}
                    </span>
                  </button>
                );
              })}
              <CustomColorButton
                color={customColor}
                onClick={() => setPicking(true)}
                disabled={saving}
              />
            </div>

            {canPublish ? (
              <div className="ps-visibility-group inline-flex flex-wrap items-end gap-3">
                <button
                  type="button"
                  aria-pressed={visibility === "public"}
                  disabled={saving}
                  onClick={() => setVisibility("public")}
                  className={`ps-ui-label min-h-11 cursor-pointer border-x-0 border-t-0 border-b-2 bg-transparent px-2.5 py-1 text-[12px] ${
                    visibility === "public"
                      ? "border-b-[var(--accent-vermilion)] text-[var(--accent-vermilion-ink)]"
                      : "border-b-transparent text-[var(--ink-secondary)]"
                  }`}
                >
                  公开同读批注
                </button>
                <button
                  type="button"
                  aria-pressed={visibility === "private_self"}
                  disabled={saving}
                  onClick={() => setVisibility("private_self")}
                  className={`ps-ui-label min-h-11 cursor-pointer border-x-0 border-t-0 border-b-2 bg-transparent px-2.5 py-1 text-[12px] ${
                    visibility === "private_self"
                      ? "border-b-[var(--accent-vermilion)] text-[var(--ink-primary)]"
                      : "border-b-transparent text-[var(--ink-secondary)]"
                  }`}
                >
                  仅自己可见
                </button>
              </div>
            ) : null}
          </div>
        </div>

        <div
          className="reader-note-actions sticky bottom-0 z-10 flex items-center justify-between gap-2 border-t border-[var(--border-hair)] bg-[var(--bg-sheet)] px-4 pt-3"
          style={{
            borderTop: "1px solid var(--border-hair)",
            paddingBottom: "0.75rem",
          }}
        >
          {onDelete ? (
            <button
              disabled={saving}
              type="button"
              onClick={() => void handleSubmit(true)}
              className="ps-cta ps-cta--quiet ps-cta--compact text-[var(--ink-secondary)] hover:text-[var(--accent-vermilion-ink)]"
            >
              删除
            </button>
          ) : (
            <span />
          )}
          <button
            type="button"
            disabled={saving || tooLong}
            onClick={() => void handleSubmit()}
            className="ps-cta ps-cta--compact"
          >
            {saving ? "保存中…" : "保存"}
          </button>
        </div>
      </div>
      {picking && (
        <MarkColorPicker
          initial={customColor}
          style={style}
          onApply={(next, kind, hex) => {
            setColor(next);
            setStyle(kind);
            setCustomColor(hex);
          }}
          onClose={() => setPicking(false)}
        />
      )}
    </dialog>
  );
}

import { createPortal } from "react-dom";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type SyntheticEvent,
} from "react";

import type { ReaderInlineNote as InlineFootnote } from "@powlshaw/contracts";
export type { InlineFootnote };

export function isNoteMarker(note: InlineFootnote) {
  return /^(?:※|\[\^[^\]]+\]|[①-⑳*†‡]|注?\d+|\(注?\d+\)|（注?\d+）|〔注?\d+〕|【注?\d+】|\[注?\d+\])$/u.test(
    note.label.trim(),
  );
}

export interface FootnoteSegment {
  readonly start: number;
  readonly end: number;
  readonly text: string;
  readonly notes: readonly InlineFootnote[];
}

export interface InlineFootnoteSegmentation {
  readonly segments: readonly FootnoteSegment[];
  readonly fallback: readonly InlineFootnote[];
}

function isValidRange(note: InlineFootnote, length: number): boolean {
  return (
    Number.isInteger(note.startUtf16) &&
    Number.isInteger(note.endUtf16) &&
    note.startUtf16! >= 0 &&
    note.endUtf16! > note.startUtf16! &&
    note.endUtf16! <= length
  );
}

// The importer takes the label verbatim from the indicated UTF-16 range. An
// obsolete locator (e.g. after an illustration repair) must not consume prose.
export function verifiedFootnotes(text: string, notes: readonly InlineFootnote[]) {
  return notes.filter((note) => {
    if (note.startUtf16 == null && note.endUtf16 == null) return true;
    return (
      isValidRange(note, text.length) &&
      text.slice(note.startUtf16, note.endUtf16) === note.label &&
      !/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(note.label)
    );
  });
}

/** Split text at all inline note boundaries without changing its UTF-16 content. */
export function segmentInlineFootnotes(
  text: string,
  notes: readonly InlineFootnote[],
): InlineFootnoteSegmentation {
  const anchored = notes.filter((note) => isValidRange(note, text.length));
  const fallback = notes.filter((note) => !isValidRange(note, text.length));
  const points = new Set<number>([0, text.length]);
  for (const note of anchored) {
    points.add(note.startUtf16!);
    points.add(note.endUtf16!);
  }
  const sorted = Array.from(points).sort((a, b) => a - b);
  const segments: FootnoteSegment[] = [];
  for (let index = 0; index < sorted.length - 1; index += 1) {
    const start = sorted[index]!;
    const end = sorted[index + 1]!;
    segments.push({
      start,
      end,
      text: text.slice(start, end),
      notes: anchored.filter((note) => note.startUtf16! <= start && note.endUtf16! >= end),
    });
  }
  if (segments.length === 0) segments.push({ start: 0, end: text.length, text, notes: [] });
  return { segments, fallback };
}

interface InlineNoteProps {
  readonly note: InlineFootnote;
  readonly triggerId: string;
  readonly anchor?: (() => HTMLElement | null) | undefined;
  readonly onJump?: ((chapter: number, paragraph: number) => void) | undefined;
  readonly onOpen?: ((note: InlineFootnote) => void) | undefined;
  readonly onOpenChange?: ((open: boolean) => void) | undefined;
}

interface PopoverLayout {
  readonly style: CSSProperties;
  readonly sheet: boolean;
  readonly compact: boolean;
}

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

function getPopoverLayout(trigger: DOMRect, bodyLength: number): PopoverLayout {
  const visual = window.visualViewport;
  const root = getComputedStyle(document.documentElement);
  const safe = (edge: string) => parseFloat(root.getPropertyValue("--ps-safe-" + edge)) || 0;
  const left = (visual?.offsetLeft ?? 0) + safe("left") + 12;
  const top = (visual?.offsetTop ?? 0) + safe("top") + 12;
  const right = (visual?.offsetLeft ?? 0) + (visual?.width ?? innerWidth) - safe("right") - 12;
  const bottom = (visual?.offsetTop ?? 0) + (visual?.height ?? innerHeight) - safe("bottom") - 12;
  const availWidth = Math.max(220, right - left);
  const availHeight = Math.max(180, bottom - top);
  const narrow = availWidth < 616;
  const above = trigger.top - top - 10;
  const below = bottom - trigger.bottom - 10;
  const bestVertical = Math.max(above, below);
  // Mobile defaults to an anchored floating card beside the tapped marker.
  // Escalate smoothly to a bottom sheet only for very long notes or cramped vertical space.
  const sheet = narrow && (bodyLength > 360 || bestVertical < 156);
  if (sheet) {
    return {
      sheet: true,
      compact: false,
      style: {
        left,
        width: availWidth,
        bottom: innerHeight - bottom,
        maxHeight: Math.min(availHeight * 0.72, 480),
      },
    };
  }
  const width = Math.min(narrow ? 344 : 400, availWidth);
  const useAbove = above >= below;
  const maxHeight = Math.min(narrow ? 300 : 420, Math.max(148, bestVertical));
  const preferredLeft = narrow ? trigger.left + trigger.width / 2 - width / 2 : trigger.left;
  return {
    sheet: false,
    compact: narrow,
    style: {
      left: clamp(preferredLeft, left, right - width),
      width,
      maxHeight,
      ...(useAbove ? { bottom: innerHeight - trigger.top + 8 } : { top: trigger.bottom + 8 }),
    },
  };
}

function stop(event: SyntheticEvent<HTMLElement>) {
  event.stopPropagation();
}

export function InlineNote({
  note,
  triggerId,
  anchor,
  onOpen,
  onOpenChange,
  onJump,
}: InlineNoteProps) {
  const title =
    { footnote: "注释", citation: "引用", glossary: "词条", annotation: "批注", reference: "跳转" }[
      note.kind ?? "footnote"
    ] +
    " · " +
    note.label;
  const dialog = useRef<HTMLDialogElement>(null);
  const [feedback, setFeedback] = useState("");
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [layout, setLayout] = useState<PopoverLayout>();

  const latest = useRef({ anchor, onOpenChange });
  const restoreFocus = useRef(false);
  useLayoutEffect(() => {
    latest.current = { anchor, onOpenChange };
  });

  useLayoutEffect(() => {
    if (!open) {
      if (!restoreFocus.current) return;
      restoreFocus.current = false;
      const frame = requestAnimationFrame(() => triggerRef.current?.focus({ preventScroll: true }));
      return () => cancelAnimationFrame(frame);
    }
    const trigger = triggerRef.current;
    const node = dialog.current;
    if (!node) return;
    const visual = window.visualViewport;
    let frame: number | null = null;
    let previous: PopoverLayout | undefined;
    const measure = () => {
      frame = null;
      const target = latest.current.anchor?.();
      const source = target?.isConnected ? target : trigger;
      if (!source?.isConnected) return;
      const next = getPopoverLayout(source.getBoundingClientRect(), note.body.length);
      if (
        previous?.sheet === next.sheet &&
        previous?.compact === next.compact &&
        previous.style.left === next.style.left &&
        previous.style.width === next.style.width &&
        previous.style.top === next.style.top &&
        previous.style.bottom === next.style.bottom &&
        previous.style.maxHeight === next.style.maxHeight
      )
        return;
      previous = next;
      setLayout(next);
    };
    const update = (event: Event) => {
      if (frame !== null || (event.target instanceof Node && node.contains(event.target))) return;
      frame = requestAnimationFrame(measure);
    };
    measure();
    node.showModal();
    trigger?.setAttribute("aria-expanded", "true");
    latest.current.onOpenChange?.(true);
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    visual?.addEventListener("resize", update);
    visual?.addEventListener("scroll", update);
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
      visual?.removeEventListener("resize", update);
      visual?.removeEventListener("scroll", update);
      if (node.open) node.close();
      // The reader also observes this attribute to release its input lock.
      trigger?.setAttribute("aria-expanded", "false");
      latest.current.onOpenChange?.(false);
    };
  }, [note.body.length, open]);

  const close = useCallback(() => {
    restoreFocus.current = true;
    setOpen(false);
  }, []);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      close();
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [close, open]);

  const toggle = (event: ReactMouseEvent<HTMLButtonElement>) => {
    stop(event);
    event.preventDefault();
    if (open) {
      close();
      return;
    }
    restoreFocus.current = false;
    setFeedback("");
    setOpen(true);
    onOpen?.(note);
  };

  return (
    <span className="inline-note-host" data-reader-interactive="true">
      <button
        id={triggerId}
        ref={triggerRef}
        type="button"
        className={
          anchor ? "inline-note-trigger inline-note-control" : "reader-chip inline-note-trigger"
        }
        onFocus={() => anchor?.()?.setAttribute("data-note-focus", "true")}
        onBlur={() => anchor?.()?.removeAttribute("data-note-focus")}
        aria-expanded={open}
        aria-label={title}
        aria-haspopup="dialog"
        data-note-id={note.id}
        onPointerDown={(event) => {
          stop(event);
        }}
        onPointerUp={stop}
        onMouseDown={stop}
        onClick={toggle}
      >
        {!anchor && note.label}
      </button>
      {open &&
        createPortal(
          <dialog
            ref={dialog}
            {...({ closedby: "any" } as Record<string, string>)}
            className="inline-note-popover reader-float"
            data-sheet={layout?.sheet || undefined}
            data-compact={layout?.compact || undefined}
            aria-label={title}
            data-reader-interactive="true"
            style={layout?.style}
            onCancel={(event) => {
              event.preventDefault();
              close();
            }}
            onClose={() => {
              if (open) close();
            }}
            onPointerDown={stop}
            onPointerUp={stop}
            onMouseDown={stop}
            onCopy={stop}
            onClick={(event) => {
              stop(event);
              if (
                !("closedBy" in HTMLDialogElement.prototype) &&
                event.target === event.currentTarget
              ) {
                const r = event.currentTarget.getBoundingClientRect();
                if (
                  event.clientX < r.left ||
                  event.clientX > r.right ||
                  event.clientY < r.top ||
                  event.clientY > r.bottom
                )
                  close();
              }
            }}
          >
            <header className="inline-note-head">
              <strong className="ps-display-title">{title}</strong>
              <button type="button" className="reader-action" aria-label="关闭" onClick={close}>
                ×
              </button>
            </header>
            <div className="inline-note-body" tabIndex={0}>
              {note.body.split(/\n{2,}/).map((p, i) => (
                <p key={i}>{p}</p>
              ))}
            </div>
            <footer>
              <button
                type="button"
                className="reader-action"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(note.body);
                    setFeedback("已复制");
                  } catch {
                    setFeedback("复制失败，请手动复制");
                  }
                }}
              >
                复制
              </button>
              <span role="status">{feedback}</span>
              {onJump && note.targetChapterIndex != null && note.targetParagraphIndex != null && (
                <button
                  type="button"
                  className="reader-action ml-auto"
                  onClick={() => {
                    restoreFocus.current = false;
                    setOpen(false);
                    onJump(note.targetChapterIndex!, note.targetParagraphIndex!);
                  }}
                >
                  跳到原文 →
                </button>
              )}
            </footer>
          </dialog>,
          triggerRef.current?.closest(".ps-reader-root") ?? document.body,
        )}
    </span>
  );
}

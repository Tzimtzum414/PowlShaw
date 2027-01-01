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

import type {
  PureFootnoteRun,
  ReaderAnnotationBody,
  ReaderAnnotationRef,
  ReaderInlineNote,
  ReaderInlineReference,
  ReaderNavigationRef,
} from "@powlshaw/contracts";
import { inlineAnchorRect, type InlineCandidate } from "./inlineHitTest";

export type InlineFootnote = ReaderInlineNote & {
  readonly runs?: readonly PureFootnoteRun[];
  readonly alternatives?: readonly InlineFootnote[];
};

export function annotationNote(
  ref: ReaderAnnotationRef,
  definition: ReaderAnnotationBody,
): InlineFootnote {
  const target = ref.target ?? definition.target;
  return {
    ...definition,
    id: ref.id,
    label: ref.anchor.label,
    kind: ref.kind,
    ...(ref.anchor.type === "text" && {
      startUtf16: ref.anchor.startUtf16,
      endUtf16: ref.anchor.endUtf16,
    }),
    ...(ref.seriesKey && { seriesKey: ref.seriesKey }),
    ...(target?.type === "text" && {
      targetChapterIndex: target.chapterIndex,
      targetParagraphIndex: target.paragraphIndex,
      targetOffsetUtf16: target.startUtf16,
    }),
    ...(target?.type === "chapter" && {
      targetChapterIndex: target.chapterIndex,
      targetParagraphIndex: 0,
      targetOffsetUtf16: 0,
    }),
  };
}

const brackets: Record<string, string> = {
  "[": "]",
  "［": "］",
  "【": "】",
  "〔": "〕",
  "(": ")",
  "（": "）",
  "{": "}",
  "｛": "｝",
  "「": "」",
  "〈": "〉",
  "〖": "〗",
};
const prefix = /^(?:(?:[译譯编編校原脚腳尾]|作者)?[注註]|按)\s*/u;

export function isNoteMarker(note: InlineFootnote | ReaderInlineReference) {
  if ("channel" in note && note.channel === "navigation") return false;
  const label = ("anchor" in note ? note.anchor.label : note.label).trim();
  if (/^\[\^[^\]]+\]$/u.test(label)) return true;
  let token = label.replace(prefix, "");
  const closing = brackets[token.charAt(0)];
  if (closing) {
    if (!token.endsWith(closing)) return false;
    token = token.slice(1, -1).trim().replace(prefix, "");
  }
  return /^(?:[0-9０-９⁰¹²³⁴⁵⁶⁷⁸⁹]+|[①-⑳㉑-㉟㊱-㊿❶-❿⑴-⒇†‡§¶※]|\*{1,3})$/u.test(token);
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

function isValidRange(
  note: Pick<InlineFootnote, "startUtf16" | "endUtf16">,
  length: number,
): boolean {
  return (
    Number.isInteger(note.startUtf16) &&
    Number.isInteger(note.endUtf16) &&
    note.startUtf16! >= 0 &&
    note.endUtf16! > note.startUtf16! &&
    note.endUtf16! <= length
  );
}

function matchesRange(
  text: string,
  note: Pick<InlineFootnote, "startUtf16" | "endUtf16" | "label">,
) {
  return (
    isValidRange(note, text.length) &&
    text.slice(note.startUtf16, note.endUtf16) === note.label &&
    !/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(note.label)
  );
}

export function verifiedFootnotes(text: string, notes: readonly InlineFootnote[]) {
  return notes.filter(
    (note) => (note.startUtf16 == null && note.endUtf16 == null) || matchesRange(text, note),
  );
}

// Half-open UTF-16 intervals. Process every boundary once, keeping only active
// references instead of rescanning the whole paragraph for each slice.
function scanReferences<T extends ReaderInlineReference | InlineFootnote>(
  text: string,
  refs: readonly T[],
) {
  const events = new Map<number, { start: T[]; end: T[] }>();
  const fallback: T[] = [];
  function at(offset: number) {
    if (!events.has(offset)) events.set(offset, { start: [], end: [] });
    return events.get(offset)!;
  }
  at(text.length);
  for (const ref of refs) {
    const range = "anchor" in ref ? ref.anchor : ref;
    // Image and point references must not consume even one code unit.
    if (
      !("startUtf16" in range) ||
      !isValidRange(range, text.length) ||
      ("anchor" in ref && !matchesRange(text, range))
    ) {
      fallback.push(ref);
      continue;
    }
    at(range.startUtf16!).start.push(ref);
    at(range.endUtf16!).end.push(ref);
  }
  const active = new Set<T>();
  const segments: { start: number; end: number; text: string; refs: T[] }[] = [];
  let start = 0;
  for (const end of [...events.keys()].sort((a, b) => a - b)) {
    if (end > start || text.length === 0)
      segments.push({ start, end, text: text.slice(start, end), refs: [...active] });
    const event = events.get(end)!;
    for (const ref of event.end) active.delete(ref);
    for (const ref of event.start) active.add(ref);
    start = end;
  }
  return { segments, fallback };
}

export function segmentInlineReferences(text: string, refs: readonly ReaderInlineReference[]) {
  const { segments, fallback } = scanReferences(text, refs);
  return {
    segments: segments.map((segment) => ({
      ...segment,
      annotations: segment.refs.filter(
        (ref): ref is ReaderAnnotationRef => ref.channel === "annotation",
      ),
      navigation: segment.refs.filter(
        (ref): ref is ReaderNavigationRef => ref.channel === "navigation",
      ),
    })),
    fallback,
  };
}

export function segmentInlineFootnotes(
  text: string,
  notes: readonly InlineFootnote[],
): InlineFootnoteSegmentation {
  const { segments, fallback } = scanReferences(text, notes);
  // Legacy canvases bind a single native control per leading note, even if
  // several slices share that control. Keep its identity stable across them.
  const overlaps = new Map<InlineFootnote, Set<InlineFootnote>>();
  for (const { refs } of segments) {
    if (refs.length < 2) continue;
    const first = refs[0]!;
    const others = overlaps.get(first) ?? new Set<InlineFootnote>();
    for (const ref of refs.slice(1)) others.add(ref);
    overlaps.set(first, others);
  }
  const groups = new Map<InlineFootnote, InlineFootnote>();
  for (const [first, others] of overlaps)
    groups.set(first, { ...first, alternatives: [...others] });
  return {
    segments: segments.map(({ refs, ...segment }) => ({
      ...segment,
      notes: groups.size ? refs.map((ref) => groups.get(ref) ?? ref) : refs,
    })),
    fallback,
  };
}

interface InlineNoteProps {
  readonly note: InlineFootnote;
  readonly notes?: readonly InlineFootnote[];
  readonly triggerId: string;
  readonly anchor?: (() => HTMLElement | null) | undefined;
  readonly onJump?: ((chapter: number, paragraph: number, startUtf16?: number) => void) | undefined;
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
  const offscreen =
    trigger.bottom < top || trigger.top > bottom || trigger.right < left || trigger.left > right;
  const above = Math.max(0, Math.min(bottom, trigger.top) - top - 10);
  const below = Math.max(0, bottom - Math.max(top, trigger.bottom) - 10);
  const bestVertical = Math.max(above, below);
  // Mobile defaults to an anchored floating card beside the tapped marker.
  // Escalate smoothly to a bottom sheet when offscreen, long, or cramped.
  const sheet = offscreen || (narrow && (bodyLength > 360 || bestVertical < 156));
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
  const clampedTop = clamp(
    trigger.bottom + 8,
    top,
    Math.max(top, bottom - Math.min(160, maxHeight)),
  );
  const clampedBottom = clamp(
    innerHeight - trigger.top + 8,
    innerHeight - bottom,
    Math.max(innerHeight - bottom, innerHeight - top - Math.min(160, maxHeight)),
  );
  return {
    sheet: false,
    compact: narrow,
    style: {
      left: clamp(preferredLeft, left, right - width),
      width,
      maxHeight,
      ...(useAbove ? { bottom: clampedBottom } : { top: clampedTop }),
    },
  };
}

function stop(event: SyntheticEvent<HTMLElement>) {
  event.stopPropagation();
}

const titles = {
  footnote: "注释",
  endnote: "尾注",
  citation: "引用",
  glossary: "词条",
  annotation: "批注",
  reference: "跳转",
};
function noteTitle(note: InlineFootnote) {
  return titles[note.kind ?? "footnote"] + " · " + note.label;
}

export function InlineNoteBody({ note }: { note: InlineFootnote }) {
  if (!note.runs?.length) return note.body.split(/\n{2,}/).map((p, i) => <p key={i}>{p}</p>);
  return note.runs.map((run, i) => {
    switch (run.type) {
      case "break":
        return <br key={i} />;
      case "em":
        return <em key={i}>{run.text}</em>;
      case "strong":
        return <strong key={i}>{run.text}</strong>;
      case "sup":
        return <sup key={i}>{run.text}</sup>;
      case "sub":
        return <sub key={i}>{run.text}</sub>;
      case "text":
        return run.text;
    }
  });
}

type Point = { x: number; y: number };
type NoteControl = {
  notes: readonly InlineFootnote[];
  open: (notes: readonly InlineFootnote[], point: Point) => void;
};
const controls = new WeakMap<HTMLElement, NoteControl>();

/** Route a nearby hit or an ambiguous group through the actual native control.
 * Mixed link/bubble candidates remain with the caller for action selection. */
export function openInlineNoteGroup(candidates: readonly InlineCandidate[], x: number, y: number) {
  const notes = new Map<string, InlineFootnote>();
  let first: NoteControl | undefined;
  for (const { element } of candidates) {
    const control = controls.get((element as HTMLLabelElement).control ?? element);
    if (!control) return false;
    first ??= control;
    for (const note of control.notes) notes.set(note.id, note);
  }
  if (!first) return false;
  first.open([...notes.values()], { x, y });
  return true;
}

function clearFocus(element: HTMLElement | null | undefined) {
  element?.removeAttribute("data-note-focus");
  element?.removeAttribute("data-keyboard-focus");
}

export function InlineNote({
  note: primary,
  notes,
  triggerId,
  anchor,
  onOpen,
  onOpenChange,
  onJump,
}: InlineNoteProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [group, setGroup] = useState<readonly InlineFootnote[]>([]);
  const [index, setIndex] = useState(0);
  const note = group[index] ?? primary;
  const open = group.length > 0;
  const title = noteTitle(note);
  const [feedback, setFeedback] = useState("");
  const [revealedHeimu, setRevealedHeimu] = useState(false);
  const copyRequest = useRef(0);
  const [layout, setLayout] = useState<PopoverLayout>();
  const latest = useRef({ anchor, onOpenChange });
  const keyboard = useRef(false);
  const point = useRef<Point | undefined>(undefined);
  const measureCurrent = useRef<(() => void) | null>(null);
  const close = useCallback(() => {
    copyRequest.current++;
    setRevealedHeimu(false);
    setGroup([]);
  }, []);

  function show(items: readonly InlineFootnote[], click?: Point) {
    point.current = click;
    keyboard.current = !click;
    copyRequest.current++;
    setFeedback("");
    setRevealedHeimu(false);
    setIndex(0);
    setGroup(items);
    onOpen?.(items[0]!);
  }

  useLayoutEffect(() => {
    latest.current = { anchor, onOpenChange };
    const trigger = triggerRef.current;
    if (!trigger) return;
    controls.set(trigger, {
      notes: [
        primary,
        ...(notes ?? primary.alternatives ?? []).filter((item) => item.id !== primary.id),
      ],
      open: show,
    });
    return () => {
      controls.delete(trigger);
    };
  });

  useLayoutEffect(() => {
    if (!open) return;
    const trigger = triggerRef.current;
    const node = dialog.current;
    const click = point.current;
    // A control can have multiple labels after an overlap split. Anchor the
    // dialog to the clicked label, even when the ref map stores the last one.
    const clickedLabel =
      click && trigger?.labels && trigger.labels.length > 1
        ? Array.from(trigger.labels).find((label) =>
            Array.from(label.getClientRects()).some(
              (rect) =>
                rect.left <= click.x &&
                click.x <= rect.right &&
                rect.top <= click.y &&
                click.y <= rect.bottom,
            ),
          )
        : undefined;
    const source = clickedLabel ?? (latest.current.anchor ? latest.current.anchor() : trigger);
    if (!node || !trigger || !source?.isConnected) {
      close();
      return;
    }
    const visual = window.visualViewport;
    let frame: number | null = null;
    const measure = () => {
      frame = null;
      if (!source.isConnected || !trigger.isConnected) return close();
      const rect = inlineAnchorRect(source, point.current);
      if (!rect) return close();
      setLayout(getPopoverLayout(rect, node.textContent?.length ?? 0));
    };
    const update = (event: Event) => {
      if (frame !== null || (event.target instanceof Node && node.contains(event.target))) return;
      frame = requestAnimationFrame(measure);
    };
    const observer = new MutationObserver(() => {
      if (!source.isConnected || !trigger.isConnected) close();
    });
    observer.observe(source.ownerDocument.documentElement, { subtree: true, childList: true });
    measureCurrent.current = measure;
    // Prevent showModal from remembering a pointer-focused label control.
    if (!keyboard.current && document.activeElement === trigger) trigger.blur();
    if (typeof node.showModal === "function") node.showModal();
    else node.setAttribute("open", "");
    trigger.setAttribute("aria-expanded", "true");
    latest.current.onOpenChange?.(true);
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    visual?.addEventListener("resize", update);
    visual?.addEventListener("scroll", update);
    return () => {
      copyRequest.current++;
      observer.disconnect();
      measureCurrent.current = null;
      if (frame !== null) cancelAnimationFrame(frame);
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
      visual?.removeEventListener("resize", update);
      visual?.removeEventListener("scroll", update);
      if (node.open) {
        if (typeof node.close === "function") node.close();
        else node.removeAttribute("open");
      }
      // The reader also observes this attribute to release its input lock.
      trigger.setAttribute("aria-expanded", "false");
      latest.current.onOpenChange?.(false);
      if (keyboard.current && trigger.isConnected && source.isConnected) {
        trigger.focus({ preventScroll: true });
        trigger.setAttribute("data-keyboard-focus", "true");
        source.setAttribute("data-keyboard-focus", "true");
        source.setAttribute("data-note-focus", "true");
      } else {
        if (document.activeElement === trigger) trigger.blur();
        clearFocus(source);
        clearFocus(trigger);
      }
    };
  }, [close, open]);

  useLayoutEffect(() => {
    if (open) measureCurrent.current?.();
  }, [open, note]);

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
    if (open) return close();
    const byKeyboard = event.detail === 0 || event.currentTarget.matches(":focus-visible");
    show(
      controls.get(event.currentTarget)?.notes ?? [primary],
      byKeyboard ? undefined : { x: event.clientX, y: event.clientY },
    );
  };
  const canJump = onJump && note.targetChapterIndex != null && note.targetParagraphIndex != null;
  return (
    <span className="inline-note-host" data-reader-interactive="true">
      <button
        id={triggerId}
        ref={triggerRef}
        type="button"
        className={
          anchor ? "inline-note-trigger inline-note-control" : "reader-chip inline-note-trigger"
        }
        onFocus={(event) => {
          if (!event.currentTarget.matches(":focus-visible")) return;
          event.currentTarget.setAttribute("data-keyboard-focus", "true");
          const source = anchor?.();
          source?.setAttribute("data-note-focus", "true");
          source?.setAttribute("data-keyboard-focus", "true");
        }}
        onBlur={(event) => {
          clearFocus(event.currentTarget);
          clearFocus(anchor?.());
        }}
        aria-expanded={open}
        aria-label={noteTitle(primary)}
        aria-haspopup="dialog"
        data-note-id={primary.id}
        data-inline-ref-id={primary.id}
        onPointerDown={stop}
        onPointerUp={stop}
        onMouseDown={stop}
        onClick={toggle}
      >
        {!anchor && primary.label}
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
            onClose={(event) => {
              if (!event.currentTarget.open) close();
            }}
            onPointerDown={stop}
            onPointerUp={stop}
            onMouseDown={stop}
            onCopy={stop}
            onClick={(event) => {
              stop(event);
              const supportsClosedBy =
                typeof HTMLDialogElement !== "undefined" &&
                "closedBy" in HTMLDialogElement.prototype;
              if (!supportsClosedBy && event.target === event.currentTarget) {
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
              {group.length > 1 && (
                <div role="group" aria-label="选择注释">
                  {group.map((item, i) => (
                    <button
                      key={item.id}
                      type="button"
                      className="reader-action"
                      style={{
                        minWidth: 44,
                        minHeight: 44,
                        maxWidth: "100%",
                        whiteSpace: "normal",
                        overflowWrap: "anywhere",
                      }}
                      aria-pressed={i === index}
                      onClick={() => {
                        copyRequest.current++;
                        setFeedback("");
                        setRevealedHeimu(false);
                        setIndex(i);
                      }}
                    >
                      {i + 1}. {noteTitle(item)}
                    </button>
                  ))}
                </div>
              )}
              {note.body.includes("[黑幕]") && !revealedHeimu ? (
                <button
                  type="button"
                  className="reader-action"
                  onClick={() => setRevealedHeimu(true)}
                >
                  此注释含手动黑幕内容，点按揭开
                </button>
              ) : (
                <InlineNoteBody note={note} />
              )}
              {note.truncated && (
                <p>注释过长，已显示前段内容。{canJump && "点击“跳到原文”查看完整内容。"}</p>
              )}
            </div>
            <footer>
              {!(note.body.includes("[黑幕]") && !revealedHeimu) && (
                <button
                  type="button"
                  className="reader-action"
                  onClick={async () => {
                    const request = ++copyRequest.current;
                    try {
                      await navigator.clipboard.writeText(note.body);
                      if (request === copyRequest.current) setFeedback("已复制");
                    } catch {
                      if (request === copyRequest.current) setFeedback("复制失败，请手动复制");
                    }
                  }}
                >
                  复制
                </button>
              )}
              <span role="status">{feedback}</span>
              {canJump && (
                <button
                  type="button"
                  className="reader-action ml-auto"
                  onClick={() => {
                    keyboard.current = false;
                    close();
                    onJump(
                      note.targetChapterIndex!,
                      note.targetParagraphIndex!,
                      note.targetOffsetUtf16 ?? 0,
                    );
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

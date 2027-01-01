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
  ReaderInternalTarget,
  ReaderNavigationRef,
} from "@powlshaw/contracts";
import { isGraphemeBoundary, isGraphemeRange, snapGraphemeEnd } from "@powlshaw/reader-core";
import { inlineAnchorRect, type InlineCandidate } from "./inlineHitTest";
import {
  previewChapter,
  previewImage,
  previewTargetHidden,
  watchPreviewImage,
  type ReaderPreviewScope,
} from "./rich-text";

type PreviewKind =
  | NonNullable<ReaderInlineNote["kind"]>
  | "index"
  | "index_reference"
  | "page_reference"
  | "cross_reference"
  | "image"
  | "auxiliary"
  | "unavailable";

interface PreviewFields {
  readonly previewKind?: ReaderAnnotationRef["previewKind"];
  readonly hasHeimu?: boolean;
  readonly term?: string;
  readonly definition?: string;
  readonly source?: string;
  readonly printedPageLabel?: string;
  readonly chapterTitle?: string;
  readonly excerpt?: string;
  readonly text?: string;
  readonly alt?: string;
  readonly caption?: string;
}

type PreviewTarget = PreviewFields &
  (
    | ReaderInternalTarget
    | { readonly type: "candidates"; readonly candidates: readonly PreviewCandidate[] }
    | { readonly type: "unavailable" }
  );
type ImageTarget = Extract<PreviewTarget, { type: "image" }>;

interface PreviewCandidate extends PreviewFields {
  readonly label?: string;
  readonly kind?: PreviewKind;
  readonly body?: string;
  readonly runs?: readonly PureFootnoteRun[];
  readonly truncated?: boolean;
  readonly target?: PreviewTarget;
}

interface PreviewDetails extends PreviewFields {
  readonly image?: ReaderAnnotationBody["image"];
  readonly target?: PreviewTarget;
  readonly candidates?: readonly PreviewCandidate[];
}

export type InlineFootnote = Omit<ReaderInlineNote, "kind"> &
  PreviewDetails & {
    readonly kind?: PreviewKind;
    readonly referenceKind?: PreviewKind;
    readonly runs?: readonly PureFootnoteRun[];
    readonly alternatives?: readonly InlineFootnote[];
    readonly point?: boolean;
  };

export function annotationNote(
  ref: Omit<ReaderAnnotationRef, "kind" | "target"> &
    PreviewDetails & { readonly kind: PreviewKind },
  definition?: Omit<ReaderAnnotationBody, "target"> & PreviewDetails,
): InlineFootnote {
  const target = ref.target ?? definition?.target;
  return {
    ...definition,
    body: definition?.body ?? "",
    id: ref.id,
    label: ref.anchor.label,
    kind: ref.kind,
    // Legacy canvases normalize newer annotation kinds to "annotation".
    referenceKind:
      ref.originalKind === "page_reference" || ref.originalKind === "index_reference"
        ? ref.originalKind
        : ref.kind,
    ...(ref.previewKind && { previewKind: ref.previewKind }),
    ...(ref.hasHeimu && { hasHeimu: true }),
    ...(ref.image && { image: ref.image }),
    ...(target && { target }),
    ...(ref.term && { term: ref.term }),
    ...(ref.definition && { definition: ref.definition }),
    ...(ref.source && { source: ref.source }),
    ...(ref.printedPageLabel && { printedPageLabel: ref.printedPageLabel }),
    ...(ref.chapterTitle && { chapterTitle: ref.chapterTitle }),
    ...(ref.excerpt && { excerpt: ref.excerpt }),
    ...(ref.text && { text: ref.text }),
    ...(ref.alt && { alt: ref.alt }),
    ...(ref.caption && { caption: ref.caption }),
    ...(ref.candidates && { candidates: ref.candidates }),
    ...(ref.anchor.type === "text"
      ? { startUtf16: ref.anchor.startUtf16, endUtf16: ref.anchor.endUtf16 }
      : { point: true }),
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

function validPoint(text: string, offset: number | undefined): offset is number {
  return text.length > 0 && offset !== undefined && isGraphemeBoundary(text, offset);
}

function matchesRange(
  text: string,
  note: Pick<InlineFootnote, "startUtf16" | "endUtf16" | "label">,
) {
  const { startUtf16: start, endUtf16: end } = note;
  return (
    start != null &&
    end != null &&
    start < end &&
    isGraphemeRange(text, start, end) &&
    text.slice(start, end) === note.label &&
    !/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(note.label)
  );
}

export function verifiedFootnotes(text: string, notes: readonly InlineFootnote[]) {
  return notes.filter((note) => {
    const { startUtf16, endUtf16 } = note;
    if (startUtf16 == null && endUtf16 == null) return true;
    if (startUtf16 === endUtf16) return validPoint(text, startUtf16);
    return matchesRange(text, note);
  });
}

// Half-open UTF-16 intervals. Process every boundary once, keeping only active
// references instead of rescanning the whole paragraph for each slice.
function scanReferences<T extends ReaderInlineReference | InlineFootnote>(
  text: string,
  refs: readonly T[],
) {
  const events = new Map<number, { start: T[]; end: T[] }>();
  const points = new Map<number, T[]>();
  const fallback: T[] = [];
  function at(offset: number) {
    if (!events.has(offset)) events.set(offset, { start: [], end: [] });
    return events.get(offset)!;
  }
  at(text.length);
  const atPoint = (offset: number, ref: T) => {
    const list = points.get(offset) ?? [];
    list.push(ref);
    points.set(offset, list);
  };
  for (const ref of refs) {
    if ("anchor" in ref) {
      const range = ref.anchor;
      if (range.type !== "text") {
        fallback.push(ref);
        continue;
      }
      const { startUtf16: start, endUtf16: end } = range;
      if (start == null || end == null) {
        fallback.push(ref);
      } else if (matchesRange(text, range)) {
        at(start).start.push(ref);
        at(end).end.push(ref);
      } else {
        fallback.push(ref);
      }
      continue;
    }
    const note = ref as InlineFootnote & { readonly type?: string; readonly offsetUtf16?: number };
    // A point consumes no code units. Keep its reference identity even when
    // another point or a text range starts at exactly the same offset.
    if (note.type && note.type !== "text") {
      const offset = note.offsetUtf16;
      if (validPoint(text, offset)) atPoint(offset, ref);
      else fallback.push(ref);
      continue;
    }
    const { startUtf16: start, endUtf16: end } = note;
    if (start == null || end == null) {
      fallback.push(ref);
    } else if (start === end && validPoint(text, start)) {
      atPoint(start, ref);
    } else if (start < end && isGraphemeRange(text, start, end)) {
      at(start).start.push(ref);
      at(end).end.push(ref);
    } else {
      fallback.push(ref);
    }
  }
  const active = new Set<T>();
  const boundaries = new Set<number>([0, ...events.keys(), ...points.keys()]);
  const segments: { start: number; end: number; text: string; refs: T[] }[] = [];
  let start = 0;
  for (const end of [...boundaries].sort((a, b) => a - b)) {
    if (end > start) {
      segments.push({ start, end, text: text.slice(start, end), refs: [...active] });
    }
    for (const ref of points.get(end) ?? []) {
      segments.push({ start: end, end, text: "", refs: [ref] });
    }
    const event = events.get(end);
    if (event) {
      for (const ref of event.end) active.delete(ref);
      for (const ref of event.start) active.add(ref);
    }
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
  readonly scope?: ReaderPreviewScope | undefined;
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

function getPopoverLayout(trigger: DOMRect, tall: boolean): PopoverLayout {
  const visual = window.visualViewport;
  const root = getComputedStyle(document.documentElement);
  const safe = (edge: string) => parseFloat(root.getPropertyValue("--ps-safe-" + edge)) || 0;
  const left = (visual?.offsetLeft ?? 0) + safe("left") + 16;
  const top = (visual?.offsetTop ?? 0) + safe("top") + 12;
  const right = (visual?.offsetLeft ?? 0) + (visual?.width ?? innerWidth) - safe("right") - 16;
  const bottom = (visual?.offsetTop ?? 0) + (visual?.height ?? innerHeight) - safe("bottom") - 12;
  const availWidth = Math.max(0, right - left);
  const availHeight = Math.max(0, bottom - top);
  const narrow = availWidth < 608;
  const width = Math.min(narrow ? 344 : 420, availWidth);
  const offscreen =
    trigger.bottom < top || trigger.top > bottom || trigger.right < left || trigger.left > right;
  const above = Math.max(0, trigger.top - top - 10);
  const below = Math.max(0, bottom - trigger.bottom - 10);
  const bestVertical = Math.max(above, below);
  const sheet = offscreen || bestVertical < 180 || (narrow && (width < 320 || tall));
  const useAbove = above >= below;
  const preferredLeft = narrow ? trigger.left + (trigger.width - width) / 2 : trigger.left;
  return {
    sheet,
    compact: narrow && !sheet,
    style: {
      width,
      maxWidth: narrow ? "min(344px, calc(100vw - 32px))" : 420,
      left: sheet ? left + (availWidth - width) / 2 : clamp(preferredLeft, left, right - width),
      maxHeight: sheet ? Math.min(availHeight, 480) : Math.min(bestVertical, narrow ? 320 : 420),
      // With an on-screen keyboard even the header and footer may not fit.
      ...(availHeight < 220 && { overflowY: "auto" }),
      ...(sheet
        ? { bottom: innerHeight - bottom }
        : useAbove
          ? { bottom: innerHeight - trigger.top + 10 }
          : { top: trigger.bottom + 10 }),
    },
  };
}

function stop(event: SyntheticEvent<HTMLElement>) {
  event.stopPropagation();
}

const titles: Record<PreviewKind, string> = {
  footnote: "注释",
  endnote: "尾注",
  citation: "引用",
  glossary: "词条",
  annotation: "批注",
  reference: "参照",
  index: "索引",
  index_reference: "索引",
  page_reference: "页码",
  cross_reference: "参照",
  image: "插图",
  auxiliary: "附文",
  unavailable: "预览",
};

const unavailable = "未能定位到对应内容";
const spoiler = "[黑幕]";

function previewKind(note: InlineFootnote): PreviewKind {
  const type = note.target?.type;
  if (note.previewKind === "unavailable" || note.kind === "unavailable" || type === "unavailable")
    return "unavailable";
  if (type === "image" || note.previewKind === "image") return "image";
  if (type === "auxiliary") return "auxiliary";
  return note.referenceKind ?? note.kind ?? "footnote";
}

function hiddenTarget(note: InlineFootnote, scope?: ReaderPreviewScope) {
  const target = note.target;
  return (
    !!scope &&
    !!target &&
    target.type !== "candidates" &&
    target.type !== "unavailable" &&
    previewTargetHidden(scope.chapters, target)
  );
}

function noteTitle(note: InlineFootnote, scope?: ReaderPreviewScope) {
  const kind = previewKind(note);
  const title = titles[kind] ?? "预览";
  if (
    previewContent(note).covered ||
    hiddenTarget(note, scope) ||
    (Array.isArray(note.candidates) && note.candidates.some((item) => item?.hasHeimu))
  )
    return title;
  const term = note.term ?? note.target?.term;
  const page = note.printedPageLabel ?? note.target?.printedPageLabel;
  const label = [term, page].filter(Boolean).join(" · ") || note.label;
  return typeof label === "string" && label && !label.includes(spoiler)
    ? title + " · " + label
    : title;
}

function expandCandidates(notes: readonly InlineFootnote[]): InlineFootnote[] {
  return notes.flatMap((note) => {
    if (previewKind(note) === "unavailable") return [note];
    const raw =
      note.candidates ?? (note.target?.type === "candidates" ? note.target.candidates : undefined);
    const candidates = Array.isArray(raw)
      ? raw.filter((item): item is PreviewCandidate => !!item && typeof item === "object")
      : undefined;
    if (!candidates?.length) {
      if (note.previewKind !== "candidates" && !candidates) return [note];
      return [{ ...note, kind: "unavailable" as const }];
    }
    const covered = previewContent(note).covered;
    // Each location owns its content. Never substitute a sibling's body or
    // the parent's target for an unresolved choice.
    return candidates.map((item): InlineFootnote => ({
      ...(note.term && { term: note.term }),
      ...item,
      id: note.id,
      kind: item.kind ?? note.referenceKind ?? note.kind ?? "reference",
      hasHeimu: covered || !!item.hasHeimu,
      label: item.label || item.printedPageLabel || item.chapterTitle || note.label,
      body: item.body ?? "",
    }));
  });
}

function excerpt(text: string): string {
  if (text.length <= 240) return text;
  if (typeof Intl.Segmenter !== "function") {
    const end = snapGraphemeEnd(text, 239);
    return end > 0 ? text.slice(0, end) + "…" : "";
  }
  const segments = new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text);
  let count = 0;
  let end = 0;
  for (const { index } of segments) {
    if (count === 239) end = index;
    if (++count > 240) return text.slice(0, end) + "…";
  }
  return text;
}

function revealedParagraph(note: InlineFootnote, scope?: ReaderPreviewScope) {
  const target = note.target;
  if (!scope?.bookId || target?.type !== "text") return "";
  const chapter = previewChapter(scope.chapters, target);
  if (!chapter || ("bookId" in target && target.bookId !== scope.bookId)) return "";
  const binding = scope.getPreviewWindow?.(chapter);
  if (
    !binding ||
    binding.bookId !== scope.bookId ||
    binding.chapterKey !== chapter.key ||
    binding.chapterIndex !== chapter.index ||
    binding.windowId !== chapter.windowId ||
    binding.signal !== chapter.windowInvalidated ||
    binding.signal.aborted
  )
    return "";
  const line = chapter.paragraphs.find((p) => p.index === target.paragraphIndex);
  if (
    !line?.hasHeimu ||
    !Number.isSafeInteger(target.startUtf16) ||
    target.startUtf16 < 0 ||
    target.startUtf16 > line.text.length
  )
    return "";
  const start = Math.max(0, target.startUtf16 - 160);
  return line.text.slice(start, start + 800).trim();
}

function previewContent(note: InlineFootnote, revealScope?: ReaderPreviewScope) {
  const kind = previewKind(note);
  const target = note.target;
  const runs = note.runs;
  const runText = runs?.map((run) => (run.type === "break" ? "\n" : run.text)).join("") ?? "";
  const body = runText.trim() ? runText : note.body.trim() ? note.body : note.text || target?.text;
  const source = note.source ?? target?.source;
  const chapter = note.chapterTitle ?? target?.chapterTitle;
  const caption = note.caption ?? target?.caption ?? note.image?.caption;
  const alt = note.alt ?? target?.alt ?? note.image?.alt;
  const location =
    note.previewKind === "excerpt" ||
    kind === "reference" ||
    kind === "index" ||
    kind === "index_reference" ||
    kind === "page_reference" ||
    kind === "cross_reference";
  const exact = target?.type === "text" ? target.exact : undefined;
  const full = location
    ? note.excerpt || target?.excerpt || body || exact || ""
    : kind === "glossary"
      ? note.definition || target?.definition || body || ""
      : body || note.excerpt || target?.excerpt || exact || "";
  // Do not offer an irreversibly redacted marker as copyable content.
  const visible = full.trim() === spoiler ? revealedParagraph(note, revealScope) : full;
  const text =
    kind === "unavailable" || !visible.trim() || visible.trim() === spoiler
      ? ""
      : location
        ? excerpt(visible)
        : visible;
  const protectedText = [
    note.body,
    runText,
    full,
    source,
    chapter,
    caption,
    alt,
    note.label,
    note.term,
    note.printedPageLabel,
    target?.term,
    target?.printedPageLabel,
    exact,
  ];
  return {
    kind,
    text,
    runs: text && text === runText ? runs : undefined,
    chapter,
    source,
    caption,
    alt,
    covered:
      !!note.hasHeimu ||
      !!target?.hasHeimu ||
      protectedText.some((value) => typeof value === "string" && value.includes(spoiler)),
  };
}

function imageSource(target: ImageTarget | undefined, scope?: ReaderPreviewScope) {
  if (!target || !scope) return;
  try {
    return previewImage(scope, target);
  } catch {
    // The reader may have closed between the click and the window lookup.
    return;
  }
}

function PreviewImage({ src, alt, signal }: { src: string; alt: string; signal: AbortSignal }) {
  const [failed, setFailed] = useState(false);
  const request = useRef<ReturnType<typeof watchPreviewImage> | null>(null);
  useLayoutEffect(() => {
    const current = watchPreviewImage(signal, () => setFailed(true));
    request.current = current;
    return () => {
      current.dispose();
      request.current = null;
    };
  }, [signal]);
  if (failed || signal.aborted) return <p>{unavailable}</p>;
  return (
    <img
      src={src}
      alt={alt || "插图"}
      draggable={false}
      referrerPolicy="no-referrer"
      style={{ display: "block", maxWidth: "100%", maxHeight: "min(32vh, 240px)", margin: "auto" }}
      onError={() => request.current?.error()}
    />
  );
}

export function InlineNoteBody({
  note,
  scope,
  revealed = false,
  content = previewContent(note, revealed ? scope : undefined),
}: {
  note: InlineFootnote;
  scope?: ReaderPreviewScope | undefined;
  revealed?: boolean;
  content?: ReturnType<typeof previewContent>;
}) {
  const target = note.target;
  const hidden = hiddenTarget(note, scope);
  if ((content.covered || hidden) && !revealed) return <p>{spoiler}</p>;
  const { kind, text, runs, chapter, source, caption, alt } = content;
  const image = kind === "image";
  if (kind === "unavailable" || (!text && !image)) return <p>{unavailable}</p>;
  const resource = image && target?.type === "image" ? imageSource(target, scope) : undefined;
  if (image && !resource) return <p>{unavailable}</p>;
  return (
    <>
      {chapter && (
        <p>
          <strong>{chapter}</strong>
        </p>
      )}
      {resource && <PreviewImage key={resource.src} {...resource} alt={alt || resource.alt} />}
      {image && caption && <p>{caption}</p>}
      {runs ? (
        <TextRuns runs={runs} />
      ) : (
        text.split(/\n{2,}/).map((p, i) => p && <p key={i}>{p}</p>)
      )}
      {source && <p>来源 · {source}</p>}
    </>
  );
}

function TextRuns({ runs }: { runs: readonly PureFootnoteRun[] }) {
  return runs.map((run, i) => {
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

// ReaderCanvas renders the point's synthetic label as a single text child.
// Swap only that placeholder, never a range's own text or marked-up children.
// An empty, raised ring keeps textContent and the line height unchanged. The
// native label remains the hit-test target and its button has the full name.
function mountPointMarker(anchor: HTMLElement, label: string) {
  const placeholder = anchor.firstChild;
  if (
    placeholder &&
    (placeholder.nodeType !== Node.TEXT_NODE ||
      placeholder.nextSibling ||
      placeholder.nodeValue !== label)
  )
    return;
  const marker = anchor.ownerDocument.createElement("span");
  marker.setAttribute("data-ps-skip", "true");
  marker.setAttribute("aria-hidden", "true");
  marker.title = label.includes(spoiler) ? spoiler : label;
  Object.assign(marker.style, {
    display: "inline-block",
    boxSizing: "border-box",
    width: "0.55em",
    height: "0.55em",
    marginInline: "0.12em",
    verticalAlign: "0.3em",
    border: "0.12em solid currentColor",
    borderRadius: "50%",
    userSelect: "none",
  });
  if (placeholder) anchor.replaceChild(marker, placeholder);
  else anchor.appendChild(marker);
  return () => {
    if (marker.parentNode !== anchor) return;
    if (placeholder) anchor.replaceChild(placeholder, marker);
    else marker.remove();
  };
}

export function InlineNote({
  note: primary,
  notes,
  triggerId,
  anchor,
  onOpen,
  onOpenChange,
  scope,
}: InlineNoteProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [group, setGroup] = useState<readonly InlineFootnote[]>([]);
  const [index, setIndex] = useState(0);
  const note = group[index] ?? primary;
  const open = group.length > 0;
  const title = noteTitle(note, scope);
  const maskedTrigger = previewContent(primary).covered || hiddenTarget(primary, scope);
  const [feedback, setFeedback] = useState("");
  const [revealedHeimu, setRevealedHeimu] = useState(false);
  const content = open ? previewContent(note, revealedHeimu ? scope : undefined) : undefined;
  const covered = (content?.covered || hiddenTarget(note, scope)) && !revealedHeimu;
  const copyRequest = useRef(0);
  const bodyRef = useRef<HTMLDivElement>(null);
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
    setGroup(expandCandidates(items));
    onOpen?.(items[0]!);
  }

  useLayoutEffect(() => {
    const synthetic =
      primary.point || (primary.startUtf16 != null && primary.startUtf16 === primary.endUtf16);
    const source = synthetic && anchor?.();
    if (source) return mountPointMarker(source, maskedTrigger ? spoiler : primary.label);
  }, [anchor, primary, maskedTrigger]);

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
      const body = bodyRef.current;
      const tall = (body?.scrollHeight ?? 0) > 260 || (node.textContent?.length ?? 0) > 300;
      setLayout(getPopoverLayout(rect, tall));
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
    const previous = document.activeElement;
    // Prevent showModal from remembering a pointer-focused label control.
    if (!keyboard.current && document.activeElement === trigger) trigger.blur();
    if (typeof node.showModal === "function") node.showModal();
    else node.setAttribute("open", "");
    node.querySelector("button")?.focus({ preventScroll: true });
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
        if (previous instanceof HTMLElement && previous !== trigger && previous.isConnected) {
          previous.focus({ preventScroll: true });
        }
        clearFocus(source);
        clearFocus(trigger);
      }
    };
  }, [close, open]);

  useLayoutEffect(() => {
    if (open) measureCurrent.current?.();
  }, [open, note, revealedHeimu]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const node = dialog.current;
      if (event.key === "Tab" && node) {
        const items = node.querySelectorAll<HTMLElement>('button:not(:disabled), [tabindex="0"]');
        const first = items[0];
        const last = items[items.length - 1];
        if (
          !node.contains(document.activeElement) ||
          document.activeElement === (event.shiftKey ? first : last)
        ) {
          event.preventDefault();
          (event.shiftKey ? last : first)?.focus({ preventScroll: true });
        }
        return;
      }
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
  return (
    <span className="inline-note-host" data-reader-interactive="true" data-ps-skip="true">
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
        aria-label={noteTitle(primary, scope)}
        aria-haspopup="dialog"
        data-note-id={primary.id}
        data-inline-ref-id={primary.id}
        onPointerDown={stop}
        onPointerUp={stop}
        onMouseDown={stop}
        onClick={toggle}
      >
        {!anchor && (maskedTrigger ? spoiler : primary.label || noteTitle(primary, scope))}
      </button>
      {open &&
        content &&
        createPortal(
          <dialog
            ref={dialog}
            {...({ closedby: "any" } as Record<string, string>)}
            className="inline-note-popover reader-float"
            data-sheet={layout?.sheet || undefined}
            data-compact={layout?.compact || undefined}
            aria-label={title}
            aria-modal="true"
            onKeyDown={stop}
            onLoad={() => measureCurrent.current?.()}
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
              <strong
                className="ps-display-title"
                style={{ overflow: "hidden", whiteSpace: "nowrap", textOverflow: "ellipsis" }}
              >
                {title}
              </strong>
              <button type="button" className="reader-action" aria-label="关闭" onClick={close}>
                ×
              </button>
            </header>
            <div className="inline-note-body" ref={bodyRef} tabIndex={0} style={{ minHeight: 44 }}>
              {group.length > 1 && (
                <div
                  role="group"
                  aria-label="选择预览位置"
                  style={{ display: "flex", flexWrap: "wrap", maxHeight: 132, overflowY: "auto" }}
                >
                  {group.map((item, i) => (
                    <button
                      key={i}
                      type="button"
                      className="reader-action"
                      style={{
                        maxWidth: "100%",
                        whiteSpace: "normal",
                        overflowWrap: "anywhere",
                        textDecoration: i === index ? "underline" : "none",
                      }}
                      aria-pressed={i === index}
                      onClick={() => {
                        if (i === index) return;
                        copyRequest.current++;
                        setFeedback("");
                        setRevealedHeimu(false);
                        setIndex(i);
                        if (bodyRef.current) bodyRef.current.scrollTop = 0;
                      }}
                    >
                      {i + 1}. {noteTitle(item, scope)}
                    </button>
                  ))}
                </div>
              )}
              {covered ? (
                <button
                  type="button"
                  className="reader-action"
                  onClick={() => {
                    setRevealedHeimu(true);
                    bodyRef.current?.focus({ preventScroll: true });
                  }}
                >
                  此处含手动黑幕内容，点按揭开
                </button>
              ) : (
                <InlineNoteBody
                  note={note}
                  content={content}
                  scope={scope}
                  revealed={revealedHeimu}
                />
              )}
            </div>
            {!covered && content.text && (
              <footer style={{ color: "var(--ink-primary)" }}>
                <button
                  type="button"
                  className="reader-action"
                  onClick={async () => {
                    const request = ++copyRequest.current;
                    try {
                      await navigator.clipboard.writeText(content.text);
                      if (request === copyRequest.current) setFeedback("已复制");
                    } catch {
                      if (request === copyRequest.current) setFeedback("复制失败，请手动复制");
                    }
                  }}
                >
                  复制
                </button>
                <span role="status">{feedback}</span>
              </footer>
            )}
          </dialog>,
          triggerRef.current?.closest(".ps-reader-root") ?? document.body,
        )}
    </span>
  );
}

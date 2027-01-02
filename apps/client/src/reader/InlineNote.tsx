import {
  useLayoutEffect,
  useRef,
  useState,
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
import { isGraphemeBoundary, isGraphemeRange } from "@powlshaw/reader-core";
import {
  AnnotationModal,
  type AnnotationModalCandidate,
  type AnnotationModalProps,
} from "./AnnotationModal";
import type { InlineCandidate } from "./inlineHitTest";
import {
  getNoteContent,
  mergeNoteCandidates,
  printedLabel,
  type NoteBodyRequest,
} from "./noteContent";
import { noteTextTarget } from "./noteHistory";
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
  readonly hasHeimu?: boolean | undefined;
  readonly term?: string | undefined;
  readonly definition?: string | undefined;
  readonly source?: string | undefined;
  readonly printedPageLabel?: string | undefined;
  readonly chapterTitle?: string | undefined;
  readonly excerpt?: string | undefined;
  readonly text?: string | undefined;
  readonly alt?: string | undefined;
  readonly caption?: string | undefined;
}

type PreviewTarget = PreviewFields &
  (
    | ReaderInternalTarget
    | { readonly type: "candidates"; readonly candidates: readonly PreviewCandidate[] }
    | { readonly type: "unavailable" }
  );
type ImageTarget = Extract<PreviewTarget, { type: "image" }>;

interface PreviewCandidate extends PreviewFields {
  readonly id?: string;
  readonly label?: string;
  readonly kind?: PreviewKind;
  readonly body?: string | undefined;
  readonly runs?: ReaderInlineNote["runs"];
  readonly paragraphs?: ReaderInlineNote["paragraphs"];
  readonly truncated?: boolean | undefined;
  readonly completeness?: ReaderInlineNote["completeness"];
  readonly missingReason?: ReaderInlineNote["missingReason"];
  readonly definitionLocation?: ReaderInlineNote["definitionLocation"];
  readonly target?: PreviewTarget;
}

interface PreviewDetails extends PreviewFields {
  readonly image?: ReaderAnnotationBody["image"];
  readonly target?: PreviewTarget | undefined;
  readonly candidates?: readonly PreviewCandidate[] | undefined;
}

export type InlineFootnote = Omit<ReaderInlineNote, "kind"> &
  PreviewDetails & {
    readonly definitionId?: string;
    readonly candidateId?: string;
    readonly kind?: PreviewKind | undefined;
    readonly referenceKind?: PreviewKind;
    readonly alternatives?: readonly InlineFootnote[];
    readonly point?: boolean;
  };

function pointOffset(anchor: ReaderInlineReference["anchor"]) {
  if (anchor.type !== "point" && anchor.type !== "image") return;
  if (anchor.type === "point" && anchor.occurrence === undefined) return anchor.offsetUtf16;
  const { occurrence } = anchor;
  if (occurrence != null && Number.isSafeInteger(occurrence) && occurrence >= 0)
    return anchor.offsetUtf16;
}

export function annotationNote(
  ref: Omit<ReaderAnnotationRef, "kind" | "target"> &
    PreviewDetails & { readonly kind: PreviewKind },
  definition?: Omit<ReaderAnnotationBody, "target"> & PreviewDetails,
): InlineFootnote {
  if (definition?.id !== ref.definitionId) definition = undefined;
  const target = ref.target ?? definition?.target;
  const offset = pointOffset(ref.anchor);
  const candidates = mergeNoteCandidates<PreviewCandidate>(ref.candidates, definition?.candidates);
  const generation = ref.semanticGeneration ?? ref.generation ?? definition?.semanticGeneration;
  return {
    ...definition,
    body: definition?.body ?? "",
    id: ref.id,
    definitionId: ref.definitionId,
    ...(generation !== undefined && { semanticGeneration: generation }),
    label: printedLabel(ref.anchor) || "注",
    kind: ref.kind,
    ...(ref.completeness && { completeness: ref.completeness }),
    ...(ref.missingReason && { missingReason: ref.missingReason }),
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
    ...(candidates.length && { candidates }),
    ...(ref.anchor.type === "text"
      ? { startUtf16: ref.anchor.startUtf16, endUtf16: ref.anchor.endUtf16 }
      : { point: true, ...(offset != null && { startUtf16: offset, endUtf16: offset }) }),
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
  const label = ("anchor" in note ? printedLabel(note.anchor) : note.label).trim();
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
  return offset !== undefined && isGraphemeBoundary(text, offset);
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
        // A source offset is a boundary, never a span of the image's alt text.
        // Occurrence identifies the artwork, not its position in the paragraph.
        const offset = pointOffset(range);
        if (validPoint(text, offset)) atPoint(offset, ref);
        else fallback.push(ref);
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
  readonly onViewOriginal?: AnnotationModalProps["onViewOriginal"];
  readonly onReparse?: AnnotationModalProps["onReparse"];
  readonly reparsing?: boolean;
}

function stop(event: SyntheticEvent<HTMLElement>) {
  event.stopPropagation();
}

const reparseGuide = "个人 EPUB 可在书架的书籍菜单中选择“重新解析排版与注释”。";

function MissingNote() {
  return (
    <p role="status" style={{ userSelect: "none", WebkitUserSelect: "none" }}>
      未能定位到对应内容。{reparseGuide}
    </p>
  );
}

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

function maskedNote(note: InlineFootnote, scope?: ReaderPreviewScope) {
  return (
    previewContent(note).covered ||
    hiddenTarget(note, scope) ||
    (Array.isArray(note.candidates) && note.candidates.some((item) => item?.hasHeimu))
  );
}

function noteHeading(
  note: InlineFootnote,
  masked: boolean,
): {
  title: NonNullable<AnnotationModalProps["title"]>;
  marker?: string;
} {
  const kind = note.referenceKind ?? note.kind;
  if (kind === "index" || kind === "index_reference" || kind === "page_reference")
    return { title: "索引" };
  // A marker can carry an entire image alt sentence. Only accept a complete
  // short label. Never scan a term, page description or body for a number.
  if (masked || note.label.length > 24) return { title: "注释" };
  const label = note.label.trim().normalize("NFKC");
  const marker = label.replace(/^(?:注释|[译譯][注註])\s*:?\s*/u, "").replace(prefix, "");
  const closing = brackets[marker.charAt(0)];
  const token = closing && marker.endsWith(closing) ? marker.slice(1, -1).trim() : marker;
  const number = token.replace(prefix, "").replace(/^\^/u, "");
  const translated = /^[译譯][注註]/u.test(label) || /^[译譯][注註]/u.test(token);
  if (!/^\d{1,5}$/u.test(number)) return { title: "注释" };
  return { title: translated ? "译注" : "注释", marker: number };
}

function expandCandidates(notes: readonly InlineFootnote[]): InlineFootnote[] {
  return notes.flatMap((note) => {
    const candidates = mergeNoteCandidates<PreviewCandidate>(
      note.candidates,
      note.target?.type === "candidates" ? note.target.candidates : undefined,
    );
    if (!candidates.length) {
      if (note.previewKind !== "candidates" && note.target?.type !== "candidates") return [note];
      return [{ ...note, kind: "unavailable" as const }];
    }
    const covered = previewContent(note).covered;
    // Each location owns its content. Never substitute a sibling's body or
    // the parent's target for an unresolved choice.
    return candidates.map((item, index): InlineFootnote => ({
      ...(note.term && { term: note.term }),
      ...item,
      id: item.id || note.id + "-" + index,
      // A synthesized React key must never be sent as a native candidate id.
      candidateId: item.id ?? "",
      definitionId: note.definitionId ?? note.id,
      ...(note.semanticGeneration !== undefined && { semanticGeneration: note.semanticGeneration }),
      kind: item.kind ?? note.referenceKind ?? note.kind ?? "reference",
      hasHeimu: covered || !!item.hasHeimu,
      label: item.label || item.printedPageLabel || item.chapterTitle || note.label,
      body: item.body ?? "",
    }));
  });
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
  return line.text;
}

function previewContent(note: InlineFootnote, revealScope?: ReaderPreviewScope) {
  const target = note.target;
  // Keep literal text independent of UI recovery messages. The body and the
  // modal both withhold this content until their own explicit reveal.
  const content = getNoteContent(note, undefined, true);
  const kind = previewKind(note);
  const redacted = note.body.trim() === spoiler;
  const text =
    redacted && kind !== "unavailable" ? revealedParagraph(note, revealScope) : content.text;
  return {
    kind,
    text,
    runs: text === content.text ? content.runs : undefined,
    chapter: note.chapterTitle ?? target?.chapterTitle,
    source: content.source ?? target?.source,
    caption: note.caption ?? target?.caption ?? note.image?.caption,
    alt: note.alt ?? target?.alt ?? note.image?.alt,
    covered: content.hasHeimu,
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
  if (failed || signal.aborted) return <MissingNote />;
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
  if (!text && !image) return <MissingNote />;
  const resource = image && target?.type === "image" ? imageSource(target, scope) : undefined;
  if (image && !resource) return <MissingNote />;
  const location = [note.term ?? target?.term, note.printedPageLabel ?? target?.printedPageLabel]
    .filter(Boolean)
    .join(" · ");
  return (
    <>
      {kind === "unavailable" && <MissingNote />}
      {location && <p>{location}</p>}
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
  open: (notes: readonly InlineFootnote[], point?: Point) => void;
};
const controls = new WeakMap<HTMLElement, NoteControl>();
const listeners = new WeakMap<Document, number>();

// The stage also captures clicks for legacy index and image previews. Claim
// only registered native note controls before that fallback can open a second
// kind of dialog. Neither ordinary links nor text-selection clicks belong here.
function activateNote(event: MouseEvent) {
  if (event.defaultPrevented || event.button !== 0 || !(event.target instanceof Element)) return;
  const hit = event.target.closest<HTMLElement>(".inline-note-anchor, .inline-note-trigger");
  if (
    !hit ||
    !hit.closest(".ps-reader-root") ||
    hit.closest("[inert], [hidden], .reader-orig-hidden")
  )
    return;
  const button = hit instanceof HTMLLabelElement ? hit.control : hit;
  const control = button && controls.get(button);
  if (!control || button.matches(":disabled") || button.getAttribute("aria-expanded") === "true")
    return;
  const doc = hit.ownerDocument;
  if (doc.querySelector('dialog[open], [aria-modal="true"]') && !hit.closest("dialog:modal"))
    return;
  const selection = doc.getSelection();
  if (selection && !selection.isCollapsed && selection.containsNode(hit, true)) return;
  event.preventDefault();
  event.stopPropagation();
  control.open(control.notes, event.detail ? { x: event.clientX, y: event.clientY } : undefined);
}

function bindNoteClicks(doc: Document) {
  const count = listeners.get(doc) ?? 0;
  if (!count) doc.addEventListener("click", activateNote, true);
  listeners.set(doc, count + 1);
  return () => {
    const remaining = (listeners.get(doc) ?? 1) - 1;
    if (remaining) listeners.set(doc, remaining);
    else {
      doc.removeEventListener("click", activateNote, true);
      listeners.delete(doc);
    }
  };
}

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
function mountPointMarker(anchor: HTMLElement, label: string, title: string) {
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
  marker.title = title;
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

// Only inspect the owning reference on activation. A repeated label or a
// definition in a different chapter cannot supply a generation or a body.
function owningChapter(note: InlineFootnote, scope?: ReaderPreviewScope) {
  const matches = scope?.chapters.filter(
    (chapter) =>
      !chapter.deferred &&
      !chapter.windowInvalidated?.aborted &&
      chapter.paragraphs.some((line) =>
        note.definitionId
          ? line.inlineRefs?.some(
              (ref) =>
                ref.id === note.id &&
                ref.channel === "annotation" &&
                ref.definitionId === note.definitionId,
            )
          : line.footnotes?.some((item) => item.id === note.id),
      ),
  );
  return matches?.length === 1 ? matches[0] : undefined;
}

function modalCandidate(
  note: InlineFootnote,
  scope: ReaderPreviewScope | undefined,
  canView: boolean,
  canJump: boolean,
  generation: number | undefined,
): AnnotationModalCandidate {
  const { kind, text, source, chapter, covered, alt, caption } = previewContent(note);
  const raw = note.target;
  const target = raw?.type === "candidates" || raw?.type === "unavailable" ? undefined : raw;
  const original =
    !target || target.type === "text"
      ? noteTextTarget(target, note.definitionLocation, scope?.chapters)
      : target;
  const invalid =
    (target && scope && "bookId" in target && target.bookId !== scope.bookId) ||
    (!original && (target?.type === "text" || note.definitionLocation));
  const resolved = !invalid && original && (canView || (canJump && original.type === "text"));
  const image = target?.type === "image" ? imageSource(target, scope) : undefined;
  const unavailable = kind === "unavailable" || invalid || (kind === "image" && !image);
  const needsBody =
    !text ||
    note.truncated ||
    note.completeness === "partial" ||
    note.completeness === "truncated" ||
    note.previewKind === "excerpt" ||
    !!note.excerpt ||
    unavailable;
  const request: NoteBodyRequest | undefined =
    needsBody &&
    !image &&
    note.candidateId !== "" &&
    !invalid &&
    scope?.bookId &&
    generation !== undefined &&
    typeof window !== "undefined" &&
    "__TAURI_INTERNALS__" in window
      ? {
          bookId: scope.bookId,
          definitionId: note.definitionId ?? note.id,
          semanticGeneration: generation,
          ...(note.candidateId && { candidateId: note.candidateId }),
        }
      : undefined;
  const destination =
    target && target.type !== "auxiliary"
      ? scope?.chapters.find(
          (ch) => ch.key === target.chapterKey && ch.index === target.chapterIndex,
        )
      : undefined;
  const chapterTitle =
    chapter ||
    destination?.title ||
    (note.candidateId && target?.type === "text" ? `第 ${target.chapterIndex + 1} 章` : undefined);
  const printedPageLabel = note.printedPageLabel ?? raw?.printedPageLabel;
  return {
    id: note.id,
    body: text,
    hasHeimu: covered || hiddenTarget(note, scope),
    ...(request && { request }),
    ...(note.body.trim() === spoiler && { revealText: () => revealedParagraph(note, scope) }),
    ...(image && {
      media: (
        <>
          <PreviewImage key={image.src} {...image} alt={alt || image.alt} />
          {caption && <p className="m-0">{caption}</p>}
        </>
      ),
    }),
    ...(resolved && { target: original }),
    ...(chapterTitle && { chapterTitle }),
    ...(source && { source }),
    ...(printedPageLabel && { printedPageLabel }),
    ...(note.candidateId && { label: note.label }),
    ...(note.truncated && { truncated: true }),
    ...(note.completeness && { completeness: note.completeness }),
    ...(note.missingReason && { missingReason: note.missingReason }),
    ...(note.previewKind && { previewKind: note.previewKind }),
    ...(!note.previewKind && !note.body && note.excerpt && { previewKind: "excerpt" }),
    ...(unavailable && { previewKind: "unavailable" }),
  };
}

// The host snapshots the current page and restores focus by the marker id.
// Give its numeric callback the exact set of targets shown in this dialog.
function navigationNote(primary: InlineFootnote, group: readonly AnnotationModalCandidate[]) {
  const targets = new Map<string, PreviewCandidate>();
  for (const { id, target } of group) {
    if (target?.type !== "text") continue;
    const key = JSON.stringify([
      target.chapterKey,
      target.chapterIndex,
      target.paragraphIndex,
      target.startUtf16,
      target.endUtf16,
      target.exact,
    ]);
    targets.set(key, { id, target });
  }
  return { ...primary, target: undefined, candidates: [...targets.values()] };
}
interface OpenNote {
  readonly group: readonly AnnotationModalCandidate[];
  readonly bookId: string | undefined;
  readonly noteId: string;
  readonly signals: ReadonlySet<AbortSignal>;
  readonly original?: string;
  readonly covered?: boolean;
  readonly trigger: HTMLButtonElement;
  readonly source: HTMLElement;
  readonly keyboard: boolean;
}

export function InlineNote({
  onJump,
  onViewOriginal,
  onReparse,
  reparsing,
  note: primary,
  notes,
  triggerId,
  anchor,
  onOpen,
  onOpenChange,
  scope,
}: InlineNoteProps) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [session, setActive] = useState<OpenNote | null>(null);
  const active =
    session && session.bookId === scope?.bookId && session.noteId === primary.id ? session : null;
  const open = active !== null;
  const masked = maskedNote(primary, scope);
  const heading = noteHeading(primary, masked);
  const title = heading.marker ? heading.title + " [" + heading.marker + "]" : heading.title;
  const close = () => setActive(null);

  function show(items: readonly InlineFootnote[], click?: Point) {
    const trigger = triggerRef.current;
    if (!trigger || !items.length) return;
    // An overlap split can leave several labels attached to one control.
    const clickedLabel =
      click && trigger.labels && trigger.labels.length > 1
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
    const source = clickedLabel ?? (anchor ? anchor() : trigger);
    if (!source?.isConnected) return;
    const signals = new Set<AbortSignal>();
    const group = items.flatMap((item) => {
      const owner = owningChapter(item, scope);
      if (owner?.windowInvalidated) signals.add(owner.windowInvalidated);
      if (
        owner?.semanticGeneration !== undefined &&
        item.semanticGeneration !== undefined &&
        owner.semanticGeneration !== item.semanticGeneration
      )
        return [];
      const generation = item.semanticGeneration ?? owner?.semanticGeneration ?? (owner && 0);
      return expandCandidates([item]).map((choice) =>
        modalCandidate(choice, scope, !!onViewOriginal, !!onJump, generation),
      );
    });
    const parent =
      items.length === 1 &&
      (items[0]?.candidates?.length || items[0]?.target?.type === "candidates")
        ? previewContent(items[0]!)
        : undefined;
    setActive({
      group,
      trigger,
      source,
      keyboard: !click,
      bookId: scope?.bookId,
      noteId: primary.id,
      signals,
      ...(parent?.text && { original: parent.text, covered: parent.covered }),
    });
    onOpen?.(navigationNote(primary, group));
  }

  useLayoutEffect(() => {
    const synthetic =
      primary.point || (primary.startUtf16 != null && primary.startUtf16 === primary.endUtf16);
    const source = synthetic && anchor?.();
    if (source) return mountPointMarker(source, primary.label, title);
  }, [anchor, primary, title]);

  useLayoutEffect(() => {
    const trigger = triggerRef.current;
    if (trigger) return bindNoteClicks(trigger.ownerDocument);
  }, []);

  useLayoutEffect(() => {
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

  const latestChange = useRef(onOpenChange);
  useLayoutEffect(() => {
    latestChange.current = onOpenChange;
  });
  useLayoutEffect(() => {
    if (!active) {
      if (session) setActive(null);
      return;
    }
    const { trigger, source, keyboard, signals } = active;
    const dismiss = () => setActive((current) => (current === active ? null : current));
    for (const signal of signals) {
      if (signal.aborted) dismiss();
      else signal.addEventListener("abort", dismiss, { once: true });
    }
    const observer = new MutationObserver(() => {
      if (!source.isConnected || !trigger.isConnected) dismiss();
    });
    observer.observe(source.ownerDocument.documentElement, { subtree: true, childList: true });
    latestChange.current?.(true);
    return () => {
      observer.disconnect();
      for (const signal of signals) signal.removeEventListener("abort", dismiss);
      latestChange.current?.(false);
      if (keyboard && trigger.isConnected && source.isConnected) {
        trigger.focus({ preventScroll: true });
        trigger.setAttribute("data-keyboard-focus", "true");
        source.setAttribute("data-keyboard-focus", "true");
        source.setAttribute("data-note-focus", "true");
      }
    };
  }, [active, session]);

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
        aria-label={title}
        style={anchor ? undefined : { minWidth: 44, minHeight: 44 }}
        aria-haspopup="dialog"
        data-note-id={primary.id}
        data-inline-ref-id={primary.id}
        onPointerDown={stop}
        onPointerUp={stop}
        onMouseDown={stop}
        onClick={toggle}
      >
        {!anchor && (masked ? spoiler : title)}
      </button>
      {active && (
        <AnnotationModal
          {...heading}
          trigger={active.trigger}
          candidates={active.group}
          {...(active.original && { originalNote: active.original, hasHeimu: !!active.covered })}
          onClose={close}
          onViewOriginal={(target, item) => {
            if (onViewOriginal) return onViewOriginal(target, item);
            if (target.type === "text" && noteTextTarget(target, undefined, scope?.chapters))
              onJump?.(target.chapterIndex, target.paragraphIndex, target.startUtf16);
          }}
          onReparse={onReparse}
          reparsing={!!reparsing}
        />
      )}
    </span>
  );
}

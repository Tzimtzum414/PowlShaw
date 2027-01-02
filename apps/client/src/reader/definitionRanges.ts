import type {
  ReaderAnnotationBody,
  ReaderDefinitionMetadata,
  ReaderDefinitionRange,
} from "@powlshaw/contracts";
import type { MarkSpan, ReaderChapter, ReaderParagraph } from "../ports/types";

export interface HideRange {
  readonly startParagraphIndex: number;
  readonly startUtf16: number;
  readonly endParagraphIndex: number;
  readonly endUtf16: number;
  readonly definitionId?: string;
}

export interface DefinitionRangeInput {
  /** Strings are indexed from zero. ReaderParagraph retains its native index. */
  readonly paragraphs: readonly (string | ReaderParagraph)[];
  readonly chapterKey: string;
  readonly chapterIndex: number;
  readonly semanticVersion: number;
  /** Generation of the supplied ranges and generation of the displayed chapter. */
  readonly generation: number;
  readonly currentGeneration: number;
  readonly definitionId?: string;
  readonly definitionRanges: readonly (ReaderDefinitionRange & {
    readonly definitionId?: string;
  })[];
  readonly definitionRangeVerified?: boolean;
  readonly resolution?: ReaderDefinitionMetadata["resolution"];
  /** Ordinary prose, spoilers, images and other markers. Equal endpoints protect a point. */
  readonly protectedRanges?: readonly MarkSpan[];
}

export function isUtf16Boundary(text: string, offset: number): boolean {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > text.length) return false;
  const before = text.charCodeAt(offset - 1);
  const after = text.charCodeAt(offset);
  return !(before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff);
}

type Line = Omit<ReaderParagraph, "id">;

function protectedSlice(line: Line, start: number, end: number, spans: readonly MarkSpan[]) {
  if (
    line.hasHeimu ||
    line.text.includes("[黑幕]") ||
    line.imageUrl ||
    line.imageKind ||
    line.isCaption ||
    line.additionalBlockImages?.length ||
    line.text.slice(start, end).includes("\ufffc")
  )
    return true;

  function conflicts(from?: number, to = from) {
    if (
      from === undefined ||
      to === undefined ||
      !isUtf16Boundary(line.text, from) ||
      !isUtf16Boundary(line.text, to) ||
      from > to
    )
      return true;
    // A trailing image or point must survive even if the cut would remove the whole line.
    if (from === to && start === 0 && end === line.text.length) return true;
    return from < end && (from === to ? from >= start : to > start);
  }

  return (
    spans.some((span) => conflicts(span.startUtf16, span.endUtf16)) ||
    line.inlineImages?.some((image) => conflicts(image.offsetUtf16)) ||
    line.footnotes?.some((note) => conflicts(note.startUtf16, note.endUtf16)) ||
    line.inlineRefs?.some(({ anchor }) =>
      anchor.type === "text"
        ? conflicts(anchor.startUtf16, anchor.endUtf16)
        : conflicts(anchor.offsetUtf16),
    )
  );
}

function validEvidence(value: ReaderDefinitionRange["evidence"]) {
  return (
    value === "explicit_container" || value === "reciprocal_anchor" || value === "bounded_marker"
  );
}

function currentSnapshot(
  version: number | undefined,
  generation: number | undefined,
  currentGeneration: number | undefined,
) {
  return (
    version === 4 &&
    generation !== undefined &&
    Number.isSafeInteger(generation) &&
    generation >= 0 &&
    generation === currentGeneration
  );
}

/** Reject an entire connected overlap, including both sides of a chain of conflicts. */
function disjoint(ranges: HideRange[]): HideRange[] {
  ranges.sort(
    (a, b) => a.startParagraphIndex - b.startParagraphIndex || a.startUtf16 - b.startUtf16,
  );
  const accepted: HideRange[] = [];
  let right: HideRange | undefined;
  let conflict = false;
  for (const next of ranges) {
    if (
      !right ||
      next.startParagraphIndex > right.endParagraphIndex ||
      (next.startParagraphIndex === right.endParagraphIndex && next.startUtf16 >= right.endUtf16)
    ) {
      if (right && !conflict) accepted.push(right);
      right = next;
      conflict = false;
      continue;
    }
    if (
      next.definitionId === right.definitionId &&
      next.startParagraphIndex === right.startParagraphIndex &&
      next.startUtf16 === right.startUtf16 &&
      next.endParagraphIndex === right.endParagraphIndex &&
      next.endUtf16 === right.endUtf16
    )
      continue;
    conflict = true;
    if (
      next.endParagraphIndex > right.endParagraphIndex ||
      (next.endParagraphIndex === right.endParagraphIndex && next.endUtf16 > right.endUtf16)
    )
      right = next;
  }
  if (right && !conflict) accepted.push(right);
  return accepted;
}

/** Only parser-supplied half-open ranges can remove text. Never extend a range to a label or gap. */
export function collectDefinitionHideRanges(input: DefinitionRangeInput): HideRange[] {
  if (!currentSnapshot(input.semanticVersion, input.generation, input.currentGeneration)) return [];
  return validatedRanges(input);
}

function validatedRanges(
  input: Omit<DefinitionRangeInput, "semanticVersion" | "generation" | "currentGeneration">,
): HideRange[] {
  if (
    !input.chapterKey?.trim() ||
    !Number.isSafeInteger(input.chapterIndex) ||
    input.chapterIndex < 0 ||
    input.definitionRangeVerified === false ||
    (input.resolution !== undefined && input.resolution !== "confirmed") ||
    !input.definitionRanges?.length
  )
    return [];

  const lines = new Map<number, Line>();
  let previous = -1;
  for (const [index, paragraph] of input.paragraphs.entries()) {
    const line = typeof paragraph === "string" ? { index, text: paragraph } : paragraph;
    if (
      !line ||
      typeof line.text !== "string" ||
      !Number.isSafeInteger(line.index) ||
      line.index <= previous
    )
      return [];
    lines.set(line.index, line);
    previous = line.index;
  }
  const guards = new Map<number, MarkSpan[]>();
  for (const span of input.protectedRanges ?? []) {
    if (!lines.has(span.paragraphIndex)) return [];
    const list = guards.get(span.paragraphIndex) ?? [];
    list.push(span);
    guards.set(span.paragraphIndex, list);
  }

  const candidates: HideRange[] = [];
  for (const range of input.definitionRanges) {
    if (
      !range ||
      range.hideEligible !== true ||
      !validEvidence(range.evidence) ||
      range.chapterKey !== input.chapterKey ||
      range.chapterIndex !== input.chapterIndex
    )
      continue;
    const { startParagraphIndex: first, endParagraphIndex: last, startUtf16, endUtf16 } = range;
    const id = range.definitionId ?? input.definitionId;
    if (
      (id !== undefined && !id.trim()) ||
      (input.definitionId !== undefined && input.definitionId !== id) ||
      !Number.isSafeInteger(first) ||
      !Number.isSafeInteger(last) ||
      first < 0 ||
      last < first ||
      last - first >= lines.size ||
      (first === last && startUtf16 >= endUtf16)
    )
      continue;

    let nonempty = false;
    for (let index = first; index <= last; index++) {
      const line = lines.get(index);
      if (!line) {
        nonempty = false;
        break;
      }
      const start = index === first ? startUtf16 : 0;
      const end = index === last ? endUtf16 : line.text.length;
      if (
        !isUtf16Boundary(line.text, start) ||
        !isUtf16Boundary(line.text, end) ||
        protectedSlice(line, start, end, guards.get(index) ?? [])
      ) {
        nonempty = false;
        break;
      }
      if (start < end) nonempty = true;
    }
    if (nonempty)
      candidates.push({
        startParagraphIndex: first,
        startUtf16,
        endParagraphIndex: last,
        endUtf16,
        ...(id !== undefined && { definitionId: id }),
      });
  }
  return disjoint(candidates);
}

/** Canvas adapter. Check all definitions together so inter-definition collisions are visible. */
export function chapterDefinitionRanges(
  chapter: ReaderChapter & { readonly semanticVersion?: number },
  notes: readonly ReaderAnnotationBody[],
  protectedRanges: readonly MarkSpan[] = [],
): Map<number, { start: number; end: number }[]> {
  const result = new Map<number, { start: number; end: number }[]>();
  const generation = chapter.semanticGeneration;
  if (
    generation === undefined ||
    chapter.deferred ||
    chapter.windowInvalidated?.aborted ||
    chapter.definitionRangeVerified === false ||
    (chapter.semanticVersion !== undefined &&
      !currentSnapshot(chapter.semanticVersion, generation, generation))
  )
    return result;
  const guards = [...protectedRanges];
  const definitionRanges = notes.flatMap((note) => {
    for (const link of note.backlinks ?? []) {
      if (link.chapterKey !== chapter.key || link.chapterIndex !== chapter.index) continue;
      const { anchor, paragraphIndex } = link;
      if (anchor.type === "text") {
        guards.push({ paragraphIndex, startUtf16: anchor.startUtf16, endUtf16: anchor.endUtf16 });
      } else {
        // An unpositioned image makes the entire paragraph unsafe.
        const offset = anchor.offsetUtf16 ?? -1;
        guards.push({ paragraphIndex, startUtf16: offset, endUtf16: offset });
      }
    }
    if (
      !note.id.trim() ||
      !currentSnapshot(note.semanticVersion, note.semanticGeneration, generation) ||
      note.definitionRangeVerified !== true ||
      note.resolution !== "confirmed" ||
      (note.ownerChapterKey !== undefined && note.ownerChapterKey !== chapter.key) ||
      note.candidates?.length ||
      note.previewKind === "unavailable" ||
      note.previewKind === "candidates" ||
      note.hasHeimu ||
      note.missingReason ||
      note.truncated ||
      (note.completeness !== undefined && note.completeness !== "complete")
    )
      return [];
    return (note.definitionRanges ?? []).map((range) => ({ ...range, definitionId: note.id }));
  });
  const ranges = validatedRanges({
    paragraphs: chapter.paragraphs,
    chapterKey: chapter.key,
    chapterIndex: chapter.index,
    definitionRanges,
    protectedRanges: guards,
  });
  if (!ranges.length) return result;
  const lengths = new Map(chapter.paragraphs.map((line) => [line.index, line.text.length]));
  for (const range of ranges) {
    const { startParagraphIndex: first, endParagraphIndex: last } = range;
    for (let i = first; i <= last; i++) {
      const start = i === first ? range.startUtf16 : 0;
      const end = i === last ? range.endUtf16 : lengths.get(i)!;
      if (start >= end) continue;
      const cuts = result.get(i) ?? [];
      cuts.push({ start, end });
      result.set(i, cuts);
    }
  }
  return result;
}

/** Pure smoke cases. No checks run at import time. */
export function checkDefinitionRanges(): Readonly<Record<string, boolean>> {
  const range: ReaderDefinitionRange = {
    chapterKey: "a",
    chapterIndex: 0,
    startParagraphIndex: 0,
    startUtf16: 0,
    endParagraphIndex: 0,
    endUtf16: 2,
    evidence: "explicit_container",
    hideEligible: true,
  };
  const base: DefinitionRangeInput = {
    paragraphs: ["注文"],
    semanticVersion: 4,
    generation: 2,
    currentGeneration: 2,
    chapterKey: "a",
    chapterIndex: 0,
    definitionId: "n",
    definitionRanges: [range],
  };
  const check = (changes: Partial<DefinitionRangeInput>) =>
    collectDefinitionHideRanges({ ...base, ...changes });
  const mixed = ["正文甲", "注文", "正文乙"];
  const middle = check({
    paragraphs: mixed,
    definitionRanges: [{ ...range, startParagraphIndex: 1, endParagraphIndex: 1 }],
  });
  const text = "前注文后";
  const half = check({
    paragraphs: [text],
    definitionRanges: [{ ...range, startUtf16: 1, endUtf16: 3 }],
  })[0];
  const supplementary = ["甲\u{20000}乙"];
  return {
    single: check({})[0]?.definitionId === "n",
    exactOnly:
      middle.length === 1 &&
      middle[0]?.startParagraphIndex === 1 &&
      middle[0].endParagraphIndex === 1,
    noGuess: !check({ paragraphs: mixed, definitionRanges: [] }).length,
    partial: !!half && text.slice(0, half.startUtf16) + text.slice(half.endUtf16) === "前后",
    surrogateEnd: !check({ paragraphs: supplementary }).length,
    surrogateStart: !check({
      paragraphs: supplementary,
      definitionRanges: [{ ...range, startUtf16: 2, endUtf16: 4 }],
    }).length,
    heimu: !check({ paragraphs: ["[黑幕]"] }).length,
    prose: !check({ protectedRanges: [{ paragraphIndex: 0, startUtf16: 1, endUtf16: 2 }] }).length,
    image: !check({ protectedRanges: [{ paragraphIndex: 0, startUtf16: 1, endUtf16: 1 }] }).length,
    trailingImage: !check({
      protectedRanges: [{ paragraphIndex: 0, startUtf16: 2, endUtf16: 2 }],
    }).length,
    legacy: !check({ semanticVersion: 3 }).length,
    stale: !check({ currentGeneration: 3 }).length,
    wrongChapter: !check({ chapterKey: "b" }).length,
    ineligible: !check({ definitionRanges: [{ ...range, hideEligible: false }] }).length,
    collapsed: !check({ definitionRanges: [{ ...range, endUtf16: 0 }] }).length,
    outside: !check({ definitionRanges: [{ ...range, endUtf16: 3 }] }).length,
    duplicate: check({ definitionRanges: [range, range] }).length === 1,
    conflict: !check({ definitionRanges: [range, { ...range, startUtf16: 1 }] }).length,
  };
}

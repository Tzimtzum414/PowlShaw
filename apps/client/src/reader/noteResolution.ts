import type {
  ReaderAnnotationBacklink,
  ReaderAnnotationBody,
  ReaderDefinitionLocation,
  ReaderInlineAnchor,
  ReaderInternalTarget,
} from "@powlshaw/contracts";

export interface NoteResolutionContext {
  readonly bookId: string;
  readonly semanticGeneration: number;
}

/** On a reference, id and paragraph coordinates identify the citation. Only
 * definitionLocation or a text target can describe its destination. */
export interface NoteResolutionInput {
  readonly bookId?: string | undefined;
  readonly semanticGeneration?: number | undefined;
  readonly resolution?: "confirmed" | "ambiguous" | "unavailable" | undefined;
  readonly previewKind?: string | undefined;
  readonly missingReason?: ReaderAnnotationBody["missingReason"];
  readonly id?: string | undefined;
  readonly definitionId?: string | undefined;
  readonly candidateId?: string | undefined;
  readonly chapterKey?: string | undefined;
  readonly chapterIndex?: number | undefined;
  readonly paragraphIndex?: number | undefined;
  readonly startUtf16?: number | undefined;
  readonly endUtf16?: number | undefined;
  readonly anchor?: ReaderInlineAnchor | { readonly label: string } | undefined;
  readonly label?: string | undefined;
  readonly trustedMarker?: string | undefined;
  readonly seriesKey?: string | null | undefined;
  readonly markerShape?: string | undefined;
  readonly namespace?: string | undefined;
  readonly hasHeimu?: boolean | undefined;
  readonly definitionLocation?: ReaderDefinitionLocation | undefined;
  readonly target?:
    ReaderInternalTarget | { readonly type: "candidates" | "unavailable" } | undefined;
  readonly backlinks?: readonly ReaderAnnotationBacklink[] | undefined;
}

export interface NoteResolutionCandidate {
  readonly definitionId: string;
  readonly chapterKey?: string;
  readonly chapterIndex?: number;
  readonly paragraphIndex?: number;
  readonly startUtf16?: number;
  readonly range?: ReaderDefinitionLocation;
  readonly trustedMarker?: string;
}

export type NoteResolution =
  | { readonly status: "unavailable" }
  | { readonly status: "ambiguous"; readonly candidates: readonly NoteResolutionCandidate[] }
  | {
      readonly status: "confirmed";
      readonly definitionId: string;
      readonly range?: ReaderDefinitionLocation;
      readonly trustedMarker?: string;
    };

function index(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function sameNoteRange(a: ReaderDefinitionLocation, b: ReaderDefinitionLocation) {
  return (
    a.chapterKey === b.chapterKey &&
    a.chapterIndex === b.chapterIndex &&
    a.startParagraphIndex === b.startParagraphIndex &&
    a.endParagraphIndex === b.endParagraphIndex &&
    a.startUtf16 === b.startUtf16 &&
    a.endUtf16 === b.endUtf16
  );
}

/** Project only verified coordinates. A collapsed point is never an open-ended range. */
export function noteDefinitionRange(
  note: NoteResolutionInput,
): ReaderDefinitionLocation | undefined {
  const loc = note.definitionLocation;
  if (!loc && note.target && note.target.type !== "text") return;
  const point = note.target?.type === "text" ? note.target : note;
  const { chapterKey, chapterIndex, startUtf16, endUtf16 } = loc ?? point;
  const startParagraphIndex = loc ? loc.startParagraphIndex : point.paragraphIndex;
  const endParagraphIndex = loc ? loc.endParagraphIndex : point.paragraphIndex;
  if (
    !chapterKey?.trim() ||
    !index(chapterIndex) ||
    !index(startParagraphIndex) ||
    !index(endParagraphIndex) ||
    !index(startUtf16) ||
    !index(endUtf16) ||
    endParagraphIndex < startParagraphIndex ||
    (startParagraphIndex === endParagraphIndex && endUtf16 <= startUtf16)
  )
    return;
  if (loc && note.target?.type === "text" && !matchesTarget(note.target, loc)) return;
  return { chapterKey, chapterIndex, startParagraphIndex, endParagraphIndex, startUtf16, endUtf16 };
}

function matchesTarget(
  target: Extract<ReaderInternalTarget, { type: "text" }>,
  range: ReaderDefinitionLocation,
) {
  return (
    target.chapterKey === range.chapterKey &&
    target.chapterIndex === range.chapterIndex &&
    target.paragraphIndex === range.startParagraphIndex &&
    target.startUtf16 === range.startUtf16 &&
    (target.endUtf16 === undefined ||
      (range.startParagraphIndex === range.endParagraphIndex && target.endUtf16 === range.endUtf16))
  );
}

function anchorPosition(anchor: ReaderInlineAnchor) {
  return anchor.type === "text"
    ? [anchor.type, anchor.startUtf16, anchor.endUtf16]
    : [anchor.type, anchor.offsetUtf16, anchor.occurrence];
}

/** Keep citation order and distinct refIds even if two anchors share an offset. */
export function mergeNoteBacklinks(
  generation: number | undefined,
  ...groups: (readonly ReaderAnnotationBacklink[] | undefined)[]
): ReaderAnnotationBacklink[] {
  const seen = new Set<string>();
  const result: ReaderAnnotationBacklink[] = [];
  for (const links of groups) {
    for (const link of links ?? []) {
      if (link.semanticGeneration !== undefined && link.semanticGeneration !== generation) continue;
      const key = JSON.stringify([
        link.chapterKey,
        link.chapterIndex,
        link.paragraphIndex,
        link.refId,
        ...anchorPosition(link.anchor),
      ]);
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(link);
    }
  }
  return result;
}

function marker(note: NoteResolutionInput) {
  if (note.hasHeimu) return;
  const anchor = note.anchor;
  if (anchor && "type" in anchor && anchor.type !== "text") return;
  const raw = (note.trustedMarker ?? anchor?.label ?? note.label)?.trim();
  if (!raw || raw.length > 24) return;
  // Match a complete printed number only. Never extract digits from alt text or prose.
  const normalized = raw.normalize("NFKC");
  const prefix = /^([译譯编編原校脚腳尾]?[注註])\s*/u;
  const token = normalized.replace(prefix, "");
  const number = token.match(/\d{1,5}/u)?.[0];
  if (!number) return;
  const form = token.replace(number, "#");
  if (!["#", "[#]", "[^#]", "(#)", "【#】", "〔#〕"].includes(form)) return;
  const shape = /[①-⑳㉑-㉟㊱-㊿]/u.test(raw)
    ? "circled"
    : /[⁰¹²³⁴⁵⁶⁷⁸⁹]/u.test(raw)
      ? "superscript"
      : form;
  const namespace = note.namespace ?? prefix.exec(normalized)?.[1] ?? "";
  return { raw, number, shape: note.markerShape ?? shape, namespace };
}

/** Construct the public choice from an allowlist, including the nested range. */
export function noteCandidateSummary(
  note: NoteResolutionInput,
  definitionId: string,
): NoteResolutionCandidate {
  const range = noteDefinitionRange(note);
  const point = note.target?.type === "text" ? note.target : note;
  const chapter = note.target && "chapterKey" in note.target ? note.target : point;
  const { chapterKey, chapterIndex } = range ?? chapter;
  const startUtf16 = range?.startUtf16 ?? point.startUtf16;
  const paragraphIndex = range?.startParagraphIndex ?? point.paragraphIndex;
  const trustedMarker = marker(note)?.raw;
  return {
    definitionId,
    ...(chapterKey?.trim() && { chapterKey }),
    ...(index(chapterIndex) && { chapterIndex }),
    ...(index(paragraphIndex) && { paragraphIndex }),
    ...(index(startUtf16) && { startUtf16 }),
    ...(range && { range }),
    ...(trustedMarker && { trustedMarker }),
  };
}

function isBacklink(ref: NoteResolutionInput, link: ReaderAnnotationBacklink) {
  if (
    !ref.id ||
    link.refId !== ref.id ||
    (ref.chapterKey !== undefined && ref.chapterKey !== link.chapterKey) ||
    (ref.chapterIndex !== undefined && ref.chapterIndex !== link.chapterIndex) ||
    (ref.paragraphIndex !== undefined && ref.paragraphIndex !== link.paragraphIndex)
  )
    return false;
  if (ref.anchor && "type" in ref.anchor) {
    const other = anchorPosition(link.anchor);
    return anchorPosition(ref.anchor).every((value, i) => other[i] === value);
  }
  const start = link.anchor.type === "text" ? link.anchor.startUtf16 : link.anchor.offsetUtf16;
  const end = link.anchor.type === "text" ? link.anchor.endUtf16 : start;
  return (
    (ref.startUtf16 === undefined || ref.startUtf16 === start) &&
    (ref.endUtf16 === undefined || ref.endUtf16 === end)
  );
}

function inScope(note: NoteResolutionInput, context: NoteResolutionContext) {
  return (
    (note.bookId === undefined || note.bookId === context.bookId) &&
    note.semanticGeneration === context.semanticGeneration &&
    note.resolution !== "unavailable" &&
    note.previewKind !== "unavailable" &&
    (!note.missingReason || note.missingReason === "ambiguous") &&
    note.target?.type !== "unavailable" &&
    (note.candidateId === undefined || !!note.candidateId.trim())
  );
}

function isAmbiguous(note: NoteResolutionInput) {
  return (
    note.resolution === "ambiguous" ||
    note.missingReason === "ambiguous" ||
    note.previewKind === "candidates" ||
    note.target?.type === "candidates"
  );
}

function conflicts(a: string | null | undefined, b: string | null | undefined) {
  return a != null && b != null && a !== b;
}

/** A candidate belongs to one native definition. Keep its id and payload intact.
 * Only a unique destination or a matching return anchor can bypass the picker. */
export function narrowNoteCandidates<T extends NoteResolutionInput>(
  ref: NoteResolutionInput,
  choices: readonly T[],
) {
  const current = choices.filter(
    (item) =>
      (item.semanticGeneration === undefined ||
        item.semanticGeneration === ref.semanticGeneration) &&
      !conflicts(item.definitionId, ref.definitionId) &&
      item.missingReason !== "stale",
  );
  if (current.length < 2 || ref.hasHeimu) return current;
  const target = ref.target?.type === "text" ? ref.target : undefined;
  const exact = ref.definitionLocation
    ? noteDefinitionRange({ definitionLocation: ref.definitionLocation })
    : target && noteDefinitionRange({ target });
  const matches = current.filter((item) => {
    const range = noteDefinitionRange(item);
    const linked = item.backlinks?.some(
      (link) =>
        (link.semanticGeneration === undefined ||
          link.semanticGeneration === ref.semanticGeneration) &&
        isBacklink(ref, link),
    );
    if (exact) return !!range && sameNoteRange(exact, range);
    return linked && (!target || (!!range && matchesTarget(target, range)));
  });
  const match = matches.length === 1 ? matches[0] : undefined;
  return match &&
    !isAmbiguous(match) &&
    match.resolution !== "unavailable" &&
    !match.missingReason &&
    match.previewKind !== "unavailable"
    ? [match]
    : current;
}

interface Match {
  choice: NoteResolutionCandidate;
  linked: boolean;
  ambiguous: boolean;
}

/** Resolve one reference within one book snapshot. A printed number alone
 * never authorizes a jump. The order of definitions cannot break a tie. */
export function resolveNoteReference(
  reference: NoteResolutionInput,
  definitions: readonly NoteResolutionInput[],
  context: NoteResolutionContext,
): NoteResolution {
  const unavailable = { status: "unavailable" } as const;
  if (
    !context.bookId.trim() ||
    !index(context.semanticGeneration) ||
    !inScope(reference, context) ||
    (reference.definitionId !== undefined && !reference.definitionId.trim())
  )
    return unavailable;
  const expected = reference.definitionLocation && noteDefinitionRange(reference);
  if (reference.definitionLocation && !expected) return unavailable;
  const target = reference.target?.type === "text" ? reference.target : undefined;
  const printed = marker(reference);
  const direct = reference.definitionId || reference.candidateId || expected || target;
  const unresolved = isAmbiguous(reference);
  const matches = new Map<string, Match>();
  for (const definition of definitions) {
    const id = definition.definitionId ?? definition.id;
    if (
      !id?.trim() ||
      !inScope(definition, context) ||
      conflicts(reference.definitionId, id) ||
      (reference.candidateId !== undefined && reference.candidateId !== definition.candidateId) ||
      conflicts(reference.seriesKey, definition.seriesKey)
    )
      continue;
    const other = marker(definition);
    if (
      conflicts(printed?.number, other?.number) ||
      conflicts(reference.markerShape ?? printed?.shape, definition.markerShape ?? other?.shape) ||
      conflicts(reference.namespace ?? printed?.namespace, definition.namespace ?? other?.namespace)
    )
      continue;
    const choice = noteCandidateSummary(
      reference.hasHeimu ? { ...definition, hasHeimu: true } : definition,
      id,
    );
    const range = choice.range;
    if (
      (definition.definitionLocation && !range) ||
      (expected && (!range || !sameNoteRange(expected, range))) ||
      (target && (!range || !matchesTarget(target, range)))
    )
      continue;
    const links = mergeNoteBacklinks(context.semanticGeneration, definition.backlinks);
    const linked = links.some((link) => isBacklink(reference, link));
    if (!linked && links.some((link) => link.refId === reference.id)) continue;

    // Endnotes may live in another chapter. Only a forward or reverse edge
    // can override the source chapter for a repeated printed number.
    if (!direct && !linked && !unresolved) {
      if (!printed || !other) continue;
      if (reference.seriesKey && reference.seriesKey !== definition.seriesKey) continue;
      if (
        conflicts(reference.chapterKey, choice.chapterKey) ||
        (reference.chapterIndex !== undefined &&
          choice.chapterIndex !== undefined &&
          reference.chapterIndex !== choice.chapterIndex)
      )
        continue;
    }
    const key = JSON.stringify([id, definition.candidateId]);
    const prior = matches.get(key);
    const ambiguous = isAmbiguous(definition);
    if (prior) {
      prior.linked ||= linked;
      prior.ambiguous ||= ambiguous;
      if (prior.choice.range && range && !sameNoteRange(prior.choice.range, range)) {
        prior.ambiguous = true;
        prior.choice = { definitionId: id };
      } else if (!prior.choice.range && range && !prior.ambiguous) {
        prior.choice = choice;
      }
    } else {
      matches.set(key, { choice, linked, ambiguous });
    }
  }

  const all = [...matches.values()];
  const linked = all.filter((item) => item.linked);
  const remaining = linked.length ? linked : all;
  const first = remaining[0];
  if (!first) return unavailable;
  const { definitionId, range, trustedMarker } = first.choice;
  const scopedNumber =
    reference.chapterKey !== undefined &&
    reference.chapterKey === range?.chapterKey &&
    reference.chapterIndex === range?.chapterIndex;
  if (
    remaining.length > 1 ||
    unresolved ||
    first.ambiguous ||
    !(direct || first.linked || scopedNumber)
  ) {
    return { status: "ambiguous", candidates: remaining.map((item) => item.choice) };
  }
  if (!range) return unavailable;
  const label = reference.hasHeimu ? undefined : (printed?.raw ?? trustedMarker);
  return { status: "confirmed", definitionId, range, ...(label && { trustedMarker: label }) };
}

/** Opt-in, side-effect-free examples for hosts without a test runner. */
export function checkNoteResolution() {
  const context = { bookId: "example", semanticGeneration: 2 };
  const chapter = { chapterKey: "a", chapterIndex: 0 };
  const point = { ...chapter, paragraphIndex: 3, startUtf16: 0, endUtf16: 2 };
  const reference = { ...context, ...chapter, id: "r1", label: "[1]" };
  const first = { ...context, ...point, definitionId: "d1", label: "[1]", body: "first" };
  const second = { ...first, definitionId: "d2", chapterKey: "b", chapterIndex: 1, body: "second" };
  const link = {
    ...chapter,
    paragraphIndex: 0,
    refId: "r1",
    anchor: { type: "text", startUtf16: 0, endUtf16: 3, label: "[1]" },
  } as const;
  const links = mergeNoteBacklinks(2, [link], [link, { ...link, refId: "r2" }]);
  const repeated = resolveNoteReference(
    reference,
    [first, { ...first, backlinks: links }],
    context,
  );
  const scoped = resolveNoteReference(reference, [second, first], context);
  const choices = resolveNoteReference({ ...context, label: "[1]" }, [first, second], context);
  const stale = resolveNoteReference(reference, [{ ...first, semanticGeneration: 1 }], context);
  const explicit = resolveNoteReference(
    { ...context, resolution: "ambiguous" },
    [first, second],
    context,
  );
  const conflict = resolveNoteReference(
    reference,
    [first, { ...first, endUtf16: 3 }, first],
    context,
  );
  return {
    explicitChoices: explicit.status === "ambiguous" && explicit.candidates.length === 2,
    conflictedRange: conflict.status === "ambiguous" && !conflict.candidates[0]?.range,
    repeated: repeated.status === "confirmed" && links.length === 2,
    separateChapters: scoped.status === "confirmed" && scoped.definitionId === "d1",
    metadataOnly:
      choices.status === "ambiguous" &&
      choices.candidates.length === 2 &&
      choices.candidates.every((candidate) => !("body" in candidate)),
    staleDiscarded: stale.status === "unavailable",
  };
}

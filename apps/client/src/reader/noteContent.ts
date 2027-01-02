import type {
  PureFootnoteRun,
  ReaderInlineAnchor,
  ReaderDefinitionLocation,
  ReaderAnnotationBody,
  ReaderInternalTarget,
} from "@powlshaw/contracts";
import { readerAnnotationBodySchema } from "@powlshaw/contracts";
import {
  mergeNoteBacklinks,
  noteCandidateSummary,
  noteDefinitionRange,
  resolveNoteReference,
  sameNoteRange,
  type NoteResolutionContext,
  type NoteResolutionInput,
} from "./noteResolution";

// Older checkpoints may carry image alt text in either image or point anchors.
export function printedLabel(anchor?: ReaderInlineAnchor): string {
  if (
    !anchor ||
    anchor.type === "image" ||
    (anchor.type === "point" && anchor.occurrence !== undefined)
  )
    return "";
  return anchor.label;
}

// Legacy inline previews put some of these fields on the target itself.
interface PreviewFields {
  readonly previewKind?: string | undefined;
  readonly hasHeimu?: boolean | undefined;
  readonly definition?: string | undefined;
  readonly text?: string | undefined;
  readonly excerpt?: string | undefined;
  readonly printedPageLabel?: string | undefined;
  readonly chapterTitle?: string | undefined;
  readonly source?: string | undefined;
  readonly term?: string | undefined;
  readonly caption?: string | undefined;
  readonly alt?: string | undefined;
}

type NoteTarget = PreviewFields &
  (
    | ReaderInternalTarget
    | { readonly type: "candidates"; readonly candidates: readonly NoteSource[] }
    | { readonly type: "unavailable" }
  );

export interface NoteSource
  extends
    PreviewFields,
    NoteResolutionInput,
    Pick<ReaderAnnotationBody, "runs" | "paragraphs" | "truncated" | "completeness" | "image"> {
  readonly kind?: string | undefined;
  readonly body?: string | undefined;
  readonly target?: NoteTarget | undefined;
  readonly candidates?: readonly NoteSource[] | undefined;
}

type Bodies = Readonly<Record<string, ReaderAnnotationBody>>;
const spoiler = "[黑幕]";
// Exact legacy messages only. An original note quoting one of them remains intact.
const placeholder =
  /^(?:暂无可用的(?:注释|预览)内容|未能定位到对应内容|未找到可靠的印刷页码对应位置，无法预览)[。.]?$/u;

export function noteLiteral(value: unknown): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  return !trimmed || trimmed === spoiler || placeholder.test(trimmed) ? "" : value;
}

function runsText(runs: readonly PureFootnoteRun[] | undefined) {
  if (!Array.isArray(runs)) return "";
  return runs.map((run) => (run?.type === "break" ? "\n" : run?.text)).join("");
}

function containsSpoiler(value: unknown) {
  return typeof value === "string" && value.includes(spoiler);
}

function hidden(fields?: PreviewFields) {
  return (
    !!fields &&
    (!!fields.hasHeimu ||
      [
        fields.definition,
        fields.text,
        fields.excerpt,
        fields.printedPageLabel,
        fields.chapterTitle,
        fields.source,
        fields.term,
        fields.caption,
        fields.alt,
      ].some(containsSpoiler))
  );
}

function read(source: NoteSource, candidate = source.candidateId !== undefined) {
  const { target, runs, paragraphs } = source;
  const rich = runsText(runs);
  let hasHeimu =
    hidden(source) ||
    hidden(target) ||
    [
      source.body,
      rich,
      source.label,
      source.anchor?.label,
      source.image?.alt,
      source.image?.caption,
      target?.type === "text" && target.exact,
    ].some(containsSpoiler);
  const lines = Array.isArray(paragraphs)
    ? paragraphs
        .map((line) => {
          const formatted = runsText(line?.runs);
          hasHeimu ||=
            !!line?.hasHeimu || containsSpoiler(line?.text) || containsSpoiler(formatted);
          return noteLiteral(line?.text) || noteLiteral(formatted);
        })
        .join("\n\n")
    : "";

  // Structured paragraphs are complete even when the legacy body contains only the first line.
  // A separately supplied excerpt or target.exact is never a replacement for an original body.
  const body = noteLiteral(source.body);
  const formatted = noteLiteral(rich);
  const structured = noteLiteral(lines);
  // Some older imports stored only the first paragraph or run as a preview.
  // Prefer its unabridged continuation, never append two representations.
  const plain = formatted.length > body.length ? formatted : body;
  // A candidate's plain preview may run into the following definition. Its
  // structured text has priority even when the preview shares that prefix.
  const primary = candidate
    ? structured || body || formatted
    : structured && !plain.startsWith(structured)
      ? structured
      : plain;
  const original =
    primary ||
    noteLiteral(source.definition) ||
    noteLiteral(source.text) ||
    noteLiteral(target?.definition) ||
    noteLiteral(target?.text);
  const text = original || noteLiteral(source.excerpt) || noteLiteral(target?.excerpt);
  const unavailable =
    source.completeness === "missing" ||
    source.previewKind === "unavailable" ||
    source.kind === "unavailable" ||
    target?.type === "unavailable" ||
    target?.previewKind === "unavailable" ||
    (!!source.missingReason && source.missingReason !== "ambiguous" && !source.completeness);
  const image = target?.type === "image" ? target : source.image;
  const hasImage = !!image && Number.isSafeInteger(image.occurrence) && image.occurrence >= 0;
  const truncated = !!source.truncated || source.completeness === "truncated";
  const partial =
    source.completeness === "partial" ||
    (!!text && (!original || source.previewKind === "excerpt"));
  const redacted = [source.body, rich, source.text, source.excerpt].some(
    (value) => typeof value === "string" && value.trim() === spoiler,
  );
  return {
    text,
    runs: text && text === rich ? runs : undefined,
    truncated: truncated || partial,
    completeness: source.completeness,
    unavailable,
    missing: unavailable || (!text && !hasImage && !redacted),
    hasHeimu,
  };
}

type Content = ReturnType<typeof read>;

function quality(content: Content) {
  if (content.missing) return content.text ? 1 : 0;
  if (content.truncated) return 2;
  if (content.completeness === "complete") return 4;
  return 3;
}

function identity(note: NoteSource) {
  const scope = [note.bookId, note.semanticGeneration, note.candidateId];
  if (note.definitionId?.trim()) return JSON.stringify([...scope, "definition", note.definitionId]);
  const target = note.target;
  switch (target?.type) {
    case "text":
      return JSON.stringify([
        ...scope,
        "text",
        note.id,
        target.chapterKey,
        target.chapterIndex,
        target.paragraphIndex,
        target.startUtf16,
        target.endUtf16,
        target.exact,
      ]);
    case "image":
      return JSON.stringify([
        ...scope,
        "image",
        note.id,
        target.chapterKey,
        target.chapterIndex,
        target.occurrence,
      ]);
    case "chapter":
      return JSON.stringify([...scope, "chapter", note.id, target.chapterKey, target.chapterIndex]);
    case "auxiliary":
      return JSON.stringify([...scope, "auxiliary", note.id, target.documentKey, target.fragment]);
    default: {
      // A printed label or identical excerpt alone cannot establish common provenance.
      if (!note.id) return;
      const location = note.definitionLocation ?? note;
      return JSON.stringify([...scope, "id", note.id, location.chapterKey, location.chapterIndex]);
    }
  }
}

function destinationRange(note: NoteSource) {
  if (note.definitionLocation || note.target?.type === "text") return noteDefinitionRange(note);
}

function returnPoints(note: NoteSource) {
  const { anchor, chapterKey, chapterIndex, paragraphIndex, id, semanticGeneration } = note;
  if (
    !note.definitionId ||
    note.candidateId !== undefined ||
    !id ||
    !chapterKey ||
    chapterIndex === undefined ||
    paragraphIndex === undefined ||
    !anchor ||
    !("type" in anchor) ||
    note.hasHeimu
  )
    return note.backlinks;
  return mergeNoteBacklinks(semanticGeneration, note.backlinks, [
    { refId: id, anchor, chapterKey, chapterIndex, paragraphIndex, semanticGeneration },
  ]);
}

/** Supply choices of one reference only. Preserve order, provenance and concealment. */
export function mergeNoteCandidates<T extends NoteSource>(...groups: (readonly T[] | undefined)[]) {
  const result: T[] = [];
  const seen = new Map<string, number>();
  for (const group of groups) {
    if (!Array.isArray(group)) continue;
    for (const item of group) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      if (item.missingReason === "stale") continue;
      const key = identity(item);
      const at = key === undefined ? undefined : seen.get(key);
      if (at === undefined) {
        if (key !== undefined) seen.set(key, result.length);
        result.push(item);
        continue;
      }
      const previous = result[at]!;
      const first = read(previous);
      const next = read(item);
      const best: T = quality(next) > quality(first) ? item : previous;
      // Do not spread the poorer record. That would revive stale runs or missing flags.
      const a = destinationRange(previous);
      const b = destinationRange(item);
      const conflict =
        previous.resolution === "ambiguous" ||
        item.resolution === "ambiguous" ||
        (a && b && !sameNoteRange(a, b));
      result[at] = {
        ...best,
        id: best.id ?? previous.id ?? item.id,
        source: best.source ?? previous.source ?? item.source,
        printedPageLabel:
          best.printedPageLabel ?? previous.printedPageLabel ?? item.printedPageLabel,
        chapterTitle: best.chapterTitle ?? previous.chapterTitle ?? item.chapterTitle,
        label: best.label ?? previous.label ?? item.label,
        definitionLocation: conflict ? undefined : (a ?? b),
        ...(conflict && { resolution: "ambiguous", target: undefined }),
        backlinks: mergeNoteBacklinks(
          best.semanticGeneration,
          returnPoints(previous),
          returnPoints(item),
        ),
        hasHeimu: first.hasHeimu || next.hasHeimu,
      };
    }
  }
  return result;
}

/** Supply only the owning chapter's annotationBodies. Old unversioned local
 * previews can be paired with each other, never with a versioned response. */
export function getNoteContent(
  note: NoteSource,
  bodies?: Bodies,
  revealed = false,
  context?: NoteResolutionContext,
) {
  if (
    note.missingReason === "stale" ||
    (context &&
      (!context.bookId.trim() ||
        !Number.isSafeInteger(context.semanticGeneration) ||
        context.semanticGeneration < 0 ||
        note.semanticGeneration !== context.semanticGeneration ||
        (note.bookId !== undefined && note.bookId !== context.bookId)))
  )
    note = { missingReason: "stale" };
  const id = note.definitionId;
  const entry: NoteSource | undefined =
    id?.trim() && bodies && Object.hasOwn(bodies, id) ? bodies[id] : undefined;
  const bookId = context?.bookId ?? note.bookId;
  const generation = note.semanticGeneration;
  const owner =
    entry &&
    entry.id === id &&
    entry.candidateId === undefined &&
    entry.semanticGeneration === generation &&
    entry.missingReason !== "stale" &&
    (entry.bookId === undefined || entry.bookId === bookId) &&
    (!note.definitionLocation ||
      !entry.definitionLocation ||
      sameNoteRange(note.definitionLocation, entry.definitionLocation))
      ? entry
      : undefined;
  const choices = mergeNoteCandidates(
    note.candidates,
    note.target?.type === "candidates" ? note.target.candidates : undefined,
    owner?.candidates,
  ).filter(
    (item) =>
      (item.bookId === undefined || item.bookId === bookId) &&
      (item.semanticGeneration === undefined || item.semanticGeneration === generation),
  );
  const selected = note.candidateId;
  const matches = selected?.trim()
    ? choices.filter(
        (item) =>
          (item.candidateId ?? item.id) === selected &&
          (item.definitionId === undefined || item.definitionId === id),
      )
    : [];
  // A selected candidate can never inherit the parent's body or a sibling's excerpt.
  const selectedItem = matches.length === 1 ? matches[0] : undefined;
  let definition = selected === undefined ? owner : selectedItem;
  const multiple =
    note.resolution === "ambiguous" ||
    definition?.resolution === "ambiguous" ||
    note.previewKind === "candidates" ||
    note.target?.type === "candidates" ||
    definition?.previewKind === "candidates" ||
    note.missingReason === "ambiguous" ||
    definition?.missingReason === "ambiguous" ||
    (selected === undefined && (!!note.candidates?.length || !!owner?.candidates?.length)) ||
    matches.length > 1;
  if (context && definition && !multiple) {
    const candidate = selected
      ? { ...definition, definitionId: id, candidateId: selected }
      : definition;
    if (resolveNoteReference(note, [candidate], context).status !== "confirmed")
      definition = undefined;
  }
  const original = read(note);
  const local = selected !== undefined && note.candidates?.length ? read({}) : original;
  const linked = definition && read(definition, selected !== undefined);
  const best = linked && quality(linked) >= quality(local) ? linked : local;
  const hasHeimu =
    original.hasHeimu ||
    !!linked?.hasHeimu ||
    !!(owner && owner !== definition && read(owner).hasHeimu);
  const candidates = multiple
    ? choices.flatMap((candidate) => {
        const definitionId = candidate.definitionId ?? id ?? note.id ?? candidate.id;
        if (!definitionId?.trim()) return [];
        return [
          noteCandidateSummary(
            { ...candidate, hasHeimu: hasHeimu || read(candidate).hasHeimu },
            definitionId,
          ),
        ];
      })
    : [];
  const blocked = multiple || (hasHeimu && !revealed);
  const missing =
    note.resolution === "unavailable" ||
    local.unavailable ||
    !!linked?.unavailable ||
    (multiple ? !candidates.length : best.missing);
  return {
    text: blocked ? "" : best.text,
    runs: blocked ? undefined : best.runs,
    truncated: best.truncated,
    completeness: best.completeness ?? note.completeness,
    missing,
    missingReason: multiple
      ? ("ambiguous" as const)
      : (note.missingReason ?? definition?.missingReason),
    hasHeimu,
    source: note.source ?? definition?.source,
    backlinks: mergeNoteBacklinks(generation, returnPoints(note), definition?.backlinks),
    candidates,
  };
}

export type NoteContent = ReturnType<typeof getNoteContent>;

export function isMissingNoteContent(note: NoteSource | string, bodies?: Bodies) {
  return getNoteContent(typeof note === "string" ? { body: note } : note, bodies).missing;
}

export interface NoteBodyRequest extends NoteResolutionContext {
  readonly definitionId: string;
  readonly candidateId?: string;
  readonly definitionLocation?: ReaderDefinitionLocation;
  readonly resolution?: NoteResolutionInput["resolution"];
  /** Optional live guard for callers that reuse a signal across popup changes. */
  readonly isCurrent?: () => boolean;
}

function validRequest(request: NoteBodyRequest) {
  return (
    !!request.bookId.trim() &&
    !!request.definitionId.trim() &&
    Number.isSafeInteger(request.semanticGeneration) &&
    request.semanticGeneration >= 0 &&
    (request.resolution === undefined || request.resolution === "confirmed") &&
    (request.candidateId === undefined || !!request.candidateId.trim()) &&
    (!request.definitionLocation || !!noteDefinitionRange(request))
  );
}

/** The native call is scoped by bookId. If the transport echoes that scope,
 * check it before parsing the strict ReaderAnnotationBody payload. */
export function validateNoteBodyResponse(
  request: NoteBodyRequest,
  raw: unknown,
): ReaderAnnotationBody | undefined {
  if (!validRequest(request) || !raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const { bookId, candidateId, definitionId, resolution, ...payload } = raw as Record<
    string,
    unknown
  >;
  if (
    (bookId !== undefined && bookId !== request.bookId) ||
    (definitionId !== undefined && definitionId !== request.definitionId) ||
    candidateId !== request.candidateId ||
    (resolution !== undefined && resolution !== "confirmed")
  )
    return;
  const parsed = readerAnnotationBodySchema.safeParse(payload);
  if (!parsed.success) return;
  const body = parsed.data;
  if (
    body.id !== request.definitionId ||
    body.semanticGeneration !== request.semanticGeneration ||
    body.missingReason ||
    body.previewKind === "candidates" ||
    body.previewKind === "unavailable" ||
    body.candidates?.length
  )
    return;
  const range = noteDefinitionRange(body);
  if (!range || (request.definitionLocation && !sameNoteRange(request.definitionLocation, range)))
    return;
  // Older native candidate reads expanded from a point to the paragraph tail.
  // Without an echoed candidate id and explicit bounds keep the local preview.
  if (request.candidateId !== undefined) {
    if (body.truncated || body.completeness === "partial" || body.completeness === "truncated")
      return;
    const span = range.endParagraphIndex - range.startParagraphIndex;
    const bound = range.endUtf16 - (span ? 0 : range.startUtf16);
    for (const text of [body.body, runsText(body.runs), read(body).text]) {
      if (!text) continue;
      const paragraphs = text.split(/\r?\n\r?\n/u);
      if (paragraphs.length !== span + 1 || paragraphs[span]!.length > bound) return;
    }
  }
  return body;
}

/** A definition read never binds a chapter window, populates a cache or retries
 * a candidate as an unrestricted parent read. */
export async function loadNoteContent(
  request: NoteBodyRequest,
  signal: AbortSignal,
): Promise<ReaderAnnotationBody | undefined> {
  const { bookId, definitionId, semanticGeneration, candidateId } = request;
  const location = request.definitionLocation && noteDefinitionRange(request);
  const current = () =>
    !signal.aborted &&
    request.bookId === bookId &&
    request.definitionId === definitionId &&
    request.semanticGeneration === semanticGeneration &&
    request.candidateId === candidateId &&
    (location
      ? !!request.definitionLocation && sameNoteRange(request.definitionLocation, location)
      : request.definitionLocation === undefined) &&
    (request.isCurrent?.() ?? true);
  if (!validRequest(request) || !current()) return;
  const { invoke } = await import("@tauri-apps/api/core");
  if (!current()) return;
  const raw = await invoke<unknown>("reader_load_window", {
    bookId,
    request: {
      mode: "annotationBody",
      definitionId,
      semanticGeneration,
      ...(candidateId !== undefined && { candidateId }),
    },
  });
  if (!current()) return;
  return validateNoteBodyResponse(request, raw);
}

/** Local regression examples. No native reads or cache mutations. */
export function checkNoteContent() {
  const request = { bookId: "example", definitionId: "d", semanticGeneration: 3 };
  const definitionLocation = {
    chapterKey: "a",
    chapterIndex: 0,
    startParagraphIndex: 1,
    endParagraphIndex: 1,
    startUtf16: 2,
    endUtf16: 4,
  };
  const response = { id: "d", semanticGeneration: 3, body: "注文", definitionLocation };
  const selected = { ...request, candidateId: "d:0" };
  const candidate = { ...response, candidateId: "d:0" };
  const repeated = mergeNoteCandidates([
    { ...request, id: "r1", definitionLocation },
    { ...request, id: "r2", definitionLocation },
  ]);
  const ambiguous = getNoteContent({
    ...request,
    body: "parent",
    candidates: [
      { id: "d:0", body: "one" },
      { id: "d:1", body: "two" },
    ],
  });
  return {
    oneDefinition: repeated.length === 1,
    current: validateNoteBodyResponse(selected, candidate)?.body === "注文",
    staleDiscarded: !validateNoteBodyResponse(request, { ...response, semanticGeneration: 2 }),
    missingRange: !validateNoteBodyResponse(request, { id: "d", semanticGeneration: 3, body: "x" }),
    noParentFallback: !validateNoteBodyResponse(selected, response),
    noSibling: !validateNoteBodyResponse(selected, { ...candidate, candidateId: "d:1" }),
    noTail: !validateNoteBodyResponse(selected, { ...candidate, body: "注文余文" }),
    boundedPreview:
      getNoteContent({ ...selected, body: "注文余文", paragraphs: [{ text: "注文" }] }).text ===
      "注文",
    noMergedBody: ambiguous.text === "" && ambiguous.candidates.length === 2,
    concealed: getNoteContent({ body: "原注", hasHeimu: true }).text === "",
  };
}

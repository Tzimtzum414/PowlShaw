import type {
  PureFootnoteRun,
  ReaderInlineAnchor,
  ReaderAnnotationBody,
  ReaderInternalTarget,
} from "@powlshaw/contracts";
import { readerAnnotationBodySchema } from "@powlshaw/contracts";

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
    Pick<
      ReaderAnnotationBody,
      "runs" | "paragraphs" | "backlinks" | "truncated" | "completeness" | "missingReason" | "image"
    > {
  readonly id?: string | undefined;
  readonly definitionId?: string | undefined;
  readonly semanticGeneration?: number | undefined;
  readonly kind?: string | undefined;
  readonly label?: string | undefined;
  readonly anchor?: { readonly label: string } | undefined;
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

function read(source: NoteSource) {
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
  const original =
    (structured && !plain.startsWith(structured) ? structured : plain) ||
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
  const target = note.target;
  switch (target?.type) {
    case "text":
      return JSON.stringify([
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
        "image",
        note.id,
        target.chapterKey,
        target.chapterIndex,
        target.occurrence,
      ]);
    case "chapter":
      return JSON.stringify(["chapter", note.id, target.chapterKey, target.chapterIndex]);
    case "auxiliary":
      return JSON.stringify(["auxiliary", note.id, target.documentKey, target.fragment]);
    default:
      // A printed label or identical excerpt alone cannot establish common provenance.
      return note.id ? JSON.stringify(["id", note.id]) : undefined;
  }
}

/** Supply choices of one reference only. Preserve order, provenance and concealment. */
export function mergeNoteCandidates<T extends NoteSource>(...groups: (readonly T[] | undefined)[]) {
  const result: T[] = [];
  const seen = new Map<string, number>();
  for (const group of groups) {
    if (!Array.isArray(group)) continue;
    for (const item of group) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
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
      result[at] = {
        ...best,
        id: previous.id ?? item.id,
        source: best.source ?? previous.source ?? item.source,
        printedPageLabel:
          best.printedPageLabel ?? previous.printedPageLabel ?? item.printedPageLabel,
        chapterTitle: best.chapterTitle ?? previous.chapterTitle ?? item.chapterTitle,
        label: best.label ?? previous.label ?? item.label,
        backlinks: best.backlinks ?? previous.backlinks ?? item.backlinks,
        hasHeimu: first.hasHeimu || next.hasHeimu,
      };
    }
  }
  return result;
}

/**
 * Pass the owning chapter's annotationBodies only. Resolve each candidate independently,
 * never filling an unresolved choice with a sibling's text. Missing and retained original
 * text may coexist. UI recovery messages must stay outside the returned text.
 */
export function getNoteContent(note: NoteSource, bodies?: Bodies, revealed = false) {
  const id = note.definitionId;
  const entry = id && bodies && Object.hasOwn(bodies, id) ? bodies[id] : undefined;
  const definition =
    entry?.id === id &&
    (note.semanticGeneration === undefined ||
      entry?.semanticGeneration === undefined ||
      entry.semanticGeneration === note.semanticGeneration)
      ? entry
      : undefined;
  const local = read(note);
  const linked = definition && read(definition);
  const best = linked && quality(linked) >= quality(local) ? linked : local;
  const hasHeimu = local.hasHeimu || !!linked?.hasHeimu;
  const candidates = mergeNoteCandidates(
    note.candidates,
    note.target?.type === "candidates" ? note.target.candidates : undefined,
    definition?.candidates,
  ).map((candidate) => (hasHeimu ? { ...candidate, hasHeimu: true } : candidate));
  const protectedContent = hasHeimu && !revealed;
  const multiple =
    note.previewKind === "candidates" ||
    note.target?.type === "candidates" ||
    definition?.previewKind === "candidates" ||
    note.missingReason === "ambiguous" ||
    definition?.missingReason === "ambiguous";
  const missing =
    local.unavailable ||
    !!linked?.unavailable ||
    ((multiple || best.missing) && candidates.every((candidate) => read(candidate).missing));
  return {
    text: protectedContent ? "" : best.text,
    runs: protectedContent ? undefined : best.runs,
    truncated: best.truncated,
    completeness: best.completeness ?? note.completeness,
    missing,
    missingReason: note.missingReason ?? definition?.missingReason,
    hasHeimu,
    source: note.source ?? definition?.source,
    backlinks: note.backlinks ?? definition?.backlinks ?? [],
    candidates,
  };
}

export function isMissingNoteContent(note: NoteSource | string, bodies?: Bodies) {
  return getNoteContent(typeof note === "string" ? { body: note } : note, bodies).missing;
}

export interface NoteBodyRequest {
  readonly bookId: string;
  readonly definitionId: string;
  readonly semanticGeneration: number;
  readonly candidateId?: string;
}

/** This mode returns a definition, not a chapter window. Do not bind it as one. */
export async function loadNoteContent(request: NoteBodyRequest, signal: AbortSignal) {
  const { bookId, definitionId, semanticGeneration, candidateId } = request;
  if (
    signal.aborted ||
    !bookId.trim() ||
    !definitionId.trim() ||
    !Number.isSafeInteger(semanticGeneration) ||
    semanticGeneration < 0 ||
    (candidateId !== undefined && !candidateId.trim())
  )
    return;
  const { invoke } = await import("@tauri-apps/api/core");
  if (signal.aborted) return;
  const raw = await invoke<unknown>("reader_load_window", {
    bookId,
    request: {
      mode: "annotationBody",
      definitionId,
      semanticGeneration,
      ...(candidateId && { candidateId }),
    },
  });
  if (signal.aborted) return;
  const result = readerAnnotationBodySchema.safeParse(raw);
  if (!result.success || result.data.id !== definitionId) return;
  const body = result.data;
  if (body.semanticGeneration !== undefined && body.semanticGeneration !== semanticGeneration)
    return;
  return body;
}

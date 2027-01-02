import { z } from "zod";
import { CHAPTER_NOTE_PARAGRAPH_INDEX } from "../constants.ts";
import {
  readingChapterSemanticsSchema,
  type ReadingChapterSemanticsV3,
} from "../mobile/v3/reading-semantics.ts";
import type { readingBubblesOutput } from "../mobile/v3/reading.ts";
import type {
  ReaderAnnotationBody,
  ReaderAnnotationMissingReason,
  ReaderInlineTargetCandidate,
  ReaderSemanticVersions,
} from "../reader/annotation-semantics.ts";
import type { ReadingChapterSnapshotDto } from "./reading.ts";
import type { MarginBubbleViewDto } from "./views.ts";

/** Shared by currentChapter.semantics, download.semantics and bundle.chapters[i].semantics. */
export type ReadingChapterSemanticsDto = ReadingChapterSemanticsV3;
export type ReadingNoteReferenceDto = Extract<
  ReadingChapterSemanticsDto["inlineRefs"][number],
  { channel: "annotation" }
>;
/** Preserve all five semantic/action pairs per occurrence, even on reused media. */
export type ReadingImageProjectionDto = ReadingChapterSemanticsDto["imageOccurrences"][number];

interface OriginalNote extends Pick<
  ReaderAnnotationBody,
  "definitionLocation" | "semanticGeneration" | "backlinks"
> {
  readonly kind: "original_note";
  readonly definitionId: string;
  /** Source occurrences in reading order. Printed labels never identify a definition. */
  readonly references: readonly ReadingNoteReferenceDto[];
  /** Retain original paragraphs, runs, backlinks and manual spoiler flags. No UI fallback text. */
  readonly definition: ReaderAnnotationBody | null;
}

export type ReadingOriginalNoteDto = OriginalNote &
  (
    | { readonly status: "resolved"; readonly definition: ReaderAnnotationBody }
    | {
        readonly status: "candidates";
        readonly missingReason?: ReaderAnnotationMissingReason;
        /** Each choice carries its own provenance and target. Never auto-pick. */
        readonly candidates: readonly ReaderInlineTargetCandidate[];
      }
    | { readonly status: "missing"; readonly missingReason: ReaderAnnotationMissingReason }
  );

interface ChapterProjection {
  /** One-based outer chapter. Targets inside semantics stay zero-based. */
  readonly chapterIndex: number;
  readonly originalNotes: readonly ReadingOriginalNoteDto[];
  readonly imageOccurrences: readonly ReadingImageProjectionDto[];
  readonly indexEntries: ReadingChapterSemanticsDto["indexEntries"];
}

type SnapshotVersions = Readonly<
  Pick<ReadingChapterSemanticsDto, keyof ReaderSemanticVersions | "version" | "semanticGeneration">
>;
export type ReadingChapterProjectionDto = ChapterProjection &
  (
    | (SnapshotVersions & { readonly semanticsStatus: "ready" })
    | (Partial<Record<keyof SnapshotVersions, never>> & {
        readonly semanticsStatus: "pending_rebuild";
      })
  );

function noteCandidates({ definition, references }: OriginalNote) {
  if (definition?.candidates) return definition.candidates;
  // Repeated markers can carry the same choices. Never collapse equal printed labels.
  const choices = new Map<string, ReaderInlineTargetCandidate>();
  for (const ref of references) {
    for (const choice of ref.candidates ?? []) {
      if (!choices.has(choice.id)) choices.set(choice.id, choice);
    }
  }
  return [...choices.values()];
}

function projectOriginal(note: OriginalNote): ReadingOriginalNoteDto {
  const { definition, references } = note;
  const candidates = noteCandidates(note);
  const missingReason =
    definition?.missingReason ?? references.find((r) => r.missingReason)?.missingReason;
  if (candidates.length) {
    return { ...note, status: "candidates", candidates, ...(missingReason && { missingReason }) };
  }
  if (missingReason) return { ...note, status: "missing", missingReason };
  if (!definition) return { ...note, status: "missing", missingReason: "definition_missing" };
  if (
    (!references.length && !definition.backlinks?.length) ||
    (references.length && references.every((ref) => ref.previewKind === "unavailable"))
  ) {
    return { ...note, status: "missing", missingReason: "target_missing" };
  }
  if (
    definition.previewKind === "unavailable" ||
    definition.truncated ||
    definition.completeness === "truncated" ||
    definition.completeness === "partial" ||
    (!definition.body.trim() &&
      !definition.runs?.some((run) => run.type !== "break" && run.text.trim()) &&
      !definition.paragraphs?.some((paragraph) => paragraph.text.trim()) &&
      !definition.image)
  ) {
    return { ...note, status: "missing", missingReason: "parse_failed" };
  }
  return { ...note, status: "resolved", definition };
}

/**
 * Derive the view after book access checks, independently of the reader's bubble preference.
 * Old chapters and unsupported versions keep their sanitizedHtml. No search in other chapters.
 */
export function projectReadingChapter(
  chapter: ReadingChapterSnapshotDto,
): ReadingChapterProjectionDto | null {
  if (!Number.isSafeInteger(chapter.chapterIndex) || chapter.chapterIndex < 1) return null;
  if (chapter.semanticsStatus === "pending_rebuild") {
    return {
      chapterIndex: chapter.chapterIndex,
      semanticsStatus: "pending_rebuild",
      originalNotes: [],
      imageOccurrences: [],
      indexEntries: [],
    };
  }
  if (
    !chapter.semantics ||
    (chapter.semanticsStatus !== undefined && chapter.semanticsStatus !== "ready")
  )
    return null;
  const parsed = readingChapterSemanticsSchema.safeParse(chapter.semantics);
  if (!parsed.success) return null;
  const { inlineRefs, annotationBodies, ...semantics } = parsed.data;
  const { semanticGeneration } = semantics;
  const byDefinition = new Map<string, ReadingNoteReferenceDto[]>();
  for (const ref of inlineRefs) {
    if (ref.channel !== "annotation") continue;
    if (ref.generation !== undefined && ref.generation !== semanticGeneration) continue;
    if (ref.semanticGeneration !== undefined && ref.semanticGeneration !== semanticGeneration) {
      continue;
    }
    const group = byDefinition.get(ref.definitionId);
    if (group) group.push(ref);
    else byDefinition.set(ref.definitionId, [ref]);
  }

  const originalNotes: ReadingOriginalNoteDto[] = [];
  // Keep unreferenced chapter-end notes. An unresolved marker never invents a definition.
  for (const definition of Object.values(annotationBodies)) {
    const references = byDefinition.get(definition.id) ?? [];
    const { definitionLocation, semanticGeneration, backlinks } = definition;
    originalNotes.push(
      projectOriginal({
        kind: "original_note",
        definitionId: definition.id,
        ...(definitionLocation && { definitionLocation }),
        ...(semanticGeneration !== undefined && { semanticGeneration }),
        ...(backlinks && { backlinks }),
        references,
        definition,
      }),
    );
    byDefinition.delete(definition.id);
  }
  for (const [definitionId, references] of byDefinition) {
    originalNotes.push(
      projectOriginal({ kind: "original_note", definitionId, references, definition: null }),
    );
  }
  return {
    chapterIndex: chapter.chapterIndex,
    semanticsStatus: "ready",
    ...semantics,
    originalNotes,
  };
}

const index = z.int().nonnegative();
const text = z.string().refine((value) => value.trim().length > 0);
const bubble = z.strictObject({
  bubbleRef: text,
  visibility: z.enum(["co_reading_shared", "private_self"]),
  noteText: z.string(),
});
const highlight = bubble.extend({
  kind: z.literal("highlight"),
  anchor: z
    .strictObject({
      paragraphIndex: index,
      start: index,
      end: index,
      exact: z.string().min(1),
      prefix: z.string(),
      suffix: z.string(),
    })
    .refine((range) => range.end > range.start),
});
const chapterNote = bubble.extend({
  kind: z.literal("chapter_note"),
  noteText: text,
  anchor: z.strictObject({
    paragraphIndex: z.literal(CHAPTER_NOTE_PARAGRAPH_INDEX),
    start: z.literal(0),
    end: z.literal(0),
    exact: z.literal(""),
    prefix: z.literal(""),
    suffix: z.literal(""),
  }),
});
export type ReadingHighlightDto = z.infer<typeof highlight>;
export type ReadingChapterNoteDto = z.infer<typeof chapterNote>;
export type ReadingBubbleProjectionDto = ReadingHighlightDto | ReadingChapterNoteDto;
export type ReadingAnnotationProjectionDto = ReadingOriginalNoteDto | ReadingBubbleProjectionDto;

type WebBubble = Pick<
  MarginBubbleViewDto,
  "bubbleRef" | "visibility" | "isMine" | "isChapterNote" | "anchor" | "noteText"
>;
type DownloadBubble = z.infer<typeof readingBubblesOutput>["items"][number];

/** Project approved roots only. Replies, names and reactions stay on the original thread. */
export function projectReadingBubble(
  row: WebBubble | DownloadBubble,
): ReadingBubbleProjectionDto | null {
  if (row.visibility === "private_self" && row.isMine !== true) return null;
  if ("parentRef" in row && row.parentRef !== null) return null;
  const anchor =
    "anchor" in row
      ? row.anchor
      : {
          paragraphIndex: row.paragraphIndex,
          start: row.charOffsetStart,
          end: row.charOffsetEnd,
          exact: row.quoteExact,
          prefix: row.quotePrefix,
          suffix: row.quoteSuffix,
        };
  const whole = anchor.paragraphIndex === CHAPTER_NOTE_PARAGRAPH_INDEX;
  if ("isChapterNote" in row && row.isChapterNote !== whole) return null;
  const { bubbleRef, visibility, noteText } = row;
  const schema = whole ? chapterNote : highlight;
  const result = schema.safeParse({
    kind: whole ? "chapter_note" : "highlight",
    bubbleRef,
    visibility,
    noteText,
    anchor,
  });
  return result.success ? result.data : null;
}

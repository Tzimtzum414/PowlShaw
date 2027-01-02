import { z } from "zod";
import { isGraphemeBoundary, isGraphemeRange } from "../mobile/grapheme.ts";

// Parser versions are independent of the port protocol, download format and book generation.
export const READER_CONTENT_VERSION = 5;
export const READER_SEMANTIC_VERSION = 3;
export const READER_CLASSIFIER_VERSION = 2;
export const readerSemanticVersionsSchema = z.strictObject({
  contentVersion: z.literal(READER_CONTENT_VERSION),
  semanticVersion: z.literal(READER_SEMANTIC_VERSION),
  classifierVersion: z.literal(READER_CLASSIFIER_VERSION),
});
export type ReaderSemanticVersions = Readonly<z.infer<typeof readerSemanticVersionsSchema>>;

const position = z.int().nonnegative();
const identity = z.string().regex(/\S/u);
const chapter = { chapterKey: identity, chapterIndex: position };
const range = { startUtf16: position, endUtf16: position };
export const readerSourceRangeSchema = z
  .strictObject(range)
  .refine(({ startUtf16, endUtf16 }) => startUtf16 <= endUtf16);

/** Zero-based paragraphs, with a half-open UTF-16 range relative to each endpoint's paragraph. */
export const readerDefinitionLocationSchema = z
  .strictObject({
    ...chapter,
    startParagraphIndex: position,
    endParagraphIndex: position,
    ...range,
  })
  .refine(
    ({ startParagraphIndex, endParagraphIndex, startUtf16, endUtf16 }) =>
      startParagraphIndex < endParagraphIndex ||
      (startParagraphIndex === endParagraphIndex && startUtf16 <= endUtf16),
    "Reversed definition range",
  );
export type ReaderDefinitionLocation = Readonly<z.infer<typeof readerDefinitionLocationSchema>>;

// Half-open, paragraph-relative UTF-16. Only a text anchor consumes code units.
export const readerInlineAnchorSchema = z.discriminatedUnion("type", [
  z
    .strictObject({
      type: z.literal("text"),
      ...range,
      label: z.string().refine((s) => !/[\uD800-\uDFFF]/u.test(s)),
    })
    .refine((a) => a.startUtf16 < a.endUtf16 && a.endUtf16 - a.startUtf16 === a.label.length),
  z.strictObject({
    type: z.literal("image"),
    occurrence: position,
    offsetUtf16: position.optional(),
    label: z.string(),
  }),
  z.strictObject({
    type: z.literal("point"),
    offsetUtf16: position,
    occurrence: position.optional(),
    label: z.string(),
  }),
]);
export type ReaderInlineAnchor = Readonly<z.infer<typeof readerInlineAnchorSchema>>;

/** A legacy occurrence without an offset is readable but cannot place a control in text. */
export function isValidReaderInlineAnchor(
  text: string,
  value: unknown,
): value is ReaderInlineAnchor {
  const result = readerInlineAnchorSchema.safeParse(value);
  if (!result.success) return false;
  const a = result.data;
  if (a.type !== "text") {
    return a.offsetUtf16 !== undefined && isGraphemeBoundary(text, a.offsetUtf16);
  }
  return (
    isGraphemeRange(text, a.startUtf16, a.endUtf16) &&
    text.slice(a.startUtf16, a.endUtf16) === a.label
  );
}

const image = { occurrence: position, alt: z.string().optional(), caption: z.string().optional() };
export const readerInternalTargetSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("chapter"), ...chapter }),
  z
    .strictObject({
      type: z.literal("text"),
      ...chapter,
      paragraphIndex: position,
      startUtf16: position,
      endUtf16: position.optional(),
      exact: z.string().optional(),
    })
    .refine((t) => t.endUtf16 === undefined || t.startUtf16 <= t.endUtf16),
  z.strictObject({
    type: z.literal("image"),
    ...chapter,
    ...image,
    paragraphIndex: position.optional(),
    offsetUtf16: position.optional(),
  }),
  z.strictObject({
    type: z.literal("auxiliary"),
    documentKey: identity,
    fragment: z.string().nullish(),
  }),
]);
export type ReaderInternalTarget = Readonly<z.infer<typeof readerInternalTargetSchema>>;

// One chapter can reuse a resource in several roles. The occurrence identifies the slot.
// An action describes the available interaction, never a single-tap gesture binding.
const versionFields = readerSemanticVersionsSchema.partial().shape;
const imageFields = {
  ...image,
  ...versionFields,
  classifierVersion: readerSemanticVersionsSchema.shape.classifierVersion,
  paragraphIndex: position.optional(),
  offsetUtf16: position.nullish(),
  placement: z.enum(["inline", "block"]).optional(),
  targetRefId: z.never().optional(),
  hasHeimu: z.boolean().optional(),
};
const contentAction = z.enum(["preview", "zoom"]);
// The native classifier also uses the slot kind "note-icon" as its semantic.
// Normalize only the role, never the occurrence or the original artwork.
const noteMarker = z.enum(["note-marker", "note-icon"]).transform(() => "note-marker" as const);
export const readerImageOccurrenceSchema = z.discriminatedUnion("semantic", [
  z.strictObject({ ...imageFields, semantic: z.literal("glyph"), action: z.literal("none") }),
  z.strictObject({
    ...imageFields,
    semantic: noteMarker,
    action: z.literal("annotation"),
    targetRefId: identity.optional(),
  }),
  z.strictObject({ ...imageFields, semantic: z.literal("formula"), action: contentAction }),
  z.strictObject({
    ...imageFields,
    semantic: z.literal("ornament"),
    action: z.enum(["none", "preview", "zoom"]),
  }),
  z.strictObject({ ...imageFields, semantic: z.literal("illustration"), action: contentAction }),
]);
export type ReaderImageOccurrence = Readonly<z.infer<typeof readerImageOccurrenceSchema>>;
export type ReaderImageSemantic = ReaderImageOccurrence["semantic"];
export type ReaderImageAction = ReaderImageOccurrence["action"];
export const readerImageOccurrencesSchema = z
  .array(readerImageOccurrenceSchema)
  .refine(
    (slots) => new Set(slots.map((slot) => slot.occurrence)).size === slots.length,
    "Duplicate image occurrence in chapter",
  );

// Footnotes cross the port as literal text runs. No markup or resource fields.
export const pureFootnoteRunSchema = z.union([
  z.strictObject({ type: z.literal("break") }),
  z.strictObject({
    type: z.enum(["text", "em", "strong", "sup", "sub"]),
    text: z.string().refine((text) => !/<\/?[a-z!][^>]*>/iu.test(text)),
  }),
]);
export type PureFootnoteRun = z.infer<typeof pureFootnoteRunSchema>;

const runs = z.array(pureFootnoteRunSchema).readonly().optional();
const hasHeimu = z.boolean().optional();
export const readerAnnotationParagraphSchema = z.strictObject({
  text: z.string(),
  runs,
  paragraphIndex: position.optional(),
  hasHeimu,
});
export type ReaderAnnotationParagraph = Readonly<z.infer<typeof readerAnnotationParagraphSchema>>;

/** One definition can be cited repeatedly, even at the same offset. Keep source order. */
export const readerAnnotationBacklinkSchema = z.strictObject({
  refId: identity,
  ...chapter,
  paragraphIndex: position,
  anchor: readerInlineAnchorSchema,
  semanticGeneration: position.optional(),
});
export type ReaderAnnotationBacklink = Readonly<z.infer<typeof readerAnnotationBacklinkSchema>>;

export const readerAnnotationKindSchema = z.enum([
  "footnote",
  "endnote",
  "citation",
  "glossary",
  "annotation",
  "index",
  "cross_reference",
  "reference",
]);
export type ReaderAnnotationKind = z.infer<typeof readerAnnotationKindSchema>;

export const readerPreviewKindSchema = z.enum([
  "definition",
  "excerpt",
  "image",
  "candidates",
  "unavailable",
]);
export type ReaderPreviewKind = z.infer<typeof readerPreviewKindSchema>;

export const readerAnnotationCompletenessSchema = z.enum([
  "complete",
  "partial",
  "truncated",
  "missing",
]);
export type ReaderAnnotationCompleteness = z.infer<typeof readerAnnotationCompletenessSchema>;

export const readerAnnotationMissingReasonSchema = z.enum([
  "missing",
  "unavailable",
  "source_missing",
  "definition_missing",
  "target_missing",
  "ambiguous",
  "invalid_anchor",
  "stale",
  "unsupported",
  "parse_failed",
]);
export type ReaderAnnotationMissingReason = z.infer<typeof readerAnnotationMissingReasonSchema>;

const definitionFields = {
  definitionLocation: readerDefinitionLocationSchema.readonly().optional(),
  semanticGeneration: position.optional(),
};

// Preserve original text independently of resolution. Missing-state UI copy is never note text.
const content = z.strictObject({
  ...definitionFields,
  runs,
  paragraphs: z.array(readerAnnotationParagraphSchema.readonly()).readonly().optional(),
  backlinks: z.array(readerAnnotationBacklinkSchema.readonly()).readonly().optional(),
  truncated: z.boolean().optional(),
  completeness: readerAnnotationCompletenessSchema.optional(),
  missingReason: readerAnnotationMissingReasonSchema.optional(),
  source: z.string().optional(),
  printedPageLabel: z.string().optional(),
  hasHeimu,
});

function consistentContent(note: z.infer<typeof content>) {
  if (note.completeness === "missing") return note.missingReason !== undefined;
  if (note.completeness === "complete") return !note.truncated && !note.missingReason;
  return note.completeness !== "truncated" || note.truncated !== false;
}

export const readerInlineTargetCandidateSchema = z
  .strictObject({
    id: identity,
    label: z.string(),
    target: readerInternalTargetSchema.readonly(),
    previewKind: readerPreviewKindSchema,
    body: z.string().optional(),
    excerpt: z.string().optional(),
    chapterTitle: z.string().optional(),
    imageOccurrence: position.optional(),
    ...content.shape,
  })
  .refine(consistentContent, "Inconsistent candidate completeness")
  .refine(
    (c) =>
      c.imageOccurrence === undefined ||
      (c.target.type === "image" && c.target.occurrence === c.imageOccurrence),
    "Mismatched candidate image occurrence",
  );
export type ReaderInlineTargetCandidate = Readonly<
  z.infer<typeof readerInlineTargetCandidateSchema>
>;

// Legacy previews may only carry an unavailable kind. New producers can state why and
// keep the original label/body. Candidates retain individual sources, even for equal page labels.
export const readerAnnotationPreviewSchema = z
  .strictObject({
    ...definitionFields,
    previewKind: readerPreviewKindSchema.optional(),
    target: readerInternalTargetSchema.readonly().optional(),
    candidates: z.array(readerInlineTargetCandidateSchema.readonly()).min(1).readonly().optional(),
    printedPageLabel: z.string().optional(),
    missingReason: readerAnnotationMissingReasonSchema.optional(),
    hasHeimu,
  })
  .refine(
    (p) => p.previewKind !== "candidates" || p.candidates !== undefined,
    "Candidate preview requires candidates",
  );

export const readerAnnotationBodySchema = readerAnnotationPreviewSchema
  .safeExtend({
    ...versionFields,
    ...content.shape,
    id: identity,
    body: z.string(),
    kind: readerAnnotationKindSchema.optional(),
    sourceRange: readerSourceRangeSchema.readonly().optional(),
    image: z
      .union([z.strictObject(image), readerImageOccurrenceSchema])
      .readonly()
      .optional(),
  })
  .refine(consistentContent, "Inconsistent annotation completeness")
  .refine(
    (b) =>
      b.image === undefined ||
      b.target?.type !== "image" ||
      b.image.occurrence === b.target.occurrence,
    "Mismatched preview image occurrence",
  );
export type ReaderAnnotationBody = Readonly<z.infer<typeof readerAnnotationBodySchema>>;

/** Legacy flattened notes allow nullable destinations and collapsed start/end points. */
export const readerInlineNoteSchema = z
  .strictObject({
    ...versionFields,
    ...content.shape,
    id: identity,
    definitionId: identity.exactOptional(),
    label: z.string(),
    body: z.string(),
    kind: readerAnnotationKindSchema.optional(),
    targetChapterIndex: position.nullish(),
    targetParagraphIndex: position.nullish(),
    targetOffsetUtf16: position.nullish(),
    startUtf16: position.optional(),
    endUtf16: position.optional(),
    seriesKey: z.string().nullish(),
  })
  .refine(consistentContent, "Inconsistent annotation completeness")
  .refine(
    (n) => n.startUtf16 === undefined || n.endUtf16 === undefined || n.startUtf16 <= n.endUtf16,
    "Reversed note range",
  );
export type ReaderInlineNote = Readonly<z.infer<typeof readerInlineNoteSchema>>;

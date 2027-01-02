import { z } from "zod";
import { isGraphemeBoundary, isGraphemeRange } from "../mobile/grapheme.ts";

// Parser versions are independent of the port protocol, download format and book generation.
export const READER_CONTENT_VERSION = 5;
export const READER_SEMANTIC_VERSION = 4;
export const READER_CLASSIFIER_VERSION = 3;
export const READER_CATALOG_VERSION = 1;
export const readerSemanticVersionsSchema = z.strictObject({
  contentVersion: z.literal(READER_CONTENT_VERSION),
  semanticVersion: z.literal([3, READER_SEMANTIC_VERSION]),
  classifierVersion: z.literal(READER_CLASSIFIER_VERSION),
});
export type ReaderSemanticVersions = Readonly<z.infer<typeof readerSemanticVersionsSchema>>;

const position = z.int().nonnegative();
const identity = z.string().regex(/\S/u);
const chapter = { chapterKey: identity, chapterIndex: position };

/** Image-only destinations can identify just the spine item. */
export const readerTocTargetSchema = z.strictObject({
  ...chapter,
  paragraphIndex: position.exactOptional(),
  startUtf16: position.exactOptional(),
});
export type ReaderTocTarget = Readonly<z.infer<typeof readerTocTargetSchema>>;

export const readerTocNodeSchema = z.strictObject({
  id: identity,
  parentId: identity.nullable(),
  order: position,
  depth: position,
  kind: z.enum([
    "volume",
    "chapter",
    "section",
    "subsection",
    "frontmatter",
    "preface",
    "appendix",
    "auxiliary",
  ]),
  role: z.string().exactOptional(),
  title: z.string(),
  titleSource: z.enum([
    "nav",
    "ncx",
    "heading",
    "inferred",
    "generated",
    "page_role",
    "continuation",
  ]),
  target: readerTocTargetSchema.readonly().nullable().exactOptional(),
  endTarget: readerTocTargetSchema.readonly().nullable().exactOptional(),
  fragment: z.string().nullable().exactOptional(),
  countAsChapter: z.boolean(),
  defaultCollapsed: z.boolean(),
});
export type ReaderTocNode = Readonly<z.infer<typeof readerTocNodeSchema>>;

export const readerCatalogSchema = z.strictObject({
  version: z.literal(READER_CATALOG_VERSION),
  generation: position,
  chapterCount: position,
  nodes: z.array(readerTocNodeSchema.readonly()).readonly(),
});
export type ReaderCatalog = Readonly<z.infer<typeof readerCatalogSchema>>;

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

/** A legacy location may be a point. A definition range must span actual content. */
export const readerDefinitionRangeSchema = readerDefinitionLocationSchema
  .safeExtend({
    evidence: z.enum(["explicit_container", "reciprocal_anchor", "bounded_marker"]),
    hideEligible: z.boolean(),
  })
  .refine(
    (r) => r.startParagraphIndex !== r.endParagraphIndex || r.startUtf16 < r.endUtf16,
    "Empty definition range",
  );
export type ReaderDefinitionRange = Readonly<z.infer<typeof readerDefinitionRangeSchema>>;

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

const definitionMetadata = z.strictObject({
  definitionRanges: z.array(readerDefinitionRangeSchema.readonly()).readonly().exactOptional(),
  definitionRangeVerified: z.boolean().exactOptional(),
  resolution: z.enum(["confirmed", "ambiguous", "unavailable"]).exactOptional(),
  ownerChapterKey: identity.exactOptional(),
  ownerNodeId: identity.exactOptional(),
  trustedMarker: z.string().exactOptional(),
});
export type ReaderDefinitionMetadata = Readonly<z.infer<typeof definitionMetadata>>;

const definitionFields = {
  ...versionFields,
  ...definitionMetadata.shape,
  definitionLocation: readerDefinitionLocationSchema.readonly().optional(),
  semanticGeneration: position.optional(),
};

// Keep legacy coordinates for display. Only a v4 owner can confer hiding eligibility
// on an unversioned candidate, and an explicitly older candidate always stays untrusted.
type VersionedDefinition = ReaderDefinitionMetadata & { semanticVersion?: number | undefined };
function normalizeDefinition<T extends VersionedDefinition>(
  note: T,
  owner: VersionedDefinition = note,
): T {
  if (
    owner.semanticVersion === READER_SEMANTIC_VERSION &&
    (note.semanticVersion === undefined || note.semanticVersion === READER_SEMANTIC_VERSION)
  ) {
    return note;
  }
  if (
    !note.definitionRangeVerified &&
    !note.definitionRanges?.some((range) => range.hideEligible)
  ) {
    return note;
  }
  return {
    ...note,
    ...(note.definitionRangeVerified && { definitionRangeVerified: false }),
    ...(note.definitionRanges && {
      definitionRanges: Object.freeze(
        note.definitionRanges.map((range) =>
          range.hideEligible ? Object.freeze({ ...range, hideEligible: false }) : range,
        ),
      ),
    }),
  };
}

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

const targetCandidate = z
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
export const readerInlineTargetCandidateSchema = targetCandidate.overwrite(normalizeDefinition);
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
    candidates: z.array(targetCandidate.readonly()).min(1).readonly().optional(),
    printedPageLabel: z.string().optional(),
    missingReason: readerAnnotationMissingReasonSchema.optional(),
    hasHeimu,
  })
  .refine(
    (p) => p.previewKind !== "candidates" || p.candidates !== undefined,
    "Candidate preview requires candidates",
  )
  .overwrite((preview) => {
    const normalized = normalizeDefinition(preview);
    if (!preview.candidates) return normalized;
    return {
      ...normalized,
      candidates: Object.freeze(
        preview.candidates.map((candidate) =>
          Object.freeze(normalizeDefinition(candidate, preview)),
        ),
      ),
    };
  });

export const readerAnnotationBodySchema = readerAnnotationPreviewSchema
  .safeExtend({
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
  )
  .overwrite(normalizeDefinition);
export type ReaderInlineNote = Readonly<z.infer<typeof readerInlineNoteSchema>>;

// Run with Node 24 directly on this file. Imports never run these contract checks.
if ((import.meta as ImportMeta & { main?: boolean }).main === true) {
  const span: ReaderDefinitionRange = {
    chapterKey: "c",
    chapterIndex: 0,
    startParagraphIndex: 1,
    startUtf16: 2,
    endParagraphIndex: 1,
    endUtf16: 4,
    evidence: "explicit_container",
    hideEligible: true,
  };
  const note = { id: "n", body: "注", definitionRanges: [span], definitionRangeVerified: true };
  for (const semanticVersion of [3, 4, undefined]) {
    const parsed = readerAnnotationBodySchema.parse({ ...note, semanticVersion });
    const trusted = semanticVersion === 4;
    if (
      parsed.semanticVersion !== semanticVersion ||
      parsed.definitionRanges?.[0]?.hideEligible !== trusted ||
      parsed.definitionRangeVerified !== trusted
    ) {
      throw new Error("Unexpected definition trust for semantic version " + semanticVersion);
    }
  }
  for (const invalid of [
    { endParagraphIndex: 0 },
    { endUtf16: 1 },
    { endUtf16: 2 },
    { endUtf16: 3.5 },
    { startUtf16: -1 },
  ]) {
    if (readerDefinitionRangeSchema.safeParse({ ...span, ...invalid }).success) {
      throw new Error("Invalid definition range accepted " + JSON.stringify(invalid));
    }
  }
  readerDefinitionRangeSchema.parse({ ...span, endParagraphIndex: 2, endUtf16: 0 });
}

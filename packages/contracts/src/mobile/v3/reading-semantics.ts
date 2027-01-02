import { z } from "zod";
import {
  readerAnnotationBodySchema,
  readerAnnotationCompletenessSchema,
  readerAnnotationKindSchema,
  readerAnnotationPreviewSchema,
  readerImageOccurrenceSchema,
  readerInlineAnchorSchema,
  readerInternalTargetSchema,
  readerSemanticVersionsSchema,
  readerSourceRangeSchema,
  type ReaderNavigationKind,
} from "../reader-protocol.ts";
import { ref, revision } from "./shared.ts";

// Version of this download envelope, independent of parser/classifier versions
// and of the book's access/cache key (bookRef, contentRevision).
export const READING_SEMANTICS_VERSION = 1;

const position = z.int().nonnegative();
const navigationKind = z.enum([
  "toc",
  "nav",
  "chapter_nav",
  "internal_link",
  "backlink",
  "page_reference",
  "index_reference",
]) satisfies z.ZodType<ReaderNavigationKind>;

// Keep the original label, text and backlinks for unresolved notes. A missing
// preview must not silently redirect to a guessed location.
function validPreview(value: z.infer<typeof readerAnnotationPreviewSchema>) {
  if (value.previewKind === "unavailable") {
    return value.target === undefined && value.candidates === undefined;
  }
  if (value.missingReason === "target_missing" && value.target) return false;
  if (!value.candidates) return true;
  return (
    new Set(value.candidates.map((candidate) => candidate.id)).size === value.candidates.length
  );
}

// Flatten paragraph.inlineRefs in source order for transport. All coordinates
// inside semantics are zero-based. The outer download chapterIndex is one-based.
const id = readerAnnotationBodySchema.shape.id;
const inline = {
  ...readerSemanticVersionsSchema.partial().shape,
  id,
  paragraphIndex: position,
  anchor: readerInlineAnchorSchema,
  groupId: id.optional(),
  generation: revision.optional(),
  semanticGeneration: revision.optional(),
};
const inlineRef = z.discriminatedUnion("channel", [
  readerAnnotationPreviewSchema
    .safeExtend({
      ...inline,
      channel: z.literal("annotation"),
      kind: readerAnnotationKindSchema,
      // A lookup key can survive a missing definition. Never synthesize a body.
      definitionId: id,
      seriesKey: id.optional(),
      presentation: z.enum(["marker", "term", "phrase", "icon"]).optional(),
      originalKind: navigationKind.optional(),
      targetOccurrence: position.optional(),
      sourceRange: readerSourceRangeSchema.optional(),
      completeness: readerAnnotationCompletenessSchema.optional(),
      source: z.string().optional(),
    })
    .refine(validPreview)
    .refine((note) => {
      if (note.previewKind === "unavailable" && note.targetOccurrence !== undefined) return false;
      if (note.completeness === "missing") return note.missingReason !== undefined;
      if (note.completeness === "complete") return note.missingReason === undefined;
      return true;
    }),
  z.strictObject({
    ...inline,
    channel: z.literal("navigation"),
    kind: navigationKind,
    target: readerInternalTargetSchema,
    hasHeimu: z.boolean().optional(),
  }),
]);

const definitions = z
  .record(id, readerAnnotationBodySchema.refine(validPreview))
  .refine(
    (bodies) => Object.entries(bodies).every(([key, body]) => key === body.id),
    "Annotation key does not match definition ID",
  );
// Zod skips this key while building a record. Reject it before parsing so a
// successful download can never silently lose a definition.
const annotationBodies = z.preprocess((value: z.input<typeof definitions>, ctx) => {
  if (value != null && Object.hasOwn(value, "__proto__")) {
    ctx.addIssue({ code: "custom", message: "Reserved annotation ID" });
    return z.NEVER;
  }
  return value;
}, definitions);

const indexPage = readerAnnotationPreviewSchema
  .safeExtend({
    printedPageLabel: z.string().min(1),
    definitionId: id.optional(),
  })
  .refine(validPreview);
const indexEntry = z.strictObject({
  id,
  paragraphIndex: position.optional(),
  term: z.string(),
  // Repeated labels and homonyms retain their source order.
  pages: z.array(indexPage),
  get subentries(): z.ZodOptional<z.ZodArray<typeof indexEntry>> {
    return z.array(indexEntry).optional();
  },
  seeAlso: z.array(z.string()).optional(),
  hasHeimu: z.boolean().optional(),
});

// The same private mediaRef may occur several times with different roles.
// Keep the reader's per-role action constraints on every occurrence.
const media = {
  mediaRef: ref,
  paragraphIndex: position,
  width: z.int().positive().nullish(),
  height: z.int().positive().nullish(),
};
const [firstRole, ...otherRoles] = readerImageOccurrenceSchema.options;
const imageOccurrence = z.discriminatedUnion("semantic", [
  firstRole.extend(media),
  ...otherRoles.map((role) => role.extend(media)),
]);

export const readingChapterSemanticsSchema = readerSemanticVersionsSchema
  .extend({
    version: z.literal(READING_SEMANTICS_VERSION),
    semanticGeneration: revision.optional(),
    inlineRefs: z
      .array(inlineRef)
      .refine(
        (refs) => new Set(refs.map((item) => item.id)).size === refs.length,
        "Duplicate inline reference ID",
      ),
    annotationBodies,
    indexEntries: z.array(indexEntry),
    imageOccurrences: z.array(imageOccurrence),
  })
  .refine(({ inlineRefs, imageOccurrences }) => {
    const slots = new Map(imageOccurrences.map((slot) => [slot.occurrence, slot]));
    if (slots.size !== imageOccurrences.length) return false;

    // Legacy markers can omit the reverse link. Every explicit link must be
    // consumed by its own source occurrence, even when two slots share a file.
    const unlinked = new Set<number>();
    for (const slot of imageOccurrences) {
      if (slot.targetRefId !== undefined) unlinked.add(slot.occurrence);
    }
    for (const { id, channel, anchor, paragraphIndex } of inlineRefs) {
      // A point can also name a source image. Preview targets may be in another chapter.
      if (anchor.type === "text" || anchor.occurrence === undefined) continue;
      const slot = slots.get(anchor.occurrence);
      if (
        slot?.paragraphIndex !== paragraphIndex ||
        (anchor.offsetUtf16 !== undefined && slot.offsetUtf16 !== anchor.offsetUtf16)
      )
        return false;
      if (channel !== "annotation") continue;
      if (slot.semantic !== "note-marker" || slot.action !== "annotation") return false;
      if (slot.targetRefId !== undefined && slot.targetRefId !== id) return false;
      unlinked.delete(slot.occurrence);
    }
    return unlinked.size === 0;
  }, "Duplicate or mismatched source image occurrence");
export type ReadingChapterSemanticsV3 = z.infer<typeof readingChapterSemanticsSchema>;

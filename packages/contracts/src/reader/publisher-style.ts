import { z } from "zod";

// Resource IDs resolve only inside the validated book manifest, never as URLs.
const id = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,64}$/)
  .refine((v) => !Object.hasOwn(Object.prototype, v));
const spacing = z.number().min(0).max(4);
export const publisherStyleSchema = z
  .strictObject({
    fontRef: id,
    fallbackFamily: z.enum(["serif", "sans-serif", "monospace", "cursive"]),
    fontWeight: z.number().int().min(300).max(700),
    fontStyle: z.enum(["normal", "italic"]),
    relativeFontSize: z.number().min(0.5).max(3),
    relativeLineHeight: z.number().min(1).max(3),
    letterSpacing: z.number().min(-0.05).max(0.3),
    textAlign: z.enum(["left", "right", "center", "justify"]),
    textIndent: z.number().min(-4).max(4),
    blockSpacing: z.strictObject({ before: spacing, after: spacing }),
    writingMode: z.enum(["horizontal-tb", "vertical-rl"]),
    ruby: z.enum(["over", "under"]),
    whiteSpace: z.enum(["normal", "pre-wrap", "pre-line"]),
    emphasis: z.enum(["none", "dot", "circle", "sesame"]),
    semanticRole: z.enum([
      "body",
      "heading",
      "verse",
      "epigraph",
      "letter",
      "monologue",
      "quote",
      "code",
      "table",
      "sup",
      "sub",
      "ruby",
    ]),
  })
  .partial();
export type PublisherStyle = z.infer<typeof publisherStyleSchema>;
export const publisherStyleManifestSchema = z
  .strictObject({
    version: z.literal(1),
    fontRefs: z.array(id).max(64),
    styles: z.record(id, publisherStyleSchema),
  })
  .refine(
    ({ fontRefs, styles }) =>
      Object.keys(styles).length <= 4096 &&
      Object.values(styles).every((style) => !style.fontRef || fontRefs.includes(style.fontRef)),
  );
export type PublisherStyleManifest = z.infer<typeof publisherStyleManifestSchema>;

const offset = z.number().int().nonnegative();
const coord = offset.max(8192);
const box = z.strictObject({
  x: coord,
  y: coord,
  width: coord.nullish(),
  height: coord.nullish(),
});
const paragraph = z.strictObject({
  styleId: id.nullish(),
  runs: z
    .array(z.strictObject({ start: offset, end: offset, styleId: id }))
    .max(2048)
    .optional(),
  breaks: z.array(offset).max(32768).optional(),
  box: box.optional(),
});
export const publisherChapterSchema = z.strictObject({
  manifest: publisherStyleManifestSchema,
  fonts: z.record(id, z.string().max(160)),
  layout: z.strictObject({
    paragraphs: z.record(z.string().regex(/^\d{1,5}$/), paragraph),
    canvas: z.strictObject({ width: coord.min(64), height: coord.min(64) }).nullish(),
  }),
});
export type PublisherChapter = z.infer<typeof publisherChapterSchema>;

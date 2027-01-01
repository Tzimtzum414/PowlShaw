import { z } from "zod";

// Resource IDs resolve only inside the validated book manifest, never as URLs.
const id = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,64}$/)
  .refine((v) => !Object.hasOwn(Object.prototype, v));
const spacing = z.number().min(0).max(4);
const fontRef = z.string().regex(/^f(?:0|[1-9]\d?|1[01]\d|12[0-7])$/);
const boxEdge = z.number().min(-4).max(8);
const borderWidth = z.number().min(0).max(8);
const borderStyle = z.enum(["none", "solid", "dashed", "dotted", "double"]);
const borderSideSchema = z.strictObject({
  width: borderWidth,
  style: borderStyle,
});

export const publisherSemanticRoleSchema = z.enum([
  "body",
  "heading",
  "subtitle",
  "verse",
  "stanza",
  "epigraph",
  "dedication",
  "attribution",
  "signature",
  "byline",
  "date",
  "letter",
  "salutation",
  "closing",
  "monologue",
  "dialogue",
  "quote",
  "box",
  "callout",
  "aside",
  "code",
  "table",
  "list_item",
  "caption",
  "title_page",
  "copyright",
  "toc",
  "index",
  "index_entry",
  "glossary",
  "bibliography",
  "separator",
  "footnote",
  "sup",
  "sub",
  "ruby",
]);
export type PublisherSemanticRole = z.infer<typeof publisherSemanticRoleSchema>;

/**
 * @example
 * ```ts
 * assert.ok(publisherStyleSchema.safeParse({ dropCapLines: 0, imageWidthEm: 0.4 }).success);
 * assert.ok(!publisherStyleSchema.safeParse({ dropCapChars: 1.5 }).success);
 * assert.ok(!publisherStyleSchema.safeParse({ imageMaxHeightEm: 12.01 }).success);
 * ```
 */
export const publisherStyleSchema = z
  .strictObject({
    fontRef,
    fallbackFamily: z.enum(["serif", "sans-serif", "monospace", "cursive", "fangsong", "kaiti"]),
    fontWeight: z.number().int().min(300).max(700),
    fontStyle: z.enum(["normal", "italic"]),
    fontVariantCaps: z.enum(["normal", "small-caps", "all-small-caps"]),
    backgroundColor: z.enum(["none", "wash", "panel", "publisher"]),
    dropCapLines: z.number().int().min(0).max(4),
    dropCapChars: z.number().int().min(0).max(4),
    relativeFontSize: z.number().min(0.5).max(3),
    relativeLineHeight: z.number().min(1).max(3),
    letterSpacing: z.number().min(-0.05).max(0.3),
    wordSpacing: z.number().min(-0.1).max(1),
    textAlign: z.enum(["left", "right", "center", "justify", "start", "end"]),
    textIndent: z.number().min(-4).max(4),
    textIndentPercent: z.number().min(-25).max(25),
    textDecoration: z.enum(["none", "underline", "line-through"]),
    verticalAlign: z.enum(["baseline", "super", "sub", "middle", "top", "bottom"]),
    imageDisplay: z.enum(["inline", "inline-block", "block"]),
    imageWidthEm: z.number().min(0.4).max(8),
    imageHeightEm: z.number().min(0.4).max(8),
    imageMaxHeightEm: z.number().min(0.5).max(12),
    imageVerticalAlign: z.enum(["baseline", "super", "sub", "middle", "text-bottom"]),
    blockSpacing: z.strictObject({
      before: spacing.optional(),
      after: spacing.optional(),
    }),
    marginLeft: boxEdge,
    marginRight: boxEdge,
    marginLeftPercent: z.number().min(0).max(40),
    marginRightPercent: z.number().min(0).max(40),
    paddingTop: spacing,
    paddingBottom: spacing,
    paddingLeft: boxEdge,
    paddingRight: boxEdge,
    borderTop: borderSideSchema,
    borderRight: borderSideSchema,
    borderBottom: borderSideSchema,
    borderLeft: borderSideSchema,
    borderRadius: z.number().min(0).max(24),
    listStyleType: z.enum([
      "none",
      "disc",
      "circle",
      "square",
      "decimal",
      "lower-alpha",
      "upper-alpha",
      "lower-roman",
      "upper-roman",
      "cjk-ideographic",
    ]),
    breakBefore: z.enum(["auto", "avoid", "page", "column"]),
    breakAfter: z.enum(["auto", "avoid", "page", "column"]),
    breakInside: z.enum(["auto", "avoid"]),
    writingMode: z.enum(["horizontal-tb", "vertical-rl"]),
    textOrientation: z.enum(["mixed", "upright", "sideways"]),
    ruby: z.enum(["over", "under"]),
    whiteSpace: z.enum(["normal", "pre-wrap", "pre-line", "pre"]),
    emphasis: z.enum(["none", "dot", "circle", "sesame"]),
    headingLevel: z.number().int().min(1).max(6),
    listDepth: z.number().int().min(0).max(8),
    listOrdinal: z.number().int().min(0).max(10000),
    tableRow: z.number().int().min(0).max(10000),
    tableCol: z.number().int().min(0).max(128),
    tableHeader: z.boolean(),
    semanticRole: publisherSemanticRoleSchema,
  })
  .partial();
export type PublisherStyle = z.infer<typeof publisherStyleSchema>;

const faceWeight = z.union([
  z.number().int().min(1).max(1000),
  z
    .string()
    .regex(/^(?:[1-9]\d{0,2}|1000)(?: (?:[1-9]\d{0,2}|1000))?$/)
    .refine((value) => {
      const [lo, hi] = value.split(" ").map(Number);
      return hi === undefined || lo! <= hi;
    }),
]);

export const publisherFontDescriptorSchema = z
  .strictObject({
    weight: faceWeight,
    style: z.enum(["normal", "italic", "oblique"]),
    stretch: z.string(),
    unicodeRange: z.string(),
    variationAxes: z.string(),
  })
  .partial();
export type PublisherFontDescriptor = z.infer<typeof publisherFontDescriptorSchema>;

/**
 * @example
 * ```ts
 * const fontRefs = Array.from({ length: 128 }, (_, i) => "f" + i);
 * const manifest = { version: 2, fontRefs, styles: { body: { fontRef: "f127" } } };
 * const fontDescriptors = { f127: { weight: "300 700", style: "italic" } };
 * assert.ok(publisherStyleManifestSchema.safeParse({ ...manifest, fontDescriptors }).success);
 * assert.ok(!publisherStyleManifestSchema.safeParse({ ...manifest, fontRefs: [] }).success);
 * fontRefs.push("f128");
 * assert.ok(!publisherStyleManifestSchema.safeParse(manifest).success);
 * ```
 */
export const publisherStyleManifestSchema = z
  .strictObject({
    version: z.union([z.literal(1), z.literal(2)]),
    fontRefs: z.array(fontRef).max(128),
    fontDescriptors: z.record(fontRef, publisherFontDescriptorSchema).optional(),
    styles: z.record(id, publisherStyleSchema),
  })
  .refine(
    ({ fontRefs, fontDescriptors, styles }) =>
      Object.keys(styles).length <= 4096 &&
      Object.keys(fontDescriptors ?? {}).every((ref) => fontRefs.includes(ref)) &&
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
const canvas = z.strictObject({ width: coord.min(64), height: coord.min(64) });

export const publisherFlowGroupKindSchema = z.enum([
  "quote",
  "epigraph",
  "letter",
  "verse",
  "figure",
  "table",
  "list",
  "title_page",
  "copyright",
  "toc",
  "box",
  "callout",
  "aside",
  "index",
  "notes",
]);
export type PublisherFlowGroupKind = z.infer<typeof publisherFlowGroupKindSchema>;

export const publisherFlowGroupSchema = z
  .strictObject({
    id,
    kind: publisherFlowGroupKindSchema,
    start: offset,
    endExclusive: offset,
    parentId: id.optional(),
    styleId: id.optional(),
    ordered: z.boolean().optional(),
  })
  .refine((g) => g.start < g.endExclusive && g.endExclusive <= 65536);
export type PublisherFlowGroup = z.infer<typeof publisherFlowGroupSchema>;

const paragraph = z.strictObject({
  styleId: id.nullish(),
  role: publisherSemanticRoleSchema.optional(),
  headingLevel: z.number().int().min(1).max(6).optional(),
  groupId: id.optional(),
  runs: z
    .array(
      z.strictObject({
        start: offset,
        end: offset,
        styleId: id,
        semantic: z
          .enum(["em", "i", "cite", "dfn", "strong", "small", "code", "strike", "sup", "sub"])
          .optional(),
      }),
    )
    .max(2048)
    .optional(),
  breaks: z.array(offset).max(32768).optional(),
  box: box.optional(),
});
export const publisherChapterSchema = z
  .strictObject({
    manifest: publisherStyleManifestSchema,
    fonts: z.record(fontRef, z.string().max(160)),
    layout: z.strictObject({
      presentation: z.enum(["reflowable", "fixed", "fixed_fallback"]).optional(),
      documentRole: z
        .enum([
          "body",
          "toc",
          "title_page",
          "copyright",
          "epigraph",
          "notes",
          "index",
          "frontmatter",
          "backmatter",
        ])
        .optional(),
      paragraphs: z.record(z.string().regex(/^\d{1,5}$/), paragraph),
      groups: z.array(publisherFlowGroupSchema).max(4096).optional(),
      canvas: canvas.nullish(),
      // Position each container once. Its half-open paragraph range stays in flow.
      fixedFlow: z
        .strictObject({
          canvas,
          containers: z
            .array(
              z
                .strictObject({ start: offset, endExclusive: offset, box })
                .refine((v) => v.start < v.endExclusive && v.endExclusive <= 65536),
            )
            .max(65536)
            .refine((groups) =>
              groups.every((g, i) => g.start === (groups[i - 1]?.endExclusive ?? 0)),
            ),
        })
        .optional(),
    }),
  })
  .refine(({ fonts, manifest }) =>
    Object.keys(fonts).every((ref) => manifest.fontRefs.includes(ref)),
  );
export type PublisherChapter = z.infer<typeof publisherChapterSchema>;

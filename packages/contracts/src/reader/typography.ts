import { z } from "zod";

// [minimum, maximum, step, default]. Round in hundredths before storing decimals.
export const typographyScales = {
  size: [12, 48, 0.5, 18],
  weight: [300, 700, 50, 400],
  lineHeight: [1, 3, 0.05, 1.85],
  paragraphBefore: [0, 2, 0.05, 0],
  paragraphAfter: [0, 3, 0.05, 0.9],
  letterSpacing: [-0.05, 0.3, 0.01, 0],
  wordSpacing: [0, 1, 0.05, 0],
  firstLineIndent: [0, 4, 0.25, 2],
  left: [0, 160, 1, 26],
  right: [0, 160, 1, 26],
  top: [0, 120, 1, 32],
  bottom: [0, 120, 1, 30],
  maxLineWidth: [20, 60, 1, 39],
  columnGap: [16, 120, 2, 56],
} as const;
function scale(key: keyof typeof typographyScales) {
  const [min, max, step] = typographyScales[key];
  const tick = Math.round(step * 100);
  return z
    .number()
    .min(min)
    .max(max)
    .transform((n) => (Math.round((n * 100 + 1e-8) / tick) * tick) / 100);
}
const font = z.strictObject({
  family: z
    .enum(["default", "genryumin", "fangsong", "wenkai", "system_sans", "system_serif"])
    .or(z.string().regex(/^[a-fA-F0-9]{32}$/)),
  size: scale("size"),
  weight: scale("weight"),
  publisherMode: z.enum(["preserve", "body", "uniform"]),
});
const paragraph = z.strictObject({
  // 2.08 was the v1 loose preset. Keep the exact value until the reader adjusts it.
  lineHeight: z.literal(2.08).or(scale("lineHeight")),
  paragraphBefore: scale("paragraphBefore"),
  paragraphAfter: scale("paragraphAfter"),
  letterSpacing: scale("letterSpacing"),
  wordSpacing: scale("wordSpacing"),
  firstLineIndent: scale("firstLineIndent"),
  textAlign: z.enum(["publisher", "left", "justify", "center", "right"]),
});
const margins = z.strictObject({
  left: scale("left"),
  right: scale("right"),
  top: scale("top"),
  bottom: scale("bottom"),
});
const layout = z.strictObject({
  margins,
  maxLineWidth: scale("maxLineWidth").or(z.enum(["auto", "unlimited"])),
  columnGap: scale("columnGap"),
  columns: z.enum(["auto", "single", "double"]),
  writingDirection: z.enum(["horizontal", "vertical-rl", "publisher"]),
});
const navigation = z.strictObject({
  turnMode: z.enum(["cover", "slide", "none", "scroll"]),
  motionSpeed: z.enum(["standard", "fast", "slow"]),
});
const version = z.literal(2);
export const readerTypographyV2Schema = z.strictObject({
  version,
  font,
  paragraph,
  layout,
  navigation,
});
export type ReaderTypographyV2 = z.infer<typeof readerTypographyV2Schema>;
export type ReaderColumns = ReaderTypographyV2["layout"]["columns"];
export const typographyOverrideSchema = z.strictObject({
  version,
  font: font.partial().optional(),
  paragraph: paragraph.partial().optional(),
  layout: layout.partial().extend({ margins: margins.partial().optional() }).optional(),
  navigation: navigation.partial().optional(),
});
export type TypographyOverride = z.infer<typeof typographyOverrideSchema>;

/** The numeric V2 defaults seed editors. Absent vertical overrides follow the device. */
export function projectReaderMargins(
  value: ReaderTypographyV2,
  ...sources: (TypographyOverride | undefined)[]
) {
  const margins: NonNullable<NonNullable<TypographyOverride["layout"]>["margins"]> = {
    ...value.layout.margins,
  };
  for (const edge of ["top", "bottom"] as const) {
    if (!sources.some((source) => source?.layout?.margins?.[edge] !== undefined))
      delete margins[edge];
  }
  return margins;
}
export const DEFAULT_READER_TYPOGRAPHY_V2: ReaderTypographyV2 = {
  version: 2,
  font: {
    family: "default",
    size: typographyScales.size[3],
    weight: typographyScales.weight[3],
    publisherMode: "preserve",
  },
  paragraph: {
    lineHeight: typographyScales.lineHeight[3],
    paragraphBefore: typographyScales.paragraphBefore[3],
    paragraphAfter: typographyScales.paragraphAfter[3],
    letterSpacing: typographyScales.letterSpacing[3],
    wordSpacing: typographyScales.wordSpacing[3],
    firstLineIndent: typographyScales.firstLineIndent[3],
    textAlign: "publisher",
  },
  layout: {
    margins: {
      left: typographyScales.left[3],
      right: typographyScales.right[3],
      top: typographyScales.top[3],
      bottom: typographyScales.bottom[3],
    },
    maxLineWidth: typographyScales.maxLineWidth[3],
    columnGap: typographyScales.columnGap[3],
    columns: "auto",
    writingDirection: "horizontal",
  },
  navigation: { turnMode: "slide", motionSpeed: "standard" },
};

export function mergeTypographyOverrides(
  base: TypographyOverride,
  patch: TypographyOverride,
): TypographyOverride {
  const next = typographyOverrideSchema.parse(base);
  const edits = typographyOverrideSchema.parse(patch);
  if (edits.font) next.font = { ...next.font, ...edits.font };
  if (edits.paragraph) next.paragraph = { ...next.paragraph, ...edits.paragraph };
  if (edits.navigation) next.navigation = { ...next.navigation, ...edits.navigation };
  if (edits.layout) {
    const sides = { ...next.layout?.margins, ...edits.layout.margins };
    next.layout = { ...next.layout, ...edits.layout };
    if (edits.layout.margins) next.layout.margins = sides;
  }
  return next;
}
export function mergeReaderTypography(base: ReaderTypographyV2, patch: TypographyOverride) {
  return readerTypographyV2Schema.parse(mergeTypographyOverrides(base, patch));
}

export type TypographyField =
  | keyof typeof typographyScales
  | "family"
  | "publisherMode"
  | "textAlign"
  | "columns"
  | "writingDirection"
  | "turnMode"
  | "motionSpeed";
export function isTypographyField(key: unknown): key is TypographyField {
  return (
    typeof key === "string" &&
    (Object.hasOwn(typographyScales, key) ||
      [
        "family",
        "publisherMode",
        "textAlign",
        "columns",
        "writingDirection",
        "turnMode",
        "motionSpeed",
      ].includes(key))
  );
}
export function resetTypographyField(value: TypographyOverride, field: TypographyField) {
  const result = typographyOverrideSchema.parse(value);
  for (const section of [
    result.font,
    result.paragraph,
    result.layout,
    result.layout?.margins,
    result.navigation,
  ]) {
    if (section) Reflect.deleteProperty(section, field);
  }
  if (result.layout?.margins && !Object.keys(result.layout.margins).length)
    delete result.layout.margins;
  for (const key of ["font", "paragraph", "layout", "navigation"] as const)
    if (result[key] && !Object.keys(result[key]).length) delete result[key];
  return result;
}
/** Book-only envelope. Missing enabled means a legacy opt-in. Null resets both rows. */
export interface BookTypographySwitch {
  readonly enabled?: boolean;
}
export function activeBookTypography<T extends BookTypographySwitch>(stored: T | null): T | null {
  return stored?.enabled === false ? null : stored;
}

export interface ReaderTypographyV1 {
  fontKey?: string;
  fontSizePx?: number;
  usePublisherStyles?: boolean;
  lineHeight?: number;
  marginPreset?: "compact" | "standard" | "wide";
  twoColumnDesktop?: boolean;
  writingDirection?: "horizontal" | "vertical-rl";
  pageTurnMode?: ReaderTypographyV2["navigation"]["turnMode"];
}
export function migrateReaderTypographyV1(old: ReaderTypographyV1): ReaderTypographyV2 {
  const value = readerTypographyV2Schema.parse(DEFAULT_READER_TYPOGRAPHY_V2);
  const family = font.shape.family.safeParse(old.fontKey);
  if (family.success) value.font.family = family.data;
  if (old.fontSizePx !== undefined) value.font.size = old.fontSizePx;
  if (old.usePublisherStyles !== undefined)
    value.font.publisherMode = old.usePublisherStyles ? "preserve" : "uniform";
  if (old.lineHeight !== undefined) value.paragraph.lineHeight = old.lineHeight;
  if (old.marginPreset)
    value.layout.margins.left = value.layout.margins.right = {
      compact: 18,
      standard: 26,
      wide: 40,
    }[old.marginPreset];
  if (old.twoColumnDesktop !== undefined)
    value.layout.columns = old.twoColumnDesktop ? "double" : "single";
  if (old.writingDirection) value.layout.writingDirection = old.writingDirection;
  if (old.pageTurnMode) value.navigation.turnMode = old.pageTurnMode;
  return readerTypographyV2Schema.parse(value);
}

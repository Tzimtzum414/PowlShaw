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
const customFontId = /^[a-fA-F0-9]{32}$/;
export function isCustomFontId(family: string | undefined): boolean {
  return typeof family === "string" && customFontId.test(family);
}

const font = z.strictObject({
  family: z
    .enum([
      "default",
      "genryumin",
      "fangsong",
      "wenkai",
      "sans",
      "rounded",
      "system_sans",
      "system_serif",
    ])
    .or(z.string().regex(customFontId)),
  size: scale("size"),
  weight: scale("weight"),
  visualScale: z
    .number()
    .min(0.7)
    .max(1.5)
    .transform((n) => Math.round(n * 100) / 100)
    .optional(),
  publisherMode: z.enum(["preserve", "smart", "body", "uniform"]),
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
    publisherMode: "smart",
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

export type EffectivePublisherMode = "preserve" | "smart" | "uniform";

export const PUBLISHER_MODE_OPTIONS = [
  {
    value: "smart",
    label: "智能排版",
    description: "正文使用所选字体，自动优化引文、标题、诗歌和题词。",
  },
  {
    value: "preserve",
    label: "原文排版（保留原书样式）",
    description: "优先使用原书字体、版式和装饰。",
  },
  {
    value: "uniform",
    label: "强制统一排版",
    description: "统一字体、颜色和基础字号，保留文体结构与标题层级。",
  },
] as const satisfies readonly {
  value: EffectivePublisherMode;
  label: string;
  description: string;
}[];

/** Normalize legacy `body` mode to `smart` when rendering or presenting modes. */
export function normalizePublisherMode(
  mode: ReaderTypographyV2["font"]["publisherMode"] | undefined,
): EffectivePublisherMode {
  if (mode === "preserve" || mode === "uniform") return mode;
  return "smart";
}

/**
 * Screen/hardware-dependent fields stay local per device (phone / tablet / desktop)
 * so resizing desktop fonts or margins never disrupts mobile reading.
 */
export const DEVICE_LOCAL_TYPOGRAPHY_FIELDS: readonly TypographyField[] = [
  "size",
  "left",
  "right",
  "top",
  "bottom",
  "maxLineWidth",
  "columnGap",
  "columns",
  "turnMode",
  "motionSpeed",
] as const;

/**
 * Reading-habit & content-level fields sync across devices via BYOS.
 * Note: local 32-hex device font keys are omitted from cloud sync by default unless
 * matched via portable family preferences on the client.
 */
export const SYNCABLE_TYPOGRAPHY_FIELDS: readonly TypographyField[] = [
  "family",
  "weight",
  "visualScale",
  "publisherMode",
  "lineHeight",
  "paragraphBefore",
  "paragraphAfter",
  "letterSpacing",
  "wordSpacing",
  "firstLineIndent",
  "textAlign",
  "writingDirection",
] as const;

/**
 * @example
 * ```ts
 * const font = { family: "a".repeat(32), size: 20, visualScale: 1.126 };
 * const edits = { version: 2 as const, font };
 * assert.deepEqual(pickSyncableTypographyOverride(edits), {
 *   version: 2, font: { visualScale: 1.13 },
 * });
 * assert.deepEqual(pickDeviceLocalTypographyOverride(edits).font, { family: font.family, size: 20 });
 * ```
 */
export function pickSyncableTypographyOverride(value: TypographyOverride): TypographyOverride {
  const parsed = typographyOverrideSchema.parse(value);
  const out: TypographyOverride = { version: 2 };
  if (parsed.font) {
    const f: NonNullable<TypographyOverride["font"]> = {};
    if (parsed.font.family !== undefined && !isCustomFontId(parsed.font.family)) {
      f.family = parsed.font.family;
    }
    if (parsed.font.weight !== undefined) f.weight = parsed.font.weight;
    if (parsed.font.visualScale !== undefined) f.visualScale = parsed.font.visualScale;
    if (parsed.font.publisherMode !== undefined) f.publisherMode = parsed.font.publisherMode;
    if (Object.keys(f).length > 0) out.font = f;
  }
  if (parsed.paragraph && Object.keys(parsed.paragraph).length > 0) {
    out.paragraph = { ...parsed.paragraph };
  }
  if (parsed.layout?.writingDirection !== undefined) {
    out.layout = { writingDirection: parsed.layout.writingDirection };
  }
  return out;
}

export function pickDeviceLocalTypographyOverride(value: TypographyOverride): TypographyOverride {
  const parsed = typographyOverrideSchema.parse(value);
  const out: TypographyOverride = { version: 2 };
  if (parsed.font) {
    const f: NonNullable<TypographyOverride["font"]> = {};
    if (parsed.font.size !== undefined) f.size = parsed.font.size;
    if (parsed.font.family !== undefined && isCustomFontId(parsed.font.family)) {
      f.family = parsed.font.family;
    }
    if (Object.keys(f).length > 0) out.font = f;
  }
  if (parsed.layout) {
    const l: NonNullable<TypographyOverride["layout"]> = {};
    if (parsed.layout.margins && Object.keys(parsed.layout.margins).length > 0) {
      l.margins = { ...parsed.layout.margins };
    }
    if (parsed.layout.maxLineWidth !== undefined) l.maxLineWidth = parsed.layout.maxLineWidth;
    if (parsed.layout.columnGap !== undefined) l.columnGap = parsed.layout.columnGap;
    if (parsed.layout.columns !== undefined) l.columns = parsed.layout.columns;
    if (Object.keys(l).length > 0) out.layout = l;
  }
  if (parsed.navigation && Object.keys(parsed.navigation).length > 0) {
    out.navigation = { ...parsed.navigation };
  }
  return out;
}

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
  | keyof ReaderTypographyV2["font"]
  | keyof ReaderTypographyV2["paragraph"]
  | Exclude<keyof ReaderTypographyV2["layout"], "margins">
  | keyof ReaderTypographyV2["layout"]["margins"]
  | keyof ReaderTypographyV2["navigation"];

const sections = ["font", "paragraph", "layout", "navigation"] as const;

// Optional fields may be absent from both the defaults and the current settings.
function fieldSection(field: string) {
  if (field === "margins") return;
  if (Object.hasOwn(margins.shape, field)) return "margins";
  return sections.find((key) => Object.hasOwn(readerTypographyV2Schema.shape[key].shape, field));
}

export function isTypographyField(key: unknown): key is TypographyField {
  return typeof key === "string" && fieldSection(key) !== undefined;
}

/**
 * @example
 * ```ts
 * const defaults = DEFAULT_READER_TYPOGRAPHY_V2;
 * assert.equal(fieldValue(defaults, "visualScale"), 1);
 * assert.ok(!Object.hasOwn(defaults.font, "visualScale"));
 * const patch = fieldPatch("visualScale", 0.7);
 * assert.equal(fieldValue(mergeReaderTypography(defaults, patch), "visualScale"), 0.7);
 * assert.deepEqual(resetTypographyField(patch, "visualScale"), { version: 2 });
 * assert.throws(() => fieldPatch("visualScale", 1.501));
 * ```
 */
export function fieldPatch(field: TypographyField, value: unknown): TypographyOverride {
  const section = fieldSection(field);
  if (!section) throw new Error("未知排版参数");
  const patch = { [field]: value };
  return typographyOverrideSchema.parse(
    section === "margins"
      ? { version: 2, layout: { margins: patch } }
      : { version: 2, [section]: patch },
  );
}

export function fieldValue(value: ReaderTypographyV2, field: TypographyField): number | string {
  const section = fieldSection(field);
  if (!section) throw new Error("未知排版参数");
  const fields: Partial<Record<TypographyField, number | string | undefined>> =
    section === "margins" ? value.layout.margins : value[section];
  const current = fields[field];
  if (current !== undefined) return current;
  if (field === "visualScale") return 1;
  throw new Error("未知排版参数");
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
  for (const key of sections)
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
    value.font.publisherMode = old.usePublisherStyles ? "preserve" : "smart";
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

import {
  activeBookTypography,
  normalizePublisherMode,
  resetTypographyField,
  typographyScales,
  DEFAULT_READER_TYPOGRAPHY_V2,
  mergeReaderTypography,
  projectReaderMargins,
  mergeTypographyOverrides,
  migrateReaderTypographyV1,
  type ReaderTypographyV2,
  type TypographyField,
  type TypographyOverride,
} from "@powlshaw/contracts";
import type { BookTypographyOverride, ReaderTypographyPrefs } from "../ports/types";

type Prefs = ReaderTypographyPrefs;
export const marginWidths = { compact: 18, standard: 26, wide: 40 };

export function normalizeTypographyOverride(fields: TypographyOverride): TypographyOverride {
  const mode = fields.font?.publisherMode;
  return mode === undefined
    ? fields
    : {
        ...fields,
        font: { ...fields.font, publisherMode: normalizePublisherMode(mode) },
      };
}

export function resetReaderTypography(
  prefs: Prefs,
  fields: readonly TypographyField[],
): Partial<Prefs> {
  const typographyV2 = fields.reduce(resetTypographyField, prefs.typographyV2 ?? { version: 2 });
  const defaults = DEFAULT_READER_TYPOGRAPHY_V2;
  // Clear the v1 mirrors as well. Otherwise migration would restore the deleted edits.
  return {
    typographyV2,
    ...(fields.includes("family") && { fontKey: defaults.font.family }),
    ...(fields.includes("publisherMode") && { usePublisherStyles: false }),
    ...(fields.includes("size") && { fontSizePx: defaults.font.size }),
    ...(fields.includes("lineHeight") && { lineHeight: defaults.paragraph.lineHeight }),
    ...((fields.includes("left") || fields.includes("right")) && { marginPreset: "standard" }),
    ...(fields.includes("columns") && { twoColumnDesktop: true }),
    ...(fields.includes("writingDirection") && { writingDirection: "horizontal" }),
    ...(fields.includes("turnMode") && { pageTurnMode: defaults.navigation.turnMode }),
  };
}

export function typographyValue(p: Prefs) {
  const migrated = migrateReaderTypographyV1(p);
  return mergeReaderTypography(
    migrated,
    normalizeTypographyOverride(p.typographyV2 ?? { version: 2 }),
  );
}

const deviceTypographyStorageKey = "ps_v3_device_typography_v1";

/**
 * Persist screen-dependent typography fields (size, margins, line width, columns, turn mode)
 * strictly per device so desktop adjustments never blow up mobile screens via BYOS sync.
 */
export function loadDeviceTypographyOverride(): TypographyOverride {
  try {
    const raw = localStorage.getItem(deviceTypographyStorageKey);
    if (!raw) return { version: 2 };
    const parsed = JSON.parse(raw) as TypographyOverride;
    return parsed?.version === 2 ? normalizeTypographyOverride(parsed) : { version: 2 };
  } catch {
    return { version: 2 };
  }
}

export function saveDeviceTypographyOverride(override: TypographyOverride) {
  try {
    localStorage.setItem(
      deviceTypographyStorageKey,
      JSON.stringify(normalizeTypographyOverride(override)),
    );
  } catch {
    /* ignore quota/private errors */
  }
}

export function bookFields(b: BookTypographyOverride): TypographyOverride {
  const legacy: TypographyOverride = { version: 2 };
  if (b.fontFamily) legacy.font = { family: b.fontFamily };
  if (b.usePublisherStyles !== undefined)
    legacy.font = {
      ...legacy.font,
      publisherMode: b.usePublisherStyles ? "preserve" : "smart",
    };
  if (b.fontSizePx !== undefined) legacy.font = { ...legacy.font, size: b.fontSizePx };
  if (b.lineHeight !== undefined) legacy.paragraph = { lineHeight: b.lineHeight };
  if (b.marginLevel) {
    const width = marginWidths[b.marginLevel];
    legacy.layout = { margins: { left: width, right: width } };
  }
  if (b.layoutMode) legacy.layout = { ...legacy.layout, writingDirection: b.layoutMode };
  if (b.spreadColumns)
    legacy.layout = { ...legacy.layout, columns: b.spreadColumns === 2 ? "double" : "single" };
  if (b.pageTurnAnimation) legacy.navigation = { turnMode: b.pageTurnAnimation };
  return normalizeTypographyOverride(
    mergeTypographyOverrides(legacy, b.typographyV2 ?? { version: 2 }),
  );
}

export function projectTypography(
  p: Prefs,
  v: ReaderTypographyV2,
  book?: TypographyOverride,
): Prefs {
  return {
    ...p,
    typographyV2: {
      ...v,
      layout: { ...v.layout, margins: projectReaderMargins(v, p.typographyV2, book) },
    },
    fontKey: v.font.family,
    usePublisherStyles: normalizePublisherMode(v.font.publisherMode) === "preserve",
    fontSizePx: v.font.size,
    lineHeight: v.paragraph.lineHeight,
    writingDirection: v.layout.writingDirection === "vertical-rl" ? "vertical-rl" : "horizontal",
    twoColumnDesktop: v.layout.columns !== "single",
    pageTurnMode: v.navigation.turnMode,
  };
}
export function resolveTypography(global: Prefs, book?: BookTypographyOverride | null) {
  book = activeBookTypography(book ?? null);
  const v = typographyValue(global);
  const edits = book ? bookFields(book) : undefined;
  return projectTypography(
    book
      ? {
          ...global,
          marginPreset: book.marginLevel ?? global.marginPreset,
          usePublisherStyles: book.usePublisherStyles ?? global.usePublisherStyles,
        }
      : global,
    edits ? mergeReaderTypography(v, edits) : v,
    edits,
  );
}

// Legacy mirrors stay within the old readers' whitelist. V2 owns the precise values.
export function legacySize(n: number) {
  return Math.max(13, Math.min(28, Math.round(n)));
}
export function fieldPatch(field: TypographyField, value: unknown): TypographyOverride {
  const defaults = DEFAULT_READER_TYPOGRAPHY_V2;
  if (Object.hasOwn(defaults.layout.margins, field))
    return { version: 2, layout: { margins: { [field]: value } } };
  for (const key of ["font", "paragraph", "navigation", "layout"] as const)
    if (Object.hasOwn(defaults[key], field)) return { version: 2, [key]: { [field]: value } };
  throw new Error("未知排版参数");
}
export function fieldValue(v: ReaderTypographyV2, field: TypographyField) {
  for (const group of [v.font, v.paragraph, v.layout, v.layout.margins, v.navigation])
    if (Object.hasOwn(group, field)) return group[field as keyof typeof group] as number | string;
  throw new Error("未知排版参数");
}

export function typographyVars(prefs: Prefs) {
  const { font, paragraph: p, layout: l, navigation: n } = typographyValue(prefs);
  const { left, right } = l.margins;
  const { top, bottom } = prefs.typographyV2?.layout?.margins ?? {};
  const width = l.maxLineWidth;
  return {
    "--type-weight": font.weight,
    "--type-leading": p.lineHeight,
    "--type-before": p.paragraphBefore + "em",
    "--type-after": p.paragraphAfter + "em",
    "--type-letter": p.letterSpacing + "em",
    "--type-word": p.wordSpacing + "em",
    "--type-indent": p.firstLineIndent + "em",
    "--type-align": p.textAlign === "publisher" ? "start" : p.textAlign,
    "--type-width":
      width === "auto" ? "clamp(30em, 39em, 680px)" : width === "unlimited" ? "100%" : width + "em",
    "--type-left": left + "px",
    "--type-right": right + "px",
    ...(top !== undefined && { "--type-top": top + "px" }),
    ...(bottom !== undefined && { "--type-bottom": bottom + "px" }),
    "--type-speed": { fast: 0.65, standard: 1, slow: 1.55 }[n.motionSpeed],
  };
}

export function delayedSave() {
  let timer: number | undefined;
  let save: (() => void) | undefined;
  function flush() {
    window.clearTimeout(timer);
    const pending = save;
    save = undefined;
    pending?.();
  }
  return {
    flush,
    schedule(next: () => void) {
      window.clearTimeout(timer);
      save = next;
      timer = window.setTimeout(flush, 300);
    },
    listen() {
      const events = ["pagehide", "pointerup", "pointercancel", "blur", "ps-typography-flush"];
      for (const type of events) window.addEventListener(type, flush);
      document.addEventListener("visibilitychange", flush);
      return () => {
        for (const type of events) window.removeEventListener(type, flush);
        document.removeEventListener("visibilitychange", flush);
        flush();
      };
    },
  };
}

export function storedTypography(input: Prefs): Prefs {
  // Keep sparse fields for the publisher cascade. Project legacy mirrors only.
  return {
    ...resolveTypography(input),
    typographyV2: normalizeTypographyOverride(input.typographyV2 ?? { version: 2 }),
  };
}
export function publisherEdits(global: Prefs, stored?: BookTypographyOverride | null) {
  const active = activeBookTypography(stored ?? null);
  const edits = global.typographyV2 ?? { version: 2 as const };
  const legacy: TypographyOverride = { version: 2 };
  if (global.fontSizePx !== typographyScales.size[3]) legacy.font = { size: global.fontSizePx };
  if (global.lineHeight !== typographyScales.lineHeight[3])
    legacy.paragraph = { lineHeight: global.lineHeight };
  if (global.writingDirection === "vertical-rl")
    legacy.layout = { writingDirection: "vertical-rl" };
  const fields = normalizeTypographyOverride(mergeTypographyOverrides(legacy, edits));
  return active ? mergeTypographyOverrides(fields, bookFields(active)) : fields;
}
export function quickMargins(
  margins: ReaderTypographyV2["layout"]["margins"],
  left: number,
  linked: boolean,
) {
  return {
    left,
    right: linked ? left : Math.max(0, Math.min(160, margins.right + left - margins.left)),
  };
}

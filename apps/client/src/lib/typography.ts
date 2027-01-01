/// <reference types="vitest/importMeta" />
import {
  activeBookTypography,
  normalizePublisherMode,
  pickDeviceLocalTypographyOverride,
  pickSyncableTypographyOverride,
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

// The contract schema now accepts visualScale directly, so client overrides are
// wire-compatible with TypographyOverride.
export type ClientTypographyOverride = TypographyOverride;
export type ClientTypographyField = TypographyField | "visualScale";
export type ClientBookTypography = BookTypographyOverride & {
  readonly typographyV2?: ClientTypographyOverride;
};
type Prefs = ReaderTypographyPrefs & { typographyV2?: ClientTypographyOverride };
export const marginWidths = { compact: 18, standard: 26, wide: 40 };

function contractFields(value: ClientTypographyOverride): TypographyOverride {
  return value;
}

function withScale<T extends TypographyOverride>(
  value: T,
  scale?: number,
): T & ClientTypographyOverride {
  return (
    scale !== undefined && Number.isFinite(scale) && scale > 0
      ? { ...value, font: { ...value.font, visualScale: scale } }
      : value
  ) as T & ClientTypographyOverride;
}

export function mergeClientTypography(
  base: ClientTypographyOverride,
  patch: ClientTypographyOverride,
): ClientTypographyOverride {
  return withScale(
    mergeTypographyOverrides(contractFields(base), contractFields(patch)),
    patch.font?.visualScale ?? base.font?.visualScale,
  );
}

export function resetClientTypographyFields(
  value: ClientTypographyOverride,
  fields: readonly ClientTypographyField[],
): ClientTypographyOverride {
  let next = contractFields(value);
  for (const field of fields)
    if (field !== "visualScale") next = resetTypographyField(next, field);
  return withScale(next, fields.includes("visualScale") ? undefined : value.font?.visualScale);
}

export function normalizeTypographyOverride(
  fields: ClientTypographyOverride,
): ClientTypographyOverride {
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
  fields: readonly ClientTypographyField[],
): Partial<Prefs> {
  const typographyV2 = resetClientTypographyFields(prefs.typographyV2 ?? { version: 2 }, fields);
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

export function typographyValue(p: Prefs, book?: ClientTypographyOverride) {
  const global: ClientTypographyOverride = p.typographyV2 ?? { version: 2 };
  const fields = normalizeTypographyOverride(book ? mergeClientTypography(global, book) : global);
  return withScale(
    mergeReaderTypography(migrateReaderTypographyV1(p), contractFields(fields)),
    fields.font?.visualScale,
  );
}

export function syncableTypographyOverride(value: ClientTypographyOverride): TypographyOverride {
  return normalizeTypographyOverride(pickSyncableTypographyOverride(contractFields(value)));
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
    return pickDeviceLocalTypographyOverride(parsed);
  } catch {
    return { version: 2 };
  }
}

export function saveDeviceTypographyOverride(override: ClientTypographyOverride) {
  try {
    localStorage.setItem(
      deviceTypographyStorageKey,
      JSON.stringify(pickDeviceLocalTypographyOverride(contractFields(override))),
    );
  } catch {
    /* ignore quota/private errors */
  }
}

export function bookFields(b: ClientBookTypography): ClientTypographyOverride {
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
    mergeClientTypography(legacy, b.typographyV2 ?? { version: 2 }),
  );
}

export function publisherModeIsolation(
  mode: ReaderTypographyV2["font"]["publisherMode"] | undefined,
) {
  return normalizePublisherMode(mode) === "preserve";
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
    usePublisherStyles: publisherModeIsolation(v.font.publisherMode),
    fontSizePx: v.font.size,
    lineHeight: v.paragraph.lineHeight,
    writingDirection: v.layout.writingDirection === "vertical-rl" ? "vertical-rl" : "horizontal",
    twoColumnDesktop: v.layout.columns !== "single",
    pageTurnMode: v.navigation.turnMode,
  };
}
export function resolveTypography(global: Prefs, book?: ClientBookTypography | null): Prefs {
  book = activeBookTypography(book ?? null);
  const edits = book ? bookFields(book) : undefined;
  const projected = projectTypography(
    book?.marginLevel ? { ...global, marginPreset: book.marginLevel } : global,
    typographyValue(global, edits),
    edits,
  );
  if (!projected.usePublisherStyles) return projected;
  // ReaderCanvas takes its base zoom from fontSizePx. Keep user faces, weight
  // and optical correction out of the rendered fallback, even for legacy books.
  return {
    ...projected,
    fontKey: DEFAULT_READER_TYPOGRAPHY_V2.font.family,
    typographyV2: { ...projected.typographyV2, version: 2, font: { publisherMode: "preserve" } },
  };
}

// Legacy mirrors stay within the old readers' whitelist. V2 owns the precise values.
export function legacySize(n: number) {
  return Math.max(13, Math.min(28, Math.round(n)));
}
export function fieldPatch(field: ClientTypographyField, value: unknown): ClientTypographyOverride {
  if (field === "visualScale") {
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0)
      throw new Error("字体视觉比例无效");
    return { version: 2, font: { visualScale: value } };
  }
  if (field === "publisherMode" && value === "body") value = "smart";
  const defaults = DEFAULT_READER_TYPOGRAPHY_V2;
  if (Object.hasOwn(defaults.layout.margins, field))
    return { version: 2, layout: { margins: { [field]: value } } };
  for (const key of ["font", "paragraph", "navigation", "layout"] as const)
    if (Object.hasOwn(defaults[key], field)) return { version: 2, [key]: { [field]: value } };
  throw new Error("未知排版参数");
}
export function fieldValue(
  v: ReaderTypographyV2 & ClientTypographyOverride,
  field: ClientTypographyField,
) {
  if (field === "visualScale") return v.font.visualScale ?? 1;
  if (field === "publisherMode") return normalizePublisherMode(v.font.publisherMode);
  for (const group of [v.font, v.paragraph, v.layout, v.layout.margins, v.navigation])
    if (Object.hasOwn(group, field)) return group[field as keyof typeof group] as number | string;
  throw new Error("未知排版参数");
}

export function typographyVars(prefs: Prefs, visualScale?: number) {
  const { font, paragraph: p, layout: l, navigation: n } = typographyValue(prefs);
  const preserve = publisherModeIsolation(font.publisherMode);
  const scale = visualScale ?? font.visualScale ?? 1;
  const { left, right } = l.margins;
  const { top, bottom } = prefs.typographyV2?.layout?.margins ?? {};
  const width = l.maxLineWidth;
  return {
    "--type-weight": preserve ? "inherit" : font.weight,
    "--type-visual-scale": !preserve && Number.isFinite(scale) && scale > 0 ? scale : 1,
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
    ...projectTypography(input, typographyValue(input)),
    typographyV2: normalizeTypographyOverride(input.typographyV2 ?? { version: 2 }),
  };
}
export function effectivePublisherEdits(
  global: Prefs,
  stored?: ClientBookTypography | null,
): TypographyOverride {
  const active = activeBookTypography(stored ?? null);
  const edits = global.typographyV2 ?? { version: 2 as const };
  const legacy: TypographyOverride = { version: 2 };
  if (global.fontSizePx !== typographyScales.size[3]) legacy.font = { size: global.fontSizePx };
  if (global.lineHeight !== typographyScales.lineHeight[3])
    legacy.paragraph = { lineHeight: global.lineHeight };
  if (global.writingDirection === "vertical-rl")
    legacy.layout = { writingDirection: "vertical-rl" };
  const fields = mergeTypographyOverrides(legacy, contractFields(edits));
  const result = normalizeTypographyOverride(
    active ? mergeTypographyOverrides(fields, contractFields(bookFields(active))) : fields,
  );
  const mode = result.font?.publisherMode ?? (global.usePublisherStyles ? "preserve" : "smart");
  if (publisherModeIsolation(mode)) {
    // publisherCss checks for absence, including for "default" and 400. Size
    // belongs to the canvas only so relative publisher sizes can still cascade.
    if (result.font?.publisherMode) result.font = { publisherMode: "preserve" };
    else delete result.font;
  }
  return result;
}
export const publisherEdits = effectivePublisherEdits;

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

if (import.meta.vitest) {
  const { it, expect } = import.meta.vitest;
  const global = {
    fontKey: "wenkai",
    fontSizePx: 22,
    lineHeight: 1.85,
    usePublisherStyles: false,
    typographyV2: { version: 2, font: { family: "wenkai", weight: 600, size: 22 } },
  } as Prefs;

  it("keeps book zoom and leaves font selection and relative sizes to the publisher", () => {
    const book = {
      typographyV2: {
        version: 2,
        font: { publisherMode: "preserve", family: "default", size: 23.5, weight: 400 },
        paragraph: { letterSpacing: 0.02 },
      },
    } as const;
    const prefs = resolveTypography(global, book);
    expect(prefs.fontSizePx).toBe(23.5);
    expect(prefs.typographyV2?.font).toEqual({ publisherMode: "preserve" });
    expect(publisherEdits(global, book)).toEqual({
      version: 2,
      font: { publisherMode: "preserve" },
      paragraph: { letterSpacing: 0.02 },
    });
    const disabled = publisherEdits(global, { ...book, enabled: false });
    expect(disabled.font).toEqual(global.typographyV2?.font);
  });

  it("restores saved choices after legacy preserve, uniform and body mode changes", () => {
    const saved = storedTypography({ ...global, usePublisherStyles: true });
    expect(publisherEdits(saved).font).toBeUndefined();
    expect(saved.fontKey).toBe("wenkai");
    for (const mode of ["uniform", "body"] as const) {
      const book = { typographyV2: fieldPatch("publisherMode", mode) };
      expect(resolveTypography(saved, book).fontKey).toBe("wenkai");
      expect(publisherEdits(saved, book).font).toEqual({
        ...global.typographyV2?.font,
        publisherMode: mode === "body" ? "smart" : mode,
      });
    }
  });

  it("resets just the optical correction and syncs visualScale while excluding device geometry", () => {
    const fields = mergeClientTypography(fieldPatch("visualScale", 1.08), {
      version: 2,
      font: { size: 24, weight: 500 },
      layout: { margins: { top: 0 }, columns: "double", maxLineWidth: 42, columnGap: 48 },
      navigation: { turnMode: "scroll", motionSpeed: "slow" },
    });
    const prefs = { ...global, typographyV2: fields };
    expect(fieldValue(typographyValue(prefs), "visualScale")).toBe(1.08);
    expect(typographyVars(prefs)["--type-visual-scale"]).toBe(1.08);
    const reset = { ...prefs, ...resetReaderTypography(prefs, ["visualScale"]) };
    expect(typographyVars(reset)["--type-visual-scale"]).toBe(1);
    expect(reset.typographyV2.font).toEqual({ size: 24, weight: 500 });
    expect(syncableTypographyOverride(fields)).toEqual({
      version: 2,
      font: { weight: 500, visualScale: 1.08 },
    });
  });
}

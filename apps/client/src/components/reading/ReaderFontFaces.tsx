import {
  canonicalFamilyName,
  extractExplicitVariant,
  fontWeightCode,
  formatFontVariantLabel,
  hasCjkText,
  isItalicFace,
  listSavedLocalFamilies,
  selectedLocalFont,
  weightOf,
} from "../../lib/local-fonts";
import {
  READING_FONT_PRESETS,
  type ReadingFontPreset,
  type ReadingFontVariant,
} from "../../lib/v3-tokens";
import type { CustomReadingFont } from "../../ports/types";

const fontString = (s: string) => JSON.stringify(s).replaceAll("<", "\\3c ");

function inferredCustomWeight(f: CustomReadingFont): number {
  const explicit =
    extractExplicitVariant(f.fileName) ??
    extractExplicitVariant(f.name) ??
    extractExplicitVariant(f.family);
  if (f.weight && Number.isInteger(f.weight)) {
    const rounded = Math.max(100, Math.min(900, Math.round(f.weight / 50) * 50));
    if (rounded === 400 && explicit && explicit.weight !== 400) return explicit.weight;
    return rounded;
  }
  return (
    explicit?.weight ?? weightOf({ fullName: `${f.name} ${f.fileName}`, style: f.style ?? "" })
  );
}

function customIdentity(f: CustomReadingFont): { label: string; subtitle?: string } {
  if (f.familyGroup?.trim()) {
    const label = canonicalFamilyName(f.familyGroup);
    const subtitle =
      f.originalFamily?.trim() && f.originalFamily.trim() !== label
        ? f.originalFamily.trim()
        : undefined;
    return subtitle ? { label, subtitle } : { label };
  }
  const fileLabel = canonicalFamilyName(f.name || f.fileName);
  const otCanonical = canonicalFamilyName(f.family);
  if (hasCjkText(fileLabel)) {
    const subtitle =
      otCanonical &&
      !hasCjkText(otCanonical) &&
      otCanonical !== fileLabel &&
      !otCanonical.startsWith("PowlShawCustom_")
        ? otCanonical
        : undefined;
    return subtitle ? { label: fileLabel, subtitle } : { label: fileLabel };
  }
  if (hasCjkText(otCanonical)) return { label: otCanonical };
  return {
    label: otCanonical && !otCanonical.startsWith("PowlShawCustom_") ? otCanonical : fileLabel,
  };
}

function customVariantDescriptor(
  f: CustomReadingFont,
  weight: number,
): { code: string; label: string } {
  const italic = isItalicFace({
    ...(typeof f.italic === "boolean" ? { italic: f.italic } : {}),
    style: f.style ?? "",
    fullName: `${f.name} ${f.fileName}`,
  });
  if (f.variantCode && f.variantLabel) {
    return { code: f.variantCode, label: f.variantLabel };
  }
  const explicit =
    extractExplicitVariant(f.fileName) ??
    extractExplicitVariant(f.name) ??
    extractExplicitVariant(f.family);
  const code = explicit?.code ?? fontWeightCode(weight);
  return { code, label: formatFontVariantLabel(weight, code, italic) };
}

export function fontVariantsOf(font: ReadingFontPreset): readonly ReadingFontVariant[] | null {
  if (font.variants && font.variants.length >= 2) return font.variants;
  const unique = [...new Set(font.weights ?? [])].sort((a, b) => a - b);
  if (unique.length < 2) return null;
  return unique.map((weight) => ({
    key: `${font.key}:${weight}`,
    fontKey: font.key,
    weight,
    code: fontWeightCode(weight),
    label: formatFontVariantLabel(weight),
    cssFamily: font.cssFamily,
  }));
}

/**
 * Group imported custom font files by their typographic family so Regular/Medium/Bold
 * files appear as ONE font family entry with an inline variant selector, while every
 * physical file remains independently selectable even when two files share OS/2 weight 400.
 */
function groupCustomFonts(custom: readonly CustomReadingFont[]): {
  presets: ReadingFontPreset[];
  groupFamilyById: Map<string, string>;
  multiFileIds: Set<string>;
} {
  const byGroup = new Map<
    string,
    { label: string; subtitle?: string; files: CustomReadingFont[] }
  >();
  for (const font of custom) {
    const identity = customIdentity(font);
    const key = identity.label.toLowerCase();
    const bucket = byGroup.get(key) ?? {
      label: identity.label,
      ...(identity.subtitle ? { subtitle: identity.subtitle } : {}),
      files: [],
    };
    if (!bucket.subtitle && identity.subtitle) bucket.subtitle = identity.subtitle;
    bucket.files.push(font);
    byGroup.set(key, bucket);
  }
  const presets: ReadingFontPreset[] = [];
  const groupFamilyById = new Map<string, string>();
  const multiFileIds = new Set<string>();
  for (const { label, subtitle, files } of byGroup.values()) {
    const sorted = [...files].sort(
      (a, b) =>
        inferredCustomWeight(a) - inferredCustomWeight(b) ||
        a.fileName.localeCompare(b.fileName, "zh"),
    );
    const primary = sorted.find((f) => inferredCustomWeight(f) === 400) ?? sorted[0]!;
    const variableFile = sorted.find((f) => f.isVariable && f.weightMin && f.weightMax);
    const weights = [...new Set(sorted.map(inferredCustomWeight))].sort((a, b) => a - b);

    if (sorted.length === 1) {
      const only = sorted[0]!;
      const onlyCss = only.cssFamily?.trim() || only.family;
      presets.push({
        key: only.id,
        label,
        ...(subtitle ? { subtitle } : {}),
        cssFamily: `${fontString(onlyCss)}, var(--font-body-serif)`,
        sample: "",
        opticalScale: 1,
        source: "custom",
        weights: weights.length ? weights : [400],
        fileIds: [only.id],
        ...(variableFile
          ? {
              isVariable: true,
              weightMin: variableFile.weightMin,
              weightMax: variableFile.weightMax,
            }
          : {}),
      });
      continue;
    }

    const sharedGroupFamily = `PowlShawGroup_${primary.id}`;
    for (const file of sorted) {
      groupFamilyById.set(file.id, sharedGroupFamily);
      multiFileIds.add(file.id);
    }

    const labelCounts = new Map<string, number>();
    const variants: ReadingFontVariant[] = sorted.map((file) => {
      const w = inferredCustomWeight(file);
      const desc = customVariantDescriptor(file, w);
      const seen = (labelCounts.get(desc.label) ?? 0) + 1;
      labelCounts.set(desc.label, seen);
      const uniqueLabel = seen > 1 ? `${desc.label} (${seen})` : desc.label;
      const ownCss = file.cssFamily?.trim() || `PowlShawCustom_${file.id}`;
      return {
        key: `${file.id}:${w}`,
        fontKey: file.id,
        weight: w,
        code: desc.code,
        label: uniqueLabel,
        cssFamily: `${fontString(ownCss)}, ${fontString(sharedGroupFamily)}, var(--font-body-serif)`,
        fileId: file.id,
      };
    });

    const primaryOwn = primary.cssFamily?.trim() || `PowlShawCustom_${primary.id}`;
    presets.push({
      key: primary.id,
      label,
      ...(subtitle ? { subtitle } : {}),
      cssFamily: `${fontString(primaryOwn)}, ${fontString(sharedGroupFamily)}, var(--font-body-serif)`,
      sample: "",
      opticalScale: 1,
      source: "custom",
      weights: weights.length ? weights : [400],
      variants,
      fileIds: sorted.map((f) => f.id),
      ...(variableFile
        ? { isVariable: true, weightMin: variableFile.weightMin, weightMax: variableFile.weightMax }
        : {}),
    });
  }
  return { presets, groupFamilyById, multiFileIds };
}

export function readingFonts(
  custom: readonly CustomReadingFont[] = [],
  key?: string,
): readonly ReadingFontPreset[] {
  const savedLocal = listSavedLocalFamilies();
  const seenLocalKeys = new Set<string>();
  const localPresets: ReadingFontPreset[] = [];

  for (const rec of savedLocal) {
    seenLocalKeys.add(rec.key);
    const cssFamily = `"PSLocal_${rec.key}", var(--font-body-serif)`;
    const weights = rec.weights.length ? rec.weights : [400];
    localPresets.push({
      key: rec.key,
      label: rec.family,
      source: "system",
      sample: "",
      opticalScale: 1,
      cssFamily,
      weights,
      ...(rec.isVariable ? { isVariable: true } : {}),
      ...(rec.weightMin ? { weightMin: rec.weightMin } : {}),
      ...(rec.weightMax ? { weightMax: rec.weightMax } : {}),
      ...(rec.stretches ? { stretches: rec.stretches } : {}),
    });
  }

  if (key && !seenLocalKeys.has(key)) {
    const selected = selectedLocalFont(key);
    if (selected) localPresets.unshift(selected.font);
  }

  const { presets: customPresets } = groupCustomFonts(custom);
  return [...READING_FONT_PRESETS, ...localPresets, ...customPresets];
}

function formatStretch(stretch: string | number | undefined): string {
  if (typeof stretch === "number" && Number.isFinite(stretch) && stretch > 0) {
    return `${stretch}%`;
  }
  if (typeof stretch === "string" && stretch.trim()) return stretch.trim();
  return "";
}

function cssFontStyle(f: CustomReadingFont): "normal" | "italic" {
  if (typeof f.italic === "boolean") return f.italic ? "italic" : "normal";
  if (f.style === "italic" || f.style === "oblique") return "italic";
  return isItalicFace({ style: f.style ?? "", fullName: `${f.name} ${f.fileName}` })
    ? "italic"
    : "normal";
}

export function ReaderFontFaces({ fonts }: { fonts: readonly CustomReadingFont[] }) {
  const { groupFamilyById, multiFileIds } = groupCustomFonts(fonts);
  const rules: string[] = [];
  const emittedGroupSlots = new Set<string>();

  for (const f of fonts) {
    const weight = inferredCustomWeight(f);
    const weightDecl =
      f.isVariable && f.weightMin && f.weightMax ? `${f.weightMin} ${f.weightMax}` : String(weight);
    const styleDecl = cssFontStyle(f);
    const stretch = formatStretch(f.stretch);
    const stretchDecl = stretch ? `;font-stretch:${stretch}` : "";
    const srcDecl = `src:url(${fontString(f.url)})`;

    if (!multiFileIds.has(f.id)) {
      const singleCss = f.cssFamily?.trim() || f.family;
      rules.push(
        `@font-face{font-family:${fontString(singleCss)};${srcDecl};font-weight:${weightDecl};font-style:${styleDecl}${stretchDecl};font-display:swap}`,
      );
      continue;
    }

    const ownCss = f.cssFamily?.trim() || `PowlShawCustom_${f.id}`;
    const groupCss = groupFamilyById.get(f.id);

    // 1. Per-file face so two same-weight files (e.g. R & M both OS/2 400) never collide.
    rules.push(
      `@font-face{font-family:${fontString(ownCss)};${srcDecl};font-weight:100 900;font-style:${styleDecl}${stretchDecl};font-display:swap}`,
    );

    // 2. Shared family face with true weight slot for headings / bold emphasis fallback.
    if (groupCss) {
      const slotKey = `${groupCss}|${weightDecl}|${styleDecl}|${stretch}`;
      if (!emittedGroupSlots.has(slotKey)) {
        emittedGroupSlots.add(slotKey);
        rules.push(
          `@font-face{font-family:${fontString(groupCss)};${srcDecl};font-weight:${weightDecl};font-style:${styleDecl}${stretchDecl};font-display:swap}`,
        );
      }
    }
  }

  return <style>{rules.join("\n")}</style>;
}

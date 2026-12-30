import {
  familyKeySync,
  familyRecordToPreset,
  fontWeightCode,
  formatFontVariantLabel,
  groupCustomFonts,
  listSavedLocalFamilies,
  selectedLocalFont,
} from "../../lib/local-fonts";
import {
  READING_FONT_PRESETS,
  type ReadingFontPreset,
  type ReadingFontVariant,
} from "../../lib/v3-tokens";
import type { CustomReadingFont } from "../../ports/types";

const fontString = (s: string) => JSON.stringify(s).replaceAll("<", "\\3c ");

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

function formatStretch(stretch: string | number | undefined): string {
  if (typeof stretch === "number" && Number.isFinite(stretch) && stretch > 0) return `${stretch}%`;
  return typeof stretch === "string" ? stretch.trim() : "";
}

// One descriptor per physical file. Aliases are lookup keys only, never CSS
// registrations. The shared fallback name survives a change of primary file.
function customCatalog(custom: readonly CustomReadingFont[]) {
  return groupCustomFonts(custom).map(({ label, subtitle, primary, faces }) => {
    const group = `PowlShawGroup_${familyKeySync(label)}`;
    const multi = faces.length > 1;
    const labels = new Map<string, number>();
    const entries = faces.map(({ file, code, weight, label: variantLabel, italic, width }) => {
      const byId = multi || /^[a-f0-9]{32}$/.test(file.id);
      const own = byId ? `PowlShawCustom_${file.id}` : file.cssFamily?.trim() || file.family;
      const cssFamily = [
        fontString(own),
        ...(byId ? [fontString(group)] : []),
        "var(--font-body-serif)",
      ].join(", ");
      const variable = file.isVariable && file.weightMin && file.weightMax;
      const range = variable ? `${file.weightMin} ${file.weightMax}` : String(weight);
      const stretch =
        formatStretch(file.stretch) ||
        (width === "窄体" ? "condensed" : width === "宽体" ? "expanded" : "");
      const style = italic ? "italic" : "normal";
      const descriptors = `font-weight:${range};font-style:${style}${stretch ? ";font-stretch:" + stretch : ""}`;
      const seen = (labels.get(variantLabel) ?? 0) + 1;
      labels.set(variantLabel, seen);
      const resource = {
        cssFamily,
        url: file.url,
        faceIndex: file.faceIndex ?? 0,
        aliasIds: file.aliasIds ?? [],
        descriptors,
        ...(variable
          ? { isVariable: true, weightMin: file.weightMin, weightMax: file.weightMax }
          : {}),
      };
      const variant = {
        ...resource,
        key: `${file.id}:${weight}`,
        fontKey: file.id,
        fileId: file.id,
        weight,
        code,
        label: seen > 1 ? `${variantLabel} (${seen})` : variantLabel,
      };
      return {
        own,
        resource,
        variant,
        slot: [range, style, stretch === "100%" ? "normal" : stretch || "normal"].join("|"),
      };
    });
    const preset = {
      ...entries[faces.indexOf(primary)]!.resource,
      key: primary.file.id,
      label,
      ...(subtitle ? { subtitle } : {}),
      sample: "",
      opticalScale: 1,
      source: "custom" as const,
      weights: [...new Set(faces.map((face) => face.weight))],
      variants: entries.map((entry) => entry.variant),
      fileIds: entries.map((entry) => entry.variant.fileId),
    };
    return { preset, entries, group };
  });
}

export function readingFonts(
  custom: readonly CustomReadingFont[] = [],
  key?: string,
): readonly ReadingFontPreset[] {
  const localPresets = listSavedLocalFamilies().map(familyRecordToPreset);
  if (
    key &&
    !localPresets.some(
      (font) => font.key === key || font.variants?.some((variant) => variant.fontKey === key),
    )
  ) {
    const selected = selectedLocalFont(key);
    if (selected) localPresets.unshift(selected.font);
  }
  return [
    ...READING_FONT_PRESETS,
    ...localPresets,
    ...customCatalog(custom).map(({ preset }) => preset),
  ];
}

export function ReaderFontFaces({ fonts }: { fonts: readonly CustomReadingFont[] }) {
  const rules: string[] = [];
  for (const { group, entries } of customCatalog(fonts)) {
    const slots = new Set<string>();
    for (const { own, resource, slot } of entries) {
      const rule = (family: string) =>
        `@font-face{font-family:${fontString(family)};src:url(${fontString(resource.url)});${resource.descriptors};font-display:swap}`;
      rules.push(rule(own));
      if (entries.length > 1 && !slots.has(slot)) {
        slots.add(slot);
        rules.push(rule(group));
      }
    }
  }
  return <style>{rules.join("\n")}</style>;
}

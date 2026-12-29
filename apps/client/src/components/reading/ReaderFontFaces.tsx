import {
  canonicalFamilyName,
  listSavedLocalFamilies,
  selectedLocalFont,
  weightOf,
} from "../../lib/local-fonts";
import { READING_FONT_PRESETS, type ReadingFontPreset } from "../../lib/v3-tokens";
import type { CustomReadingFont } from "../../ports/types";

const fontString = (s: string) => JSON.stringify(s).replaceAll("<", "\\3c ");

function inferredCustomWeight(f: CustomReadingFont): number {
  if (f.weight && Number.isInteger(f.weight)) return f.weight;
  return weightOf({ fullName: `${f.name} ${f.fileName}`, style: f.style ?? "" });
}

function customGroupLabel(f: CustomReadingFont): string {
  return canonicalFamilyName(f.familyGroup?.trim() || f.name);
}

/**
 * Group imported custom font files by their typographic family so Regular/Medium/Bold
 * files appear as ONE font family entry with real selectable weights instead of clutter.
 */
function groupCustomFonts(custom: readonly CustomReadingFont[]): {
  presets: ReadingFontPreset[];
  cssFamilyById: Map<string, string>;
} {
  const byGroup = new Map<string, CustomReadingFont[]>();
  for (const font of custom) {
    const label = customGroupLabel(font);
    const list = byGroup.get(label) ?? [];
    list.push(font);
    byGroup.set(label, list);
  }
  const presets: ReadingFontPreset[] = [];
  const cssFamilyById = new Map<string, string>();
  for (const [label, files] of byGroup) {
    const sorted = [...files].sort((a, b) => inferredCustomWeight(a) - inferredCustomWeight(b));
    const primary = sorted.find((f) => inferredCustomWeight(f) === 400) ?? sorted[0]!;
    const sharedCssFamily = primary.family;
    for (const file of sorted) cssFamilyById.set(file.id, sharedCssFamily);
    const variableFile = sorted.find((f) => f.isVariable && f.weightMin && f.weightMax);
    const weights = [...new Set(sorted.map(inferredCustomWeight))].sort((a, b) => a - b);
    presets.push({
      key: primary.id,
      label,
      cssFamily: `${fontString(sharedCssFamily)}, var(--font-body-serif)`,
      sample: "",
      opticalScale: 1,
      source: "custom",
      weights: weights.length ? weights : [400],
      ...(variableFile
        ? { isVariable: true, weightMin: variableFile.weightMin, weightMax: variableFile.weightMax }
        : {}),
    });
  }
  return { presets, cssFamilyById };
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
    localPresets.push({
      key: rec.key,
      label: rec.family,
      source: "system",
      sample: "",
      opticalScale: 1,
      cssFamily: `"PSLocal_${rec.key}", var(--font-body-serif)`,
      weights: rec.weights.length ? rec.weights : [400],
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

export function ReaderFontFaces({ fonts }: { fonts: readonly CustomReadingFont[] }) {
  const { cssFamilyById } = groupCustomFonts(fonts);
  return (
    <style>
      {fonts
        .map((f) => {
          const cssFamily = cssFamilyById.get(f.id) ?? f.cssFamily ?? f.family;
          const weightDecl =
            f.isVariable && f.weightMin && f.weightMax
              ? `${f.weightMin} ${f.weightMax}`
              : String(inferredCustomWeight(f));
          const styleDecl = f.style ?? "normal";
          const stretch = formatStretch(f.stretch);
          const stretchDecl = stretch ? `;font-stretch:${stretch}` : "";
          return `@font-face{font-family:${fontString(cssFamily)};src:url(${fontString(f.url)});font-weight:${weightDecl};font-style:${styleDecl}${stretchDecl};font-display:swap}`;
        })
        .join("\n")}
    </style>
  );
}

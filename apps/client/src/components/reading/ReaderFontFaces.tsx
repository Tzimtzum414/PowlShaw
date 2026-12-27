import { selectedLocalFont } from "../../lib/local-fonts";
import { READING_FONT_PRESETS, type ReadingFontPreset } from "../../lib/v3-tokens";
import type { CustomReadingFont } from "../../ports/types";
const fontString = (s: string) => JSON.stringify(s).replaceAll("<", "\\3c ");
export function readingFonts(
  custom: readonly CustomReadingFont[] = [],
  key?: string,
): readonly ReadingFontPreset[] {
  const selected = key && selectedLocalFont(key);
  return [
    ...READING_FONT_PRESETS,
    ...(selected ? [selected.font] : []),
    ...custom.map((f) => ({
      key: f.id,
      label: f.name,
      cssFamily: `${fontString(f.family)}, var(--font-body-serif)`,
      sample: "",
      opticalScale: 1,
      source: "custom" as const,
    })),
  ];
}
export function ReaderFontFaces({ fonts }: { fonts: readonly CustomReadingFont[] }) {
  return (
    <style>
      {fonts
        .map(
          (f) =>
            `@font-face{font-family:${fontString(f.family)};src:url(${fontString(f.url)});font-weight:300 700;font-display:swap}`,
        )
        .join("\n")}
    </style>
  );
}

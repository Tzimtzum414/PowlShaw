import type { ReaderTypographyPrefs } from "@/ports/types";

type Spacing = Pick<ReaderTypographyPrefs, "lineHeight" | "paragraphGap" | "marginPx">;

/** 三档都同时设好行距、段距（字）、边距（px），行间空白在字高的 0.7 到 1 倍之间。 */
export const SPACING_PRESETS: readonly (Spacing & { readonly label: string })[] = [
  { label: "紧凑", lineHeight: 1.7, paragraphGap: 0.5, marginPx: 20 },
  { label: "标准", lineHeight: 1.85, paragraphGap: 0.9, marginPx: 26 },
  { label: "宽松", lineHeight: 2, paragraphGap: 1.2, marginPx: 34 },
];
export const SPACING_RANGE = {
  lineHeight: { min: 1.5, max: 2.2, step: 0.01 },
  paragraphGap: { min: 0, max: 1.6, step: 0.05 },
  marginPx: { min: 12, max: 48, step: 1 },
} as const;

const LEGACY_MARGIN = { compact: 18, standard: 26, wide: 40 } as const;
/** 没单独调过边距时，沿用旧版存下的档位。 */
export function marginOf(prefs: Pick<ReaderTypographyPrefs, "marginPx" | "marginPreset">) {
  return prefs.marginPx || LEGACY_MARGIN[prefs.marginPreset];
}

export function matchingPreset(prefs: ReaderTypographyPrefs) {
  return SPACING_PRESETS.find(
    (preset) =>
      Math.abs(preset.lineHeight - prefs.lineHeight) < 0.001 &&
      Math.abs(preset.paragraphGap - prefs.paragraphGap) < 0.001 &&
      preset.marginPx === marginOf(prefs),
  );
}

/** 只在拖动时吸附，键盘与辅助设备每次都能按原生步长调节。 */
export function sliderValue(field: keyof Spacing, value: number, dragging: boolean) {
  if (!dragging) return value;
  const { min, max } = SPACING_RANGE[field];
  const near = SPACING_PRESETS.find(
    (preset) => Math.abs(preset[field] - value) <= (max - min) * 0.018,
  );
  return near ? near[field] : value;
}

/**
 * 一行的高度（px）。行越长，视线换行时越容易串行，所以宽屏自动放开一点，窄行收一点。
 * 西文字母矮、行间本来就空，同一档要比中文收四分之一字。
 * 按字号而不是字体的实际大小算，换字体时行距不会跟着跳；取整到物理像素，每行等高。
 */
export function linePitch(
  lineHeight: number,
  fontSizePx: number,
  { chars, cjk, dpr = 1 }: { chars: number; cjk: boolean; dpr?: number },
) {
  const shift = Math.min(0.1, Math.max(-0.05, (chars - 19) * 0.005));
  const ratio = Math.max(cjk ? 1.45 : 1.35, lineHeight + shift - (cjk ? 0 : 0.25));
  return Math.round(fontSizePx * ratio * dpr) / dpr;
}

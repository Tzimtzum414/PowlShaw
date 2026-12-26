import type { ReaderTypographyPrefs } from "@/ports/types";

export const LINE_HEIGHTS = [1.45, 1.55, 1.65, 1.75, 1.85, 1.95, 2.08, 2.2, 2.35] as const;
/** 段间空白，单位为字。 */
export const PARAGRAPH_GAPS = [0, 0.3, 0.6, 0.9, 1.2, 1.5, 1.8] as const;
export const MARGIN_PX: Readonly<Record<ReaderTypographyPrefs["marginPreset"], number>> = {
  narrowest: 12,
  compact: 18,
  snug: 22,
  standard: 26,
  roomy: 33,
  wide: 40,
  widest: 52,
};
export const MARGIN_LEVELS = Object.keys(MARGIN_PX) as ReaderTypographyPrefs["marginPreset"][];

/** 从当前值往上或往下取最近的一档；旧版存下的中间值也能接着调。到头时返回 undefined。 */
export function stepValue(steps: readonly number[], current: number, direction: 1 | -1) {
  return direction > 0
    ? steps.find((value) => value > current + 1e-6)
    : steps.findLast((value) => value < current - 1e-6);
}

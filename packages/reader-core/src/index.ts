export * from "./excerpt.ts";
export * from "./text-anchor.ts";
export * from "./highlight-sweepline.ts";
export * from "./bubble-clustering.ts";
export * from "./selection-dock-geometry.ts";
export * from "./progress.ts";
export {
  utf16ToCodePoint,
  codePointToUtf16,
  isGraphemeRange,
  isGraphemeBoundary,
  snapGraphemeEnd,
  snapGraphemeStart,
  createTextLocator,
  layoutComicPages,
  spreadHeight,
  dotsOverlap,
  clusterAnnotationDots,
  JumpHistory,
  paperIndex,
  opticalFontSize,
  solveExtraDim,
  changeTheme,
  deriveEffectiveTheme,
  type ComicLayoutOptions,
  type ComicLocator,
  type ComicPlacement,
  type TextLocator,
  type JumpStep,
  type PaperIndex,
  type MarkColor,
  type NightPaper,
} from "@powlshaw/contracts";
export { markSwatches } from "./local-marks.ts";
export { attachLocalMarks } from "./browser-marks.ts";

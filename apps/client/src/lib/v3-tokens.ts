/// <reference types="vite/client" />

import { preinit } from "react-dom";
import {
  deriveEffectiveTheme as deriveContractEffectiveTheme,
  fnv1a32Utf8,
  opticalFontSize,
  paperIndex,
  solveExtraDim,
  type ExtraDim,
  type MarkColor,
  type PaperIndex,
} from "@powlshaw/contracts";

export { fnv1a32Utf8, opticalFontSize };
export type { ExtraDim, MarkColor, PaperIndex };

export type InterfacePaper = "washi" | "porcelain" | "dawn" | "gallery";
export type DayReadingPaper = "default" | "warm" | "sage" | "mist" | "sepia";
export type NightReadingPaper = "default" | "warm" | "sage" | "indigo" | "obsidian";
export type ThemePreference = "system" | "light" | "dark";
export type ExtraDimLevel = ExtraDim;
export type HighlightColor = MarkColor;
export type HighlightStyle = "fill" | "line" | "wave";
export type PageTurnMode = "cover" | "slide" | "none" | "scroll";
export type WritingDirection = "horizontal" | "vertical-rl";

export interface InterfacePaperSpec {
  readonly key: InterfacePaper;
  readonly dayLabel: string;
  readonly nightLabel: string;
  readonly day: {
    readonly page: string;
    readonly sheet: string;
    readonly whisper: string;
    readonly ink: string;
  };
  readonly night: {
    readonly page: string;
    readonly sheet: string;
    readonly whisper: string;
    readonly ink: string;
  };
}

export const INTERFACE_PAPERS: readonly InterfacePaperSpec[] = [
  {
    key: "washi",
    dayLabel: "暖白",
    nightLabel: "暖灰",
    day: { page: "#f5f2ec", sheet: "#fdfcf8", whisper: "#f1ede5", ink: "#1e1c19" },
    night: { page: "#1c1915", sheet: "#26221e", whisper: "#2c2924", ink: "#efece7" },
  },
  {
    key: "porcelain",
    dayLabel: "浅米",
    nightLabel: "深灰",
    day: { page: "#f6efe3", sheet: "#fef9f2", whisper: "#f2eadd", ink: "#1f1c17" },
    night: { page: "#161616", sheet: "#202020", whisper: "#272727", ink: "#ecebeb" },
  },
  {
    key: "dawn",
    dayLabel: "冷白",
    nightLabel: "冷灰",
    day: { page: "#ecf4f7", sheet: "#f9fcfe", whisper: "#e5eff3", ink: "#191d1f" },
    night: { page: "#12181e", sheet: "#1a2229", whisper: "#212a31", ink: "#e8eff3" },
  },
  {
    key: "gallery",
    dayLabel: "纯白",
    nightLabel: "纯黑",
    day: { page: "#f6f6f6", sheet: "#ffffff", whisper: "#eeeeee", ink: "#1a1a1a" },
    night: { page: "#0b0b0c", sheet: "#17171a", whisper: "#232328", ink: "#eeeff0" },
  },
];

export const SHELL_SURFACE_RAILS: Readonly<{
  readonly day: Readonly<Record<InterfacePaper, string>>;
  readonly night: Readonly<Record<InterfacePaper, string>>;
}> = {
  day: {
    washi: "#f2efe8",
    porcelain: "#f4ece0",
    dawn: "#e9f1f5",
    gallery: "#f2f2f2",
  },
  night: {
    washi: "#151310",
    porcelain: "#111111",
    dawn: "#0c1217",
    gallery: "#080809",
  },
};

export interface ReadingPaperSpec {
  readonly key: DayReadingPaper | NightReadingPaper;
  readonly label: string;
  readonly sheet: string;
  readonly whisper: string;
  readonly ink1: string;
  readonly ink2: string;
  readonly ink3: string;
  readonly borderControl: string;
  readonly redDisplay: string;
  readonly redText: string;
  readonly salonText: string;
  readonly yellowMark: string;
}

export const DAY_READING_PAPERS: readonly ReadingPaperSpec[] = [
  {
    key: "default",
    label: "纯白",
    sheet: "#ffffff",
    whisper: "#f2f1ee",
    ink1: "#211f1d",
    ink2: "#54524f",
    ink3: "#686663",
    borderControl: "#84827f",
    redDisplay: "#b2342c",
    redText: "#9e2a22",
    salonText: "#2b665b",
    yellowMark: "#8c6200",
  },
  {
    key: "warm",
    label: "米白",
    sheet: "#fbf7ef",
    whisper: "#f3ede2",
    ink1: "#201c17",
    ink2: "#56504a",
    ink3: "#69645e",
    borderControl: "#858079",
    redDisplay: "#ad322a",
    redText: "#992820",
    salonText: "#275e54",
    yellowMark: "#8c6200",
  },
  {
    key: "sage",
    label: "浅绿",
    sheet: "#eff9f1",
    whisper: "#e3f1e6",
    ink1: "#181e19",
    ink2: "#4b534d",
    ink3: "#5f6760",
    borderControl: "#7a837c",
    redDisplay: "#ad322a",
    redText: "#992820",
    salonText: "#255b51",
    yellowMark: "#8c6200",
  },
  {
    key: "mist",
    label: "浅灰",
    sheet: "#f3f4f5",
    whisper: "#e9ebec",
    ink1: "#191a1b",
    ink2: "#4d5050",
    ink3: "#616364",
    borderControl: "#7d7f80",
    redDisplay: "#ad322a",
    redText: "#992820",
    salonText: "#255b51",
    yellowMark: "#8c6200",
  },
  {
    key: "sepia",
    label: "暖黄",
    sheet: "#faf1e2",
    whisper: "#f3e8d6",
    ink1: "#1e1710",
    ink2: "#554d44",
    ink3: "#6a6158",
    borderControl: "#857c73",
    redDisplay: "#a82f27",
    redText: "#94251e",
    salonText: "#24574e",
    yellowMark: "#8c6200",
  },
];

export const NIGHT_READING_PAPERS: readonly ReadingPaperSpec[] = [
  {
    key: "default",
    label: "深灰",
    sheet: "#222324",
    whisper: "#2a2b2c",
    ink1: "#efeeeb",
    ink2: "#bfbebb",
    ink3: "#a4a3a0",
    borderControl: "#7c7b78",
    redDisplay: "#d56e64",
    redText: "#f4a9a0",
    salonText: "#88c9bc",
    yellowMark: "#ddb052",
  },
  {
    key: "warm",
    label: "暖黑",
    sheet: "#27231e",
    whisper: "#302b25",
    ink1: "#f4efe9",
    ink2: "#c3bfb9",
    ink3: "#a8a39d",
    borderControl: "#807c76",
    redDisplay: "#d87267",
    redText: "#f5aca3",
    salonText: "#8ccbc0",
    yellowMark: "#ddb052",
  },
  {
    key: "sage",
    label: "墨绿",
    sheet: "#1c2620",
    whisper: "#232e28",
    ink1: "#e9f1eb",
    ink2: "#b9c1bb",
    ink3: "#9fa6a1",
    borderControl: "#777e79",
    redDisplay: "#d56f65",
    redText: "#f4a9a0",
    salonText: "#8acbbf",
    yellowMark: "#ddb052",
  },
  {
    key: "indigo",
    label: "深蓝",
    sheet: "#1b252e",
    whisper: "#222d37",
    ink1: "#e9f1f7",
    ink2: "#b8c0c6",
    ink3: "#9da5aa",
    borderControl: "#767d83",
    redDisplay: "#d56f65",
    redText: "#f4a9a0",
    salonText: "#8acbbf",
    yellowMark: "#ddb052",
  },
  {
    key: "obsidian",
    label: "纯黑",
    sheet: "#0e0e10",
    whisper: "#1b1b1f",
    ink1: "#ebecee",
    ink2: "#abadae",
    ink3: "#939496",
    borderControl: "#6d6e70",
    redDisplay: "#ca6258",
    redText: "#eea096",
    salonText: "#7fc0b3",
    yellowMark: "#ddb052",
  },
];

export interface ReadingFontPreset {
  readonly key: string;
  readonly label: string;
  readonly sample: string;
  readonly opticalScale: number;
  readonly cssFamily: string;
  readonly source: "bundled" | "system" | "custom";
}

// React shares one stylesheet link per URL, including during repeated renders.
// Readers can resolve a saved font before the typography drawer ever mounts.
export function ensureOptionalReadingFontsLoaded() {
  if (typeof document === "undefined") return;
  const href = import.meta.env?.DEV ? "/fonts-optional.css" : "./fonts-optional.css";
  preinit(href, { as: "style" });
}

export const READING_FONT_PRESETS: readonly ReadingFontPreset[] = [
  {
    key: "default",
    label: "思源宋体",
    sample: "微风拂过素纸，行间留白如晨光。",
    opticalScale: 1.0,
    cssFamily: "var(--font-body-serif)",
    source: "bundled",
  },
  {
    key: "genryumin",
    label: "源流明体",
    sample: "微风拂过素纸，行间留白如晨光。",
    opticalScale: 1.02,
    cssFamily:
      '"PS-CJK-Punct-Display", "Newsreader", "GenRyuMin", "Source Han Serif SC", Georgia, serif',
    source: "bundled",
  },
  {
    key: "fangsong",
    label: "朱雀仿宋",
    sample: "微风拂过素纸，行间留白如晨光。",
    opticalScale: 1.05,
    get cssFamily() {
      ensureOptionalReadingFontsLoaded();
      return '"PS-CJK-Punct-Fangsong", "Newsreader", "Zhuque Fangsong", "STFangsong", "FangSong", serif';
    },
    source: "bundled",
  },
  {
    key: "wenkai",
    label: "霞鹜文楷",
    sample: "微风拂过素纸，行间留白如晨光。",
    opticalScale: 1.03,
    get cssFamily() {
      ensureOptionalReadingFontsLoaded();
      return '"PS-CJK-Punct-Wenkai", "LXGW WenKai", "Kaiti SC", "STKaiti", serif';
    },
    source: "bundled",
  },
  {
    key: "system_sans",
    label: "系统黑体",
    sample: "微风拂过素纸，行间留白如晨光。",
    opticalScale: 0.97,
    cssFamily: "var(--font-ui)",
    source: "system",
  },
  {
    key: "system_serif",
    label: "系统宋体",
    sample: "微风拂过素纸，行间留白如晨光。",
    opticalScale: 1.0,
    cssFamily: '"Songti SC", "STSong", "SimSun", "Noto Serif CJK SC", Georgia, serif',
    source: "system",
  },
];

export const HIGHLIGHT_SWATCHES: readonly {
  readonly color: HighlightColor;
  readonly label: string;
  readonly dayHex: string;
  readonly nightHex: string;
}[] = [
  { color: "red", label: "朱砂", dayHex: "#b2342c", nightHex: "#cc6258" },
  { color: "green", label: "青瓷", dayHex: "#2b665b", nightHex: "#82c2b5" },
  { color: "yellow", label: "琥珀", dayHex: "#8c6200", nightHex: "#ddb052" },
  { color: "gray", label: "烟灰", dayHex: "#53504a", nightHex: "#b8b1a5" },
];

export const HIGHLIGHT_STYLES: readonly {
  readonly style: HighlightStyle;
  readonly label: string;
}[] = [
  { style: "fill", label: "底色" },
  { style: "line", label: "直线" },
  { style: "wave", label: "波浪" },
];

export function computePaperIndex(stableIdentity: string): PaperIndex {
  return paperIndex(stableIdentity);
}

export function resolveShellSurfaceHex(paper: InterfacePaper, isDark: boolean): string {
  const spec = INTERFACE_PAPERS.find((item) => item.key === paper) ?? INTERFACE_PAPERS[0]!;
  return isDark ? spec.night.page : spec.day.page;
}

export function resolveRailSurfaceHex(paper: InterfacePaper, isDark: boolean): string {
  return SHELL_SURFACE_RAILS[isDark ? "night" : "day"][paper];
}

const DEFAULT_DAY_PAPER = "default";
const DEFAULT_NIGHT_PAPER = "obsidian";

interface ThemeInput {
  readonly themePreference: ThemePreference;
  readonly systemTheme: "light" | "dark";
  readonly extraDim: ExtraDimLevel;
  readonly isComic?: boolean;
}

function resolveAppearance(
  params: ThemeInput,
  dayPaper: DayReadingPaper = DEFAULT_DAY_PAPER,
  nightPaper: NightReadingPaper = DEFAULT_NIGHT_PAPER,
) {
  return deriveContractEffectiveTheme(
    {
      themePreference: params.themePreference,
      dayPaper,
      nightPaper,
      extraDim: params.extraDim,
      appearanceRevision: 0,
    },
    params.systemTheme,
    params.isComic ? "comic" : "text",
  );
}

export function deriveEffectiveTheme(params: ThemeInput): "light" | "dark" {
  return resolveAppearance(params).theme;
}

interface ReadingPalette extends ReadingPaperSpec {
  readonly theme: "light" | "dark";
  readonly extraDim: ExtraDimLevel;
  readonly greenMark: string;
  readonly grayMark: string;
}

// Only the five built-in night papers and three nonzero levels reach the solver.
const dimmedPalettes = new Map<string, ReadingPalette>();

export function resolveReadingPaperPalette(params: {
  readonly isDark: boolean;
  readonly dayPaper: DayReadingPaper;
  readonly nightPaper: NightReadingPaper;
  readonly extraDim: ExtraDimLevel;
}): ReadingPalette {
  const preferred = params.isDark ? "dark" : "light";
  const { theme, paper, extraDim } = resolveAppearance(
    { themePreference: preferred, systemTheme: preferred, extraDim: params.extraDim },
    params.dayPaper,
    params.nightPaper,
  );
  const papers = theme === "dark" ? NIGHT_READING_PAPERS : DAY_READING_PAPERS;
  const fallback = theme === "dark" ? DEFAULT_NIGHT_PAPER : DEFAULT_DAY_PAPER;
  const base = papers.find((p) => p.key === paper) ?? papers.find((p) => p.key === fallback)!;
  if (extraDim === 0) {
    return { ...base, theme, extraDim, greenMark: base.salonText, grayMark: base.ink2 };
  }

  const key = `${base.key}:${extraDim}`;
  const cached = dimmedPalettes.get(key);
  if (cached) return cached;
  const solved = solveExtraDim(base, extraDim);
  const strokeFor = (c: MarkColor) => solved.states.find((s) => s.color === c)!.stroke;
  // The body constraint (5.2:1 across all solved fills) also leaves room for
  // the lighter whisper surface. The stroke constraint alone is only 3.15:1.
  const salonText = solveExtraDim({ ...base, ink1: base.salonText }, extraDim).body;
  const palette = {
    ...base,
    theme,
    extraDim,
    sheet: solved.sheet,
    whisper: extraDim === 45 ? "#181817" : extraDim === 30 ? "#1c1b19" : base.whisper,
    ink1: solved.body,
    ink2: solved.secondary,
    ink3: solved.muted,
    redDisplay: strokeFor("red"),
    redText: solved.shared,
    salonText,
    greenMark: strokeFor("green"),
    yellowMark: strokeFor("yellow"),
    grayMark: strokeFor("gray"),
  };
  dimmedPalettes.set(key, palette);
  return palette;
}

export function getReadingSurfaceCssVars(palette: ReadingPalette): Record<string, string> {
  const dark = palette.theme === "dark";
  return {
    "--bg-page": palette.sheet,
    "--bg-sheet": palette.sheet,
    "--bg-whisper": palette.whisper,
    "--ink-primary": palette.ink1,
    "--ink-secondary": palette.ink2,
    "--ink-muted": palette.ink3,
    "--border-control": palette.borderControl,
    "--accent-vermilion": palette.redDisplay,
    "--accent-vermilion-ink": palette.redText,
    "--zone-salon-ink": palette.salonText,
    "--ps-mark-red": palette.redDisplay,
    "--ps-mark-green": palette.greenMark,
    "--ps-mark-yellow": palette.yellowMark,
    "--ps-mark-gray": palette.grayMark,
    // Bind all four hues here, even when the shell follows a different OS theme.
    "--ps-fill-red": dark ? palette.redDisplay : "#dc5b4a",
    "--ps-fill-green": dark ? palette.greenMark : "#4fa58f",
    "--ps-fill-yellow": dark ? palette.yellowMark : "#eaa91c",
    "--ps-fill-gray": dark ? palette.grayMark : "#8a8375",
    // solveExtraDim verifies strokes and text on fills up to 14%.
    "--ps-fill-strength": palette.extraDim > 0 ? "14%" : dark ? "24%" : "36%",
  };
}

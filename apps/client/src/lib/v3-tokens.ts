/// <reference types="vite/client" />

import { preinit } from "react-dom";
import {
  deriveEffectiveTheme as deriveContractEffectiveTheme,
  fnv1a32Utf8,
  opticalFontSize,
  paperIndex,
  solveExtraDim,
  resolveCustomMark,
  type CustomMarkColor,
  type DayPaperKey,
  type ExtraDim,
  type MarkColor,
  type NightPaperKey,
  type PaperIndex,
} from "@powlshaw/contracts";

export { fnv1a32Utf8, opticalFontSize };
export type { ExtraDim, MarkColor, PaperIndex };

export type InterfacePaper = "washi" | "porcelain" | "dawn" | "gallery";
export type DayReadingPaper = DayPaperKey;
export type NightReadingPaper = NightPaperKey;
export type DayReadingPaperSlot =
  "washi" | "porcelain" | "dawn" | "gallery" | "warm" | "sepia" | "sage" | "mist";
export type NightReadingPaperSlot =
  "washi" | "porcelain" | "dawn" | "gallery" | "charcoal" | "warm" | "sage" | "indigo";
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
    day: { page: "#faf7f1", sheet: "#fdf9f2", whisper: "#f3efe8", ink: "#1e1c19" },
    night: { page: "#1c1915", sheet: "#26221e", whisper: "#2c2924", ink: "#efece7" },
  },
  {
    key: "porcelain",
    dayLabel: "浅米",
    nightLabel: "深灰",
    day: { page: "#f8f0e5", sheet: "#fbf3e7", whisper: "#f2e9dc", ink: "#201d19" },
    night: { page: "#171616", sheet: "#212020", whisper: "#282727", ink: "#edebea" },
  },
  {
    key: "dawn",
    dayLabel: "冷白",
    nightLabel: "冷灰",
    day: { page: "#eff4f9", sheet: "#f4f8fc", whisper: "#ecf1f5", ink: "#1a1e22" },
    night: { page: "#15191c", sheet: "#1e2327", whisper: "#252b30", ink: "#eaf0f3" },
  },
  {
    key: "gallery",
    dayLabel: "纯白",
    nightLabel: "纯黑",
    day: { page: "#fcfcfc", sheet: "#ffffff", whisper: "#f4f4f4", ink: "#1a1a1a" },
    night: { page: "#0b0b0c", sheet: "#17171a", whisper: "#232328", ink: "#eeeff0" },
  },
];

export const SHELL_SURFACE_RAILS: Readonly<{
  readonly day: Readonly<Record<InterfacePaper, string>>;
  readonly night: Readonly<Record<InterfacePaper, string>>;
}> = {
  day: {
    washi: "#f4f0e9",
    porcelain: "#f3ebdf",
    dawn: "#f0f4f8",
    gallery: "#f2f2f2",
  },
  night: {
    washi: "#151310",
    porcelain: "#121111",
    dawn: "#0f1316",
    gallery: "#080809",
  },
};

export interface ReadingPaperSpec {
  readonly key: DayReadingPaperSlot | NightReadingPaperSlot;
  readonly label: string;
  readonly source: "app" | "reader";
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

/**
 * 8 Day Reading Papers arranged in a 4×2 grid:
 * - Row 1 (source="app"): follows the interface key, with independent reading tones
 * - Row 2 (source="reader"): 4 OKLCH-spaced low-glare reading papers (ΔE_OK >= 0.025 from Row 1)
 */
export const DAY_READING_PAPERS: readonly ReadingPaperSpec[] = [
  {
    key: "washi",
    label: "暖白",
    source: "app",
    sheet: "#fdf9f2",
    whisper: "#f4efe9",
    ink1: "#1e1c19",
    ink2: "#514e4b",
    ink3: "#64615d",
    borderControl: "#7e7b77",
    redDisplay: "#ad322a",
    redText: "#972720",
    salonText: "#255b51",
    yellowMark: "#845c00",
  },
  {
    key: "porcelain",
    label: "浅米",
    source: "app",
    sheet: "#fbf3e7",
    whisper: "#f3ebdf",
    ink1: "#201d19",
    ink2: "#524e49",
    ink3: "#66615b",
    borderControl: "#807b75",
    redDisplay: "#b0322a",
    redText: "#982820",
    salonText: "#265c52",
    yellowMark: "#855d00",
  },
  {
    key: "dawn",
    label: "冷白",
    source: "app",
    sheet: "#f0f6fc",
    whisper: "#e9eff6",
    ink1: "#1a1e22",
    ink2: "#4d5257",
    ink3: "#61676c",
    borderControl: "#7b8186",
    redDisplay: "#af322a",
    redText: "#972720",
    salonText: "#255b52",
    yellowMark: "#845c00",
  },
  {
    key: "gallery",
    label: "素白",
    source: "app",
    sheet: "#ffffff",
    whisper: "#f4f4f4",
    ink1: "#1a1a1a",
    ink2: "#4f4f4f",
    ink3: "#636363",
    borderControl: "#7d7d7d",
    redDisplay: "#b0322a",
    redText: "#982820",
    salonText: "#265d53",
    yellowMark: "#865d00",
  },
  {
    key: "warm",
    label: "米黄",
    source: "reader",
    sheet: "#faf0d7",
    whisper: "#f2e8d1",
    ink1: "#201c15",
    ink2: "#524e44",
    ink3: "#666156",
    borderControl: "#807a6e",
    redDisplay: "#ad322a",
    redText: "#962720",
    salonText: "#245a51",
    yellowMark: "#835b00",
  },
  {
    key: "sepia",
    label: "浅棕",
    source: "reader",
    sheet: "#f4e7db",
    whisper: "#ecdfd4",
    ink1: "#201c18",
    ink2: "#514c47",
    ink3: "#635e58",
    borderControl: "#7d7771",
    redDisplay: "#aa3028",
    redText: "#94251e",
    salonText: "#23574e",
    yellowMark: "#805800",
  },
  {
    key: "sage",
    label: "浅绿",
    source: "reader",
    sheet: "#ebf5ee",
    whisper: "#e4eee7",
    ink1: "#181f1d",
    ink2: "#4a5350",
    ink3: "#5e6764",
    borderControl: "#77817e",
    redDisplay: "#ad322a",
    redText: "#962720",
    salonText: "#245a51",
    yellowMark: "#835b00",
  },
  {
    key: "mist",
    label: "浅灰",
    source: "reader",
    sheet: "#ebedf2",
    whisper: "#e3e5eb",
    ink1: "#191b20",
    ink2: "#4b4d55",
    ink3: "#5f616a",
    borderControl: "#787b84",
    redDisplay: "#ad322a",
    redText: "#962720",
    salonText: "#245950",
    yellowMark: "#835b00",
  },
];

/**
 * 8 Night Reading Papers arranged in a 4×2 grid:
 * - Row 1 (source="app"): exact `--bg-page` match for all 4 APP dark papers (including DK2 OLED `#0b0b0c`)
 * - Row 2 (source="reader"): 4 OKLCH-balanced low-fatigue matte night papers (`L ≈ 0.27`)
 */
export const NIGHT_READING_PAPERS: readonly ReadingPaperSpec[] = [
  {
    key: "washi",
    label: "暖灰",
    source: "app",
    sheet: "#1c1915",
    whisper: "#26221d",
    ink1: "#efece7",
    ink2: "#bcb9b5",
    ink3: "#a09d98",
    borderControl: "#7f7c77",
    redDisplay: "#d67066",
    redText: "#f4aaa1",
    salonText: "#89cabd",
    yellowMark: "#ddb052",
  },
  {
    key: "porcelain",
    label: "深灰",
    source: "app",
    sheet: "#171616",
    whisper: "#222020",
    ink1: "#edebea",
    ink2: "#bab8b7",
    ink3: "#9f9d9c",
    borderControl: "#7b7978",
    redDisplay: "#d46d63",
    redText: "#f2a79e",
    salonText: "#86c7ba",
    yellowMark: "#ddb052",
  },
  {
    key: "dawn",
    label: "冷灰",
    source: "app",
    sheet: "#15191c",
    whisper: "#1e2428",
    ink1: "#eaf0f3",
    ink2: "#b6bdc1",
    ink3: "#9ca3a8",
    borderControl: "#798085",
    redDisplay: "#d46d63",
    redText: "#f2a79e",
    salonText: "#86c7ba",
    yellowMark: "#ddb052",
  },
  {
    key: "gallery",
    label: "纯黑",
    source: "app",
    sheet: "#0b0b0c",
    whisper: "#17171a",
    ink1: "#eeeff0",
    ink2: "#b4b5b7",
    ink3: "#98999b",
    borderControl: "#727375",
    redDisplay: "#cc645a",
    redText: "#eea197",
    salonText: "#80c1b4",
    yellowMark: "#ddb052",
  },
  {
    key: "charcoal",
    label: "炭灰",
    source: "reader",
    sheet: "#222225",
    whisper: "#2c2c30",
    ink1: "#edeef1",
    ink2: "#bebfc4",
    ink3: "#a3a4a9",
    borderControl: "#818287",
    redDisplay: "#d9746a",
    redText: "#f5afa6",
    salonText: "#8ecec1",
    yellowMark: "#dfb45a",
  },
  {
    key: "warm",
    label: "暖褐",
    source: "reader",
    sheet: "#25201b",
    whisper: "#302923",
    ink1: "#f0ebe5",
    ink2: "#c2bcb4",
    ink3: "#a7a199",
    borderControl: "#857e76",
    redDisplay: "#da756b",
    redText: "#f6b0a7",
    salonText: "#8fcfc2",
    yellowMark: "#e0b55c",
  },
  {
    key: "sage",
    label: "墨绿",
    source: "reader",
    sheet: "#1c2321",
    whisper: "#252e2b",
    ink1: "#ebf1ef",
    ink2: "#bac2bf",
    ink3: "#9fa7a4",
    borderControl: "#7d8582",
    redDisplay: "#d77268",
    redText: "#f4aca3",
    salonText: "#8ccdc0",
    yellowMark: "#deb257",
  },
  {
    key: "indigo",
    label: "深蓝",
    source: "reader",
    sheet: "#1c2128",
    whisper: "#252c35",
    ink1: "#ebf0f5",
    ink2: "#bac0c8",
    ink3: "#9fa6ae",
    borderControl: "#7c848d",
    redDisplay: "#d77268",
    redText: "#f4aca3",
    salonText: "#8ccdc0",
    yellowMark: "#deb257",
  },
];

export interface ReadingFontVariant {
  readonly key: string;
  readonly fontKey: string;
  readonly weight: number;
  readonly code: string;
  readonly label: string;
  readonly cssFamily: string;
  readonly fileId?: string;
}

export interface ReadingFontPreset {
  readonly key: string;
  readonly label: string;
  /** Subtle secondary name shown when a Chinese filename overrides an ASCII OpenType family name. */
  readonly subtitle?: string;
  readonly sample: string;
  readonly opticalScale: number;
  readonly cssFamily: string;
  readonly source: "bundled" | "system" | "custom";
  /** Real installed weights for this font family (sorted ascending). */
  readonly weights?: readonly number[];
  /** Selectable R/M/B or multi-weight variants belonging to this family. */
  readonly variants?: readonly ReadingFontVariant[];
  /** All backing custom file IDs when removing an aggregated custom font family. */
  readonly fileIds?: readonly string[];
  /** True only when backed by a variable font `wght` axis. */
  readonly isVariable?: boolean;
  readonly weightMin?: number;
  readonly weightMax?: number;
  /** Optional width/stretch styles available inside a grouped family. */
  readonly stretches?: readonly string[];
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
    sample: "中文正文排版预览，包含标点、数字 123 与 English。",
    opticalScale: 1.0,
    cssFamily: "var(--font-body-serif)",
    source: "bundled",
    weights: [400, 600],
  },
  {
    key: "genryumin",
    label: "源流明体",
    sample: "中文正文排版预览，包含标点、数字 123 与 English。",
    opticalScale: 1.02,
    cssFamily:
      '"PS-CJK-Punct-Display", "Newsreader", "GenRyuMin", "Source Han Serif SC", Georgia, serif',
    source: "bundled",
    weights: [400, 500],
  },
  {
    key: "fangsong",
    label: "朱雀仿宋",
    sample: "中文正文排版预览，包含标点、数字 123 与 English。",
    opticalScale: 1.05,
    get cssFamily() {
      ensureOptionalReadingFontsLoaded();
      return '"PS-CJK-Punct-Fangsong", "Newsreader", "Zhuque Fangsong", "STFangsong", "FangSong", serif';
    },
    source: "bundled",
    weights: [400],
  },
  {
    key: "wenkai",
    label: "霞鹜文楷",
    sample: "中文正文排版预览，包含标点、数字 123 与 English。",
    opticalScale: 1.03,
    get cssFamily() {
      ensureOptionalReadingFontsLoaded();
      return '"PS-CJK-Punct-Wenkai", "LXGW WenKai", "Kaiti SC", "STKaiti", serif';
    },
    source: "bundled",
    weights: [400],
  },
  {
    key: "sans",
    label: "思源黑体",
    sample: "中文正文排版预览，包含标点、数字 123 与 English。",
    opticalScale: 0.97,
    get cssFamily() {
      ensureOptionalReadingFontsLoaded();
      return '"PS-CJK-Punct-Sans", "Source Han Sans SC", "PingFang SC", "Microsoft YaHei", sans-serif';
    },
    source: "bundled",
    weights: [400, 600],
  },
  {
    key: "rounded",
    label: "资源圆体",
    sample: "中文正文排版预览，包含标点、数字 123 与 English。",
    opticalScale: 0.98,
    get cssFamily() {
      ensureOptionalReadingFontsLoaded();
      return '"PS-CJK-Punct-Rounded", "Resource Han Rounded CN", "PingFang SC", "Microsoft YaHei", sans-serif';
    },
    source: "bundled",
    weights: [400],
  },
  {
    key: "system_sans",
    label: "系统黑体",
    sample: "中文正文排版预览，包含标点、数字 123 与 English。",
    opticalScale: 0.97,
    cssFamily: "var(--font-ui)",
    source: "system",
    weights: [300, 400, 500, 600, 700],
  },
  {
    key: "system_serif",
    label: "系统宋体",
    sample: "中文正文排版预览，包含标点、数字 123 与 English。",
    opticalScale: 1.0,
    cssFamily: '"Songti SC", "STSong", "SimSun", "Noto Serif CJK SC", Georgia, serif',
    source: "system",
    weights: [400, 700],
  },
];

export const HIGHLIGHT_SWATCHES: readonly {
  readonly color: HighlightColor;
  readonly label: string;
  readonly dayHex: string;
  readonly nightHex: string;
}[] = [
  { color: "red", label: "浅红", dayHex: "#d99c99", nightHex: "#d7a6a2" },
  { color: "green", label: "浅绿", dayHex: "#88b7a7", nightHex: "#91c0b0" },
  { color: "yellow", label: "浅黄", dayHex: "#d7b774", nightHex: "#d6bf8a" },
  { color: "gray", label: "蓝灰", dayHex: "#a5adba", nightHex: "#afb6c3" },
];

export const HIGHLIGHT_STYLES: readonly {
  readonly style: HighlightStyle;
  readonly label: string;
}[] = [
  { style: "fill", label: "底色" },
  { style: "line", label: "直线" },
  { style: "wave", label: "波浪线" },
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

const DEFAULT_DAY_PAPER: DayReadingPaper = "app";
const DEFAULT_NIGHT_PAPER: NightReadingPaper = "app";

export function isFollowingAppPaper(
  isDark: boolean,
  dayPaper: DayReadingPaper,
  nightPaper: NightReadingPaper,
): boolean {
  const raw = isDark ? nightPaper : dayPaper;
  return raw === "app" || (!isDark && raw === "default");
}

export function resolveReadingPaperSlot(
  isDark: boolean,
  dayPaper: DayReadingPaper,
  nightPaper: NightReadingPaper,
  interfacePaper: InterfacePaper = "washi",
): DayReadingPaperSlot | NightReadingPaperSlot {
  if (isDark) {
    if (nightPaper === "app") return interfacePaper;
    if (nightPaper === "obsidian") return "gallery";
    if (nightPaper === "default") return "charcoal";
    return nightPaper;
  }
  if (dayPaper === "app" || dayPaper === "default") return interfacePaper;
  return dayPaper;
}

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

export interface ReadingPalette extends ReadingPaperSpec {
  readonly theme: "light" | "dark";
  readonly extraDim: ExtraDimLevel;
  readonly followsApp: boolean;
  readonly greenMark: string;
  readonly grayMark: string;
}

// Only the eight built-in night papers and three nonzero levels reach the solver.
const dimmedPalettes = new Map<string, ReadingPalette>();

export function resolveReadingPaperPalette(params: {
  readonly isDark: boolean;
  readonly dayPaper: DayReadingPaper;
  readonly nightPaper: NightReadingPaper;
  readonly extraDim: ExtraDimLevel;
  readonly interfacePaper?: InterfacePaper;
}): ReadingPalette {
  const preferred = params.isDark ? "dark" : "light";
  const interfacePaper = params.interfacePaper ?? "washi";
  const { theme, extraDim } = resolveAppearance(
    { themePreference: preferred, systemTheme: preferred, extraDim: params.extraDim },
    params.dayPaper,
    params.nightPaper,
  );
  const dark = theme === "dark";
  const followsApp = isFollowingAppPaper(dark, params.dayPaper, params.nightPaper);
  const slot = resolveReadingPaperSlot(dark, params.dayPaper, params.nightPaper, interfacePaper);
  const papers = dark ? NIGHT_READING_PAPERS : DAY_READING_PAPERS;
  const base = papers.find((p) => p.key === slot) ?? papers[0]!;
  if (extraDim === 0) {
    return { ...base, theme, extraDim, followsApp, greenMark: base.salonText, grayMark: base.ink2 };
  }

  const key = `${base.key}:${extraDim}`;
  const cached = dimmedPalettes.get(key);
  if (cached) return cached.followsApp === followsApp ? cached : { ...cached, followsApp };
  const solved = solveExtraDim(base, extraDim);
  const strokeFor = (c: MarkColor) => solved.states.find((s) => s.color === c)!.stroke;
  // The body constraint (5.2:1 across all solved fills) also leaves room for
  // the lighter whisper surface. The stroke constraint alone is only 3.15:1.
  const salonText = solveExtraDim({ ...base, ink1: base.salonText }, extraDim).body;
  const palette: ReadingPalette = {
    ...base,
    theme,
    extraDim,
    followsApp,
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

export function markStrength(palette: ReadingPalette) {
  return palette.extraDim ? 7 : palette.theme === "dark" ? 14 : 24;
}

export function customMarkPaint(color: CustomMarkColor, palette: ReadingPalette) {
  return resolveCustomMark(color, palette, markStrength(palette));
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
    ...Object.fromEntries(
      HIGHLIGHT_SWATCHES.map((s) => ["--ps-fill-" + s.color, dark ? s.nightHex : s.dayHex]),
    ),
    "--ps-fill-strength": markStrength(palette) + "%",
    "--reader-jump-strength": palette.extraDim ? "12%" : "18%",
    "--reader-guide-strength": dark ? "4%" : "2.5%",
    "--sel-bg":
      "color-mix(in oklab, var(--ps-fill-gray) " +
      (palette.extraDim ? 13 : dark ? 22 : 32) +
      "%, var(--bg-sheet))",
  };
}

/// <reference types="vite/client" />

import { preinit } from "react-dom";
import {
  deriveEffectiveTheme as deriveContractEffectiveTheme,
  fnv1a32Utf8,
  normalizeCustomMarkColor,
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
import { buildReadingSurfaceCssVars, readingMarkStroke } from "./reading-surface.ts";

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
    day: { page: "#f5f4f0", sheet: "#fcfbf8", whisper: "#eae9e3", ink: "#1c1c1a" },
    night: { page: "#181716", sheet: "#222120", whisper: "#2b2a28", ink: "#e7e5e1" },
  },
  {
    key: "porcelain",
    dayLabel: "浅米",
    nightLabel: "深灰",
    day: { page: "#efebe3", sheet: "#f8f5ef", whisper: "#e5dfd4", ink: "#1f1d1a" },
    night: { page: "#141416", sheet: "#1e1e21", whisper: "#27272b", ink: "#e5e5e7" },
  },
  {
    key: "dawn",
    dayLabel: "冷白",
    nightLabel: "冷灰",
    day: { page: "#eef2f6", sheet: "#f8fafc", whisper: "#e3e9f0", ink: "#191e23" },
    night: { page: "#13171c", sheet: "#1c2128", whisper: "#252b33", ink: "#e1e7ee" },
  },
  {
    key: "gallery",
    dayLabel: "纯白",
    nightLabel: "纯黑",
    day: { page: "#f4f4f5", sheet: "#ffffff", whisper: "#e9e9ec", ink: "#18181b" },
    night: { page: "#0b0b0c", sheet: "#161618", whisper: "#202024", ink: "#e6e7e9" },
  },
];

export const SHELL_SURFACE_RAILS: Readonly<{
  readonly day: Readonly<Record<InterfacePaper, string>>;
  readonly night: Readonly<Record<InterfacePaper, string>>;
}> = {
  day: {
    washi: "#efeee9",
    porcelain: "#e8e3d9",
    dawn: "#e7ecf2",
    gallery: "#ececee",
  },
  night: {
    washi: "#131211",
    porcelain: "#101012",
    dawn: "#0f1217",
    gallery: "#070708",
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
 * - Row 2 (source="reader"): four low-glare papers. All day sheets are ≥ 0.016 ΔE_OK apart.
 */
export const DAY_READING_PAPERS: readonly ReadingPaperSpec[] = [
  {
    key: "washi",
    label: "暖白",
    source: "app",
    sheet: "#faf8f4",
    whisper: "#f1efe9",
    ink1: "#1c1c1a",
    ink2: "#4b4b48",
    ink3: "#605f5b",
    borderControl: "#767570",
    redDisplay: "#ad322a",
    redText: "#972720",
    salonText: "#255b51",
    yellowMark: "#845c00",
  },
  {
    key: "porcelain",
    label: "浅米",
    source: "app",
    sheet: "#f2ede4",
    whisper: "#eae4da",
    ink1: "#1f1d1a",
    ink2: "#4d4944",
    ink3: "#5d5851",
    borderControl: "#716c65",
    redDisplay: "#ad322a",
    redText: "#962720",
    salonText: "#245a51",
    yellowMark: "#835b00",
  },
  {
    key: "dawn",
    label: "冷白",
    source: "app",
    sheet: "#f1f4f8",
    whisper: "#e8ecf1",
    ink1: "#191e23",
    ink2: "#464c52",
    ink3: "#595f65",
    borderControl: "#70777d",
    redDisplay: "#ad322a",
    redText: "#972720",
    salonText: "#255b52",
    yellowMark: "#845c00",
  },
  {
    key: "gallery",
    label: "素白",
    source: "app",
    sheet: "#ffffff",
    whisper: "#f4f4f6",
    ink1: "#18181b",
    ink2: "#49494e",
    ink3: "#606065",
    borderControl: "#76767b",
    redDisplay: "#b0322a",
    redText: "#982820",
    salonText: "#265d53",
    yellowMark: "#865d00",
  },
  {
    key: "warm",
    label: "米黄",
    source: "reader",
    sheet: "#f4ebd5",
    whisper: "#ece2cb",
    ink1: "#211e17",
    ink2: "#4d493f",
    ink3: "#5d584d",
    borderControl: "#716b5e",
    redDisplay: "#aa3028",
    redText: "#94251e",
    salonText: "#23574e",
    yellowMark: "#805800",
  },
  {
    key: "sepia",
    label: "浅棕",
    source: "reader",
    sheet: "#eae0d1",
    whisper: "#e2d7c7",
    ink1: "#211d18",
    ink2: "#4b443e",
    ink3: "#595249",
    borderControl: "#6c655c",
    redDisplay: "#a52e26",
    redText: "#90231c",
    salonText: "#21544a",
    yellowMark: "#7c5500",
  },
  {
    key: "sage",
    label: "浅绿",
    source: "reader",
    sheet: "#e9f2ec",
    whisper: "#e0eae3",
    ink1: "#19201c",
    ink2: "#444e49",
    ink3: "#545f58",
    borderControl: "#6f7973",
    redDisplay: "#ad322a",
    redText: "#962720",
    salonText: "#245a51",
    yellowMark: "#835b00",
  },
  {
    key: "mist",
    label: "浅灰",
    source: "reader",
    sheet: "#e9ecef",
    whisper: "#e0e4e8",
    ink1: "#1b1e22",
    ink2: "#474c51",
    ink3: "#565b61",
    borderControl: "#70757b",
    redDisplay: "#aa3028",
    redText: "#94251e",
    salonText: "#23574e",
    yellowMark: "#805800",
  },
];

/**
 * 8 Night Reading Papers arranged in a 4×2 grid:
 * - Row 1 (source="app"): independent reading tones, retaining DK2 OLED `#0b0b0c`
 * - Row 2 (source="reader"): four matte papers. Undimmed night sheets are ≥ 0.016 ΔE_OK apart.
 */
export const NIGHT_READING_PAPERS: readonly ReadingPaperSpec[] = [
  {
    key: "washi",
    label: "暖灰",
    source: "app",
    sheet: "#1a1816",
    whisper: "#242220",
    ink1: "#e7e5e1",
    ink2: "#b9b7b3",
    ink3: "#9c9a96",
    borderControl: "#83817d",
    redDisplay: "#d67066",
    redText: "#f4aaa1",
    salonText: "#89cabd",
    yellowMark: "#ddb052",
  },
  {
    key: "porcelain",
    label: "深灰",
    source: "app",
    sheet: "#141415",
    whisper: "#1e1e20",
    ink1: "#e5e5e7",
    ink2: "#b7b7bc",
    ink3: "#99999f",
    borderControl: "#808086",
    redDisplay: "#d46d63",
    redText: "#f2a79e",
    salonText: "#86c7ba",
    yellowMark: "#ddb052",
  },
  {
    key: "dawn",
    label: "冷灰",
    source: "app",
    sheet: "#14181d",
    whisper: "#1d2228",
    ink1: "#e1e7ee",
    ink2: "#b4bcc4",
    ink3: "#969fa8",
    borderControl: "#7e8790",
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
    whisper: "#161618",
    ink1: "#e6e7e9",
    ink2: "#b4b5b9",
    ink3: "#96979c",
    borderControl: "#7b7c81",
    redDisplay: "#cc645a",
    redText: "#eea197",
    salonText: "#80c1b4",
    yellowMark: "#ddb052",
  },
  {
    key: "charcoal",
    label: "炭灰",
    source: "reader",
    sheet: "#202124",
    whisper: "#2a2b2f",
    ink1: "#e6e7eb",
    ink2: "#bbbdc3",
    ink3: "#a1a3a9",
    borderControl: "#87898f",
    redDisplay: "#d9746a",
    redText: "#f5afa6",
    salonText: "#8ecec1",
    yellowMark: "#dfb45a",
  },
  {
    key: "warm",
    label: "暖褐",
    source: "reader",
    sheet: "#221e1a",
    whisper: "#2c2722",
    ink1: "#e9e4dd",
    ink2: "#c0b9b1",
    ink3: "#a49e96",
    borderControl: "#89837b",
    redDisplay: "#da756b",
    redText: "#f6b0a7",
    salonText: "#8fcfc2",
    yellowMark: "#e0b55c",
  },
  {
    key: "sage",
    label: "墨绿",
    source: "reader",
    sheet: "#19201d",
    whisper: "#222b27",
    ink1: "#e2e9e5",
    ink2: "#b8c1bc",
    ink3: "#9da6a1",
    borderControl: "#838c87",
    redDisplay: "#d77268",
    redText: "#f4aca3",
    salonText: "#8ccdc0",
    yellowMark: "#deb257",
  },
  {
    key: "indigo",
    label: "深蓝",
    source: "reader",
    sheet: "#171c24",
    whisper: "#20262f",
    ink1: "#e1e7ef",
    ink2: "#b6bec8",
    ink3: "#9ba3ad",
    borderControl: "#818a94",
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

// Undimmed palettes are recreated on render. Cache by paint inputs and bound
// the number of colors retained while the picker moves through arbitrary hexes.
const markPaintCache = new Map<string, ReturnType<typeof resolveCustomMark>>();
const MAX_CACHED_MARKS = 512;

export function customMarkPaint(color: CustomMarkColor, palette: ReadingPalette) {
  const { theme, extraDim, sheet, ink1, ink2, redDisplay } = palette;
  const hex = normalizeCustomMarkColor(color);
  const key = [theme, extraDim, sheet, ink1, ink2, redDisplay, hex].join(":");
  const cached = markPaintCache.get(key);
  if (cached) return cached;

  const solved = resolveCustomMark(hex, palette, markStrength(palette));
  const paint = Object.freeze({
    ...solved,
    stroke: readingMarkStroke(palette, solved.stroke, solved.fill),
  });
  if (markPaintCache.size >= MAX_CACHED_MARKS) {
    markPaintCache.delete(markPaintCache.keys().next().value!);
  }
  markPaintCache.set(key, paint);
  return paint;
}

export function getReadingSurfaceCssVars(palette: ReadingPalette): Record<string, string> {
  return buildReadingSurfaceCssVars(palette, HIGHLIGHT_SWATCHES, markStrength(palette));
}

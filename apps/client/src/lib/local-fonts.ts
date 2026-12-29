import { useEffect, useRef, useState } from "react";
import { clampCustomFontScale } from "@powlshaw/reader-core";
import { READING_FONT_PRESETS, type ReadingFontPreset } from "./v3-tokens";
import type { ReaderParagraph } from "../ports/types";

export interface LocalFace {
  family: string;
  fullName: string;
  postscriptName?: string;
  style: string;
  weight?: number;
  stretch?: string;
  italic?: boolean;
  isVariable?: boolean;
  weightMin?: number;
  weightMax?: number;
}

export interface LocalFontFamilyGroup {
  readonly family: string;
  readonly key: string;
  readonly faces: readonly LocalFace[];
  readonly weights: readonly number[];
  readonly stretches: readonly string[];
  readonly isVariable: boolean;
  readonly weightMin?: number;
  readonly weightMax?: number;
  readonly defaultFace: LocalFace;
}

export function validFace(face: LocalFace) {
  return (
    !!face &&
    [face.family, face.fullName, face.style, face.postscriptName ?? ""].every(
      (s) => typeof s === "string" && s.length <= 128 && !/[\p{Cc}:";{}\\/<>]/u.test(s),
    ) &&
    !!face.family.trim() &&
    !!face.fullName.trim() &&
    (!face.weight || (Number.isInteger(face.weight) && face.weight >= 1 && face.weight <= 1000))
  );
}

export function hasCjkText(s: string): boolean {
  return /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/.test(s);
}

export function fontWeightCode(weight: number): string {
  if (weight <= 149) return "T";
  if (weight <= 249) return "EL";
  if (weight <= 349) return "L";
  if (weight <= 449) return "R";
  if (weight <= 549) return "M";
  if (weight <= 649) return "SB";
  if (weight <= 749) return "B";
  if (weight <= 849) return "EB";
  return "H";
}

export function fontWeightZh(weight: number): string {
  if (weight <= 149) return "极细";
  if (weight <= 249) return "特细";
  if (weight <= 349) return "细体";
  if (weight <= 449) return "常规";
  if (weight <= 549) return "中等";
  if (weight <= 649) return "半粗";
  if (weight <= 749) return "粗体";
  if (weight <= 849) return "特粗";
  return "极粗";
}

export function formatFontVariantLabel(
  weight: number,
  explicitCode?: string,
  italic = false,
): string {
  const code = explicitCode?.trim() || fontWeightCode(weight);
  const zh = fontWeightZh(weight);
  return `${code} · ${zh}${italic ? " · 斜体" : ""}`;
}

export function extractExplicitVariant(
  raw: string,
): { code: string; label: string; weight: number } | null {
  let cleaned = raw
    .trim()
    .replace(/\.(?:ttf|otf|woff2?|ttc)$/i, "")
    .replace(/[\s_-]+v\d+(?:\.\d+)*$/i, "")
    .replace(/[\s_-]+(?:GB18030|GB2312|GBK|GB)$/i, "")
    .trim();

  const wMatch = /[\s_-]+(W0?[1-9])$/i.exec(cleaned);
  if (wMatch) {
    const code = wMatch[1]!.toUpperCase();
    const n = Number(code.slice(1));
    const w = Math.max(100, Math.min(900, n * 100));
    return { code, label: `${code} · ${fontWeightZh(w)}`, weight: w };
  }

  const shortMatch =
    /[\s_-]+(Thin|Extra\s*Light|Ultra\s*Light|Light|Regular|Normal|Roman|Book|Medium|Semi\s*Bold|Demi\s*Bold|Demi|Bold|Extra\s*Bold|Ultra\s*Bold|Black|Heavy|EL|UL|SB|DB|EB|UB|T|L|R|M|B|H)$/i.exec(
      cleaned,
    );
  if (shortMatch) {
    const token = shortMatch[1]!.toLowerCase().replace(/\s+/g, "");
    const table: Record<string, [string, number]> = {
      t: ["T", 100],
      thin: ["T", 100],
      el: ["EL", 200],
      ul: ["EL", 200],
      extralight: ["EL", 200],
      ultralight: ["EL", 200],
      l: ["L", 300],
      light: ["L", 300],
      r: ["R", 400],
      regular: ["R", 400],
      normal: ["R", 400],
      roman: ["R", 400],
      book: ["R", 400],
      m: ["M", 500],
      medium: ["M", 500],
      sb: ["SB", 600],
      db: ["SB", 600],
      semibold: ["SB", 600],
      demibold: ["SB", 600],
      demi: ["SB", 600],
      b: ["B", 700],
      bold: ["B", 700],
      eb: ["EB", 800],
      ub: ["EB", 800],
      extrabold: ["EB", 800],
      ultrabold: ["EB", 800],
      h: ["H", 900],
      heavy: ["H", 900],
      black: ["H", 900],
    };
    const hit = table[token];
    if (hit) {
      const [code, weight] = hit;
      return { code, label: `${code} · ${fontWeightZh(weight)}`, weight };
    }
  }

  cleaned = cleaned.replace(/[\s_-]+$/, "");
  const zhTable: readonly [string, string, number][] = [
    ["极细体", "T", 100],
    ["极细", "T", 100],
    ["特细体", "EL", 200],
    ["特细", "EL", 200],
    ["纤细体", "EL", 200],
    ["纤细", "EL", 200],
    ["细体", "L", 300],
    ["常规体", "R", 400],
    ["常规", "R", 400],
    ["标准体", "R", 400],
    ["标准", "R", 400],
    ["准圆", "R", 400],
    ["正体", "R", 400],
    ["书体", "R", 400],
    ["中等体", "M", 500],
    ["中等", "M", 500],
    ["中黑", "M", 500],
    ["中粗", "SB", 600],
    ["半粗体", "SB", 600],
    ["半粗", "SB", 600],
    ["粗体", "B", 700],
    ["特粗体", "EB", 800],
    ["特粗", "EB", 800],
    ["极粗体", "H", 900],
    ["极粗", "H", 900],
    ["浓黑", "H", 900],
    ["重黑", "H", 900],
  ];
  for (const [suffix, code, weight] of zhTable) {
    if (cleaned.endsWith(suffix) && [...cleaned.slice(0, -suffix.length).trim()].length >= 2) {
      return { code, label: `${code} · ${fontWeightZh(weight)}`, weight };
    }
  }
  return null;
}

export function weightOf(f: Pick<LocalFace, "weight" | "style" | "fullName">) {
  const explicit = extractExplicitVariant(f.fullName) ?? extractExplicitVariant(`F ${f.style}`);
  if (f.weight) {
    const rounded = Math.max(100, Math.min(900, Math.round(f.weight / 50) * 50));
    if (rounded === 400 && explicit && explicit.weight !== 400) return explicit.weight;
    return rounded;
  }
  if (explicit) return explicit.weight;
  const s = (f.style + " " + f.fullName).replaceAll(/[\s_-]/g, "");
  if (/thin|极细/i.test(s)) return 100;
  if (/(extra|ultra)light|特细/i.test(s)) return 200;
  if (/light|细体/i.test(s)) return 300;
  if (/medium|中黑|中等/i.test(s)) return 500;
  if (/(semi|demi)bold|半粗|中粗/i.test(s)) return 600;
  if (/(extra|ultra)bold|特粗/i.test(s)) return 800;
  if (/black|heavy|浓黑|极粗|重黑/i.test(s)) return 900;
  return /bold|粗体/i.test(s) ? 700 : 400;
}

export function stretchOf(f: Pick<LocalFace, "stretch" | "style" | "fullName">): string {
  if (f.stretch?.trim()) return f.stretch.trim();
  const s = (f.style + " " + f.fullName).toLowerCase();
  if (/condensed|narrow|窄/.test(s)) return "condensed";
  if (/expanded|extended|wide|宽/.test(s)) return "expanded";
  return "normal";
}

export function isItalicFace(f: Pick<LocalFace, "italic" | "style" | "fullName">): boolean {
  if (typeof f.italic === "boolean") return f.italic;
  return /\b(italic|oblique)\b|斜体/i.test(`${f.style} ${f.fullName}`);
}

/** Normalize GDI/subfamily/R-M-B/W1-W9/CJK suffixes into one stable family name. */
export function canonicalFamilyName(raw: string): string {
  let cleaned = raw
    .trim()
    .replace(/\.(?:ttf|otf|woff2?|ttc)$/i, "")
    .replace(/[\s_-]+v\d+(?:\.\d+)*$/i, "")
    .trim();

  // Strip up to two trailing qualifier passes (e.g. "-R-GB" -> "-R" -> base).
  // Keep regional script markers (SC/TC/CN/HK/TW) intact so Simplified/Traditional families never collide.
  for (let i = 0; i < 3; i++) {
    const next = cleaned
      .replace(/[\s_-]+(?:GB18030|GB2312|GBK|GB)$/i, "")
      .replace(/[\s_-]+W0?[1-9]$/i, "")
      .replace(
        /[\s_-]+(?:Thin|Extra\s*Light|Ultra\s*Light|Light|Regular|Normal|Roman|Book|Medium|Semi\s*Bold|Demi\s*Bold|Demi|Bold|Extra\s*Bold|Ultra\s*Bold|Black|Heavy|Italic|Oblique|Condensed|Narrow|Expanded|EL|UL|SB|DB|EB|UB|T|L|R|M|B|H)$/i,
        "",
      )
      .trim();
    if (next === cleaned || [...next].length < 2) break;
    cleaned = next;
  }

  const zhSuffixes = [
    "极细体",
    "极细",
    "特细体",
    "特细",
    "纤细体",
    "纤细",
    "细体",
    "常规体",
    "常规",
    "标准体",
    "标准",
    "准圆",
    "正体",
    "书体",
    "中等体",
    "中等",
    "中黑",
    "中粗",
    "半粗体",
    "半粗",
    "粗体",
    "特粗体",
    "特粗",
    "极粗体",
    "极粗",
    "浓黑",
    "重黑",
  ];
  for (const suffix of zhSuffixes) {
    if (cleaned.endsWith(suffix)) {
      const prefix = cleaned.slice(0, -suffix.length).replace(/[\s_-]+$/, "");
      if ([...prefix].length >= 2) {
        cleaned = prefix;
        break;
      }
    }
  }
  return cleaned || raw.trim();
}

export function familyKeySync(family: string): string {
  // Deterministic 32-hex FNV-1a double-64 key so families remain stable synchronously across restarts.
  const norm = family.trim().toLowerCase();
  let h1 = 0x811c9dc5n;
  let h2 = 0x01000193n;
  const prime = 0x01000193n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < norm.length; i++) {
    const code = BigInt(norm.charCodeAt(i));
    h1 = ((h1 ^ code) * prime) & mask;
    h2 = ((h2 ^ (code + BigInt(i * 31))) * 0x100000001b3n) & mask;
  }
  return h1.toString(16).padStart(16, "0") + h2.toString(16).padStart(16, "0");
}

export function groupLocalFaces(faces: readonly LocalFace[]): LocalFontFamilyGroup[] {
  const byFamily = new Map<string, LocalFace[]>();
  for (const face of faces) {
    if (!validFace(face)) continue;
    const canonical = canonicalFamilyName(face.family);
    const list = byFamily.get(canonical) ?? [];
    list.push({
      ...face,
      weight: weightOf(face),
      stretch: stretchOf(face),
      italic: isItalicFace(face),
    });
    byFamily.set(canonical, list);
  }
  const groups: LocalFontFamilyGroup[] = [];
  for (const [family, list] of byFamily) {
    const upright = list.filter((f) => !f.italic);
    const pool = upright.length ? upright : list;
    const sorted = [...pool].sort((a, b) => weightOf(a) - weightOf(b));
    const weights = [...new Set(sorted.map((f) => weightOf(f)))].sort((a, b) => a - b);
    const stretches = [...new Set(list.map((f) => stretchOf(f)))];
    const variableFace = sorted.find((f) => f.isVariable && f.weightMin && f.weightMax);
    const defaultFace =
      sorted.find((f) => weightOf(f) === 400 && stretchOf(f) === "normal") ??
      sorted.find((f) => weightOf(f) === 400) ??
      sorted[0]!;
    groups.push({
      family,
      key: familyKeySync(family),
      faces: list,
      weights: weights.length ? weights : [400],
      stretches: stretches.length ? stretches : ["normal"],
      isVariable: Boolean(variableFace),
      ...(variableFace?.weightMin ? { weightMin: variableFace.weightMin } : {}),
      ...(variableFace?.weightMax ? { weightMax: variableFace.weightMax } : {}),
      defaultFace,
    });
  }
  return groups.sort((a, b) => a.family.localeCompare(b.family, "zh"));
}

export function filterFaces(faces: LocalFace[], query: string) {
  const terms = query.toLocaleLowerCase().trim().split(/\s+/).filter(Boolean);
  if (!terms.length) return faces;
  return faces.filter((f) => {
    const text = [f.family, f.fullName, f.postscriptName, f.style, weightOf(f)]
      .join(" ")
      .toLocaleLowerCase();
    return terms.every((t) => text.includes(t));
  });
}

export function filterFamilies(groups: readonly LocalFontFamilyGroup[], query: string) {
  const terms = query.toLocaleLowerCase().trim().split(/\s+/).filter(Boolean);
  if (!terms.length) return groups;
  return groups.filter((group) => {
    const text = [
      group.family,
      ...group.faces.map(
        (f) => `${f.fullName} ${f.postscriptName ?? ""} ${f.style} ${weightOf(f)}`,
      ),
    ]
      .join(" ")
      .toLocaleLowerCase();
    return terms.every((t) => text.includes(t));
  });
}

export async function browseFonts(native?: () => Promise<LocalFace[]>) {
  const win = window as Window & { queryLocalFonts?: () => Promise<LocalFace[]> };
  let browserFonts: LocalFace[] | undefined;
  let nativeFonts: LocalFace[] | undefined;
  if (native) {
    try {
      nativeFonts = await native();
    } catch {
      nativeFonts = undefined;
    }
  }
  if (!nativeFonts?.length && win.isSecureContext && win.queryLocalFonts) {
    try {
      browserFonts = await win.queryLocalFonts();
    } catch (error) {
      if (
        (error as Error)?.name === "NotAllowedError" ||
        (error as Error)?.name === "SecurityError"
      )
        throw new Error("未获得字体访问权限。可改用导入字体文件。");
      if (!native) throw new Error("无法读取已安装字体，请导入字体文件。");
    }
    if (browserFonts?.length === 0) {
      throw new Error("未读取到字体，请检查字体访问权限或导入字体文件。");
    }
  } else if (!nativeFonts?.length && !native) {
    throw new Error("当前环境不支持浏览已安装字体，请导入字体文件。");
  }
  const merged = [...(nativeFonts ?? []), ...(browserFonts ?? [])].filter(validFace);
  const dedup = new Map<string, LocalFace>();
  for (const face of merged) {
    const id = `${face.postscriptName || face.fullName}|${weightOf(face)}|${stretchOf(face)}|${isItalicFace(face)}`;
    if (!dedup.has(id)) dedup.set(id, face);
  }
  return [...dedup.values()].sort(
    (a, b) => a.family.localeCompare(b.family, "zh") || weightOf(a) - weightOf(b),
  );
}

const prefix = "ps_v3_local_face_";
const libraryIndexKey = "ps_v3_local_font_library_v2";
const favoritesKey = "ps_v3_font_favorites_v1";
const recentsKey = "ps_v3_font_recents_v1";
const scalesKey = "ps_v3_font_scales_v1";
const autoScalesKey = "ps_v3_font_auto_scales_v1";

export interface SavedLocalFamilyRecord {
  readonly key: string;
  readonly family: string;
  readonly faces: readonly LocalFace[];
  readonly weights: readonly number[];
  readonly isVariable?: boolean;
  readonly weightMin?: number;
  readonly weightMax?: number;
  readonly stretches?: readonly string[];
  readonly savedAt: number;
}

function readJsonStore<T>(storageKey: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(storageKey);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeJsonStore(storageKey: string, value: unknown) {
  try {
    localStorage.setItem(storageKey, JSON.stringify(value));
  } catch {
    /* ignore quota/private-mode errors */
  }
}

export function listSavedLocalFamilies(): SavedLocalFamilyRecord[] {
  const list = readJsonStore<SavedLocalFamilyRecord[]>(libraryIndexKey, []);
  return list.filter(
    (entry) =>
      entry &&
      typeof entry.key === "string" &&
      /^[a-f0-9]{32}$/.test(entry.key) &&
      Array.isArray(entry.faces) &&
      entry.faces.some(validFace),
  );
}

export function saveLocalFamily(group: LocalFontFamilyGroup): ReadingFontPreset {
  const existing = listSavedLocalFamilies().filter((item) => item.key !== group.key);
  const record: SavedLocalFamilyRecord = {
    key: group.key,
    family: group.family,
    faces: group.faces,
    weights: group.weights,
    isVariable: group.isVariable,
    ...(group.weightMin ? { weightMin: group.weightMin } : {}),
    ...(group.weightMax ? { weightMax: group.weightMax } : {}),
    stretches: group.stretches,
    savedAt: Date.now(),
  };
  writeJsonStore(libraryIndexKey, [record, ...existing].slice(0, 64));
  // Keep legacy single-face key populated for compatibility with older readers.
  writeJsonStore(prefix + group.key, group.defaultFace);
  recordRecentFont(group.key);
  return familyRecordToPreset(record);
}

export function removeSavedLocalFamily(key: string) {
  const next = listSavedLocalFamilies().filter((item) => item.key !== key);
  writeJsonStore(libraryIndexKey, next);
  try {
    localStorage.removeItem(prefix + key);
  } catch {
    /* ignore */
  }
}

export function listFavoriteFontKeys(): string[] {
  return readJsonStore<string[]>(favoritesKey, []).filter((k) => typeof k === "string" && !!k);
}

export function toggleFavoriteFont(key: string): string[] {
  const prev = listFavoriteFontKeys();
  const next = prev.includes(key) ? prev.filter((k) => k !== key) : [key, ...prev].slice(0, 32);
  writeJsonStore(favoritesKey, next);
  return next;
}

export function listRecentFontKeys(): string[] {
  return readJsonStore<string[]>(recentsKey, []).filter((k) => typeof k === "string" && !!k);
}

export function recordRecentFont(key: string): string[] {
  const prev = listRecentFontKeys().filter((k) => k !== key);
  const next = [key, ...prev].slice(0, 12);
  writeJsonStore(recentsKey, next);
  return next;
}

export function getFontCustomScale(key: string): number {
  const manual = readJsonStore<Record<string, number>>(scalesKey, {})[key];
  if (typeof manual === "number" && Number.isFinite(manual)) return clampCustomFontScale(manual);
  const auto = readJsonStore<Record<string, number>>(autoScalesKey, {})[key];
  if (typeof auto === "number" && Number.isFinite(auto)) return clampCustomFontScale(auto);
  return 1;
}

export function hasManualFontScale(key: string): boolean {
  const manual = readJsonStore<Record<string, number>>(scalesKey, {})[key];
  return typeof manual === "number" && Number.isFinite(manual);
}

export function setFontCustomScale(key: string, scale: number) {
  const map = readJsonStore<Record<string, number>>(scalesKey, {});
  map[key] = clampCustomFontScale(scale);
  writeJsonStore(scalesKey, map);
}

export function resetFontCustomScale(key: string) {
  const map = readJsonStore<Record<string, number>>(scalesKey, {});
  delete map[key];
  writeJsonStore(scalesKey, map);
}

function setAutoFontScale(key: string, scale: number) {
  const map = readJsonStore<Record<string, number>>(autoScalesKey, {});
  map[key] = clampCustomFontScale(scale);
  writeJsonStore(autoScalesKey, map);
}

function familyRecordToPreset(record: SavedLocalFamilyRecord): ReadingFontPreset {
  return {
    key: record.key,
    label: record.family,
    source: "system",
    sample: "",
    opticalScale: 1,
    cssFamily: '"PSLocal_' + record.key + '", var(--font-body-serif)',
    weights: record.weights.length ? record.weights : [400],
    ...(record.isVariable ? { isVariable: true } : {}),
    ...(record.weightMin ? { weightMin: record.weightMin } : {}),
    ...(record.weightMax ? { weightMax: record.weightMax } : {}),
    ...(record.stretches ? { stretches: record.stretches } : {}),
  };
}

function preset(key: string, face: LocalFace): ReadingFontPreset {
  return {
    key,
    label: face.fullName,
    source: "system",
    sample: "",
    opticalScale: 1,
    cssFamily: '"PSLocal_' + key + '", var(--font-body-serif)',
    weights: [weightOf(face)],
    ...(face.isVariable ? { isVariable: true } : {}),
    ...(face.weightMin ? { weightMin: face.weightMin } : {}),
    ...(face.weightMax ? { weightMax: face.weightMax } : {}),
  };
}

export function selectedLocalFont(key: string) {
  if (!/^[a-f0-9]{32}$/.test(key)) return;
  const savedFamily = listSavedLocalFamilies().find((entry) => entry.key === key);
  if (savedFamily) {
    return {
      face: savedFamily.faces[0]!,
      faces: savedFamily.faces,
      font: familyRecordToPreset(savedFamily),
    };
  }
  try {
    const face = JSON.parse(localStorage.getItem(prefix + key) ?? "null") as LocalFace;
    if (validFace(face)) return { face, faces: [face], font: preset(key, face) };
  } catch {
    /* a cleared or unavailable store leaves the reference intact */
  }
}

const DEFAULT_SPECIMEN = "中文正文排版预览，包含标点、数字 123 与 English。";

const FRONT_MATTER_NOISE =
  /copyright|©|\(c\)|all rights reserved|published by|joint publishing|sdx joint|isbn|issn|cip\b|图书在版编目|版权所有|侵权必究|未经许可|不得翻印|出版发行|出版社|责任编辑|装帧设计|封面设计|印次|版次|定价|书号|印张|字数|开本|地址：|邮编|传真|电话|https?:\/\/|www\.|[\w.-]+@[\w.-]+/i;

function isCleanSpecimenText(raw: string): boolean {
  const text = raw.trim();
  if (text.length < 6) return false;
  if (FRONT_MATTER_NOISE.test(text)) return false;
  const cjkCount = (text.match(/[\u3400-\u4dbf\u4e00-\u9fff]/g) ?? []).length;
  const letterCount = (text.match(/\p{L}/gu) ?? []).length;
  if (cjkCount >= 4) return true;
  // Allow clean English / non-CJK book prose (e.g. pure English editions).
  return letterCount >= 10 && text.length >= 12;
}

function firstReadableSentence(paragraph: string): string {
  const sentences = paragraph
    .split(/(?<=[。！？])|(?<=[.!?])(?=\s|$)|\n/u)
    .map((s) => s.trim())
    .filter(Boolean);
  const picked = sentences.find((s) => isCleanSpecimenText(s)) ?? paragraph;
  return picked.slice(0, 96) || DEFAULT_SPECIMEN;
}

export function sampleSentence(paragraphs?: readonly ReaderParagraph[]) {
  const visible = paragraphs
    ?.filter((p) => !p.hasHeimu && !p.text.includes("[黑幕]") && p.text.trim())
    .map((p) => p.text.trim());
  if (!visible?.length) return DEFAULT_SPECIMEN;
  const cleanList = visible.filter(isCleanSpecimenText);
  if (!cleanList.length) return DEFAULT_SPECIMEN;
  const hasChineseProse = cleanList.some((p) => /[\u3400-\u4dbf\u4e00-\u9fff]{4,}/.test(p));
  const preferred = hasChineseProse
    ? (cleanList.find((p) => /[\u3400-\u4dbf\u4e00-\u9fff]{4,}/.test(p) && p.length >= 12) ??
      cleanList.find((p) => /[\u3400-\u4dbf\u4e00-\u9fff]{4,}/.test(p)) ??
      cleanList[0]!)
    : (cleanList.find((p) => p.length >= 20) ?? cleanList[0]!);
  return firstReadableSentence(preferred);
}

export function findReadingFont(
  fonts: readonly ReadingFontPreset[],
  key: string,
): ReadingFontPreset | undefined {
  const direct = fonts.find((font) => font.key === key);
  if (direct) return direct;
  for (const font of fonts) {
    const variant = font.variants?.find((item) => item.fontKey === key);
    if (variant) {
      return {
        ...font,
        key: variant.fontKey,
        cssFamily: variant.cssFamily,
      };
    }
  }
  return undefined;
}

const registered = new WeakMap<Document, Map<string, Promise<FontFace[]>>>();

function registerFaces(doc: Document, key: string, faces: readonly LocalFace[]) {
  const map = registered.get(doc) ?? new Map<string, Promise<FontFace[]>>();
  registered.set(doc, map);
  let pending = map.get(key);
  if (!pending) {
    const unique = faces.filter(validFace);
    const loads = unique.map((face) => {
      const sources = [face.postscriptName, face.fullName, face.family]
        .filter(Boolean)
        .map((name) => "local(" + JSON.stringify(name) + ")")
        .join(",");
      const weightDescriptor =
        face.isVariable && face.weightMin && face.weightMax
          ? `${face.weightMin} ${face.weightMax}`
          : String(weightOf(face));
      const font = new FontFace("PSLocal_" + key, sources, {
        weight: weightDescriptor,
        style: isItalicFace(face) ? "italic" : "normal",
        stretch: stretchOf(face),
      });
      return font.load().then(
        (loaded) => {
          doc.fonts.add(loaded);
          return loaded;
        },
        () => null,
      );
    });
    pending = Promise.all(loads).then((results) => {
      const loaded = results.filter((item): item is FontFace => item !== null);
      if (!loaded.length) {
        map.delete(key);
        throw new Error(missingFont);
      }
      return loaded;
    });
    map.set(key, pending);
  }
  return pending;
}

export function glyphSample(text: string) {
  return [...new Set(Array.from(text).filter((ch) => /\p{L}/u.test(ch)))].slice(0, 24).join("");
}
export type FontCoverage = "full" | "partial" | "missing" | "unknown";
const coverageCache = new WeakMap<Document, Map<string, Promise<FontCoverage>>>();
export function fontCoverage(doc: Document, family: string, text: string) {
  const sample = glyphSample(text) || "漢字かな繁體阅读Aa";
  const cache = coverageCache.get(doc) ?? new Map<string, Promise<FontCoverage>>();
  coverageCache.set(doc, cache);
  const key = JSON.stringify([family, sample]);
  const prior = cache.get(key);
  if (prior) return prior;
  if (cache.size >= 128) cache.delete(cache.keys().next().value!);
  const pending = measureCoverage(doc, family, sample).catch(() => {
    cache.delete(key);
    return "unknown" as const;
  });
  cache.set(key, pending);
  return pending;
}
async function measureCoverage(
  doc: Document,
  family: string,
  sample: string,
): Promise<FontCoverage> {
  const a = '"Source Han Serif SC",serif',
    b = '"GenRyuMin",monospace';
  await Promise.all([a, b].map((name) => doc.fonts.load("36px " + name, sample)));
  const canvas = doc.createElement("canvas");
  canvas.width = 48;
  canvas.height = 48;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return "unknown";
  function pixels(font: string, ch: string) {
    ctx!.clearRect(0, 0, 48, 48);
    ctx!.font = "36px " + font;
    ctx!.fillText(ch, 2, 38);
    return ctx!.getImageData(0, 0, 48, 48).data;
  }
  function same(x: string, y: string, ch: string) {
    const first = pixels(x, ch),
      second = pixels(y, ch);
    return first.every((n, i) => n === second[i]);
  }
  let checked = 0,
    covered = 0;
  for (const ch of sample) {
    if (same(a, b, ch)) continue;
    checked++;
    if (same(family + "," + a, family + "," + b, ch)) covered++;
  }
  return !checked ? "unknown" : covered === checked ? "full" : covered ? "partial" : "missing";
}

/**
 * Measure ink bounding-box height against Source Han Serif SC on common CJK glyphs
 * so imported/system fonts optically match built-in fonts (`0.88–1.15`).
 */
export async function measureFontOpticalScale(
  doc: Document,
  fontKey: string,
  cssFamily: string,
): Promise<number> {
  const existing = readJsonStore<Record<string, number>>(autoScalesKey, {})[fontKey];
  if (typeof existing === "number" && Number.isFinite(existing))
    return clampCustomFontScale(existing);
  const sample = "国明永书阅读微光";
  try {
    const baseline = '"Source Han Serif SC", serif';
    await Promise.all([
      doc.fonts.load("40px " + baseline, sample),
      doc.fonts.load("40px " + cssFamily, sample),
    ]);
    const canvas = doc.createElement("canvas");
    canvas.width = 64;
    canvas.height = 64;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return 1;
    const inkHeight = (family: string) => {
      let sum = 0;
      let count = 0;
      for (const ch of sample) {
        ctx.clearRect(0, 0, 64, 64);
        ctx.font = `40px ${family}`;
        ctx.fillText(ch, 8, 48);
        const data = ctx.getImageData(0, 0, 64, 64).data;
        let top = 64;
        let bottom = -1;
        for (let y = 0; y < 64; y++) {
          for (let x = 0; x < 64; x++) {
            if ((data[(y * 64 + x) * 4 + 3] ?? 0) > 24) {
              if (y < top) top = y;
              if (y > bottom) bottom = y;
            }
          }
        }
        if (bottom >= top) {
          sum += bottom - top + 1;
          count++;
        }
      }
      return count ? sum / count : 0;
    };
    const refH = inkHeight(baseline);
    const targetH = inkHeight(cssFamily);
    if (refH > 8 && targetH > 8) {
      const ratio = clampCustomFontScale(refH / targetH);
      setAutoFontScale(fontKey, ratio);
      return ratio;
    }
  } catch {
    /* fall back to 1 */
  }
  return 1;
}

export const missingFont = "字体不可用，已使用默认字体。原选择已保留。";
export async function ensureFace(font: ReadingFontPreset, doc = document) {
  const item = selectedLocalFont(font.key);
  if (item) {
    await registerFaces(doc, font.key, item.faces);
    void measureFontOpticalScale(doc, font.key, faceFamily(font));
    return;
  }
  if (font.source !== "custom") return;
  const faces = await doc.fonts.load("18px " + faceFamily(font));
  if (!faces.length) throw new Error(missingFont);
  void measureFontOpticalScale(doc, font.key, faceFamily(font));
}
export function faceFamily(font: ReadingFontPreset) {
  return font.cssFamily.replace(/,\s*var\(--font-body-serif\)$/, "");
}

const previews = new Map<string, number>();

export async function previewFamily(group: LocalFontFamilyGroup) {
  const loaded = await registerFaces(document, group.key, group.faces);
  const font: ReadingFontPreset = {
    key: group.key,
    label: group.family,
    source: "system",
    sample: "",
    opticalScale: 1,
    cssFamily: '"PSLocal_' + group.key + '", var(--font-body-serif)',
    weights: group.weights,
    isVariable: group.isVariable,
    ...(group.weightMin ? { weightMin: group.weightMin } : {}),
    ...(group.weightMax ? { weightMax: group.weightMax } : {}),
    stretches: group.stretches,
  };
  previews.set(group.key, (previews.get(group.key) ?? 0) + 1);
  let released = false;
  return {
    font,
    save() {
      return saveLocalFamily(group);
    },
    release() {
      if (released) return;
      released = true;
      const remaining = (previews.get(group.key) ?? 1) - 1;
      if (remaining) {
        previews.set(group.key, remaining);
        return;
      }
      previews.delete(group.key);
      if (!selectedLocalFont(group.key)) {
        for (const face of loaded) document.fonts.delete(face);
        registered.get(document)?.delete(group.key);
      }
    },
  };
}

export async function previewFace(f: LocalFace) {
  if (!validFace(f)) throw new Error("字体名称无效");
  const group = groupLocalFaces([f])[0];
  if (!group) throw new Error("字体名称无效");
  return previewFamily(group);
}

export function useReaderFont(
  key: string,
  fonts: readonly ReadingFontPreset[],
  notify: (message: string) => void,
) {
  const candidate = findReadingFont(fonts, key);
  const bundled = READING_FONT_PRESETS.find((font) => font.key === key);
  const [ready, setReady] = useState<ReadingFontPreset>();
  const last = useRef("");
  const report = useRef(notify);
  useEffect(() => {
    report.current = notify;
  }, [notify]);
  useEffect(() => {
    if (bundled) return;
    let active = true;
    const fail = () => {
      if (active && last.current !== key) {
        last.current = key;
        report.current(missingFont);
      }
    };
    if (!candidate) fail();
    else
      void ensureFace(candidate).then(() => {
        if (active) {
          last.current = "";
          setReady(candidate);
        }
      }, fail);
    return () => {
      active = false;
    };
  }, [bundled, key, candidate]);
  return bundled ?? (ready === candidate ? ready : undefined) ?? READING_FONT_PRESETS[0]!;
}

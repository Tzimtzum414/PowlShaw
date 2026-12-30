import { useEffect, useMemo, useRef, useState } from "react";
import { clampCustomFontScale } from "@powlshaw/reader-core";
import { READING_FONT_PRESETS, type ReadingFontPreset, type ReadingFontVariant } from "./v3-tokens";
import type { CustomReadingFont, FontImportFailure, ReaderParagraph } from "../ports/types";

export interface LocalFace extends FaceEvidence {
  localKey?: string;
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

const cjk = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u{20000}-\u{2a6df}]/u;
const endCjk = new RegExp(cjk.source + "$", "u");
const sourceHan = /^(?:Noto|Source[ _-]*Han)/;
const regions = ["简繁", "简", "繁", "SC", "TC", "HK", "JP", "CN", "TW", "KR"];
const canonicalBases = [
  "Source Han Sans",
  "Source Han Serif",
  "Source Han Mono",
  "Noto Sans",
  "Noto Serif",
  "Noto Sans CJK",
  "Noto Serif CJK",
];

export function hasCjkText(s: string): boolean {
  return cjk.test(s);
}

function foldTokens(s: string) {
  // All replacements preserve UTF-16 offsets into the original display name.
  return s
    .replace(/[！-～]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(
      /[極細體纖規標準圓書濃簡]/g,
      (ch) => "极细体纤规标准圆书浓简"["極細體纖規標準圓書濃簡".indexOf(ch)]!,
    );
}

function contextOf(s: string) {
  return {
    east: cjk.test(s) || sourceHan.test(s) || /^(?:DF|FZ|FW|HY|DynaFont|Hira)/.test(s),
    dyna: /^(?:华康|華康|DynaFont|DFP?Song)/.test(s),
    founder: /^(?:方正FW|FZFW)/.test(s),
    hy: /^(?:HY|汉仪|漢儀)/.test(s),
  };
}

type Context = ReturnType<typeof contextOf>;
type Weight = { code: string; weight: number; weak?: boolean };
type Tokens = {
  explicit?: Weight;
  region?: string;
  proportional?: boolean;
  edition?: string;
  set?: string;
  encoding?: string;
  hyW?: boolean;
  italic?: boolean;
  width?: string;
};
type ParsedName = Tokens & { base: string };

const weightAliases: readonly [number, string][] = [
  [100, "Thin 极细体 极细 T"],
  [200, "ExtraLight UltraLight 特细体 特细 纤细体 纤细 EL UL"],
  [300, "Light 细体 L"],
  [400, "Regular Normal Roman Book 常规体 常规 标准体 标准 准圆 正体 书体 R"],
  [500, "Medium 中等体 中等 中黑 M"],
  [600, "SemiBold DemiBold Demi 中粗 半粗体 半粗 SB DB"],
  [700, "Bold 粗体 B"],
  [800, "ExtraBold UltraBold 特粗体 特粗 EB UB"],
  [900, "Black Heavy 极粗体 极粗 浓黑 重黑 H"],
];
const weightsByAlias = new Map(
  weightAliases.flatMap(([weight, names]) =>
    names.split(" ").map((name) => [name.toLowerCase(), weight] as const),
  ),
);
const weightSuffix = new RegExp(
  "(" +
    [...weightsByAlias.keys()]
      .sort((a, b) => b.length - a.length)
      .map((alias) => alias.replace(/^(extra|ultra|semi|demi)(?=light|bold)/, "$1[ _-]*"))
      .join("|") +
    ")$",
  "i",
);
const trimSeparators = (s: string) => s.replace(/[ _-]+$/, "");

function nextSuffix(s: string, ctx: Context, style: boolean): [string, Tokens] | undefined {
  const boundary = (base: string) => /[ _-]$/.test(base) || (style && !base);
  const wSuffix = (text: string) => {
    const match = /w(0?[1-9]|1[0-2])$/i.exec(text);
    if (!match) return;
    const prefix = text.slice(0, match.index);
    const n = Number(match[1]);
    if (!ctx.east && (n >= 10 || (match[0][0] !== "W" && !boundary(prefix)))) return;
    return { prefix, explicit: { code: match[0].toUpperCase(), weight: Math.min(n * 100, 900) } };
  };
  // Reserve both tails even when the foundry guard fails. GB5 must never become B5.
  if (s.endsWith("GB5")) {
    if (ctx.dyna && s.endsWith("-GB5")) return [s.slice(0, -4), { encoding: "GB5" }];
    return;
  }
  if (s.endsWith("LB")) {
    const base = s.slice(0, -2);
    if (ctx.founder && boundary(base)) return [base, { explicit: { code: "LB", weight: 450 } }];
    return;
  }
  if (ctx.dyna && s.endsWith("P")) {
    const w = wSuffix(s.slice(0, -1));
    if (w && s[w.prefix.length] === "W")
      return [w.prefix, { explicit: w.explicit, proportional: true }];
  }
  const prop = /\( *P *\)$/i;
  if (prop.test(s)) {
    const base = s.replace(prop, "");
    if (ctx.east || wSuffix(trimSeparators(base.replace(/-[AB]$/i, ""))))
      return [base, { proportional: true }];
  }
  if (/-[AB]$/i.test(s)) {
    const base = s.slice(0, -2);
    if (wSuffix(trimSeparators(base.replace(prop, ""))))
      return [base, { edition: s.slice(-1).toUpperCase() }];
  }
  for (const set of ["Pr6N", "ProN", "StdN", "Pro", "Std"]) {
    const base = s.slice(0, -set.length);
    if (
      ctx.east &&
      s.slice(-set.length).toLowerCase() === set.toLowerCase() &&
      (boundary(base) || endCjk.test(base) || /[A-Z]/.test(s[base.length]!))
    )
      return [base, { set }];
  }
  const enc = /(?:GB18030|GB2312|GBK|GB|B5)$/i.exec(s);
  if (enc) {
    const base = s.slice(0, enc.index);
    const encoding = enc[0].toUpperCase();
    if (
      (boundary(base) && encoding !== "B5") ||
      (ctx.east && (boundary(base) || enc[0] === encoding))
    ) {
      return [base, { encoding }];
    }
  }
  if (ctx.hy) {
    if (s.endsWith("W")) return [s.slice(0, -1), { hyW: true }];
    const code = /(?:55|65)[JS]$/i.exec(s)?.[0].toUpperCase();
    if (code) return [s.slice(0, -3), { explicit: { code, weight: code[0] === "5" ? 400 : 500 } }];
  }
  for (const region of regions) {
    if (s.slice(-region.length).toUpperCase() !== region) continue;
    const base = s.slice(0, -region.length);
    if (
      cjk.test(region)
        ? contextOf(base).east || (style && ctx.east)
        : boundary(base) || endCjk.test(base) || sourceHan.test(base)
    )
      return [base, { region }];
  }
  const attr = /(?:Italic|Oblique|斜体|Condensed|Narrow|窄|Expanded|Extended|Wide|宽)$/i.exec(s);
  if (attr) {
    const base = s.slice(0, attr.index);
    if (
      boundary(base) ||
      (cjk.test(attr[0]) && endCjk.test(base)) ||
      (ctx.east && /^[A-Z]/.test(attr[0]))
    ) {
      if (/^(italic|oblique|斜体)$/i.test(attr[0])) return [base, { italic: true }];
      return [base, { width: /^(condensed|narrow|窄)$/i.test(attr[0]) ? "窄体" : "宽体" }];
    }
  }
  const w = wSuffix(s);
  if (w) return [w.prefix, { explicit: w.explicit }];
  const match = weightSuffix.exec(s);
  if (!match) return;
  const base = s.slice(0, match.index);
  const token = match[0];
  const alias = token.toLowerCase().replace(/[ _-]/g, "");
  const weight = weightsByAlias.get(alias)!;
  if (!boundary(base)) {
    if (cjk.test(token)) {
      if (/^(准圆|正体|书体|中黑|中粗|浓黑|重黑)$/.test(token)) return;
    } else if (alias.length <= 2) {
      const joined =
        endCjk.test(base) ||
        (ctx.east && /[a-z0-9]$/.test(base)) ||
        (/^FZ/.test(base) && /[a-z0-9]K$/.test(base)) ||
        (sourceHan.test(base) && regions.some((r) => base.toUpperCase().endsWith(r)));
      if (!joined || token !== token.toUpperCase()) return;
    } else if (!ctx.east || !/^[A-Z]/.test(token)) return;
  }
  return [
    base,
    {
      explicit: {
        code: fontWeightCode(weight),
        weight,
        weak: /^(regular|normal|常规体?)$/.test(alias),
      },
    },
  ];
}

// Mirror system_fonts.rs. A conflicting suffix or a seventeenth cut rolls
// back the whole parse so ambiguous model names never lose their identity.
function parseName(
  raw: string,
  source: "name" | "file" | "style" = "name",
  inherited?: Context,
): ParsedName {
  if (
    !raw ||
    raw.length > 512 ||
    /[\p{Cc}:";{}\\/<>]/u.test(raw) ||
    /^PowlShaw(?:Custom|Group)_/.test(raw.trim()) ||
    new TextEncoder().encode(raw).length > 512
  )
    return { base: "" };
  const original = raw.replace(/[ \u00a0\u3000]+/g, " ").trim();
  let clean = foldTokens(original)
    .replace(/\.(?:ttf|otf|ttc|otc|woff2?)$/i, "")
    .trimEnd()
    .replace(/[ _-]+v[0-9]+(?:\.[0-9]+)*$/i, "");
  if (source === "file" && clean.startsWith("FZFW")) clean = clean.replace(/--GB1-0$/, "");
  const ctx = contextOf(clean);
  if (inherited) {
    for (const field of Object.keys(ctx) as (keyof Context)[]) ctx[field] ||= inherited[field];
  }
  let rest = clean;
  const tokens: Tokens = {};
  for (let cuts = 0; cuts <= 16; cuts++) {
    const suffix = nextSuffix(rest, ctx, source === "style");
    if (!suffix) break;
    const [prefix, token] = suffix;
    const base = trimSeparators(prefix);
    if (!(source === "style" && !base) && [...base.replace(/[ _-]/g, "")].length < 2) break;
    const conflict =
      token.explicit &&
      tokens.explicit &&
      !tokens.explicit.weak &&
      tokens.explicit.code !== token.explicit.code;
    if (
      cuts === 16 ||
      conflict ||
      (["region", "set", "edition", "encoding", "width"] as const).some(
        (k) => token[k] && tokens[k] && token[k] !== tokens[k],
      )
    )
      return { base: original.slice(0, clean.length) };
    Object.assign(tokens, token);
    rest = base;
  }
  const base = original.slice(0, rest.length);
  const compact = base.toLowerCase().replace(/[ _-]/g, "");
  return {
    ...tokens,
    base:
      canonicalBases.find((value) => value.toLowerCase().replaceAll(" ", "") === compact) ?? base,
  };
}

function familyOf(name: ParsedName, region = name.region) {
  return region ? `${name.base} ${region}` : name.base;
}

export function canonicalFamilyName(raw: string): string {
  return familyOf(parseName(raw, "file")) || raw.trim();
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
  const zh = code === "LB" && weight === 450 ? "450" : fontWeightZh(weight);
  return `${code} · ${zh}${italic ? " · 斜体" : ""}`;
}

type NameField = string | { cjk?: string | null; latin?: string | null };
type FaceEvidence = {
  name16?: NameField;
  name1?: NameField;
  name17?: NameField;
  name2?: NameField;
  name4?: NameField;
  name6?: NameField;
  family?: string;
  familyGroup?: string;
  originalFamily?: string;
  fullName?: string;
  postscriptName?: string;
  name?: string;
  fileName?: string;
  style?: string;
  subfamily?: string;
  weight?: number;
  rawWeight?: number | null;
  italic?: boolean;
  faceCount?: number;
  faceIndex?: number;
  variantLabel?: string;
  variantCode?: string;
  tags?: readonly string[];
};

function names(field?: NameField) {
  if (!field) return [];
  return typeof field === "string"
    ? [field]
    : [field.cjk, field.latin].filter((s): s is string => !!s);
}

function describeVariant(
  evidence: ParsedName[],
  title: ParsedName,
  raw?: number | null,
  slanted?: boolean,
) {
  const fixed =
    raw && Number.isInteger(raw) && raw > 0 && raw <= 1000 && raw !== 400 ? raw : undefined;
  const matched = evidence.find(
    ({ explicit: w }) => w && !w.weak && (!fixed || w.weight === fixed),
  )?.explicit;
  const weight = fixed ?? matched?.weight ?? 400;
  const code = matched?.code ?? fontWeightCode(weight);
  const qualified = evidence.filter(({ explicit: w }) => !w || w.weak || w.weight === weight);
  const pair = qualified.find((p) => p.proportional || p.edition);
  const enc = qualified.find((p) => p.encoding);
  const tags = [
    pair?.proportional && "P",
    pair?.edition,
    qualified.find((p) => p.set)?.set,
    enc && (!enc.base || enc.base.toLowerCase() === title.base.toLowerCase()) && enc.encoding,
    qualified.some((p) => p.hyW) && "W",
  ].filter((tag): tag is string => !!tag);
  const italic = slanted ?? qualified.some((p) => p.italic);
  const width = qualified.find((p) => p.width)?.width;
  const label =
    formatFontVariantLabel(weight, code) +
    (tags.length ? ` (${tags.join(" · ")})` : "") +
    (italic ? " · 斜体" : "") +
    (width ? ` · ${width}` : "");
  return { weight, code, label, tags, italic, width };
}

export function extractExplicitVariant(
  raw: string,
): { code: string; label: string; weight: number } | null {
  const parsed = parseName(raw, "file");
  if (!parsed.explicit) return null;
  const { code, label, weight } = describeVariant([parsed], parsed);
  return { code, label, weight };
}

function resolveFace(face: FaceEvidence) {
  const parse = (values: (string | undefined)[], source: "file" | "name" = "name") =>
    [...new Set(values)].map((value) => parseName(value ?? "", source)).filter((p) => p.base);
  const families = parse([
    ...names(face.name16),
    ...names(face.name1),
    face.familyGroup,
    face.family,
    face.originalFamily,
  ]);
  const full = parse([...names(face.name4), face.fullName]);
  const ps = parse([...names(face.name6), face.postscriptName], "file");
  const collection = (face.faceCount ?? 0) > 1 || /\.(?:ttc|otc)$/i.test(face.fileName ?? "");
  // A collection stem is only a last-resort display hint for unnamed files.
  const file =
    collection && (families.length || full.length || ps.length)
      ? []
      : parse([face.fileName, face.name], "file");
  const titles = [...families, ...file, ...full, ...ps];
  const region = titles.find((p) => p.region)?.region;
  const compatible = (p: ParsedName) => !p.region || p.region === region;
  const title = [...families, ...file].find((p) => compatible(p) && hasCjkText(p.base)) ??
    titles.find(compatible) ?? { base: face.name || face.family || "" };
  const latin = families.find((p) => compatible(p) && !hasCjkText(p.base));
  const family = familyOf(title, region);
  const subtitle = hasCjkText(title.base) && latin ? familyOf(latin) : undefined;
  const ctx = contextOf("");
  for (const p of families.filter(compatible)) {
    const own = contextOf(foldTokens(p.base));
    for (const key of Object.keys(ctx) as (keyof Context)[]) ctx[key] ||= own[key];
  }
  const styles = (fields: string[]) => fields.map((value) => parseName(value, "style", ctx));
  const evidence = [
    ...styles(names(face.name17)),
    ...file,
    ...families,
    ...full,
    ...styles([...names(face.name2), face.subfamily ?? face.style ?? ""]),
    ...ps,
  ].filter(compatible);
  // The native parser sees the original filename before sanitization.
  // Recover a lost code only after checking the face's own raw evidence.
  if (face.variantCode && face.variantCode !== "R") {
    const [hint] = styles([face.variantCode]);
    if (hint?.explicit) evidence.push(hint);
  }
  const raw = "rawWeight" in face || face.name16 || face.name1 ? face.rawWeight : face.weight;
  const variant = describeVariant(evidence, title, raw, face.italic);
  if (
    face.tags?.length &&
    face.variantCode === variant.code &&
    face.variantLabel &&
    !variant.tags.length &&
    face.tags.every((tag) => tagOrder.includes(tag))
  ) {
    return { family, subtitle, ...variant, tags: [...face.tags], label: face.variantLabel };
  }
  return { family, subtitle, ...variant };
}

export function weightOf(f: Pick<LocalFace, "style" | "fullName"> & FaceEvidence) {
  return resolveFace(f).weight;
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

const tagOrder = [
  "P",
  "A",
  "B",
  "Pr6N",
  "ProN",
  "StdN",
  "Pro",
  "Std",
  "GB18030",
  "GB2312",
  "GBK",
  "GB",
  "B5",
  "GB5",
  "W",
];
const orderText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const normalStretch = (stretch?: number | string) =>
  !stretch || stretch === "normal" || stretch === 100 || stretch === "100%";

function customFace(file: CustomReadingFont) {
  return { ...resolveFace(file), file };
}

type CustomFace = ReturnType<typeof customFace>;

function compareTags(a: readonly string[], b: readonly string[]) {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const delta = tagOrder.indexOf(a[i]!) - tagOrder.indexOf(b[i]!);
    if (delta) return delta;
  }
  return a.length - b.length;
}

function compareFaces(a: CustomFace, b: CustomFace) {
  const w = (code: string) => (code.startsWith("W") ? Number(code.slice(1)) : 0);
  return (
    a.weight - b.weight ||
    Number(a.italic) - Number(b.italic) ||
    Number(normalStretch(b.file.stretch)) - Number(normalStretch(a.file.stretch)) ||
    w(a.code) - w(b.code) ||
    orderText(a.code, b.code) ||
    compareTags(a.tags, b.tags) ||
    orderText(String(a.file.stretch ?? ""), String(b.file.stretch ?? "")) ||
    orderText(a.file.fileName, b.file.fileName) ||
    (a.file.faceIndex ?? 0) - (b.file.faceIndex ?? 0) ||
    orderText(a.file.id, b.file.id)
  );
}

// Group by parsed family only. The sorted physical IDs drive preview, CSS slots
// and removal tie-breaking, including multiple variants at the same weight.
export function groupCustomFonts(fonts: readonly CustomReadingFont[]) {
  const byFamily = new Map<string, CustomFace[]>();
  const seen = new Set<string>();
  for (const font of fonts) {
    if (seen.has(font.id)) continue;
    seen.add(font.id);
    const face = customFace(font);
    const key = face.family.toLowerCase();
    const group = byFamily.get(key) ?? [];
    group.push(face);
    byFamily.set(key, group);
  }
  return Array.from(byFamily.values(), (faces) => {
    faces.sort(compareFaces);
    const primary =
      faces.find((f) => !f.italic && f.weight === 400) ?? faces.find((f) => !f.italic) ?? faces[0]!;
    const label = faces.map((f) => f.family).sort()[0]!;
    const subtitle = faces
      .map((f) => f.subtitle)
      .filter(Boolean)
      .sort()[0];
    return { label, subtitle, primary, faces };
  });
}

function faceIdentity(face: LocalFace) {
  return JSON.stringify([
    face.family,
    face.fullName,
    face.postscriptName,
    face.faceIndex,
    face.variantLabel,
    face.weight,
    face.stretch,
    face.italic,
    face.weightMin,
    face.weightMax,
  ]);
}

function localFace(face: LocalFace) {
  const variant = resolveFace(face);
  return {
    ...face,
    familyGroup: variant.family,
    variantLabel: variant.label,
    variantCode: variant.code,
    weight: variant.weight,
    stretch: stretchOf(face),
    italic: variant.italic,
  };
}

export function groupLocalFaces(faces: readonly LocalFace[]): LocalFontFamilyGroup[] {
  const byFamily = new Map<string, LocalFace[]>();
  for (const face of faces) {
    if (!validFace(face)) continue;
    const resolved = localFace(face);
    const key = resolved.familyGroup.toLowerCase();
    const list = byFamily.get(key) ?? [];
    list.push(resolved);
    byFamily.set(key, list);
  }
  const groups: LocalFontFamilyGroup[] = [];
  for (const list of byFamily.values()) {
    const family = list.map((f) => f.familyGroup!).sort()[0]!;
    list.sort(
      (a, b) =>
        a.weight! - b.weight! ||
        Number(a.italic) - Number(b.italic) ||
        orderText(a.variantLabel!, b.variantLabel!) ||
        orderText(a.fullName, b.fullName),
    );
    const upright = list.filter((f) => !f.italic);
    const sorted = upright.length ? upright : list;
    const weights = [...new Set(sorted.map((f) => f.weight!))];
    const stretches = [...new Set(list.map((f) => f.stretch!))];
    const variableFace = sorted.find((f) => f.isVariable && f.weightMin && f.weightMax);
    const defaultFace =
      sorted.find((f) => f.weight === 400 && f.stretch === "normal") ??
      sorted.find((f) => f.weight === 400) ??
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
  const dedup = new Map<string, { face: LocalFace; weight: number }>();
  for (const face of merged) {
    const resolved = localFace(face);
    const id = faceIdentity(resolved);
    if (!dedup.has(id)) dedup.set(id, { face, weight: resolved.weight });
  }
  return [...dedup.values()]
    .sort((a, b) => a.face.family.localeCompare(b.face.family, "zh") || a.weight - b.weight)
    .map(({ face }) => face);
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
    // The family key remains the default selection. Only give other faces
    // independent keys when local() has a distinct name to address them by.
    faces: savedFaces(group),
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

function savedFaces(group: LocalFontFamilyGroup): readonly LocalFace[] {
  const names = new Set<string>();
  const selectable = [group.defaultFace, ...group.faces].filter((face) => {
    const name = face.postscriptName || face.fullName;
    if (names.has(name)) return false;
    names.add(name);
    return true;
  });
  if (selectable.length === new Set(selectable.map((face) => face.weight)).size) return group.faces;
  const keys = new Map(
    selectable.map((face) => [
      face,
      face === group.defaultFace
        ? group.key
        : familyKeySync(JSON.stringify([group.key, faceIdentity(face)])),
    ]),
  );
  return group.faces.map((face) => {
    const localKey = keys.get(face);
    return localKey ? { ...face, localKey } : face;
  });
}

export function familyRecordToPreset(record: SavedLocalFamilyRecord): ReadingFontPreset {
  const variants: ReadingFontVariant[] = [];
  for (const face of record.faces) {
    const key = face.localKey;
    if (!key || !/^[a-f0-9]{32}$/.test(key) || !validFace(face)) continue;
    const { weight, code, label } = resolveFace(face);
    variants.push({
      key,
      fontKey: key,
      weight,
      code,
      label,
      cssFamily: `"PSLocal_${key}", var(--font-body-serif)`,
    });
  }
  return {
    key: record.key,
    label: record.family,
    source: "system",
    sample: "",
    opticalScale: 1,
    cssFamily: '"PSLocal_' + record.key + '", var(--font-body-serif)',
    weights: record.weights.length ? record.weights : [400],
    ...(variants.length > 1 ? { variants } : {}),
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
  const records = listSavedLocalFamilies();
  const savedFamily = records.find((entry) => entry.key === key);
  if (savedFamily) {
    return {
      face: savedFamily.faces.find((face) => face.localKey === key) ?? savedFamily.faces[0]!,
      faces: savedFamily.faces,
      font: familyRecordToPreset(savedFamily),
    };
  }
  for (const record of records) {
    const face = record.faces.find((item) => item.localKey === key && validFace(item));
    if (face) return { face, faces: [face], font: preset(key, face) };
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

import { collectPreferredFontIds, removalFallbacks, saveRemovalFallbacks } from "./font-aliases";
export { collectPreferredFontIds };

export function formatFontImportNotice({
  imported,
  skippedDuplicates = 0,
  failures = 0,
}: {
  imported: number;
  skippedDuplicates?: number;
  failures?: number | readonly FontImportFailure[];
}): string {
  const count = typeof failures === "number" ? failures : failures.length;
  if (!imported && !count && !skippedDuplicates) return "";
  if (!imported && !count && skippedDuplicates === 1) return "该字体已存在";
  const summary = [
    (imported || !skippedDuplicates) && `已导入 ${imported} 款字体`,
    skippedDuplicates && `已跳过 ${skippedDuplicates} 个重复字体`,
    count && `另有 ${count} 个文件未导入`,
  ]
    .filter(Boolean)
    .join("，");
  if (typeof failures === "number" || !failures.length) return summary;
  return [summary + "：", ...failures.map(({ name, reason }) => `${name} · ${reason}`)].join("\n");
}

// Call with the pre-removal snapshot only after the batch commit succeeds.
// A failed storage write still leaves a usable projection for this session.
export function recordFontRemovalFallbacks(
  fonts: readonly CustomReadingFont[],
  removedIds: readonly string[],
): boolean {
  const removed = new Set(removedIds);
  const fallback = new Map(Object.entries(removalFallbacks()));
  const replacements = new Map<string, string>();
  for (const { faces } of groupCustomFonts(fonts)) {
    const survivors = faces.filter(({ file }) => !removed.has(file.id));
    for (const { file, weight } of faces) {
      if (!removed.has(file.id)) continue;
      let distance = Infinity;
      let target = "default";
      for (const sibling of survivors) {
        const delta = Math.abs(sibling.weight - weight);
        if (delta < distance) {
          distance = delta;
          target = sibling.file.id;
        }
      }
      for (const id of [file.id, ...(file.aliasIds ?? [])]) replacements.set(id, target);
    }
  }
  for (const [id, target] of fallback) fallback.set(id, replacements.get(target) ?? target);
  for (const [id, target] of replacements) fallback.set(id, target);
  const next = Object.fromEntries(fallback);
  return saveRemovalFallbacks(next);
}

type Resource = {
  readonly url?: string;
  readonly aliasIds?: readonly string[];
  readonly faceIndex?: number;
  readonly descriptors?: string;
};
type ResolvedFont = ReadingFontPreset & Resource;
const fontIndexes = new WeakMap<readonly ReadingFontPreset[], Map<string, ResolvedFont>>();

function fontIndex(fonts: readonly ReadingFontPreset[]) {
  const cached = fontIndexes.get(fonts);
  if (cached) return cached;
  const index = new Map<string, ResolvedFont>();
  for (const font of fonts) if (!index.has(font.key)) index.set(font.key, font);
  for (const font of fonts) {
    for (const variant of font.variants ?? []) {
      if (index.has(variant.fontKey)) continue;
      const resource: ReadingFontVariant &
        Resource &
        Pick<ReadingFontPreset, "isVariable" | "weightMin" | "weightMax"> = variant;
      const selected = { ...font, ...resource, key: variant.fontKey, label: font.label };
      // A static sibling must not inherit the primary file's variable axes.
      if (font.source === "custom" && !resource.isVariable) {
        delete selected.isVariable;
        delete selected.weightMin;
        delete selected.weightMax;
      }
      index.set(variant.fontKey, selected);
    }
  }
  // Live file and system keys always win over historical content aliases.
  for (const font of [...index.values()]) {
    if (font.source !== "custom") continue;
    for (const alias of font.aliasIds ?? []) if (!index.has(alias)) index.set(alias, font);
  }
  fontIndexes.set(fonts, index);
  return index;
}

export function findReadingFont(
  fonts: readonly ReadingFontPreset[],
  key: string,
): ResolvedFont | undefined {
  return fontIndex(fonts).get(key);
}

export function resolveFontAlias(
  fonts: readonly CustomReadingFont[] | readonly ReadingFontPreset[],
  rawKey: string,
): string {
  const live = (key: string) => {
    if (fonts[0] && "key" in fonts[0])
      return findReadingFont(fonts as readonly ReadingFontPreset[], key)?.key;
    const files = fonts as readonly CustomReadingFont[];
    return files.find((f) => f.id === key)?.id ?? files.find((f) => f.aliasIds?.includes(key))?.id;
  };
  const resolved = live(rawKey);
  if (resolved) return resolved;
  const table = removalFallbacks();
  const seen = new Set<string>();
  let key = rawKey;
  while (Object.hasOwn(table, key)) {
    if (seen.has(key)) return "default";
    seen.add(key);
    key = table[key]!;
    const target = live(key);
    if (target) return target;
  }
  return key;
}

const registered = new WeakMap<Document, Map<string, Promise<FontFace[]>>>();

function registerFaces(doc: Document, key: string, faces: readonly LocalFace[]) {
  const map = registered.get(doc) ?? new Map<string, Promise<FontFace[]>>();
  registered.set(doc, map);
  let pending = map.get(key);
  if (!pending) {
    const slots = new Set<string>();
    const unique = faces.filter(validFace).filter((face) => {
      const slot = JSON.stringify([
        weightOf(face),
        isItalicFace(face),
        stretchOf(face),
        face.weightMin,
        face.weightMax,
      ]);
      if (slots.has(slot)) return false;
      slots.add(slot);
      return true;
    });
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
export async function ensureFace(
  font: Pick<ReadingFontPreset, "key" | "source" | "cssFamily">,
  doc = document,
) {
  const item = font.source === "system" ? selectedLocalFont(font.key) : undefined;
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
export function faceFamily(font: Pick<ReadingFontPreset, "cssFamily">) {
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

const pendingFaces = new WeakMap<Document, Map<string, Promise<void>>>();

function loadReaderFace(
  doc: Document,
  loadKey: string,
  font: Pick<ReadingFontPreset, "source" | "key" | "cssFamily">,
) {
  const pending = pendingFaces.get(doc) ?? new Map<string, Promise<void>>();
  pendingFaces.set(doc, pending);
  let load = pending.get(loadKey);
  if (!load) {
    load = ensureFace(font, doc).finally(() => pending.delete(loadKey));
    pending.set(loadKey, load);
  }
  return load;
}

export function useReaderFont(
  key: string,
  fonts: readonly ReadingFontPreset[],
  notify: (message: string) => void,
) {
  const resolvedId = resolveFontAlias(fonts, key);
  const candidate = useMemo(() => findReadingFont(fonts, resolvedId), [fonts, resolvedId]);
  const bundled = READING_FONT_PRESETS.find((font) => font.key === resolvedId);
  const source = candidate?.source;
  const cssFamily = candidate?.cssFamily;
  const loadKey =
    candidate && !bundled
      ? JSON.stringify([
          source,
          resolvedId,
          cssFamily,
          candidate.url,
          candidate.faceIndex,
          candidate.descriptors,
        ])
      : undefined;
  const [readyKey, setReadyKey] = useState<string>();
  const last = useRef("");
  const report = useRef(notify);
  useEffect(() => {
    report.current = notify;
  }, [notify]);

  useEffect(() => {
    if (bundled) {
      last.current = "";
      setReadyKey(undefined);
      return;
    }
    let active = true;
    const fail = () => {
      if (active) setReadyKey(undefined);
      if (active && last.current !== resolvedId) {
        last.current = resolvedId;
        report.current(missingFont);
      }
    };
    if (!loadKey || !source || !cssFamily) fail();
    else {
      void loadReaderFace(document, loadKey, { source, key: resolvedId, cssFamily }).then(() => {
        if (active) {
          last.current = "";
          setReadyKey(loadKey);
        }
      }, fail);
    }
    return () => {
      active = false;
    };
  }, [bundled, resolvedId, source, cssFamily, loadKey]);
  return bundled ?? (readyKey === loadKey ? candidate : undefined) ?? READING_FONT_PRESETS[0]!;
}

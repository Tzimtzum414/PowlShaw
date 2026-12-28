import { useEffect, useRef, useState } from "react";
import { READING_FONT_PRESETS, type ReadingFontPreset } from "./v3-tokens";
import type { ReaderParagraph } from "../ports/types";

export interface LocalFace {
  family: string;
  fullName: string;
  postscriptName?: string;
  style: string;
  weight?: number;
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
export function weightOf(f: LocalFace) {
  if (f.weight) return f.weight;
  const s = (f.style + " " + f.fullName).replaceAll(/[\s_-]/g, "");
  if (/thin|极细/i.test(s)) return 100;
  if (/(extra|ultra)light/i.test(s)) return 200;
  if (/light|细体/i.test(s)) return 300;
  if (/medium|中黑/i.test(s)) return 500;
  if (/(semi|demi)bold|半粗/i.test(s)) return 600;
  if (/(extra|ultra)bold|特粗/i.test(s)) return 800;
  if (/black|heavy/i.test(s)) return 900;
  return /bold|粗体/i.test(s) ? 700 : 400;
}
export function filterFaces(faces: LocalFace[], query: string) {
  const terms = query.toLocaleLowerCase().trim().split(/\s+/);
  return faces.filter((f) => {
    const text = [f.family, f.fullName, f.postscriptName, f.style, weightOf(f)]
      .join(" ")
      .toLocaleLowerCase();
    return terms.every((t) => text.includes(t));
  });
}
export async function browseFonts(native?: () => Promise<LocalFace[]>) {
  const win = window as Window & { queryLocalFonts?: () => Promise<LocalFace[]> };
  let fonts: LocalFace[] | undefined;
  if (win.isSecureContext && win.queryLocalFonts) {
    try {
      fonts = await win.queryLocalFonts();
    } catch (error) {
      if (
        (error as Error)?.name === "NotAllowedError" ||
        (error as Error)?.name === "SecurityError"
      )
        throw new Error("未获得字体访问权限。可改用导入字体文件。");
      if (!native) throw new Error("无法读取已安装字体，请导入字体文件。");
    }
  } else if (!native) throw new Error("当前环境不支持浏览已安装字体，请导入字体文件。");
  // Chrome can resolve with [] on denial. Never bypass that decision via IPC.
  if (fonts?.length === 0) throw new Error("未读取到字体，请检查字体访问权限或导入字体文件。");
  fonts ??= (await native?.()) ?? [];
  return fonts
    .filter(validFace)
    .sort((a, b) => a.family.localeCompare(b.family, "zh") || weightOf(a) - weightOf(b));
}

const prefix = "ps_v3_local_face_";
function preset(key: string, face: LocalFace): ReadingFontPreset {
  return {
    key,
    label: face.fullName,
    source: "system",
    sample: "",
    opticalScale: 1,
    cssFamily: '"PSLocal_' + key + '", var(--font-body-serif)',
  };
}
export function selectedLocalFont(key: string) {
  if (!/^[a-f0-9]{32}$/.test(key)) return;
  try {
    const face = JSON.parse(localStorage.getItem(prefix + key) ?? "null") as LocalFace;
    if (validFace(face)) return { face, font: preset(key, face) };
  } catch {
    /* a cleared or unavailable store leaves the reference intact */
  }
}
export function sampleSentence(paragraphs?: readonly ReaderParagraph[]) {
  const visible = paragraphs?.filter(
    (p) => !p.hasHeimu && !p.text.includes("[黑幕]") && p.text.trim(),
  );
  const first = (visible?.find((p) => p.text.length >= 12) ?? visible?.[0])?.text.trim();
  return (
    first?.split(/(?<=[。！？!?])|\n/u)[0]?.slice(0, 96) ||
    "雨停了。她问：“第 12 页的那句话，你还记得吗？”"
  );
}

const registered = new WeakMap<Document, Map<string, Promise<FontFace>>>();
function register(doc: Document, key: string, face: LocalFace) {
  const map = registered.get(doc) ?? new Map<string, Promise<FontFace>>();
  registered.set(doc, map);
  let pending = map.get(key);
  if (!pending) {
    const sources = [face.postscriptName, face.fullName, face.family]
      .filter(Boolean)
      .map((name) => "local(" + JSON.stringify(name) + ")")
      .join(",");
    const font = new FontFace("PSLocal_" + key, sources, { weight: "300 700" });
    pending = font.load().then(
      (loaded) => {
        doc.fonts.add(loaded);
        return loaded;
      },
      (error) => {
        map.delete(key);
        throw error;
      },
    );
    map.set(key, pending);
  }
  return pending;
}

// FontFaceSet.check also succeeds when the OS silently supplies missing glyphs.
// Use two different bundled CJK fallbacks. A covered glyph is independent of the fallback.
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

export const missingFont = "字体不可用，已使用默认字体。原选择已保留。";
export async function ensureFace(font: ReadingFontPreset, doc = document) {
  const item = selectedLocalFont(font.key);
  if (item) {
    await register(doc, font.key, item.face);
    return;
  }
  if (font.source !== "custom") return;
  const faces = await doc.fonts.load("18px " + faceFamily(font));
  if (!faces.length) throw new Error(missingFont);
}
export function faceFamily(font: ReadingFontPreset) {
  return font.cssFamily.replace(/,\s*var\(--font-body-serif\)$/, "");
}
const previews = new Map<string, number>();
export async function previewFace(f: LocalFace) {
  if (!validFace(f)) throw new Error("字体名称无效");
  const { family, fullName, style, postscriptName } = f;
  const data = {
    family,
    fullName,
    style,
    ...(postscriptName && { postscriptName }),
    weight: weightOf(f),
  };
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(data)),
  );
  const key = Array.from(new Uint8Array(digest, 0, 16), (n) =>
    n.toString(16).padStart(2, "0"),
  ).join("");
  const loaded = await register(document, key, data);
  const font = preset(key, data);
  previews.set(key, (previews.get(key) ?? 0) + 1);
  let released = false;
  return {
    font,
    save() {
      localStorage.setItem(prefix + key, JSON.stringify(data));
    },
    release() {
      if (released) return;
      released = true;
      const remaining = (previews.get(key) ?? 1) - 1;
      if (remaining) {
        previews.set(key, remaining);
        return;
      }
      previews.delete(key);
      if (!selectedLocalFont(key)) {
        document.fonts.delete(loaded);
        registered.get(document)?.delete(key);
      }
    },
  };
}

export function useReaderFont(
  key: string,
  fonts: readonly ReadingFontPreset[],
  notify: (message: string) => void,
) {
  const candidate = fonts.find((font) => font.key === key);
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

import type { CustomReadingFont } from "../ports/types";

const removalKey = "ps_v3_font_removal_fallbacks_v1";
const fontId = /^[a-f0-9]{32}$/i;
let unsavedFallbacks: Record<string, string> | undefined;

function readFallbackMap(): Record<string, string> {
  if (unsavedFallbacks) return unsavedFallbacks;
  if (typeof localStorage === "undefined") return {};
  try {
    const raw = localStorage.getItem(removalKey);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed as Record<string, unknown>).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    );
  } catch {
    return {};
  }
}

export function removalFallbacks(): Record<string, string> {
  return readFallbackMap();
}

export function saveRemovalFallbacks(next: Record<string, string>): boolean {
  try {
    localStorage.setItem(removalKey, JSON.stringify(next));
    unsavedFallbacks = undefined;
    return true;
  } catch {
    unsavedFallbacks = next;
    return false;
  }
}

export function collectPreferredFontIds(...hints: readonly unknown[]): string[] {
  const ids = new Set<string>();
  function visit(value: unknown) {
    if (ids.size >= 32) return;
    if (typeof value === "string") {
      if (fontId.test(value)) ids.add(value.toLowerCase());
    } else if (Array.isArray(value)) {
      for (const item of value) {
        if (ids.size >= 32) break;
        visit(item);
      }
    } else if (value && typeof value === "object") {
      const prefs = value as {
        typographyV2?: { font?: { family?: string } };
        font?: { family?: string };
        fontFamily?: string;
        fontKey?: string;
      };
      const family =
        prefs.typographyV2?.font?.family ?? prefs.font?.family ?? prefs.fontFamily ?? prefs.fontKey;
      if (typeof family === "string") visit(family);
    }
  }
  visit(hints);
  return [...ids];
}

export function resolveCustomFontAlias(
  fonts: readonly CustomReadingFont[],
  rawKey: string,
): string {
  const live = (key: string) =>
    fonts.find((f) => f.id === key)?.id ?? fonts.find((f) => f.aliasIds?.includes(key))?.id;
  const resolved = live(rawKey);
  if (resolved) return resolved;
  const table = readFallbackMap();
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

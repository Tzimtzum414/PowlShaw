import { fnv1a32Utf8 } from "@powlshaw/contracts";
// Local marks for HTML surfaces without a native notebook. Keep the original
// text nodes intact for selection, margin notes and the pagination engine.
export const markSwatches = {
  red: "#d99c99",
  green: "#88b7a7",
  yellow: "#d7b774",
  gray: "#a5adba",
} as const;

export type LocalMarkPreset = "red" | "green" | "yellow" | "blue";
const day = {
  red: markSwatches.red,
  green: markSwatches.green,
  yellow: markSwatches.yellow,
  blue: markSwatches.gray,
};
const night = { red: "#d7a6a2", green: "#91c0b0", yellow: "#d6bf8a", blue: "#afb6c3" };
const presets = Object.keys(day) as LocalMarkPreset[];
export type LocalMarkPaint = string | { customColor: string } | { color: LocalMarkPreset };
export interface LocalTextMark {
  start: number;
  end: number;
  color: string;
  customColor?: string;
}
export interface AnchoredMark extends LocalTextMark {
  fingerprint: string;
  quote: string;
  prefix: string;
  suffix: string;
}
const validColor = /^#[0-9a-f]{6}$/i;

function presetName(color: string) {
  return color === "gray" ? "blue" : presets.find((key) => key === color);
}

function paintOf(input: LocalMarkPaint) {
  const color =
    typeof input === "string" ? input : "customColor" in input ? input.customColor : input.color;
  if (typeof color !== "string") return null;
  if (typeof input !== "string" && "customColor" in input)
    return validColor.test(color) ? { color, customColor: color } : null;
  const preset = presetName(color);
  if (preset) return { color: preset };
  return validColor.test(color) ? { color } : null;
}

export function localMarkHex(mark: LocalTextMark, dark: boolean) {
  const preset = presetName(mark.color);
  return mark.customColor ?? (preset ? (dark ? night : day)[preset] : mark.color);
}

export function updateLocalMarks(
  input: unknown,
  start: number,
  end: number,
  color: LocalMarkPaint | null,
) {
  const marks: LocalTextMark[] = Array.isArray(input)
    ? input.filter(
        (m) =>
          m &&
          Number.isSafeInteger(m.start) &&
          Number.isSafeInteger(m.end) &&
          m.start >= 0 &&
          m.end > m.start &&
          typeof m.color === "string" &&
          paintOf(m.color) &&
          (m.customColor === undefined ||
            (typeof m.customColor === "string" && validColor.test(m.customColor))),
      )
    : [];
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !(end > start && start >= 0))
    return marks;
  const paint = color === null ? null : paintOf(color);
  if (color !== null && !paint) return marks;
  const result: LocalTextMark[] = [];
  for (const mark of marks) {
    if (mark.end <= start || mark.start >= end) result.push(mark);
    else {
      if (mark.start < start) result.push({ ...mark, end: start });
      if (mark.end > end) result.push({ ...mark, start: end });
    }
  }
  if (paint) result.push({ start, end, ...paint });
  return result.sort((a, b) => a.start - b.start);
}

// Two arguments locate the exact legacy revision for one-time migration.
export function localMarkKey(scope: string, text?: string) {
  if (text === undefined) return "ps_local_marks_v2:" + scope;
  return "ps_local_marks_v1:" + scope + ":" + text.length + ":" + fnv1a32Utf8(text);
}

const contextLength = 32;
function fingerprint(text: string) {
  return text.length + ":" + fnv1a32Utf8(text);
}

export function anchorLocalMarks(text: string, marks: readonly LocalTextMark[]): AnchoredMark[] {
  const hash = fingerprint(text);
  return marks
    .filter((m) => m.end <= text.length)
    .map(({ start, end, color, customColor }) => {
      // Only legacy hex calls need swatch inference. An explicit custom color
      // may deliberately equal a preset and must not follow theme changes.
      const preset =
        presetName(color) ??
        presets.find(
          (key) => day[key] === color.toLowerCase() || night[key] === color.toLowerCase(),
        );
      const paint = customColor
        ? { color: customColor, customColor }
        : preset
          ? { color: preset }
          : { color, customColor: color };
      return {
        ...paint,
        start,
        end,
        fingerprint: hash,
        quote: text.slice(start, end),
        prefix: text.slice(Math.max(0, start - contextLength), start),
        suffix: text.slice(end, end + contextLength),
      };
    });
}

function locate(text: string, m: AnchoredMark, hash: string) {
  if (m.fingerprint === hash) return text.slice(m.start, m.end) === m.quote ? m.start : -1;
  // Require an exact quote and context. If an edit touched one side,
  // the other side alone is sufficient only for a globally unique quote.
  const first = text.indexOf(m.quote);
  if (first < 0) return -1;
  const needle = m.prefix + m.quote + m.suffix;
  const at = text.indexOf(needle);
  if (at >= 0) return text.indexOf(needle, at + 1) < 0 ? at + m.prefix.length : -1;
  if (text.indexOf(m.quote, first + 1) >= 0) return -1;
  const before =
    m.prefix.length > 0 &&
    first >= m.prefix.length &&
    text.startsWith(m.prefix, first - m.prefix.length);
  const after = m.suffix.length > 0 && text.startsWith(m.suffix, first + m.quote.length);
  return before || after ? first : -1;
}

export function restoreLocalMarks(text: string, input: unknown) {
  const hash = fingerprint(text);
  const marks: LocalTextMark[] = [];
  const orphans: AnchoredMark[] = [];
  // Older migrations wrote the gray preset as an invalid custom color.
  const stored = Array.isArray(input)
    ? input.map((mark) =>
        mark?.color === "gray" && mark.customColor === "gray"
          ? { ...mark, color: "blue", customColor: undefined }
          : mark,
      )
    : input;
  for (const candidate of updateLocalMarks(stored, 0, 0, null)) {
    const m = candidate as AnchoredMark;
    if (
      typeof m.quote !== "string" ||
      !m.quote ||
      m.quote.length !== m.end - m.start ||
      typeof m.prefix !== "string" ||
      typeof m.suffix !== "string" ||
      typeof m.fingerprint !== "string" ||
      m.prefix.length > contextLength ||
      m.suffix.length > contextLength
    )
      continue;
    const start = locate(text, m, hash);
    if (start < 0) {
      orphans.push(m);
      continue;
    }
    marks.push({
      start,
      end: start + m.quote.length,
      color: m.color,
      ...(m.customColor && { customColor: m.customColor }),
    });
  }
  return { marks, orphans };
}

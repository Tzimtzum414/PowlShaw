import { fnv1a32Utf8 } from "@powlshaw/contracts";
// Local marks for HTML surfaces without a native notebook. Keep the original
// text nodes intact for selection, margin notes and the pagination engine.
export const markSwatches = {
  red: "#d99c99",
  green: "#88b7a7",
  yellow: "#d7b774",
  gray: "#a5adba",
} as const;

export interface LocalTextMark {
  start: number;
  end: number;
  color: string;
}
const validColor = /^#[0-9a-f]{6}$/i;

export function updateLocalMarks(input: unknown, start: number, end: number, color: string | null) {
  const marks: LocalTextMark[] = Array.isArray(input)
    ? input.filter(
        (m) =>
          m &&
          Number.isSafeInteger(m.start) &&
          Number.isSafeInteger(m.end) &&
          m.start >= 0 &&
          m.end > m.start &&
          typeof m.color === "string" &&
          validColor.test(m.color),
      )
    : [];
  if (!(end > start && start >= 0)) return marks;
  if (color !== null && !validColor.test(color)) return marks;
  const result: LocalTextMark[] = [];
  for (const mark of marks) {
    if (mark.end <= start || mark.start >= end) result.push(mark);
    else {
      if (mark.start < start) result.push({ ...mark, end: start });
      if (mark.end > end) result.push({ ...mark, start: end });
    }
  }
  if (color && validColor.test(color)) result.push({ start, end, color });
  return result.sort((a, b) => a.start - b.start);
}

export function localMarkKey(scope: string, text: string) {
  return "ps_local_marks_v1:" + scope + ":" + text.length + ":" + fnv1a32Utf8(text);
}

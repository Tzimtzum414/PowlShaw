export type EmphasisSemantic = "em" | "i" | "cite" | "dfn" | "italic";
export type EmphasisKind = "latin-italic" | "cjk-emphasis" | "upright";
export interface EmphasisSpan {
  start: number;
  end: number;
  text: string;
  kind: EmphasisKind;
}

const western = /^[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}]/u;
const eastAsian = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const joiner = /^[ \t'’‐-]$/u;
let segmenter: Intl.Segmenter | undefined;

/** Indices refer to the original UTF-16 string, never to a normalized copy.
 * With no grapheme iterator, keep a mixed run intact and upright. */
export function splitScriptEmphasis(
  text: string,
  semantic: EmphasisSemantic = "italic",
): EmphasisSpan[] {
  if (!text) return [];
  if (typeof Intl.Segmenter !== "function") {
    const latin = /^[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{Mark} '’-]+$/u.test(
      text,
    );
    return [{ start: 0, end: text.length, text, kind: latin ? "latin-italic" : "upright" }];
  }
  segmenter ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
  const spans: EmphasisSpan[] = [];
  function append(start: number, end: number, kind: EmphasisKind) {
    const last = spans.at(-1);
    if (last?.kind === kind) last.end = end;
    else spans.push({ start, end, kind, text: "" });
  }
  let pending: number | undefined;
  for (const { segment, index } of segmenter.segment(text)) {
    if (joiner.test(segment) && spans.at(-1)?.kind === "latin-italic") {
      pending ??= index;
      continue;
    }
    const latin = western.test(segment);
    if (pending !== undefined) append(pending, index, latin ? "latin-italic" : "upright");
    pending = undefined;
    append(
      index,
      index + segment.length,
      latin
        ? "latin-italic"
        : semantic === "em" && eastAsian.test(segment)
          ? "cjk-emphasis"
          : "upright",
    );
  }
  if (pending !== undefined) append(pending, text.length, "upright");
  for (const span of spans) span.text = text.slice(span.start, span.end);
  return spans;
}

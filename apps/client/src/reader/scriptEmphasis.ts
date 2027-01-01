export type EmphasisSemantic = "em" | "i" | "cite" | "dfn" | "italic";
export type EmphasisKind = "latin-italic" | "cjk-emphasis" | "cite-cjk" | "kai-cjk" | "upright";
export interface EmphasisSpan {
  start: number;
  end: number;
  text: string;
  kind: EmphasisKind;
}

const western = /^[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}]/u;
const eastAsian =
  /^[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Hangul}\p{Script_Extensions=Bopomofo}]/u;
let segmenter: Intl.Segmenter | undefined;

/** Keep UTF-16 offsets even on WebViews without a grapheme iterator. */
export function* scriptGraphemes(text: string) {
  if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
    segmenter ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
    for (const { segment, index } of segmenter.segment(text)) yield { segment, index };
    return;
  }
  // A conservative fallback for combining letters, variation selectors, flags,
  // emoji modifiers and joined sequences. Never iterate by UTF-16 code unit.
  let index = 0;
  let segment = "";
  for (const point of text) {
    if (
      segment &&
      !/[\p{Mark}\p{Grapheme_Extend}\p{Emoji_Modifier}\u200d]/u.test(point) &&
      !(segment.endsWith("\u200d") && /\p{Extended_Pictographic}/u.test(point)) &&
      !(segment === "\r" && point === "\n") &&
      !(/^\p{Regional_Indicator}$/u.test(segment) && /\p{Regional_Indicator}/u.test(point))
    ) {
      yield { segment, index };
      index += segment.length;
      segment = "";
    }
    segment += point;
  }
  if (segment) yield { segment, index };
}

function emphasisKind(segment: string, semantic: EmphasisSemantic): EmphasisKind {
  // Script extensions include shared punctuation and some numerals.
  if (!/^\p{Letter}/u.test(segment)) return "upright";
  if (western.test(segment)) return "latin-italic";
  if (!eastAsian.test(segment)) return "upright";
  return semantic === "em" ? "cjk-emphasis" : "upright";
}

/**
 * Indices refer to the original UTF-16 string, never to a normalized copy.
 * @example
 * const kinds = (text, tag) => splitScriptEmphasis(text, tag).map(s => s.kind);
 * assert.deepEqual(kinds("A\u0301，3文", "em"), ["latin-italic", "upright", "cjk-emphasis"]);
 * assert.deepEqual(kinds("文。A-B", "cite"), ["cite-cjk", "upright", "latin-italic", "upright", "latin-italic"]);
 * assert.deepEqual(kinds("字👩‍🔬", "i"), ["kai-cjk", "upright"]);
 * const spans = splitScriptEmphasis("A\u0301\u0323字\uFE00，7", "em");
 * assert.deepEqual(spans.map(s => [s.start, s.end]), [[0, 3], [3, 5], [5, 7]]);
 * assert.equal(spans.map(s => s.text).join(""), "A\u0301\u0323字\uFE00，7");
 */
export function splitScriptEmphasis(
  text: string,
  semantic: EmphasisSemantic = "italic",
): EmphasisSpan[] {
  if (!text) return [];
  const spans: EmphasisSpan[] = [];
  function append(start: number, end: number, kind: EmphasisKind) {
    const last = spans.at(-1);
    if (last?.kind === kind) last.end = end;
    else spans.push({ start, end, kind, text: "" });
  }
  let pending: number | undefined;
  for (const { segment, index } of scriptGraphemes(text)) {
    if (/^[ \t]$/u.test(segment) && spans.at(-1)?.kind === "latin-italic") {
      pending ??= index;
      continue;
    }
    const kind = emphasisKind(segment, semantic);
    if (pending !== undefined) append(pending, index, kind === "latin-italic" ? kind : "upright");
    pending = undefined;
    append(index, index + segment.length, kind);
  }
  if (pending !== undefined) append(pending, text.length, "upright");
  for (const span of spans) span.text = text.slice(span.start, span.end);
  return spans;
}

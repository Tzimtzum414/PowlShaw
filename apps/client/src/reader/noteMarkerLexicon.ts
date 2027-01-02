/** Keep these categories in sync with ps_importer/src/epub_notes/lexicon.rs. */
export type NoteMarkerFamily =
  | "circled"
  | "bracketed"
  | "parenthesized"
  | "superscript"
  | "prefixed"
  | "symbol"
  | "letter"
  | "named";

const namespaces = {
  注: "plain",
  译注: "translator",
  译者注: "translator",
  原注: "original",
  编注: "editor",
  编者注: "editor",
  补注: "supplement",
  作者注: "author",
  校注: "collator",
  脚注: "footnote",
  尾注: "endnote",
  按: "commentary",
} as const;

export type NoteMarkerNamespace = (typeof namespaces)[keyof typeof namespaces];

export interface ParsedNoteMarker {
  readonly raw: string;
  readonly number: number | null;
  readonly family: NoteMarkerFamily;
  readonly namespace: NoteMarkerNamespace;
  readonly confidence: "high" | "medium";
  /** Original numbered label for ReaderDefinitionMetadata. Never a generated ordinal. */
  readonly trustedMarker: string | null;
}

export interface NoteMarkerContext {
  /** Adjacent source text, when the caller already split out a possible marker. */
  readonly before?: string;
  readonly after?: string;
  /** A list item or formula must be identified before its label is detached. */
  readonly inList?: boolean;
  readonly inFormula?: boolean;
}

const traditional: Readonly<Record<string, string>> = {
  註: "注",
  釋: "释",
  譯: "译",
  編: "编",
  補: "补",
  腳: "脚",
  書: "书",
  記: "记",
};

function fold(text: string): string {
  return text.replace(/[註釋譯編補腳書記]/gu, (c) => traditional[c] ?? c);
}

const prefix = /^(?:(?:[译譯编編]者?|作者|[原补補校脚腳尾])?[注註]|按)/u;
const closing: Readonly<Record<string, string>> = {
  "[": "]",
  "［": "］",
  "【": "】",
  "〔": "〕",
  "(": ")",
  "（": "）",
  "{": "}",
  "「": "」",
  "〈": "〉",
  "〖": "〗",
};
const enclosed: readonly [string, string, number][] = [
  ["⓪", "⓪", 0],
  ["⓿", "⓿", 0],
  ["①", "⑳", 1],
  ["㉑", "㉟", 21],
  ["㊱", "㊿", 36],
  ["❶", "❿", 1],
  ["➀", "➉", 1],
  ["➊", "➓", 1],
  ["⓫", "⓴", 11],
  ["⑴", "⒇", 1],
];

function circledNumber(c: string): number | null {
  for (const [first, last, base] of enclosed) {
    if (first <= c && c <= last) return base + c.charCodeAt(0) - first.charCodeAt(0);
  }
  return null;
}

const decimal = /^[0-9０-９]+/u;
const superscript = /^[⁰¹²³⁴⁵⁶⁷⁸⁹]+/u;
const symbol = /^(?:\*{1,3}|[†‡§¶※])/u;
const letter = /^[Ⅰ-ⅿⁱⁿᵃ-ᵥᴬ-ᵂ]/u;
const operator = /[+−=^*/×÷±⁺⁻＋＝≤≥-]/u;
const operand = /[a-zA-Z0-9０-９Α-Ωα-ω]/u;

function plausible(family: NoteMarkerFamily, raw: string, before: string, after: string): boolean {
  const left = before.trimEnd();
  const right = after.trimStart();
  // A date unit is evidence in "[3]月", but not in "〔3〕日本文学".
  if (family !== "symbol" && family !== "letter" && family !== "named") {
    if (/(?:^|\s)[pP]\.$/u.test(left)) return false;
    if (/^[年月日页頁]/u.test(right) && (left.endsWith("第") || !/^.[\p{L}]/u.test(right))) {
      return false;
    }
  }
  const prev = before.slice(-1);
  const next = right.charAt(0);
  if (operator.test(left.slice(-1)) || operator.test(next)) return false;
  if (family === "superscript" || family === "letter") {
    if (operand.test(prev) || /[)）\]］}]/u.test(prev) || superscript.test(prev)) return false;
  }
  if (raw.startsWith("*") && operand.test(left.slice(-1)) && operand.test(next)) return false;
  return true;
}

/** Inspect just the first token. All slicing uses offsets into the original UTF-16 string. */
export function leadingNoteMarker(
  text: string,
  context: NoteMarkerContext = {},
): ParsedNoteMarker | null {
  if (context.inList || context.inFormula) return null;
  const source = text.trimStart();
  let label = prefix.exec(source)?.[0] ?? "";
  let cursor = label.length;
  const open = source.charAt(cursor);
  const close = closing[open];
  if (close) {
    cursor++;
    if (!label) {
      label = prefix.exec(source.slice(cursor))?.[0] ?? "";
      cursor += label.length;
    }
  }

  const rest = source.slice(cursor);
  const digits = decimal.exec(rest)?.[0];
  const raised = superscript.exec(rest)?.[0];
  const first = rest.charAt(0);
  const enclosedValue = circledNumber(first);
  let family: NoteMarkerFamily;
  let number: number | null = null;
  if (digits || raised || enclosedValue !== null) {
    // Normalize only the matched run. NFKC on the paragraph loses family and offsets.
    if (digits && !label && !close) return null;
    const run = digits ?? raised ?? first;
    number = enclosedValue ?? Number(run.normalize("NFKC"));
    if (!Number.isInteger(number) || number > 999) return null;
    cursor += run.length;
    if (close) family = open === "(" || open === "（" ? "parenthesized" : "bracketed";
    else if (raised) family = "superscript";
    else if (digits) family = "prefixed";
    else family = /[⑴-⒇]/u.test(first) ? "parenthesized" : "circled";
  } else if (close && label && first === close) {
    family = "named";
  } else {
    const mark = symbol.exec(rest)?.[0] ?? letter.exec(rest)?.[0];
    if (!mark) return null;
    family = symbol.test(mark) ? "symbol" : "letter";
    cursor += mark.length;
  }
  if (close) {
    if (source.charAt(cursor) !== close) return null;
    cursor++;
  }
  const raw = source.slice(0, cursor);
  const after = source.slice(cursor) || context.after || "";
  if (!plausible(family, raw, context.before ?? "", after)) return null;
  return {
    raw,
    number,
    family,
    namespace: namespaces[fold(label) as keyof typeof namespaces] ?? "plain",
    confidence: number === null || (family === "parenthesized" && !label) ? "medium" : "high",
    trustedMarker: number === null ? null : raw,
  };
}

/** Require a complete label. Never extract a number from an image description or file name. */
export function parseNoteMarker(
  text: string,
  context?: NoteMarkerContext,
): ParsedNoteMarker | null {
  const raw = text.trim();
  const marker = leadingNoteMarker(raw, context);
  return marker?.raw === raw ? marker : null;
}

const headings = new Set([
  ...Object.keys(namespaces),
  "注文",
  "注释",
  "注解",
  "注记",
  "章末注",
  "全书注释",
  "notes",
  "endnotes",
  "footnotes",
]);

export function isNoteHeading(text: string): boolean {
  return headings.has(fold(text.replace(/[^\p{L}\p{N}]/gu, "")).toLowerCase());
}

/** Only use within a note section. Numbers may skip, repeat or restart by namespace. */
export function isNextNoteBoundary(line: string, context?: NoteMarkerContext): boolean {
  const marker = leadingNoteMarker(line, context);
  if (!marker) return false;
  const tail = line.trimStart().slice(marker.raw.length).trimStart();
  return !/^[、.．)）]/u.test(tail);
}

export type NoteMarkerInput = ParsedNoteMarker | string | number | null | undefined;

/** Decimal-only metadata is accepted only when explicitly supplied as a trusted label. */
export function noteMarkerNumber(
  marker: NoteMarkerInput,
  trustedMarker?: string | number | null,
): number | null {
  if (trustedMarker != null) {
    const label = String(trustedMarker).trim();
    const n = /^[0-9０-９]+$/u.test(label)
      ? Number(label.normalize("NFKC"))
      : parseNoteMarker(label)?.number;
    if (n != null && n <= 999) return n;
  }
  if (typeof marker === "string") return parseNoteMarker(marker)?.number ?? null;
  const n = typeof marker === "number" ? marker : marker?.number;
  return n != null && Number.isInteger(n) && n >= 0 && n <= 999 ? n : null;
}

export function formatNoteHeading(marker: NoteMarkerInput): string {
  const number = noteMarkerNumber(marker);
  return number === null ? "注释" : `注释 [${number}]`;
}

/** Opt-in examples. Importing this module performs no tests or DOM work. */
export function selfTestNoteMarkerLexicon(): void {
  function check(condition: boolean, example: string) {
    if (!condition) throw new Error(`Unexpected note marker result for ${example}`);
  }

  for (const [number, labels] of [
    [0, "⓪"],
    [1, "①"],
    [3, "③ ❸ ⑶ [3] ［３］ 【3】 〔3〕 (3) （3） ³ 注3 译注3 原注3 编注3 【譯註３】"],
    [12, "¹² ⁰¹² ［１２］"],
    [20, "⑳"],
    [21, "㉑"],
    [35, "㉟"],
    [36, "㊱"],
    [50, "㊿"],
  ] as const) {
    for (const raw of labels.split(" ")) {
      const marker = parseNoteMarker(raw);
      check(marker?.number === number && marker.trustedMarker === raw, raw);
      check(formatNoteHeading(marker) === `注释 [${number}]`, raw);
      check(isNextNoteBoundary(`　${raw}正文`), raw);
    }
  }
  for (const raw of [
    "1984",
    "2026年",
    "（１９８４）",
    "²⁰²⁶",
    "注2026",
    "2026/1/2",
    "[3]月",
    "(2)日",
    "x²",
    "10³",
    "m²",
    "π²",
    "1. 项目",
    "3、项目",
    "（一）标题",
    "3",
    "[3）",
    "〔3】",
  ]) {
    check(!parseNoteMarker(raw) && !isNextNoteBoundary(raw), raw);
  }
  for (const before of ["x", "10", "m", "π", "(x+y)", "a + "]) {
    check(!parseNoteMarker("²", { before }), before);
  }
  check(!isNextNoteBoundary("(1) 第一项", { inList: true }), "list");
  check(isNextNoteBoundary("〔3〕日本文学") && !isNextNoteBoundary("正文[3]"), "boundary");
  check(parseNoteMarker("譯註3")?.namespace === "translator", "譯註");
  check(isNoteHeading("注文") && isNoteHeading("註文"), "注文");
  check(!isNoteHeading("目录") && !isNoteHeading("目次") && !isNoteHeading("注文目录"), "目录");
  check(noteMarkerNumber(null, "３") === 3, "verified image label");
  for (const raw of ["", "※", "†", "【译注】", "note-3.png", "插图第3页"]) {
    check(noteMarkerNumber(raw) === null && formatNoteHeading(raw) === "注释", raw);
  }
}

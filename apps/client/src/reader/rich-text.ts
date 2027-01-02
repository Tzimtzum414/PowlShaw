import type { PublisherParagraph, PublisherRun } from "./publisherStyles";
import type {
  ReaderIndexEntry,
  ReaderIndexPageRef,
  ReaderInternalTarget,
} from "@powlshaw/contracts";
import type { ReaderChapter, ReaderParagraph } from "@/ports/types";
import { scriptGraphemes } from "./scriptEmphasis";

// The same activation path is used for a keyboard-generated click, a pointer
// click and a coarse hit. A missing preview never licenses a page turn.
export function activateReaderPreview(
  event: { preventDefault(): void; stopPropagation(): void },
  open: () => boolean,
) {
  if (!open()) return false;
  event.preventDefault();
  event.stopPropagation();
  return true;
}

export function bindPreviewDismissal(
  events: EventTarget,
  signal: AbortSignal | undefined,
  dismiss: () => void,
) {
  const capture = { capture: true };
  const escape = (event: Event) => {
    if (!("key" in event) || event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    close();
  };
  function dispose() {
    signal?.removeEventListener("abort", close);
    events.removeEventListener("keydown", escape, capture);
  }
  function close() {
    dispose();
    dismiss();
  }
  if (signal?.aborted) close();
  else {
    signal?.addEventListener("abort", close);
    events.addEventListener("keydown", escape, capture);
  }
  return dispose;
}

export function chapterNavigation(
  reference: { channel: string; kind: string; target?: ReaderInternalTarget; hasHeimu?: boolean },
  destination: ReaderChapter | undefined,
) {
  const { channel, kind, target } = reference;
  if (
    channel !== "navigation" ||
    !target ||
    !destination ||
    destination.windowInvalidated?.aborted ||
    (target.type !== "chapter" && target.type !== "text") ||
    !target.chapterKey ||
    target.chapterKey !== destination.key ||
    target.chapterIndex !== destination.index
  )
    return false;
  if (
    reference.hasHeimu ||
    ("hasHeimu" in target && target.hasHeimu) ||
    (target.type === "text" &&
      destination.paragraphs.some((line) => line.index === target.paragraphIndex && line.hasHeimu))
  )
    return false;
  if (kind === "toc" || kind === "chapter_nav") return true;
  return (
    (kind === "nav" || kind === "internal_link") &&
    (target.type === "chapter" ||
      (destination.titleMetadata?.display === "existing_heading" &&
        destination.titleMetadata.headingParagraphIndex === target.paragraphIndex &&
        target.startUtf16 === 0))
  );
}

// An image owns its callbacks only until its window is released or it unmounts.
export function watchPreviewImage(signal: AbortSignal, fail: () => void) {
  let active = true;
  function release() {
    if (!active) return;
    active = false;
    signal.removeEventListener("abort", release);
    fail();
  }
  if (signal.aborted) release();
  else signal.addEventListener("abort", release);
  return {
    error: release,
    dispose() {
      active = false;
      signal.removeEventListener("abort", release);
    },
  };
}

type ImageTarget = Extract<ReaderInternalTarget, { type: "image" }>;

// Supplied by the window owner. The generation is opaque and may differ from
// the native URL component. Never derive this binding from the URL or EPUB.
export interface ReaderPreviewWindow {
  readonly bookId: string;
  readonly chapterKey: string;
  readonly chapterIndex: number;
  readonly windowId: string;
  readonly signal: AbortSignal;
}

export interface ReaderPreviewScope {
  readonly bookId: string;
  readonly chapters: readonly ReaderChapter[];
  readonly getPreviewWindow?:
    ((chapter: ReaderChapter) => ReaderPreviewWindow | undefined) | undefined;
}

export function previewChapter(chapters: readonly ReaderChapter[], target: ReaderInternalTarget) {
  if (target.type === "auxiliary" || !target.chapterKey) return;
  return chapters.find(
    (item) =>
      item.key === target.chapterKey &&
      item.index === target.chapterIndex &&
      !item.deferred &&
      !item.windowInvalidated?.aborted,
  );
}

function mountedImage(chapter: ReaderChapter, target: ImageTarget) {
  if (!Number.isSafeInteger(target.occurrence) || target.occurrence < 0) return;
  let match:
    | {
        paragraph: ReaderParagraph;
        url: string;
        alt: string | undefined;
        ordinal: unknown;
        fixed: boolean;
      }
    | undefined;
  for (const paragraph of chapter.paragraphs) {
    for (const slot of [
      ...(paragraph.inlineImages ?? []),
      ...(paragraph.additionalBlockImages ?? []),
    ]) {
      if (slot?.occurrence !== target.occurrence) continue;
      if (match || (target.offsetUtf16 != null && slot.offsetUtf16 !== target.offsetUtf16)) return;
      if ("paragraph" in slot && slot.paragraph !== paragraph.index) return;
      match = {
        paragraph,
        url: slot.url,
        alt: slot.alt,
        ordinal: "ordinal" in slot ? slot.ordinal : undefined,
        fixed: slot.kind === "fixed-page",
      };
    }
    const meta = "imageMetadata" in paragraph ? paragraph.imageMetadata : undefined;
    if (!record(meta) || meta.occurrence !== target.occurrence) continue;
    if (
      match ||
      !paragraph.imageUrl ||
      (meta.paragraph != null && meta.paragraph !== paragraph.index)
    )
      return;
    if ("imageOccurrence" in paragraph && paragraph.imageOccurrence !== target.occurrence) return;
    match = {
      paragraph,
      url: paragraph.imageUrl,
      alt: trimmed(meta.alt) || paragraph.imageAlt,
      ordinal: meta.ordinal,
      fixed: paragraph.imageKind === "fixed-page" || meta.kind === "fixed-page",
    };
  }
  if (target.paragraphIndex != null && match?.paragraph.index !== target.paragraphIndex) return;
  return match;
}

export function previewTargetHidden(
  chapters: readonly ReaderChapter[],
  target: ReaderInternalTarget | undefined,
) {
  if (!target || (target.type !== "image" && target.type !== "text")) return false;
  const chapter = previewChapter(chapters, target);
  if (!chapter) return false;
  const paragraph =
    target.type === "image"
      ? mountedImage(chapter, target)?.paragraph
      : chapter.paragraphs.find((line) => line.index === target.paragraphIndex);
  return !!paragraph?.hasHeimu;
}

// Check the raw spelling, before URL parsing could erase ports or dot segments.
// Reader windows may span several chapters. The resource key must also match
// the chapter and the asset ordinal (which is distinct from the occurrence).
function chapterImageResource(
  chapter: ReaderChapter,
  url: string,
  ordinal: unknown,
  fixed: boolean,
) {
  if (
    chapter.deferred ||
    !chapter.windowId ||
    !chapter.windowInvalidated ||
    chapter.windowInvalidated.aborted ||
    !Number.isSafeInteger(chapter.index) ||
    chapter.index < 0
  )
    return false;
  const native =
    /^(?:http:\/\/psreader\.localhost|psreader:\/\/localhost)\/v3\/([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+)$/.exec(
      url,
    );
  if (!native || native[1] !== chapter.windowId) return false;
  const key = native[2]!;
  if (fixed && key === "item" + chapter.index) return true;
  const asset = /^image(0|[1-9]\d*)_(0|[1-9]\d*)$/.exec(key);
  return (
    !!asset &&
    asset[1] === String(chapter.index) &&
    (ordinal === undefined || (Number.isSafeInteger(ordinal) && asset[2] === String(ordinal)))
  );
}

export function galleryBlockResource(chapter: ReaderChapter, paragraph: ReaderParagraph) {
  const url = paragraph.imageUrl;
  if (
    !url ||
    paragraph.hasHeimu ||
    chapter.deferred ||
    chapter.windowInvalidated?.aborted ||
    (paragraph.imageKind !== "illustration" && paragraph.imageKind !== "fixed-page")
  )
    return false;
  const meta = "imageMetadata" in paragraph ? paragraph.imageMetadata : undefined;
  if (record(meta) && meta.paragraph != null && meta.paragraph !== paragraph.index) return false;
  if (
    chapterImageResource(
      chapter,
      url,
      record(meta) ? meta.ordinal : undefined,
      paragraph.imageKind === "fixed-page",
    )
  )
    return true;
  return localGalleryResource(url);
}

export function localGalleryResource(url: string) {
  if (/^asset:\/\/localhost\/[A-Za-z0-9_/-]+(?:\.[A-Za-z0-9]+)?$/.test(url)) return true;
  return (
    typeof window !== "undefined" &&
    window.location.origin !== "null" &&
    url.startsWith("blob:" + window.location.origin + "/")
  );
}

export function previewImage(scope: ReaderPreviewScope, target: ImageTarget) {
  const chapter = previewChapter(scope.chapters, target);
  if (!chapter || !scope.bookId) return;
  if ("bookId" in target && target.bookId !== scope.bookId) return;
  const slot = mountedImage(chapter, target);
  if (
    !slot ||
    typeof slot.url !== "string" ||
    !chapterImageResource(chapter, slot.url, slot.ordinal, slot.fixed)
  )
    return;
  const binding = scope.getPreviewWindow?.(chapter);
  if (
    !binding ||
    binding.bookId !== scope.bookId ||
    binding.chapterKey !== chapter.key ||
    binding.chapterIndex !== chapter.index ||
    !binding.signal ||
    binding.signal.aborted ||
    binding.signal !== chapter.windowInvalidated
  )
    return;
  if (binding.windowId !== chapter.windowId) return;
  return { src: slot.url, alt: slot.alt || "插图", signal: binding.signal };
}

type IndexPage = ReaderIndexPageRef & { readonly excerpt?: string };
export type PreviewIndexEntry = Pick<ReaderIndexEntry, "id" | "term" | "seeAlso"> & {
  readonly pages: readonly IndexPage[];
  readonly hasHeimu?: boolean;
};

// A term expands all its pages. A page control can distinguish two identical
// printed labels by definition, even when their destinations differ.
export function selectIndexPages(
  entries: readonly PreviewIndexEntry[],
  label: string,
  definitionId?: string,
) {
  const pages = entries.flatMap((entry) => entry.pages);
  if (definitionId) {
    const exact = pages.filter((page) => page.definitionId === definitionId);
    if (exact.length) return exact;
  }
  const matched = pages.filter((page) => label && page.printedPageLabel === label);
  if (definitionId && pages.some((page) => page.definitionId))
    return matched.filter((page) => !page.definitionId);
  return matched.length ? matched : pages;
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function trimmed(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function indexTarget(value: unknown): value is ReaderInternalTarget {
  if (!record(value)) return false;
  if (value.type === "auxiliary") return typeof value.documentKey === "string";
  if (!trimmed(value.chapterKey) || !Number.isSafeInteger(value.chapterIndex)) return false;
  for (const field of ["exact", "caption", "alt", "text", "excerpt", "chapterTitle", "source"]) {
    if (value[field] != null && typeof value[field] !== "string") return false;
  }
  if (value.type === "image") return Number.isSafeInteger(value.occurrence);
  if (value.type === "text")
    return Number.isSafeInteger(value.paragraphIndex) && Number.isSafeInteger(value.startUtf16);
  return value.type === "chapter";
}

function indexPage(value: unknown): IndexPage | undefined {
  if (!record(value)) return;
  const printedPageLabel = trimmed(value.printedPageLabel) || trimmed(value.printedLabel);
  if (!printedPageLabel) return;
  const candidates = Array.isArray(value.candidates)
    ? value.candidates.filter((item) => record(item) && indexTarget(item.target))
    : [];
  return {
    printedPageLabel,
    ...(typeof value.definitionId === "string" && { definitionId: value.definitionId }),
    ...(typeof value.excerpt === "string" && { excerpt: value.excerpt }),
    ...(indexTarget(value.target) && { target: value.target }),
    ...(candidates.length && { candidates }),
    ...(value.hasHeimu === true && { hasHeimu: true }),
    ...(value.previewKind === "unavailable" && { previewKind: "unavailable" }),
  };
}

// Treat chapter metadata as untrusted input. Bound both nesting and total work,
// including cyclic snapshots supplied by older in-memory adapters.
export function readerIndexEntries(
  entries: unknown,
  paragraph: ReaderParagraph | undefined,
  id?: string,
  term?: string,
): PreviewIndexEntry[] {
  const matches: PreviewIndexEntry[] = [];
  const text = paragraph?.text.trimStart();
  const seen = new Set<unknown>();
  let remaining = 8192;
  let best = 0;
  function visit(rows: unknown, depth: number, hidden: boolean) {
    if (depth > 24 || !Array.isArray(rows)) return;
    for (const row of rows) {
      if (--remaining < 0) break;
      if (!record(row) || seen.has(row)) continue;
      seen.add(row);
      const name = trimmed(row.term);
      const covered = hidden || row.hasHeimu === true;
      // A stable row beats a repeated word, and a longer phrase beats its prefix.
      let score = 0;
      if (id) score = row.id === id ? 4 : 0;
      else if (row.paragraphIndex != null) score = row.paragraphIndex === paragraph?.index ? 3 : 0;
      else if (term) score = name === term.trim() ? 2 : 0;
      else if (
        name &&
        text?.startsWith(name) &&
        /^(?:$|[\s,，、.。…·:：])/u.test(text.slice(name.length))
      )
        score = 1 + name.length / (name.length + 1);
      if (score && score >= best) {
        if (score > best) matches.length = 0;
        best = score;
        const pages: IndexPage[] = [];
        const source = Array.isArray(row.pages) ? row.pages : [row];
        for (const value of source) {
          if (--remaining < 0) break;
          const page = indexPage(value);
          if (page) pages.push(page);
        }
        const seeAlso = Array.isArray(row.seeAlso)
          ? row.seeAlso.slice(0, 64).map(trimmed).filter(Boolean)
          : [];
        matches.push({
          id: trimmed(row.id) || "index",
          term: name || term?.trim() || "索引",
          pages,
          seeAlso,
          hasHeimu: covered,
        });
      }
      visit(row.subentries, depth + 1, covered);
    }
  }
  visit(entries, 0, false);
  return matches;
}

/**
 * 把净化后的章节 HTML 对回纯文本段落，补出注音、强调、引文和标题层级。
 * 正文以 ReaderParagraph.text 为准，未能逐字对齐的块不套用原书样式。
 */
export type InlineStyle =
  | "em"
  | "i"
  | "cite"
  | "dfn"
  | "strong"
  | "small"
  | "abbr"
  | "small-caps"
  | "sup"
  | "sub"
  | "code"
  | "strike";
export type RichRole =
  | "attribution"
  | "signature"
  | "byline"
  | "date"
  | "dialogue"
  | "box"
  | "callout"
  | "aside"
  | "index_entry"
  | "footnote";
export interface TextRange {
  readonly start: number;
  readonly end: number;
}
export interface RichParagraph {
  readonly level: number;
  readonly quoted: boolean;
  readonly caption?: boolean;
  readonly epigraph?: boolean;
  readonly role?: RichRole;
  readonly dropCap?: { chars: number; lines: number };
  readonly dropCapRange?: TextRange;
  readonly smallCaps?: boolean;
  readonly styles: readonly (TextRange & { readonly style: InlineStyle })[];
  readonly rubies: readonly (TextRange & { readonly text: string })[];
}
export type RichChapter = ReadonlyMap<number, RichParagraph>;

/** 解析器只需要提供这些；浏览器的节点天然符合。 */
export interface MarkupNode {
  getAttribute?(name: string): string | null;
  readonly nodeType: number;
  readonly nodeName: string;
  readonly nodeValue: string | null;
  readonly childNodes: ArrayLike<MarkupNode>;
}

const STYLES: Readonly<Record<string, InlineStyle>> = {
  em: "em",
  i: "i",
  cite: "cite",
  dfn: "dfn",
  strong: "strong",
  b: "strong",
  small: "small",
  abbr: "abbr",
  sup: "sup",
  sub: "sub",
  code: "code",
  kbd: "code",
  s: "strike",
  del: "strike",
};
const IGNORED = new Set(["script", "style", "template", "rp"]);

// Object replacement characters and discretionary break markers occupy their
// original offsets but do not need a corresponding character in the other stream.
const ignorable = /[\s\u200b\u2060\ufffc]/u;
const blockTag =
  /^(?:h[1-6]|p|div|li|blockquote|figcaption|aside|section|article|figure|header|footer|td|th|pre|dd|dt|ol|ul|dl|address|dialog)$/u;

interface BlockHint {
  from: number;
  to: number;
  level: number;
  quoted: boolean;
  caption: boolean;
  epigraph: boolean;
  role?: RichRole;
  dropCap?: NonNullable<RichParagraph["dropCap"]>;
}
interface Flow {
  chars: string;
  styles: { from: number; to: number; style: InlineStyle }[];
  rubies: { from: number; to: number; text: string }[];
  edges: Set<number>;
  blocks: BlockHint[];
}

function markupRole(tag: string, has: (...keys: string[]) => boolean): RichRole | undefined {
  if (has("signature", "signed", "sig")) return "signature";
  if (has("byline", "author", "author-name")) return "byline";
  if (tag === "time" || has("date", "dateline")) return "date";
  if (tag === "cite" || has("attribution", "cite", "source", "quote-source", "epigraph-source"))
    return "attribution";
  if (tag === "dialog" || has("dialogue", "dialog", "speech")) return "dialogue";
  if (has("index", "index-entry", "indexentry", "index-term")) return "index_entry";
  if (has("notes", "footnote", "endnote", "endnotes", "footnotes")) return "footnote";
  if (has("callout", "pull-quote", "pullquote", "tip", "warning")) return "callout";
  if (has("box", "boxed", "textbox", "text-box")) return "box";
  if (tag === "aside" || has("aside", "sidebar")) return "aside";
  return undefined;
}

function readHints(node: MarkupNode, tag: string, from: number, to: number, flow: Flow) {
  if (blockTag.test(tag)) {
    flow.edges.add(from);
    flow.edges.add(to);
  }
  const block = blockTag.test(tag);
  const attr = (key: string) => node.getAttribute?.(key) ?? "";
  const labels = [attr("class"), attr("epub:type"), attr("role")]
    .join(" ")
    .toLowerCase()
    .replaceAll("_", "-")
    .split(/\s+/u)
    .map((s) => s.replace(/^doc-/u, ""));
  const has = (...keys: string[]) => keys.some((key) => labels.includes(key));
  const style = attr("style");
  if (
    has("small-caps", "smallcaps") ||
    /(?:^|;)\s*font-variant(?:-caps)?\s*:\s*small-caps\b/iu.test(style)
  )
    flow.styles.push({ from, to, style: "small-caps" });

  // Inline element classes never promote surrounding prose to epigraphs,
  // captions, quotes or roles; only block-level elements may carry them.
  const blockHas = (...keys: string[]) => block && has(...keys);
  const role = markupRole(tag, blockHas);
  const epigraph = blockHas("epigraph", "epigraph-text");
  const quoted =
    block && (epigraph || tag === "blockquote" || has("quote", "blockquote", "citation"));
  const caption =
    block &&
    (tag === "figcaption" || has("caption", "img-caption", "duokan-image-des", "pic-note"));
  const level = block && /^h[1-6]$/u.test(tag) ? Number(tag[1]) : 0;
  const initial =
    block &&
    (has("drop-cap", "dropcap", "drop-caps", "dropcaps") ||
      node.getAttribute?.("data-drop-cap") != null);
  if (!level && !role && !quoted && !caption && !initial) return;
  const hint: BlockHint = { from, to, level, quoted, caption, epigraph };
  if (role) hint.role = role;
  if (initial) {
    const chars = Number(attr("data-drop-cap-chars") || attr("data-chars"));
    const lines = Number(
      attr("data-drop-cap-lines") || attr("data-lines") || attr("data-drop-cap"),
    );
    hint.dropCap = {
      chars: Number.isInteger(chars) && chars >= 1 && chars <= 4 ? chars : 1,
      lines: Number.isInteger(lines) && lines >= 2 && lines <= 4 ? lines : 2,
    };
  }
  flow.blocks.push(hint);
}

/**
 * @example
 * assert.deepEqual(dropCapRange("  A\u0301bc", 1), { start: 2, end: 4 });
 * assert.deepEqual(dropCapRange("𠮷文", 1), { start: 0, end: 2 });
 * assert.equal(dropCapRange("\u200b ", 1), undefined);
 */
export function dropCapRange(text: string, chars: number): TextRange | undefined {
  let start: number | undefined;
  for (const { segment, index } of scriptGraphemes(text)) {
    if (start === undefined && ignorable.test(segment[0]!)) continue;
    start ??= index;
    if (--chars === 0) return { start, end: index + segment.length };
  }
  return start === undefined ? undefined : { start, end: text.length };
}

function textOf(node: MarkupNode): string {
  if (node.nodeType === 3) return node.nodeValue ?? "";
  return Array.from(node.childNodes, textOf).join("");
}

function readFlow(root: MarkupNode): Flow {
  const flow: Flow = { chars: "", styles: [], rubies: [], blocks: [], edges: new Set([0]) };
  const visit = (node: MarkupNode): void => {
    if (node.nodeType === 3) {
      flow.chars += (node.nodeValue ?? "").replace(/[\s\u200b\u2060\ufffc]+/gu, "");
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = node.nodeName.toLowerCase();
    if (IGNORED.has(tag)) return;
    const from = flow.chars.length;
    if (tag === "rt" || tag === "rtc") return;
    if (tag === "ruby") {
      // 每个注音对应上一次注音之后的全部正文，不按字符或样式拆分。
      let baseFrom = from;
      for (const child of Array.from(node.childNodes)) {
        const childTag = child.nodeType === 1 ? child.nodeName.toLowerCase() : "";
        if (childTag !== "rt" && childTag !== "rtc") {
          visit(child);
          continue;
        }
        const to = flow.chars.length;
        const text = textOf(child).trim();
        if (text && to > baseFrom) {
          flow.rubies.push({ from: baseFrom, to, text });
        } else if (text && to > from) {
          // 连续的注音层之间没有新正文，仍属于同一组。
          const previous = flow.rubies.at(-1);
          if (previous?.to === to) previous.text += ` ${text}`;
        }
        baseFrom = to;
      }
      return;
    }
    for (const child of Array.from(node.childNodes)) visit(child);
    const to = flow.chars.length;
    if (to === from) return;
    if (Object.hasOwn(STYLES, tag)) flow.styles.push({ from, to, style: STYLES[tag]! });
    readHints(node, tag, from, to, flow);
  };
  for (const child of Array.from(root.childNodes)) visit(child);
  return flow;
}

type TitleMetadata = ReaderChapter["titleMetadata"];
function protectedHeading(meta: TitleMetadata | undefined) {
  return meta?.display === "existing_heading"
    ? (meta.headingParagraphIndex ?? undefined)
    : undefined;
}

interface AlignedHint extends Omit<BlockHint, "from" | "to"> {
  styles: (TextRange & { style: InlineStyle })[];
  rubies: (TextRange & { text: string })[];
  dropCapRange?: TextRange;
  smallCaps?: true;
}

// A tag can end between a base letter and its combining marks. The base owns
// the entire grapheme. Never move the canvas's annotation or image boundaries.
function alignInlineRanges(text: string, hint: AlignedHint) {
  if (!hint.styles.length && !hint.rubies.length) return;
  if (
    !/[\p{Mark}\p{Grapheme_Extend}\p{Emoji_Modifier}\p{Regional_Indicator}\u200d\u1100-\u11ff]/u.test(
      text,
    )
  )
    return;
  const interior = new Map<number, number>();
  for (const { segment, index } of scriptGraphemes(text)) {
    const end = index + segment.length;
    for (let at = index + 1; at < end; at++) interior.set(at, end);
  }
  function align<T extends TextRange>(ranges: T[]): T[] {
    const result: T[] = [];
    for (const range of ranges) {
      const start = interior.get(range.start) ?? range.start;
      const end = interior.get(range.end) ?? range.end;
      if (start < end) result.push({ ...range, start, end });
    }
    return result;
  }
  if (interior.size) {
    hint.styles = align(hint.styles);
    hint.rubies = align(hint.rubies);
  }
}

/**
 * @example
 * const text = nodeValue => ({ nodeType: 3, nodeValue, childNodes: [] });
 * const el = (nodeName, ...childNodes) => ({ nodeType: 1, nodeName, childNodes });
 * const root = el("body", el("p", el("em", text("A"))), el("p", text("X")),
 *   el("p", el("cite", text("文"))), el("p", el("abbr", text("X"))));
 * const rows = [" A", "[image]", "文", "X"].map((text, index) => ({ index, text }));
 * const hints = alignMarkup(root, rows);
 * assert.deepEqual([...hints.keys()], [0, 2, 3]);
 * assert.equal(hints.get(0).styles[0].start, 1);
 * assert.equal(hints.get(2).role, "attribution");
 * assert.equal(hints.get(3).styles[0].style, "abbr");
 * assert.deepEqual(inlineGroups(1, 1, hints.get(0), undefined), []);
 * const split = el("body", el("p", el("em", text("A")), text("\u0301中")));
 * const accented = alignMarkup(split, [{ index: 0, text: "A\u0301中" }]).get(0);
 * assert.equal(accented.styles[0].end, 2);
 * assert.deepEqual(inlineGroups(0, 3, accented).map(g => g.pieces[0].end), [2, 3]);
 */
export function alignMarkup(
  root: MarkupNode,
  paragraphs: readonly ReaderParagraph[],
  titleMetadata?: TitleMetadata,
): RichChapter | null {
  const flow = readFlow(root);
  const owner: number[] = [];
  const offset: number[] = [];
  const ends: number[] = [];
  const ranges: TextRange[] = [];
  let chars = "";
  const rich: AlignedHint[] = paragraphs.map((p, i) => {
    const from = owner.length;
    for (let at = 0; at < p.text.length; at++) {
      const c = p.text[at]!;
      if (ignorable.test(c)) continue;
      chars += c;
      owner.push(i);
      offset.push(at);
    }
    ends.push(owner.length);
    ranges.push({ start: from, end: owner.length });
    return {
      level: 0,
      quoted: false,
      caption: false,
      epigraph: false,
      styles: [],
      rubies: [],
    };
  });
  if (chars !== flow.chars) {
    // Only attach hints to exact, ordered block matches. Match both ends first:
    // a stray marker equal to a later paragraph must not steal the whole suffix.
    flow.edges.add(flow.chars.length);
    const edges = Array.from(flow.edges).sort((a, b) => a - b);
    const sourceOffsets = offset.slice();
    owner.length = flow.chars.length;
    owner.fill(-1);
    const key = (p: number) => chars.slice(ends[p - 1] ?? 0, ends[p]);
    const block = (i: number) => flow.chars.slice(edges[i], edges[i + 1]);
    function match(i: number, p: number) {
      const from = edges[i]!;
      const to = edges[i + 1]!;
      ranges[p] = { start: from, end: to };
      owner.fill(p, from, to);
      const start = ends[p - 1] ?? 0;
      for (let j = from; j < to; j++) offset[j] = sourceOffsets[start + j - from]!;
    }
    let first = 0;
    let last = paragraphs.length - 1;
    let left = 0;
    let right = edges.length - 2;
    while (left <= right && first <= last) {
      if (!key(first)) first++;
      else if (block(left) === key(first)) match(left++, first++);
      else break;
    }
    while (left <= right && first <= last) {
      if (!key(last)) last--;
      else if (block(right) === key(last)) match(right--, last--);
      else break;
    }
    const candidates = new Map<string, number[]>();
    for (let p = last; p >= first; p--) {
      const text = key(p);
      if (!text) continue;
      const list = candidates.get(text) ?? [];
      list.push(p);
      candidates.set(text, list);
    }
    for (let i = left; i <= right; i++) {
      const list = candidates.get(block(i));
      while (list?.length && list.at(-1)! < first) list.pop();
      const p = list?.pop();
      if (p === undefined) continue;
      match(i, p);
      first = p + 1;
    }
    if (!owner.some((p) => p >= 0)) return null;
  }
  function split(
    from: number,
    to: number,
    use: (p: number, range: TextRange, whole: boolean) => void,
  ) {
    for (let a = from; a < to;) {
      const p = owner[a]!;
      if (p < 0) {
        a++;
        continue;
      }
      const range = ranges[p]!;
      const b = Math.min(to, range.end);
      use(p, { start: offset[a]!, end: offset[b - 1]! + 1 }, a === range.start && b === range.end);
      a = b;
    }
  }
  for (const s of flow.styles)
    split(s.from, s.to, (p, r, whole) => {
      if (s.style === "small-caps" && whole) rich[p]!.smallCaps = true;
      else rich[p]!.styles.push({ ...r, style: s.style });
    });
  for (const s of flow.rubies)
    split(s.from, s.to, (p, r) => rich[p]!.rubies.push({ ...r, text: s.text }));
  // Inner elements arrive first. An inline citation is only an attribution
  // when it accounts for the entire paragraph, even inside an epigraph.
  for (const b of flow.blocks)
    split(b.from, b.to, (p, r, whole) => {
      const hint = rich[p]!;
      if (b.dropCap && b.from === ranges[p]!.start && !hint.dropCap) {
        const range = dropCapRange(paragraphs[p]!.text, b.dropCap.chars);
        if (range && range.start === r.start) {
          hint.dropCap = b.dropCap;
          hint.dropCapRange = range;
        }
      }
      if (!whole) return;
      if (b.level) hint.level = b.level;
      if (b.quoted) hint.quoted = true;
      if (b.epigraph) hint.epigraph = true;
      if (b.caption) hint.caption = true;
      if (b.role) hint.role ??= b.role;
    });
  const protectedIndex = protectedHeading(titleMetadata);
  demoteFakeHeadings(rich, paragraphs, protectedIndex);
  const result = new Map<number, RichParagraph>();
  rich.forEach((r, i) => {
    alignInlineRanges(paragraphs[i]!.text, r);
    if (
      r.level ||
      r.quoted ||
      r.caption ||
      r.role ||
      r.dropCap ||
      r.smallCaps ||
      r.styles.length ||
      r.rubies.length
    )
      result.set(paragraphs[i]!.index, r);
  });
  return result;
}

/** Limit the old converter workaround to individual prose-like low-level tags.
 * Publisher headings take precedence in the resolver regardless of this hint. */
function demoteFakeHeadings(
  rich: { level: number }[],
  paragraphs: readonly ReaderParagraph[],
  protectedIndex: number | undefined,
) {
  rich.forEach((hint, i) => {
    const p = paragraphs[i]!;
    if (p.index === protectedIndex || hint.level < 5) return;
    const text = p.text.trim();
    if (text.length > 80 || /[，；].*[。！？]$/u.test(text)) hint.level = 0;
  });
}

const cache = new WeakMap<
  readonly ReaderParagraph[],
  { html: string; protectedIndex: number | undefined; rich: RichChapter | null }
>();
const hasMarkup =
  /<(?:ruby|em|i|cite|dfn|abbr|strong|b|small|su[bp]|code|kbd|s|del|h[1-6]|blockquote|figcaption|aside|dialog|time)\b|\b(?:class|epub:type|role|style|data-drop-cap)\s*=/iu;

/** Parse sanitized HTML once per immutable paragraph list and title decision. */
export function richChapter(
  chapter: Pick<ReaderChapter, "html" | "paragraphs"> &
    Partial<Pick<ReaderChapter, "titleMetadata">>,
): RichChapter | null {
  const { html, paragraphs, titleMetadata } = chapter;
  const protectedIndex = protectedHeading(titleMetadata);
  const known = cache.get(paragraphs);
  if (known && known.html === html && known.protectedIndex === protectedIndex) return known.rich;
  let rich: RichChapter | null = null;
  if (hasMarkup.test(html)) {
    if (typeof DOMParser === "undefined") return null;
    const body = new DOMParser().parseFromString(html, "text/html").body;
    rich = alignMarkup(body, paragraphs, titleMetadata);
  }
  cache.set(paragraphs, { html, protectedIndex, rich });
  return rich;
}

export interface InlinePiece extends TextRange {
  readonly publisher?: PublisherRun;
  readonly breakBefore?: true;
  readonly styles: readonly InlineStyle[];
  readonly cue: boolean;
}
export interface InlineGroup {
  readonly pieces: readonly InlinePiece[];
  /** 同一注音下的各片段共用一个 ruby。 */
  readonly ruby?: string;
}

// Index only cuts that change the active styles. Append in source order so
// crossing, duplicated and nested tags all keep readFlow's original ordering.
function styleIntervals(points: readonly number[], styles: RichParagraph["styles"]) {
  const start = points[0]!;
  const end = points[points.length - 1]!;
  const boundaries = new Map<number, number>();
  for (const range of styles) {
    const from = Math.max(start, range.start);
    const to = Math.min(end, range.end);
    if (from < to) {
      boundaries.set(from, 0);
      boundaries.set(to, 0);
    }
  }
  const lists: InlineStyle[][] = [];
  for (const point of points) {
    if (!boundaries.has(point)) continue;
    boundaries.set(point, lists.length);
    lists.push([]);
  }
  // Each iteration emits one required association. Cue-only cuts reuse the list.
  for (const range of styles) {
    const from = boundaries.get(Math.max(start, range.start));
    const to = boundaries.get(Math.min(end, range.end));
    if (from === undefined || to === undefined) continue;
    for (let i = from; i < to; i++) lists[i]!.push(range.style);
  }
  return { boundaries, lists };
}

/** Preserve nested weight and the publisher's other properties across cue,
 * ruby, annotation and image cuts. A fragmented initial must not float twice. */
function styledRun(
  run: PublisherRun | undefined,
  start: number,
  end: number,
  styles: readonly InlineStyle[],
  smallCaps: boolean,
  initial: TextRange | undefined,
  lines: number | undefined,
): PublisherRun | undefined {
  const strong = styles.includes("strong") || run?.semantic === "strong";
  const medium = run?.emphasis === "kai-cjk" || run?.emphasis === "cite-cjk";
  const caps = smallCaps || styles.includes("small-caps");
  const drop = initial && lines !== undefined && start >= initial.start && end <= initial.end;
  if (!medium && !caps && !drop && !(strong && run?.css.fontWeight !== undefined)) return run;
  const css = { ...run?.css };
  if (caps) css.fontVariantCaps = "small-caps";
  if (drop) {
    css.fontSize ??= lines + "em";
    css.lineHeight ??= 1;
    if (start === initial.start && end === initial.end) {
      css.float = "inline-start";
      css.marginInlineEnd = "0.08em";
    }
  }
  if (strong || medium || drop) {
    const weight = Number(css.fontWeight);
    css.fontWeight = Math.max(strong || drop ? 600 : 500, Number.isFinite(weight) ? weight : 0);
  }
  return { ...run, start, end, css };
}

/** 划线、样式和提示只切分组内正文，注音范围决定分组。 */
export function inlineGroups(
  start: number,
  end: number,
  rich: RichParagraph | undefined,
  cue: TextRange | undefined,
  slices: readonly TextRange[] = [],
  publisher?: PublisherParagraph,
): readonly InlineGroup[] {
  if (start >= end) return [];
  const initial = publisher?.dropCapRange ?? rich?.dropCapRange;
  const lines = (publisher?.dropCap ?? rich?.dropCap)?.lines;
  const smallCaps = publisher?.smallCaps ?? rich?.smallCaps ?? false;
  const allStyles = publisher?.smallCapsRanges?.length
    ? [
        ...(rich?.styles ?? []),
        ...publisher.smallCapsRanges.map((r) => ({ ...r, style: "small-caps" as const })),
      ]
    : rich?.styles;
  const ranges = [
    ...(initial ? [initial] : []),
    ...(allStyles ?? []),
    ...(rich?.rubies ?? []),
    ...(cue ? [cue] : []),
    ...slices,
    ...(publisher?.runs ?? []),
  ];
  const cuts = new Set([start, end]);
  for (const r of ranges) {
    if (r.start >= end || r.end <= start) continue;
    if (r.start > start) cuts.add(r.start);
    if (r.end < end) cuts.add(r.end);
  }
  if (publisher)
    for (const offset of publisher.breaks) if (offset > start && offset < end) cuts.add(offset);
  let runIndex = 0;
  const points = [...cuts].sort((a, b) => a - b);
  const intervals = allStyles?.length ? styleIntervals(points, allStyles) : undefined;
  let styles: readonly InlineStyle[] = [];
  const rubies = rich?.rubies.filter((r) => r.start < end && r.end > start) ?? [];
  const groups: { pieces: InlinePiece[]; ruby?: string; until: number }[] = [];
  let ruby = 0;
  for (let i = 0; i + 1 < points.length; i++) {
    const from = points[i]!;
    const to = points[i + 1]!;
    const boundary = intervals?.boundaries.get(from);
    if (intervals && boundary !== undefined) styles = intervals.lists[boundary]!;
    const runs = publisher?.runs;
    while (runs?.[runIndex] && runs[runIndex]!.end <= from) runIndex++;
    const run = runs?.[runIndex];
    const active = run && run.start <= from && run.end >= to ? run : undefined;
    const styled = styledRun(active, from, to, styles, smallCaps, initial, lines);
    const piece: InlinePiece = {
      ...(styled ? { publisher: styled } : {}),
      ...(publisher?.breaks.has(from) ? { breakBefore: true } : {}),
      start: from,
      end: to,
      styles,
      cue: !!cue && cue.start <= from && cue.end >= to,
    };
    const last = groups.at(-1);
    if (last && from < last.until) {
      last.pieces.push(piece);
      continue;
    }
    while (rubies[ruby] && rubies[ruby]!.end <= from) ruby++;
    const own = rubies[ruby];
    if (own && own.start <= from)
      groups.push({
        pieces: [piece],
        until: own.end,
        ...(own.start === from && { ruby: own.text }),
      });
    else groups.push({ pieces: [piece], until: to });
  }
  return groups;
}

import {
  normalizePublisherMode,
  publisherChapterSchema,
  type EffectivePublisherMode,
  type PublisherChapter,
  type PublisherStyle,
  type PublisherFlowGroup,
  type PublisherSemanticRole,
  type TypographyOverride,
} from "@powlshaw/contracts";
import { isGraphemeBoundary, isGraphemeRange } from "@powlshaw/reader-core";
import type { CSSProperties } from "react";
import type { ReaderChapter, ReaderParagraph } from "@/ports/types";
import { richChapter, type RichChapter, type RichParagraph, type InlineStyle } from "./rich-text";
import { scriptGraphemes, splitScriptEmphasis, type EmphasisKind } from "./scriptEmphasis";

type Layout = PublisherChapter["layout"];
type Mode = NonNullable<TypographyOverride["font"]>["publisherMode"];
type BoxKind = "box" | "callout" | "aside";
type Role = PublisherSemanticRole | "drop_cap";
type Kind = PublisherFlowGroup["kind"];
type Flow = PublisherFlowGroup;
type Editorial = Pick<PublisherStyle, "dropCapLines" | "dropCapChars" | "fontVariantCaps">;
type Style = Omit<PublisherStyle, "semanticRole"> & { semanticRole?: Role | undefined };
type Row = Omit<Layout["paragraphs"][string], "role"> & Editorial & { role?: Role | undefined };
type Publication = Omit<PublisherChapter, "layout" | "manifest"> & {
  manifest: Omit<PublisherChapter["manifest"], "styles"> & { styles: Record<string, Style> };
  layout: Omit<Layout, "paragraphs" | "groups"> & {
    paragraphs: Record<string, Row>;
    groups?: Flow[] | undefined;
  };
};

export interface PublisherRun {
  start: number;
  end: number;
  css: CSSProperties;
  semantic?: InlineStyle;
  emphasis?: EmphasisKind;
}
export interface PublisherParagraph {
  semanticOnly?: boolean;
  special?: boolean;
  line: CSSProperties;
  container: CSSProperties;
  runs: PublisherRun[];
  breaks: Set<number>;
  role?: Role;
  headingLevel?: number;
  groupId?: string;
  listDepth?: number;
  listOrdinal?: number;
  tableRow?: number;
  tableCol?: number;
  tableHeader?: boolean;
}
export interface ResolvedFlowGroup extends Flow {
  rule: "subtle" | "none";
  style: CSSProperties;
}
type FaceDescriptors = NonNullable<PublisherChapter["manifest"]["fontDescriptors"]>;
export interface EmbeddedFace extends Omit<FaceDescriptors[string], "variationAxes"> {
  family: string;
  url: string;
  fontRef?: string;
  variationAxes?: string | Readonly<Record<string, number>> | undefined;
}
export function embeddedFaceKey({ family, url, ...descriptor }: EmbeddedFace) {
  return JSON.stringify([family, url, descriptor]);
}
const chapterFaces = new WeakMap<ReaderChapter, EmbeddedFace[]>();
function stableFaces(chapter: ReaderChapter, faces: Map<string, EmbeddedFace>) {
  const previous = chapterFaces.get(chapter);
  if (previous?.length === faces.size && previous.every((face) => faces.has(embeddedFaceKey(face))))
    return previous;
  const next = Array.from(faces.values());
  chapterFaces.set(chapter, next);
  return next;
}

export function isBox(kind: unknown): kind is BoxKind {
  return kind === "box" || kind === "callout" || kind === "aside";
}

// Legacy paragraph rows can carry the same cap hints as manifest styles.
// Keep the original style bounds and leave all invalid values for strict parsing.
function editorialFields(source: Editorial) {
  const fields: Editorial = {};
  const { fontVariantCaps } = source;
  for (const key of ["dropCapLines", "dropCapChars"] as const) {
    const value = source[key];
    if (value !== undefined && Number.isInteger(value) && value >= 0 && value <= 4)
      fields[key] = value;
  }
  if (
    fontVariantCaps === "small-caps" ||
    fontVariantCaps === "all-small-caps" ||
    fontVariantCaps === "normal"
  )
    fields.fontVariantCaps = fontVariantCaps;
  return fields;
}

function projectRecord<
  T extends Editorial & { role?: Role | undefined; semanticRole?: Role | undefined },
>(record: Record<string, T>, key: "role" | "semanticRole") {
  const extras = new Map<
    string,
    Editorial & { role?: Role | undefined; semanticRole?: Role | undefined }
  >();
  const clean = { ...record };
  for (const [id, entry] of Object.entries(record)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const copy = { ...entry };
    const fields: Editorial = key === "role" ? editorialFields(entry) : {};
    for (const k of Object.keys(fields) as (keyof Editorial)[]) delete copy[k];
    if (entry[key] === "drop_cap") {
      Object.assign(fields, { [key]: entry[key] });
      delete copy[key];
    }
    if (Object.keys(fields).length) extras.set(id, fields);
    clean[id] = copy;
  }
  return { clean, extras };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// Only the pre-3.9.1 bridge used a sibling descriptor map and cache markers.
// Repair individual face references, then validate the entire chapter strictly.
function projectFonts(input: PublisherChapter, styles: Record<string, Style>) {
  const { fontDescriptors: legacy, ...chapter } = input as PublisherChapter & {
    fontDescriptors?: unknown;
  };
  const manifest = { ...chapter.manifest };
  for (const field of ["_classifier", "_inline", "_flow"] as const)
    Reflect.deleteProperty(manifest, field);
  const { fontRefs } = manifest;
  if (!Array.isArray(fontRefs) || fontRefs.length > 128 || !isRecord(chapter.fonts)) return;
  const shape = publisherChapterSchema.shape.manifest.shape;
  const allowed = new Set(fontRefs.filter((ref) => shape.fontRefs.element.safeParse(ref).success));
  manifest.fontRefs = [...allowed];
  for (const style of Object.values(styles)) {
    if (isRecord(style) && style.fontRef !== undefined && !allowed.has(style.fontRef))
      delete style.fontRef;
  }
  const fonts = Object.fromEntries(
    Object.entries(chapter.fonts).filter(
      ([ref, url]) => allowed.has(ref) && typeof url === "string" && url.length <= 160,
    ),
  );
  const faces = manifest.fontDescriptors ?? legacy;
  if (faces !== undefined) {
    if (!isRecord(faces)) return;
    const descriptors: FaceDescriptors = {};
    for (const ref of allowed) {
      const entry = faces[ref];
      if (!isRecord(entry)) continue;
      const value = manifest.fontDescriptors
        ? entry
        : Object.fromEntries(
            Object.entries({
              weight: entry.weight ?? entry.fontWeight,
              style: entry.style ?? entry.fontStyle,
              stretch: entry.stretch,
              unicodeRange: entry.unicodeRange,
              variationAxes: entry.variationAxes,
            }).filter(([, field]) => field !== undefined),
          );
      const parsed = shape.fontDescriptors.unwrap().safeParse({ [ref]: value });
      if (parsed.success) descriptors[ref] = parsed.data[ref]!;
    }
    manifest.fontDescriptors = descriptors;
  }
  return { ...chapter, fonts, manifest: { ...manifest, styles } };
}

function validatePublisher(chapter: ReaderChapter): Publication | undefined {
  const input = chapter.publisher;
  if (!input) return;
  const parsed = publisherChapterSchema.safeParse(input);
  if (parsed.success) return parsed.data;
  const { manifest, layout } = input;
  if (
    !manifest?.styles ||
    typeof manifest.styles !== "object" ||
    Array.isArray(manifest.styles) ||
    !layout?.paragraphs ||
    typeof layout.paragraphs !== "object" ||
    Array.isArray(layout.paragraphs)
  )
    return;
  const styles = projectRecord<Style>(manifest.styles, "semanticRole");
  const rows = projectRecord<Row>(layout.paragraphs, "role");
  const projected = projectFonts(input, styles.clean);
  if (!projected) return;
  const candidate = {
    ...projected,
    layout: { ...layout, paragraphs: rows.clean },
  };
  const checked = publisherChapterSchema.safeParse(candidate);
  let pub: Publication | undefined = checked.data;
  if (!checked.success) {
    // Only malformed individual runs may be discarded, never a manifest error.
    const invalid = new Map<string, Set<number>>();
    for (const { path } of checked.error.issues) {
      const [section, paragraphs, key, runs, index] = path;
      if (
        section !== "layout" ||
        paragraphs !== "paragraphs" ||
        typeof key !== "string" ||
        runs !== "runs" ||
        typeof index !== "number"
      )
        return;
      const indices = invalid.get(key) ?? new Set<number>();
      indices.add(index);
      invalid.set(key, indices);
    }
    for (const [key, indices] of invalid) {
      const row = rows.clean[key]!;
      row.runs = row.runs!.filter((_, i) => !indices.has(i));
    }
    pub = publisherChapterSchema.safeParse(candidate).data;
  }
  if (!pub) return;
  for (const [id, fields] of styles.extras) Object.assign(pub.manifest.styles[id]!, fields);
  for (const [id, fields] of rows.extras) Object.assign(pub.layout.paragraphs[id]!, fields);
  return pub;
}

const kaiti = '"LXGW WenKai", "Kaiti SC", KaiTi, STKaiti, "Noto Serif SC", cursive, serif';
const fangsong = '"Zhuque Fangsong", STFangsong, FangSong, "Noto Serif SC", serif';
const display = '"Noto Serif SC", "Source Han Serif SC", SimSun, serif';
const fallbacks = {
  serif: "var(--font-body-serif)",
  "sans-serif": "var(--font-ui)",
  monospace: '"JetBrains Mono", Consolas, monospace',
  cursive: kaiti,
  kaiti,
  fangsong,
};
const resource =
  /^(?:https?:\/\/psreader\.localhost|psreader:\/\/localhost)\/v3\/([a-f0-9]{32})\/publisher_(f(?:0|[1-9]\d?|1[01]\d|12[0-7]))$/;

// The face name is generated entirely from the validated local resource ID.
// A saved reader family (including "default") must never disable EPUB faces.
export function publisherCss(
  fonts: PublisherChapter["fonts"],
  faces: Map<string, EmbeddedFace>,
  edits?: TypographyOverride,
  descriptors?: FaceDescriptors,
) {
  return (s: Style, base?: Style, semanticFamily?: string) => {
    const css: CSSProperties = {};
    const fallback = s.fallbackFamily && fallbacks[s.fallbackFamily];
    const ref = s.fontRef;
    const url = ref && fonts[ref];
    const found = url && resource.exec(url);
    const customFamily = edits?.font?.family !== undefined;
    if (!customFamily) {
      if (ref && url && found && found[2] === ref) {
        const family = "PSPub_" + found[1] + "_" + ref;
        const descriptor = descriptors?.[ref];
        const face: EmbeddedFace = descriptor
          ? { family, url, fontRef: ref, ...descriptor }
          : { family, url };
        faces.set(embeddedFaceKey(face), face);
        css.fontFamily = '"' + family + '", ' + (fallback ?? semanticFamily ?? fallbacks.serif);
        if (descriptor?.style) css.fontStyle = descriptor.style;
        if (descriptor?.weight !== undefined) {
          const [lo, hi] = String(descriptor.weight).split(" ").map(Number);
          // A variable face registers its range on FontFace, never on a text node.
          if (lo !== undefined && hi === undefined) css.fontWeight = lo;
        }
      } else if (fallback) css.fontFamily = fallback;
    }
    if (s.fontWeight) css.fontWeight = s.fontWeight;
    if (s.fontStyle) css.fontStyle = s.fontStyle;
    // Inline ratios are relative to their parent block, never to the chapter.
    if (s.relativeFontSize && s.semanticRole !== "ruby" && edits?.font?.size === undefined)
      css.fontSize = s.relativeFontSize + "em";
    if (s.relativeLineHeight) css.lineHeight = s.relativeLineHeight;
    if (s.letterSpacing !== undefined) css.letterSpacing = s.letterSpacing + "em";
    if (s.wordSpacing !== undefined) css.wordSpacing = s.wordSpacing + "em";
    if (!base) {
      if (s.textAlign) css.textAlign = s.textAlign;
      if (s.textIndentPercent !== undefined) css.textIndent = s.textIndentPercent + "%";
      else if (s.textIndent !== undefined) css.textIndent = s.textIndent + "em";
    }
    const direction = edits?.layout?.writingDirection;
    if (s.writingMode && (!direction || direction === "publisher")) css.writingMode = s.writingMode;
    if (s.textOrientation) css.textOrientation = s.textOrientation;
    if (s.whiteSpace) css.whiteSpace = s.whiteSpace === "normal" ? "pre-line" : s.whiteSpace;
    if (s.textDecoration) css.textDecoration = s.textDecoration;
    if (s.verticalAlign) css.verticalAlign = s.verticalAlign;
    if (s.emphasis) css.textEmphasisStyle = css.WebkitTextEmphasisStyle = s.emphasis;
    if (s.ruby) css.rubyPosition = s.ruby;
    return css;
  };
}

const borderSides = ["borderTop", "borderRight", "borderBottom", "borderLeft"] as const;

function visibleBorder(edge: Style["borderLeft"]) {
  return !!edge && edge.width > 0 && edge.style !== "none";
}

function boxCss(s: Style, flat: boolean, framed = false) {
  const css: CSSProperties = {};
  const space = s.blockSpacing;
  if (space?.before !== undefined) css.marginBlockStart = space.before + "em";
  if (space?.after !== undefined) css.marginBlockEnd = space.after + "em";
  // Keep publisher tints subordinate to the active paper, including DK2.
  if (!framed && s.backgroundColor === "none") css.backgroundColor = "transparent";
  else if (!framed && s.backgroundColor) {
    const strength = s.backgroundColor === "panel" ? 6 : 4;
    css.backgroundColor =
      "color-mix(in oklab, var(--ink-primary) " + strength + "%, var(--bg-sheet))";
  }
  for (const key of [
    "marginLeft",
    "marginRight",
    "paddingTop",
    "paddingRight",
    "paddingBottom",
    "paddingLeft",
  ] as const)
    if (s[key] !== undefined) css[key] = s[key] + "em";
  if (s.marginLeftPercent !== undefined) css.marginLeft = s.marginLeftPercent + "%";
  if (s.marginRightPercent !== undefined) css.marginRight = s.marginRightPercent + "%";
  for (const key of borderSides) {
    const edge = s[key];
    // A publisher reset on a physical edge can hide the logical group rule.
    if (!framed && edge && (!flat || visibleBorder(edge)))
      css[key] = edge.width + "px " + edge.style + " currentColor";
  }
  if (!framed) {
    if (flat) css.borderRadius = 0;
    else if (s.borderRadius !== undefined) css.borderRadius = s.borderRadius;
  }
  if (s.breakBefore) css.breakBefore = s.breakBefore;
  if (s.breakAfter) css.breakAfter = s.breakAfter;
  if (s.breakInside) css.breakInside = s.breakInside;
  if (s.listStyleType) css.listStyleType = s.listStyleType;
  return css;
}

const headingMetrics = [
  [1.38, 700, 1.42],
  [1.24, 600, 1.48],
  [1.14, 600, 1.52],
  [1.06, 600, 1.58],
  [1.02, 600, 1.65],
  [1, 550, 1.7],
] as const;

export function headingScale(level: number, size = 18) {
  const scale = headingMetrics[level - 1]?.[0] ?? 1;
  return Number((1 + (scale - 1) * Math.min(1, 18 / size)).toFixed(3));
}

const groupRole: Record<Kind, Role> = {
  list: "list_item",
  figure: "body",
  verse: "verse",
  letter: "letter",
  table: "table",
  epigraph: "epigraph",
  quote: "quote",
  toc: "toc",
  index: "index_entry",
  notes: "footnote",
  title_page: "title_page",
  copyright: "copyright",
  box: "box",
  callout: "callout",
  aside: "aside",
};
const roleGroup: Partial<Record<Role, Kind>> = {
  quote: "quote",
  epigraph: "epigraph",
  dedication: "epigraph",
  letter: "letter",
  salutation: "letter",
  closing: "letter",
  verse: "verse",
  stanza: "verse",
  list_item: "list",
  table: "table",
  title_page: "title_page",
  copyright: "copyright",
  toc: "toc",
  index: "index",
  box: "box",
  callout: "callout",
  aside: "aside",
};
const ends = new Set<Role>(["signature", "attribution", "byline", "date"]);
const date =
  /^(?:[一二三四五六七八九〇零\d]{2,4}年(?:[一二三四五六七八九十\d]{1,3}月(?:[一二三四五六七八九十\d]{1,3}[日号])?)?|\d{4}[./-]\d{1,2}[./-]\d{1,2})[。.]?$/u;
const dash = /^(?:——|──|--|—)\s*\S/u;
const bookCredit =
  /^(?:(?:——|──|--|—)\s*)?([^《》，。！？；：:]{1,40}?)\s*[:：]?\s*《[^《》\n]{1,60}》[第页卷章节篇一二三四五六七八九十百〇零\d\s.．,，、:：\-–—]*$/u;

function signedSource(text: string) {
  if (text.length > 120) return false;
  const name = bookCredit.exec(text)?.[1]?.trim();
  if (!name) return false;
  const clean = name.replace(/[….]+$/u, "").trim();
  if (!clean) return false;
  // A short cross-reference or a sentence ending in a title can look like a name.
  if (
    /[我你他她它的读看写在说是有了]|推荐|提到|引用|出自|来自|喜欢|翻开|这本|一本|关于/u.test(name)
  )
    return false;
  if (
    /参见|详见|另见|可见|参考|参阅|翻阅|查阅|摘自|例如|比如|讨论|提及|包括|收录|本书|本文/u.test(
      name,
    )
  )
    return false;
  if (/^\p{Script=Han}{2,5}$/u.test(clean)) return true;
  if (/^\p{Script=Han}+(?:[·・]\p{Script=Han}+)+$/u.test(clean)) return true;
  return /^\p{Lu}\p{L}*(?:[ ·.'’\-]+\p{Lu}\p{L}*)*$/u.test(clean);
}

function quoteKind(kind: string | undefined) {
  return kind === "quote" || kind === "epigraph";
}

interface Block {
  p: ReaderParagraph;
  row: Row;
  style: Style;
  role: Role;
  level: number;
  rich: RichParagraph | undefined;
  group?: ResolvedFlowGroup;
}

// Plain-text imports can carry the same block hints as the reading-focus layer.
function paragraphHint(p: ReaderParagraph): Role | undefined {
  const hint = p as ReaderParagraph & {
    blockType?: string;
    kind?: string;
    type?: string;
    isPoetry?: boolean;
    poetry?: boolean;
  };
  if (hint.isPoetry || hint.poetry) return "verse";
  const kind = hint.blockType ?? hint.kind ?? hint.type;
  if (kind === "blockquote") return "quote";
  if (kind === "poetry") return "verse";
  if (kind === "pre") return "code";
  if (
    kind &&
    (Object.hasOwn(roleGroup, kind) ||
      ends.has(kind as Role) ||
      ["subtitle", "dialogue", "monologue", "caption", "code", "index_entry", "drop_cap"].includes(
        kind,
      ))
  )
    return kind as Role;
}

function blocksFor(
  chapter: ReaderChapter,
  pub: Publication | undefined,
  rich: RichChapter | null,
): Block[] {
  const meta = chapter.titleMetadata;
  const doc = pub?.layout.documentRole;
  return chapter.paragraphs.map((p) => {
    const row: Row = pub?.layout.paragraphs[p.index] ?? {};
    const style: Style = (row.styleId && pub?.manifest.styles[row.styleId]) || {};
    const hint = rich?.get(p.index);
    const explicit = row.role ?? style.semanticRole;
    const heading = meta?.display === "existing_heading" && meta.headingParagraphIndex === p.index;
    const level = heading
      ? (meta.headingLevel ?? row.headingLevel ?? style.headingLevel ?? 1)
      : (row.headingLevel ??
        style.headingLevel ??
        (explicit === "heading" ? hint?.level || 2 : !explicit ? (hint?.level ?? 0) : 0));
    let role: Role = level ? "heading" : (explicit ?? "body");
    // A rich credit can be nested in a publisher blockquote. Resolve it
    // before grouping even when every row carries the enclosing quote role.
    if (!p.hasHeimu && hint?.role && ends.has(hint.role) && quoteKind(role)) role = hint.role;
    if (role === "body") {
      const text = p.text.trim();
      if (p.isCaption || hint?.caption) role = "caption";
      else if (!p.hasHeimu && hint?.role) role = hint.role;
      else if (doc === "toc" || doc === "title_page" || doc === "copyright") role = doc;
      else if (doc === "index") role = "index_entry";
      else if (doc === "notes") role = "footnote";
      else if (style.tableRow !== undefined) role = "table";
      else if (style.listDepth !== undefined || style.listOrdinal !== undefined) role = "list_item";
      else if (!p.hasHeimu && /^(?:[*＊·•—\-]\s*){3,}$/u.test(text)) role = "separator";
      else if (!p.hasHeimu && text.length <= 32 && date.test(text.replace(/\s+/gu, "")))
        role = "date";
      else if (hint?.epigraph || doc === "epigraph") role = "epigraph";
      else if (hint?.quoted) role = "quote";
      else if (
        hint?.styles.some((s) => s.style === "code" && s.start === 0 && s.end === p.text.length)
      )
        role = "code";
      else {
        role = paragraphHint(p) ?? (hasInitial(style, row) ? "drop_cap" : "body");
      }
    }
    return { p, row, style, level, role, rich: hint };
  });
}

// Only a short opening (or a repeated pair) plus an independent source line
// is evidence for an unmarked epigraph. A book title inside prose is not.
function inferEpigraphs(blocks: Block[]) {
  const pairs = blocks.map(({ role, p }, i) => {
    const next = blocks[i + 1];
    if (role !== "body" || !next || p.hasHeimu || p.imageUrl || next.p.hasHeimu || next.p.imageUrl)
      return false;
    const text = p.text.trim();
    if (!text || text.length > 120 || /[\r\n]/u.test(text)) return false;
    return (
      next.role === "attribution" || (next.role === "body" && signedSource(next.p.text.trim()))
    );
  });
  let opening = true;
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!;
    if (pairs[i] && (opening || pairs[i - 2] || pairs[i + 2])) {
      block.role = "epigraph";
      blocks[++i]!.role = "attribution";
    } else if (
      block.p.text.trim() &&
      !["heading", "subtitle", "byline", "separator"].includes(block.role)
    ) {
      opening = false;
    }
  }
}

function isCredit(block: Block) {
  if (ends.has(block.role)) return true;
  if (block.p.hasHeimu || block.p.imageUrl || !(block.role === "body" || quoteKind(block.role)))
    return false;
  const text = block.p.text.trim();
  if (!text || text.length > 120) return false;
  const aligned = block.style.textAlign === "right" || block.style.textAlign === "end";
  if (text.includes("《")) {
    return signedSource(text) || /^(?:——|──|--|—)\s*《[^《》]+》[\d.：:卷章节\s]*$/u.test(text);
  }
  return (
    dash.test(text) ||
    date.test(text.replace(/\s+/gu, "")) ||
    (aligned && text.length <= 40 && !/[。！？!?]/u.test(text))
  );
}

// Ranges use paragraph positions. Only the paragraph map and anchors use p.index.
// A declaration can span several independent quotations. Keep its outer limit
// separate from each rendered segment so a terminal credit cannot be reopened.
function groupBlocks(blocks: Block[], pub: Publication | undefined) {
  const declared = [...(pub?.layout.groups ?? [])].sort(
    (a, b) => a.start - b.start || b.endExclusive - a.endExclusive,
  );
  const groups: ResolvedFlowGroup[] = [];
  const stack: { source: Flow; group: ResolvedFlowGroup }[] = [];
  const ids = new Set<string>();
  function add(item: Flow): ResolvedFlowGroup {
    const group: ResolvedFlowGroup = { ...item, rule: "none", style: {} };
    groups.push(group);
    return group;
  }
  let cursor = 0;
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!;
    const prior = blocks[i - 1];
    const previous = prior?.group;
    while (stack.length && stack.at(-1)!.source.endExclusive <= i) stack.pop();
    const frame = stack.at(-1);
    if (frame && frame.group.endExclusive === i) {
      // Some importers wrap the following prose in the same blockquote.
      // Resume only when a new quotation has its own evidence.
      const next = blocks[i + 1];
      if (quoteKind(block.role) || (block.role === "body" && next && isCredit(next))) {
        frame.group = add({
          ...frame.source,
          parentId: frame.group.parentId,
          id: "split:" + i,
          start: i,
        });
      } else stack.pop();
    }
    while (declared[cursor]?.start === i) {
      const source = declared[cursor++]!;
      const parent = stack.at(-1);
      if (
        ids.has(source.id) ||
        source.endExclusive > (parent?.source.endExclusive ?? blocks.length)
      )
        continue;
      ids.add(source.id);
      const group = add({ ...source, parentId: parent?.group.id });
      stack.push({ source, group });
    }
    const owner = stack.at(-1)?.group;
    const adjacent =
      previous &&
      prior &&
      !ends.has(prior.role) &&
      (owner === previous || previous.parentId === owner?.id || !owner);
    if (previous && adjacent && quoteKind(previous.kind) && isCredit(block)) {
      block.role = "attribution";
      previous.endExclusive = i + 1;
      block.group = previous;
      continue;
    }
    // A quote nested in an aside still needs a wrapper of its own.
    if (owner && !(quoteKind(block.role) && !quoteKind(owner.kind))) {
      block.group = owner;
      if (block.role === "body" || (block.role === "quote" && owner.kind === "epigraph"))
        block.role = groupRole[owner.kind];
      if (quoteKind(owner.kind) && ends.has(block.role)) owner.endExclusive = i + 1;
      continue;
    }
    const kind = roleGroup[block.role];
    if (!kind) {
      if (previous?.kind === "letter" && !previous.parentId && ends.has(block.role)) {
        block.group = previous;
        previous.endExclusive = i + 1;
      }
      continue;
    }
    if (
      prior &&
      previous &&
      adjacent &&
      previous.kind === kind &&
      previous.id.startsWith("auto:") &&
      prior.row.groupId === block.row.groupId
    ) {
      previous.endExclusive = i + 1;
      block.group = previous;
    } else {
      block.group = add({
        id: "auto:" + i,
        ...(owner && { parentId: owner.id }),
        kind,
        start: i,
        endExclusive: i + 1,
        ...(kind === "list" && { ordered: block.style.listOrdinal !== undefined }),
      });
    }
  }
  return groups;
}

const structureLine = "1px solid var(--reader-rule)";
function styleGroups(
  groups: ResolvedFlowGroup[],
  pub: Publication | undefined,
  preserve: boolean,
  css: ReturnType<typeof publisherCss>,
  mode: EffectivePublisherMode,
  totalBlocks: number,
) {
  for (const group of groups) {
    const { kind, style, styleId } = group;
    const source = preserve && styleId ? pub?.manifest.styles[styleId] : undefined;
    const bordered = source && borderSides.some((key) => visibleBorder(source[key]));
    style.borderRadius = 0;
    if (quoteKind(kind)) {
      const embedded = group.start > 0 && group.endExclusive < totalBlocks;
      group.rule =
        mode === "smart" && kind === "quote" && !bordered && embedded ? "subtle" : "none";
      style.marginBlockStart = kind === "epigraph" ? "0.9em" : "0.75em";
      style.marginBlockEnd = kind === "epigraph" ? "1.15em" : "0.95em";
      if (kind === "epigraph") {
        style.breakInside = "avoid";
      }
    } else if (kind === "verse" || kind === "letter") {
      style.marginBlockStart = "0.8em";
      style.marginBlockEnd = "1em";
    } else if (isBox(kind)) {
      if (!bordered) {
        style.borderBlockStart = structureLine;
        style.borderBlockEnd = structureLine;
      }
      if (source?.paddingTop === undefined) style.paddingBlockStart = "0.65em";
      if (source?.paddingBottom === undefined) style.paddingBlockEnd = "0.65em";
    }
    if (quoteKind(kind) || isBox(kind) || kind === "verse" || kind === "letter") {
      if (quoteKind(kind) && source?.paddingLeft === undefined)
        style.paddingInline = kind === "epigraph" ? "0.9em" : "1.1em";
      if (source?.paddingLeft === undefined)
        style.paddingInlineStart = quoteKind(kind) ? "1.1em" : "0.9em";
      if (source?.paddingRight === undefined)
        style.paddingInlineEnd = kind === "quote" ? "0.4em" : "0.9em";
    }
    if (source) Object.assign(style, css(source), boxCss(source, true));
  }
}

const fangRoles = new Set<Role>([
  "quote",
  "epigraph",
  "dedication",
  "letter",
  "salutation",
  "closing",
  "attribution",
  "signature",
  "byline",
  "date",
  "caption",
  "index",
  "index_entry",
]);

function semanticFamily(role: Role) {
  if (fangRoles.has(role)) return fangsong;
  if (role === "verse" || role === "stanza") return kaiti;
  if (role === "heading" || role === "subtitle") return display;
  if (role === "code") return fallbacks.monospace;
}

function paragraphStyle(
  block: Block,
  mode: EffectivePublisherMode,
  edits: TypographyOverride | undefined,
  css: ReturnType<typeof publisherCss>,
) {
  const { role, level, style, group } = block;
  const uniform = mode === "uniform";
  const preserve = mode === "preserve";
  const family = uniform ? undefined : semanticFamily(role);
  const line: CSSProperties = {};
  const container: CSSProperties = {};
  if (uniform) line.color = "var(--ink-primary)";
  const align = style.textAlign;
  const positioned = align === "center" || align === "right" || align === "end";
  if (positioned) line.textAlign = align;
  if (role !== "body" || positioned || level) line.textIndent = "0em";

  if (level) {
    const [, weight, leading] = headingMetrics[level - 1] ?? headingMetrics[0];
    line.fontSize = headingScale(level, edits?.font?.size) + "em";
    line.fontWeight = weight;
    line.lineHeight = leading;
    line.paddingBlockEnd = 0;
    container.marginBlockStart = level <= 2 ? "1.15em" : "0.9em";
    container.marginBlockEnd = level <= 2 ? "0.65em" : "0.45em";
    container.breakAfter = "avoid";
  } else if (ends.has(role) || role === "closing") {
    line.textAlign = "right";
    line.fontSize ??= "max(12px, 0.9em)";
    line.lineHeight = 1.65;
    container.marginBlockStart = "0.3em";
    container.breakBefore = "avoid";
  } else if (role === "subtitle") {
    line.fontSize ??= "1.08em";
    line.lineHeight = 1.6;
    line.fontWeight = 550;
    container.marginBlockEnd = "0.75em";
    container.breakAfter = "avoid";
  } else if (role === "caption") {
    line.textAlign = "center";
    line.fontSize ??= "max(12px, 0.88em)";
    line.lineHeight = 1.6;
    container.marginBlockStart = "0.35em";
    container.marginBlockEnd = "0.75em";
    container.breakBefore = "avoid";
  } else if (role === "separator" || role === "dedication" || role === "title_page") {
    line.textAlign ??= "center";
  } else if (quoteKind(role)) {
    if (preserve) {
      line.fontSize ??= "max(12px, 0.96em)";
      line.lineHeight = 1.75;
      line.textAlign ??= "start";
    }
  } else if (role === "verse" || role === "stanza") {
    line.whiteSpace = "pre-wrap";
    line.lineHeight = 1.85;
    if (preserve) line.textAlign ??= "start";
    container.marginBlockEnd = role === "stanza" ? "0.85em" : "0.18em";
  } else if (role === "letter" || role === "salutation") {
    if (preserve && role === "letter") line.textIndent = "var(--type-indent, 2em)";
    if (role === "salutation") container.breakAfter = "avoid";
    line.lineHeight = 1.8;
  } else if (role === "dialogue" || role === "monologue") {
    if (preserve) line.textIndent = role === "dialogue" ? "1em" : "var(--type-indent, 2em)";
    if (role === "monologue") container.paddingInlineStart = "1em";
    container.marginBlockEnd = "0.55em";
  } else if (role === "code") {
    line.whiteSpace = "pre-wrap";
    line.lineHeight = 1.55;
    line.fontSize ??= "max(12px, 0.92em)";
    container.paddingInlineStart = "0.85em";
    container.marginBlockStart = "0.65em";
  } else if (role === "index" || role === "index_entry" || role === "toc") {
    if (preserve) line.textIndent = "-1.5em";
    line.paddingInlineStart = "1.5em";
    container.marginBlockEnd = role === "toc" ? "0.45em" : "0.25em";
    line.lineHeight = 1.65;
  } else if (isBox(role)) {
    line.lineHeight = 1.75;
  }
  if (style.ruby) line.rubyPosition = style.ruby;
  if (preserve) {
    // The canvas applies publisher styles on group wrappers. Respect inherited
    // publisher typography before using a semantic fallback on the child.
    const inherited = group?.style;
    if (inherited?.fontFamily) line.fontFamily = "inherit";
    if (inherited?.fontSize && !level) line.fontSize = "inherit";
    if (inherited?.fontWeight && !level) line.fontWeight = inherited.fontWeight;
    if (inherited?.lineHeight && !level) line.lineHeight = inherited.lineHeight;
    if (inherited?.textAlign && !ends.has(role) && role !== "closing")
      line.textAlign = inherited.textAlign;
    Object.assign(line, css(style, undefined, family));
    Object.assign(
      container,
      boxCss(
        style,
        !!group || quoteKind(role) || isBox(role),
        isBox(group?.kind) && role === "body",
      ),
    );
    if (style.paddingLeft !== undefined) delete container.paddingInlineStart;
    if (level) line.textIndent = "0em";
    if (edits?.paragraph) {
      if (edits.paragraph.textAlign && edits.paragraph.textAlign !== "publisher")
        line.textAlign = edits.paragraph.textAlign;
      if (
        !level &&
        edits.paragraph.firstLineIndent !== undefined &&
        (edits.paragraph.textAlign === "left" || edits.paragraph.textAlign === "justify")
      )
        line.textIndent = "var(--type-indent)";
      if (edits.paragraph.letterSpacing !== undefined) line.letterSpacing = "var(--type-letter)";
      if (edits.paragraph.wordSpacing !== undefined) line.wordSpacing = "var(--type-word)";
      if (edits.paragraph.lineHeight !== undefined) line.lineHeight = "var(--type-leading)";
    }
  }
  // Unedited prose inherits the bounded CSS preference (or the book's indent).
  // A per-book edit, including zero, wins only on an ordinary flowing line.
  const indent = edits?.paragraph?.firstLineIndent;
  if (
    role === "body" &&
    !level &&
    indent !== undefined &&
    line.textAlign !== "center" &&
    line.textAlign !== "end" &&
    line.textAlign !== "right"
  )
    line.textIndent = indent + "em";
  return { line, container };
}

// Keep source text, ruby anchors and selection offsets intact. Only Latin
// initials are enlarged. A combining sequence counts as a single initial.
function hasInitial(style: Style, row?: Row) {
  const lines = row?.dropCapLines ?? style.dropCapLines;
  const chars = row?.dropCapChars ?? style.dropCapChars;
  return lines !== 0 && chars !== 0 && (lines !== undefined || chars !== undefined);
}

function initialRange(block: Block, style: Style, start: number, end: number) {
  const { p } = block;
  if (p.hasHeimu || block.level || style.dropCapLines === 0 || style.dropCapChars === 0) return;
  const lines = style.dropCapLines ?? 2;
  const count = style.dropCapChars ?? 1;
  let from = start;
  let to = start;
  let used = 0;
  for (const { segment, index } of scriptGraphemes(p.text.slice(start, end))) {
    if (!used && /^\s+$/u.test(segment)) continue;
    if (!/^\p{Script=Latin}/u.test(segment)) break;
    if (!used) from = start + index;
    to = start + index + segment.length;
    if (++used === count) break;
  }
  if (used) return { start: from, end: to, lines };
}

function inlineRuns(
  block: Block,
  mode: EffectivePublisherMode,
  pub: Publication | undefined,
  css: ReturnType<typeof publisherCss>,
) {
  const { p, row, style, rich } = block;
  const runs: PublisherRun[] = [];
  const preserve = mode === "preserve";
  const valid: NonNullable<Row["runs"]> = [];
  for (const run of row.runs ?? []) {
    if (
      !pub?.manifest.styles[run.styleId] ||
      run.start < (valid.at(-1)?.end ?? 0) ||
      run.end <= run.start ||
      !isGraphemeRange(p.text, run.start, run.end)
    )
      continue;
    valid.push(run);
  }
  const hints =
    rich?.styles.filter(
      (s) =>
        ["em", "i", "cite", "dfn", "code"].includes(s.style) &&
        isGraphemeRange(p.text, s.start, s.end),
    ) ?? [];
  const baseCaps = row.fontVariantCaps ?? style.fontVariantCaps;
  let initial =
    block.role === "drop_cap" || hasInitial(style, row)
      ? initialRange(block, { ...style, ...editorialFields(row) }, 0, p.text.length)
      : undefined;
  if (!valid.length && !hints.length && !baseCaps && !initial && style.fontStyle !== "italic")
    return runs;

  // Resolve nested rich hints and publisher runs onto disjoint intervals.
  hints.sort((a, b) => a.start - b.start || b.end - a.end);
  const active: typeof hints = [];
  const cuts = new Set([0, p.text.length]);
  for (const r of valid) {
    if (initial) break;
    const raw = pub?.manifest.styles[r.styleId];
    if (raw && (raw.semanticRole === "drop_cap" || hasInitial(raw)))
      initial = initialRange(block, raw, r.start, r.end);
  }
  for (const r of [...valid, ...hints]) {
    cuts.add(r.start);
    cuts.add(r.end);
  }
  if (initial) {
    cuts.add(initial.start);
    cuts.add(initial.end);
  }
  // Emphasis treats Greek, Cyrillic and Latin as one Western run. Keep
  // adjacent scripts separate when a publisher requested Latin small caps.
  const usesCaps =
    baseCaps || valid.some((run) => pub?.manifest.styles[run.styleId]?.fontVariantCaps);
  if (usesCaps && /[\p{Script=Greek}\p{Script=Cyrillic}]/u.test(p.text)) {
    let latin = false;
    for (const { segment, index } of scriptGraphemes(p.text)) {
      const next = /^\p{Script=Latin}/u.test(segment);
      if (next !== latin) cuts.add(index);
      latin = next;
    }
  }
  const points = [...cuts].sort((a, b) => a - b);
  let j = 0;
  let hintIndex = 0;
  for (let i = 1; i < points.length; i++) {
    const start = points[i - 1]!,
      end = points[i]!;
    while (valid[j] && valid[j]!.end <= start) j++;
    const run = valid[j] && valid[j]!.start <= start ? valid[j] : undefined;
    const raw = run && pub?.manifest.styles[run.styleId];
    while (hintIndex < hints.length && hints[hintIndex]!.start <= start)
      active.push(hints[hintIndex++]!);
    while (active.length && active.at(-1)!.end <= start) active.pop();
    const hint = active.at(-1);
    const semantic = run?.semantic ?? hint?.style;
    const props: CSSProperties = preserve && raw ? css(raw, style) : {};
    if (!preserve && raw?.fontWeight && raw.fontWeight >= 600 && !block.level)
      props.fontWeight = 600;
    if (raw?.ruby) props.rubyPosition = raw.ruby;
    // The heading line already owns the scale, including for partial spans.
    if (block.level) delete props.fontSize;
    if (semantic === "strong") props.fontWeight ??= 600;
    if (semantic === "strike") props.textDecoration ??= "line-through";
    const position = semantic ?? raw?.semanticRole;
    if (position === "sup" || position === "sub") {
      props.verticalAlign ??= position === "sup" ? "super" : "sub";
      props.fontSize ??= "0.78em";
    }
    if (semantic === "small") props.fontSize ??= "0.86em";
    if (position === "code" || hint?.style === "code") {
      props.fontFamily ??=
        mode === "uniform" || block.role === "code" ? "inherit" : fallbacks.monospace;
      if (mode === "uniform" || block.role === "code") props.fontSize ??= "inherit";
    }
    if (initial && start >= initial.start && end <= initial.end) {
      // A fragmented initial must not produce multiple floats in the same line.
      const float =
        mode !== "uniform" &&
        initial.lines > 1 &&
        start === initial.start &&
        end === initial.end &&
        !rich?.rubies.length &&
        !row.breaks?.some((at) => at > start && at < end);
      props.fontWeight ??= 600;
      props.fontSize ??= float ? Math.min(initial.lines * 1.5, 5) + "em" : "1.25em";
      if (float) {
        props.float = "inline-start";
        props.lineHeight = 1;
        props.marginInlineEnd = "0.08em";
      }
    }
    const voice =
      semantic === "em" || semantic === "i" || semantic === "dfn" || semantic === "cite"
        ? semantic
        : (raw?.fontStyle ?? style.fontStyle) === "italic"
          ? "italic"
          : undefined;
    const caps = raw?.fontVariantCaps ?? baseCaps;
    const info = semantic ? { semantic } : {};
    if (!voice && (!caps || caps === "normal")) {
      if (Object.keys(props).length || semantic) runs.push({ start, end, css: props, ...info });
      continue;
    }
    for (const span of splitScriptEmphasis(p.text.slice(start, end), voice)) {
      const spanCss = { ...props };
      // Request OpenType smcp/c2sc only on Latin spans. Never rewrite the text.
      if (
        caps &&
        caps !== "normal" &&
        span.kind === "latin-italic" &&
        /^\p{Script=Latin}/u.test(span.text)
      )
        spanCss.fontVariantCaps = caps;
      if (voice) {
        spanCss.fontStyle = span.kind === "latin-italic" ? "italic" : "normal";
        if (hint) spanCss.fontFamily ??= "inherit";
        if (span.kind === "cjk-emphasis")
          spanCss.fontWeight = Math.max(500, Number(props.fontWeight ?? 0));
      }
      if (voice || semantic || Object.keys(spanCss).length)
        runs.push({
          start: start + span.start,
          end: start + span.end,
          css: spanCss,
          ...(voice && { emphasis: span.kind }),
          ...info,
        });
    }
  }
  return runs;
}

function positionBox(box: NonNullable<Row["box"]>, canvas: NonNullable<Layout["canvas"]>) {
  return {
    left: box.x,
    top: box.y,
    width: Math.max(0, Math.min(box.width || canvas.width, canvas.width - box.x)),
    ...(box.height && { height: Math.max(0, Math.min(box.height, canvas.height - box.y)) }),
  };
}

export function resolveChapterTypography(
  chapter: ReaderChapter,
  requested: Mode,
  edits?: TypographyOverride,
  rich: RichChapter | null = richChapter(chapter),
) {
  const pub = validatePublisher(chapter);
  const layout = pub?.layout;
  const flow = layout?.fixedFlow;
  const canvas = flow?.canvas ?? layout?.canvas;
  const fixed = !!canvas || layout?.presentation === "fixed";
  const blocks = blocksFor(chapter, pub, rich);
  inferEpigraphs(blocks);
  const groups = groupBlocks(blocks, pub);

  const mode = fixed ? "preserve" : normalizePublisherMode(requested);
  if (fixed) edits = undefined;
  const faces = new Map<string, EmbeddedFace>();
  const css = publisherCss(pub?.fonts ?? {}, faces, edits, pub?.manifest.fontDescriptors);
  const preserve = mode === "preserve";
  styleGroups(groups, pub, preserve, css, mode, blocks.length);
  const paragraphs = new Map<number, PublisherParagraph>();
  for (const block of blocks) {
    // Group first, so a standalone box hint still creates its wrapper. Fixed
    // canvases render bare paragraphs and need to keep their own frame.
    if (!canvas && isBox(block.group?.kind) && isBox(block.role)) block.role = "body";
    const { p, row, style, role, level, group } = block;
    const { line, container } = paragraphStyle(block, mode, edits, css);
    if (canvas && !flow && row.box && row.box.x < canvas.width && row.box.y < canvas.height) {
      Object.assign(container, { position: "absolute" }, positionBox(row.box, canvas));
    }
    const breaks = new Set(
      (row.breaks ?? []).filter(
        (at) => at > 0 && at < p.text.length && isGraphemeBoundary(p.text, at),
      ),
    );
    const runs = inlineRuns(block, mode, pub, css);
    paragraphs.set(p.index, {
      line,
      container,
      runs,
      breaks,
      role,
      semanticOnly: !preserve,
      special: role !== "body",
      ...(level && { headingLevel: level }),
      ...(group && { groupId: group.id }),
      ...(style.listDepth !== undefined && { listDepth: style.listDepth }),
      ...(style.listOrdinal !== undefined && { listOrdinal: style.listOrdinal }),
      ...(style.tableRow !== undefined && { tableRow: style.tableRow }),
      ...(style.tableCol !== undefined && { tableCol: style.tableCol }),
      ...(style.tableHeader !== undefined && { tableHeader: style.tableHeader }),
    });
  }
  const validFlow = !flow || flow.containers.at(-1)?.endExclusive === chapter.paragraphs.length;
  const containers = validFlow
    ? flow?.containers.map(({ start, endExclusive, box }) => ({
        start,
        endExclusive,
        style: positionBox(box, flow.canvas),
      }))
    : undefined;
  const cursive =
    preserve &&
    (blocks.some(({ role }) => fangRoles.has(role) || role === "verse" || role === "stanza") ||
      (preserve &&
        !!pub &&
        Object.values(pub.manifest.styles).some(
          (s) =>
            s.fallbackFamily === "cursive" ||
            s.fallbackFamily === "kaiti" ||
            s.fallbackFamily === "fangsong",
        )));
  return {
    mode,
    fixed,
    paragraphs,
    groups,
    containers,
    canvas,
    cursive,
    fonts: stableFaces(chapter, faces),
    usesPublisherBaseFont: preserve && !!pub && edits?.font?.family === undefined,
    invalidPublisher: (!!chapter.publisher && !pub) || !validFlow,
  };
}

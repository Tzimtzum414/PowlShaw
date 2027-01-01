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
import { splitScriptEmphasis, type EmphasisKind } from "./scriptEmphasis";

type Layout = PublisherChapter["layout"];
type Row = Layout["paragraphs"][string];
type Mode = NonNullable<TypographyOverride["font"]>["publisherMode"];
type Role = PublisherSemanticRole;
type Kind = PublisherFlowGroup["kind"];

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
export interface ResolvedFlowGroup extends PublisherFlowGroup {
  rule: "subtle" | "none";
  style: CSSProperties;
}
export interface EmbeddedFace {
  family: string;
  url: string;
}
export function embeddedFaceKey({ family, url }: EmbeddedFace) {
  return JSON.stringify([family, url]);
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

// Validate the complete manifest, including URL and style restrictions. Only
// individual malformed run entries may be discarded before a second parse.
function validatePublisher(chapter: ReaderChapter) {
  const input = chapter.publisher;
  if (!input) return;
  const parsed = publisherChapterSchema.safeParse(input);
  if (parsed.success) return parsed.data;
  const invalid = new Map<string, Set<number>>();
  for (const { path } of parsed.error.issues) {
    const [layout, paragraphs, key, runs, index] = path;
    if (
      layout !== "layout" ||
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
  const paragraphs = { ...input.layout.paragraphs };
  for (const [key, indices] of invalid) {
    const row = paragraphs[key]!;
    paragraphs[key] = { ...row, runs: row.runs!.filter((_, i) => !indices.has(i)) };
  }
  return publisherChapterSchema.safeParse({ ...input, layout: { ...input.layout, paragraphs } })
    .data;
}

const kaiti = '"Kaiti SC", KaiTi, STKaiti, "LXGW WenKai", cursive';
const fallbacks = {
  serif: "var(--font-body-serif)",
  "sans-serif": "var(--font-ui)",
  monospace: '"JetBrains Mono", "Courier New", monospace',
  cursive: kaiti,
  kaiti,
  fangsong: '"Zhuque Fangsong", STFangsong, FangSong, serif',
};
const resource =
  /^(?:https?:\/\/psreader\.localhost|psreader:\/\/localhost)\/v3\/([a-f0-9]{32})\/publisher_(f\d{1,2})$/;

function publisherCss(
  fonts: PublisherChapter["fonts"],
  faces: Map<string, EmbeddedFace>,
  edits?: TypographyOverride,
) {
  const { font, paragraph, layout } = edits ?? {};
  return (s: PublisherStyle, base?: PublisherStyle) => {
    const css: CSSProperties = {};
    if (font?.family === undefined) {
      const fallback = s.fallbackFamily && fallbacks[s.fallbackFamily];
      const ref = s.fontRef;
      const url = ref && fonts[ref];
      const found = url && resource.exec(url);
      if (ref && url && found && found[2] === ref) {
        const family = "PSPub_" + found[1] + "_" + ref;
        const face = { family, url };
        faces.set(embeddedFaceKey(face), face);
        css.fontFamily = '"' + family + '", ' + (fallback ?? fallbacks.serif);
      } else if (fallback) css.fontFamily = fallback;
    }
    if (s.fontWeight && font?.weight === undefined) css.fontWeight = s.fontWeight;
    if (s.relativeFontSize && font?.size === undefined && s.semanticRole !== "ruby") {
      // Rust inline3/v2 publisher runs already emit relativeFontSize relative to parent block.
      const ratio =
        base && s.relativeFontSize > 0
          ? s.relativeFontSize
          : s.relativeFontSize / (base?.relativeFontSize ?? 1);
      css.fontSize = ratio + "em";
    }
    if (s.relativeLineHeight && paragraph?.lineHeight === undefined)
      css.lineHeight = s.relativeLineHeight;
    if (s.letterSpacing !== undefined && paragraph?.letterSpacing === undefined)
      css.letterSpacing = s.letterSpacing + "em";
    if (s.wordSpacing !== undefined && paragraph?.wordSpacing === undefined)
      css.wordSpacing = s.wordSpacing + "em";
    if (!base) {
      if (s.textAlign && (!paragraph?.textAlign || paragraph.textAlign === "publisher"))
        css.textAlign = s.textAlign;
      if (paragraph?.firstLineIndent === undefined) {
        if (s.textIndentPercent !== undefined) css.textIndent = s.textIndentPercent + "%";
        else if (s.textIndent !== undefined) css.textIndent = s.textIndent + "em";
      }
    }
    if (s.writingMode && (!layout?.writingDirection || layout.writingDirection === "publisher"))
      css.writingMode = s.writingMode;
    if (s.textOrientation) css.textOrientation = s.textOrientation;
    if (s.whiteSpace) css.whiteSpace = s.whiteSpace === "normal" ? "pre-line" : s.whiteSpace;
    if (s.textDecoration) css.textDecoration = s.textDecoration;
    if (s.verticalAlign) css.verticalAlign = s.verticalAlign;
    if (s.emphasis) css.textEmphasisStyle = css.WebkitTextEmphasisStyle = s.emphasis;
    if (s.ruby) css.rubyPosition = s.ruby;
    return css;
  };
}

function boxCss(s: PublisherStyle, edits?: TypographyOverride) {
  const css: CSSProperties = {};
  const space = s.blockSpacing;
  if (space?.before !== undefined && edits?.paragraph?.paragraphBefore === undefined)
    css.marginBlockStart = space.before + "em";
  if (space?.after !== undefined && edits?.paragraph?.paragraphAfter === undefined)
    css.marginBlockEnd = space.after + "em";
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
  for (const key of ["borderTop", "borderRight", "borderBottom", "borderLeft"] as const) {
    const edge = s[key];
    if (edge) css[key] = edge.width + "px " + edge.style + " currentColor";
  }
  if (s.borderRadius !== undefined) css.borderRadius = s.borderRadius;
  if (s.breakBefore) css.breakBefore = s.breakBefore;
  if (s.breakAfter) css.breakAfter = s.breakAfter;
  if (s.breakInside) css.breakInside = s.breakInside;
  if (s.listStyleType) css.listStyleType = s.listStyleType;
  return css;
}

const steps = [1.38, 1.24, 1.14, 1.06, 1.02, 1];
export function headingScale(level: number, size = 18) {
  const scale = steps[level - 1] ?? 1;
  return Number((1 + (scale - 1) * Math.min(1, 30 / size)).toFixed(3));
}

const groupRole = {
  list: "list_item",
  figure: "body",
  verse: "verse",
  letter: "letter",
  table: "table",
  epigraph: "epigraph",
  quote: "quote",
  toc: "toc",
  title_page: "title_page",
  copyright: "copyright",
} as const;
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
};
const ends = new Set<Role>(["signature", "attribution", "byline", "date"]);
const date =
  /^(?:[一二三四五六七八九〇零\d]{2,4}年(?:[一二三四五六七八九十\d]{1,3}月(?:[一二三四五六七八九十\d]{1,3}[日号])?)?|\d{4}[./-]\d{1,2}[./-]\d{1,2})[。.]?$/u;
function attribution(text: string, style: PublisherStyle) {
  return (
    !!text &&
    text.length <= 120 &&
    (style.textAlign === "right" ||
      style.textAlign === "end" ||
      /^(?:——|──|--|—)\s*\S/u.test(text) ||
      date.test(text.replace(/\s+/gu, "")) ||
      /^[^，。！？；《》]{0,45}《[^《》]+》[\d\s.．,，、:：\-–—页卷章节]*$/u.test(text))
  );
}

interface Block {
  p: ReaderParagraph;
  row: Row;
  style: PublisherStyle;
  role: Role;
  level: number;
  rich: RichParagraph | undefined;
  group?: ResolvedFlowGroup;
}
function blocksFor(
  chapter: ReaderChapter,
  pub: PublisherChapter | undefined,
  rich: RichChapter | null,
): Block[] {
  const meta = chapter.titleMetadata;
  const doc = pub?.layout.documentRole;
  return chapter.paragraphs.map((p) => {
    const row: Row = pub?.layout.paragraphs[p.index] ?? {};
    const style: PublisherStyle = (row.styleId && pub?.manifest.styles[row.styleId]) || {};
    const hint = rich?.get(p.index);
    const explicit = row.role ?? style.semanticRole;
    const heading = meta?.display === "existing_heading" && meta.headingParagraphIndex === p.index;
    const level = heading
      ? (meta.headingLevel ?? row.headingLevel ?? style.headingLevel ?? 1)
      : (row.headingLevel ??
        style.headingLevel ??
        (explicit === "heading" ? hint?.level || 2 : !explicit ? (hint?.level ?? 0) : 0));
    let role: Role = level ? "heading" : (explicit ?? "body");
    if (role === "body") {
      if (p.isCaption || hint?.caption) role = "caption";
      else if (doc === "toc" || doc === "title_page" || doc === "copyright" || doc === "epigraph")
        role = doc;
      else if (hint?.epigraph) role = "epigraph";
      else if (hint?.quoted) role = "quote";
      else if (style.tableRow !== undefined) role = "table";
      else if (style.listDepth !== undefined || style.listOrdinal !== undefined) role = "list_item";
      else if (!p.hasHeimu && /^(?:[*＊·•—\-]\s*){3,}$/u.test(p.text.trim())) role = "separator";
      else if (!p.hasHeimu && date.test(p.text.replace(/\s+/gu, ""))) role = "date";
    }
    return { p, row, style, level, role, rich: hint };
  });
}

// Group ranges use paragraph array positions. Map keys and annotation anchors use p.index.
function groupBlocks(
  blocks: Block[],
  pub: PublisherChapter | undefined,
  mode: EffectivePublisherMode,
  edits: TypographyOverride | undefined,
  css: ReturnType<typeof publisherCss>,
) {
  const declared = [...(pub?.layout.groups ?? [])].sort(
    (a, b) => a.start - b.start || b.endExclusive - a.endExclusive,
  );
  const groups: ResolvedFlowGroup[] = [];
  const stack: ResolvedFlowGroup[] = [];
  let cursor = 0;
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!;
    while (stack.length && stack.at(-1)!.endExclusive <= i) stack.pop();
    while (declared[cursor]?.start === i) {
      const item = declared[cursor++]!;
      if (item.endExclusive > (stack.at(-1)?.endExclusive ?? blocks.length)) continue;
      const style = (item.styleId && pub?.manifest.styles[item.styleId]) || {};
      const group: ResolvedFlowGroup = {
        ...item,
        rule: "none",
        style: mode === "preserve" ? { ...css(style), ...boxCss(style, edits) } : {},
      };
      stack.push(group);
      groups.push(group);
    }
    const owner = stack.at(-1);
    const previous = blocks[i - 1]?.group;
    const quote = owner ?? previous;
    const text = block.p.text.trim();
    if (
      mode === "smart" &&
      quote &&
      (quote.kind === "quote" || quote.kind === "epigraph") &&
      previous === quote &&
      (!quote.parentId || owner === quote) &&
      !block.p.hasHeimu &&
      (ends.has(block.role) ||
        (["body", "quote", "epigraph"].includes(block.role) && attribution(text, block.style)))
    ) {
      block.role = "attribution";
      quote.endExclusive = Math.max(i + 1, quote.endExclusive);
      block.group = quote;
      continue;
    }
    if (owner) {
      block.group = owner;
      if (block.role === "body" || (block.role === "quote" && owner.kind !== "quote"))
        block.role = groupRole[owner.kind];
      continue;
    }
    const kind = roleGroup[block.role];
    if (!kind) continue;
    if (
      previous?.kind === kind &&
      previous.id.startsWith("auto:") &&
      blocks[i - 1]?.row.groupId === block.row.groupId
    ) {
      previous.endExclusive = i + 1;
      block.group = previous;
    } else {
      block.group = {
        id: "auto:" + i,
        kind,
        start: i,
        endExclusive: i + 1,
        rule: "none",
        style: {},
        ...(kind === "list" && { ordered: block.style.listOrdinal !== undefined }),
      };
      groups.push(block.group);
    }
  }
  if (mode === "preserve") return groups;
  const prose = blocks.filter((b) => b.role === "body" && b.p.text.trim());
  const firstProse = blocks.findIndex((b) => b.role === "body" && !!b.p.text.trim());
  const quotes = blocks.filter((b) => b.role === "quote");
  const mostlyQuotes = quotes.length >= 4 && quotes.length > prose.length * 3;
  for (const g of groups) {
    if (["quote", "epigraph", "letter", "verse"].includes(g.kind))
      g.style = { marginBlock: "0.85em", paddingInline: "1.1em" };
    if (
      mode !== "smart" ||
      g.kind !== "quote" ||
      mostlyQuotes ||
      !prose.length ||
      (pub?.layout.documentRole && pub.layout.documentRole !== "body")
    )
      continue;
    const members = blocks.slice(g.start, g.endExclusive);
    if (members.some((b) => b.group !== g || (b.role !== "quote" && !ends.has(b.role)))) continue;
    const lines = members.filter((b) => b.role === "quote" && b.p.text.trim());
    const length = lines.reduce((n, b) => n + b.p.text.trim().length, 0);
    const opening = firstProse >= g.endExclusive;
    if ((!opening || length >= 120) && (lines.length >= 2 || length >= 120)) g.rule = "subtle";
  }
  return groups;
}

function structuralLine(
  block: Block,
  edits: TypographyOverride | undefined,
  mode: EffectivePublisherMode,
) {
  const { style, role, level } = block;
  const line: CSSProperties = {};
  const align = style.textAlign;
  const centered = align === "center" || align === "right" || align === "end";
  if (role !== "body" || centered) line.textIndent = "0em";
  if (ends.has(role)) line.textAlign = "right";
  else if (role === "caption" || role === "separator") line.textAlign = "center";
  else if (centered || (align && role !== "body")) line.textAlign = align;
  else if (role === "title_page" || role === "dedication") line.textAlign = "center";
  if (level) {
    line.fontSize = headingScale(level, edits?.font?.size) + "em";
    line.fontWeight = 600;
  }
  if (role === "verse" || role === "stanza" || role === "code") line.whiteSpace = "pre-wrap";
  if (role === "code" && mode === "smart") line.fontFamily = fallbacks.monospace;
  if (style.ruby) line.rubyPosition = style.ruby;
  return line;
}

function inlineRuns(
  block: Block,
  mode: EffectivePublisherMode,
  pub: PublisherChapter | undefined,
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
  // Overlay legacy semantic ranges on the same intervals as publisher runs.
  // Rich styles may nest, but a resolved run never overlaps another one.
  const emphasis =
    rich?.styles.filter(
      (s) =>
        ["em", "i", "cite", "dfn"].includes(s.style) && isGraphemeRange(p.text, s.start, s.end),
    ) ?? [];
  if (!valid.length && !emphasis.length && style.fontStyle !== "italic") return runs;
  emphasis.sort((a, b) => a.start - b.start || b.end - a.end);
  const active: typeof emphasis = [];
  let hintIndex = 0;
  const cuts = new Set([0, p.text.length]);
  for (const r of [...valid, ...emphasis]) {
    cuts.add(r.start);
    cuts.add(r.end);
  }
  const points = [...cuts].sort((a, b) => a - b);
  let j = 0;
  for (let i = 1; i < points.length; i++) {
    const start = points[i - 1]!,
      end = points[i]!;
    while (valid[j] && valid[j]!.end <= start) j++;
    const run = valid[j] && valid[j]!.start <= start ? valid[j] : undefined;
    const raw = run && pub?.manifest.styles[run.styleId];
    while (hintIndex < emphasis.length && emphasis[hintIndex]!.start <= start)
      active.push(emphasis[hintIndex++]!);
    while (active.length && active.at(-1)!.end <= start) active.pop();
    const hint = active.at(-1);
    const semantic = run?.semantic ?? hint?.style;
    const props: CSSProperties = preserve && raw ? css(raw, style) : {};
    if (!preserve && raw?.fontWeight && raw.fontWeight >= 600) props.fontWeight = 600;
    if (raw?.ruby) props.rubyPosition = raw.ruby;
    if (block.level && (raw?.semanticRole === "heading" || raw?.headingLevel))
      delete props.fontSize;
    if (semantic === "strong") props.fontWeight ??= 600;
    if (semantic === "strike") props.textDecoration ??= "line-through";
    const position = semantic ?? raw?.semanticRole;
    if (position === "sup" || position === "sub") {
      props.verticalAlign ??= position === "sup" ? "super" : "sub";
      props.fontSize ??= "0.78em";
    }
    if (semantic === "small") props.fontSize ??= "0.86em";
    if (semantic === "code" && mode === "smart") props.fontFamily = fallbacks.monospace;
    const voice =
      semantic === "em" || semantic === "i" || semantic === "dfn" || semantic === "cite"
        ? semantic
        : (raw?.fontStyle ?? style.fontStyle) === "italic"
          ? "italic"
          : undefined;
    const info = semantic ? { semantic } : {};
    if (!voice) {
      if (Object.keys(props).length || semantic) runs.push({ start, end, css: props, ...info });
      continue;
    }
    for (const span of splitScriptEmphasis(p.text.slice(start, end), voice)) {
      const spanCss: CSSProperties = {
        ...props,
        fontStyle: span.kind === "latin-italic" ? "italic" : "normal",
      };
      if (hint) spanCss.fontFamily ??= "inherit";
      if (span.kind === "cjk-emphasis")
        spanCss.fontWeight = Math.max(500, Number(props.fontWeight ?? 0));
      runs.push({
        start: start + span.start,
        end: start + span.end,
        css: spanCss,
        emphasis: span.kind,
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
  const mode = fixed ? "preserve" : normalizePublisherMode(requested);
  if (fixed) edits = undefined;
  const faces = new Map<string, EmbeddedFace>();
  const css = publisherCss(pub?.fonts ?? {}, faces, edits);
  const blocks = blocksFor(chapter, pub, rich);
  const groups = groupBlocks(blocks, pub, mode, edits, css);
  const paragraphs = new Map<number, PublisherParagraph>();
  const preserve = mode === "preserve";
  for (const block of blocks) {
    const { p, row, style, role, level, group } = block;
    const line = preserve ? css(style) : structuralLine(block, edits, mode);
    const container: CSSProperties = preserve ? boxCss(style, edits) : {};
    // Cancel the legacy per-paragraph quote decoration even on older canvases.
    if (block.rich?.quoted || block.rich?.epigraph) {
      if (!container.borderLeft) container.borderInlineStart = "none";
      container.paddingInlineStart ??= container.paddingLeft ?? "0";
      container.paddingInlineEnd ??= container.paddingRight ?? "0";
      container.marginBlockStart ??= "0";
      container.marginBlockEnd ??= "var(--type-after)";
      line.fontFamily ??= "inherit";
    }
    if (block.rich?.caption || p.isCaption) {
      line.fontFamily ??= "inherit";
      line.fontSize ??= "inherit";
      line.lineHeight ??= "inherit";
    }
    if (preserve) {
      const para = edits?.paragraph;
      if (edits?.font?.weight !== undefined) line.fontWeight = "var(--type-weight)";
      if (para?.letterSpacing !== undefined) line.letterSpacing = "var(--type-letter)";
      if (para?.wordSpacing !== undefined) line.wordSpacing = "var(--type-word)";
      if (para?.textAlign && para.textAlign !== "publisher") line.textAlign = para.textAlign;
      if (para?.firstLineIndent !== undefined) line.textIndent = "var(--type-indent)";
      if (role !== "body") line.textIndent ??= "0em";
      if (group?.style.textAlign) line.textAlign ??= group.style.textAlign;
      if (group?.style.fontWeight) line.fontWeight ??= group.style.fontWeight;
    } else if (level) {
      container.marginBlockStart = "1.15em";
      container.marginBlockEnd = "0.65em";
    }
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
    !!pub &&
    Object.values(pub.manifest.styles).some(
      (s) => s.fallbackFamily === "cursive" || s.fallbackFamily === "kaiti",
    );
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

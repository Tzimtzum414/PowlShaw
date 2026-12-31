import type { PublisherParagraph, PublisherRun } from "./publisherStyles";
import type { ReaderChapter, ReaderParagraph } from "@/ports/types";

/**
 * 把净化后的章节 HTML 对回纯文本段落，补出注音、强调、引文和标题层级。
 * 正文以 ReaderParagraph.text 为准，未能逐字对齐的块不套用原书样式。
 */
export type InlineStyle = "em" | "strong" | "small" | "sup" | "sub" | "code" | "strike";
export interface TextRange {
  readonly start: number;
  readonly end: number;
}
export interface RichParagraph {
  readonly level: number;
  readonly quoted: boolean;
  readonly caption?: boolean;
  readonly epigraph?: boolean;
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
  i: "em",
  cite: "em",
  dfn: "em",
  strong: "strong",
  b: "strong",
  small: "small",
  sup: "sup",
  sub: "sub",
  code: "code",
  kbd: "code",
  s: "strike",
  del: "strike",
};
const IGNORED = new Set(["script", "style", "template", "rp"]);

/** 与正文逐字核对时使用的流；位置以「第几个非空白码元」计。 */
interface Flow {
  chars: string;
  styles: { from: number; to: number; style: InlineStyle }[];
  rubies: { from: number; to: number; text: string }[];
  edges: Set<number>;
  blocks: {
    from: number;
    to: number;
    level: number;
    quoted: boolean;
    caption: boolean;
    epigraph: boolean;
  }[];
}

function textOf(node: MarkupNode): string {
  if (node.nodeType === 3) return node.nodeValue ?? "";
  return Array.from(node.childNodes, textOf).join("");
}

function readFlow(root: MarkupNode): Flow {
  const flow: Flow = { chars: "", styles: [], rubies: [], blocks: [], edges: new Set([0]) };
  const visit = (node: MarkupNode): void => {
    if (node.nodeType === 3) {
      flow.chars += (node.nodeValue ?? "").replace(/\s+/gu, "");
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
    const style = STYLES[tag];
    if (style) flow.styles.push({ from, to, style });
    const classes = node.getAttribute?.("class")?.toLowerCase().split(/\s+/u) ?? [];
    const epigraph =
      classes.includes("epigraph") ||
      !!node.getAttribute?.("epub:type")?.split(/\s+/u).includes("epigraph");
    const quoted =
      epigraph ||
      tag === "blockquote" ||
      classes.some((c) => ["quote", "blockquote", "citation"].includes(c));
    const caption =
      tag === "figcaption" ||
      classes.some((c) => ["caption", "img-caption", "duokan-image-des", "pic-note"].includes(c));
    const level = /^h[1-6]$/u.test(tag) ? Number(tag[1]) : 0;
    if (level || quoted || caption)
      flow.blocks.push({ from, to, level, quoted, caption, epigraph });
    if (level || /^(p|div|li|blockquote|figcaption|aside|section|td|pre|dd|dt)$/u.test(tag)) {
      flow.edges.add(from);
      flow.edges.add(to);
    }
  };
  for (const child of Array.from(root.childNodes)) visit(child);
  return flow;
}

export function alignMarkup(
  root: MarkupNode,
  paragraphs: readonly ReaderParagraph[],
): RichChapter | null {
  const flow = readFlow(root);
  // 每个非空白码元落在哪一段的哪个位置
  const owner: number[] = [];
  const offset: number[] = [];
  const paragraphEnds: number[] = [];
  let chars = "";
  paragraphs.forEach((p, i) => {
    for (let at = 0; at < p.text.length; at++) {
      const c = p.text[at]!;
      if (/\s/u.test(c)) continue;
      chars += c;
      owner.push(i);
      offset.push(at);
    }
    paragraphEnds.push(owner.length);
  });
  if (chars !== flow.chars) {
    // Index normalized paragraphs once. Consume repeated text in reading order,
    // keeping UTF-16 positions from the stored text, including leading whitespace.
    const candidates = new Map<string, number[]>();
    for (let i = paragraphs.length - 1; i >= 0; i--) {
      const key = chars.slice(paragraphEnds[i - 1] ?? 0, paragraphEnds[i]);
      if (!key) continue;
      const list = candidates.get(key) ?? [];
      list.push(i);
      candidates.set(key, list);
    }
    flow.edges.add(flow.chars.length);
    const edges = Array.from(flow.edges).sort((a, b) => a - b);
    const sourceOffsets = offset.slice();
    const ends = paragraphEnds.slice();
    owner.length = flow.chars.length;
    owner.fill(-1);
    let last = -1;
    for (let i = 1; i < edges.length; i++) {
      const from = edges[i - 1]!,
        to = edges[i]!;
      const list = candidates.get(flow.chars.slice(from, to));
      while (list?.length && list.at(-1)! <= last) list.pop();
      const p = list?.pop();
      if (p === undefined) continue;
      const start = ends[p - 1] ?? 0;
      owner.fill(p, from, to);
      for (let j = from; j < to; j++) offset[j] = sourceOffsets[start + j - from]!;
      paragraphEnds[p] = to;
      last = p;
    }
    if (last < 0) return null;
  }

  const rich = paragraphs.map(() => ({
    level: 0,
    quoted: false,
    caption: false,
    epigraph: false,
    styles: [] as (TextRange & { style: InlineStyle })[],
    rubies: [] as (TextRange & { text: string })[],
  }));
  /** 把流里的范围拆到各段。 */
  const split = (from: number, to: number, use: (paragraph: number, range: TextRange) => void) => {
    for (let a = from; a < to;) {
      const paragraph = owner[a]!;
      if (paragraph < 0) {
        a++;
        continue;
      }
      const b = Math.min(to, paragraphEnds[paragraph]!);
      use(paragraph, { start: offset[a]!, end: offset[b - 1]! + 1 });
      a = b;
    }
  };
  for (const s of flow.styles)
    split(s.from, s.to, (p, r) => rich[p]!.styles.push({ ...r, style: s.style }));
  for (const s of flow.rubies)
    split(s.from, s.to, (p, r) => rich[p]!.rubies.push({ ...r, text: s.text }));
  for (const b of flow.blocks)
    split(b.from, b.to, (p) => {
      if (b.level) rich[p]!.level = b.level;
      if (b.quoted) rich[p]!.quoted = true;
      if (b.epigraph) rich[p]!.epigraph = true;
      if (b.caption) rich[p]!.caption = true;
    });
  demoteFakeHeadings(rich, paragraphs);
  return new Map(
    paragraphs.flatMap((p, i) => {
      const r = rich[i]!;
      return r.level || r.quoted || r.caption || r.styles.length || r.rubies.length
        ? [[p.index, r]]
        : [];
    }),
  );
}

/** 有些转换器把正文错标成 h5；一个层级里三成以上像句子时，整级按正文处理。 */
function demoteFakeHeadings(rich: { level: number }[], paragraphs: readonly ReaderParagraph[]) {
  const levels = Array.from({ length: 7 }, () => ({ total: 0, prose: 0 }));
  rich.forEach(({ level }, i) => {
    if (!level) return;
    const counts = levels[level]!;
    const { text } = paragraphs[i]!;
    counts.total++;
    if (text.length > 80 || /[，。；]/u.test(text)) counts.prose++;
  });
  for (const paragraph of rich) {
    const { total, prose } = levels[paragraph.level]!;
    if (prose > total * 0.3) paragraph.level = 0;
  }
}

const cache = new WeakMap<readonly ReaderParagraph[], { html: string; rich: RichChapter | null }>();
/** 在惰性文档里解析：不执行脚本，也不会发起图片请求。 */
export function richChapter(
  chapter: Pick<ReaderChapter, "html" | "paragraphs">,
): RichChapter | null {
  const known = cache.get(chapter.paragraphs);
  if (known && known.html === chapter.html) return known.rich;
  const rich =
    /<(?:ruby|em|i|cite|dfn|strong|b|small|su[bp]|code|kbd|s|del|h[1-6]|blockquote|figcaption)\b|\b(?:class|epub:type)\s*=/iu.test(
      chapter.html,
    )
      ? alignMarkup(
          new DOMParser().parseFromString(chapter.html, "text/html").body,
          chapter.paragraphs,
        )
      : null;
  cache.set(chapter.paragraphs, { html: chapter.html, rich });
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

/** 划线、样式和提示只切分组内正文，注音范围决定分组。 */
export function inlineGroups(
  start: number,
  end: number,
  rich: RichParagraph | undefined,
  cue: TextRange | undefined,
  slices: readonly TextRange[] = [],
  publisher?: PublisherParagraph,
): readonly InlineGroup[] {
  const ranges = [
    ...(rich?.styles ?? []),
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
  const intervals = rich?.styles.length ? styleIntervals(points, rich.styles) : undefined;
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
    const piece: InlinePiece = {
      ...(run && run.start <= from && run.end >= to ? { publisher: run } : {}),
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

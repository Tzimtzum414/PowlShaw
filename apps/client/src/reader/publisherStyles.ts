import type { TypographyOverride } from "@powlshaw/contracts";
import type { PublisherStatus } from "@/ports/types";
export const publisherMessages: Record<PublisherStatus, string> = {
  restored: "已恢复原书排版",
  no_styles: "原书无特殊排版",
  partial_unavailable: "部分原书排版不可用",
  reselect_required: "请重新选择原书文件",
  parse_failed: "原书排版解析失败",
};
import {
  publisherChapterSchema,
  type PublisherStyle,
  type ReaderTypographyV2,
} from "@powlshaw/contracts";
import type { CSSProperties } from "react";
import type { ReaderChapter, ReaderTypographyPrefs } from "@/ports/types";

export type PublisherMode = ReaderTypographyV2["font"]["publisherMode"];
export function publisherMode(
  prefs: Pick<ReaderTypographyPrefs, "typographyV2" | "fontKey" | "usePublisherStyles">,
): PublisherMode {
  // V1 defaulted to false even for untouched imports. Honor a selected body
  // face without treating every existing user as having requested uniformity.
  return (
    prefs.typographyV2?.font?.publisherMode ??
    (!prefs.usePublisherStyles && prefs.fontKey !== "default" ? "body" : "preserve")
  );
}

export interface PublisherRun {
  start: number;
  end: number;
  css: CSSProperties;
}
export interface PublisherParagraph {
  semanticOnly?: boolean;
  special?: boolean;
  line: CSSProperties;
  container: CSSProperties;
  runs: PublisherRun[];
  breaks: Set<number>;
}
export interface EmbeddedFace {
  family: string;
  url: string;
}
const fallbacks = {
  serif: "var(--font-body-serif)",
  "sans-serif": "var(--font-ui)",
  monospace: '"JetBrains Mono", "Courier New", monospace',
  cursive: '"Kaiti SC", KaiTi, STKaiti, "LXGW WenKai", cursive',
};
const resource =
  /^(?:https?:\/\/psreader\.localhost|psreader:\/\/localhost)\/v3\/([a-f0-9]{32})\/publisher_(f\d{1,2})$/;

// Keep structural line breaks without loading the publisher's fonts or CSS in uniform mode.
export function uniformSemantics(chapter: ReaderChapter) {
  if (!chapter.publisher) return;
  const parsed = publisherChapterSchema.safeParse(chapter.publisher);
  if (!parsed.success) return;
  const { layout, manifest } = parsed.data;
  const blocks = new Map<number, PublisherParagraph>();
  for (const p of chapter.paragraphs) {
    const row = layout.paragraphs[p.index];
    if (!row) continue;
    const role = row.styleId && manifest.styles[row.styleId]?.semanticRole;
    const special = !!role && role !== "body";
    const breaks = new Set(
      (row.breaks ?? []).filter(
        (at) => at > 0 && at < p.text.length && !/[\uDC00-\uDFFF]/u.test(p.text.charAt(at)),
      ),
    );
    if (special || breaks.size)
      blocks.set(p.index, {
        semanticOnly: true,
        special,
        breaks,
        line: {},
        container: {},
        runs: [],
      });
  }
  return blocks;
}

export function publisherPresentation(
  chapter: ReaderChapter,
  mode: PublisherMode,
  edits?: TypographyOverride,
) {
  if (!chapter.publisher || mode === "uniform") return null;
  const parsed = publisherChapterSchema.safeParse(chapter.publisher);
  if (!parsed.success) return null;
  const { manifest, fonts, layout } = parsed.data;
  const faces = new Map<string, EmbeddedFace>();
  // Class names need not be meaningful. Also preserve distinct paragraph
  // typefaces in converters that emit only opaque names such as "p17".
  const signature = (style: PublisherStyle) => style.fontRef ?? style.fallbackFamily ?? "";
  const weights = new Map<string, number>();
  if (mode === "body")
    for (const p of chapter.paragraphs) {
      const id = layout.paragraphs[p.index]?.styleId;
      const style = (id && manifest.styles[id]) || {};
      if (style.semanticRole && style.semanticRole !== "body") continue;
      const key = signature(style);
      weights.set(key, (weights.get(key) ?? 0) + p.text.length);
    }
  const mainFamily = Array.from(weights).sort((a, b) => b[1] - a[1])[0]?.[0];
  function css(s: PublisherStyle, base?: PublisherStyle): CSSProperties {
    const result: CSSProperties = {};
    const distinct =
      base && (base.fontRef !== s.fontRef || base.fallbackFamily !== s.fallbackFamily);
    const role = s.semanticRole;
    const special = role && !["body", "sup", "sub", "ruby"].includes(role);
    if (
      mode === "preserve" ||
      special ||
      (!base && signature(s) !== mainFamily) ||
      distinct ||
      (base?.semanticRole && base.semanticRole !== "body")
    ) {
      const fallback = s.fallbackFamily ? fallbacks[s.fallbackFamily] : undefined;
      const ref = s.fontRef;
      const url = ref && fonts[ref];
      const found = url && resource.exec(url);
      if (ref && url && found && found[2] === ref) {
        const family = "PSPub_" + found[1] + "_" + ref;
        faces.set(ref, { family, url });
        result.fontFamily = '"' + family + '", ' + (fallback ?? fallbacks.serif);
      } else if (fallback) result.fontFamily = fallback;
    }
    if (s.fontWeight) result.fontWeight = s.fontWeight;
    if (s.fontStyle) result.fontStyle = s.fontStyle;
    if (s.relativeFontSize)
      result.fontSize = s.relativeFontSize / (base?.relativeFontSize ?? 1) + "em";
    if (s.relativeLineHeight) result.lineHeight = s.relativeLineHeight;
    if (s.letterSpacing !== undefined) result.letterSpacing = s.letterSpacing + "em";
    if (!base) {
      if (s.textAlign) result.textAlign = s.textAlign;
      if (s.textIndent !== undefined || special) result.textIndent = (s.textIndent ?? 0) + "em";
    }
    if (s.writingMode) result.writingMode = s.writingMode;
    if (s.ruby) result.rubyPosition = s.ruby;
    if (s.whiteSpace) result.whiteSpace = s.whiteSpace === "normal" ? "pre-line" : s.whiteSpace;
    if (s.emphasis) {
      result.textEmphasisStyle = s.emphasis;
      result.WebkitTextEmphasisStyle = s.emphasis;
    }
    const { font, paragraph, layout } = edits ?? {};
    if (font?.size !== undefined) delete result.fontSize;
    if (font?.weight !== undefined) delete result.fontWeight;
    if (paragraph?.lineHeight !== undefined) delete result.lineHeight;
    if (paragraph?.letterSpacing !== undefined) delete result.letterSpacing;
    if (paragraph?.textAlign && paragraph.textAlign !== "publisher") delete result.textAlign;
    if (paragraph?.firstLineIndent !== undefined) delete result.textIndent;
    if (layout?.writingDirection && layout.writingDirection !== "publisher")
      delete result.writingMode;
    return result;
  }
  const paragraphs = new Map<number, PublisherParagraph>();
  const flow = layout.fixedFlow;
  const canvas = flow?.canvas ?? layout.canvas;
  if (flow && flow.containers.at(-1)?.endExclusive !== chapter.paragraphs.length) return null;
  const containers = flow?.containers.map(({ start, endExclusive, box }) => ({
    start,
    endExclusive,
    style: {
      left: box.x,
      top: box.y,
      width: Math.min(box.width || flow.canvas.width, flow.canvas.width - box.x),
      ...(box.height && { height: Math.min(box.height, flow.canvas.height - box.y) }),
    },
  }));
  for (const p of chapter.paragraphs) {
    const row = layout.paragraphs[p.index];
    if (!row) continue;
    const style = (row.styleId && manifest.styles[row.styleId]) || {};
    const container: CSSProperties = {};
    const spacing = style.blockSpacing;
    if (spacing) {
      if (edits?.paragraph?.paragraphBefore === undefined)
        container.marginBlockStart = spacing.before + "em";
      if (edits?.paragraph?.paragraphAfter === undefined)
        container.marginBlockEnd = spacing.after + "em";
    }
    const box = flow ? undefined : row.box;
    if (canvas && box && box.x < canvas.width && box.y < canvas.height) {
      container.position = "absolute";
      container.left = box.x;
      container.top = box.y;
      container.width = Math.min(box.width || canvas.width, canvas.width - box.x);
      if (box.height) container.height = Math.min(box.height, canvas.height - box.y);
    }
    const line = css(style);
    // Special paragraphs opt out of the normal body rules. Apply explicit
    // values on the block and leave its inline runs free to inherit them.
    if (edits?.font?.weight !== undefined) line.fontWeight = "var(--type-weight)";
    const paragraph = edits?.paragraph;
    if (paragraph?.letterSpacing !== undefined) line.letterSpacing = "var(--type-letter)";
    if (paragraph?.textAlign && paragraph.textAlign !== "publisher")
      line.textAlign = paragraph.textAlign;
    if (paragraph?.firstLineIndent !== undefined) line.textIndent = "var(--type-indent)";
    const valid = (at: number) =>
      at <= p.text.length && !/[\uDC00-\uDFFF]/u.test(p.text.charAt(at));
    const runs: PublisherRun[] = [];
    for (const { start, end, styleId } of row.runs ?? []) {
      const s = manifest.styles[styleId];
      if (!s || start < (runs.at(-1)?.end ?? 0) || end <= start || !valid(start) || !valid(end))
        return null;
      runs.push({ start, end, css: css(s, style) });
    }
    const breaks = new Set((row.breaks ?? []).filter((at) => at > 0 && valid(at)));
    paragraphs.set(p.index, {
      line,
      container,
      runs,
      breaks,
      special: !!style.semanticRole && style.semanticRole !== "body",
    });
  }
  const cursive = Object.values(manifest.styles).some((s) => s.fallbackFamily === "cursive");
  return { paragraphs, containers, fonts: Array.from(faces.values()), canvas, cursive };
}

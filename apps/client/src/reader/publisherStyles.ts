import type { TypographyOverride } from "@powlshaw/contracts";
export { publisherMessages } from "./publisherMessages";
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
  if (prefs.typographyV2?.font?.publisherMode) return prefs.typographyV2.font.publisherMode;
  if (prefs.usePublisherStyles) return "preserve";
  return prefs.fontKey !== "default" ? "smart" : "smart";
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
export function embeddedFaceKey({ family, url }: EmbeddedFace) {
  return JSON.stringify([family, url]);
}

// Reuse only the validated descriptors for this chapter. Session URLs are
// part of the identity, and installed FontFaces belong to the mounted reader.
const chapterFaces = new WeakMap<ReaderChapter, EmbeddedFace[]>();
function stableFaces(chapter: ReaderChapter, faces: Map<string, EmbeddedFace>) {
  const previous = chapterFaces.get(chapter);
  if (previous?.length === faces.size && previous.every((face) => faces.has(embeddedFaceKey(face))))
    return previous;
  const next = Array.from(faces.values());
  chapterFaces.set(chapter, next);
  return next;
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

const SMART_PROSE_ROLES = new Set(["body", "quote", "letter", "monologue", "epigraph", "verse"]);

function smartNormalizedCss(s: PublisherStyle, base?: PublisherStyle): CSSProperties {
  const result: CSSProperties = {};
  const role = s.semanticRole;
  // Unify all body, blockquote, letter, monologue, epigraph, and verse text to the user's
  // chosen font & size so mixed EPUB fonts (e.g. oversized KaiTi quotes) read harmoniously.
  if (role === "code") {
    result.fontFamily = fallbacks.monospace;
    result.fontSize = "0.92em";
  } else if (role === "heading") {
    const scale =
      s.relativeFontSize && s.relativeFontSize >= 1.45
        ? 1.32
        : s.relativeFontSize && s.relativeFontSize >= 1.2
          ? 1.2
          : 1.12;
    result.fontSize = `${scale}em`;
    result.fontWeight = 600;
  } else if (role === "sup" || role === "sub") {
    result.fontSize = "0.78em";
  } else if (role === "ruby") {
    result.fontSize = "0.55em";
  }

  if (s.fontStyle === "italic") result.fontStyle = "italic";
  if (role === "heading" || (base && s.fontWeight && s.fontWeight >= 600)) {
    result.fontWeight = Math.min(700, Math.max(500, s.fontWeight ?? 600));
  }
  if (!base) {
    if (role === "epigraph" || role === "heading") {
      if (s.textAlign) result.textAlign = s.textAlign;
      result.textIndent = "0em";
    } else if (role === "quote" || role === "letter" || role === "monologue") {
      result.textIndent = "0em";
    } else if (role === "verse") {
      result.textIndent = "0em";
      result.whiteSpace = "pre-line";
    }
  }
  if (s.ruby) result.rubyPosition = s.ruby;
  if (s.whiteSpace && (role === "verse" || role === "code")) {
    result.whiteSpace = s.whiteSpace === "normal" ? "pre-line" : s.whiteSpace;
  }
  if (s.emphasis) {
    result.textEmphasisStyle = s.emphasis;
    result.WebkitTextEmphasisStyle = s.emphasis;
  }
  return result;
}

export function publisherPresentation(
  chapter: ReaderChapter,
  mode: PublisherMode,
  edits?: TypographyOverride,
) {
  if (!chapter.publisher) return null;
  const parsed = publisherChapterSchema.safeParse(chapter.publisher);
  if (!parsed.success) return null;
  const { manifest, fonts, layout } = parsed.data;
  const flow = layout.fixedFlow;
  const canvas = flow?.canvas ?? layout.canvas;
  // Always protect fixed-layout EPUB canvases even when uniform mode is selected.
  if (mode === "uniform" && !canvas) return null;
  const effectiveMode: PublisherMode = canvas && mode === "uniform" ? "preserve" : mode;
  const isSmart = effectiveMode === "smart";
  const faces = new Map<string, EmbeddedFace>();
  // Class names need not be meaningful. Also preserve distinct paragraph
  // typefaces in converters that emit only opaque names such as "p17".
  const signature = (style: PublisherStyle) => style.fontRef ?? style.fallbackFamily ?? "";
  const weights = new Map<string, number>();
  if (effectiveMode === "body")
    for (const p of chapter.paragraphs) {
      const id = layout.paragraphs[p.index]?.styleId;
      const style = (id && manifest.styles[id]) || {};
      if (style.semanticRole && style.semanticRole !== "body") continue;
      const key = signature(style);
      weights.set(key, (weights.get(key) ?? 0) + p.text.length);
    }
  const mainFamily = Array.from(weights).sort((a, b) => b[1] - a[1])[0]?.[0];
  function css(s: PublisherStyle, base?: PublisherStyle): CSSProperties {
    if (isSmart && !canvas) {
      const normalized = smartNormalizedCss(s, base);
      const { font, paragraph } = edits ?? {};
      if (font?.weight !== undefined && s.semanticRole !== "heading") delete normalized.fontWeight;
      if (
        paragraph?.textAlign &&
        paragraph.textAlign !== "publisher" &&
        s.semanticRole !== "heading"
      ) {
        delete normalized.textAlign;
      }
      return normalized;
    }
    const result: CSSProperties = {};
    const distinct =
      base && (base.fontRef !== s.fontRef || base.fallbackFamily !== s.fallbackFamily);
    const role = s.semanticRole;
    const special = role && !["body", "sup", "sub", "ruby"].includes(role);
    if (
      effectiveMode === "preserve" ||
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
        const face = { family, url };
        faces.set(embeddedFaceKey(face), face);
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
    const { font, paragraph, layout: layoutEdit } = edits ?? {};
    if (font?.size !== undefined) delete result.fontSize;
    if (font?.weight !== undefined) delete result.fontWeight;
    if (paragraph?.lineHeight !== undefined) delete result.lineHeight;
    if (paragraph?.letterSpacing !== undefined) delete result.letterSpacing;
    if (paragraph?.textAlign && paragraph.textAlign !== "publisher") delete result.textAlign;
    if (paragraph?.firstLineIndent !== undefined) delete result.textIndent;
    if (layoutEdit?.writingDirection && layoutEdit.writingDirection !== "publisher")
      delete result.writingMode;
    return result;
  }
  const paragraphs = new Map<number, PublisherParagraph>();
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
    const role = style.semanticRole;
    if (isSmart && !canvas) {
      if (role === "quote" || role === "letter" || role === "monologue") {
        container.paddingInlineStart = "1.1em";
        container.borderInlineStart = "1px solid var(--border-hair)";
        container.marginBlockStart = "0.75em";
        container.marginBlockEnd = "0.95em";
      } else if (role === "heading") {
        container.marginBlockStart = "1.15em";
        container.marginBlockEnd = "0.65em";
      } else if (role === "epigraph") {
        container.marginBlockStart = "0.75em";
        container.marginBlockEnd = "1em";
      }
    } else {
      const spacing = style.blockSpacing;
      if (spacing) {
        if (edits?.paragraph?.paragraphBefore === undefined)
          container.marginBlockStart = spacing.before + "em";
        if (edits?.paragraph?.paragraphAfter === undefined)
          container.marginBlockEnd = spacing.after + "em";
      }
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
    if (edits?.font?.weight !== undefined && !(isSmart && role === "heading")) {
      line.fontWeight = "var(--type-weight)";
    }
    const paragraph = edits?.paragraph;
    if (paragraph?.letterSpacing !== undefined) line.letterSpacing = "var(--type-letter)";
    if (
      paragraph?.textAlign &&
      paragraph.textAlign !== "publisher" &&
      !(isSmart && role === "heading")
    ) {
      line.textAlign = paragraph.textAlign;
    }
    if (paragraph?.firstLineIndent !== undefined && (!isSmart || !role || role === "body")) {
      line.textIndent = "var(--type-indent)";
    }
    const valid = (at: number) =>
      at <= p.text.length && !/[\uDC00-\uDFFF]/u.test(p.text.charAt(at));
    const runs: PublisherRun[] = [];
    for (const { start, end, styleId } of row.runs ?? []) {
      const s = manifest.styles[styleId];
      if (!s || start < (runs.at(-1)?.end ?? 0) || end <= start || !valid(start) || !valid(end))
        return null;
      const runCss = css(s, style);
      if (!isSmart || Object.keys(runCss).length > 0) {
        runs.push({ start, end, css: runCss });
      }
    }
    const breaks = new Set((row.breaks ?? []).filter((at) => at > 0 && valid(at)));
    const isSpecialBlock =
      isSmart && !canvas ? !!role && !SMART_PROSE_ROLES.has(role) : !!role && role !== "body";
    paragraphs.set(p.index, {
      semanticOnly: isSmart && !canvas && (!role || role === "body") && runs.length === 0,
      line,
      container,
      runs,
      breaks,
      special: isSpecialBlock,
    });
  }
  const cursive =
    !isSmart && Object.values(manifest.styles).some((s) => s.fallbackFamily === "cursive");
  return { paragraphs, containers, fonts: stableFaces(chapter, faces), canvas, cursive };
}

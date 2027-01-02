import {
  buildWholeBookProgressSnapshot,
  formatWholeBookFolio,
  type ReadingProgressSnapshot,
} from "@powlshaw/reader-core";
import { normalizePublisherMode } from "@powlshaw/contracts";
import type { LibraryWorkContent, ReaderChapter, ReaderTypographyPrefs } from "@/ports/types";

export const folioModes = ["book", "chapter", "off"] as const;
export type FolioMode = (typeof folioModes)[number];
export function folioPreference(saved: string | null): FolioMode {
  return folioModes.find((mode) => mode === saved) ?? "book";
}

type Chapter = Pick<
  ReaderChapter,
  | "key"
  | "wordCount"
  | "paragraphs"
  | "deferred"
  | "imageUrl"
  | "html"
  | "contentVersion"
  | "semanticGeneration"
  | "publisher"
>;
type Measurement = {
  weight: number;
  textLeaves: number;
  leaves: number;
  revision: string;
  wordCount: number;
  body: string;
};
export type BookPages = {
  before: number;
  chapterTotal: number;
  bookTotal: number;
  estimated: boolean;
  chapterPages: readonly number[];
};

// Keep only numbers and chapter keys across window evictions. Limit the number of
// cached layouts so dragging a type slider cannot retain every intermediate size.
type Layout = {
  samples: Map<string, Measurement>;
  last?: { generation: symbol; ordinal: number; pages: BookPages };
};
const layouts = new Map<string, Layout>();
const generations = new WeakMap<readonly Chapter[], symbol>();
type BodyMetrics = {
  weight: number;
  prose: number;
  blocks: number[];
  fixedPages: number;
  signature: string;
};
const bodies = new WeakMap<Chapter, BodyMetrics>();
const publisherKeys = new WeakMap<NonNullable<Chapter["publisher"]>, string>();

// Keep a compact layout signature without retaining publisher documents in the LRU.
function digest(value: string) {
  let hash = 0;
  for (let i = 0; i < value.length; i++) hash = (Math.imul(hash, 31) + value.charCodeAt(i)) | 0;
  return value.length + "/" + hash;
}

function revision(chapter: Chapter) {
  return JSON.stringify([chapter.contentVersion, chapter.semanticGeneration]);
}

// Share samples across chapters of the same edition. Per-chapter layout and
// content changes are checked separately when the directory is replaced.
function publisherKey(publisher: Chapter["publisher"]) {
  if (!publisher) return "";
  let key = publisherKeys.get(publisher);
  if (key === undefined) {
    // A legacy face can change metrics without changing the manifest or URL.
    const legacyFaces = "fontDescriptors" in publisher ? publisher.fontDescriptors : undefined;
    // Native font URLs contain a one-window capability. Only the mounted
    // refs affect metrics within this book and content revision.
    const refs = Object.keys(publisher.fonts ?? {}).sort();
    key = digest(JSON.stringify([publisher.manifest, refs, legacyFaces]));
    publisherKeys.set(publisher, key);
  }
  return key;
}

export function fontFingerprint(prefs: ReaderTypographyPrefs, opticalScale: number) {
  const font = prefs.typographyV2?.font;
  const publisherMode = normalizePublisherMode(
    font?.publisherMode ?? (prefs.usePublisherStyles ? "preserve" : "smart"),
  );
  return digest(
    JSON.stringify([
      prefs.fontKey,
      prefs.fontSizePx,
      opticalScale,
      "visualScale" in prefs ? prefs.visualScale : undefined,
      { ...font, publisherMode },
    ]),
  );
}

export function layoutFingerprint(
  frame: Pick<HTMLElement, "clientWidth" | "clientHeight">,
  prefs: ReaderTypographyPrefs,
  spread: boolean,
  opticalScale = 1,
  effective?: {
    width?: number;
    height?: number;
    translationMode?: string;
    annotationsVisible?: boolean;
    chapter?: Chapter;
    publisher?: Chapter["publisher"];
    typography?: string;
    fontGeneration?: number;
    publisherFaces?: string;
  },
) {
  const type = prefs.typographyV2;
  const chapter = effective?.chapter;
  return [
    frame.clientWidth + "x" + frame.clientHeight,
    effective?.width,
    effective?.height,
    effective?.translationMode,
    effective?.annotationsVisible,
    chapter && revision(chapter),
    chapter && !chapter.deferred ? bodyMetrics(chapter).signature : "",
    publisherKey(effective?.publisher ?? chapter?.publisher),
    fontFingerprint(prefs, opticalScale),
    effective?.fontGeneration ?? 0,
    effective?.publisherFaces && digest(effective.publisherFaces),
    effective?.typography && digest(effective.typography),
    prefs.lineHeight,
    JSON.stringify(type?.layout ?? prefs.marginPreset),
    spread ? 2 : 1,
    prefs.writingDirection,
    prefs.pageTurnMode === "scroll",
    JSON.stringify(type?.paragraph),
  ].join(":");
}

export function scrollLeaves(frame: HTMLElement, vertical: boolean) {
  return Math.max(
    1,
    Math.ceil(
      vertical ? frame.scrollWidth / frame.clientWidth : frame.scrollHeight / frame.clientHeight,
    ),
  );
}

function positive(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function imageFields(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function alignment(value: unknown) {
  if (
    value === "baseline" ||
    value === "middle" ||
    value === "super" ||
    value === "sub" ||
    value === "text-bottom" ||
    value === "text-top" ||
    value === "top" ||
    value === "bottom"
  )
    return value;
}

const inlineKinds = new Set(["glyph", "rare-char", "inline", "formula", "note-icon", "emoji"]);

// Native blocks carry the slot under imageMetadata. Inline slots expose the
// same fields directly. A formula's semantic alone says nothing about placement.
function artwork(image: object | undefined, style?: object, fallback?: string) {
  const slot = imageFields(image);
  const meta = imageFields(slot.imageMetadata);
  const publisher = imageFields(slot.publisherStyle ?? slot.publisherImageStyle);
  const placement = meta.placement ?? slot.placement ?? slot.imagePlacement;
  const semantic = meta.semantic ?? slot.semantic ?? slot.imageSemantic;
  const kind = slot.imageKind ?? slot.kind ?? meta.kind ?? fallback;
  const role = semantic === "note-marker" ? "note-icon" : (semantic ?? kind);
  const inline = typeof role === "string" && inlineKinds.has(role) ? role : kind;
  if (inline === "glyph" || inline === "rare-char" || inline === "note-icon" || inline === "emoji")
    return { block: false as const, kind: inline };

  const width = positive(slot.imageWidth) || positive(slot.width) || positive(meta.width);
  const height = positive(slot.imageHeight) || positive(slot.height) || positive(meta.height);
  const fixed = placement === "fixed" || kind === "fixed-page" || role === "fixed-page";
  const display = slot.imageDisplay ?? publisher.imageDisplay ?? imageFields(style).imageDisplay;
  // Old generic slots can be scans of a whole line with stale icon-sized em
  // hints. Keep true inline math, small icons and marked ornaments in the line.
  const wide = width > 64 && height > 0 && width > 2 * height;
  const standalone = slot.imageUrl && typeof slot.text === "string" && !slot.text.trim();
  if (
    fixed ||
    placement === "block" ||
    role === "block" ||
    role === "illustration" ||
    kind === "block" ||
    kind === "illustration" ||
    (!kind && !semantic && slot.imageUrl) ||
    (placement !== "inline" && display === "block") ||
    (inline !== "formula" && role !== "ornament" && wide) ||
    (standalone && placement !== "inline" && role !== "ornament" && role !== "icon")
  )
    return { block: true as const, fixed, ratio: width && height ? height / width : 0 };
  return { block: false as const, kind: inline };
}

export function isBlockImage(image: object, style?: object) {
  return artwork(image, style).block;
}

export function legacyInlineKind(image: object, style?: object) {
  const { block, kind } = artwork(image, style);
  if (!block && typeof kind === "string" && inlineKinds.has(kind)) return kind;
}

// Shared by visible images, masks, recovery labels and the book-page estimate.
// Intrinsic pixels describe the source resolution, never the inline box.
export function inlineImageMetrics(kind: string, image?: object, style?: object) {
  const layout = artwork(image, style, kind);
  if (layout.block) {
    return {
      block: true as const,
      ratio: layout.ratio,
      fixed: layout.fixed,
      style: {
        display: "block",
        width: "100%",
        height: "auto",
        maxWidth: "100%",
        maxHeight: "min(62dvh, calc(var(--reader-paged-height, 100cqh) - 3em))",
        objectFit: "contain" as const,
        marginInline: "auto",
        breakInside: "avoid" as const,
      },
    };
  }
  if (typeof layout.kind === "string") kind = layout.kind;
  const slot = imageFields(image);
  const legacy = imageFields(slot.publisherStyle ?? slot.publisherImageStyle);
  const block = imageFields(style);
  const glyph = kind === "glyph" || kind === "rare-char";
  const note = kind === "note-icon";
  const formula = kind === "formula";
  const width =
    positive(slot.displayWidthEm) ||
    positive(legacy.displayWidthEm) ||
    positive(legacy.widthEm) ||
    positive(legacy.imageWidthEm) ||
    positive(block.displayWidthEm) ||
    positive(block.imageWidthEm);
  const height =
    positive(slot.displayHeightEm) ||
    positive(legacy.displayHeightEm) ||
    positive(legacy.heightEm) ||
    positive(legacy.imageHeightEm) ||
    positive(block.displayHeightEm) ||
    positive(block.imageHeightEm);
  const square = glyph || note;
  const maxWidth = note ? 1 : glyph ? 1.2 : formula ? 8 : 2.4;
  const maxHeight = note ? 1 : formula ? 2.2 : 1.2;
  const defaultHeight = note ? 0.86 : glyph ? 1 : formula ? 2 : 1.15;
  const heightEm = Math.max(0.4, Math.min(maxHeight, height || (square && width) || defaultHeight));
  const widthEm = Math.max(0.4, Math.min(maxWidth, width || (formula ? 8 : heightEm)));
  const verticalAlign =
    alignment(slot.verticalAlign) ??
    alignment(legacy.verticalAlign) ??
    alignment(legacy.imageVerticalAlign) ??
    alignment(block.imageVerticalAlign) ??
    (note || formula ? "middle" : "-0.12em");
  return {
    block: false as const,
    widthEm,
    heightEm,
    verticalAlign,
    style: {
      width: `${widthEm}em`,
      height: `${heightEm}em`,
      verticalAlign,
      objectFit: "contain" as const,
    },
    weight: widthEm * Math.max(1, heightEm),
  };
}

function bodyMetrics(chapter: Chapter): BodyMetrics {
  const cached = bodies.get(chapter);
  if (cached) return cached;
  const { publisher, paragraphs, html } = chapter;
  const layout = publisher?.layout;
  const blocks: number[] = [];
  let text = 0;
  let lines = 0;
  let inline = 0;
  let imageSignature = "";
  let fixedPages = 0;
  function measure(kind: string, image?: object, style?: object) {
    const metrics = inlineImageMetrics(kind, image, style);
    if (metrics.block) {
      if (metrics.fixed) fixedPages++;
      else blocks.push(metrics.ratio);
      return;
    }
    inline += metrics.weight;
    imageSignature += metrics.widthEm + "/" + metrics.heightEm + "/" + metrics.verticalAlign + ",";
  }

  for (const paragraph of paragraphs) {
    const { imageKind, imageUrl, inlineImages, inlineRefs, index } = paragraph;
    if (imageUrl?.trim() && imageKind === "fixed-page") {
      fixedPages++;
      continue;
    }
    const value = paragraph.text;
    const chars = value.trim().length;
    text += chars;
    if (!inlineImages?.length && !inlineRefs?.length && !imageUrl) {
      lines++;
      continue;
    }
    const before = inline;
    const points = new Set<number>();
    for (const { anchor } of inlineRefs ?? []) {
      if (anchor.type !== "point" && anchor.type !== "image") continue;
      const at = anchor.offsetUtf16;
      if (typeof at !== "number" || !Number.isInteger(at) || at < 0 || at > value.length) continue;
      // Match InlineNote's UTF-16 boundaries, including points at either end.
      if (
        at > 0 &&
        at < value.length &&
        /[\ud800-\udbff]/u.test(value[at - 1]!) &&
        /[\udc00-\udfff]/u.test(value[at]!)
      )
        continue;
      points.add(at);
    }
    // ReaderCanvas replaces resolved note artwork with one trigger per point.
    const styleId = layout?.paragraphs?.[index]?.styleId;
    const style = styleId ? publisher?.manifest?.styles?.[styleId] : undefined;
    let hasSlot = false;
    for (const slot of inlineImages ?? []) {
      const at = slot.offsetUtf16;
      if (typeof at !== "number" || !Number.isInteger(at) || at < 0 || at > value.length) continue;
      if (at > 0 && at < value.length && value.codePointAt(at - 1)! > 0xffff) continue;
      hasSlot = true;
      if (slot.kind === "note-icon" && points.has(at)) continue;
      measure(slot.kind, slot, style);
    }
    inline += points.size * 0.7;
    if (imageUrl?.trim() && (!hasSlot || isBlockImage(paragraph, style)))
      measure(imageKind ?? "", paragraph, style);
    for (const slot of paragraph.additionalBlockImages ?? []) measure(slot.kind, slot, style);
    if (chars || inline !== before) lines++;
  }

  // HTML is a fallback representation, not a second set of the same images.
  if (!text && !fixedPages && html) text = html.replace(/<[^>]+>/g, "").trim().length;
  if (!inline && !blocks.length && !fixedPages) {
    if (chapter.imageUrl?.trim()) blocks.push(0);
    else if (html) {
      for (const [tag] of html.matchAll(/<img\b[^>]*>/gi)) {
        const kind = /\bdata-(?:ps-)?(?:image-)?kind\s*=\s*["']?([\w-]+)/i.exec(tag)?.[1];
        const placement = /\bdata-(?:ps-)?(?:image-)?placement\s*=\s*["']?([\w-]+)/i.exec(tag)?.[1];
        measure(kind ?? (text ? "inline" : "illustration"), { placement });
      }
    }
  }
  // Multiple figures on one publisher canvas still form a single physical page.
  if (layout?.canvas || layout?.fixedFlow?.canvas || layout?.presentation === "fixed") {
    fixedPages = Math.max(1, fixedPages);
    blocks.length = 0;
    text = 0;
    inline = 0;
    lines = 0;
  }
  const prose = text || (fixedPages || blocks.length || inline ? 0 : chapter.wordCount);
  const weight = prose + Math.max(0, lines - 1) + inline;
  const signature = digest(
    JSON.stringify([
      weight,
      prose,
      imageSignature,
      paragraphs.length,
      html.length,
      blocks,
      fixedPages,
      publisherKey(publisher),
      layout,
    ]),
  );
  const body = { weight, prose, blocks, fixedPages, signature };
  bodies.set(chapter, body);
  return body;
}

function illustrationLeaves(body: BodyMetrics, columnAspect: number) {
  // .reader-figure caps a flowing illustration at 62% of the viewport.
  let leaves = 0;
  for (const ratio of body.blocks) {
    leaves += ratio ? Math.max(0.1, Math.min(0.62, ratio * columnAspect)) : 0.5;
  }
  return leaves;
}

// Called on measurement, never on a turn. A prefetch cannot renumber the active chapter.
export function measureBookPages(
  bookId: string,
  chapters: readonly Chapter[],
  ordinal: number,
  fingerprint: string,
  leaves: number,
  columnAspect = 1,
): BookPages {
  const key = JSON.stringify([bookId, chapters.length, fingerprint, columnAspect]);
  const layout: Layout = layouts.get(key) ?? { samples: new Map() };
  layouts.delete(key);
  layouts.set(key, layout);
  if (layouts.size > 16) layouts.delete(layouts.keys().next().value!);

  // BookWindow replaces the array on hydration/eviction. Keep its identity
  // token, never the array or the chapter bodies, in the cross-window LRU.
  let generation = generations.get(chapters);
  if (!generation) {
    generation = Symbol();
    generations.set(chapters, generation);
  }
  const current = chapters[ordinal]!;
  const body = current.deferred ? undefined : bodyMetrics(current);
  const chapterTotal =
    body?.fixedPages && !body.weight && !body.blocks.length ? body.fixedPages : Math.max(1, leaves);
  const { last, samples: measured } = layout;
  if (
    last?.generation === generation &&
    last.ordinal === ordinal &&
    last.pages.chapterTotal === chapterTotal
  )
    return last.pages;

  if (last && last.generation !== generation) {
    const entries = new Map(chapters.map((chapter) => [chapter.key, chapter]));
    for (const [key, sample] of measured) {
      const entry = entries.get(key);
      // Evictions drop the body, sometimes also its version metadata. Only
      // compare fields actually present on such a directory entry.
      if (
        entry &&
        entry.wordCount === sample.wordCount &&
        ((entry.deferred &&
          entry.contentVersion === undefined &&
          entry.semanticGeneration === undefined) ||
          revision(entry) === sample.revision) &&
        (entry.deferred || bodyMetrics(entry).signature === sample.body)
      )
        continue;
      measured.delete(key);
    }
  }
  const weights = chapters.map((ch) =>
    ch.deferred ? (measured.get(ch.key)?.weight ?? ch.wordCount) : bodyMetrics(ch).weight,
  );
  const known = weights.includes(0)
    ? weights.filter((weight) => weight > 0).sort((a, b) => a - b)
    : [];
  const middle = Math.floor(known.length / 2);
  const fallback = known.length ? (known[middle]! + known[known.length - 1 - middle]!) / 2 : 1800;
  // A cover, a row of glyphs or a short title cannot tell us how much prose
  // fits on a page. Subtract space used by figures from mixed samples.
  const weight = weights[ordinal]!;
  const prose = body?.prose ?? current.wordCount;
  const nonTextLeaves = body ? body.fixedPages + illustrationLeaves(body, columnAspect) : 0;
  const textLeaves =
    prose && (prose >= 32 || chapterTotal > 1) ? Math.max(0, chapterTotal - nonTextLeaves) : 0;
  measured.set(current.key, {
    weight,
    textLeaves,
    leaves: chapterTotal,
    wordCount: current.wordCount,
    revision: revision(current),
    body: body?.signature ?? "",
  });
  let totalWeight = 0;
  let totalLeaves = 0;
  for (const sample of measured.values()) {
    if (!sample.textLeaves) continue;
    totalWeight += sample.weight;
    totalLeaves += sample.textLeaves;
  }
  const weightPerLeaf = totalLeaves ? totalWeight / totalLeaves : 1800;
  let before = 0;
  let bookTotal = 0;
  let estimated = false;
  const chapterPages: number[] = [];
  chapters.forEach((chapter, i) => {
    const sample = measured.get(chapter.key);
    let count = sample?.leaves;
    if (count === undefined) {
      const metrics = chapter.deferred ? undefined : bodyMetrics(chapter);
      const fixed = metrics?.fixedPages ?? 0;
      const figures = metrics ? illustrationLeaves(metrics, columnAspect) : 0;
      const raw = weights[i]!;
      const flow = raw || (figures || fixed ? 0 : fallback);
      count = fixed;
      if (flow || figures || !fixed) {
        estimated = true;
        if (!totalLeaves && !raw) {
          count += Math.max(1, Math.round(leaves + figures));
        } else {
          const perLeaf = totalLeaves ? weightPerLeaf : 450;
          count += Math.max(1, Math.round(flow / perLeaf + figures));
        }
      }
    }
    chapterPages.push(count);
    if (i < ordinal) before += count;
    bookTotal += count;
  });
  // Snapshot hits share both objects. Protect the cached vector and totals
  // from accidental mutation by a consumer between measurements.
  const pages = Object.freeze({
    before,
    chapterTotal,
    bookTotal,
    estimated,
    chapterPages: Object.freeze(chapterPages),
  });
  layout.last = { generation, ordinal, pages };
  return pages;
}

type WorkPagesInput = Pick<
  LibraryWorkContent,
  "slug" | "wordCount" | "currentChapter" | "chapterSlug" | "toc" | "paragraphs" | "sanitizedHtml"
>;

const directories = new WeakMap<
  WorkPagesInput["toc"],
  { bySlug: Map<string, number>; flagged: number; entries: Chapter[] }
>();
const projections = new WeakMap<WorkPagesInput, { ordinal: number; chapters: Chapter[] }>();

function workChapters(work: WorkPagesInput) {
  const cached = projections.get(work);
  if (cached) return cached;
  let directory = directories.get(work.toc);
  if (!directory) {
    const bySlug = new Map<string, number>();
    let flagged = Infinity;
    const entries = work.toc.map(({ slug, isCurrent, wordCount }, i): Chapter => {
      if (!bySlug.has(slug)) bySlug.set(slug, i);
      if (isCurrent && flagged === Infinity) flagged = i;
      return { key: slug, wordCount: wordCount ?? 0, paragraphs: [], html: "", deferred: true };
    });
    directory = { bySlug, flagged, entries };
    directories.set(work.toc, directory);
  }
  // Keep the first entry matching either slug or isCurrent, even if they disagree.
  const current = work.currentChapter?.slug ?? work.chapterSlug;
  const match = current == null ? undefined : directory.bySlug.get(current);
  const first = Math.min(match ?? Infinity, directory.flagged);
  const ordinal = Number.isFinite(first) ? first : 0;
  const chapters = directory.entries.slice();
  const entry = chapters[ordinal];
  chapters[ordinal] = {
    key: entry?.key ?? work.slug,
    wordCount: entry?.wordCount ?? work.wordCount ?? 0,
    paragraphs: work.paragraphs,
    html: work.sanitizedHtml,
  };
  const projection = { ordinal, chapters };
  projections.set(work, projection);
  return projection;
}

export function measureWorkPages(work: WorkPagesInput, fingerprint: string, leaves: number) {
  const { chapters, ordinal } = workChapters(work);
  return measureBookPages("work:" + work.slug, chapters, ordinal, fingerprint, leaves);
}

export function pageNumbers(pages: BookPages, page: number, spread: boolean, scrolled?: number) {
  const index =
    scrolled === undefined
      ? page * (spread ? 2 : 1)
      : Math.round(scrolled * (pages.chapterTotal - 1));
  const chapterPage = Math.max(1, Math.min(pages.chapterTotal, index + 1));
  const bookPage = pages.before + chapterPage;
  const spreadEndBookPage =
    scrolled === undefined &&
    spread &&
    chapterPage < pages.chapterTotal &&
    bookPage < pages.bookTotal
      ? bookPage + 1
      : null;
  return { ...pages, chapterPage, bookPage, spreadEndBookPage };
}

export function buildProgressSnapshot(
  pages: BookPages,
  ordinal: number,
  page: number,
  spread: boolean,
  scrolled?: number,
  isFinished = false,
): ReadingProgressSnapshot {
  return buildWholeBookProgressSnapshot({
    chapterOrdinal: ordinal,
    chapterPages: pages.chapterPages,
    pageIndex: page,
    spread,
    ...(scrolled !== undefined ? { scrollFraction: scrolled } : {}),
    isEstimated: pages.estimated,
    isFinished,
  });
}

export function formatFolio(
  mode: FolioMode,
  pages: ReturnType<typeof pageNumbers>,
  scrollPercent?: number,
) {
  if (mode === "off") return null;
  if (mode === "chapter")
    return scrollPercent === undefined
      ? `${pages.chapterPage} / ${pages.chapterTotal}`
      : `${Number(scrollPercent.toFixed(1))}%`;
  return formatWholeBookFolio(
    {
      bookPage: pages.bookPage,
      spreadEndBookPage: pages.spreadEndBookPage,
      bookTotal: pages.bookTotal,
      chapterPage: pages.chapterPage,
      chapterTotal: pages.chapterTotal,
      isEstimated: pages.estimated,
    },
    mode,
  );
}

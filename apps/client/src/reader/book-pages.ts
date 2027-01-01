import {
  buildWholeBookProgressSnapshot,
  formatWholeBookFolio,
  type ReadingProgressSnapshot,
} from "@powlshaw/reader-core";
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
  totalWeight: number;
  totalLeaves: number;
  last?: { generation: symbol; ordinal: number; pages: BookPages };
};
const layouts = new Map<string, Layout>();
const generations = new WeakMap<readonly Chapter[], symbol>();
const bodies = new WeakMap<Chapter, { weight: number; signature: string }>();

// Keep a compact layout signature without retaining publisher documents in the LRU.
function digest(value: string) {
  let hash = 0;
  for (let i = 0; i < value.length; i++) hash = (Math.imul(hash, 31) + value.charCodeAt(i)) | 0;
  return value.length + "/" + hash;
}

function revision(chapter: Chapter) {
  return JSON.stringify([chapter.contentVersion, chapter.semanticGeneration]);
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
    prefs.fontSizePx,
    opticalScale,
    prefs.lineHeight,
    prefs.fontKey,
    JSON.stringify(type?.layout ?? prefs.marginPreset),
    spread ? 2 : 1,
    prefs.writingDirection,
    type?.font?.publisherMode ?? prefs.usePublisherStyles,
    prefs.pageTurnMode === "scroll",
    type?.font?.weight,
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

function bodyMetrics(chapter: Chapter) {
  const cached = bodies.get(chapter);
  if (cached !== undefined) return cached;
  let text = 0;
  let length = 0;
  let images = 0;
  for (const paragraph of chapter.paragraphs) {
    const value = paragraph.text;
    text += value.trim().length;
    length += value.length;
    if (paragraph.imageUrl) images++;
  }
  if (!text && chapter.html) text = chapter.html.replace(/<[^>]+>/g, "").trim().length;
  images = Math.max(images, chapter.imageUrl ? 1 : 0, chapter.html.match(/<img\b/gi)?.length ?? 0);
  const weight =
    text + Math.max(0, chapter.paragraphs.length - 1) * 18 + images * 450 || chapter.wordCount;
  const publisher = chapter.publisher ? digest(JSON.stringify(chapter.publisher)) : "";
  const signature = JSON.stringify([
    weight,
    length,
    chapter.paragraphs.length,
    chapter.html.length,
    images,
    publisher,
  ]);
  const body = { weight, signature };
  bodies.set(chapter, body);
  return body;
}

// Called on measurement, never on a turn. A prefetch cannot renumber the active chapter.
export function measureBookPages(
  bookId: string,
  chapters: readonly Chapter[],
  ordinal: number,
  fingerprint: string,
  leaves: number,
): BookPages {
  const key = JSON.stringify([bookId, chapters.length, fingerprint]);
  const layout: Layout = layouts.get(key) ?? {
    samples: new Map(),
    totalWeight: 0,
    totalLeaves: 0,
  };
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
  const chapterTotal = Math.max(1, leaves);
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
      layout.totalWeight -= sample.weight;
      layout.totalLeaves -= sample.leaves;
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
  // Ratio of sums weights each sample by its measured leaf count, including the live one.
  const current = chapters[ordinal]!;
  const live = current.key;
  const previous = measured.get(live);
  const weight = weights[ordinal] || fallback;
  layout.totalWeight += weight - (previous?.weight ?? 0);
  layout.totalLeaves += chapterTotal - (previous?.leaves ?? 0);
  measured.set(live, {
    weight,
    leaves: chapterTotal,
    wordCount: current.wordCount,
    revision: revision(current),
    body: current.deferred ? "" : bodyMetrics(current).signature,
  });
  const weightPerLeaf = layout.totalWeight / layout.totalLeaves;
  let before = 0;
  let bookTotal = 0;
  let estimated = false;
  const chapterPages: number[] = [];
  chapters.forEach((chapter, i) => {
    const sample = measured.get(chapter.key);
    if (!sample) estimated = true;
    const count =
      sample?.leaves ?? Math.max(1, Math.round((weights[i] || fallback) / weightPerLeaf));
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

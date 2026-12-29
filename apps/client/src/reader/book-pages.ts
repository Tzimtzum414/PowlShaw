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
  "key" | "wordCount" | "paragraphs" | "deferred" | "imageUrl" | "html"
>;
type Measurement = { weight: number; leaves: number };
export type BookPages = {
  before: number;
  chapterTotal: number;
  bookTotal: number;
  estimated: boolean;
  chapterPages: readonly number[];
};

// Keep only numbers and chapter keys across window evictions. Limit the number of
// cached layouts so dragging a type slider cannot retain every intermediate size.
const layouts = new Map<string, Map<string, Measurement>>();

export function layoutFingerprint(
  frame: Pick<HTMLElement, "clientWidth" | "clientHeight">,
  prefs: ReaderTypographyPrefs,
  spread: boolean,
  opticalScale = 1,
) {
  const type = prefs.typographyV2;
  return [
    frame.clientWidth + "x" + frame.clientHeight,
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

function visualWeight(chapter: Chapter) {
  let text = 0;
  let images = 0;
  for (const paragraph of chapter.paragraphs) {
    text += paragraph.text.trim().length;
    if (paragraph.imageUrl) images++;
  }
  if (!text && chapter.html) text = chapter.html.replace(/<[^>]+>/g, "").trim().length;
  images = Math.max(images, chapter.imageUrl ? 1 : 0, chapter.html.match(/<img\b/gi)?.length ?? 0);
  return text + Math.max(0, chapter.paragraphs.length - 1) * 18 + images * 450 || chapter.wordCount;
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
  const measured = layouts.get(key) ?? new Map<string, Measurement>();
  layouts.delete(key);
  layouts.set(key, measured);
  if (layouts.size > 16) layouts.delete(layouts.keys().next().value!);

  const weights = chapters.map((ch) =>
    ch.deferred ? (measured.get(ch.key)?.weight ?? ch.wordCount) : visualWeight(ch),
  );
  const known = weights.includes(0)
    ? weights.filter((weight) => weight > 0).sort((a, b) => a - b)
    : [];
  const middle = Math.floor(known.length / 2);
  const fallback = known.length ? (known[middle]! + known[known.length - 1 - middle]!) / 2 : 1800;
  const chapterTotal = Math.max(1, leaves);
  measured.set(chapters[ordinal]!.key, {
    weight: weights[ordinal] || fallback,
    leaves: chapterTotal,
  });

  // Ratio of sums weights each sample by its measured leaf count, including the live one.
  let totalWeight = 0;
  let totalLeaves = 0;
  for (const sample of measured.values()) {
    totalWeight += sample.weight;
    totalLeaves += sample.leaves;
  }
  const weightPerLeaf = totalWeight / totalLeaves;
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
  return { before, chapterTotal, bookTotal, estimated, chapterPages };
}

type WorkPagesInput = Pick<
  LibraryWorkContent,
  "slug" | "wordCount" | "currentChapter" | "chapterSlug" | "toc" | "paragraphs" | "sanitizedHtml"
>;

export function measureWorkPages(work: WorkPagesInput, fingerprint: string, leaves: number) {
  const current = work.currentChapter?.slug ?? work.chapterSlug;
  const ordinal = Math.max(
    0,
    work.toc.findIndex((entry) => entry.slug === current || entry.isCurrent),
  );
  const toc = work.toc.length ? work.toc : [work];
  const chapters: Chapter[] = toc.map((entry, i) => ({
    key: entry.slug,
    wordCount: entry.wordCount ?? 0,
    ...(i === ordinal
      ? { paragraphs: work.paragraphs, html: work.sanitizedHtml }
      : { paragraphs: [], html: "", deferred: true }),
  }));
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

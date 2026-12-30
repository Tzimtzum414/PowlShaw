import {
  resolveFractionToBookTarget,
  roundTenths,
  snapGraphemeEnd,
  type BookFractionTarget,
  type ReadingProgressSnapshot,
} from "@powlshaw/reader-core";
import type { ReaderChapter, ReadingProgress } from "@/ports/types";
import type { ReaderPosition } from "./readerAnchor";
import { paragraphMap } from "./mark-ranges";

export function readingPoint(chapter: ReaderChapter, position?: Partial<ReaderPosition>) {
  const index = position?.paragraphIndex;
  if (index === undefined) return {};
  const direct = chapter.paragraphs[index];
  const para = direct?.index === index ? direct : paragraphMap(chapter.paragraphs).get(index);
  if (!para) return {};
  return {
    paragraphIndex: para.index,
    offsetUtf16: snapGraphemeEnd(para.text, position?.startUtf16 ?? 0),
  };
}

/** Legacy fallback when page measurements are not yet available. */
export function readingPercent(ordinal: number, count: number, fraction: number, finished = false) {
  if (finished) return 100;
  const value = (100 * (ordinal + Math.max(0, Math.min(1, fraction)))) / Math.max(1, count);
  return Math.min(99, Math.max(0, Math.floor(value)));
}

/** Whole-book page-based percentage (1 decimal, decoupled from finished status). */
export function wholeBookPercent(snapshot: Pick<ReadingProgressSnapshot, "percent">): number {
  return roundTenths(snapshot.percent);
}

/** Maps a scrubber percentage `[0, 100]` via cumulative chapter page counts. */
export function resolveScrubberTarget(
  chapterPages: readonly number[],
  percent: number,
): BookFractionTarget {
  return resolveFractionToBookTarget(chapterPages, Math.max(0, Math.min(100, percent)) / 100);
}

interface Pending {
  write: (progress: ReadingProgress) => Promise<void>;
  current: () => boolean;
  progress: ReadingProgress;
  failed: (retry: () => void) => void;
}

/** Serialize progress for rapid turns. A retry always replays the failed write
 * before later positions, even if the book closed while a save was pending. */
export class ProgressQueue {
  private jobs: Pending[] = [];
  private running = false;
  enqueue(job: Pending) {
    this.jobs.push(job);
    void this.flush();
  }
  async flush() {
    if (this.running) return;
    this.running = true;
    try {
      while (this.jobs.length) {
        const next = this.jobs[0]!;
        if (next.current()) {
          try {
            await next.write(next.progress);
          } catch {
            if (next.current()) {
              next.failed(() => void this.flush());
              return;
            }
          }
        }
        this.jobs.shift();
      }
    } finally {
      this.running = false;
    }
  }
}

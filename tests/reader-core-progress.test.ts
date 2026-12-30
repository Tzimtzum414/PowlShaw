import { describe, expect, it } from "vitest";
import { buildWholeBookProgressSnapshot, resolveFractionToBookTarget } from "@powlshaw/reader-core";

describe("whole-book progress and scrubber", () => {
  it("uses the first visible page of a spread and clamps stale spread indices", () => {
    const input = {
      chapterOrdinal: 0,
      chapterPages: [20, 169],
      spread: true,
      isEstimated: false,
    };
    const page = buildWholeBookProgressSnapshot({ ...input, pageIndex: 7 });
    expect(page).toMatchObject({ bookPage: 15, spreadEndBookPage: 16, percent: 7.9 });
    expect(resolveFractionToBookTarget(input.chapterPages, page.displayFraction).bookPage).toBe(15);
    expect(buildWholeBookProgressSnapshot({ ...input, pageIndex: 10 })).toMatchObject({
      bookPage: 19,
      spreadEndBookPage: 20,
    });
  });

  it("keeps one-page chapters at their own page in scroll mode", () => {
    const chapterPages = [9, 1, 10, 1];
    for (const chapterOrdinal of [1, 3]) {
      for (const scrollFraction of [0, 0.25, 1]) {
        const page = buildWholeBookProgressSnapshot({
          chapterPages,
          chapterOrdinal,
          scrollFraction,
          isEstimated: false,
        });
        expect(page.displayFraction).toBe(page.bookPage / page.bookTotal);
        expect(resolveFractionToBookTarget(chapterPages, page.displayFraction)).toMatchObject({
          chapterOrdinal,
          bookPage: page.bookPage,
        });
      }
    }
  });

  it("preserves smooth progress between pages of longer chapters", () => {
    const page = buildWholeBookProgressSnapshot({
      chapterOrdinal: 1,
      chapterPages: [2, 5, 3],
      scrollFraction: 0.3,
      isEstimated: false,
    });
    expect(page.bookPage).toBe(4);
    expect(page.percent).toBe(42);
  });

  it("uses the same fallback pages during measurement and seeking", () => {
    const chapterPages = [NaN, Infinity, 0, 2];
    const page = buildWholeBookProgressSnapshot({
      chapterPages,
      chapterOrdinal: NaN,
      pageIndex: NaN,
      isEstimated: true,
    });
    expect(page).toMatchObject({ bookPage: 1, bookTotal: 5, chapterOrdinal: 0, percent: 20 });
    expect(resolveFractionToBookTarget(chapterPages, 1)).toMatchObject({
      chapterOrdinal: 3,
      chapterPage: 2,
      bookPage: 5,
    });
  });
});

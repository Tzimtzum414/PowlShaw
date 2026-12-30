import { describe, expect, it, vi } from "vitest";
import { sentenceFrom } from "../apps/client/src/reader/last-sentence";

describe("sentenceFrom", () => {
  it("keeps six UTF-16 units, advances past five, and keeps a short final tail", () => {
    const text = "他把灯火拨亮。灯火照亮小路。";
    expect(sentenceFrom(text, 0)).toEqual({ start: 0, end: 7 });
    expect(sentenceFrom(text, 1)).toEqual({ start: 1, end: 7 });
    expect(sentenceFrom(text, 2)).toEqual({ start: 7, end: 14 });
    expect(sentenceFrom(text, 12)).toEqual({ start: 12, end: 14 });
    expect(sentenceFrom("🇨🇳好。灯火照亮小路。", 0)).toEqual({ start: 0, end: 6 });
  });

  it("measures the tail after snapping and skips consecutive short sentences", () => {
    expect(sentenceFrom("🇨🇳真好。短。灯火照亮小路。", 1)).toEqual({ start: 9, end: 16 });
  });

  it("trims English sentences and skips whitespace at the resume point", () => {
    const text = "  First light.   Next morning!  ";
    expect(sentenceFrom(text, 0)).toEqual({ start: 2, end: 14 });
    expect(sentenceFrom(text, 9)).toEqual({ start: 17, end: 30 });
    expect(sentenceFrom(text, 15)).toEqual({ start: 17, end: 30 });
    expect(sentenceFrom(text, 30)).toBeNull();
  });

  it("preserves original offsets in mixed text, including an unannotated ①", () => {
    expect(sentenceFrom("读到 Chapter 1。下一章开始了。", 3)).toEqual({ start: 3, end: 13 });
    const text = "①他把灯火拨亮。";
    expect(sentenceFrom(text, 0)).toEqual({ start: 0, end: 8 });
    expect(sentenceFrom(text, 1)).toEqual({ start: 1, end: 8 });
  });

  it("skips leading whitespace after a marker only when resuming past it", () => {
    const text = "① \t他把灯火拨亮。";
    expect(sentenceFrom(text, 0)).toEqual({ start: 0, end: 10 });
    expect(sentenceFrom(text, 1)).toEqual({ start: 3, end: 10 });
    expect(sentenceFrom(text, 2)).toEqual({ start: 3, end: 10 });
  });

  it("keeps a final punctuation-only span or the last of several short sentences", () => {
    expect(sentenceFrom("!?!", 0)).toEqual({ start: 0, end: 3 });
    expect(sentenceFrom("甲。乙。丙。", 0)).toEqual({ start: 4, end: 6 });
    expect(sentenceFrom("甲。乙。丙。", 5)).toEqual({ start: 5, end: 6 });
    expect(sentenceFrom("\u3000 \r\n\t", 1)).toBeNull();
  });

  it("snaps forward past a partial surrogate pair or combining sequence", () => {
    const text = "甲𠮷e\u0301灯火照亮小路。";
    expect(sentenceFrom(text, 2)).toEqual({ start: 3, end: 12 });
    expect(sentenceFrom(text, 4)).toEqual({ start: 5, end: 12 });
  });

  it.each(["𠮷", "e\u0301", "👩‍👧", "🇨🇳"])("never splits %s at either edge", (cluster) => {
    const text = cluster + "灯火照亮小路。";
    for (let inside = 1; inside < cluster.length; inside++) {
      expect(sentenceFrom(text, inside)).toEqual({ start: cluster.length, end: text.length });
      expect(sentenceFrom(cluster, inside)).toBeNull();
      const prefix = "灯".repeat(160 - inside);
      expect(sentenceFrom(prefix + text, 0)).toEqual({ start: 0, end: prefix.length });
    }
    const exact = "灯".repeat(162 - cluster.length) + text;
    expect(sentenceFrom(exact, 2)).toEqual({ start: 2, end: 162 });
  });

  it("returns null when a single 161-unit grapheme cannot fit", () => {
    const cluster = "e" + "\u0301".repeat(160);
    expect(sentenceFrom(cluster, 0)).toBeNull();
    expect(sentenceFrom(cluster + "。灯火照亮小路。", 0)).toBeNull();
  });

  it.each([50, 100, 200])("visits each grapheme once near EOF in %i sentences", (count) => {
    const sentence = "他把灯火拨亮。";
    const text = sentence.repeat(count);
    const last = text.length - sentence.length;
    const segment = Intl.Segmenter.prototype.segment;
    let scans = 0;
    let visits = 0;
    const spy = vi.spyOn(Intl.Segmenter.prototype, "segment").mockImplementation(function (
      this: Intl.Segmenter,
      input,
    ) {
      const parts = segment.call(this, input);
      if (this.resolvedOptions().granularity !== "grapheme") return parts;
      return {
        containing: parts.containing.bind(parts),
        *[Symbol.iterator](): Generator<Intl.SegmentData, undefined> {
          scans++;
          for (const part of parts) {
            visits++;
            yield part;
          }
        },
      };
    });
    try {
      expect(sentenceFrom(text, last)).toEqual({ start: last, end: text.length });
      expect(visits).toBe(7 * count);
      expect(scans).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  it.each([-1, 1.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid UTF-16 offset %s",
    (offset) => {
      expect(sentenceFrom("灯火照亮小路。", offset)).toBeNull();
    },
  );

  it("returns null for empty input, whitespace, or an offset at or past EOF", () => {
    expect(sentenceFrom("", 0)).toBeNull();
    expect(sentenceFrom(" \t\n", 0)).toBeNull();
    expect(sentenceFrom("灯火。", 3)).toBeNull();
    expect(sentenceFrom("灯火。", 4)).toBeNull();
  });

  it.each([
    undefined,
    {},
    { Segmenter: undefined },
    { Segmenter: 42 },
    {
      Segmenter: class {
        constructor() {
          throw new RangeError("Unsupported granularity");
        }
      },
    },
  ])("returns null when Intl lacks a usable Segmenter (%o)", async (intl) => {
    vi.resetModules();
    vi.stubGlobal("Intl", intl);
    try {
      const reader = await import("../apps/client/src/reader/last-sentence");
      expect(reader.sentenceFrom("灯火照亮小路。", 0)).toBeNull();
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("returns null on a segmentation failure and retries on the next call", () => {
    const spy = vi.spyOn(Intl.Segmenter.prototype, "segment").mockImplementationOnce(() => {
      throw new Error("Segmentation failed");
    });
    try {
      expect(sentenceFrom("灯火照亮小路。", 0)).toBeNull();
      expect(sentenceFrom("灯火照亮小路。", 0)).toEqual({ start: 0, end: 7 });
    } finally {
      spy.mockRestore();
    }
  });
});

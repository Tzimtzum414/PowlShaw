import { describe, expect, it } from "vitest";
import {
  MOBILE_EXCERPT,
  balanceCjkLines,
  mobileExcerptGeometry,
  mobileExcerptLines,
  mobileExcerptTypography,
  mobileQuoteMetrics,
  mobileQuoteRowLimit,
} from "../apps/mobile/src/stats/excerpt-layout.ts";

describe("mobile excerpt typography", () => {
  it("previews the same bounded lines and trailing ellipsis that the PNG paints", () => {
    const ctx = {
      font: "",
      measureText: (text: string) => ({ width: Array.from(text).length * 15 }),
    };
    const quote = "书".repeat(700);
    for (const columns of ["auto", "single", "double"] as const) {
      const layout = mobileExcerptLines(ctx, { quote, columns, note: "批注".repeat(120) });
      const lines = [...layout.left, ...layout.right];
      expect(lines.join("")).toMatch(/^书+…$/);
      expect(lines.length).toBe(
        mobileQuoteRowLimit(layout.leading, layout.noteLines.length) * layout.columns,
      );
      expect(layout.noteLines.at(-1)).toMatch(/…$/);
    }
    expect(mobileExcerptLines(ctx, { quote: "短句" }).left).toEqual(["短句"]);
  });
  it("applies every size and leading threshold before column scaling", () => {
    const boundaries = [
      [60, 21, 1.78],
      [61, 19, 1.78],
      [90, 19, 1.78],
      [91, 19, 1.84],
      [130, 19, 1.84],
      [131, 17.5, 1.84],
      [240, 17.5, 1.84],
      [241, 16.5, 1.88],
      [420, 16.5, 1.88],
      [421, 15.5, 1.88],
    ] as const;
    for (const [count, size, ratio] of boundaries) {
      const metrics = mobileExcerptTypography(count, "single");
      expect(metrics.fontSize).toBe(size);
      expect(metrics.leading).toBeCloseTo(size * ratio);
    }
  });

  it("counts code points and switches auto at 220", () => {
    expect(mobileQuoteMetrics("  " + "𠀀".repeat(219) + "\n").columns).toBe(1);
    expect(mobileQuoteMetrics("𠀀".repeat(220))).toEqual(mobileExcerptTypography(220, "double"));
  });

  it("honors both explicit overrides and scales double-column leading", () => {
    expect(mobileExcerptTypography(500, "single").columns).toBe(1);
    const metrics = mobileExcerptTypography(40, "double");
    expect(metrics.columns).toBe(2);
    expect(metrics.fontSize).toBeCloseTo(21 * 0.96);
    expect(metrics.leading).toBeCloseTo(21 * 0.96 * 1.78);
  });

  it("uses the single-column font when a requested double fits one measured line", () => {
    const quote = "甲乙丙";
    const atLimit = mobileQuoteMetrics(quote, "double", (text, font) => {
      expect(text).toBe(quote);
      expect(font).toBe('400 20.16px "Newsreader", "Source Han Serif SC", "Noto Serif SC", serif');
      return 220;
    });
    expect(atLimit).toEqual(mobileExcerptTypography(3, "single"));
    expect(mobileQuoteMetrics(quote, "double", () => 220.1).columns).toBe(2);
    expect(mobileQuoteMetrics("甲\n乙", "double", () => 42).columns).toBe(2);
  });
});

describe("mobile excerpt columns", () => {
  const ctx = {
    font: "",
    measureText: (text: string) => ({ width: Array.from(text).length * 20 }),
  };
  const split = (quote: string) => mobileExcerptLines(ctx, { quote, columns: "double" });
  it("prefers a paragraph boundary and discards only the spacer at the split", () => {
    for (const separator of ["\n", "\n\n"]) {
      const card = split("甲".repeat(44) + separator + "乙".repeat(22));
      expect(card.left.join("")).toBe("甲".repeat(44));
      expect(card.right.join("")).toBe("乙".repeat(22));
      expect(card.left.length).toBe(4);
      expect(card.right.length).toBe(2);
    }
  });
  it("does not charge a blank at the column break against the last visible verse", () => {
    const stanza = (char: string) => Array(18).fill(char).join("\n");
    const quote = stanza("甲") + "\n\n" + stanza("乙");
    const card = split(quote);
    expect(mobileQuoteRowLimit(card.leading, 0)).toBe(18);
    expect(card.left).toEqual(Array(18).fill("甲"));
    expect(card.right).toEqual(Array(18).fill("乙"));
    expect(card.truncated).toBe(false);
    const overflow = split(quote + "\n丙");
    expect(overflow.right).toHaveLength(18);
    expect(overflow.right.at(-1)).toBe("乙…");
    expect(overflow.truncated).toBe(true);
  });

  it("balances long prose, handles short quotes and respects the taller column budget", () => {
    expect(split("").right).toEqual([]);
    expect(split("短句").right).toEqual([]);
    const long = split("文".repeat(110));
    expect([long.left.length, long.right.length]).toEqual([5, 5]);
    for (let n = 1; n <= 45; n++) {
      const card = split("甲\n".repeat(n) + "\n" + "乙\n".repeat(45 - n));
      expect(Math.max(card.left.length, card.right.length)).toBeLessThanOrEqual(
        mobileQuoteRowLimit(card.leading, 0),
      );
      expect(card.right[0]).not.toBe("");
      expect(card.left.at(-1)).not.toBe("");
    }
  });
});

describe("mobile excerpt wrapping", () => {
  const ctx = { measureText: (s: string) => ({ width: Array.from(s).length * 10 }) };
  const wrap = (text: string, limit = 4) => balanceCjkLines(ctx, text, 40, limit);

  it("keeps closing and opening marks off the wrong edge", () => {
    expect(wrap("甲乙丙丁，戊")).toEqual(["甲乙丙", "丁，戊"]);
    expect(wrap("甲乙丙《丁》")).toEqual(["甲乙丙", "《丁》"]);
    expect(wrap("甲乙丙丁 ，戊")).toEqual(["甲乙丙", "丁 ，戊"]);
    expect(balanceCjkLines(ctx, "甲乙丙《 丁》", 50)).toEqual(["甲乙丙", "《 丁》"]);
  });

  it("keeps contractions intact and fits punctuation around full-width Latin runs", () => {
    expect(balanceCjkLines(ctx, "甲乙don't", 50)).toEqual(["甲乙", "don't"]);
    expect(wrap("ABCD，甲")).toEqual(["ABC", "D，甲"]);
    expect(wrap("ABCD ，甲")).toEqual(["ABC", "D ，甲"]);
    expect(wrap("ABC。”")).toEqual(["AB", "C。”"]);
    expect(wrap("《ABCD》")).toEqual(["《ABC", "D》"]);
  });

  it("breaks oversized Latin tokens and leaves short words intact", () => {
    expect(wrap("ABCDEFGHIJ")).toEqual(["ABCD", "EFGH", "IJ"]);
    expect(wrap("甲乙 ABC")).toEqual(["甲乙", "ABC"]);
    expect(wrap("ABCD戊")).toEqual(["ABCD", "戊"]);
  });

  it("preserves paragraphs and pulls back a whole Han glyph before a widow", () => {
    expect(wrap("甲乙丙𠀀戊\r\n\r\n甲乙丙丁戊》", 5)).toEqual([
      "甲乙丙",
      "𠀀戊",
      "",
      "甲乙丙",
      "丁戊》",
    ]);
    expect(wrap("甲乙丙丁\n戊")).toEqual(["甲乙丙丁", "戊"]);
    expect(wrap("甲乙丙，戊")).toEqual(["甲乙丙，", "戊"]);
  });

  it("fits an ellipsis on the last visible row, including before a spacer", () => {
    expect(wrap("ABCDEFGHIJ", 2)).toEqual(["ABCD", "EFG…"]);
    expect(wrap("甲乙\n\n丙丁", 2)).toEqual(["甲乙…"]);
    expect(wrap("甲", 0)).toEqual([]);
    expect(wrap(" \n ")).toEqual([]);
  });
});

describe("mobile excerpt canvas", () => {
  it("fits two 220px columns in the 560px logical sheet at 2x", () => {
    const { margin, gap, contentWidth, columnWidth, width, scale } = MOBILE_EXCERPT;
    expect([margin, gap, contentWidth, columnWidth]).toEqual([48, 24, 464, 220]);
    expect(2 * margin + 2 * columnWidth + gap).toBe(width);
    expect([width, width * scale]).toEqual([560, 1120]);
  });

  it("keeps body, notes and footer apart within the WebView pixel budget", () => {
    expect(mobileExcerptGeometry(1, 37.38, 0).logicalH).toBe(300);
    for (const count of [1, 220, 421]) {
      const { leading } = mobileExcerptTypography(count);
      for (const notes of [0, 1, 6]) {
        const rows = mobileQuoteRowLimit(leading, notes);
        const { quoteBottom, noteTop, noteHeight, footerY, logicalH } = mobileExcerptGeometry(
          rows,
          leading,
          notes,
        );
        expect(quoteBottom).toBeCloseTo(44 + leading * rows);
        expect(noteTop - quoteBottom).toBeCloseTo(18);
        expect(noteHeight).toBe(notes * 22);
        const bottom = notes ? noteTop + noteHeight : quoteBottom;
        expect(logicalH).toBe(Math.ceil(bottom + 54));
        expect(footerY).toBe(logicalH - 36);
        expect(footerY - bottom).toBeGreaterThanOrEqual(18);
        expect(logicalH * 560 * 4).toBeLessThanOrEqual(1080 * 1440);
      }
    }
  });
});

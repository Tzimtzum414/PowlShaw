import { assert, test, vi } from "vitest";
import {
  BOOKPLATE_REFLECTION_MAX_CHARS,
  SHARE_CARD_PALETTES,
  clampBookplateReflection,
  drawBookplateB1,
  drawExcerptCardE1,
  drawPhysicalBookCover,
  excerptDate,
  excerptMetadata,
  formatBookplateDuration,
  formatExcerptChapter,
  normalizeExcerptAuthor,
  readExcerptPreferences,
  resolveExcerptBrandLabel,
  wrapKinsokuLines,
} from "@powlshaw/reader-core";

test("legacy preferences, author filtering, calendar and chapter labels", () => {
  assert.equal(readExcerptPreferences('{"includeReader":true}').includeCover, false);
  assert.equal(readExcerptPreferences('{"includeCover":true}').includeCover, true);
  for (const value of [
    "佚名",
    "匿名",
    "无名氏",
    "未知作者",
    "未知",
    "UNKNOWN",
    " Unknown   author ",
    "ANONYMOUS",
    "N/A",
    "null",
    "undefined",
    "-",
  ]) {
    assert.equal(normalizeExcerptAuthor(value), "");
  }
  assert.equal(normalizeExcerptAuthor(" 佚名氏 "), "佚名氏");
  assert.equal(excerptDate(new Date(2026, 1, 3)), "2026-02-03");
  for (const dateLabel of ["2026.02.03", "2026/2/3"]) {
    assert.deepEqual(
      excerptMetadata({
        sourceTitle: "书",
        sourceAuthor: "佚名",
        chapterTitle: "序",
        chapterNumber: 5,
        includeChapter: true,
        dateLabel,
      }),
      { source: "《书》", chapter: "第 5 章 · 序", signature: "2026-02-03" },
    );
  }
  for (const chapter of ["第1章", "第 5 章 · 序", "第十二章 初见"])
    assert.equal(formatExcerptChapter(chapter, 5), chapter);
});

test("source opt-out and bookplate imprint", () => {
  const tags = {
    coreading: "共读",
    library_work: "文库",
    salon: "展厅",
    essay: "随笔",
    past: "时光机",
  } as const;
  for (const kind of Object.keys(tags) as (keyof typeof tags)[]) {
    const tag = tags[kind];
    assert.equal(resolveExcerptBrandLabel({ kind }), "POWLSHAW · " + tag);
    assert.equal(resolveExcerptBrandLabel({ kind, includeSource: false }), "POWLSHAW");
  }
  assert.equal(
    resolveExcerptBrandLabel({ kind: "coreading", isBookplate: true }),
    "POWLSHAW · 共读",
  );
  assert.equal(
    resolveExcerptBrandLabel({ kind: "local", isBookplate: true }),
    "POWLSHAW · EX LIBRIS",
  );
  assert.equal(resolveExcerptBrandLabel({ explicitBrandLabel: "  ABC  " }), "ABC");
});

test("all four papers meet WCAG on both the sheet and the note", () => {
  function luminance(hex: string) {
    const rgb = hex
      .slice(1)
      .match(/../g)!
      .map((v) => parseInt(v, 16) / 255);
    return (
      0.05 +
      rgb.reduce(
        (sum, x, i) =>
          sum +
          [0.2126, 0.7152, 0.0722][i]! * (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4),
        0,
      )
    );
  }
  for (const p of Object.values(SHARE_CARD_PALETTES))
    for (const bg of [p.cardBg, p.noteBg]) {
      for (const key of [
        "inkPrimary",
        "inkSecondary",
        "inkMuted",
        "accentInk",
        "accent",
      ] as const) {
        const ratio = luminance(p[key]) / luminance(bg);
        assert.ok(
          Math.max(ratio, 1 / ratio) >= (key === "accent" ? 3 : 4.5),
          p.label + " " + key + " " + bg,
        );
      }
    }
});

test("kinsoku, whole Latin tokens, widow pullback, indent and overflow", () => {
  const measure = (s: string) => Array.from(s).length;
  for (const [text, width, last] of [
    ["甲乙2026。", 6, "2026。"],
    ["甲乙ABCD。", 6, "ABCD。"],
    ["甲乙丙。”", 4, "丙。”"],
    ["甲乙《“好", 4, "《“好"],
    ["甲乙丙真相》", 5, "真相》"],
  ] as const) {
    const lines = wrapKinsokuLines(measure, text, width);
    assert.ok(lines.at(-1)!.text.endsWith(last));
    assert.equal(lines.map((l) => l.text).join(""), text);
  }
  const lines = wrapKinsokuLines(measure, "甲乙丙𠀀戊\n\n甲乙丙丁戊", 5, { firstLineIndentPx: 1 });
  assert.deepEqual(
    lines.map((l) => [l.text, l.indentPx]),
    [
      ["甲乙丙", 1],
      ["𠀀戊", 0],
      ["", 0],
      ["甲乙丙", 1],
      ["丁戊", 0],
    ],
  );
  for (const raw of [
    "《" + "LongTitle".repeat(20) + "》",
    "序" + "https://abc.example.org/".repeat(20),
  ]) {
    const wrapped = wrapKinsokuLines(measure, raw, 20, { firstLineIndentPx: 3 });
    assert.notEqual(wrapped[0]!.text, "《");
    assert.ok(wrapped.every((l) => measure(l.text) + l.indentPx <= 20));
    assert.equal(wrapped.map((l) => l.text).join(""), raw);
  }
});

test("bounded lines preserve clusters and keep punctuation with its word", () => {
  const measure = (text: string) => Array.from(text).length;
  const wrap = (text: string, width: number, maxLines?: number) =>
    wrapKinsokuLines(measure, text, width, maxLines ? { maxLines } : {}).map((row) => row.text);
  assert.deepEqual(wrap("甲乙丙丁 ，戊", 4), ["甲乙丙", "丁 ，戊"]);
  assert.deepEqual(wrap("ABC。”", 4), ["AB", "C。”"]);
  assert.deepEqual(wrap("ABCe\u0301FG", 4), ["ABC", "e\u0301FG"]);
  assert.deepEqual(wrap("甲乙《书名》", 4, 1), ["甲乙…"]);
  assert.deepEqual(wrap("甲乙\n\n后记", 4, 2), ["甲乙…"]);
  assert.deepEqual(wrap("甲乙…", 4, 1), ["甲乙…"]);
  assert.deepEqual(wrap("甲…\n乙", 4, 1), ["甲…"]);
  assert.deepEqual(wrap("甲……\n乙", 4, 1), ["甲……"]);
});

test("E1 relaxes first-line indent only when it would strand punctuation", () => {
  const measure = (text: string) => Array.from(text).length;
  for (const text of ["《ABC》新", "ABC。下", "《书》，再"]) {
    const rows = wrapKinsokuLines(measure, text, 5, { firstLineIndentPx: 2 });
    assert.equal(rows[0]!.indentPx, 0);
    assert.equal(rows.map((row) => row.text).join(""), text);
    assert.ok(rows.every((row) => !/^[。，》]|《$/u.test(row.text)));
    assert.ok(rows.every((row) => measure(row.text) + row.indentPx <= 5));
  }
  const normal = wrapKinsokuLines(measure, "序《ABC》", 5, { firstLineIndentPx: 2 });
  assert.deepEqual(
    normal.map((row) => [row.text, row.indentPx]),
    [
      ["序", 2],
      ["《ABC》", 0],
    ],
  );
});

function recorder(glyphWidth?: (font: string) => number) {
  const labels: { text: string; x: number; y: number; font: string }[] = [];
  const images: [CanvasImageSource, number, number, number, number][] = [];
  const rects: { x: number; y: number; width: number; height: number; color: string }[] = [];
  const ctx = new Proxy(
    {
      font: "",
      fillStyle: "",
      measureText(s: string) {
        return { width: Array.from(s).length * (glyphWidth?.(this.font) ?? 25) };
      },
      fillText(...args: [string, number, number, number?]) {
        assert.equal(args.length, 3);
        labels.push({ text: args[0], x: args[1], y: args[2], font: this.font });
      },
      fillRect(x: number, y: number, width: number, height: number) {
        rects.push({ x, y, width, height, color: this.fillStyle });
      },
      drawImage(...args: (typeof images)[number]) {
        images.push(args);
      },
      getTransform: () => ({ a: 1 }),
      createLinearGradient: () => ({ addColorStop: () => undefined }),
    },
    { get: (obj, key) => Reflect.get(obj, key) ?? (() => undefined) },
  ) as unknown as CanvasRenderingContext2D;
  const canvas = { getContext: () => ctx } as unknown as HTMLCanvasElement;
  return { canvas, ctx, labels, images, rects };
}

test("E1 shares a single note background, keeps separate signatures and collapses absent covers", () => {
  const { canvas, labels, rects } = recorder();
  drawExcerptCardE1(
    canvas,
    {
      quoteText: "引文",
      sourceTitle: "书",
      showCover: true,
      kind: "coreading",
      entries: [
        { text: "同读批注", attribution: "甲" },
        { text: "我的想法", attribution: "乙" },
      ],
      readerDisplayName: "乙",
      includeReader: true,
      dateLabel: "2026/2/1",
    },
    { readingFont: "QuoteOnly" },
  );
  const text = labels.map((l) => l.text);
  assert.deepEqual(
    text.filter((t) => t.startsWith("——")),
    ["—— 甲", "—— 乙"],
  );
  assert.ok(!text.includes("乙") && text.includes("2026-02-01"));
  assert.equal(labels.find((l) => l.text === "《书》")?.x, 68);
  assert.deepEqual(
    labels.filter((l) => l.font.includes("QuoteOnly")).map((l) => l.text),
    ["引文"],
  );
  assert.equal(rects.filter((r) => r.width === 5).length, 1);
});

test("E1 scales single-column type and leading at each code point threshold", () => {
  for (const [n, size, ratio] of [
    [90, 52, 1.78],
    [91, 48, 1.78],
    [140, 48, 1.78],
    [141, 48, 1.82],
    [180, 48, 1.82],
    [181, 44, 1.82],
    [340, 44, 1.82],
    [341, 40, 1.82],
    [420, 40, 1.82],
    [421, 40, 1.88],
    [620, 40, 1.88],
    [621, 37, 1.88],
    [1000, 37, 1.88],
    [1001, 34, 1.88],
  ] as const) {
    for (const readingFontOpticalScale of [1, 1.1]) {
      const { canvas, labels } = recorder();
      const card = drawExcerptCardE1(
        canvas,
        { quoteText: "𠀀".repeat(n), sourceTitle: "书", columns: "single" },
        { readingFontOpticalScale },
      );
      const expected = size * readingFontOpticalScale;
      assert.equal(card.columns, 1);
      assert.equal(card.fontSize, expected);
      assert.equal(card.leading, expected * ratio);
      assert.equal(labels[1]!.y, 102 + card.leading + card.leading / 2);
      assert.equal(labels[0]!.font, `400 ${expected}px "Noto Serif SC", "Songti SC", serif`);
    }
  }
});

test("E1 auto requires both 420 code points and 14 full-width rows", () => {
  // At 25px per glyph, each of these paragraphs fits one full-width row.
  const line = "甲".repeat(31) + "\n";
  const threshold = line.repeat(13) + "春夏秋冬";
  const thirteenRows = line.repeat(12) + "乙".repeat(36);
  for (const quoteText of ["短句", "乙".repeat(250), threshold.slice(0, -1), thirteenRows]) {
    const { canvas, rects } = recorder();
    assert.equal(drawExcerptCardE1(canvas, { quoteText, sourceTitle: "书" }).columns, 1);
    assert.ok(!rects.some((r) => r.width === 2));
  }
  // Two em of indent pushes the 36-glyph paragraph onto a fourteenth row.
  const indented = drawExcerptCardE1(recorder().canvas, {
    quoteText: thirteenRows,
    sourceTitle: "书",
    firstLineIndent: true,
  });
  assert.equal(indented.columns, 2);
  const { canvas, labels, rects } = recorder();
  const card = drawExcerptCardE1(
    canvas,
    { quoteText: threshold, sourceTitle: "书", columns: "auto" },
    { readingFont: "QuoteOnly" },
  );
  assert.equal(card.columns, 2);
  assert.equal(card.fontSize, 40 * 0.94);
  assert.equal(card.leading, card.fontSize * 1.82);
  const rows = labels.filter((l) => l.font.endsWith("QuoteOnly"));
  const left = rows.filter((l) => l.x === 68);
  const right = rows.filter((l) => l.x === 568);
  assert.equal(left[0]!.y, 102 + card.leading / 2);
  assert.equal(right[0]!.y, left[0]!.y);
  assert.equal([...left, ...right].map((l) => l.text).join(""), threshold.replaceAll("\n", ""));
  const bottom = Math.max(left.at(-1)!.y, right.at(-1)!.y) + card.leading / 2;
  assert.ok(Math.abs(left.at(-1)!.y - right.at(-1)!.y) <= card.leading + 1e-6);
  const rule = rects.find((r) => r.width === 2)!;
  assert.equal(rule.color, SHARE_CARD_PALETTES.washi.borderHair);
  assert.equal(rule.x, 539);
  assert.equal(rule.y, 96);
  assert.closeTo(rule.y + rule.height, bottom + 12, 1e-6);
});

test("E1 honors column overrides and restores full-size text for a one-row double", () => {
  for (const [quoteText, columns, count, size] of [
    ["甲".repeat(800), "single", 1, 37],
    ["甲".repeat(20), "double", 2, 52 * 0.94],
    ["甲乙\n丙丁", "double", 2, 52 * 0.94],
    ["短句", "double", 1, 52],
    ["", "double", 1, 52],
  ] as const) {
    const { canvas, labels, rects } = recorder();
    const card = drawExcerptCardE1(canvas, { quoteText, sourceTitle: "书", columns });
    assert.equal(card.columns, count);
    assert.equal(card.fontSize, size);
    assert.equal(rects.filter((r) => r.width === 2).length, count - 1);
    if (quoteText) assert.ok(labels[0]!.font.startsWith("400 " + size + "px "));
  }
});

test("E1 prefers a nearby paragraph break and balances distant breaks in either order", () => {
  for (const [before, after, expectedLeft] of [
    [4, 2, 4],
    [2, 4, 2],
    [14, 18, 14],
    [18, 14, 18],
    [6, 1, 4],
    [1, 6, 3],
  ] as const) {
    const { canvas, labels, rects } = recorder();
    const quoteText = "甲\n".repeat(before) + "\n" + "乙\n".repeat(after);
    const card = drawExcerptCardE1(
      canvas,
      { quoteText, sourceTitle: "书", columns: "double" },
      { readingFont: "QuoteOnly" },
    );
    const rows = labels.filter((l) => l.font.endsWith("QuoteOnly"));
    assert.equal(rows.filter((l) => l.x === 68).length, expectedLeft);
    assert.equal(rows[expectedLeft]!.x, 568);
    assert.equal(rows[expectedLeft]!.y, rows[0]!.y);
    const bottom = Math.max(rows[expectedLeft - 1]!.y, rows.at(-1)!.y) + card.leading / 2;
    const rule = rects.find((r) => r.width === 2)!;
    assert.closeTo(rule.y + rule.height, bottom + 12, 1e-6);
    if (before + after === 7) {
      const difference = Math.abs(rows[expectedLeft - 1]!.y - rows.at(-1)!.y);
      assert.closeTo(difference, card.leading * 0.45, 1e-6);
    }
  }
});

test("E1 avoids a nearly empty column at a short quote's paragraph break", () => {
  for (const [before, after] of [
    [1, 5],
    [5, 1],
    [2, 6],
    [6, 2],
  ] as const) {
    const { canvas, labels } = recorder();
    const quoteText = "甲\n".repeat(before) + "\n" + "乙\n".repeat(after);
    const card = drawExcerptCardE1(
      canvas,
      { quoteText, sourceTitle: "书", columns: "double" },
      { readingFont: "QuoteOnly" },
    );
    const rows = labels.filter((l) => l.font.endsWith("QuoteOnly"));
    const left = rows.filter((l) => l.x === 68);
    const right = rows.filter((l) => l.x === 568);
    assert.equal(card.columns, 2);
    assert.equal(left.length, (before + after) / 2);
    assert.equal(right.length, left.length);
    assert.equal(rows.map((l) => l.text).join(""), quoteText.replaceAll("\n", ""));
    assert.equal(left[0]!.y, right[0]!.y);
    assert.closeTo(Math.abs(left.at(-1)!.y - right.at(-1)!.y), 0.55 * card.leading, 1e-6);
  }
});

test("E1 remeasures double columns with optical scale, paragraph indents and kinsoku", () => {
  const pixels = (font: string) => parseFloat(font.split(" ")[1]!);
  const { canvas, labels } = recorder(pixels);
  const paragraphs = ["甲一二三四《" + "Latin".repeat(20) + "》", "乙一二三四五。丙丁"];
  const card = drawExcerptCardE1(
    canvas,
    {
      quoteText: paragraphs.join("\n\n"),
      sourceTitle: "书",
      columns: "double",
      firstLineIndent: true,
    },
    { readingFont: "QuoteOnly", readingFontOpticalScale: 1.1 },
  );
  assert.equal(card.columns, 2);
  assert.equal(card.fontSize, 48 * 0.94 * 1.1);
  const rows = labels.filter((l) => l.font.endsWith("QuoteOnly"));
  assert.equal(rows.map((l) => l.text).join(""), paragraphs.join(""));
  assert.ok(rows.some((l) => l.x === 568));
  for (const { text, x, font } of rows) {
    const origin = x < 568 ? 68 : 568;
    const indent = /^[甲乙]/u.test(text) ? 2 * card.fontSize : 0;
    assert.equal(x, origin + indent);
    assert.equal(pixels(font), card.fontSize);
    assert.ok(indent + Array.from(text).length * pixels(font) <= 444);
    assert.ok(!/^[。》]|《$/u.test(text));
  }
});

test("E1 trims the column spacer and budgets notes, signatures, dividers and footer", () => {
  const { canvas, labels, rects } = recorder();
  const card = drawExcerptCardE1(canvas, {
    quoteText: "春\n夏\n\n秋\n冬",
    columns: "double",
    entries: [{ text: "批注\n续行", attribution: "甲" }, { text: "想法" }],
    sourceTitle: "书",
    chapterTitle: "小节",
    publicUrlLabel: "链接",
  });
  const label = (text: string) => labels.find((l) => l.text === text)!;
  assert.equal(card.columns, 2);
  assert.equal(label("春").x, 68);
  assert.equal(label("秋").x, 568);
  assert.equal(label("春").y, label("秋").y);
  assert.equal(label("夏").y, label("冬").y);
  const end = 102 + 2 * card.leading;
  const top = Math.ceil(end) + 40;
  const noteHeight = 26 + 2 * 58 + 44 + 40 + 58 + 24;
  const divider = top + noteHeight + 46;
  const palette = SHARE_CARD_PALETTES.washi;
  const background = rects.find((r) => r.color === palette.noteBg)!;
  assert.deepEqual(background, {
    x: 68,
    y: top,
    width: 944,
    height: noteHeight,
    color: palette.noteBg,
  });
  assert.ok(rects.some((r) => r.width === 5 && r.y === top && r.height === noteHeight));
  const rule = rects.find((r) => r.width === 2)!;
  assert.closeTo(rule.y + rule.height, end + 12, 1e-6);
  assert.ok(rule.y + rule.height < top);
  assert.ok(label("批注").font.startsWith("400 34px "));
  assert.equal(label("批注").y, top + 26 + 29);
  assert.equal(label("续行").y, label("批注").y + 58);
  const signature = label("—— 甲");
  assert.ok(signature.font.startsWith("500 26px "));
  assert.equal(signature.x, 982);
  assert.equal(signature.y, top + 26 + 116 + 22);
  const separator = rects.find((r) => r.width === 884 && r.height === 2)!;
  assert.equal(separator.y, signature.y + 22 + 20);
  assert.equal(label("想法").y, separator.y + 20 + 29);
  assert.equal(label("想法").y + 29 + 24, top + noteHeight);
  assert.ok(rects.some((r) => r.width === 944 && r.height === 2 && r.y === divider));
  const footer = divider + 36;
  assert.equal(label("《书》").y, footer + 25);
  assert.equal(label("链接").y, footer + 50 + 42 + 19);
  const imprint = divider + 50 + 42 + 38 + 72 + 18;
  assert.equal(labels.at(-1)!.y, imprint);
  assert.equal(card.logicalHeight, imprint + 64 + 24);
});

test("E1 keeps the last row of tall cards within the physical canvas budget", () => {
  for (const columns of ["single", "auto"] as const) {
    const { canvas, labels } = recorder();
    const card = drawExcerptCardE1(canvas, {
      quoteText: "行\n".repeat(740) + "末",
      sourceTitle: "书",
      columns,
    });
    assert.equal(card.columns, columns === "auto" ? 2 : 1);
    assert.ok(canvas.height <= 12_000 && canvas.width * canvas.height <= 14_000_000);
    const last = labels.find((l) => l.text === "末")!;
    assert.equal(last.x, columns === "auto" ? 568 : 68);
    assert.ok((last.y + card.leading / 2) * card.scale <= canvas.height);
  }
});

test("E1 cover opt-in, hidden sources and public links", () => {
  for (const [includeSource, showCover] of [
    [true, true],
    [true, false],
    [false, true],
  ] as const) {
    const { canvas, images, labels } = recorder();
    const publicUrlLabel = "https://example.org/work";
    drawExcerptCardE1(canvas, {
      quoteText: "文",
      sourceTitle: "书",
      publicUrlLabel,
      coverImage: { width: 200, height: 300 } as ImageBitmap,
      includeSource,
      showCover,
    });
    assert.equal(images.length, Number(includeSource && showCover));
    assert.equal(
      labels.some((l) => l.text === publicUrlLabel),
      includeSource,
    );
    assert.equal(
      labels.find((l) => l.text === "《书》")?.x,
      includeSource ? (showCover ? 180 : 68) : undefined,
    );
  }
});

test("cover contain and cover fits preserve aspect ratio", () => {
  for (const [width, height] of [
    [600, 900],
    [500, 500],
    [1000, 400],
    [120, 1000],
  ] as const) {
    const { ctx, images } = recorder();
    drawPhysicalBookCover(
      ctx,
      { x: 0, y: 0, width: 400, height: 600 },
      { title: "书", coverImage: { width, height } as ImageBitmap },
    );
    const [, x, y, w, h] = images[0]!;
    assert.ok(Math.abs(w / h - width / height) < 1e-6);
    if (width === 600) assert.deepEqual([w, h], [400, 600]);
    else assert.ok(x > 0 && y > 0 && x + w < 400 && y + h < 600);
  }
});

test("B1 duration, reflection, optional ledger and anonymous author", (t) => {
  vi.stubGlobal("Path2D", class {});
  t.onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  assert.equal(formatBookplateDuration(31320), "8小时42分");
  assert.equal(formatBookplateDuration(0), "");
  assert.equal(
    Array.from(clampBookplateReflection("𠀀".repeat(91)).text).length,
    BOOKPLATE_REFLECTION_MAX_CHARS,
  );
  const { canvas, labels } = recorder();
  drawBookplateB1(canvas, {
    title: "书",
    author: "佚名",
    finished: true,
    reflection: "所思",
    kind: "coreading",
    dateLabel: "2026.12.01",
    includeDate: true,
    durationSeconds: 31320,
    includeDuration: true,
    readerDisplayName: "甲",
    includeReader: true,
  });
  assert.deepEqual([canvas.width, canvas.height], [1080, 1440]);
  const text = labels.map((l) => l.text);
  assert.ok(!text.includes("佚名"));
  for (const expected of ["完读纪念", "8小时42分 · 甲", "2026-12-01", "共读"])
    assert.ok(text.includes(expected), expected);
});

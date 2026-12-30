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

function recorder() {
  const labels: { text: string; x: number; y: number; font: string }[] = [];
  const images: [CanvasImageSource, number, number, number, number][] = [];
  const rects: number[][] = [];
  const ctx = new Proxy(
    {
      font: "",
      measureText: (s: string) => ({ width: Array.from(s).length * 25 }),
      fillText(...args: [string, number, number, number?]) {
        assert.equal(args.length, 3);
        labels.push({ text: args[0], x: args[1], y: args[2], font: this.font });
      },
      fillRect(...args: number[]) {
        rects.push(args);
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
  assert.equal(rects.filter((r) => r[2] === 5).length, 1);
  const tall = recorder();
  drawExcerptCardE1(tall.canvas, { quoteText: "行\n".repeat(740) + "末", sourceTitle: "书" });
  assert.ok(tall.canvas.height <= 12000 && tall.canvas.width * tall.canvas.height <= 14000000);
  assert.ok(tall.labels.some((l) => l.text === "末"));
});

test("E1 optical size thresholds, cover opt-in, hidden sources and public links", () => {
  for (const [n, size] of [
    [120, 50],
    [121, 46],
    [241, 42],
    [501, 38],
    [901, 36],
  ] as const) {
    const { canvas, labels } = recorder();
    drawExcerptCardE1(
      canvas,
      { quoteText: "字".repeat(n), sourceTitle: "书" },
      { readingFontOpticalScale: 1.1 },
    );
    assert.equal(
      labels[0]!.font,
      "400 " + size * 1.1 + "px " + '"Noto Serif SC", "Songti SC", serif',
    );
  }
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

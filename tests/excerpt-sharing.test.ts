import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clampExcerptQuote,
  excerptCanvasScale,
  excerptMetadata,
  readExcerptPreferences,
  excerptDisplayName,
  excerptDefaults,
  excerptAnnotation,
  safeExcerptText,
} from "@powlshaw/reader-core";
import {
  EXCERPT_CARD_PALETTES,
  drawExcerptCardSync,
  ensureExcerptFontsReady,
  type ExcerptCardInput,
} from "../apps/web/src/lib/ui/excerpt-card-export";
import { resolveReadingFontStack } from "../apps/web/src/lib/ui/reading-fonts";
import {
  selectionAnnotation,
  extractCleanTextFromRange,
} from "../apps/web/src/lib/ui/bubble-anchors";
import { publicReaderName } from "../apps/client/src/reader/ReaderDisplayName";
import { readSelection, readerExcerptProps } from "../apps/client/src/reader/ReaderSelection";
import {
  loadExcerptFont,
  validateExcerptSource,
} from "../apps/client/src/reader/ExcerptAndLightbox";
import type { UserSession } from "../apps/client/src/ports/types";
vi.mock("@/components/primitives", () => ({}));
vi.mock("@/ports/client-port", () => ({}));
vi.mock("@/lib/v3-tokens", () => import("../apps/client/src/lib/v3-tokens"));
vi.mock("@/reader/mark-ranges", () => import("../apps/client/src/reader/mark-ranges"));

afterEach(() => vi.unstubAllGlobals());

describe("reader excerpt selection and saved quotes", () => {
  const chapter = {
    key: "ch",
    index: 0,
    title: "第一章",
    html: "",
    wordCount: 7,
    paragraphs: [
      { index: 0, id: "p0", text: "好。" },
      { index: 1, id: "p1", text: "走吧。" },
      { index: 2, id: "p2", text: "秘密", hasHeimu: true },
    ],
  };
  const target = {
    chapterKey: "ch",
    paragraphIndex: 0,
    startUtf16: 0,
    endUtf16: 2,
    exact: "好。",
    mark: null,
    revealed: false,
  };
  function preview(
    selection: Parameters<typeof readerExcerptProps>[1],
    book: Record<string, unknown> = {},
    marks: unknown[] = [],
  ) {
    const result = readerExcerptProps(
      {
        book: { origin: "local", id: "book", bindingStatus: "missing", ...book },
        chapters: [chapter],
        isLoggedIn: false,
        marks,
      } as unknown as Parameters<typeof readerExcerptProps>[0],
      selection,
    );
    return { ...result, error: validateExcerptSource({ ...result.source, quote: result.quote }) };
  }
  it("accepts rendered local text and downloaded co-reading text without a login", () => {
    for (const bindingStatus of ["missing", "unbound", "ready"]) {
      expect(preview(target, { bindingStatus }).error).toBeNull();
    }
    const downloaded = { origin: "coreading", offlineReady: true, coReadingScope: "reader" };
    expect(preview(target, downloaded)).toMatchObject({
      error: null,
      source: { bookScope: "reader" },
    });
    expect(preview(target, { ...downloaded, coReadingTakenDown: true }).error).not.toBeNull();
  });
  it.each(["第一章", "第一章\n好。\n走吧。", "好。\r\n  走吧。", "好(hǎo)①。\n走吧。"])(
    "preserves browser text independently of offsets: %s",
    (exact) => {
      expect(preview({ ...target, exact })).toMatchObject({ error: null, quote: exact });
    },
  );
  it("retains a detached quote without silently including a personal note", () => {
    const mark = { id: "old", partition: "personal" as const };
    const saved = {
      ...mark,
      bookId: "book",
      anchorState: "detached",
      exact: "旧引文",
      note: "私密",
      visibility: "private_self",
    };
    expect(preview({ ...target, mark }, {}, [saved])).toMatchObject({
      error: null,
      quote: "好。",
      privateNote: true,
      personalNote: true,
    });
    expect(preview({ ...target, mark }, {}, [{ ...saved, bookId: "other" }]).error).not.toBeNull();
  });
  it("builds fallback selections from a title and checks all touched paragraphs", () => {
    class Heading {
      closest() {
        return null;
      }
    }
    vi.stubGlobal("Element", Heading);
    const startContainer = new Heading();
    const range = {
      startContainer,
      endContainer: startContainer,
      intersectsNode: () => true,
      cloneRange: () => range,
    };
    let exact = "第一章";
    vi.stubGlobal("window", {
      getSelection: () => ({
        rangeCount: 1,
        isCollapsed: false,
        getRangeAt: () => range,
        toString: () => exact,
      }),
    });
    const touched: { dataset: { paraIndex: string } }[] = [];
    const root = {
      contains: () => true,
      querySelectorAll: (selector: string) =>
        selector === "[data-para-index]" ? touched : [startContainer],
      querySelector: () => null,
    } as unknown as HTMLElement;
    const read = () => readSelection(root, chapter, []);
    expect(read()).toMatchObject({ exact, paragraphIndex: -1, excerptOnly: true });
    touched.push({ dataset: { paraIndex: "0" } }, { dataset: { paraIndex: "1" } });
    exact += "\n好。\n走吧。";
    expect(read()?.exact).toBe(exact);
    expect(read()?.spans?.map((span) => span.paragraphIndex)).toEqual([0, 1]);
    touched.push({ dataset: { paraIndex: "2" } });
    expect(read()).toBeNull();
    expect(
      preview({ ...target, spans: [target, { ...target, paragraphIndex: 2 }], exact: "好。 秘密" })
        .error,
    ).not.toBeNull();
  });
  it("fits long dialogue in the physical canvas and clamps only after checking the whole quote", () => {
    for (const exact of ["行".repeat(1000), "𠮷".repeat(1500), "答\n".repeat(750).trim()]) {
      expect(preview({ ...target, exact }).error).toBeNull();
      expect(clampExcerptQuote(exact)).toEqual({ text: exact, limit: 1500, truncated: false });
    }
    const long = "𠮷".repeat(1501);
    expect(preview({ ...target, exact: long }).error).toBeNull();
    expect(clampExcerptQuote(long)).toEqual({
      text: "𠮷".repeat(1499) + "…",
      truncated: true,
      limit: 1500,
    });
    expect(preview({ ...target, exact: long + "[黑幕]" }).error).not.toBeNull();
    for (const height of [1500, 5400, 8800, 51000, 100000]) {
      const scale = excerptCanvasScale(1080, height);
      expect(scale).toBeGreaterThan(0);
      expect(Math.floor(height * scale)).toBeLessThanOrEqual(12000);
      expect(Math.floor(height * scale) * Math.floor(1080 * scale)).toBeLessThanOrEqual(14_000_000);
    }
  });
});

const input: ExcerptCardInput = {
  sourceTitle: "书名",
  sourceAuthor: "作者",
  chapterTitle: "第一章",
  dateLabel: "2026-12-28",
  readerDisplayName: "山雀",
  quoteText: "纸上的风",
  sourceKind: "work",
  style: "washi",
  includeNote: false,
  includeChapter: true,
  includePublicUrl: false,
};

function paint(data: ExcerptCardInput) {
  const rows: { text: string; font: string; x: number }[] = [];
  const rects: { color: string; width: number; height: number }[] = [];
  const ctx = {
    font: "",
    fillStyle: "",
    measureText: (s: string) => ({ width: s.length * 15 }),
    fillText(text: string, x: number) {
      rows.push({ text, font: this.font, x });
    },
    fillRect(_x: number, _y: number, width: number, height: number) {
      rects.push({ color: this.fillStyle, width, height });
    },
    strokeRect: vi.fn(),
    save: vi.fn(),
    scale: vi.fn(),
    restore: vi.fn(),
  };
  const canvas = { getContext: () => ctx } as unknown as HTMLCanvasElement;
  const { logicalHeight } = drawExcerptCardSync(canvas, data);
  return { rows, rects, height: logicalHeight, labels: rows.map((row) => row.text) };
}

describe("client and web excerpt options", () => {
  it("switches old and auto Web inputs to two columns only at 420 characters and 14 rows", () => {
    const line = "字".repeat(29);
    const quoteText = (line + "\n").repeat(13) + line + "末";
    expect(quoteText).toHaveLength(420);
    const data = { ...input, quoteText };
    const hasDivider = (card: ReturnType<typeof paint>) =>
      card.rects.some(
        ({ color, width, height }) =>
          color === EXCERPT_CARD_PALETTES.washi.borderHair && height > width,
      );
    for (const card of [paint(data), paint({ ...data, columns: "auto" })]) {
      expect(card.rows.some((row) => row.x === 568 && row.text.includes("字"))).toBe(true);
      expect(hasDivider(card)).toBe(true);
      expect(card.labels.filter((text) => /^[字末]+$/.test(text)).join("")).toBe(
        quoteText.replaceAll("\n", ""),
      );
    }
    expect(hasDivider(paint({ ...data, quoteText: quoteText.slice(0, -1) }))).toBe(false);
    const thirteenRows = (line + "\n").repeat(12) + "字".repeat(60);
    expect(hasDivider(paint({ ...data, quoteText: thirteenRows }))).toBe(false);
    const single = paint({ ...data, columns: "single" });
    expect(hasDivider(single)).toBe(false);
    const quoteRows = single.rows.filter((row) => row.text.includes("字"));
    expect(quoteRows).toHaveLength(14);
    expect(quoteRows.every((row) => row.x === 68)).toBe(true);
    const double = paint({ ...input, quoteText: "甲\n乙\n丙\n丁", columns: "double" });
    expect(double.rows.find((row) => row.text === "丁")?.x).toBe(568);
    expect(hasDivider(double)).toBe(true);
  });

  it("sizes the Web note panel for three lines and one inter-entry gap", () => {
    const { rows, rects } = paint({
      ...input,
      includeNote: true,
      noteEntries: [{ text: "甲\n乙" }, { text: "丙" }],
    });
    expect(rows.find((row) => row.text === "甲")?.font).toContain("34px");
    expect(rects.find((rect) => rect.color === EXCERPT_CARD_PALETTES.washi.noteBg)?.height).toBe(
      26 + 3 * 58 + 40 + 24,
    );
  });

  it("scales tall Web cards without cutting short dialogue below the character limit", () => {
    const card = paint({ ...input, quoteText: "答\n".repeat(740) + "最后一句" });
    expect(card.height).toBeGreaterThan(12_000);
    expect(card.labels).toContain("最后一句");
  });
  it.each(Array.from({ length: 16 }, (_, mask) => mask))(
    "lays out subset %i without empty rows",
    (mask) => {
      const data = {
        ...input,
        includeSource: !!(mask & 1),
        includeChapter: !!(mask & 2),
        includeReader: !!(mask & 4),
        includeDate: !!(mask & 8),
      };
      const signature = [mask & 4 ? "@山雀" : "", mask & 8 ? "2026-12-28" : ""]
        .filter(Boolean)
        .join(" · ");
      const source = mask & 1 ? "《书名》 · 作者" : "";
      const chapter = mask & 2 ? "第一章" : "";
      expect(excerptMetadata(data)).toEqual({ source, chapter, signature });
      const base = paint({
        ...data,
        includeSource: false,
        includeChapter: false,
        includeReader: false,
        includeDate: false,
      });
      const expected = [
        input.quoteText,
        source,
        chapter,
        data.includeDate && "2026-12-28",
        data.includeReader && "山雀",
        ...(data.includeSource ? ["POWLSHAW · ", "文库"] : ["POWLSHAW"]),
      ].filter(Boolean);
      for (const style of ["washi", "vermilion", "celadon", "inkstone"] as const) {
        const result = paint({ ...data, style });
        expect(result.labels).toEqual(expected);
        expect(result.height).toBe(
          base.height + (source || chapter ? 24 : 0) + (source ? 50 : 0) + (chapter ? 42 : 0),
        );
      }
    },
  );
  it("keeps the old Web includeMeta behavior and never includes a reading book link", () => {
    const legacy = {
      ...input,
      includeMeta: false,
      includePublicUrl: true,
      publicUrlLabel: "private",
      sourceKind: "reading_book" as const,
    };
    expect(paint(legacy).labels).toEqual([
      "纸上的风",
      "《书名》 · 作者",
      "第一章",
      "POWLSHAW · ",
      "共读",
    ]);
    expect(paint({ ...legacy, includeDate: true, includeSource: false }).labels).toContain(
      "2026-12-28",
    );
  });
  it.each(["展厅", "随笔", "时光机"])(
    "keeps the explicit %s imprint unless source is hidden",
    (tag) => {
      const data = { ...input, brandLabel: "POWLSHAW · " + tag };
      expect(paint(data).labels.slice(-2).join("")).toBe(data.brandLabel);
      expect(paint({ ...data, includeSource: false }).labels.at(-1)).toBe("POWLSHAW");
    },
  );
  it("keeps a peer note separate from the reader's thought and ignores stale legacy fields", () => {
    const data = {
      ...input,
      includeReader: true,
      includeNote: true,
      noteText: "旧批注",
      noteAuthor: "旧署名",
      noteEntries: [
        { text: "同读批注", attribution: "白鹭" },
        { text: "我的想法", attribution: "山雀" },
      ],
    };
    const { labels } = paint(data);
    expect(labels.slice(1, 5)).toEqual(["同读批注", "—— 白鹭", "我的想法", "—— 山雀"]);
    expect(labels).not.toContain("山雀");
    expect(labels.join("")).not.toMatch(/旧批注|旧署名/);
    expect(paint({ ...data, includeNote: false }).labels).toEqual(
      paint({ ...input, includeReader: true }).labels,
    );
    expect(paint({ ...data, noteEntries: [] }).labels).not.toContain("旧批注");
  });
  it("keeps the publisher imprint independent from optional reader and date labels", () => {
    const { labels } = paint({
      ...input,
      includeReader: false,
      includeDate: false,
      brandLabel: "PowlShaw",
    });
    expect(labels.at(-1)).toBe("PowlShaw");
    expect(labels.join("")).not.toMatch(/山雀|2026/);
  });
  it("keeps private bodies, hidden text and identifiers off the card", () => {
    const own = {
      visibility: "private_self" as const,
      isMine: true,
      noteText: "只给自己",
      displayName: "name@example.org",
    };
    expect(excerptAnnotation({ ...own, isMine: false })).toBeNull();
    expect(excerptAnnotation({ ...own, isWithdrawnPlaceholder: true })).toBeNull();
    expect(excerptAnnotation({ ...own, noteText: "[黑幕]敏感" })).toBeNull();
    expect(safeExcerptText("想法[黑幕]")).toBe("");
    const allowed = excerptAnnotation(own)!;
    expect(allowed).toEqual({ privateNote: true, noteAuthor: "", noteText: "只给自己" });
    expect(paint({ ...input, ...allowed, includeNote: false }).labels).not.toContain(own.noteText);
    const attached = paint({ ...input, ...allowed, includeNote: true, noteLabel: "批注" });
    expect(attached.labels).toContain("—— 批注");
    expect(attached.rows.find((row) => row.text === "只给自己")?.font).toContain("Zhuque Fangsong");
    for (const displayName of ["user_1001", "a@b.c", "123456789", "reviewer:123"]) {
      expect(
        excerptAnnotation({ ...own, isMine: false, visibility: "co_reading_shared", displayName })
          ?.noteAuthor,
      ).toBe("");
    }
    expect(() => paint({ ...input, quoteText: "[黑幕]" })).toThrow();
  });
  it("only picks an authorized note fully covered in the matching Web paragraph", () => {
    const anchor = {
      paragraphIndex: 2,
      charOffsetStart: 1,
      charOffsetEnd: 5,
      quoteExact: "纸上的风",
    };
    const selection = { bubbleAnchor: null, excerptAnchors: [anchor] } as unknown as Parameters<
      typeof selectionAnnotation
    >[0];
    const bubble = {
      visibility: "co_reading_shared",
      isMine: false,
      displayName: "江舟",
      noteText: "有风",
      anchor: { paragraphIndex: 2, start: 2, end: 4, exact: "上的" },
    } as Parameters<typeof selectionAnnotation>[1][number];
    expect(selectionAnnotation(selection, [bubble])).toEqual({
      noteText: "有风",
      noteAuthor: "江舟",
      privateNote: false,
    });
    expect(selectionAnnotation(selection, [{ ...bubble, visibility: "private_self" }])).toEqual({});
    expect(
      selectionAnnotation(selection, [{ ...bubble, visibility: "private_self", isMine: true }]),
    ).toMatchObject({ privateNote: true });
    expect(
      selectionAnnotation(selection, [
        { ...bubble, anchor: { ...bubble.anchor, paragraphIndex: 1 } },
      ]),
    ).toEqual({});
    expect(
      selectionAnnotation(selection, [{ ...bubble, anchor: { ...bubble.anchor, start: 1 } }]),
    ).toEqual({});
  });
  it("defaults old preferences to auto and restores only supported column modes", () => {
    expect(excerptDefaults.columns).toBe("auto");
    expect(readExcerptPreferences('{"firstLineIndent":true}')).toEqual({
      ...excerptDefaults,
      firstLineIndent: true,
      columns: "auto",
    });
    for (const columns of ["auto", "single", "double"]) {
      const raw = JSON.stringify({ columns, includeDate: false, quote: "忽略" });
      expect(readExcerptPreferences(raw)).toEqual({
        ...excerptDefaults,
        columns,
        includeDate: false,
      });
    }
    for (const columns of [true, 2, null, "DOUBLE", "triple", ["single"]]) {
      expect(readExcerptPreferences(JSON.stringify({ columns }))).toEqual(excerptDefaults);
    }
  });

  it("restores boolean switches without text or identity", () => {
    expect(
      readExcerptPreferences(
        '{"includeDate":false,"readerDisplayName":"private","includeReader":"yes","quote":"text"}',
      ),
    ).toEqual({ ...excerptDefaults, includeDate: false });
    expect(readExcerptPreferences("bad")).toEqual(excerptDefaults);
    for (const name of [
      "匿名",
      "email@example.org",
      "0f20aaf10f20aaf1",
      "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      "",
    ])
      expect(excerptDisplayName(name)).toBe("");
    const session = {
      authenticated: true,
      displayName: "山雀",
      username: "login",
      accountScope: "scope",
      userId: "internal",
    } as UserSession;
    expect(publicReaderName(session)).toBe("山雀");
    expect(publicReaderName({ ...session, authenticated: false })).toBe("");
    for (const displayName of ["login", "internal", "scope"])
      expect(publicReaderName({ ...session, displayName })).toBe("");
  });
  it("rejects revoked client excerpts and both nested and cross-paragraph hidden web selections", () => {
    const access = { visibility: "circle" as const, available: true, quote: "正文" };
    expect(validateExcerptSource({ ...access, revoked: true })).not.toBeNull();
    expect(validateExcerptSource({ ...access, heimuLocked: true })).not.toBeNull();
    vi.stubGlobal("Node", { ELEMENT_NODE: 1 });
    for (const nested of [true, false]) {
      const closest = vi.fn(() => (nested ? {} : null));
      const range = {
        commonAncestorContainer: { nodeType: 3, parentElement: { closest } },
        cloneContents: () => ({ querySelector: () => (nested ? null : {}) }),
      };
      expect(extractCleanTextFromRange(range as unknown as Range)).toBe("");
      expect(closest).toHaveBeenCalledWith('.ps-block-heimu:not([data-revealed="true"])');
    }
  });
  it("draws the Web system stack, indents two em and falls back on unavailable imports", () => {
    const fontData = { ...input, readingFont: "system_sans" as const };
    const body = (data: ExcerptCardInput) => paint(data).rows[0]!;
    const original = body(fontData);
    expect(original.font).toContain("Source Han Serif SC");
    expect(body({ ...fontData, firstLineIndent: true }).x - original.x).toBe(104);
    expect(body({ ...fontData, followReadingFont: true }).font).toContain("system-ui");
    const imported = { ...input, readingFont: "custom:abcd" as const, followReadingFont: true };
    expect(body(imported).font).toBe(original.font);
    const family = resolveReadingFontStack(imported.readingFont, "canvas").loadTarget;
    vi.stubGlobal("document", {
      fonts: Object.assign([{ family, status: "loaded" }], { check: () => true }),
    });
    expect(body(imported).font).toContain(family);
  });
  it("warms the Web quote, both note bodies and the date before PNG export", async () => {
    const load = vi.fn().mockResolvedValue([{ status: "loaded" }]);
    vi.stubGlobal("document", { fonts: { load } });
    vi.stubGlobal("window", { setTimeout: () => 0 });
    await expect(
      ensureExcerptFontsReady({
        ...input,
        includeNote: true,
        noteEntries: [{ text: "甲" }, { text: "乙" }],
      }),
    ).resolves.toBe(true);
    for (const family of ["Source Han Serif SC", "Newsreader"]) {
      expect(load).toHaveBeenCalledWith(`400 18px "${family}"`, input.quoteText);
    }
    expect(load).toHaveBeenCalledWith('400 18px "Zhuque Fangsong"', "甲乙");
    expect(load).toHaveBeenCalledWith(
      '500 18px "PS-CJK-Punct-Display"',
      expect.stringContaining("《书名》"),
    );
    expect(load).toHaveBeenCalledWith('400 18px "Newsreader Italic"', " 甲乙");
    expect(load).toHaveBeenCalledWith(
      '400 18px "JetBrains Mono"',
      expect.stringContaining("0123456789-"),
    );
  });
  it("warms embedded spaces, generated title ellipses and distinct weights before reuse", async () => {
    // Start with a cold glyph cache, independently of previous exports in this file.
    vi.resetModules();
    const { ensureExcerptFontsReady: warm } =
      await import("../apps/web/src/lib/ui/excerpt-card-export");
    const load = vi.fn().mockResolvedValue([{ status: "loaded" }]);
    vi.stubGlobal("document", { fonts: { load } });
    vi.stubGlobal("window", { setTimeout: () => 0 });
    const data = { ...input, sourceTitle: "雨".repeat(90), sourceAuthor: "", quoteText: "雨 雪" };
    expect(await warm(data)).toBe(true);
    expect(load).toHaveBeenCalledWith('400 18px "Newsreader"', expect.stringContaining(" "));
    expect(load).toHaveBeenCalledWith(
      '500 18px "PS-CJK-Punct-Display"',
      expect.stringContaining("…"),
    );
    for (const weight of [400, 500]) {
      expect(load).toHaveBeenCalledWith(
        `${weight} 18px "Source Han Serif SC"`,
        expect.stringContaining("雨"),
      );
    }
    load.mockClear();
    expect(await warm(data)).toBe(false);
    expect(load).not.toHaveBeenCalled();
    // The same character previously appeared at 400 only, never in the title.
    expect(await warm({ ...data, sourceTitle: "雪" })).toBe(true);
    expect(load).toHaveBeenCalledWith('500 18px "Source Han Serif SC"', "雪");
    expect(load).not.toHaveBeenCalledWith('400 18px "Source Han Serif SC"', expect.anything());
  });
  it("loads the client face with the actual glyphs and strips unresolved CSS variables", async () => {
    const load = vi.fn().mockResolvedValue([{ status: "loaded" }]);
    vi.stubGlobal("document", { fonts: { load } });
    const font = {
      key: "custom-id",
      label: "本地",
      sample: "",
      opticalScale: 1,
      source: "custom" as const,
      cssFamily: '"Local", var(--font-body-serif)',
    };
    expect(await loadExcerptFont(undefined, "正文")).toBeNull();
    expect(await loadExcerptFont(font, "正文")).toBe('"Local"');
    expect(load).toHaveBeenCalledWith('400 48px "Local"', "正文");
    load.mockRejectedValueOnce(new Error("unavailable"));
    expect(await loadExcerptFont(font, "正文")).toBeNull();
    expect(
      await loadExcerptFont(
        { ...font, source: "system", cssFamily: '"PSLocal_test", var(--font-body-serif)' },
        "正文",
      ),
    ).toBe('"PSLocal_test"');
  });
});

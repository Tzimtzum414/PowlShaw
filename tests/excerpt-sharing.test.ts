import { afterEach, describe, expect, it, vi } from "vitest";
import {
  excerptMetadata,
  readExcerptPreferences,
  excerptDisplayName,
  excerptDefaults,
} from "@powlshaw/reader-core";
import {
  drawExcerptCardSync,
  type ExcerptCardInput,
} from "../apps/web/src/lib/ui/excerpt-card-export";
import { resolveReadingFontStack } from "../apps/web/src/lib/ui/reading-fonts";
import { extractCleanTextFromRange } from "../apps/web/src/lib/ui/bubble-anchors";
import { publicReaderName } from "../apps/client/src/reader/ReaderDisplayName";
import {
  loadExcerptFont,
  validateExcerptSource,
} from "../apps/client/src/reader/ExcerptAndLightbox";
import type { UserSession } from "../apps/client/src/ports/types";
vi.mock("@/components/primitives", () => ({}));
vi.mock("@/ports/client-port", () => ({}));

afterEach(() => vi.unstubAllGlobals());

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
  const ctx = {
    font: "",
    measureText: (s: string) => ({ width: s.length * 15 }),
    fillText(text: string, x: number) {
      rows.push({ text, font: this.font, x });
    },
    fillRect: vi.fn(),
    strokeRect: vi.fn(),
    save: vi.fn(),
    scale: vi.fn(),
    restore: vi.fn(),
  };
  const canvas = { getContext: () => ctx } as unknown as HTMLCanvasElement;
  const { logicalHeight } = drawExcerptCardSync(canvas, data);
  return { rows, height: logicalHeight, labels: rows.map((row) => row.text) };
}

describe("client and web excerpt options", () => {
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
      const signature = [mask & 4 ? "@山雀" : "", mask & 8 ? "2026.12.28" : ""]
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
        "“",
        input.quoteText,
        source,
        chapter,
        signature,
        signature && "PowlShaw",
      ].filter(Boolean);
      for (const style of ["washi", "vermilion", "celadon", "inkstone"] as const) {
        const result = paint({ ...data, style });
        expect(result.labels).toEqual(expected);
        expect(result.height).toBe(
          base.height +
            (mask ? 22 : 0) +
            (source || chapter ? 18 : 0) +
            (source ? 23 : 0) +
            (chapter ? 20 : 0) +
            (signature ? 32 : 0),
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
    expect(paint(legacy).labels).toEqual(["“", "纸上的风", "《书名》 · 作者", "第一章"]);
    expect(paint({ ...legacy, includeDate: true, includeSource: false }).labels).toContain(
      "2026.12.28",
    );
  });
  it("only restores booleans, never text or identity", () => {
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
    const body = (data: ExcerptCardInput) => paint(data).rows[1]!;
    const original = body(fontData);
    expect(original.font).toContain("Source Han Serif SC");
    expect(body({ ...fontData, firstLineIndent: true }).x - original.x).toBe(42);
    expect(body({ ...fontData, followReadingFont: true }).font).toContain("system-ui");
    const imported = { ...input, readingFont: "custom:abcd" as const, followReadingFont: true };
    expect(body(imported).font).toBe(original.font);
    const family = resolveReadingFontStack(imported.readingFont, "canvas").loadTarget;
    vi.stubGlobal("document", {
      fonts: Object.assign([{ family, status: "loaded" }], { check: () => true }),
    });
    expect(body(imported).font).toContain(family);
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
    expect(load).toHaveBeenCalledWith('400 42px "Local"', "正文");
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

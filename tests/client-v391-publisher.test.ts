import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { publisherChapterSchema, type PublisherChapter } from "@powlshaw/contracts";
import type { ReaderChapter } from "../apps/client/src/ports/types";
import { resolveChapterTypography } from "../apps/client/src/reader/typographyResolver";
import { publisherPresentation } from "../apps/client/src/reader/publisherStyles";
import {
  inlineImageMetrics,
  layoutFingerprint,
  measureBookPages,
} from "../apps/client/src/reader/book-pages";

// Rust asserts equality against this exact JSON after running project_chapter.
// reader.rs replaces the resource key with the current window's URL after that.
const rust = readFileSync(
  new URL("../apps/client/src-tauri/src/reader/publisher.rs", import.meta.url),
  "utf8",
);
const fixture = /const PROJECTED_CHAPTER: &str = r#"([\s\S]*?)"#;/.exec(rust)![1]!;
const local = (key: string) => "psreader://localhost/v3/" + "a".repeat(32) + "/" + key;

function chapter(count = 1): ReaderChapter & { publisher: PublisherChapter } {
  const { publisher } = JSON.parse(fixture) as { publisher: PublisherChapter };
  publisher.fonts.f0 = local(publisher.fonts.f0!);
  return {
    index: 0,
    key: "synthetic",
    title: "",
    html: "",
    wordCount: count * 4,
    publisher,
    paragraphs: Array.from({ length: count }, (_, index) => ({
      id: String(index),
      index,
      text: "Text",
    })),
  };
}

describe("publisher bridge and canvas", () => {
  it("accepts the upgraded Rust projection and adapts only the legacy envelope", () => {
    const book = chapter();
    expect(publisherChapterSchema.safeParse(JSON.parse(fixture).publisher).success).toBe(true);
    const view = resolveChapterTypography(book, "preserve");
    expect(view.invalidPublisher).toBe(false);
    expect(view.fonts).toMatchObject([{ fontRef: "f0", weight: "250 900", style: "oblique" }]);
    expect(view.paragraphs.get(0)?.line).toMatchObject({ fontStyle: "oblique", fontSize: "1.2em" });
    expect(view.paragraphs.get(0)?.line.fontWeight).toBeUndefined();
    expect(view.fonts).toBe(resolveChapterTypography(book, "preserve").fonts);
    const old = chapter();
    const { manifest } = old.publisher;
    Object.assign(old.publisher, { fontDescriptors: manifest.fontDescriptors });
    delete manifest.fontDescriptors;
    Object.assign(manifest, { _classifier: 1, _inline: 4, _flow: "restored" });
    expect(publisherChapterSchema.safeParse(old.publisher).success).toBe(false);
    const restored = resolveChapterTypography(old, "preserve");
    expect(restored.invalidPublisher).toBe(false);
    expect(restored.fonts).toEqual(view.fonts);
    expect(publisherPresentation(old, "preserve")?.fonts).toBe(restored.fonts);
    expect(manifest.fontDescriptors).toBeUndefined();
    Object.assign(old.publisher, {
      fontDescriptors: { f0: { fontWeight: 550, fontStyle: "italic", href: "book/font.ttf" } },
    });
    const aliases = resolveChapterTypography(old, "preserve");
    expect(aliases.fonts).toMatchObject([{ weight: 550, style: "italic" }]);
    expect(JSON.stringify(aliases.fonts).includes("book/font.ttf")).toBe(false);
    Object.assign(manifest.styles.s!, { position: "fixed" });
    expect(resolveChapterTypography(old, "preserve").invalidPublisher).toBe(true);
  });

  it("keeps valid fixed faces, fallback families and boxes when neighbors are missing or invalid", () => {
    const book = chapter(4);
    const { manifest, fonts, layout } = book.publisher;
    manifest.fontRefs.push("f1", "f2", "f128");
    manifest.fontDescriptors!.f1 = { weight: 650, style: "italic" };
    fonts.f1 = local("publisher_f1");
    fonts.f128 = local("publisher_f128");
    layout.canvas = { width: 600, height: 800 };
    layout.presentation = "fixed";
    for (const [i, ref] of ["f1", "f2", "f128"].entries()) {
      manifest.styles[ref] = { fontRef: ref, fallbackFamily: "monospace" };
      layout.paragraphs[i + 1] = { styleId: ref, box: { x: 10, y: 20 } };
    }
    expect(publisherChapterSchema.safeParse(book.publisher).success).toBe(false);
    const view = resolveChapterTypography(book, "uniform");
    expect(view).toMatchObject({ invalidPublisher: false, fixed: true, mode: "preserve" });
    expect(view.fonts).toHaveLength(2);
    expect(view.paragraphs.get(1)?.line).toMatchObject({ fontWeight: 650, fontStyle: "italic" });
    for (const index of [2, 3]) {
      expect(view.paragraphs.get(index)?.line.fontFamily).toContain("monospace");
      expect(view.paragraphs.get(index)?.container.position).toBe("absolute");
    }
    const fallback = chapter();
    fallback.publisher.layout.presentation = "fixed_fallback";
    expect(resolveChapterTypography(fallback, "smart")).toMatchObject({
      invalidPublisher: false,
      fixed: false,
      mode: "smart",
    });
    const flow = chapter(2);
    flow.publisher.layout.fixedFlow = {
      canvas: { width: 600, height: 800 },
      containers: [{ start: 0, endExclusive: 2, box: { x: 12, y: 20 } }],
    };
    expect(resolveChapterTypography(flow, "smart").containers).toMatchObject([
      { start: 0, endExclusive: 2, style: { left: 12, top: 20 } },
    ]);
  });

  it("isolates a bad descriptor beside a valid embedded face across mode changes", () => {
    const book = chapter(3);
    const { manifest, fonts, layout } = book.publisher;
    manifest.fontRefs.push("f1");
    manifest.fontDescriptors!.f0 = { weight: "900 250" };
    manifest.fontDescriptors!.f1 = { weight: 650, style: "italic" };
    fonts.f1 = local("publisher_f1");
    manifest.styles.good = { fontRef: "f1", fallbackFamily: "serif" };
    layout.paragraphs[1] = { styleId: "good" };
    layout.paragraphs[2] = { styleId: "good" };
    expect(publisherChapterSchema.safeParse(book.publisher).success).toBe(false);
    const first = resolveChapterTypography(book, "preserve");
    expect(first.invalidPublisher).toBe(false);
    expect(first.fonts).toHaveLength(2);
    expect(first.fonts.find((face) => face.url === fonts.f0)?.weight).toBeUndefined();
    expect(first.fonts.find((face) => face.url === fonts.f1)).toMatchObject({
      fontRef: "f1",
      weight: 650,
      style: "italic",
    });
    expect(first.paragraphs.get(1)?.line).toMatchObject({ fontWeight: 650, fontStyle: "italic" });
    for (const mode of ["smart", "uniform"] as const) {
      const view = resolveChapterTypography(book, mode);
      expect(view.fonts).toHaveLength(0);
      expect(view.paragraphs.get(1)?.line.fontFamily).toBeUndefined();
    }
    const restored = resolveChapterTypography(book, "preserve");
    expect(restored.fonts).toEqual(first.fonts);
    expect(resolveChapterTypography(book, "preserve").fonts).toBe(restored.fonts);
  });

  it("invalidates page samples on legacy descriptor changes and separates effective modes", () => {
    function legacy(weight: number) {
      const book = chapter();
      delete book.publisher.manifest.fontDescriptors;
      Object.assign(book.publisher, { fontDescriptors: { f0: { weight } } });
      return { ...book, wordCount: 40, paragraphs: [{ index: 0, id: "p", text: "x".repeat(40) }] };
    }
    const before = legacy(400);
    const after = legacy(700);
    const fingerprint = (mode: "body" | "smart" | "uniform" | "preserve", book = before) =>
      layoutFingerprint(
        { clientWidth: 640, clientHeight: 800 },
        { typographyV2: { version: 2, font: { publisherMode: mode } } } as Parameters<
          typeof layoutFingerprint
        >[1],
        false,
        1,
        { chapter: book },
      );
    expect(fingerprint("body")).toBe(fingerprint("smart"));
    expect(
      new Set([fingerprint("smart"), fingerprint("uniform"), fingerprint("preserve")]).size,
    ).toBe(3);
    expect(fingerprint("preserve", before) === fingerprint("preserve", after)).toBe(false);
    const control = { ...before, key: "control" };
    const pages = (book: typeof before, ordinal: number, leaves: number) =>
      measureBookPages("legacy-change", [control, book], ordinal, "same-layout", leaves)
        .chapterPages[1];
    expect(pages(before, 1, 7)).toBe(7);
    expect(pages(legacy(400), 0, 1)).toBe(7);
    expect(pages(after, 0, 1)).toBe(1);
    const measured = (ordinal: number, publisherFaces: string) => {
      const key = layoutFingerprint(
        { clientWidth: 640, clientHeight: 800 },
        {} as Parameters<typeof layoutFingerprint>[1],
        false,
        1,
        {
          publisher: {
            ...before.publisher,
            fonts: {
              f0: local("publisher_f0").replace("a".repeat(32), (ordinal ? "b" : "a").repeat(32)),
            },
          },
          publisherFaces,
        },
      );
      return measureBookPages("same-faces", [control, before], ordinal, key, ordinal === 0 ? 5 : 7)
        .chapterPages;
    };
    measured(0, "loaded");
    expect(measured(1, "loaded")).toEqual([5, 7]);
    expect(measured(0, "loaded")).toEqual([5, 7]);
    expect(measured(0, "failed")[1]).not.toBe(7);
  });

  it("rejects bad ranges and slants without disabling other styles", () => {
    for (const weight of [0, 1001, 400.5, "900 250", "1 2 3", "500px"]) {
      const book = chapter();
      book.publisher.manifest.fontDescriptors!.f0 = { weight };
      expect(publisherChapterSchema.safeParse(book.publisher).success).toBe(false);
      const result = resolveChapterTypography(book, "preserve");
      expect(result.invalidPublisher).toBe(false);
      expect(result.fonts[0]?.weight).toBeUndefined();
      expect(result.paragraphs.get(0)?.line.fontSize).toBe("1.2em");
    }
    const book = chapter();
    Object.assign(book.publisher.manifest.fontDescriptors!.f0!, { style: "slanted" });
    expect(publisherChapterSchema.safeParse(book.publisher).success).toBe(false);
  });

  for (const mode of ["smart", "body", "preserve", "uniform"] as const) {
    it(`keeps 0, 2 and 4em prose indents and structural hierarchy in ${mode}`, () => {
      const book = chapter(9);
      const rows = book.publisher.layout.paragraphs;
      for (let level = 1; level <= 6; level++)
        rows[level] = { role: "heading", headingLevel: level };
      rows[7] = { role: "quote" };
      book.publisher.layout.groups = [{ id: "q", kind: "quote", start: 7, endExclusive: 8 }];
      book.publisher.manifest.styles.end = { textAlign: "right", ruby: "over" };
      rows[8] = { styleId: "end" };
      for (const firstLineIndent of [0, 2, 4]) {
        const view = resolveChapterTypography(book, mode, {
          version: 2,
          paragraph: { firstLineIndent },
        });
        expect(view.mode).toBe(mode === "body" ? "smart" : mode);
        const body = view.paragraphs.get(0)!.line;
        expect(body.textIndent).toBe(firstLineIndent + "em");
        if (mode === "preserve") {
          expect(body.fontFamily).toContain("PSPub_");
          expect(body.fontSize).toBe("1.2em");
        } else {
          expect(body.fontFamily).toBeUndefined();
          expect(body.fontSize).toBeUndefined();
          expect(view.fonts).toHaveLength(0);
        }
        if (mode === "uniform") expect(body.color).toBe("var(--ink-primary)");
        const headings = [...view.paragraphs.values()].slice(1, 7);
        expect(new Set(headings.map((p) => p.line.fontSize)).size).toBe(6);
        expect(headings.every((p) => p.line.textIndent === "0em")).toBe(true);
        expect(view.paragraphs.get(7)).toMatchObject({ role: "quote", groupId: "q" });
        expect(view.paragraphs.get(8)?.line).toMatchObject({
          textIndent: "0em",
          rubyPosition: "over",
        });
      }
      expect(
        resolveChapterTypography(book, mode).paragraphs.get(0)?.line.textIndent,
      ).toBeUndefined();
    });
  }
});

describe("inline artwork", () => {
  for (const [kind, maxWidth, maxHeight] of [
    ["glyph", 1.2, 1.2],
    ["note-icon", 1, 1],
    ["formula", 8, 2.2],
  ] as const) {
    it(`shares bounded ${kind} dimensions and alignment with page estimates`, () => {
      const legacy = { widthEm: 0.7, heightEm: 0.8, verticalAlign: "sub" };
      for (const [width, height, w, h] of [
        [0.9, 0.95, 0.9, 0.95],
        [-1, NaN, 0.7, 0.8],
        [1e9, 1e9, maxWidth, maxHeight],
      ] as const) {
        const slot = {
          kind,
          width: 24000,
          height: 16000,
          alt: "注",
          url: "synthetic",
          displayWidthEm: width,
          displayHeightEm: height,
          publisherStyle: legacy,
          verticalAlign: "baseline",
          offsetUtf16: 0,
        };
        const metrics = inlineImageMetrics(kind, slot);
        expect(metrics.style).toMatchObject({
          width: w + "em",
          height: h + "em",
          verticalAlign: "baseline",
        });
        const sample = {
          ...chapter(),
          key: "sample",
          paragraphs: [{ id: "p", index: 0, text: "x".repeat(40) }],
        };
        const target = chapter();
        Object.assign(target.paragraphs[0]!, {
          text: "",
          inlineImages: Array.from({ length: 100 }, (_, occurrence) => ({ ...slot, occurrence })),
        });
        const pages = measureBookPages(kind, [sample, target], 0, "synthetic", 1);
        expect(pages.chapterPages[1]).toBe(Math.round((100 * w * Math.max(1, h)) / 40));
      }
      const old = inlineImageMetrics(kind, { displayWidthEm: Infinity, publisherStyle: legacy });
      expect(old.style).toMatchObject({ width: "0.7em", height: "0.8em", verticalAlign: "sub" });
      expect(
        inlineImageMetrics(
          kind,
          { verticalAlign: "invalid" },
          {
            imageWidthEm: 0.6,
            imageHeightEm: 0.9,
            imageVerticalAlign: "text-bottom",
          },
        ).style,
      ).toMatchObject({ width: "0.6em", height: "0.9em", verticalAlign: "text-bottom" });
      expect(inlineImageMetrics(kind, { width: 24000, height: 16000 })).toEqual(
        inlineImageMetrics(kind),
      );
    });
  }
});

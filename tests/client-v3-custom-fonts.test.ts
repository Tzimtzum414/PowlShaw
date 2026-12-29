import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";
import {
  fontImportNotice,
  getClientPort,
  importFontFiles,
} from "../apps/client/src/ports/client-port";
import { HardcoverCover } from "../apps/client/src/features/bookshelf/HardcoverCover";
import { computePaperIndex, READING_FONT_PRESETS } from "../apps/client/src/lib/v3-tokens";
import type { CustomReadingFont } from "../apps/client/src/ports/types";
import {
  formatExcerptAttribution,
  validateExcerptSource,
  wrapKinsokuLines,
} from "../apps/client/src/reader/ExcerptAndLightbox";
import { ReaderFontFaces, readingFonts } from "../apps/client/src/reader/ReaderTypographyDrawer";

vi.mock("@/components/primitives", () => ({ Icon: () => null }));
vi.mock("@/ports/client-port", () => ({}));
vi.mock("@/reader/mark-ranges", () => import("../apps/client/src/reader/mark-ranges"));
vi.mock("@/lib/v3-tokens", () => import("../apps/client/src/lib/v3-tokens"));

function customFont(extension: string): CustomReadingFont {
  return {
    id: "custom-" + extension,
    name: "书宋 " + extension,
    family: '书宋 "甲"\\乙</style>',
    fileName: "sample." + extension,
    url: 'asset://localhost/"甲"\\乙</style>/sample.' + extension,
    bytes: 1024,
  };
}

const escapedFamily = String.raw`"书宋 \"甲\"\\乙\3c /style>"`;

describe("custom reading fonts", () => {
  it("uses the OS multi-picker and preserves per-file results for fonts and both book modes", async () => {
    vi.resetModules();
    const fonts = [customFont("ttf"), customFont("woff2")];
    const failures = [{ name: "坏.otf", reason: "字体文件损坏或格式不符" }];
    const books = [{ id: "1" }, { id: "2" }];
    const bookFailures = [{ name: "坏.epub", reason: "import_unsupported_format" }];
    const invoke = vi
      .fn()
      .mockResolvedValueOnce({ fonts, failures })
      .mockResolvedValueOnce({ fonts: [], failures: [] })
      .mockResolvedValueOnce({ books, failures: bookFailures })
      .mockResolvedValueOnce(books);
    vi.stubGlobal("window", { __TAURI_INTERNALS__: { invoke } });
    try {
      const { getClientPort, onImportFailures } =
        await import("../apps/client/src/ports/client-port");
      const port = getClientPort();
      expect(await port.importCustomFontsFromPicker!()).toEqual({ fonts, failures });
      expect(invoke.mock.calls[0]?.slice(0, 2)).toEqual(["fonts_import_picker", {}]);
      expect(await port.importCustomFontsFromPicker!()).toEqual({ fonts: [], failures: [] });
      const report = vi.fn();
      const stop = onImportFailures(report);
      try {
        for (const mode of ["copy", "link"] as const) {
          expect(await port.importFromNativePicker(mode)).toEqual(books);
          expect(invoke.mock.calls.at(-1)?.slice(0, 2)).toEqual([
            "library_import_picker",
            { mode },
          ]);
        }
        expect(report).toHaveBeenCalledExactlyOnceWith({
          importedCount: 2,
          failures: bookFailures,
        });
        invoke
          .mockResolvedValueOnce([books[0]])
          .mockRejectedValueOnce("import_unsupported_format")
          .mockResolvedValueOnce([books[1]])
          .mockResolvedValueOnce([books[0]]);
        const dropped = ["甲.txt", "坏.epub", "乙.txt", "副本.txt"].map(
          (name) => new File(["x"], name),
        );
        expect(await port.importBrowserFiles(dropped, "copy")).toEqual(books);
        expect(report).toHaveBeenLastCalledWith({
          importedCount: 2,
          failures: [...bookFailures, { name: "副本.txt", reason: "import_duplicate" }],
        });
      } finally {
        stop();
      }
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("imports all five formats and publishes every browser font in selection order", async () => {
    const port = getClientPort();
    const files = ["TTF", "otf", "woff", "woff2", "ttc"].map(
      (ext) => new File(["font"], "书宋." + ext),
    );
    const result = await port.importCustomFontFiles!(files);
    expect(result.failures).toEqual([]);
    expect(result.fonts.map((font) => font.fileName)).toEqual(files.map((file) => file.name));
    expect(await port.listCustomFonts()).toEqual(result.fonts);
    expect(fontImportNotice(result)).toBe("已导入 5 款字体");
    for (const font of result.fonts) await port.removeCustomFont(font.id);
    expect(fontImportNotice(await port.importCustomFontFiles!([]))).toBe("");
  });

  it("continues past unsupported, empty and oversized files and names each failure", async () => {
    const port = getClientPort();
    const large = new File(["x"], "过大.ttc");
    Object.defineProperty(large, "size", { value: 96 * 1024 * 1024 + 1 });
    const result = await port.importCustomFontFiles!([
      new File(["a"], "甲.ttf"),
      new File(["x"], "图片.png"),
      new File([], "空.otf"),
      large,
      new File(["b"], "乙.woff2"),
    ]);
    expect(result.fonts.map((font) => font.name)).toEqual(["甲", "乙"]);
    expect(result.failures.map((failure) => failure.name)).toEqual([
      "图片.png",
      "空.otf",
      "过大.ttc",
    ]);
    expect(fontImportNotice(result).split("\n")).toEqual([
      "已导入 2 款字体，另有 3 个文件未导入：",
      "图片.png · 请选择 TTF、OTF、WOFF、WOFF2 或 TTC 字体文件",
      "空.otf · 字体文件为空",
      "过大.ttc · 字体文件不能超过 96 MiB",
    ]);
    for (const font of result.fonts) await port.removeCustomFont(font.id);
  });

  it("waits for each file and isolates a rejected native transfer", async () => {
    const steps: string[] = [];
    const result = await importFontFiles(
      ["a", "b", "c"].map((n) => new File(["x"], n + ".ttf")),
      async ({ name }) => {
        steps.push(name);
        await Promise.resolve();
        steps.push("done");
        if (name === "b.ttf") throw new Error("fonts_import_chunk_failed");
        return name;
      },
    );
    expect(steps).toEqual(["a.ttf", "done", "b.ttf", "done", "c.ttf", "done"]);
    expect(result.fonts).toEqual(["a.ttf", "c.ttf"]);
    expect(result.failures).toEqual([
      { name: "b.ttf", reason: expect.stringContaining("读取权限") },
    ]);
  });

  it.each(["features/profile/SettingsSheets.tsx", "reader/ReaderTypographyDrawer.tsx"])(
    "%s accepts multiple files, snapshots the selection and resets the input",
    (path) => {
      const source = readFileSync("apps/client/src/" + path, "utf8");
      const input = source.match(/<input\b[^>]*accept="\.ttf[^]*?\/>/)?.[0];
      expect(input).toContain("multiple");
      expect(input).toMatch(/Array\.from\(\w+\.(?:currentTarget|target)\.files \?\? \[\]\)/);
      expect(input).toContain('value = ""');
      expect(source).toContain("onImportCustomFontFiles(files)");
    },
  );

  it("keeps the presets and appends escaped families in import order at scale 1", () => {
    const fonts = [customFont("ttf"), customFont("woff2")];
    const choices = readingFonts(fonts);
    expect(choices.slice(0, READING_FONT_PRESETS.length)).toEqual(READING_FONT_PRESETS);
    expect(choices.slice(READING_FONT_PRESETS.length)).toMatchObject(
      fonts.map(({ id, name }) => ({
        key: id,
        label: name,
        cssFamily: escapedFamily + ", var(--font-body-serif)",
        opticalScale: 1,
        source: "custom",
      })),
    );
  });

  it("registers a weight range only for variable faces", () => {
    const font = { ...customFont("ttf"), weight: 600, weightMin: 200, weightMax: 900 };
    expect(ReaderFontFaces({ fonts: [font] }).props.children).toContain("font-weight:600;");
    expect(ReaderFontFaces({ fonts: [{ ...font, isVariable: true }] }).props.children).toContain(
      "font-weight:200 900;",
    );
  });
  it.each(["ttf", "otf", "woff", "woff2", "ttc"])("quotes the family and .%s URL in CSS", (ext) => {
    const style = ReaderFontFaces({ fonts: [customFont(ext)] });
    const url = String.raw`"asset://localhost/\"甲\"\\乙\3c /style>/sample.${ext}"`;
    expect(style.type).toBe("style");
    expect(style.props.children).toBe(
      `@font-face{font-family:${escapedFamily};src:url(${url});font-weight:400;font-style:normal;font-display:swap}`,
    );
  });
});

describe("excerpt cards", () => {
  it("accepts visible excerpts and blocks hidden, revoked or private text", () => {
    const source = { available: true, visibility: "public", quote: "春风" } as const;
    expect(validateExcerptSource(source)).toBeNull();
    expect(validateExcerptSource({ ...source, visibility: "circle" })).toBeNull();
    for (const change of [
      { visibility: "private_self" },
      { revoked: true },
      { isVisible: () => false },
      { quote: "[黑幕]春风[/黑幕]" },
    ] as const) {
      expect(validateExcerptSource({ ...source, ...change })).not.toBeNull();
    }
  });

  it("trims attribution and omits separators for missing fields", () => {
    expect(formatExcerptAttribution(" 诗集 ", " 佚名 ", " 卷一 ")).toEqual({
      title: "《诗集》",
      byline: "佚名 · 卷一",
    });
    expect(formatExcerptAttribution(" ", " ", "卷一")).toEqual({ title: "", byline: "卷一" });
  });

  it("keeps paired punctuation with text and preserves blank lines", () => {
    expect(wrapKinsokuLines("春风《诗》\r\n\r\n山水间。", (line) => line.length, 3)).toEqual([
      "春风",
      "《诗》",
      "",
      "山水",
      "间。",
    ]);
  });

  it("uses the four short theme names in picker order", () => {
    // The theme list is private to the modal.
    const source = readFileSync(
      new URL("../apps/client/src/reader/ExcerptAndLightbox.tsx", import.meta.url),
      "utf8",
    );
    const themes = /const EXCERPT_THEMES\b[^=]*=\s*\[([\s\S]*?)\];/u.exec(source)?.[1] ?? "";
    expect(Array.from(themes.matchAll(/label:\s*"([^"]+)"/gu), (match) => match[1])).toEqual([
      "素白",
      "暖纸",
      "墨黑",
      "浅青",
    ]);
  });
});

describe("hardcover paper tones", () => {
  // Use the client's own React instance so hooks run without a browser.
  const clientRequire = createRequire(new URL("../apps/client/package.json", import.meta.url));
  const { createElement } = clientRequire("react");
  const { renderToStaticMarkup } = clientRequire("react-dom/server");

  it.each([
    ["site:书-2", 0],
    ["site:书-5", 1],
    ["site:书-1", 2],
    ["site:书-7", 3],
    ["site:书-3", 4],
  ] as const)("keeps %s on tone %i across devices", (stableIdentity, tone) => {
    expect(computePaperIndex(stableIdentity)).toBe(tone);
    for (const id of ["local-a", "local-b"]) {
      const book = {
        id,
        stableIdentity,
        title: id,
        author: "",
        format: "EPUB",
        progressPercent: 0,
      };
      const cover: string = renderToStaticMarkup(createElement(HardcoverCover, { book }));
      expect(cover.match(/data-paper-index="(\d+)"/u)?.[1]).toBe(String(tone));
    }
  });
});

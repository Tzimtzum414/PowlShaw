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
    const headers = { TTF: "true", otf: "OTTO", woff: "wOFF", woff2: "wOF2", ttc: "ttcf" };
    const files = Object.entries(headers).map(
      ([ext, header]) => new File([header, new Uint8Array(8)], "书宋." + ext),
    );
    const result = await port.importCustomFontFiles!(files);
    expect(result.failures).toEqual([]);
    expect(result).not.toHaveProperty("skippedDuplicates");
    expect(result.fonts.map((font) => font.fileName)).toEqual(files.map((file) => file.name));
    expect(await port.listCustomFonts()).toEqual(result.fonts);
    expect(fontImportNotice(result)).toBe("已导入 5 款字体");
    for (const font of result.fonts) await port.removeCustomFont(font.id);
    expect(fontImportNotice(await port.importCustomFontFiles!([]))).toBe("");
  });

  it("reuses the same browser font and URL for identical bytes even after a rename", async () => {
    const port = getClientPort();
    const bytes = "trueoriginal";
    const file = new File([bytes], "原名.ttf");
    const original = await port.importCustomFontFile(file);
    try {
      expect(original).not.toHaveProperty("duplicate");
      const duplicate = { ...original, duplicate: true };
      expect(await port.importCustomFontFile(file)).toStrictEqual(duplicate);
      expect(await port.importCustomFont("改名.ttf", btoa(bytes))).toStrictEqual(duplicate);
      const batch = await port.importCustomFontFiles!([file, new File([bytes], "副本.ttf")]);
      expect(batch).toStrictEqual({ fonts: [], failures: [], skippedDuplicates: 2 });
      expect(fontImportNotice(batch)).toBe("已跳过 2 个重复字体");
      expect(await port.listCustomFonts()).toStrictEqual([original]);
    } finally {
      await port.removeCustomFont(original.id);
    }
  });

  it("counts new, duplicate and invalid files once each even when names and sizes match", async () => {
    const port = getClientPort();
    const files = [
      new File(["OTTOversion1"], "书宋.otf"),
      new File(["OTTOversion1"], "副本.otf"),
      new File(["OTTOversion2"], "书宋.otf"),
      new File(["not a font"], "图片.png"),
    ];
    const batch = await port.importCustomFontFiles!(files);
    try {
      expect(new Set(batch.fonts.map((font) => font.id)).size).toBe(2);
      expect(batch.skippedDuplicates).toBe(1);
      expect(batch.failures.map(({ name }) => name)).toEqual(["图片.png"]);
      expect(batch.fonts.length + (batch.skippedDuplicates ?? 0) + batch.failures.length).toBe(
        files.length,
      );
      expect(await port.listCustomFonts()).toStrictEqual(batch.fonts);
    } finally {
      for (const font of batch.fonts) await port.removeCustomFont(font.id);
    }
  });

  it("rejects a stale batch without partial deletion and removes only the selected IDs", async () => {
    const port = getClientPort();
    const { fonts } = await port.importCustomFontFiles!(
      ["first", "keep", "last"].map((name) => new File(["wOF2", name], name + ".woff2")),
    );
    try {
      expect(fonts).toHaveLength(3);
      const ids = [fonts[2]!.id, fonts[0]!.id];
      await expect(port.removeCustomFonts([...ids, "0".repeat(32)])).rejects.toThrow();
      expect(await port.listCustomFonts()).toStrictEqual(fonts);
      expect(await port.removeCustomFonts(ids)).toStrictEqual({
        removedIds: ids,
        pendingCleanup: 0,
      });
      expect(await port.listCustomFonts()).toStrictEqual([fonts[1]]);
    } finally {
      const remaining = (await port.listCustomFonts()).filter((item) =>
        fonts.some((font) => font.id === item.id),
      );
      if (remaining.length) await port.removeCustomFonts(remaining.map((font) => font.id));
    }
  });

  it("sends one native batch per removal and never falls back to individual deletes", async () => {
    vi.resetModules();
    const ids = ["b".repeat(32), "a".repeat(32)];
    const receipt = { removedIds: ids, pendingCleanup: 1 };
    const invoke = vi.fn().mockResolvedValueOnce(receipt).mockRejectedValueOnce("unknown_command");
    vi.stubGlobal("window", { __TAURI_INTERNALS__: { invoke } });
    try {
      const { getClientPort } = await import("../apps/client/src/ports/client-port");
      const port = getClientPort();
      await expect(port.removeCustomFonts([])).rejects.toThrow();
      await expect(port.removeCustomFonts([...ids, "invalid"])).rejects.toThrow();
      expect(invoke).not.toHaveBeenCalled();
      expect(await port.removeCustomFonts([...ids, ids[0]!])).toStrictEqual(receipt);
      await expect(port.removeCustomFonts(ids)).rejects.toBe("unknown_command");
      expect(invoke.mock.calls.map((call) => call.slice(0, 2))).toStrictEqual([
        ["fonts_remove_custom_batch", { ids }],
        ["fonts_remove_custom_batch", { ids }],
      ]);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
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

  it("trims attribution and omits separators for missing or placeholder fields", () => {
    expect(formatExcerptAttribution(" 诗集 ", " 白居易 ", " 卷一 ")).toEqual({
      title: "《诗集》",
      byline: "白居易 · 卷一",
    });
    expect(formatExcerptAttribution(" 诗集 ", " 佚名 ", " 卷一 ")).toEqual({
      title: "《诗集》",
      byline: "卷一",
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

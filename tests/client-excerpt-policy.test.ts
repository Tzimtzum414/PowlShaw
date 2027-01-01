import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

// Exercise only the shared policy, without a renderer, native bridge or canvas.
vi.mock("@/components/primitives", () => ({}));
vi.mock("@/ports/client-port", () => ({}));

// Vitest loads the client TSX module. The root test project has no JSX transform.
const excerptModule = "../apps/client/src/reader/ExcerptAndLightbox.tsx";
const { formatExcerptAttribution, resolvePngSave, validateExcerptSource, wrapKinsokuLines } =
  await import(excerptModule);

const source = { quote: "一行引文", visibility: "public", available: true } as const;

describe("excerpt source policy", () => {
  it("requires a visible quote and a known sharing scope", () => {
    expect(validateExcerptSource(source)).toBeNull();
    expect(validateExcerptSource({ ...source, visibility: "circle" })).toBeNull();
    for (const quote of ["", " \n\t　"]) {
      expect(validateExcerptSource({ ...source, quote })).toBe("请选择引文");
    }
    for (const visibility of ["private", "local"] as const) {
      expect(validateExcerptSource({ ...source, visibility })).toBeNull();
    }
    for (const visibility of ["private_self", "members_only", "unknown"] as const) {
      expect(validateExcerptSource({ ...source, visibility })).not.toBeNull();
    }
  });

  it("rejects a previously allowed preview once its source disappears or is revoked", () => {
    expect(validateExcerptSource(source)).toBeNull();
    expect(validateExcerptSource({ ...source, available: false })).not.toBeNull();
    expect(validateExcerptSource({ ...source, revoked: true })).not.toBeNull();
  });

  it("keeps locked or unparsed spoilers off the card", () => {
    expect(validateExcerptSource({ ...source, heimuLocked: true })).not.toBeNull();
    for (const quote of ["[黑幕]内容[/黑幕]", "句子[黑幕]未展开", "<span data-heimu>内容</span>"]) {
      expect(validateExcerptSource({ ...source, quote })).not.toBeNull();
    }
  });

  it("leaves long and multiline quotes to the renderer for fitting", () => {
    const quote = "𠮷".repeat(1500);
    expect(validateExcerptSource({ ...source, quote })).toBeNull();
    expect(validateExcerptSource({ ...source, quote: quote + "字" })).toBeNull();
    expect(validateExcerptSource({ ...source, quote: "字\n".repeat(80) })).toBeNull();
  });

  it("leaves hidden metadata blank without adding empty brackets or separators", () => {
    expect(formatExcerptAttribution("", " ")).toEqual({ title: "", byline: "" });
    expect(formatExcerptAttribution("书名")).toEqual({ title: "《书名》", byline: "" });
    expect(formatExcerptAttribution("书名", "", "第一章").byline).toBe("第一章");
    expect(formatExcerptAttribution("书名", "作者", "第一章").byline).toBe("作者 · 第一章");
  });

  it.each(["Unknown", "佚名", "Anonymous", "无名氏", "匿名"])(
    "omits the placeholder author %s without hiding the chapter",
    (author) => {
      expect(formatExcerptAttribution("书名", author, "第一章").byline).toBe("第一章");
    },
  );

  it("keeps quotation marks with the quoted words across lines", () => {
    expect(wrapKinsokuLines("甲乙“丙丁戊”\r\n\r\n末", (line: string) => line.length, 3)).toEqual([
      "甲乙",
      "“丙丁",
      "戊”",
      "",
      "末",
    ]);
  });
});

describe("client excerpt layout", () => {
  const moduleText = readFileSync(new URL(excerptModule, import.meta.url), "utf8");
  const studio = moduleText.slice(moduleText.indexOf("function ReadyExcerpt("));

  it("offers three accessible column choices and persists the selected preference", () => {
    const choices = moduleText.match(/const EXCERPT_COLUMNS\s*=\s*\[([\s\S]*?)\]\s*as const/)?.[1];
    const pairs = choices?.matchAll(/\["(\w+)",\s*"([^"]+)"\]/g);
    expect(Array.from(pairs ?? [], (m) => m.slice(1))).toEqual([
      ["auto", "自动"],
      ["single", "单栏"],
      ["double", "双栏"],
    ]);
    const group = studio.match(
      /<SegmentTrack\b[^>]*aria-label="列数"[\s\S]*?<\/SegmentTrack>/,
    )?.[0];
    expect(group).toContain('role="group"');
    expect(group).toContain("EXCERPT_COLUMNS.map");
    expect(group).toContain("min-h-[44px]");
    expect(group).toContain("disabled={busy}");
    expect(group).toContain("aria-pressed={options.columns === value}");
    expect(group).toMatch(/change\("columns",\s*value\)/);
    expect(studio).toContain("readExcerptPreferences(localStorage.getItem(excerptPreferenceKey))");
    expect(studio).toContain("localStorage.setItem(excerptPreferenceKey, JSON.stringify(options))");
  });

  it("invalidates the PNG when the column preference changes", () => {
    const callback = studio.slice(
      studio.indexOf("const draw = useCallback"),
      studio.indexOf("const fontSample"),
    );
    const [draw, dependencies] = callback.split(/},\s*\[/);
    expect(draw).toMatch(/drawExcerptCardE1\([\s\S]*?columns:\s*options\.columns\b/);
    expect(dependencies).toMatch(/\boptions\.columns\b/);
    expect(studio).toMatch(/useCardPng\(\s*"excerpt",[\s\S]*?\bdraw,/);
  });
});

describe("excerpt PNG save destination", () => {
  it("never requests another download after the user cancels", () => {
    expect(resolvePngSave({ cancelled: true }, true)).toBe("cancelled");
    expect(resolvePngSave({ saved: false, cancelled: true }, false)).toBe("cancelled");
    expect(resolvePngSave({ saved: false }, true)).toBe("unsaved");
  });

  it("handles legacy saves and only downloads in a browser", () => {
    expect(resolvePngSave(true, true)).toBe("saved");
    expect(resolvePngSave({ saved: true }, false)).toBe("saved");
    expect(resolvePngSave(false, true)).toBe("unsaved");
    expect(resolvePngSave(undefined, true)).toBe("unsaved");
    expect(resolvePngSave(undefined, false)).toBe("download");
    expect(resolvePngSave({ saved: false }, false)).toBe("download");
  });
});

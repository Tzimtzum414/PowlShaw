import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import {
  DAY_READING_PAPERS,
  NIGHT_READING_PAPERS,
  getReadingSurfaceCssVars,
  resolveReadingPaperPalette,
} from "../apps/client/src/lib/v3-tokens";
import { resolveInlineHit } from "../apps/client/src/reader/inlineHitTest";
import { resolveChapterTypography } from "../apps/client/src/reader/typographyResolver";

// Use the same local PostCSS and WCAG implementation as the Web contrast audit.
const webRequire = createRequire(new URL("../apps/web/package.json", import.meta.url));
const { contrastFailures } = createRequire(import.meta.url)("./client-v3101-visual.mjs") as {
  contrastFailures(vars: Declarations): string[];
};
type Declarations = Record<string, string>;
interface Rule {
  selectors: string[];
  parent: { params?: string };
  nodes: { type: string; prop: string; value: string }[];
}
const postcss = webRequire("postcss") as {
  parse(css: string): { walkRules(visit: (rule: Rule) => void): void };
};
const { wcagContrast, interpolate, formatHex } = webRequire("culori") as {
  wcagContrast(a: string, b: string): number;
  interpolate(colors: string[], space: "oklab"): (t: number) => unknown;
  formatHex(color: unknown): string;
};

function read(path: string) {
  return readFileSync(new URL("../apps/" + path, import.meta.url), "utf8");
}

// Keep media overrides separate. In particular, never let the last dark or
// narrow-screen block accidentally become the default for every test.
function stylesheet(path: string) {
  const rules = new Map<string, Declarations>();
  postcss.parse(read(path)).walkRules((rule) => {
    for (const selector of rule.selectors) {
      const key = ((rule.parent.params ?? "") + " " + selector).trim().replace(/\s+/g, " ");
      const values: Declarations = rules.get(key) ?? {};
      for (const node of rule.nodes) {
        if (node.type === "decl") values[node.prop] = node.value.replace(/\s+/g, " ");
      }
      rules.set(key, values);
    }
  });
  return (key: string) => {
    const values = rules.get(key);
    if (!values) throw new Error(path + " missing rule " + key);
    return values;
  };
}

const web = stylesheet("web/src/styles/tokens.css");
const shell = stylesheet("client/src/styles/v3-client.css");
const client = stylesheet("client/src/styles/v3-tokens.css");
const reader = stylesheet("client/src/reader/reader.css");
const inline = stylesheet("client/src/reader/inline-reading.css");
const globalCss = stylesheet("web/src/styles/globals.css");
const papers = ["washi", "porcelain", "dawn", "gallery"] as const;
const day = [...papers, "warm", "sepia", "sage", "mist"] as const;
const night = [...papers, "charcoal", "warm", "sage", "indigo"] as const;
const darkRoot = ':root[data-theme="dark"]';
const autoDark = '(prefers-color-scheme: dark) :root:not([data-theme="light"])';
const roles = [
  "--ink-primary",
  "--ink-secondary",
  "--ink-muted",
  "--accent-vermilion-ink",
  "--border-control",
];

function color(vars: Declarations, name: string) {
  const value = vars[name];
  if (!value || !/^#[\da-f]{6}$/i.test(value)) throw new Error("Invalid " + name + " = " + value);
  return value;
}

// The reading paper supplies the accent even if the shell theme differs.
function auditClient(label: string, vars: Declarations) {
  expect(contrastFailures(vars), label).toEqual([]);
  const ink = client(".ps-reader-root")["--reader-note-ink"];
  const mix = ink?.match(
    /^color-mix\(\s*in oklab, var\(--accent-vermilion-ink\) ([\d.]+)%, var\(--ink-primary\)\s*\)$/,
  );
  if (!mix) throw new Error("Unexpected V3 note ink " + ink);
  const stops = [color(vars, "--ink-primary"), color(vars, "--accent-vermilion-ink")];
  const marker = formatHex(interpolate(stops, "oklab")(Number(mix[1]) / 100));
  const backgrounds = ["--bg-sheet", "--bg-whisper"];
  audit(label, vars, backgrounds);
  for (const bg of backgrounds) {
    expect(wcagContrast(marker, color(vars, bg)), label + " note on " + bg).toBeGreaterThanOrEqual(
      4.5,
    );
  }
}

function audit(label: string, vars: Declarations, backgrounds: string[]) {
  for (const bg of backgrounds) {
    for (const fg of roles) {
      const ratio = wcagContrast(color(vars, fg), color(vars, bg));
      expect(ratio, label + " " + fg + " on " + bg).toBeGreaterThanOrEqual(
        fg === "--border-control" ? 3 : 4.5,
      );
    }
  }
}

describe("3.10 reader paper contrast", () => {
  for (const [platform, css] of [
    ["V3", client],
    ["Web", web],
  ] as const) {
    it(platform + " checks the four interface papers, including explicit and system DK2", () => {
      for (const root of [":root", darkRoot, autoDark]) {
        for (const key of papers) {
          // v3-client.css imports Web tokens before applying client overrides.
          const base = platform === "V3" ? { ...web(root), ...css(root) } : css(root);
          const vars =
            platform === "Web" && key === "washi"
              ? base
              : { ...base, ...css(root + '[data-paper="' + key + '"]') };
          const backgrounds = ["--bg-page", "--bg-sheet", "--bg-whisper"];
          if (root !== ":root" && key === "gallery") {
            expect(vars["--bg-page"]).toBe("#0b0b0c");
            if (platform === "Web") {
              expect(vars).toMatchObject({
                "--bg-sheet": "#1d1d21",
                "--bg-whisper": "#28282e",
                "--bg-panel": "#242429",
              });
              backgrounds.push("--bg-panel");
            }
          }
          audit(platform + " shell " + root + " " + key, vars, backgrounds);
        }
      }
    });
  }

  for (const [theme, period, keys] of [
    ["light", "day", ["default", "warm", "sage", "mist", "sepia"]],
    ["dark", "night", ["default", "warm", "sage", "indigo", "obsidian"]],
  ] as const) {
    it("Web checks all five " + period + " reading papers and chapter counts", () => {
      const opposite = theme === "light" ? "dark" : "light";
      const surface = ' [data-reading-surface="true"]';
      for (const root of [
        ':root[data-theme="' + theme + '"]',
        "(prefers-color-scheme: " + theme + ') :root:not([data-theme="' + opposite + '"])',
      ]) {
        const base = web(root + surface);
        const sheets = new Set<string>();
        for (const key of keys) {
          const selector = root + "[data-reading-paper-" + period + '="' + key + '"]' + surface;
          const vars = key === "default" ? base : { ...base, ...web(selector) };
          sheets.add(color(vars, "--bg-sheet"));
          audit("Web reader " + root + " " + key, vars, ["--bg-sheet", "--bg-whisper"]);
          const mix = vars["--surface-bubble-drop"]?.match(
            /^color-mix\(in oklab, var\(--accent-vermilion\) ([\d.]+)%, var\(--bg-sheet\)\)$/,
          );
          if (!mix) throw new Error("Unexpected chapter count background on " + key);
          const stops = [color(vars, "--bg-sheet"), color(vars, "--accent-vermilion")];
          const bubble = formatHex(interpolate(stops, "oklab")(Number(mix[1]) / 100));
          expect(
            wcagContrast(color(vars, "--accent-vermilion-ink"), bubble),
            key,
          ).toBeGreaterThanOrEqual(4.5);
        }
        expect(sheets.size).toBe(5);
      }
    });
  }

  it("checks all 16 V3 papers, including undimmed night and all three dim levels", () => {
    expect(DAY_READING_PAPERS.map((p) => p.key).sort()).toEqual([...day].sort());
    expect(NIGHT_READING_PAPERS.map((p) => p.key).sort()).toEqual([...night].sort());
    for (const key of day) {
      const palette = resolveReadingPaperPalette({
        isDark: false,
        dayPaper: key,
        nightPaper: "app",
        extraDim: 0,
      });
      expect(palette).toMatchObject({ key, theme: "light" });
      auditClient("V3 reader day " + key, getReadingSurfaceCssVars(palette));
    }
    for (const key of night) {
      for (const extraDim of [0, 15, 30, 45] as const) {
        const palette = resolveReadingPaperPalette({
          isDark: true,
          dayPaper: "app",
          nightPaper: key,
          extraDim,
        });
        expect(palette).toMatchObject({ key, theme: "dark", extraDim });
        auditClient("V3 reader night " + key + " " + extraDim, getReadingSurfaceCssVars(palette));
      }
    }
  });
});

const modal = ":is(.inline-note-popover, .reader-preview-popover)";
const allModals = ":is(.annotation-modal, .inline-note-popover, .reader-preview-popover)";
const coarse = "(pointer: coarse) ";
const room = read("web/src/components/reading/ReadingRoomClient.tsx");
const webNotes = stylesheet("web/src/components/reading/reading-notes.module.css");

function touchSize(value: string | undefined) {
  expect(value).toMatch(/^\d+(?:\.\d+)?px$/);
  expect(Number.parseFloat(value!)).toBeGreaterThanOrEqual(44);
}

describe("3.10 coarse pointer targets", () => {
  it("extends small inline note markers to 44 × 44 without stealing mouse clicks", () => {
    const marker = {
      dataset: { inlineRefId: "n" },
      closest: () => null,
      getClientRects: () => [{ left: 46, right: 54, top: 44, bottom: 56, width: 8, height: 12 }],
    };
    const host = { querySelectorAll: () => [marker] } as unknown as HTMLElement;
    for (const x of [28, 72]) {
      for (const y of [28, 72]) {
        expect(resolveInlineHit(host, x, y, true)).toMatchObject({ kind: "nearby", refId: "n" });
        expect(resolveInlineHit(host, x, y, false)).toBeNull();
      }
    }
    expect(resolveInlineHit(host, 50, 50, false)?.kind).toBe("exact");
    expect(resolveInlineHit(host, 27.99, 50, true)).toBeNull();
    expect(resolveInlineHit(host, 50, 72.01, true)).toBeNull();
  });

  it("preserves both nearby choices but gives visible ink priority over padding", () => {
    const marker = (inlineRefId: string, left: number, hidden = false) => ({
      dataset: { inlineRefId },
      closest: () => (hidden ? {} : null),
      getClientRects: () => [{ left, right: left + 8, top: 30, bottom: 42, width: 8, height: 12 }],
    });
    const host = {
      ownerDocument: { defaultView: { innerWidth: 320, innerHeight: 568 } },
      querySelectorAll: () => [
        marker("copy", 46, true),
        marker("a", 34),
        marker("b", 58),
        marker("outside", 320),
      ],
    } as unknown as HTMLElement;
    const hit = resolveInlineHit(host, 50, 36, true);
    expect(hit?.kind).toBe("ambiguous");
    if (hit?.kind === "ambiguous") {
      expect(hit.candidates.map((item) => item.refId).sort()).toEqual(["a", "b"]);
    }
    expect(resolveInlineHit(host, 50, 36, false)).toBeNull();
    expect(resolveInlineHit(host, 58, 36, true)).toMatchObject({ kind: "exact", refId: "b" });
    expect(resolveInlineHit(host, 319, 36, true)).toBeNull();
    expect(resolveInlineHit(host, 320, 36, true)).toBeNull();
  });

  it("keeps V3 modal actions and the chapter-end hit extension at least 44px", () => {
    const actions = inline(allModals + ' :is(button, a[href], .reader-action, [role="button"])');
    for (const target of [
      actions,
      reader(".reader-endnote :is(button, a[href])"),
      reader('.reader-paragraph[data-role="footnote"] .reader-internal-link[data-kind="backlink"]'),
    ]) {
      touchSize(target["min-width"]);
      touchSize(target["min-height"]);
    }
    const button = reader(".reader-finis button");
    const hit = reader(coarse + ".reader-finis button::after");
    expect(button.position).toBe("relative");
    touchSize(button["min-width"]);
    expect(hit).toMatchObject({ content: '""', position: "absolute", inset: "auto 0 0" });
    expect(hit["pointer-events"]).not.toBe("none");
    touchSize(hit["min-height"]);
  });

  it("keeps Web selection controls and note markers touchable", () => {
    const selection = read("web/src/components/reading/SelectionFloatBar.tsx");
    for (const name of ["ps-selection-float-bar__btn", "ps-selection-float-bar__close-desktop"]) {
      expect(selection).toContain('className="' + name);
      const target = globalCss(coarse + "." + name);
      touchSize(target["min-inline-size"]);
      touchSize(target["min-block-size"]);
    }
    const palette = globalCss(".ps-mark-palette :is(button, input, label)");
    touchSize(palette.width);
    touchSize(palette.height);
    for (const selector of [
      ".noteRef[data-note-ref]",
      ".noteAction",
      "button.endnoteNumber",
      ".lightboxToolbar button",
    ]) {
      const target = webNotes(selector);
      touchSize(target["min-inline-size"]);
      touchSize(target["min-block-size"]);
    }
    expect(read("web/src/components/reading/useReadingNotes.ts")).toContain("styles.noteRef");
  });
});

// A diffuse shadow adds elevation. A zero-blur spread paints a second frame,
// including when supplied via a dark-theme custom property.
function checkFrame(style: Declarations, tokens: Declarations, outer: boolean) {
  if (outer) expect(style.border).toMatch(/^1px solid /);
  else expect(style.border ?? "none").toMatch(/^(?:0(?:px)?|none)(?: |$)/);
  expect(style.outline ?? "none").toMatch(/^(?:0(?:px)?|none)(?: |$)/);
  const shadow = (style["box-shadow"] ?? "none").replace(/var\((--[\w-]+)\)/g, (_, key: string) => {
    if (!tokens[key]) throw new Error("Unresolved shadow " + key);
    return tokens[key];
  });
  expect(shadow).not.toMatch(/(?:^|[,\s])(?:0(?:px)?\s+){3}(?:[1-9]\d*|0?\.\d+)px\b/);
  for (const [name, value] of Object.entries(style)) {
    if (/^border(?:-|$)/.test(name)) expect(value).not.toMatch(/\bdouble\b/);
  }
}

describe("3.10 single note frames", () => {
  for (const root of [":root", darkRoot]) {
    it("keeps one V3 modal frame and unboxed content on " + root, () => {
      const tokens = client(root);
      const card = inline(modal);
      const dark = root === darkRoot;
      const surface = reader(
        dark ? '.ps-reader-root[data-reading-dark="true"]' : ".ps-reader-root",
      );
      expect(surface["--reader-note-paper"]).toBe(dark ? "var(--bg-whisper)" : "var(--bg-sheet)");
      expect(card).toMatchObject({
        background: "var(--reader-note-paper, var(--bg-sheet))",
        color: "var(--ink-primary)",
      });
      checkFrame(card, tokens, true);
      expect(read("client/src/reader/NoteCandidatePicker.tsx")).toContain(
        "ps-dialog-panel reader-float",
      );
      const panel = inline(".ps-reader-root .annotation-modal > .ps-dialog-panel");
      checkFrame(
        { ...shell("dialog.ps-dialog"), ...inline(".ps-dialog.annotation-modal") },
        tokens,
        false,
      );
      const floating = reader(
        ".reader-float:where(:not(.inline-note-popover, .reader-preview-popover, .annotation-modal))",
      );
      checkFrame({ ...floating, ...panel }, tokens, true);
      for (const part of [
        ":is(.inline-note-head, .reader-preview-head)",
        ":is(.inline-note-body, .reader-preview-body)",
        modal + " footer",
      ]) {
        checkFrame(inline(part), tokens, false);
      }
    });
  }

  it("keeps chapter footnote text and the V3 chapter controls free of nested boxes", () => {
    const chapter = {
      index: 0,
      key: "end",
      title: "章末注释",
      wordCount: 4,
      html: "",
      paragraphs: [{ id: "n1", index: 0, text: "① 章末注释" }],
    };
    const resolved = resolveChapterTypography(
      chapter,
      "smart",
      undefined,
      new Map([
        [0, { level: 0, quoted: false, role: "footnote" as const, styles: [], rubies: [] }],
      ]),
    );
    const note = resolved.paragraphs.get(0);
    expect(note?.role).toBe("footnote");
    for (const layer of [note!.container, note!.line]) {
      expect(layer).not.toHaveProperty("border");
      expect(layer).not.toHaveProperty("boxShadow");
      expect(layer).not.toHaveProperty("outline");
    }
    const footnote = '.reader-paragraph[data-role="footnote"]';
    const endnotes = read("client/src/reader/EndnoteList.tsx");
    expect(endnotes).toContain('className="reader-endnote-list"');
    expect(endnotes).toContain('className="reader-endnote"');
    // A disclosure may wrap the list. The list and its entries still share a single rule.
    expect(endnotes).not.toMatch(/\b(?:borderBlockEnd|boxShadow)\s*:/);
    expect(endnotes).toMatch(/<section\b[^>]*\bclassName="reader-endnote-list"/);
    expect(endnotes).toMatch(/<ol\b[^>]*\brole="list"/);
    expect(reader("section.reader-endnote-list")["border-block-start"]).toBe(
      "1px solid var(--reader-rule)",
    );
    expect(reader(".reader-endnote-list")).not.toHaveProperty("border-block-start");
    expect(reader(".reader-endnote > :first-child").color).toBe("var(--reader-note-ink)");
    const first = footnote + ":not( .reader-endnote-list *, " + footnote + " + * )";
    for (const part of [".reader-endnote", first]) {
      expect(reader(part)["border-block-start"]).toBe("1px solid var(--reader-rule)");
      expect(reader(part)).not.toHaveProperty("border-block-end");
    }
    expect(reader(footnote)).not.toHaveProperty("border-block-start");
    expect(reader(footnote + " > p")["text-indent"]).toContain("-1 * var(--reader-hang)");
    for (const part of [
      ".reader-endnote-list",
      ".reader-endnote",
      ".reader-endnote > div",
      first,
      footnote,
      footnote + " > p",
      ".reader-paragraph",
      ".reader-paragraph > p",
      ".reader-finis",
      ".reader-finis button",
      ".reader-finis .reader-chapter-notes",
    ]) {
      checkFrame(reader(part), client(darkRoot), false);
    }
  });

  it("gives Web notes a single paper frame and one divider per chapter entry", () => {
    expect(room).toContain("<ReadingAnnotationModal");
    expect(room).toContain("<ReadingEndnotes");
    const dialog = read("web/src/components/reading/ReadingAnnotationModal.tsx");
    const endnotes = read("web/src/components/reading/ReadingEndnotes.tsx");
    expect(dialog).toContain("styles.noteDialog");
    expect(dialog).toContain("styles.noteAction");
    for (const part of ["endnotes", "endnoteList", "endnote", "endnoteNumber", "noteAction"]) {
      expect(endnotes).toMatch(new RegExp("styles\\." + part + "\\b"));
    }
    const card = webNotes(".noteDialog");
    expect(card).toMatchObject({
      background: "var(--bg-sheet)",
      color: "var(--ink-primary)",
      border: "1px solid var(--border-control)",
    });
    checkFrame(card, {}, true);
    for (const part of [
      ".noteBody",
      ".noteDialog fieldset",
      ".endnotes",
      ".endnoteList",
      ".endnote",
      ".endnote + .endnote",
    ]) {
      checkFrame(webNotes(part), {}, false);
    }
    expect(webNotes(".endnote")).not.toHaveProperty("border-block-end");
    expect(webNotes(".endnote")).not.toHaveProperty("border-block-start");
    for (const part of [".endnotes", ".endnote + .endnote"]) {
      expect(webNotes(part)["border-block-start"]).toBe("1px solid var(--border-hair)");
      expect(webNotes(part)).not.toHaveProperty("border-block-end");
    }
    expect(webNotes(".endnoteNumber").color).toBe("var(--accent-vermilion-ink)");
    expect(webNotes(".noteSource").color).toBe("var(--ink-secondary)");
    expect(endnotes).not.toMatch(/<(?:details|summary)\b/);
  });
});

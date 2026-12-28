import { attachLocalMarks } from "../packages/reader-core/src/browser-marks";
import { describe, expect, it, expectTypeOf, vi } from "vitest";
import {
  migrateReaderTypographyV1,
  normalizeCustomMarkColor,
  resolveCustomMark,
  publisherChapterSchema,
  type ReaderCommand,
} from "../packages/contracts/src";
import {
  anchorLocalMarks,
  restoreLocalMarks,
  localMarkHex,
  updateLocalMarks,
  localMarkKey,
} from "../packages/reader-core/src/local-marks";
import {
  activeBookTypography,
  applyBookTypographyPatch,
} from "../apps/client/src/lib/bookTypography";
import { resolveTypography } from "../apps/client/src/lib/typography";
import {
  DEFAULT_TYPOGRAPHY_PREFS as base,
  readerWindowBindings,
} from "../apps/client/src/ports/client-port";
import {
  DAY_READING_PAPERS,
  NIGHT_READING_PAPERS,
  resolveReadingPaperPalette,
  markStrength,
  type NightReadingPaper,
} from "../apps/client/src/lib/v3-tokens";

vi.mock("@/reader/mark-ranges", () => import("../apps/client/src/reader/mark-ranges"));

it("invalidates a released chapter immediately and isolates books and rebound generations", () => {
  const sessions = readerWindowBindings();
  const bind = (book: string, token: string) =>
    sessions.bind(book, {
      windowId: token,
      windowGeneration: token,
      chapters: [
        {
          index: 0,
          key: "a",
          title: "",
          html: "",
          paragraphs: [],
          wordCount: 0,
          windowGeneration: token,
        },
      ],
    }).chapters![0]!;
  const old = bind("one", "1"),
    other = bind("two", "1"),
    next = bind("one", "2");
  sessions.release("one", "1");
  sessions.release("one", "1");
  expect(old.windowInvalidated?.aborted).toBe(true);
  expect(other.windowInvalidated?.aborted).toBe(false);
  expect(next.windowInvalidated?.aborted).toBe(false);
});

it("accepts contiguous fixed containers and rejects overlapping paragraph ranges", () => {
  const container = { start: 0, endExclusive: 2, box: { x: 80, y: 150 } };
  const fixedFlow = { canvas: { width: 900, height: 1200 }, containers: [container] };
  const value = {
    manifest: { version: 1, styles: {}, fontRefs: [] },
    fonts: {},
    layout: { paragraphs: {}, fixedFlow },
  };
  expect(publisherChapterSchema.safeParse(value).success).toBe(true);
  fixedFlow.containers.push({ ...container, start: 1 });
  expect(publisherChapterSchema.safeParse(value).success).toBe(false);
});

it("suspends legacy and precise fields, restores them and supports a destructive reset", () => {
  expect(base.pageTurnMode).toBe("slide");
  expect(migrateReaderTypographyV1({}).navigation.turnMode).toBe("slide");
  expect(migrateReaderTypographyV1({ pageTurnMode: "cover" }).navigation.turnMode).toBe("cover");
  const saved = applyBookTypographyPatch(null, {
    marginLevel: "wide",
    fontSizePx: 21,
    typographyV2: { version: 2, font: { size: 31.5 }, navigation: { turnMode: "cover" } },
  });
  expect(activeBookTypography(saved)).toEqual(saved);
  const paused = applyBookTypographyPatch(saved, { enabled: false });
  expect(paused).toEqual({ ...saved, enabled: false });
  expect(resolveTypography(base, activeBookTypography(paused))).toEqual(resolveTypography(base));
  const resumed = applyBookTypographyPatch(paused, { enabled: true });
  expect(resolveTypography(base, activeBookTypography(resumed))).toMatchObject({
    marginPreset: "wide",
    fontSizePx: 31.5,
    pageTurnMode: "cover",
  });
  expect(applyBookTypographyPatch(resumed, null)).toBeNull();
});

it("keeps Capacitor mark payloads at their four original fields", () => {
  type Mark = Extract<ReaderCommand, { type: "marks" }>["marks"][number];
  expectTypeOf<keyof Mark>().toEqualTypeOf<"id" | "locator" | "color" | "style">();
});

function luminance(hex: string) {
  const [r, g, b] = hex
    .slice(1)
    .match(/../g)!
    .map((x) => parseInt(x, 16) / 255)
    .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}
function contrast(a: string, b: string) {
  const x = luminance(a),
    y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

it("protects body and quote inks on day, dark, DK2 and all three dim levels", () => {
  const palettes = [
    ...DAY_READING_PAPERS.map((p) => ({ ...p, strength: 24 })),
    ...NIGHT_READING_PAPERS.flatMap((p) =>
      ([0, 15, 30, 45] as const).map((extraDim) => {
        const paper = resolveReadingPaperPalette({
          isDark: true,
          dayPaper: "washi",
          nightPaper: p.key as NightReadingPaper,
          extraDim,
        });
        return { ...paper, strength: markStrength(paper) };
      }),
    ),
    { sheet: "#f4e7da", ink1: "#26221f", ink2: "#514C47", strength: 24 },
    { sheet: "#0b0b0c", ink1: "#ececed", ink2: "#b4b5b7", strength: 10 },
  ];
  for (const paper of palettes)
    for (const color of [
      paper.sheet,
      paper.ink1,
      "#000000",
      "#FFFFFF",
      "#0000ff",
      "#ff0000",
      "#00ff00",
      "#ffff00",
      "#afb6c3",
      "#514C47",
    ]) {
      const { fill, stroke } = resolveCustomMark(
        normalizeCustomMarkColor(color),
        paper,
        paper.strength,
      );
      expect(contrast(fill, paper.ink1)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(fill, paper.ink2)).toBeGreaterThanOrEqual(4.5);
      expect(fill.toLowerCase()).not.toBe(paper.sheet.toLowerCase());
      expect(contrast(stroke, fill)).toBeGreaterThanOrEqual(3);
      expect(contrast(stroke, paper.sheet)).toBeGreaterThanOrEqual(3);
    }
});

describe("scope-stable HTML marks", () => {
  it("distinguishes preset, legacy hex and explicit custom paints after a theme change", () => {
    const text = "天地玄黄";
    const marks = updateLocalMarks([], 0, 1, "blue");
    const next = updateLocalMarks(marks, 1, 2, { customColor: "#a5adba" });
    const anchored = anchorLocalMarks(text, updateLocalMarks(next, 2, 3, "#afb6c3"));
    expect(anchored.map((m) => localMarkHex(m, true))).toEqual(["#afb6c3", "#a5adba", "#afb6c3"]);
    expect(anchored.map((m) => localMarkHex(m, false))).toEqual(["#a5adba", "#a5adba", "#a5adba"]);
    expect(anchored[2]?.color).toBe("blue");
  });
  it("relocates UTF-16 quotes after edits and rebuilds context after a split", () => {
    const text = "甲𠮷乙丙丁戊";
    expect(localMarkKey("one")).not.toEqual(localMarkKey("two"));
    const stored = anchorLocalMarks(text, updateLocalMarks([], 3, 6, "red"));
    expect(stored[0]).toMatchObject({ quote: "乙丙丁", prefix: "甲𠮷", suffix: "戊" });
    expect(restoreLocalMarks(text, stored).marks[0]?.start).toBe(3);
    const revised = "改" + text;
    const moved = restoreLocalMarks(revised, stored).marks;
    expect(moved[0]).toMatchObject({ start: 4, end: 7 });
    expect(restoreLocalMarks(text.replace("甲", "新"), stored).marks[0]?.start).toBe(3);
    const split = anchorLocalMarks(revised, updateLocalMarks(moved, 5, 6, null));
    expect(split.map((m) => m.quote)).toEqual(["乙", "丁"]);
  });
  it("does not guess at stale offsets, missing quotes or duplicate contexts", () => {
    const stored = anchorLocalMarks("甲乙丙", updateLocalMarks([], 1, 2, "green"));
    for (const text of ["甲丁丙", "甲乙丙甲乙丙", "丁乙戊"]) {
      expect(restoreLocalMarks(text, stored)).toEqual({ marks: [], orphans: stored });
    }
    expect(restoreLocalMarks("乙甲乙丙", stored).marks[0]?.start).toBe(2);
  });
});

it("migrates exact legacy ranges, repaints an opaque fill, and removes only its own highlights", () => {
  const store = new Map<string, string>();
  const text = {
    data: "月照长街",
    get length() {
      return this.data.length;
    },
    parentElement: { closest: () => null },
  };
  const root = { parentElement: null, contains: () => true } as unknown as HTMLElement;
  const highlights = new Map<string, unknown>([["existing", true]]);
  const old = localMarkKey("demo", text.data);
  store.set(old, JSON.stringify([{ start: 1, end: 3, color: "#a5adba" }]));
  let rule = "";
  let dark = false;
  const starts: number[] = [];
  vi.stubGlobal("CSS", { highlights });
  vi.stubGlobal("Highlight", Set);
  vi.stubGlobal(
    "CSSStyleSheet",
    class {
      replaceSync(css: string) {
        rule = css;
      }
    },
  );
  vi.stubGlobal(
    "MutationObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("NodeFilter", { SHOW_TEXT: 4 });
  vi.stubGlobal(
    "Range",
    class {
      setStart(_: unknown, at: number) {
        starts.push(at);
      }
      setEnd() {}
    },
  );
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
    removeItem: (k: string) => store.delete(k),
  });
  vi.stubGlobal("document", {
    adoptedStyleSheets: [],
    createTreeWalker() {
      const nodes = [text];
      return { nextNode: () => nodes.shift() };
    },
  });
  vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
  try {
    const attached = attachLocalMarks(root, "demo", () =>
      dark
        ? { dark, sheet: "#0b0b0c", ink1: "#ececed", ink2: "#b4b5b7", strength: 10 }
        : { dark, sheet: "#f4e7da", ink1: "#26221f", ink2: "#514C47", strength: 24 },
    )!;
    expect(store.has(old)).toBe(false);
    expect(JSON.parse(store.get(localMarkKey("demo"))!)[0]).toMatchObject({
      quote: "照长",
      color: "blue",
    });
    expect(rule).toMatch(/background-color:#[0-9a-f]{6};/i);
    const light = rule;
    dark = true;
    text.data = "夜" + text.data;
    attached.refresh();
    expect(starts).toEqual([1, 2]);
    expect(rule).not.toBe(light);
    expect(rule).not.toContain("transparent");
    expect(highlights.size).toBe(2);
    attached.dispose();
    expect([...highlights.keys()]).toEqual(["existing"]);
    expect(document.adoptedStyleSheets).toHaveLength(0);
  } finally {
    vi.unstubAllGlobals();
  }
});

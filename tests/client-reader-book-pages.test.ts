import { readFileSync } from "node:fs";
import type { ReaderCatalog } from "@powlshaw/contracts";
import { expect, it } from "vitest";
import { detectPlatform } from "../apps/client/src/lib/platform";
import { resolveTypography, typographyVars } from "../apps/client/src/lib/typography";
import type { ReaderChapter, ReaderTypographyPrefs } from "../apps/client/src/ports/types";
import { BookWindow } from "../apps/client/src/reader/book-window";
import { computeLogicalCounts, findCurrentTocPath } from "../apps/client/src/reader/logicalToc";
import {
  folioPreference,
  formatFolio,
  measureBookPages,
  measureWorkPages,
  pageNumbers,
} from "../apps/client/src/reader/book-pages";

const toc = [900, 450, 1350, 1800, 0].map((wordCount, index) => ({
  index,
  key: String(index),
  title: String(index),
  wordCount,
}));
function body(index: number): ReaderChapter {
  const entry = toc[index]!;
  return {
    ...entry,
    html: "",
    paragraphs: [{ index: 0, id: "p", text: "字".repeat(entry.wordCount) }],
  };
}

it("keeps measured leaves when a window evicts a chapter and isolates changed layouts", async () => {
  const view = new BookWindow(
    {
      loadBookChapters: async () => [],
      loadBookWindow: async (_, request) =>
        request.mode === "contents" ? { toc } : { toc, chapters: [body(request.chapterIndex)] },
    },
    "window",
  );
  await view.open({ mode: "open", chapterIndex: 0 });
  expect(view.chapters[2]).toMatchObject({ deferred: true, wordCount: 1350 });
  // 450 characters per leaf, unknown chapter uses the median (1125).
  expect(measureBookPages("window", view.chapters, 0, "A", 2)).toMatchObject({
    before: 0,
    chapterTotal: 2,
    bookTotal: 13,
    estimated: true,
    chapterPages: [2, 1, 3, 4, 3],
  });
  for (const index of [1, 2, 3]) {
    await view.load(index);
    view.activate(index);
  }
  expect(view.chapters[0]?.deferred).toBe(true);
  // At 900 characters per leaf chapter zero would be one leaf without the cache.
  expect(measureBookPages("window", view.chapters, 3, "A", 2).before).toBe(5);
  expect(measureBookPages("window", view.chapters, 3, "B", 2).before).toBe(4);
  expect(measureBookPages("another", view.chapters, 3, "A", 2).before).toBe(4);
  view.close();
});

it("keeps all 125 physical page weights when the catalog groups them into 26 chapters", async () => {
  const physical = Array.from({ length: 125 }, (_, index) => ({
    index,
    key: `spine-${index}`,
    title: index === 124 ? "第26章" : index % 5 === 0 ? `第${index / 5 + 1}章` : "续页",
    wordCount: 450,
  }));
  const starts = physical.filter((item) => item.title !== "续页");
  const logicalToc: ReaderCatalog = {
    version: 1,
    generation: 7,
    chapterCount: 26,
    nodes: starts.map(({ key, index, title }, order) => ({
      id: `chapter-${order}`,
      parentId: null,
      order,
      depth: 0,
      kind: "chapter",
      title,
      titleSource: "nav",
      target: { chapterKey: key, chapterIndex: index },
      defaultCollapsed: false,
      countAsChapter: true,
    })),
  };
  const current = { ...body(1), ...physical[81]! };
  const view = new BookWindow(
    {
      loadBookChapters: async () => [],
      loadBookWindow: async () => ({ toc: physical, logicalToc, chapters: [current] }),
    },
    "logical-pages",
  );
  try {
    await view.open({ mode: "open", chapterIndex: current.index });
    expect(view.chapters).toHaveLength(125);
    expect(computeLogicalCounts(view.logicalToc)).toEqual({
      chapterCount: 26,
      sectionCount: 0,
      nodeCount: 26,
    });
    const position = { chapterKey: current.key, chapterIndex: current.index };
    expect(findCurrentTocPath(view.logicalToc, position).currentNode?.title).toBe("第17章");
    const pages = measureBookPages("logical-pages", view.chapters, current.index, "A", 1);
    expect(pages.chapterPages).toEqual(Array(125).fill(1));
    expect(pageNumbers(pages, 0, false)).toMatchObject({ bookPage: 82, bookTotal: 125 });
  } finally {
    view.close();
  }
});

it("counts image blocks and paragraph breaks and falls back when no weights are known", () => {
  const image = { ...body(4), imageUrl: "image" };
  const split = {
    ...body(1),
    paragraphs: Array.from({ length: 26 }, (_, index) => ({ index, id: String(index), text: "" })),
  };
  expect(measureBookPages("illustrations", [image, split, body(0)], 0, "A", 1).bookTotal).toBe(4);
  const empty = { ...body(4), deferred: true as const };
  expect(
    measureBookPages("empty", [body(4), { ...empty, key: "unknown" }], 0, "A", 3).bookTotal,
  ).toBe(6);
});

it("advances and reverses by exactly one leaf and maps scroll endpoints", () => {
  const pages = measureBookPages("turns", [body(0), body(1)], 1, "A", 4);
  expect([0, 1, 2, 3, 2, 1, 0].map((page) => pageNumbers(pages, page, false).bookPage)).toEqual([
    9, 10, 11, 12, 11, 10, 9,
  ]);
  expect([0, 0.5, 1].map((ratio) => pageNumbers(pages, 0, false, ratio).chapterPage)).toEqual([
    1, 3, 4,
  ]);
});

it("carries an odd final spread into the next chapter without a phantom leaf", () => {
  const chapters = [body(0), body(1)];
  const first = measureBookPages("spread", chapters, 0, "wide", 5);
  expect([0, 1, 2].map((page) => pageNumbers(first, page, true).bookPage)).toEqual([1, 3, 5]);
  const next = measureBookPages("spread", chapters, 1, "wide", 3);
  expect(pageNumbers(next, 0, true)).toMatchObject({ bookPage: 6, bookTotal: 8, estimated: false });
});

it("uses the work directory, respects the three modes and migrates saved switches", () => {
  const work = {
    slug: "work",
    wordCount: 1350,
    chapterSlug: "b",
    currentChapter: null,
    toc: [
      { slug: "a", title: "甲", ordinal: 1, isCurrent: false, wordCount: 900 },
      { slug: "b", title: "乙", ordinal: 2, isCurrent: true, wordCount: 450 },
    ],
    paragraphs: body(1).paragraphs,
    sanitizedHtml: "",
  };
  const pages = pageNumbers(measureWorkPages(work, "wide", 3), 1, false);
  expect([null, "on", "book", "chapter", "off", "unknown"].map(folioPreference)).toEqual([
    "book",
    "book",
    "book",
    "chapter",
    "off",
    "book",
  ]);
  expect(formatFolio("book", pages)).toBe("8 / ≈9");
  expect(formatFolio("book", { ...pages, estimated: false })).toBe("8 / 9");
  expect(formatFolio("chapter", pages)).toBe("2 / 3");
  expect(formatFolio("off", pages)).toBeNull();
  expect(formatFolio("chapter", pages, 70)).toBe("70%");
  expect(formatFolio("book", pages, 70)).toBe("8 / ≈9");
  const single = pageNumbers(measureWorkPages({ ...work, toc: [] }, "wide", 3), 1, false);
  expect(formatFolio("book", single)).toBe(formatFolio("chapter", single));
});

const source = (path: string) => readFileSync("apps/client/src/" + path, "utf8");
it.each([
  ["ios", 14, 14, 30, 24, 12],
  ["android", 16, 22, 32, 26, 14],
  ["windows", 24, 32, 36, 30, 20],
  ["macos", 26, 34, 38, 32, 22],
  ["linux", 22, 30, 36, 30, 20],
] as const)(
  "resolves %s and its reading insets",
  (platform, top, hidden, header, bottom, quiet) => {
    expect(
      detectPlatform({
        __PS_PLATFORM__: platform,
        __PS_MOBILE_OS__: "android",
        navigator: { platform: "Win32" },
      }),
    ).toBe(platform);
    const rule = source("reader/reader.css")
      .split(`:root[data-platform="${platform}"] {`)[1]!
      .split("}")[0]!;
    for (const [name, value] of Object.entries({
      top,
      [platform === "android" ? "top-immersive" : "top-fullscreen"]: hidden,
      header,
      bottom,
      "bottom-quiet": quiet,
    }))
      expect(rule).toContain(`--ps-reader-pad-${name}: ${value}px`);
  },
);

it("prefers native hints and distinguishes mobile browsers from their desktop identifiers", () => {
  expect(detectPlatform({ __PS_MOBILE_OS__: "ios", navigator: { platform: "Linux" } })).toBe("ios");
  expect(detectPlatform({ navigator: { platform: "Linux", userAgent: "Android" } })).toBe(
    "android",
  );
  expect(detectPlatform({ navigator: { platform: "MacIntel", maxTouchPoints: 5 } })).toBe("ios");
  expect(detectPlatform({ navigator: { userAgentData: { platform: "macOS" } } })).toBe("macos");
  expect(detectPlatform({ navigator: {} })).toBe("windows");
});

it("keeps explicit margins even at zero or the former numeric defaults", () => {
  const prefs = { fontKey: "default", marginPreset: "standard" } as ReaderTypographyPrefs;
  const auto = resolveTypography(prefs);
  expect(typographyVars(auto)).not.toHaveProperty("--type-top");
  expect(typographyVars(auto)).not.toHaveProperty("--type-bottom");
  const global = resolveTypography({
    ...prefs,
    typographyV2: { version: 2, layout: { margins: { top: 32, bottom: 30 } } },
  });
  expect(typographyVars(global)).toMatchObject({ "--type-top": "32px", "--type-bottom": "30px" });
  const local = resolveTypography(global, {
    typographyV2: { version: 2, layout: { margins: { top: 0 } } },
  });
  expect(typographyVars(local)).toMatchObject({ "--type-top": "0px", "--type-bottom": "30px" });
});

it("removes the member tag and sends the allowlisted homepage through the client port", () => {
  expect(source("features/profile/ProfileIdentityCard.tsx")).not.toContain("破晓成员");
  const settings = source("features/profile/SettingsSheets.tsx");
  expect(settings).toContain('title="前往破晓主站"');
  expect(settings).toContain('hint="powlshaw.com · 访问网站参与正赛、活动与评论"');
  expect(settings).toContain('onOpenExternalUrl("https://powlshaw.com/")');
  expect(source("App.tsx")).toContain("onOpenExternalUrl={(url) => port.openExternalUrl(url)}");
});

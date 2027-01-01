import { describe, expect, it, beforeEach } from "vitest";
import {
  buildWholeBookProgressSnapshot,
  formatWholeBookFolio,
  formatWholeBookPercent,
  resolveFractionToBookTarget,
  resolveOpticalFontSize,
} from "../packages/reader-core/src/progress";
import {
  pickDeviceLocalTypographyOverride,
  pickSyncableTypographyOverride,
} from "../packages/contracts/src/reader/typography";
import { publisherPresentation } from "../apps/client/src/reader/publisherStyles";
import {
  canonicalFamilyName,
  groupLocalFaces,
  type LocalFace,
} from "../apps/client/src/lib/local-fonts";
import {
  filterNotes,
  noteMetaKey,
  noteSearch,
  notesJson,
  notesMarkdown,
  notesPlainText,
} from "../apps/client/src/features/profile/notesIndex";
import type { ReaderChapter, ReaderHighlightMark } from "../apps/client/src/ports/types";

describe("v3.5 whole-book page progress snapshot (#16)", () => {
  const chapterPages = [15, 74, 40, 50, 10]; // total = 189

  it("matches 15 / 189 to 7.9% instead of equal-weight 20%", () => {
    const snap = buildWholeBookProgressSnapshot({
      chapterOrdinal: 0,
      chapterPages,
      pageIndex: 14,
      spread: false,
      isEstimated: false,
      isFinished: false,
    });
    expect(snap.bookPage).toBe(15);
    expect(snap.bookTotal).toBe(189);
    expect(snap.percent).toBe(7.9);
    expect(formatWholeBookPercent(snap.percent)).toBe("7.9%");
    expect(formatWholeBookFolio(snap, "book")).toBe("15 / 189");
  });

  it("shows ≈ when estimated and 15–16 in two-column spread", () => {
    const snap = buildWholeBookProgressSnapshot({
      chapterOrdinal: 0,
      chapterPages: [20, 74, 40, 50, 5],
      pageIndex: 7, // spread left page = 7*2+1 = 15, right page = 16
      spread: true,
      isEstimated: true,
      isFinished: true,
    });
    expect(snap.bookPage).toBe(15);
    expect(snap.spreadEndBookPage).toBe(16);
    expect(formatWholeBookFolio(snap, "book")).toBe("15–16 / ≈189");
    // Re-reading earlier pages keeps isFinished independent of current percent.
    expect(snap.isFinished).toBe(true);
    expect(snap.percent).toBeLessThan(20);
  });

  it("binary-searches cumulative chapter pages when dragging scrubber to 50%", () => {
    const target = resolveFractionToBookTarget(chapterPages, 0.5);
    // 50% of 189 = 95 -> Ch0 (1..15), Ch1 (16..89), Ch2 (90..129) -> Ch2 page 6
    expect(target.bookPage).toBe(95);
    expect(target.chapterOrdinal).toBe(2);
    expect(target.chapterPage).toBe(6);
  });
});

describe("v3.5 optical sizing & device/cloud layered typography (#4, #14, #15)", () => {
  it("applies opticalScale and clamps custom font scale to 0.88–1.15", () => {
    expect(resolveOpticalFontSize(18, 1.05, 1)).toBe(18.9);
    expect(resolveOpticalFontSize(18, 1.0, 2.0)).toBe(20.7); // clamped to 1.15
    expect(resolveOpticalFontSize(18, 1.0, 0.5)).toBe(15.84); // clamped to 0.88
  });

  it("splits device-local layout fields from cloud-syncable reading habits", () => {
    const full = {
      version: 2 as const,
      font: {
        family: "wenkai" as const,
        size: 22,
        weight: 500,
        publisherMode: "smart" as const,
      },
      paragraph: { lineHeight: 1.9, firstLineIndent: 2 },
      layout: {
        margins: { left: 40, right: 40, top: 28, bottom: 28 },
        columns: "double" as const,
        writingDirection: "horizontal" as const,
      },
      navigation: { turnMode: "slide" as const, motionSpeed: "fast" as const },
    };
    const syncable = pickSyncableTypographyOverride(full);
    const local = pickDeviceLocalTypographyOverride(full);
    expect(syncable.font).toEqual({ family: "wenkai", weight: 500, publisherMode: "smart" });
    expect(syncable.layout).toEqual({ writingDirection: "horizontal" });
    expect(syncable.navigation).toBeUndefined();
    expect(local.font).toEqual({ size: 22 });
    expect(local.layout?.columns).toBe("double");
    expect(local.navigation?.turnMode).toBe("slide");
  });

  it("unifies body and blockquote font/size in smart mode while keeping heading hierarchy", () => {
    const ch: ReaderChapter = {
      key: "c1",
      index: 0,
      title: "第一章",
      wordCount: 50,
      html: "",
      paragraphs: [
        { id: "0", index: 0, text: "普通正文段落。" },
        { id: "1", index: 1, text: "在长达三个世纪的殖民时期里，引文段落。" },
        { id: "2", index: 2, text: "小节标题" },
      ],
      publisher: {
        manifest: {
          version: 1,
          fontRefs: [],
          styles: {
            body: { fallbackFamily: "serif", relativeFontSize: 0.9 },
            quote: { semanticRole: "quote", fallbackFamily: "cursive", relativeFontSize: 1.35 },
            h2: { semanticRole: "heading", relativeFontSize: 1.3 },
          },
        },
        fonts: {},
        layout: {
          paragraphs: {
            0: { styleId: "body" },
            1: { styleId: "quote" },
            2: { styleId: "h2" },
          },
        },
      },
    };
    const smart = publisherPresentation(ch, "smart")!;
    // Quote no longer inherits cursive or oversized 1.35em font; flow group owns horizontal inset
    expect(smart.paragraphs.get(1)?.line.fontFamily).toBeUndefined();
    expect(smart.paragraphs.get(1)?.line.fontSize).toBeUndefined();
    expect(smart.groups[0]?.style.paddingInline).toBe("1.1em");
    expect(smart.cursive).toBe(false);
    // Heading keeps clean semantic scale
    expect(smart.paragraphs.get(2)?.line.fontSize).toBe("1.24em");
    expect(smart.paragraphs.get(2)?.line.fontWeight).toBe(600);
  });
});

describe("v3.5 font family grouping (#10)", () => {
  it("groups multi-weight faces of the same family into one unified family entry", () => {
    const faces: LocalFace[] = [
      {
        family: "Source Han Serif SC Light",
        fullName: "Source Han Serif SC Light",
        style: "Light",
        weight: 300,
      },
      {
        family: "Source Han Serif SC",
        fullName: "Source Han Serif SC Regular",
        style: "Regular",
        weight: 400,
      },
      {
        family: "Source Han Serif SC Bold",
        fullName: "Source Han Serif SC Bold",
        style: "Bold",
        weight: 700,
      },
    ];
    expect(canonicalFamilyName("Source Han Serif SC Light")).toBe("Source Han Serif SC");
    const groups = groupLocalFaces(faces);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.family).toBe("Source Han Serif SC");
    expect(groups[0]!.weights).toEqual([300, 400, 700]);
  });
});

describe("v3.5 notes workspace filtering and multi-format exports (#13)", () => {
  const sampleMarks: ReaderHighlightMark[] = [
    {
      id: "m1",
      partition: "personal",
      bookId: "b1",
      bookTitle: "看不见的城市",
      bookAuthor: "卡尔维诺",
      chapterIndex: 0,
      chapterKey: "ch1",
      chapterTitle: "城市与记忆",
      paragraphIndex: 2,
      startUtf16: 0,
      endUtf16: 12,
      exact: "城市不会泄露自己的过去。",
      prefix: "",
      suffix: "",
      note: "结构对称的开篇。",
      color: "red",
      style: "wave",
      visibility: "private_self",
      anchorState: "attached",
      createdAt: "2026-12-28T10:00:00Z",
      updatedAt: "2026-12-29T10:00:00Z",
    },
    {
      id: "m2",
      partition: "personal",
      bookId: "b1",
      bookTitle: "看不见的城市",
      bookAuthor: "卡尔维诺",
      chapterIndex: 1,
      chapterKey: "ch2",
      chapterTitle: "城市与欲望",
      paragraphIndex: 0,
      startUtf16: 0,
      endUtf16: 8,
      exact: "记忆是冗余的。",
      prefix: "",
      suffix: "",
      note: "",
      color: "gray",
      customColor: "#7a9e9f",
      style: "fill",
      visibility: "private_self",
      anchorState: "detached",
      createdAt: "2026-12-20T10:00:00Z",
      updatedAt: "2026-12-20T10:00:00Z",
    },
  ];

  beforeEach(() => {
    // Pure in-memory tests need no DOM localStorage
  });

  it("filters by custom color, wave style, tag, starred, and unanchored", () => {
    const meta = {
      [noteMetaKey(sampleMarks[0]!)]: { starred: true, tags: ["结构", "意象"] },
    };
    const customHits = filterNotes(sampleMarks, {
      book: "",
      color: "custom",
      kind: "all",
      meta,
      search: noteSearch(""),
    });
    expect(customHits.map((m) => m.id)).toEqual(["m2"]);

    const tagHits = filterNotes(sampleMarks, {
      book: "",
      color: "all",
      style: "wave",
      tag: "结构",
      collection: "starred",
      kind: "noted",
      meta,
      search: noteSearch(""),
    });
    expect(tagHits.map((m) => m.id)).toEqual(["m1"]);

    const unanchoredHits = filterNotes(sampleMarks, {
      book: "",
      color: "all",
      collection: "unanchored",
      kind: "all",
      meta,
      search: noteSearch(""),
    });
    expect(unanchoredHits.map((m) => m.id)).toEqual(["m2"]);
  });

  it("exports Markdown, TXT, and JSON with configurable fields", () => {
    const meta = { [noteMetaKey(sampleMarks[0]!)]: { starred: true, tags: ["结构"] } };
    const md = notesMarkdown(
      [sampleMarks[0]!],
      { includeQuotes: true, includeTagsAndStyle: true },
      meta,
    );
    expect(md).toContain("看不见的城市");
    expect(md).toContain("结构对称的开篇");
    expect(md).toContain("#结构");

    const txt = notesPlainText(
      [sampleMarks[0]!],
      { includeQuotes: false, includeMeta: true },
      meta,
    );
    expect(txt).not.toContain("城市不会泄露自己的过去");
    expect(txt).toContain("笔记：结构对称的开篇。");

    const json = JSON.parse(
      notesJson([sampleMarks[0]!], { includeQuotes: true, includeTagsAndStyle: true }, meta),
    );
    expect(json.count).toBe(1);
    expect(json.items[0].tags).toEqual(["结构"]);
    expect(json.items[0].starred).toBe(true);
  });
});

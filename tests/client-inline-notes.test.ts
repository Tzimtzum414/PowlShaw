import { describe, expect, it } from "vitest";
import {
  isNoteMarker,
  verifiedFootnotes,
  segmentInlineFootnotes,
  type InlineFootnote,
} from "../apps/client/src/reader/InlineNote";
import { hasExplicitLineBreaks } from "../apps/client/src/reader/useReadingFocus";

const note = (id: string, startUtf16?: number, endUtf16?: number): InlineFootnote => ({
  id,
  label: id,
  body: `${id} body`,
  ...(startUtf16 === undefined ? {} : { startUtf16 }),
  ...(endUtf16 === undefined ? {} : { endUtf16 }),
});

describe("inline reader notes", () => {
  it("preserves UTF-16 text length with CJK and surrogate pairs", () => {
    const text = "春天🌱的风吹过湖面";
    const first = { ...note("a", 2, 6), label: "🌱的风" };
    const second = { ...note("b", 5, 8), label: "风吹过" };
    const result = segmentInlineFootnotes(text, verifiedFootnotes(text, [first, second]));
    expect(result.segments.map((segment) => segment.text).join("")).toBe(text);
    expect(result.segments.reduce((sum, segment) => sum + segment.text.length, 0)).toBe(
      text.length,
    );
    expect(
      result.segments.find((segment) => segment.start === 5)?.notes.map((item) => item.id),
    ).toEqual(["a", "b"]);
  });

  it("carries EPUB and Markdown destinations only across still-matching label ranges", () => {
    for (const label of ["※", "〔1〕", "[^书]", "⑳"]) {
      const run = {
        ...note(label, 2, 2 + label.length),
        kind: "citation" as const,
        targetChapterIndex: 0,
        targetParagraphIndex: 3,
      };
      expect(isNoteMarker(run)).toBe(true);
      expect(isNoteMarker({ ...run, label: "书名" })).toBe(false);
      expect(verifiedFootnotes("𠮷" + label, [run])).toEqual([run]);
      expect(verifiedFootnotes("𠮷旧", [run])).toEqual([]);
    }
  });
  it("does not attach stale or incomplete references to the end of the prose", () => {
    const text = "一段正文";
    const missing = note("missing");
    const verified = verifiedFootnotes(text, [
      missing,
      note("invalid", 4, 40),
      note("point-without-end", 2),
      note("stale", 0, 2),
    ]);
    expect(verified).toEqual([missing]);
    const result = segmentInlineFootnotes(text, verified);
    expect(result.fallback).toEqual([missing]);
    expect(result.segments.flatMap((segment) => segment.notes)).toEqual([]);
    expect(result.segments.map((segment) => segment.text).join("")).toBe(text);
  });

  it("keeps a valid point between whole characters and drops one inside a surrogate pair", () => {
    const text = "甲𠮷乙";
    const point = note("①", 3, 3);
    const verified = verifiedFootnotes(text, [note("②", 2, 2), point]);
    expect(verified).toEqual([point]);
    expect(segmentInlineFootnotes(text, verified).segments.map((s) => s.text)).toEqual([
      "甲𠮷",
      "",
      "乙",
    ]);
  });

  it("detects poetry and explicit br breaks for no-indent styling", () => {
    expect(hasExplicitLineBreaks("第一行\n第二行")).toBe(true);
    expect(hasExplicitLineBreaks("第一行<br/>第二行")).toBe(true);
    expect(hasExplicitLineBreaks({ text: "短句", isPoetry: true })).toBe(true);
    expect(hasExplicitLineBreaks("普通段落")).toBe(false);
  });
});

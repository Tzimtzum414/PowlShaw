import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  filterNotes,
  getAllNoteMeta,
  loadLibraryLocalMarks,
  noteMetaKey,
  noteSearch,
  notesJson,
  rememberLibraryWorkMeta,
  setNoteTags,
  toggleNoteStar,
} from "../apps/client/src/features/profile/notesIndex";
import { anchorLocalMarks, localMarkKey } from "../packages/reader-core/src/local-marks";

const text = "序 甲𠮷 乙";
const [mark] = anchorLocalMarks(text, [{ start: 1, end: 6, color: "green" }]);

function writeMarks(scope: string, chapter: string, entries: unknown[]) {
  const key = localMarkKey(JSON.stringify(["library", scope, "work", chapter]));
  localStorage.setItem(key, JSON.stringify(entries));
}

describe("文库个人笔记", () => {
  beforeEach(() => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      get length() {
        return store.size;
      },
      key: (index: number) => [...store.keys()][index] ?? null,
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
    });
  });

  afterEach(() => vi.unstubAllGlobals());

  it("isolates titles, tags and stars at identical locations across accounts and guests", () => {
    for (const scope of ["first", "second", "guest"]) writeMarks(scope, "one", [mark]);
    rememberLibraryWorkMeta("work", "甲本", "甲", "one", "甲章", "first");
    const first = loadLibraryLocalMarks("first")[0]!;
    setNoteTags(first, ["摘录"]);
    toggleNoteStar(first);
    rememberLibraryWorkMeta("work", "乙本", "乙", "one", "乙章", "second");
    const second = loadLibraryLocalMarks("second")[0]!;
    const guest = loadLibraryLocalMarks()[0]!;
    const meta = getAllNoteMeta();
    expect(loadLibraryLocalMarks("first")).toMatchObject([
      { bookTitle: "甲本", bookAuthor: "甲", chapterTitle: "甲章" },
    ]);
    expect(second.bookTitle).toBe("乙本");
    expect(guest.bookTitle).toBe("work");
    expect(
      filterNotes([first, second, guest], {
        book: "",
        collection: "starred",
        color: "all",
        kind: "all",
        meta,
        search: noteSearch("摘录"),
      }),
    ).toEqual([first]);
    expect(meta[noteMetaKey(second)]).toBeUndefined();
    expect(meta[noteMetaKey(guest)]).toBeUndefined();
    expect(notesJson([second], {}, meta)).not.toContain("摘录");
    expect(notesJson([first], {}, meta)).not.toContain("first");
  });

  it("ignores malformed entries and preserves exact UTF-16 ranges in subsequent chapters", () => {
    writeMarks("first", "one", [null, { ...mark, start: -1 }, { ...mark, end: 8 }, mark]);
    writeMarks("first", "two", [mark]);
    const marks = loadLibraryLocalMarks("first");
    expect(marks.map((m) => m.chapterKey).sort()).toEqual(["one", "two"]);
    for (const entry of marks) {
      expect(entry.exact).toBe(text.slice(entry.startUtf16, entry.endUtf16));
    }
  });
});

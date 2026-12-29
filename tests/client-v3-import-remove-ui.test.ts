import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { isCoReadingSubmissionEligible } from "../apps/client/src/features/bookshelf/BookActionSheet";
import {
  filesWithImportProgress,
  formatRemoveOutcomeNotice,
  importFailureMessage,
  importFailureNotice,
} from "../apps/client/src/features/bookshelf/bookshelf-import";
import {
  areAllVisibleSelected,
  buildShelfResults,
  filterAndSortBooks,
  formatBookLabel,
  formatBookSize,
  progressLabel,
  pruneSelection,
} from "../apps/client/src/features/bookshelf/bookshelf-state";
import type {
  BookRemoveResult,
  CoReadingSourceFormat,
  ShelfBook,
} from "../apps/client/src/ports/types";

vi.mock("@/components/primitives", () => ({
  AsyncActionButton: () => null,
  Icon: () => null,
  WarmDrawer: () => null,
}));
vi.mock("@/features/coreading/readingDownloadFailure", () => ({
  readingDownloadFailure: () => "",
}));

describe("bookshelf import failures", () => {
  const archive = "压缩包已损坏或格式异常，请重新下载";
  const permission = "没有读取权限，请授权后重试";
  const storage = "设备剩余空间不足，请清理后重试";
  const busy = "书库正在处理其他任务，请稍后重试";
  const unreadable = "未解析出可读章节或页面";

  it.each([
    ["import_drm_protected", "文件已加密（DRM），无法导入"],
    ["import_permission_denied", permission],
    ["import_empty_file", "文件没有可读内容"],
    ["import_no_book", "文件没有可读内容"],
    ["import_file_too_large", "文件过大，单个文件不能超过 512 MiB"],
    ["import_unsupported_format", "不支持此文件格式"],
    ["import_directory_unsupported", "无法导入文件夹，请选择书籍文件"],
    ["import_corrupt_archive", archive],
    ["import_corrupted_archive", archive],
    ["import_archive_corrupt", archive],
    ["import_corrupt_zip", archive],
    ["import_invalid_archive", archive],
    ["import_invalid_zip", archive],
    ["import_storage_full", storage],
    ["import_db_busy", busy],
    ["import_cancelled", "已取消导入"],
    ["import_file_changed", "导入过程中原文件被修改，请重试"],
    ["import_no_readable_content", unreadable],
    ["import_duplicate", "书架中已有这本书"],
    ["import_file_not_found", "找不到文件，请重新选择"],
    ["native_required", "请在 PowlShaw 客户端导入"],
  ])("translates %s into its specific reader-facing message", (code, expected) => {
    expect(importFailureMessage(code)).toBe(expected);
  });

  it.each([
    ["write failed: ENOSPC", storage],
    ["No space left on device", storage],
    ["SQLITE_BUSY", busy],
    ["database is locked", busy],
    ["EACCES", permission],
    ["NotAllowedError: read", permission],
    ["EPERM", permission],
    ["Permission denied", permission],
    ["access denied", permission],
    ["CRC32 mismatch", archive],
    ["invalid zip", archive],
    ["corrupted archive", archive],
    ["no chapters", unreadable],
    ["no readable pages", unreadable],
    ["import_failed: IMPORT_DB_BUSY (EACCES)", busy],
    ["import_failed: enospc", storage],
  ])("normalizes wrapped or native errors such as %s", (reason, expected) => {
    expect(importFailureMessage(reason)).toBe(expected);
  });

  it("does not expose diagnostics or match substrings of unknown codes", () => {
    expect(importFailureMessage("import_duplicate_extra XENOSPC")).toBe(
      "导入失败，请检查文件和剩余空间",
    );
  });

  it("gives space guidance for Windows disk errors and recognizes an accompanying ENOSPC", () => {
    // The bare Windows symbol currently uses the generic file-and-space fallback.
    expect(importFailureMessage("ERROR_DISK_FULL")).toBe("导入失败，请检查文件和剩余空间");
    expect(importFailureMessage("ERROR_DISK_FULL (112): ENOSPC")).toBe(storage);
  });

  it("keeps same-named files separate and prioritizes specific codes over native diagnostics", () => {
    const notice = importFailureNotice({
      importedCount: 0,
      failures: [
        { name: "同名.txt", reason: "database is locked" },
        { name: "同名.txt", reason: "import_cancelled: database is locked" },
        { name: "同名.txt", reason: "import_file_changed: ENOSPC" },
      ],
    });
    expect(notice.split("\n")).toEqual([
      "3 个文件未导入",
      `同名.txt · ${busy}`,
      "同名.txt · 已取消导入",
      "同名.txt · 导入过程中原文件被修改，请重试",
    ]);
  });

  it("retains every ordered detail beyond the first ten failures in a large import", () => {
    const batch = Array.from({ length: 128 }, (_, index) => ({
      name: `卷${index + 1}.epub`,
      reason: "ENOSPC",
    }));
    const notice = importFailureNotice({ importedCount: 2, failures: batch });
    expect(notice.split("\n")).toEqual([
      "已导入 2 本书，另有 128 个文件未导入",
      ...batch.map(({ name }) => `${name} · ${storage}`),
    ]);
  });

  const failures = [
    { name: " 甲\r\n卷\u2028一\u2029上.epub ", reason: "CRC32 mismatch" },
    { name: "乙.txt", reason: "import_duplicate" },
  ];
  const rows = "甲 卷 一 上.epub · 压缩包已损坏或格式异常，请重新下载\n乙.txt · 书架中已有这本书";

  it("keeps one ordered detail row per failure after a partial import", () => {
    expect(importFailureNotice({ importedCount: 3, failures })).toBe(
      `已导入 3 本书，另有 2 个文件未导入\n${rows}`,
    );
  });

  it("omits the success prefix when every file failed", () => {
    expect(importFailureNotice({ importedCount: 0, failures })).toBe(`2 个文件未导入\n${rows}`);
  });

  it("keeps completed imports and explains cancelled files without inventing failures", () => {
    const report = {
      cancelled: true,
      importedCount: 1,
      failures: [{ name: "丙.txt", reason: "import_cancelled" }],
    };
    expect(importFailureNotice(report)).toBe(
      "已导入 1 本书，另有 1 个文件未导入\n丙.txt · 已取消导入",
    );
    expect(importFailureNotice({ ...report, failures: [] })).toBe("已导入 1 本书");
    expect(importFailureNotice({ ...report, importedCount: 0, failures: [] })).toBe("");
  });

  it("reports a clean batch without a failure heading or trailing newline", () => {
    expect(importFailureNotice({ importedCount: 2, failures: [] })).toBe("已导入 2 本书");
    expect(importFailureNotice({ importedCount: 0, failures: [] })).toBe("");
  });

  it("announces each attempt before yielding the file, including an empty first file", async () => {
    const files = [new File([], "甲.txt"), new File(["乙"], "乙.txt")];
    const events: string[] = [];
    for await (const file of filesWithImportProgress(files, (note) => events.push(note))) {
      events.push(file.name);
    }
    expect(events).toEqual(["正在导入第 1 / 2 本…", "甲.txt", "正在导入第 2 / 2 本…", "乙.txt"]);
  });

  it("uses a single-book note and emits nothing for an empty selection", async () => {
    const file = new File(["甲"], "甲.txt");
    const notes: string[] = [];
    const announce = (note: string) => notes.push(note);
    expect((await filesWithImportProgress([], announce).next()).done).toBe(true);
    expect(notes).toEqual([]);
    expect((await filesWithImportProgress([file], announce).next()).value).toBe(file);
    expect(notes).toEqual(["正在导入书籍…"]);
  });
});

describe("removal outcome notices", () => {
  const empty: BookRemoveResult = {
    removedBookIds: [],
    releasedBookIds: [],
    failedBookIds: [],
    partial: false,
  };

  it("does not warn about unconfirmed deletion when no entries were removed", () => {
    const result = { ...empty, diskFileResults: [], failedDetails: [] };
    expect(formatRemoveOutcomeNotice(result, "delete_with_file")).toStrictEqual({
      message: "书架没有变化",
      tone: "neutral",
    });
  });

  it("counts untitled failures without leaking a book ID, diagnostic or empty title", () => {
    const result = {
      ...empty,
      failedDetails: [
        { bookId: "a", reason: "EACCES" },
        { bookId: "b", title: " \r\n ", reason: "EPERM" },
      ],
    };
    expect(formatRemoveOutcomeNotice(result, "release_copy")).toStrictEqual({
      message: "2 本书处理失败",
      tone: "error",
    });
  });

  it("reconciles mixed entry, release, failure and disk outcomes in one report", () => {
    const result: BookRemoveResult = {
      removedBookIds: ["a", "b", "c", "d", "e", "f"],
      releasedBookIds: ["g"],
      failedBookIds: ["h", "i"],
      partial: true,
      failedDetails: [
        { bookId: "h", title: "未移除", reason: "SQLITE_BUSY" },
        { bookId: "i", reason: "EACCES" },
      ],
      diskFileResults: [
        { bookId: "a", title: "甲", status: "trashed" },
        { bookId: "b", title: "乙", status: "deleted" },
        { bookId: "c", title: "丙", status: "permission_denied" },
        { bookId: "d", title: "丁", status: "unsupported" },
        { bookId: "e", title: "戊", status: "not_found" },
        { bookId: "f", title: "", status: "skipped" },
      ],
    };
    expect(formatRemoveOutcomeNotice(result, "delete_with_file")).toEqual({
      message:
        "已从书架移除 6 本书，已释放 1 本书的本机副本，2 本书处理失败，" +
        "1 个原文件已移入回收站，已删除 1 个原文件，4 个原文件未删除",
      detail: [
        "《未移除》· 未能从书架移除",
        "《丙》· 没有删除权限，磁盘原文件未删除",
        "《丁》· 设备不支持删除原文件，磁盘原文件未删除",
        "《戊》· 找不到磁盘原文件",
        "已跳过删除磁盘原文件",
      ].join("\n"),
      tone: "neutral",
    });
  });

  it.each([1, 3])("confirms removal of %i entries without claiming disk deletion", (count) => {
    const removedBookIds = ["a", "b", "c"].slice(0, count);
    expect(formatRemoveOutcomeNotice({ ...empty, removedBookIds }, "remove_entry")).toEqual({
      message: `已从书架移除 ${count} 本书`,
      tone: "success",
    });
  });

  it.each([1, 3])("reports %i released copies while leaving the entries on the shelf", (count) => {
    const releasedBookIds = ["a", "b", "c"].slice(0, count);
    expect(formatRemoveOutcomeNotice({ ...empty, releasedBookIds }, "release_copy")).toEqual({
      message: `已释放 ${count} 本书的本机副本`,
      tone: "success",
    });
  });

  it("distinguishes trash from permanent deletion in a successful batch", () => {
    const result: BookRemoveResult = {
      ...empty,
      removedBookIds: ["a", "b", "c"],
      diskFileResults: [
        { bookId: "a", title: "甲", status: "trashed" },
        { bookId: "b", title: "乙", status: "deleted" },
        { bookId: "c", title: "丙", status: "trashed" },
      ],
    };
    expect(formatRemoveOutcomeNotice(result, "delete_with_file")).toEqual({
      message: "已从书架移除 3 本书，2 个原文件已移入回收站，已删除 1 个原文件",
      tone: "success",
    });
  });

  it("names each disk issue even when every shelf entry was removed", () => {
    const result: BookRemoveResult = {
      ...empty,
      removedBookIds: ["a", "b", "c", "d", "e"],
      diskFileResults: [
        { bookId: "a", title: "甲", status: "deleted" },
        { bookId: "b", title: " 乙\n卷 ", status: "permission_denied", reason: "EACCES" },
        { bookId: "c", title: "丙", status: "unsupported" },
        { bookId: "d", title: "丁", status: "not_found" },
        { bookId: "e", title: "戊", status: "skipped" },
      ],
    };
    expect(formatRemoveOutcomeNotice(result, "delete_with_file")).toEqual({
      message: "已从书架移除 5 本书，已删除 1 个原文件，4 个原文件未删除",
      detail: [
        "《乙 卷》· 没有删除权限，磁盘原文件未删除",
        "《丙》· 设备不支持删除原文件，磁盘原文件未删除",
        "《丁》· 找不到磁盘原文件",
        "《戊》· 已跳过删除磁盘原文件",
      ].join("\n"),
      tone: "neutral",
    });
  });

  it("warns when a removed entry has no confirmed disk result", () => {
    const result = { ...empty, removedBookIds: ["a"] };
    expect(formatRemoveOutcomeNotice(result, "delete_with_file")).toEqual({
      message: "已从书架移除 1 本书，未收到磁盘原文件的删除结果，请检查原文件",
      tone: "neutral",
    });
  });

  it("counts overlapping failure IDs once and keeps diagnostic reasons out of details", () => {
    const result = {
      ...empty,
      partial: true,
      removedBookIds: ["a"],
      failedBookIds: ["b"],
      failedDetails: [
        { bookId: "b", title: " 乙\r\n卷 ", reason: "SQLITE_BUSY" },
        { bookId: "c", title: "丙", reason: "EACCES" },
      ],
    };
    expect(formatRemoveOutcomeNotice(result, "remove_entry")).toEqual({
      message: "已从书架移除 1 本书，2 本书处理失败",
      detail: "《乙 卷》· 未能从书架移除\n《丙》· 未能从书架移除",
      tone: "neutral",
    });
  });

  it("identifies a partial release without saying a shelf removal failed", () => {
    const result = {
      ...empty,
      partial: true,
      releasedBookIds: ["a"],
      failedBookIds: ["b"],
      failedDetails: [{ bookId: "b", title: "乙", reason: "EPERM" }],
    };
    expect(formatRemoveOutcomeNotice(result, "release_copy")).toEqual({
      message: "已释放 1 本书的本机副本，1 本书处理失败",
      detail: "《乙》· 未能释放本机副本",
      tone: "neutral",
    });
  });

  it("uses error tone if nothing succeeded, even without a partial flag or titles", () => {
    const result = { ...empty, failedBookIds: ["a", "b"] };
    expect(formatRemoveOutcomeNotice(result, "remove_entry")).toEqual({
      message: "2 本书处理失败",
      tone: "error",
    });
  });

  it("distinguishes a no-op from an unexplained partial result", () => {
    expect(formatRemoveOutcomeNotice(empty, "remove_entry")).toEqual({
      message: "书架没有变化",
      tone: "neutral",
    });
    const partial = { ...empty, removedBookIds: ["a"], partial: true };
    expect(formatRemoveOutcomeNotice(partial, "remove_entry")).toEqual({
      message: "已从书架移除 1 本书，部分操作未完成",
      tone: "neutral",
    });
  });
});

function shelfBook(id: string, fields: Partial<ShelfBook>): ShelfBook {
  return {
    id,
    stableIdentity: id,
    origin: "local",
    title: id,
    author: "甲",
    format: "EPUB",
    storageMode: "copy",
    bindingStatus: "ready",
    groupIds: [],
    currentChapterIndex: 0,
    currentChapterTitle: "开篇",
    totalChapters: 10,
    completedChapterKeys: [],
    progressPercent: 0,
    isFinished: false,
    importedAt: "2026-01-01",
    fileSizeBytes: 2048,
    offlineReady: true,
    ...fields,
  };
}

const copy = shelfBook("copy", {
  title: "Delta",
  format: "TXT",
  progressPercent: 80,
  isFinished: true,
});
const released = shelfBook("released", {
  title: "Bravo",
  description: "Garden notes",
  groupIds: ["group-a"],
  localFileReleased: true,
  offlineReady: false,
  progressPercent: 41.7,
  importedAt: "2026-01-02",
  lastOpenedAt: "2026-01-05",
});
const linked = shelfBook("linked", {
  title: "Alpha",
  author: "Unknown author",
  storageMode: "link",
  groupIds: ["group-a"],
  importedAt: "2026-01-04",
});
const shared = shelfBook("shared", {
  origin: "coreading",
  title: "Charlie",
  author: "乙",
  format: "COREADING",
  sourceFormat: "EPUB",
  progressPercent: 25,
  importedAt: "2026-01-03",
});
const takenDown = shelfBook("hidden", {
  origin: "coreading",
  format: "COREADING",
  groupIds: ["group-a"],
  coReadingTakenDown: true,
  progressPercent: 90,
});
const shelf = [copy, takenDown, released, linked, shared];

describe("mixed bookshelf with a released copy", () => {
  it("uses the import date for a never-opened released book while preserving recent reads", () => {
    const unopened = shelfBook("unopened", {
      localFileReleased: true,
      offlineReady: false,
      lastOpenedAt: null,
      importedAt: "2026-01-04",
    });
    const books = [shared, unopened, released];
    expect(filterAndSortBooks(books, "all", "", "recent")).toEqual([released, unopened, shared]);
    expect(filterAndSortBooks(books, "all", "", "added")).toEqual([unopened, shared, released]);
    expect(filterAndSortBooks(books, "reading", "", "recent")).toEqual([released, shared]);
  });

  it("keeps title ties stable and sorts released copies by unrounded progress", () => {
    const other = shelfBook("other", {
      title: released.title,
      localFileReleased: true,
      offlineReady: false,
      progressPercent: 41.6,
    });
    const books = [other, linked, released];
    expect(progressLabel(other)).toBe(progressLabel(released));
    expect(filterAndSortBooks(books, "all", "", "title")).toEqual([linked, other, released]);
    expect(filterAndSortBooks(books, "all", "", "progress")).toEqual([released, other, linked]);
  });

  it("keeps failed and released entries selected after a partial deletion and refresh", () => {
    const selected = new Set([copy.id, linked.id, released.id]);
    // The copy was removed, the linked entry failed, and a new unselected book appeared.
    const refreshed = filterAndSortBooks([released, linked, shared], "all", "", "added");
    const remaining = pruneSelection(selected, refreshed);
    expect(remaining).toEqual(new Set([linked.id, released.id]));
    expect(areAllVisibleSelected(refreshed, remaining)).toBe(false);
    expect(areAllVisibleSelected([released, linked], remaining)).toBe(true);
  });

  it("keeps released entries in recent order and falls back to import dates", () => {
    expect(buildShelfResults(shelf, "all", "", "recent").matches).toEqual([
      released,
      linked,
      shared,
      copy,
    ]);
    expect(filterAndSortBooks(shelf, "all", "", "added")).toEqual([linked, shared, released, copy]);
    expect(filterAndSortBooks(shelf, "all", "", "title")).toEqual([linked, released, shared, copy]);
    expect(filterAndSortBooks(shelf, "all", "", "progress")).toEqual([
      copy,
      released,
      shared,
      linked,
    ]);
    expect(shelf).toEqual([copy, takenDown, released, linked, shared]);
  });

  it("filters by reading state, origin and group without reviving a taken-down book", () => {
    expect(filterAndSortBooks(shelf, "reading", "", "progress")).toEqual([released, shared]);
    expect(filterAndSortBooks(shelf, "finished", "", "recent")).toEqual([copy]);
    expect(filterAndSortBooks(shelf, "coreading", "", "recent")).toEqual([shared]);
    expect(filterAndSortBooks(shelf, "group-a", "", "title")).toEqual([linked, released]);
    expect(filterAndSortBooks(shelf, "all", "hidden", "title")).toEqual([]);
  });

  it("searches titles, descriptions and authors within the selected shelf", () => {
    expect(filterAndSortBooks(shelf, "all", "  bRaVo ", "title")).toEqual([released]);
    expect(filterAndSortBooks(shelf, "group-a", " GARDEN ", "title")).toEqual([released]);
    expect(filterAndSortBooks(shelf, "all", "甲", "title")).toEqual([released, copy]);
    expect(filterAndSortBooks(shelf, "finished", "garden", "title")).toEqual([]);
  });

  it("counts alternatives under the opposite facet and excludes hidden books from counts", () => {
    const results = buildShelfResults(shelf, "all", "", "title", { author: "甲", format: "EPUB" });
    expect(results.matches).toEqual([released]);
    expect(new Set(results.authors)).toEqual(
      new Set([
        { label: "甲", count: 1 },
        { label: "作者不详", count: 1 },
      ]),
    );
    expect(results.formats).toEqual([
      { label: "EPUB", count: 1 },
      { label: "TXT", count: 1 },
    ]);
  });

  it("keeps a selected format with zero matches alongside the visible co-reading count", () => {
    const results = buildShelfResults(shelf, "coreading", "", "title", {
      author: "",
      format: "MD",
    });
    expect(results.matches).toEqual([]);
    expect(new Set(results.formats)).toEqual(
      new Set([
        { label: "共读", count: 1 },
        { label: "MD", count: 0 },
      ]),
    );
  });

  it("prunes stale, filtered and taken-down IDs without mutating the original selection", () => {
    const visible = filterAndSortBooks(shelf, "reading", "", "recent");
    const selected = new Set(["released", "hidden", "linked", "gone"]);
    const pruned = pruneSelection(selected, visible);
    expect(pruned).toEqual(new Set(["released"]));
    expect(selected).toEqual(new Set(["released", "hidden", "linked", "gone"]));
    expect(areAllVisibleSelected(visible, selected)).toBe(false);
    pruned.add(shared.id);
    expect(areAllVisibleSelected(visible, pruned)).toBe(true);
    expect(areAllVisibleSelected([], pruned)).toBe(false);
    expect(pruneSelection(pruned, [])).toEqual(new Set());
  });

  it("preserves rounded progress and format labels after release", () => {
    const visible = [copy, released, linked, shared];
    expect(visible.map(progressLabel)).toEqual(["已读完", "42%", "未读", "25%"]);
    expect(visible.map(formatBookLabel)).toEqual(["TXT", "EPUB", "EPUB", "共读"]);
  });

  it("formats file sizes at the byte and binary unit boundaries", () => {
    expect([0, 1023, 1024, 1536, 1024 * 1024].map(formatBookSize)).toEqual([
      "0 B",
      "1023 B",
      "1.0 KB",
      "1.5 KB",
      "1.0 MB",
    ]);
  });
});

describe("co-reading submission eligibility", () => {
  const formats: CoReadingSourceFormat[] = [
    "EPUB",
    "FIXED_EPUB",
    "TXT",
    "MD",
    "CBZ",
    "ZIP",
    "MOBI",
    "AZW3",
  ];

  it.each(formats)(
    "accepts local %s but rejects a co-reading origin with that format",
    (format) => {
      expect(isCoReadingSubmissionEligible({ ...copy, format })).toBe(true);
      expect(isCoReadingSubmissionEligible({ ...shared, format })).toBe(false);
    },
  );

  it("rejects the COREADING format even if marked local", () => {
    expect(isCoReadingSubmissionEligible(shared)).toBe(false);
    expect(isCoReadingSubmissionEligible({ ...shared, origin: "local" })).toBe(false);
  });
});

function componentSource(name: string) {
  const path = new URL(`../apps/client/src/features/bookshelf/${name}.tsx`, import.meta.url);
  return readFileSync(path, "utf8");
}

describe("bookshelf UI source contracts", () => {
  it.each([
    "BookRemoveDialog",
    "FolderImportDialog",
    "BookshelfDropOverlay",
    "BookActionSheet",
    "BookDetailSheet",
    "BookshelfView",
    "BookshelfCardItems",
    "BookshelfOverlays",
  ])("%s keeps reader-facing copy and shared component conventions", (name) => {
    const source = componentSource(name);
    expect(source).not.toMatch(/\bmd:|!important|["']lucide-react["']/);

    // Imports and developer comments can name the framework without displaying it.
    const body = source.replace(/^\s*import\b[^;]*;|^\s*\/\/.*$|\/\*[\s\S]*?\*\//gm, "");
    // Keep these terms aligned with scripts/verify-client-copy.mjs.
    expect(body).not.toMatch(
      /\b(?:Tauri|Rust|SQLite3?|SQLCipher|SQL|FTS5|Turso|libSQL|Capacitor|Vite|React|WebView)\b/i,
    );
    expect(body).not.toMatch(
      /\b(?:PKCE|BYOS|Outbox|policy_mask|FOLIOS|THREADS|IPC|API|SDK|DTO|JWT|OAuth2?)\b/i,
    );
    expect(body).not.toMatch(/\b(?:DevTools|debug|TODO|FIXME|WIP|mock|stub|demo)\b/i);
    expect(body).not.toMatch(
      /调试|联调|开发(?:模式|专用|中)|占位(?:符|文案|页面)|(?:模拟|演示)数据|假数据|待接入|暂不支持/,
    );
    expect(body).not.toMatch(
      /零网页|零演示|100%\s*原生|实色净纸|官方精选|让第一本书|离线写下的随笔|精选书单/,
    );
    expect(body).not.toMatch(/DAWN\s+SUN-BIRD/i);
    expect(body).not.toMatch(/\uFFFD|\?{3,}/);
  });

  it("offers relinking and shows released storage without a blocking removal label", () => {
    const actions = componentSource("BookActionSheet");
    expect(actions).not.toMatch(/移除中(?:…|\.\.\.)/);
    expect(actions).toContain("book.localFileReleased");
    expect(actions).toContain("重新关联文件");
    const detail = componentSource("BookDetailSheet");
    expect(detail).toMatch(/book\.localFileReleased\s*\?\s*["']已释放本机副本["']/);
    expect(detail).toContain("关联原文件");
  });

  it.each(["BookRemoveDialog", "FolderImportDialog"])(
    "%s focuses only the safe cancel action when the dialog opens",
    (name) => {
      const source = componentSource(name);
      const buttons = source.match(/<button\b[^>]*>/g) ?? [];
      const focused = buttons.filter((button) => /\bautoFocus(?=\s|>)/.test(button));
      expect(focused).toHaveLength(1);
      const ref = focused[0]?.match(/ref=\{(\w+)\}/)?.[1];
      expect(ref).toBeTruthy();
      expect(focused[0]).toContain("onClick={onClose}");
      expect(source).toContain("useLayoutEffect(() => " + ref + ".current?.focus(), [])");
      expect(source).toContain("aria-busy={busy}");
      expect(source).toContain('role="alert"');
    },
  );

  it.each(["BookRemoveDialog", "FolderImportDialog", "BookshelfDropOverlay"])(
    "%s gives every button and choice label at least a 44px hit target on both axes",
    (name) => {
      const source = componentSource(name);
      const overlayButton = source.match(/const overlayButton\s*=\s*"([^"]+)"/)?.[1] ?? "";
      const controls = source.replaceAll("=>", "⇒").match(/<(?:button|label)\b[^>]*>/g) ?? [];
      expect(controls.length).toBeGreaterThan(0);
      for (const control of controls) {
        const classes = control.replace("className={overlayButton}", overlayButton);
        expect(Number(classes.match(/min-h-\[(\d+)px\]/)?.[1])).toBeGreaterThanOrEqual(44);
        expect(Number(classes.match(/min-w-\[(\d+)px\]/)?.[1])).toBeGreaterThanOrEqual(44);
      }
    },
  );

  it("labels an empty folder preview with its own heading and blocks empty submissions", () => {
    const dialog = componentSource("FolderImportDialog");
    expect(dialog).toContain("hideHeader={empty}");
    expect(dialog).toMatch(/<h2\b[^>]*id=\{titleId\}[^>]*ref=\{heading\}/);
    expect(dialog).toContain('setAttribute("aria-labelledby", titleId)');
    expect(dialog).toContain('removeAttribute("aria-labelledby")');
    expect(dialog).toContain("if (busy || empty) return;");
  });

  it("announces job progress and only supplies values for known, non-scanning totals", () => {
    const overlay = componentSource("BookshelfDropOverlay");
    expect(overlay).toMatch(/role="status"\s+aria-live="polite"\s+aria-atomic="true"/);
    expect(overlay).toMatch(/<progress\b[^>]*aria-label=\{label\}/);
    expect(overlay).toContain('opProgress.phase !== "scanning" && opProgress.total > 0');
    expect(overlay).toContain(
      "determinate && { value: opProgress.completed, max: opProgress.total }",
    );
  });

  it("links the report toggle to a keyboard-accessible region that hides collapsed rows", () => {
    const overlay = componentSource("BookshelfDropOverlay");
    expect(overlay).toContain("details.length > 2");
    expect(overlay).toMatch(
      /<button\b[^>]*aria-controls=\{detailsId\}[^>]*aria-expanded=\{expanded\}/,
    );
    expect(overlay).toContain("setExpanded(!expanded)");
    expect(overlay).toMatch(/id=\{detailsId\}\s+hidden=\{collapsible && !expanded\}/);
    expect(overlay).toMatch(/tabIndex=\{0\}\s+role="region"\s+aria-label="处理详情"/);
  });

  it("limits cancellation to active cancellable jobs and resets it for the next operation", () => {
    const overlay = componentSource("BookshelfDropOverlay");
    expect(overlay).toContain('opProgress?.phase !== "done" && opProgress?.phase !== "cancelled"');
    expect(overlay).toContain("active && opProgress?.cancellable && onCancelOp");
    expect(overlay).toContain("<CancelOperation key={opProgress.opId ?? opProgress.kind}");
    expect(overlay).toContain("disabled={cancelling}");
    expect(overlay).toContain('role="alert">取消失败，请重试');
  });

  it("separates entry removal, copy release, disk deletion and co-reading withdrawal", () => {
    const dialog = componentSource("BookRemoveDialog");
    expect(dialog).toMatch(/releasing\s*\?\s*["']release_copy["']/);
    expect(dialog).toMatch(
      /deleteDiskFile\s*\?\s*["']delete_with_file["']\s*:\s*["']remove_entry["']/,
    );
    expect(dialog).not.toContain("withdrawCoReadingBookId: first.coReadingBookId ?? first.id");
    expect(dialog).toContain("purgeReadingData: !releasing && purgeReadingData");
    expect(dialog).toContain("deleteCloudCopy: !releasing && deleteCloudCopy");
    expect(dialog).toContain("保留书架条目、阅读进度、书签、划线与笔记");
    expect(dialog).toContain("重新导入同一本书时自动恢复");
  });

  it("offers link and copy choices and submits only available grouping and watch options", () => {
    const dialog = componentSource("FolderImportDialog");
    expect(dialog).toMatch(/mode:\s*["']link["']/);
    expect(dialog).toMatch(/mode:\s*["']copy["']/);
    expect(dialog).toContain("value={option.mode}");
    expect(dialog).toContain("checked={groupBySubfolder}");
    expect(dialog).toContain("checked={watchFolder}");
    expect(dialog).toContain('preview.canWatch && mode === "link"');
    expect(dialog).toContain("groupBySubfolder: canGroup && groupBySubfolder");
    expect(dialog).toContain("watchFolder: canWatch && watchFolder");
  });
});

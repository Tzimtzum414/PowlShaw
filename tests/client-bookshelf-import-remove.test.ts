import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeRemoveResult } from "../apps/client/src/ports/client-port";
import type { ClientPort } from "../apps/client/src/ports/client-port";
import type {
  BookRemoveResult,
  ByosActiveSyncState,
  ByosNetworkPrefs,
  FolderScanPreview,
  LibraryFtsStatus,
  LibraryOpProgress,
  StorageMode,
} from "../apps/client/src/ports/types";

vi.mock("@/reader/mark-ranges", () => import("../apps/client/src/reader/mark-ranges"));
vi.mock("@/lib/v3-tokens", () => import("../apps/client/src/lib/v3-tokens"));
const listen = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/event", () => ({ listen }));

afterEach(() => {
  listen.mockReset();
  vi.unstubAllGlobals();
  vi.resetModules();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function preview() {
  const items = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => items.set(key, value),
    removeItem: (key: string) => items.delete(key),
  };
  vi.stubGlobal("window", { localStorage });
  vi.stubGlobal("indexedDB", undefined);
  const { getClientPort, onImportFailures } = await import("../apps/client/src/ports/client-port");
  return { port: getClientPort(), onImportFailures, localStorage };
}

async function native() {
  const invoke = vi.fn();
  vi.stubGlobal("window", { __TAURI_INTERNALS__: { invoke } });
  const { getClientPort, onImportFailures } = await import("../apps/client/src/ports/client-port");
  return { port: getClientPort(), onImportFailures, invoke };
}

async function annotatedBook(port: ClientPort, name = "sample.txt", mode: StorageMode = "copy") {
  const [book] = await port.importBrowserFiles([new File(["sample"], name)], mode);
  if (!book) throw new Error("Expected a preview book");
  const mark = await port.upsertMark({
    id: "mark-" + book.id,
    bookId: book.id,
    bookTitle: book.title,
    bookAuthor: book.author,
    chapterIndex: 0,
    chapterKey: "ch-1",
    chapterTitle: book.currentChapterTitle,
    paragraphIndex: 0,
    startUtf16: 0,
    endUtf16: 6,
    exact: "sample",
    prefix: "",
    suffix: "",
    color: "red",
    style: "line",
    note: "Keep this note",
    visibility: "private_self",
    anchorState: "attached",
  });
  return { book, mark };
}

describe("normalizeRemoveResult", () => {
  it("keeps unique valid IDs and the first valid outcome per book", () => {
    const detail = { bookId: "c", reason: "locked" };
    const disk = { bookId: "a", title: "A", status: "deleted" };
    expect(
      normalizeRemoveResult(
        {
          removedBookIds: ["a", "a", 3, null, " ", "", {}, "c"],
          releasedBookIds: [false, "b", "b", "a", "c"],
          failedBookIds: ["c", null, "c"],
          failedDetails: [
            null,
            { bookId: "c", reason: 4 },
            { bookId: "c", reason: " " },
            { ...detail, title: 4 },
            detail,
            { ...detail, reason: "duplicate" },
          ],
          diskFileResults: [
            undefined,
            { ...disk, bookId: "" },
            { ...disk, status: "unknown" },
            { ...disk, reason: false },
            { ...disk, title: 3 },
            disk,
            { ...disk, status: "skipped" },
          ],
          partial: false,
        },
        ["a", "b", "c"],
      ),
    ).toStrictEqual({
      removedBookIds: ["a"],
      releasedBookIds: ["b"],
      failedBookIds: ["c"],
      failedDetails: [detail],
      diskFileResults: [disk],
      partial: true,
    });
    expect(normalizeRemoveResult(null, ["a", "a", " "]).removedBookIds).toEqual(["a"]);
  });

  it("accepts every disk status and preserves partial results without failed IDs", () => {
    const diskFileResults = [
      "deleted",
      "trashed",
      "permission_denied",
      "unsupported",
      "not_found",
      "skipped",
    ].map((status) => ({ bookId: status, title: "Book", status }));
    expect(
      normalizeRemoveResult(
        { diskFileResults, failedBookIds: "bad", failedDetails: {}, partial: true },
        [],
      ),
    ).toStrictEqual({
      removedBookIds: [],
      releasedBookIds: [],
      failedBookIds: [],
      diskFileResults,
      partial: true,
    });
  });

  it("keeps per-book and disk outcomes, including explicit empty lists", () => {
    const result: BookRemoveResult = {
      removedBookIds: ["a"],
      releasedBookIds: ["b"],
      failedBookIds: ["c"],
      failedDetails: [{ bookId: "c", title: "C", reason: "locked" }],
      diskFileResults: [
        { bookId: "a", title: "A", status: "trashed" },
        { bookId: "c", title: "C", status: "permission_denied", reason: "locked" },
      ],
      partial: true,
    };
    expect(normalizeRemoveResult(result, ["a", "b", "c"])).toStrictEqual(result);
    const failed = { ...result, removedBookIds: [], releasedBookIds: [], diskFileResults: [] };
    expect(normalizeRemoveResult(failed, ["c"], "release_copy")).toStrictEqual(failed);
  });

  it("fills only the missing release list in a legacy report", () => {
    const legacy = { removedBookIds: ["a"], failedBookIds: ["b"], partial: true };
    expect(normalizeRemoveResult(legacy, ["a", "b"])).toStrictEqual({
      ...legacy,
      releasedBookIds: [],
    });
  });

  it("uses the requested operation for successful void responses", () => {
    for (const raw of [null, undefined]) {
      expect(normalizeRemoveResult(raw, ["a"])).toStrictEqual({
        removedBookIds: ["a"],
        releasedBookIds: [],
        failedBookIds: [],
        partial: false,
      });
      expect(normalizeRemoveResult(raw, ["a"], "release_copy")).toStrictEqual({
        removedBookIds: [],
        releasedBookIds: ["a"],
        failedBookIds: [],
        partial: false,
      });
    }
  });
});

describe("preview bookshelf", () => {
  it("only releases copies, then removes both storage modes and detaches their notes", async () => {
    const { port } = await preview();
    const copy = await annotatedBook(port, "copy.md");
    const link = await annotatedBook(port, "link.md", "link");
    const ids = [link.book.id, copy.book.id, "missing", copy.book.id];
    expect(await port.removeBooks(ids, { mode: "release_copy" })).toStrictEqual({
      removedBookIds: [],
      releasedBookIds: [copy.book.id],
      failedBookIds: [link.book.id, "missing"],
      partial: true,
    });
    expect(await port.listShelfBooks()).toContainEqual(link.book);
    expect(await port.loadBookChapters(link.book.id)).toHaveLength(1);
    expect(await port.loadBookChapters(copy.book.id)).toEqual([]);
    expect(await port.listMarks(copy.book.id)).toEqual([copy.mark]);
    expect(await port.listMarks(link.book.id)).toEqual([link.mark]);
    expect(await port.removeBooks(ids, { mode: "remove_entry" })).toStrictEqual({
      removedBookIds: [link.book.id, copy.book.id],
      releasedBookIds: [],
      failedBookIds: ["missing"],
      partial: true,
    });
    expect(await port.listShelfBooks()).toEqual([]);
    const marks = await port.listMarks();
    expect(marks).toHaveLength(2);
    for (const { mark } of [copy, link]) {
      expect(marks).toContainEqual({
        ...mark,
        bookId: null,
        anchorState: "detached",
        originLabel: mark.bookTitle,
      });
    }
  });

  it("releases the text while keeping progress, the group and attached notes", async () => {
    const { port, localStorage } = await preview();
    const { book, mark } = await annotatedBook(port);
    const group = await port.createShelfGroup("Reading");
    await port.assignBooksToGroup([book.id], group.id);
    await port.saveReadingProgress({
      bookId: book.id,
      chapterIndex: 0,
      chapterKey: "ch-1",
      chapterTitle: book.currentChapterTitle,
      progressPercent: 47,
    });
    const [before] = await port.listShelfBooks();
    expect(before?.progressPercent).toBe(47);
    await port.toggleBookmark({
      bookId: book.id,
      chapterIndex: 0,
      chapterKey: "ch-1",
      chapterTitle: book.currentChapterTitle,
      excerpt: "sample",
    });
    const bookmarks = await port.listBookmarks(book.id);
    expect(bookmarks).toHaveLength(1);
    expect(await port.removeBooks([book.id], { mode: "release_copy" })).toStrictEqual({
      removedBookIds: [],
      releasedBookIds: [book.id],
      failedBookIds: [],
      partial: false,
    });
    expect(await port.listShelfBooks()).toStrictEqual([
      { ...before, localFileReleased: true, offlineReady: false, bindingStatus: "missing" },
    ]);
    expect(await port.listMarks(book.id)).toStrictEqual([mark]);
    expect(await port.listBookmarks(book.id)).toStrictEqual(bookmarks);
    expect(await port.listShelfGroups()).toStrictEqual([{ ...group, bookCount: 1 }]);
    expect(await port.loadBookChapters(book.id)).toEqual([]);
    expect(await port.searchFullText("sample")).toEqual([]);
    expect(localStorage.getItem("ps_v3_txt_" + book.id)).toBeNull();
  });

  it("detaches only the removed entry's notes and counts each ID once", async () => {
    const { port } = await preview();
    const { book, mark } = await annotatedBook(port);
    const other = await annotatedBook(port, "other.md");
    expect(await port.removeBooks([book.id, book.id], { mode: "remove_entry" })).toStrictEqual({
      removedBookIds: [book.id],
      releasedBookIds: [],
      failedBookIds: [],
      partial: false,
    });
    expect(await port.listShelfBooks()).toEqual([other.book]);
    expect(await port.listMarks()).toContainEqual({
      ...mark,
      bookId: null,
      anchorState: "detached",
      originLabel: book.title,
    });
    expect(await port.listMarks(other.book.id)).toEqual([other.mark]);
  });

  it("reports missing IDs on their own and alongside a successful deletion", async () => {
    const { port } = await preview();
    const { book } = await annotatedBook(port, "sample.md");
    const missing = {
      removedBookIds: [],
      releasedBookIds: [],
      failedBookIds: ["missing"],
      partial: true,
    };
    expect(await port.removeBooks(["missing"])).toStrictEqual(missing);
    expect(
      await port.removeBooks(["missing", book.id], {
        mode: "delete_with_file",
        deleteDiskFile: true,
      }),
    ).toStrictEqual({ ...missing, removedBookIds: [book.id] });
    expect(await port.listShelfBooks()).toEqual([]);
    expect(await port.loadBookChapters(book.id)).toEqual([]);
  });

  it("rolls back detached notes if the shelf write fails", async () => {
    const { port, localStorage } = await preview();
    const { book, mark } = await annotatedBook(port, "sample.md");
    const save = localStorage.setItem;
    localStorage.setItem = (key, value) => {
      if (key === "ps_v3_books") throw new Error("quota");
      return save(key, value);
    };
    await expect(port.removeBooks([book.id])).rejects.toThrow("quota");
    expect(await port.listShelfBooks()).toEqual([book]);
    expect(await port.listMarks(book.id)).toEqual([mark]);
  });

  it("keeps the old pickers and rejects native scan and path operations cleanly", async () => {
    const { port } = await preview();
    expect(await port.importFromNativePicker("copy")).toEqual([]);
    expect(await port.importFromNativeFolder()).toEqual([]);
    await expect(port.scanNativeFolder!()).rejects.toThrow("native_required");
    await expect(
      port.commitNativeFolderScan!("scan", { mode: "link", groupBySubfolder: true }),
    ).rejects.toThrow("native_required");
    await expect(port.importFromNativePaths!(["a"], "copy")).rejects.toThrow("native_required");
    expect(await port.cancelLibraryImport!()).toEqual({ cancelled: false });
    expect(await port.getLibraryFtsStatus!()).toEqual({ pendingBooks: 0, indexing: false });
  });
});

describe("book import batches", () => {
  it("keeps in-flight commits and stops later chunks and files on cancellation", async () => {
    const { port, invoke, onImportFailures } = await native();
    const chunk = 3 * 1024 * 1024;
    const first = new File(["a"], "one.txt");
    const large = new File([new Uint8Array(chunk + 1)], "large.epub");
    const last = new File(["z"], "last.md");
    const entered = deferred<void>();
    const pending = deferred<{ id: string }[]>();
    invoke
      .mockResolvedValueOnce([{ id: "one" }])
      .mockImplementationOnce(() => {
        entered.resolve();
        return pending.promise;
      })
      .mockResolvedValueOnce({ cancelled: false })
      .mockResolvedValueOnce([{ id: "next" }]);
    const report = vi.fn();
    const events: LibraryOpProgress[] = [];
    const stop = onImportFailures(report);
    const stopProgress = port.onLibraryOpProgress!((event) => events.push(event));
    try {
      const batch = port.importBrowserFiles([first, large, last], "copy");
      await entered.promise;
      const cancellation = port.cancelLibraryImport!();
      pending.resolve([{ id: "committed" }]);
      expect(await cancellation).toEqual({ cancelled: true });
      expect(await batch).toEqual([{ id: "one" }, { id: "committed" }]);
      expect(invoke.mock.calls.map(([command]) => command)).toEqual([
        "library_import_bytes",
        "library_import_bytes",
        "library_cancel_import",
      ]);
      expect(report).toHaveBeenCalledExactlyOnceWith({
        importedCount: 2,
        failures: [],
        cancelled: true,
      });
      expect(events.map((event) => event.phase)).toEqual(["importing", "importing", "cancelled"]);
      expect(events[0]?.cancellable).toBe(true);
      expect(events.at(-1)?.cancellable).toBe(false);
      expect(events.at(-1)?.importedCount).toBe(2);
      expect(events.at(-1)?.total).toBe(4);
      expect(events.at(-1)?.completed).toBe(2);
      expect(new Set(events.map((event) => event.opId)).size).toBe(1);
      stopProgress();
      expect(await port.importBrowserFiles([last], "copy")).toEqual([{ id: "next" }]);
      expect(events).toHaveLength(3);
      expect(report).toHaveBeenCalledTimes(1);
    } finally {
      stopProgress();
      stop();
    }
  });

  it("stops before upload when cancelled while reading bytes on an older host", async () => {
    const { port, invoke, onImportFailures } = await native();
    const file = new File(["x"], "book.txt");
    const reading = deferred<void>();
    const bytes = deferred<ArrayBuffer>();
    const slice = file.slice();
    slice.arrayBuffer = () => {
      reading.resolve();
      return bytes.promise;
    };
    file.slice = () => slice;
    invoke.mockRejectedValueOnce(new Error("unknown_command"));
    const report = vi.fn();
    const stop = onImportFailures(report);
    try {
      const batch = port.importBrowserFiles([file], "copy");
      await reading.promise;
      expect(await port.cancelLibraryImport!()).toEqual({ cancelled: true });
      bytes.resolve(new ArrayBuffer(1));
      expect(await batch).toEqual([]);
      expect(invoke.mock.calls.map(([command]) => command)).toEqual(["library_cancel_import"]);
      expect(report).toHaveBeenCalledExactlyOnceWith({
        importedCount: 0,
        failures: [],
        cancelled: true,
      });
    } finally {
      stop();
    }
  });

  it("lets progress cancel between chunks before sending any more bytes", async () => {
    const { port, invoke, onImportFailures } = await native();
    const file = new File([new Uint8Array(3 * 1024 * 1024 + 1)], "large.epub");
    invoke.mockResolvedValueOnce([]).mockResolvedValueOnce({ cancelled: false });
    const report = vi.fn();
    const stop = onImportFailures(report);
    const events: LibraryOpProgress[] = [];
    let cancellation: Promise<{ cancelled: boolean }> | undefined;
    const stopProgress = port.onLibraryOpProgress!((event) => {
      events.push(event);
      if (event.cancellable && event.completed === 1) cancellation = port.cancelLibraryImport!();
    });
    try {
      expect(await port.importBrowserFiles([file], "copy")).toEqual([]);
      // The local abort can finish the batch while the native bridge is still loading.
      expect(await cancellation).toEqual({ cancelled: true });
      expect(events.map(({ phase, completed, total }) => [phase, completed, total])).toEqual([
        ["importing", 0, 2],
        ["importing", 1, 2],
        ["cancelled", 1, 2],
      ]);
      expect(invoke.mock.calls.map(([command]) => command)).toEqual([
        "library_import_bytes",
        "library_cancel_import",
      ]);
      expect(report).toHaveBeenCalledExactlyOnceWith({
        importedCount: 0,
        failures: [],
        cancelled: true,
      });
    } finally {
      stopProgress();
      stop();
    }
  });

  it("emits preview progress and lets a listener cancel between files", async () => {
    const { port, onImportFailures } = await preview();
    const report = vi.fn();
    const stop = onImportFailures(report);
    const events: LibraryOpProgress[] = [];
    const stopProgress = port.onLibraryOpProgress!((event) => {
      events.push(event);
      if (event.cancellable && event.completed === 1) void port.cancelLibraryImport!();
    });
    try {
      const files = ["a.md", "b.md"].map((name) => new File(["sample"], name));
      const books = await port.importBrowserFiles(files, "copy");
      expect(books.map((book) => book.title)).toEqual(["a"]);
      expect(await port.listShelfBooks()).toEqual(books);
      expect(report).toHaveBeenCalledExactlyOnceWith({
        importedCount: 1,
        failures: [],
        cancelled: true,
      });
      expect(events.map(({ phase, completed, total }) => [phase, completed, total])).toEqual([
        ["importing", 0, 2],
        ["importing", 1, 2],
        ["cancelled", 1, 2],
      ]);
      expect(await port.cancelLibraryImport!()).toEqual({ cancelled: false });
      await port.importBrowserFiles([new File(["ok"], "c.md")], "link");
      expect(events.at(-1)?.phase).toBe("done");
      expect(events.at(-1)?.completed).toBe(1);
      expect(await port.getLibraryOpState!()).toBeNull();
    } finally {
      stopProgress();
      stop();
    }
  });

  it("isolates validation, read and duplicate failures without dropping valid books", async () => {
    const { port, invoke, onImportFailures } = await native();
    const report = vi.fn();
    const stop = onImportFailures(report);
    const oversized = new File(["x"], "large.txt");
    Object.defineProperty(oversized, "size", { value: 512 * 1024 * 1024 + 1 });
    invoke
      .mockResolvedValueOnce([{ id: "a" }])
      .mockRejectedValueOnce(new Error("read_error"))
      .mockResolvedValueOnce([{ id: "a" }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: "b" }]);
    const files = [
      new File([], "empty.txt"),
      oversized,
      new File(["x"], "invalid.pdf"),
      ...["no-extension", "broken.txt", "copy.txt", "none.md", "valid.EPUB"].map(
        (name) => new File(["x"], name),
      ),
    ];
    try {
      expect(await port.importBrowserFiles(files, "copy")).toEqual([{ id: "a" }, { id: "b" }]);
      expect(invoke).toHaveBeenCalledTimes(5);
      expect(report).toHaveBeenCalledExactlyOnceWith({
        importedCount: 2,
        failures: [
          { name: "empty.txt", reason: "import_empty_file" },
          { name: "large.txt", reason: "import_file_too_large" },
          { name: "invalid.pdf", reason: "import_unsupported_format" },
          { name: "broken.txt", reason: "read_error" },
          { name: "copy.txt", reason: "import_duplicate" },
          { name: "none.md", reason: "import_no_book" },
        ],
      });
    } finally {
      stop();
    }
  });

  it("reports all-invalid preview batches before rejecting them", async () => {
    const { port, onImportFailures } = await preview();
    const report = vi.fn();
    const stop = onImportFailures(report);
    try {
      await expect(port.importBrowserFiles([new File([], "empty.md")], "copy")).rejects.toThrow();
      expect(await port.getLibraryOpState!()).toBeNull();
      expect(report).toHaveBeenCalledExactlyOnceWith({
        importedCount: 0,
        failures: [{ name: "empty.md", reason: "import_empty_file" }],
      });
      expect(await port.listShelfBooks()).toEqual([]);
    } finally {
      stop();
    }
  });

  it("stops a cancelled drop and reports native failures once with earlier successes", async () => {
    const { port, invoke, onImportFailures } = await native();
    const failures = [{ name: "bad.txt", reason: "read_error" }];
    invoke
      .mockResolvedValueOnce([{ id: "a" }])
      .mockResolvedValueOnce({ books: [], failures })
      .mockResolvedValueOnce({ books: [], failures: [], cancelled: true });
    const report = vi.fn();
    const stop = onImportFailures(report);
    try {
      const files = ["a.txt", "bad.txt", "cancel.txt", "next.txt"].map(
        (name) => new File(["x"], name),
      );
      expect(await port.importBrowserFiles(files, "copy")).toEqual([{ id: "a" }]);
      expect(invoke).toHaveBeenCalledTimes(3);
      expect(report).toHaveBeenCalledExactlyOnceWith({
        importedCount: 1,
        failures,
        cancelled: true,
      });
    } finally {
      stop();
    }
  });

  it("round-trips binary chunks in order and yields between transfers", async () => {
    const { port, invoke } = await native();
    const chunk = 3 * 1024 * 1024;
    const bytes = new Uint8Array(chunk + 32769);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 37 + 11) & 255;
    const file = new File([bytes], "sample.epub");
    let yielded = false;
    invoke
      .mockImplementationOnce(() => {
        setTimeout(() => {
          yielded = true;
        }, 0);
        return [];
      })
      .mockImplementationOnce(() => {
        expect(yielded).toBe(true);
        return [{ id: "a" }];
      });
    expect(await port.importBrowserFiles([file], "copy")).toEqual([{ id: "a" }]);
    expect(invoke).toHaveBeenCalledTimes(2);
    const transfers = invoke.mock.calls.map(([command, args]) => {
      expect(command).toBe("library_import_bytes");
      expect(args.files).toHaveLength(1);
      return args.files[0];
    });
    expect(transfers[0].transferId).toBeTruthy();
    for (const [i, transfer] of transfers.entries()) {
      expect(transfer.filename).toBe(file.name);
      expect(transfer.total).toBe(bytes.length);
      expect(transfer.transferId).toBe(transfers[0].transferId);
      expect(transfer.offset).toBe(i * chunk);
      const decoded = Buffer.from(transfer.base64, "base64");
      expect(decoded.equals(bytes.subarray(i * chunk, (i + 1) * chunk))).toBe(true);
    }
  });
});

describe("background operation state", () => {
  it("reads native library and sync progress before subscribing", async () => {
    const { port, invoke } = await native();
    const library: LibraryOpProgress = {
      opId: "scan",
      kind: "scan",
      phase: "scanning",
      completed: 3,
      total: 5,
    };
    const sync: ByosActiveSyncState = {
      syncing: true,
      progress: {
        jobId: "upload",
        seq: 1,
        cancellable: true,
        lastProgressAt: 1,
        queued: false,
        phase: "originalsUpload",
        completedItems: 1,
        totalItems: 2,
        completedBytes: 100,
        totalBytes: 250,
        bytesPerSec: 10,
        message: "uploading",
      },
    };
    invoke.mockResolvedValueOnce(library).mockResolvedValueOnce(sync);
    expect(await port.getLibraryOpState!()).toEqual(library);
    expect(await port.getByosSyncState!()).toEqual(sync);
    expect(invoke.mock.calls.map(([command]) => command)).toEqual([
      "library_get_op_state",
      "byos_get_sync_state",
    ]);
  });

  it("returns idle snapshots on older hosts without state commands", async () => {
    const { port, invoke } = await native();
    invoke
      .mockRejectedValueOnce(new Error("unknown_command"))
      .mockRejectedValueOnce(new Error("unknown_command"));
    expect(await port.getLibraryOpState!()).toBeNull();
    expect(await port.getByosSyncState!()).toEqual({ syncing: false, progress: null });
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it("returns idle snapshots for null or malformed native responses", async () => {
    const { port, invoke } = await native();
    const scan = { kind: "scan", phase: "scanning", completed: 0, total: 2 };
    for (const payload of [
      null,
      "invalid",
      {},
      { ...scan, phase: "unknown" },
      { ...scan, completed: -1 },
      { ...scan, total: "2" },
    ]) {
      invoke.mockResolvedValueOnce(payload);
      expect(await port.getLibraryOpState!()).toBeNull();
    }
    for (const payload of [null, [], { syncing: "false" }, { syncing: true, progress: {} }]) {
      invoke.mockResolvedValueOnce(payload);
      expect(await port.getByosSyncState!()).toEqual({ syncing: false, progress: null });
    }
    const starting = { syncing: true, progress: null };
    invoke.mockResolvedValueOnce(starting);
    expect(await port.getByosSyncState!()).toEqual(starting);
  });

  it("tracks preview drops without listeners and clears cancelled work", async () => {
    const { port } = await preview();
    expect(await port.getLibraryOpState!()).toBeNull();
    expect(await port.getByosSyncState!()).toEqual({ syncing: false, progress: null });
    const text = deferred<string>();
    const file = new File(["sample"], "pending.md");
    file.text = () => text.promise;
    const batch = port.importBrowserFiles([file], "copy");
    const state = await port.getLibraryOpState!();
    expect(state).toMatchObject({
      kind: "import",
      phase: "importing",
      currentTitle: "pending.md",
      completed: 0,
      total: 1,
      cancellable: true,
    });
    expect(state?.opId).toBeTruthy();

    // Finishing another drop must not clear the pending one.
    await port.importBrowserFiles([new File(["ready"], "ready.md")], "copy");
    expect(await port.getLibraryOpState!()).toEqual(state);
    expect(await port.cancelLibraryImport!()).toEqual({ cancelled: true });
    text.resolve("sample");
    expect(await batch).toEqual([]);
    expect(await port.getLibraryOpState!()).toBeNull();
  });
});

describe("cloud network preferences", () => {
  const defaults: ByosNetworkPrefs = {
    proxyMode: "system",
    proxyUrl: null,
    weakNetworkMode: false,
  };
  const custom = {
    proxyMode: "custom",
    proxyUrl: "http://127.0.0.1:7890",
    weakNetworkMode: true,
  } satisfies ByosNetworkPrefs;

  it("trims custom proxy URLs on native reads, writes and save responses", async () => {
    const { port, invoke } = await native();
    const prefs = { ...custom, proxyUrl: ` ${custom.proxyUrl} ` };
    invoke.mockResolvedValueOnce(prefs).mockResolvedValueOnce(prefs);
    expect(await port.getByosNetworkPrefs!()).toEqual(custom);
    expect(await port.saveByosNetworkPrefs!(prefs)).toEqual(custom);
    expect(invoke.mock.calls.map(([command]) => command)).toEqual([
      "byos_get_network_prefs",
      "byos_save_network_prefs",
    ]);
    expect(invoke.mock.calls[1]?.[1]).toEqual({ prefs: custom });
  });

  it("normalizes stale native preferences on reads and before writes", async () => {
    const { port, invoke } = await native();
    invoke.mockResolvedValueOnce({ ...custom, proxyMode: "unknown" });
    expect(await port.getByosNetworkPrefs!()).toEqual({ ...defaults, weakNetworkMode: true });
    for (const proxyMode of ["direct", "system"] as const) {
      const stale = { ...custom, proxyMode };
      const normalized = { ...stale, proxyUrl: null };
      invoke.mockResolvedValueOnce(stale).mockResolvedValueOnce(stale);
      expect(await port.getByosNetworkPrefs!()).toEqual(normalized);
      expect(await port.saveByosNetworkPrefs!(stale)).toEqual(normalized);
      expect(invoke.mock.calls.at(-1)?.[1]).toEqual({ prefs: normalized });
    }
  });

  it("recovers from corrupt preview storage and normalizes older saved values", async () => {
    const { port, localStorage } = await preview();
    const key = "ps_v3_byos_network_prefs";
    for (const raw of ["{", "null", "[]", '{"proxyMode":"other","weakNetworkMode":"false"}']) {
      localStorage.setItem(key, raw);
      expect(await port.getByosNetworkPrefs!()).toEqual(defaults);
    }
    const padded = { ...custom, proxyUrl: "  http://127.0.0.1:7890  " };
    localStorage.setItem(key, JSON.stringify(padded));
    expect(await port.getByosNetworkPrefs!()).toEqual(custom);
    const direct = { ...custom, proxyMode: "direct" };
    localStorage.setItem(key, JSON.stringify(direct));
    expect(await port.getByosNetworkPrefs!()).toEqual({ ...direct, proxyUrl: null });
    localStorage.setItem(key, JSON.stringify({ ...custom, proxyUrl: "socks4://127.0.0.1" }));
    expect(await port.getByosNetworkPrefs!()).toEqual({ ...defaults, weakNetworkMode: true });
  });

  for (const [name, setup] of [
    ["native", native],
    ["preview", preview],
  ] as const) {
    it(`rejects invalid ${name} proxy modes and addresses before saving`, async () => {
      const adapter = await setup();
      const proxyMode = "manual" as ByosNetworkPrefs["proxyMode"];
      await expect(adapter.port.saveByosNetworkPrefs!({ ...custom, proxyMode })).rejects.toThrow(
        "请选择有效的代理模式",
      );
      for (const proxyUrl of [
        "socks5://user:pass@127.0.0.1:7890",
        "javascript:void(0)",
        "https://:8080",
        "https://bad host",
        "http://proxy.example/\u0000",
        "http://proxy.example/\tpath",
        "http://proxy.example/\r\n",
      ]) {
        await expect(adapter.port.saveByosNetworkPrefs!({ ...custom, proxyUrl })).rejects.toThrow(
          "请输入有效的代理地址",
        );
      }
      if ("invoke" in adapter) expect(adapter.invoke).toHaveBeenCalledTimes(0);
      else expect(adapter.localStorage.getItem("ps_v3_byos_network_prefs")).toBeNull();
    });
  }

  it("persists trimmed HTTP and HTTPS proxies and weak network mode in preview", async () => {
    const { port, localStorage } = await preview();
    expect(await port.getByosNetworkPrefs!()).toEqual(defaults);
    for (const proxyUrl of [custom.proxyUrl, "https://proxy.example:8443"]) {
      const prefs = { ...custom, proxyUrl };
      const saved = await port.saveByosNetworkPrefs!({ ...custom, proxyUrl: ` ${proxyUrl} ` });
      expect(saved).toEqual(prefs);
      expect(JSON.parse(localStorage.getItem("ps_v3_byos_network_prefs") ?? "null")).toEqual(prefs);
      expect(await port.getByosNetworkPrefs!()).toEqual(prefs);
    }
  });

  it("clears inactive proxy URLs when switching to direct or system mode", async () => {
    const { port } = await preview();
    await port.saveByosNetworkPrefs!(custom);
    const direct = { ...defaults, proxyMode: "direct", weakNetworkMode: true };
    expect(await port.saveByosNetworkPrefs!({ ...custom, proxyMode: "direct" })).toEqual(direct);
    expect(await port.getByosNetworkPrefs!()).toEqual(direct);
    const system: ByosNetworkPrefs = { proxyMode: "system", weakNetworkMode: false };
    expect(await port.saveByosNetworkPrefs!(system)).toEqual(defaults);
    expect(await port.getByosNetworkPrefs!()).toEqual(defaults);
  });

  it("rejects malformed proxies without changing saved values", async () => {
    const { port } = await preview();
    await port.saveByosNetworkPrefs!(custom);
    for (const proxyUrl of [
      null,
      "  ",
      "http:proxy.example",
      "https:///missing-host",
      "http://127.0.0.1:99999",
    ]) {
      await expect(port.saveByosNetworkPrefs!({ ...custom, proxyUrl })).rejects.toThrow();
    }
    expect(await port.getByosNetworkPrefs!()).toEqual(custom);
  });

  it("reports preview storage failures instead of confirming an unsaved change", async () => {
    const { port, localStorage } = await preview();
    localStorage.setItem = () => {
      throw new Error("quota");
    };
    await expect(port.saveByosNetworkPrefs!(custom)).rejects.toThrow("quota");
    expect(await port.getByosNetworkPrefs!()).toEqual(defaults);
  });
});

describe("native library bridge", () => {
  it("omits absent options and forwards both deletion flags unchanged", async () => {
    const { port, invoke } = await native();
    const options = {
      mode: "delete_with_file",
      deleteDiskFile: true,
      deleteCloudCopy: false,
    } as const;
    const legacy = { removedBookIds: [], failedBookIds: ["b"], partial: true };
    invoke.mockResolvedValueOnce(null).mockResolvedValueOnce(legacy);
    expect(await port.removeBooks(["a"])).toEqual({
      removedBookIds: ["a"],
      releasedBookIds: [],
      failedBookIds: [],
      partial: false,
    });
    expect(await port.removeBooks(["b"], options)).toEqual({ ...legacy, releasedBookIds: [] });
    expect(invoke.mock.calls.map((call) => call.slice(0, 2))).toStrictEqual([
      ["library_remove_books", { bookIds: ["a"] }],
      ["library_remove_books", { bookIds: ["b"], options }],
    ]);
  });

  it("previews, commits and imports paths with cancellable reports and cleanup", async () => {
    const { port, invoke, onImportFailures } = await native();
    const scan: FolderScanPreview = {
      scanId: "scan",
      rootPath: "/sample",
      rootName: "sample",
      totalFound: 4,
      newCount: 2,
      alreadyImportedCount: 1,
      skippedCount: 1,
      truncated: false,
      subfolders: [{ name: "sub", count: 2 }],
      canWatch: true,
    };
    const options = { mode: "link", groupBySubfolder: true, watchFolder: true } as const;
    const paths = ["/sample/sub/a.txt"];
    const books = [{ id: "a" }];
    const failures = [{ name: "b.txt", reason: "read_error" }];
    invoke
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(scan)
      .mockResolvedValueOnce({ books, failures, cancelled: true })
      .mockResolvedValueOnce({ books, failures: [], cancelled: false })
      .mockResolvedValueOnce({ books: [], failures })
      .mockResolvedValueOnce(books)
      .mockResolvedValueOnce({ books, failures });
    const report = vi.fn();
    const stop = onImportFailures(report);
    try {
      expect(await port.scanNativeFolder!()).toBeNull();
      expect(await port.scanNativeFolder!()).toEqual(scan);
      expect(await port.commitNativeFolderScan!(scan.scanId, options)).toEqual(books);
      expect(await port.importFromNativePaths!(paths, "copy")).toEqual(books);
      expect(await port.importFromNativePicker("link")).toEqual([]);
      expect(await port.importFromNativeFolder()).toEqual(books);
      expect(report.mock.calls).toStrictEqual([
        [{ importedCount: 1, failures, cancelled: true }],
        [{ importedCount: 0, failures }],
      ]);
    } finally {
      stop();
    }
    expect(await port.importFromNativeFolder()).toEqual(books);
    expect(report).toHaveBeenCalledTimes(2);
    expect(invoke.mock.calls.map(([command]) => command)).toEqual([
      "library_scan_folder_preview",
      "library_scan_folder_preview",
      "library_commit_folder_scan",
      "library_import_paths",
      "library_import_picker",
      "library_import_folder",
      "library_import_folder",
    ]);
    expect(invoke.mock.calls[2]?.[1]).toEqual({ scanId: scan.scanId, options });
    expect(invoke.mock.calls[3]?.[1]).toEqual({ paths, mode: "copy" });
  });

  it("reports cancelled imports with or without failures and skips clean successes", async () => {
    const { port, invoke, onImportFailures } = await native();
    const books = [{ id: "one" }, { id: "two" }];
    const failures = [{ name: "bad.txt", reason: "read_error" }];
    invoke
      .mockResolvedValueOnce({ books, failures, cancelled: true })
      .mockResolvedValueOnce({ books: [], cancelled: true })
      .mockResolvedValueOnce({ books, failures: [] });
    const report = vi.fn();
    const stop = onImportFailures(report);
    try {
      expect(await port.importFromNativePicker("link")).toEqual(books);
      expect(await port.importFromNativeFolder()).toEqual([]);
      expect(await port.importFromNativePaths!(["one.txt", "two.txt"], "copy")).toEqual(books);
      expect(report.mock.calls).toStrictEqual([
        [{ importedCount: 2, failures, cancelled: true }],
        [{ importedCount: 0, failures: [], cancelled: true }],
      ]);
    } finally {
      stop();
    }
  });

  it("cancels imports and falls back to idle for unavailable index status", async () => {
    const { port, invoke } = await native();
    const status = { pendingBooks: 2, indexing: true };
    invoke
      .mockResolvedValueOnce({ cancelled: true })
      .mockResolvedValueOnce(status)
      .mockRejectedValueOnce(new Error("unknown_command"));
    expect(await port.cancelLibraryImport!()).toEqual({ cancelled: true });
    expect(await port.getLibraryFtsStatus!()).toEqual(status);
    expect(await port.getLibraryFtsStatus!()).toEqual({ pendingBooks: 0, indexing: false });
    expect(invoke.mock.calls.map(([command]) => command)).toEqual([
      "library_cancel_import",
      "library_fts_status",
      "library_fts_status",
    ]);
  });

  it("disposes delayed native registrations once even after immediate unsubscribe", async () => {
    const { port } = await native();
    const op = deferred<() => void>();
    const index = deferred<() => void>();
    const unlistenOp = vi.fn();
    const unlistenIndex = vi.fn();
    const listener = vi.fn();
    listen.mockReturnValueOnce(op.promise).mockReturnValueOnce(index.promise);
    const stopOp = port.onLibraryOpProgress!(listener);
    const stopIndex = port.onLibraryFtsProgress!(listener);
    stopOp();
    stopIndex();
    stopOp();
    stopIndex();
    await vi.waitFor(() => expect(listen).toHaveBeenCalledTimes(2));
    for (const [, receive] of listen.mock.calls) receive({ payload: {} });
    index.resolve(unlistenIndex);
    op.resolve(unlistenOp);
    await vi.waitFor(() => {
      expect(unlistenOp).toHaveBeenCalledTimes(1);
      expect(unlistenIndex).toHaveBeenCalledTimes(1);
    });
    for (const [, receive] of listen.mock.calls) receive({ payload: {} });
    expect(listener).toHaveBeenCalledTimes(0);
  });

  it("routes both event payloads and unregisters once even when stopped early", async () => {
    const { port } = await native();
    const progress: LibraryOpProgress = {
      opId: "scan",
      kind: "scan",
      phase: "scanning",
      completed: 2,
      total: 4,
      cancellable: true,
    };
    const status: LibraryFtsStatus = { pendingBooks: 2, indexing: true };
    const onOp = vi.fn();
    const onIndex = vi.fn();
    const unlisten = vi.fn();
    listen.mockResolvedValue(unlisten);
    const stopOp = port.onLibraryOpProgress!(onOp);
    const stopIndex = port.onLibraryFtsProgress!(onIndex);
    const stopEarly = port.onLibraryOpProgress!(onOp);
    stopEarly();
    await vi.waitFor(() => expect(listen).toHaveBeenCalledTimes(3));
    const emit = () => {
      for (const [event, receive] of listen.mock.calls) {
        receive({ payload: event === "ps-library-op-progress" ? progress : status });
      }
    };
    expect(listen.mock.calls.map(([event]) => event)).toEqual([
      "ps-library-op-progress",
      "ps-fts-index-progress",
      "ps-library-op-progress",
    ]);
    emit();
    stopOp();
    stopOp();
    stopIndex();
    emit();
    expect(onOp).toHaveBeenCalledExactlyOnceWith(progress);
    expect(onIndex).toHaveBeenCalledExactlyOnceWith(status);
    await vi.waitFor(() => expect(unlisten).toHaveBeenCalledTimes(3));
  });
});

import {
  lazy,
  Suspense,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
} from "react";
import { WarmDrawer, EmptyPlate, Icon, SearchField, OfflineBanner } from "@/components/primitives";
import { getClientPort, isTauriRuntime, nativePlatform, useBackHandler } from "@/ports/client-port";
import type { BookMetadataPatch } from "./BookMetadataDialog";
import type { BookRemoveConfirmPlan } from "./BookRemoveDialog";
import type { FinisBookplateModalProps } from "@/reader/ExcerptAndLightbox";
import type {
  BookExportFormat,
  BookExportDestination,
  BookJourneySummary,
  CoReadingDownloadProgress,
  FolderCommitOptions,
  FolderScanPreview,
  LibraryOpProgress,
  ShelfBook,
  ShelfGroup,
  StorageMode,
} from "@/ports/types";
import { BookGridTile, BookListRow } from "./BookshelfCardItems";
import type { BookshelfCardItemProps } from "./BookshelfCardItems";
import { BookshelfEmptyHero } from "./BookshelfEmptyHero";
import { BookshelfDropOverlay } from "./BookshelfDropOverlay";
import { BookshelfToolbar, ShelfFacetSelect } from "./BookshelfToolbar";
import { ContinueReadingBanner } from "./ContinueReadingBanner";
import {
  areAllVisibleSelected,
  buildShelfResults,
  isCoreFilter,
  loadShelfPreferences,
  pruneSelection,
  saveShelfPreferences,
  type ShelfPreferences,
} from "./bookshelf-state";

const BookshelfOverlays = lazy(() =>
  import("./BookshelfOverlays").then((module) => ({ default: module.BookshelfOverlays })),
);
const BATCH_SIZE = 60;
const EMPTY_SEARCH = { query: "", author: "", format: "" };
const BOOK_BUTTON = "button[data-shelf-book]";

export interface BookshelfViewProps {
  readonly books: readonly ShelfBook[];
  readonly downloadStates?: Readonly<Record<string, CoReadingDownloadProgress>>;
  // The shell owns the account-filtered read. A native shelf read also scans watched folders.
  readonly shelfLoadState?: "loading" | "error" | "ready";
  readonly onRetryShelf?: () => void | Promise<boolean | void>;
  readonly groups: readonly ShelfGroup[];
  readonly isOffline: boolean;
  readonly largeText: boolean;
  readonly importingNote: string | null;
  readonly opProgress?: LibraryOpProgress | null;
  readonly onCancelLibraryOp?: () => void;
  readonly byosConnected?: boolean;
  readonly withdrawableCoReadingIds?: ReadonlySet<string>;
  readonly folderScanPreview?: FolderScanPreview | null;
  readonly onCloseFolderScanPreview?: () => void;
  readonly onConfirmFolderScan?: (options: FolderCommitOptions) => void | Promise<void>;
  readonly nativeDragging?: boolean;
  readonly importNotice?: string | null;
  readonly onDismissImportNotice?: () => void;
  readonly dropReportHost?: HTMLElement | null;
  readonly onDropReportVisibleChange?: (visible: boolean) => void;
  readonly onOpenBook: (book: ShelfBook) => void;
  readonly onOpenBookAtLocation?: (bookId: string, chapterIndex: number) => void;
  readonly onLoadBookJourney?: (bookId: string, cursor?: number) => Promise<BookJourneySummary>;
  readonly onImportFiles: (files: readonly File[], mode: StorageMode) => void | Promise<void>;
  readonly onImportNativePicker: (mode: StorageMode) => void | Promise<void>;
  readonly onImportNativeFolder: () => void | Promise<void>;
  readonly onCreateGroup: (name: string) => Promise<void>;
  readonly onDeleteGroup: (groupId: string) => Promise<void>;
  readonly onAssignGroup: (bookIds: readonly string[], groupId: string | null) => Promise<void>;
  readonly onUpdateMetadata: (
    bookId: string,
    patch: Omit<BookMetadataPatch, "coverDataUrl"> & { readonly coverUrl?: string | null },
  ) => Promise<boolean | void>;
  readonly onMarkFinished: (bookIds: readonly string[], finished: boolean) => Promise<void>;
  readonly onResetProgress: (bookId: string) => Promise<void>;
  readonly onRemoveBooks: (
    bookIds: readonly string[],
    plan?: BookRemoveConfirmPlan,
  ) => Promise<void>;
  readonly onRelinkFile: (bookId: string) => Promise<void>;
  readonly onDownloadCoReading: (bookId: string) => Promise<void>;
  readonly onSubmitToCoReading?: (book: ShelfBook) => void;
  readonly onOpenSubmitCoReading?: () => void;
  readonly onOpenGlobalSearch: () => void;
  readonly onGoCoReading: () => void;
  readonly onGoByosRestore: () => void;
  readonly onSavePng?: FinisBookplateModalProps["onSavePng"];
  readonly onSharePng?: FinisBookplateModalProps["onSharePng"];
  readonly onCopyPng?: FinisBookplateModalProps["onCopyPng"];
}

export function BookshelfView({
  books: shelfBooks,
  downloadStates,
  shelfLoadState = "ready",
  onRetryShelf,
  groups,
  isOffline,
  largeText,
  importingNote,
  opProgress,
  onCancelLibraryOp,
  byosConnected,
  withdrawableCoReadingIds,
  folderScanPreview: scanPreview,
  onCloseFolderScanPreview,
  onConfirmFolderScan = () => {
    throw new Error("无法开始导入文件夹");
  },
  nativeDragging,
  importNotice,
  onDismissImportNotice,
  dropReportHost: reportTarget,
  onDropReportVisibleChange,
  onOpenBook,
  onOpenBookAtLocation,
  onLoadBookJourney,
  onImportFiles,
  onImportNativePicker,
  onImportNativeFolder,
  onCreateGroup,
  onDeleteGroup,
  onAssignGroup,
  onUpdateMetadata,
  onMarkFinished,
  onResetProgress,
  onRemoveBooks,
  onRelinkFile,
  onDownloadCoReading,
  onSubmitToCoReading,
  onOpenSubmitCoReading,
  onGoCoReading,
  onOpenGlobalSearch,
  onGoByosRestore,
  onSavePng,
  onSharePng,
  onCopyPng,
}: BookshelfViewProps) {
  const [preferences, setPreferences] = useState(loadShelfPreferences);
  const { filter, sortBy, viewMode } = preferences;
  const [limit, setLimit] = useState(BATCH_SIZE);
  const [search, setSearch] = useState<typeof EMPTY_SEARCH | null>(null);
  const searchOpen = search !== null;
  const { query, author, format } = search ?? EMPTY_SEARCH;
  const searchQuery = query.trim();
  const deferredQuery = useDeferredValue(searchQuery);
  const deferredSort = useDeferredValue(sortBy);
  const resultQuery = searchQuery ? deferredQuery : "";
  const resultsPending = resultQuery !== searchQuery || deferredSort !== sortBy;
  const hasSearchConditions = Boolean(searchQuery || author || format);
  const shelfRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const cardsRef = useRef<HTMLDivElement>(null);
  const firstNewBook = useRef<number | null>(null);
  const [viewMenuOpen, setViewMenuOpen] = useState(false);
  const [importMenuOpen, setImportMenuOpen] = useState(false);
  const [selecting, setSelecting] = useState(false);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(new Set());
  const [batchBusy, setBatchBusy] = useState(false);
  const batchId = useRef(0);
  const batchLock = useRef<Promise<void> | null>(null);
  const [bookSheet, setBookSheet] = useState<{
    kind: "actions" | "detail" | "bookplate";
    book: ShelfBook;
  } | null>(null);
  const [removeDialogBooks, setRemoveDialogBooks] = useState<readonly ShelfBook[] | null>(null);
  const [removeBusy, setRemoveBusy] = useState(false);
  const removeLock = useRef<Promise<void> | null>(null);
  const editSequence = useRef(0);
  const [editSession, setEditSession] = useState<{ id: number; book: ShelfBook } | null>(null);
  const editBook = editSession?.book ?? null;
  const groupSequence = useRef(0);
  const [groupDialog, setGroupDialog] = useState<{
    id: number;
    bookIds: readonly string[] | null;
    batch: boolean;
  } | null>(null);
  const groupDialogOpen = groupDialog !== null;
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const [dismissedScanId, setDismissedScanId] = useState<string | null>(null);
  const folderScanPreview = scanPreview?.scanId === dismissedScanId ? null : scanPreview;
  const closeFolderScanPreview =
    onCloseFolderScanPreview ?? (() => setDismissedScanId(folderScanPreview?.scanId ?? null));
  const [exportChoice, setExportChoice] = useState<{
    id: string;
    destination: BookExportDestination;
  } | null>(null);
  const exportLock = useRef(false);
  const exportTarget =
    exportChoice &&
    shelfBooks.find((item) => item.id === exportChoice.id && !item.coReadingTakenDown);
  const [localNotice, setDropNotice] = useState<string | null>(null);
  // An omitted host keeps standalone rendering. The shell passes null while
  // its shelf slot is unavailable, including reading and privacy screens.
  const dropReportHost = reportTarget ?? null;
  const reportsEnabled = reportTarget !== null;
  const dropNotice = reportsEnabled ? (localNotice ?? importNotice ?? null) : null;
  const reportVisible = reportsEnabled && Boolean(opProgress || importingNote || dropNotice);
  useLayoutEffect(() => {
    if (!reportVisible || !onDropReportVisibleChange) return;
    onDropReportVisibleChange(true);
    return () => onDropReportVisibleChange(false);
  }, [reportVisible, onDropReportVisibleChange]);
  const dismissNotice = () => {
    if (localNotice) setDropNotice(null);
    else onDismissImportNotice?.();
  };
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragDepthRef = useRef(0);
  // The native path handler can finish before the matching DOM drop reaches the shelf.
  const nativeDragSeen = useRef(false);
  const importDisabled = Boolean(
    importingNote ||
    folderScanPreview ||
    (opProgress && opProgress.phase !== "done" && opProgress.phase !== "cancelled"),
  );
  const singleTarget = removeDialogBooks?.length === 1 ? removeDialogBooks[0] : null;
  const canWithdrawCoReading =
    singleTarget?.origin === "coreading" &&
    Boolean(
      withdrawableCoReadingIds?.has(singleTarget.coReadingBookId ?? singleTarget.id) ||
      withdrawableCoReadingIds?.has(singleTarget.coReadingSlug ?? ""),
    );

  const books = useMemo(() => shelfBooks.filter((book) => !book.coReadingTakenDown), [shelfBooks]);
  // Keep the last visible books usable while a background refresh runs or fails.
  const initialState = books.length ? "ready" : shelfLoadState;
  const openBook = bookSheet?.book ?? editBook;
  const liveBook = openBook
    ? (books.find(
        (book) => book.id === openBook.id && book.stableIdentity === openBook.stableIdentity,
      ) ?? null)
    : null;

  useEffect(() => {
    if (!openBook || liveBook) return;
    setBookSheet(null);
    setEditSession(null);
  }, [liveBook, openBook]);

  if (
    shelfLoadState === "ready" &&
    !isCoreFilter(filter) &&
    !groups.some((group) => group.id === filter)
  ) {
    setPreferences({ ...preferences, filter: "all" });
    setLimit(BATCH_SIZE);
  }

  const changePreferences = (change: Partial<ShelfPreferences>) => {
    const next = { ...preferences, ...change };
    if (next.filter === filter && next.viewMode === viewMode && next.sortBy === sortBy) return;
    setPreferences(next);
    saveShelfPreferences(next);
    setLimit(BATCH_SIZE);
  };

  const changeSearch = (value: typeof EMPTY_SEARCH | null) => {
    if (value || hasSearchConditions) setLimit(BATCH_SIZE);
    setSearch(value);
  };

  const closeSearch = () => {
    changeSearch(null);
    const toggle = shelfRef.current?.querySelector<HTMLButtonElement>(
      'button[aria-keyshortcuts="/"]',
    );
    (toggle ?? shelfRef.current)?.focus({ preventScroll: true });
  };

  const { matches, authors, formats } = useMemo(
    () =>
      buildShelfResults(
        books,
        filter,
        resultQuery,
        deferredSort,
        searchOpen ? { author, format } : undefined,
      ),
    [books, filter, resultQuery, deferredSort, searchOpen, author, format],
  );
  const visibleBooks = useMemo(() => matches.slice(0, limit), [matches, limit]);
  const recentBooks = useMemo(
    () =>
      books
        .filter((book) => Boolean(book.lastOpenedAt))
        .sort((a, b) => (b.lastOpenedAt ?? "").localeCompare(a.lastOpenedAt ?? ""))
        .slice(0, 3),
    [books],
  );
  const continueBook = filter === "all" && !hasSearchConditions ? recentBooks[0] : null;
  const coreadingFilter = filter === "coreading" && !selecting && !hasSearchConditions;
  const visibleSelection = useMemo(
    () => pruneSelection(selectedIds, visibleBooks),
    [selectedIds, visibleBooks],
  );
  const allVisibleSelected = areAllVisibleSelected(visibleBooks, visibleSelection);
  const groupTargetIds = useMemo(
    () => (groupDialog?.batch ? [...visibleSelection] : (groupDialog?.bookIds ?? null)),
    [groupDialog, visibleSelection],
  );

  const invalidateBatch = useCallback(() => {
    batchId.current++;
    batchLock.current = null;
    setBatchBusy(false);
  }, []);

  const exitMultiSelect = useCallback(() => {
    invalidateBatch();
    setSelecting(false);
    setSelectedIds(new Set());
  }, [invalidateBatch]);

  const closeGroups = (exitSelection: boolean) => {
    if (!groupDialog || groupDialog.id !== groupSequence.current) return;
    groupSequence.current++;
    setGroupDialog(null);
    if (!groupDialog.batch) return;
    if (exitSelection) exitMultiSelect();
    else invalidateBatch();
  };

  const runBatch = (write: (ids: readonly string[]) => Promise<void>) => {
    // Share the in-flight promise with repeated submissions, including the group dialog.
    if (batchLock.current) return batchLock.current;
    const ids = [...pruneSelection(selectedIds, visibleBooks)];
    if (resultsPending || !selecting || !ids.length) return Promise.resolve();
    const id = ++batchId.current;
    setBatchBusy(true);
    const operation = Promise.resolve()
      .then(() => write(ids))
      .then(() => {
        if (batchId.current !== id) return;
        if (groupDialog?.batch) closeGroups(true);
        else exitMultiSelect();
      })
      .finally(() => {
        if (batchId.current === id) invalidateBatch();
      });
    batchLock.current = operation;
    return operation;
  };

  useLayoutEffect(() => {
    // Closing a menu can unmount the focused button. Keep shortcuts within the shelf.
    if (!viewMenuOpen && !importMenuOpen && document.activeElement === document.body) {
      shelfRef.current?.focus({ preventScroll: true });
    }
  }, [viewMenuOpen, importMenuOpen, selecting]);

  useLayoutEffect(() => {
    if (firstNewBook.current === null) return;
    cardsRef.current
      ?.querySelectorAll<HTMLButtonElement>(BOOK_BUTTON)
      [firstNewBook.current]?.focus();
    firstNewBook.current = null;
  }, [limit]);

  useEffect(() => {
    if (resultsPending) return;
    setSelectedIds((previous) => {
      const next = pruneSelection(previous, visibleBooks);
      return next.size === previous.size ? previous : next;
    });
  }, [visibleBooks, resultsPending]);

  useEffect(() => {
    if (books.length) return;
    setSearch(null);
    setLimit(BATCH_SIZE);
    setImportMenuOpen(false);
    setViewMenuOpen(false);
    if (selecting) exitMultiSelect();
    if (groupDialogOpen) {
      groupSequence.current++;
      setGroupDialog(null);
    }
  }, [books.length, selecting, groupDialogOpen, exitMultiSelect]);

  const dialogOpen = Boolean(removeDialogBooks || folderScanPreview);
  const dismissDialog = () => {
    if (removeDialogBooks) {
      if (!removeLock.current) setRemoveDialogBooks(null);
    } else if (folderScanPreview) {
      closeFolderScanPreview();
    }
  };

  useBackHandler(
    Boolean(
      dialogOpen ||
      dropNotice ||
      bookSheet ||
      editBook ||
      groupDialogOpen ||
      importMenuOpen ||
      viewMenuOpen ||
      searchOpen ||
      selecting,
    ),
    () => {
      if (dialogOpen) dismissDialog();
      else if (dropNotice) dismissNotice();
      else if (bookSheet) setBookSheet(null);
      else if (editBook) setEditSession(null);
      else if (groupDialogOpen) closeGroups(false);
      else if (importMenuOpen) setImportMenuOpen(false);
      else if (viewMenuOpen) setViewMenuOpen(false);
      else if (searchOpen) closeSearch();
      else if (selecting) exitMultiSelect();
    },
  );

  const handleShelfKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (
      event.defaultPrevented ||
      event.nativeEvent.isComposing ||
      event.keyCode === 229 ||
      event.ctrlKey ||
      event.altKey ||
      event.metaKey ||
      event.shiftKey
    )
      return;
    if (dialogOpen) {
      if (event.key === "Escape" && !event.repeat) {
        event.preventDefault();
        dismissDialog();
      }
      return;
    }
    if (
      !books.length ||
      openBook ||
      groupDialogOpen ||
      viewMenuOpen ||
      importMenuOpen ||
      dropNotice
    )
      return;

    const target = event.target;
    if (!(target instanceof HTMLElement) || !event.currentTarget.contains(target)) return;
    if (event.key === "/") {
      if (
        target.isContentEditable ||
        target.closest('input, textarea, select, [role="textbox"]') ||
        document.querySelector(
          'dialog[open], [aria-modal="true"], [role="dialog"], [role="alertdialog"]',
        )
      )
        return;
      event.preventDefault();
      if (searchOpen) searchRef.current?.focus();
      else setSearch(EMPTY_SEARCH);
      return;
    }

    if (target === searchRef.current && event.key === "Enter" && searchQuery) {
      event.preventDefault();
      if (resultsPending) return;
      cardsRef.current?.querySelector<HTMLButtonElement>(BOOK_BUTTON)?.click();
      return;
    }
    if (!event.key.startsWith("Arrow") || !cardsRef.current) return;
    if (target === searchRef.current && event.key === "ArrowDown") {
      event.preventDefault();
      if (resultsPending) return;
      cardsRef.current.querySelector<HTMLButtonElement>(BOOK_BUTTON)?.focus();
      return;
    }
    if (!target.matches(BOOK_BUTTON)) return;
    const list = viewMode === "list";
    const horizontal = event.key === "ArrowLeft" || event.key === "ArrowRight";
    if (list && horizontal) return;
    event.preventDefault();
    const cards = Array.from(cardsRef.current.querySelectorAll<HTMLElement>(BOOK_BUTTON));
    const index = cards.indexOf(target);
    // The browser resolves the container's repeat() tracks after every resize.
    const columns = list
      ? 1
      : getComputedStyle(cardsRef.current).gridTemplateColumns.split(/\s+/).length;
    const step = horizontal ? 1 : columns;
    const next = index + (event.key === "ArrowUp" || event.key === "ArrowLeft" ? -step : step);
    if (horizontal && Math.floor(index / columns) !== Math.floor(next / columns)) return;
    cards[next]?.focus();
  };

  const toggleSelect = useCallback(
    (bookId: string) => {
      invalidateBatch();
      setSelectedIds((previous) => {
        const next = new Set(previous);
        if (next.has(bookId)) next.delete(bookId);
        else next.add(bookId);
        return next;
      });
    },
    [invalidateBatch],
  );

  // App supplies a fresh callback on shell renders. Keep the last committed
  // action without forcing every mounted book to render again.
  const openBookRef = useRef(onOpenBook);
  useLayoutEffect(() => {
    openBookRef.current = onOpenBook;
  }, [onOpenBook]);
  const openCard = useCallback((book: ShelfBook) => openBookRef.current(book), []);
  const selectByLongPress = useCallback((book: ShelfBook) => {
    // A press timer may have started before the search changed.
    if (!cardsRef.current || cardsRef.current.inert) return;
    setSelecting(true);
    setSelectedIds(new Set([book.id]));
  }, []);
  const openActions = useCallback((book: ShelfBook) => setBookSheet({ kind: "actions", book }), []);
  const toggleViewMenu = useCallback(() => {
    setViewMenuOpen((open) => !open);
    setImportMenuOpen(false);
  }, []);
  const toggleImportMenu = useCallback(() => {
    setImportMenuOpen((open) => !open);
    setViewMenuOpen(false);
  }, []);

  const openGroupManager = (bookIds: readonly string[] | null = null) => {
    setBookSheet(null);
    setGroupDialog({ id: ++groupSequence.current, bookIds, batch: selecting });
  };

  const openEditMetadata = (book: ShelfBook | null) => {
    if (!book) return;
    setBookSheet(null);
    setEditSession({ id: ++editSequence.current, book });
  };

  // A late completion must not dismiss a sheet opened for a new action.
  const closeExport = () => setExportChoice(null);
  useBackHandler(Boolean(exportTarget), closeExport);
  function chooseExport(book: ShelfBook, destination: BookExportDestination) {
    if (exportLock.current) return;
    closeBookSheet();
    setExportChoice({ id: book.id, destination });
  }
  async function deliverBook(format: BookExportFormat) {
    if (!exportChoice || !exportTarget || exportLock.current) return;
    const port = getClientPort();
    const { destination } = exportChoice;
    const action = destination === "share" ? "分享" : "另存";
    closeExport();
    if (!port.exportBook) return setDropNotice("无法导出电子书，请重新打开应用后重试。");
    exportLock.current = true;
    setDropNotice(`正在准备《${exportTarget.title}》…`);
    try {
      const result = await port.exportBook(exportTarget.id, format, destination);
      if (result.cancelled) setDropNotice(`已取消${action}。`);
      else if (result.exported)
        setDropNotice(
          destination === "share"
            ? `已打开《${exportTarget.title}》的分享菜单。`
            : `已保存《${exportTarget.title}》的副本。`,
        );
      else setDropNotice(`${action}未完成，请重试。`);
    } catch (error) {
      const code = error instanceof Error ? error.message : String(error);
      if (code.includes("cancelled")) setDropNotice(`已取消${action}。`);
      else if (code.includes("book_taken_down")) setDropNotice("这本书已下架，无法导出。");
      else if (code.includes("original_")) setDropNotice("原文件已移动或修改，请重新关联后重试。");
      else if (code.includes("book_no_text"))
        setDropNotice("书中没有可导出的文字，请选择 EPUB 格式。");
      else if (code.includes("book_not_offline"))
        setDropNotice("书籍内容不完整，请重新下载或导入。");
      else setDropNotice(`${action}失败，请检查存储空间和文件权限。`);
    } finally {
      exportLock.current = false;
    }
  }
  const closeBookSheet = () => setBookSheet((current) => (current === bookSheet ? null : current));

  const retryShelf = async () => {
    // App owns loading, errors, and retries for the same read generation.
    if (!onRetryShelf || shelfLoadState === "loading") return;
    try {
      await onRetryShelf();
    } catch {
      // The last failed state remains visible.
    }
  };

  const requestRemove = (book: ShelfBook) => {
    setBookSheet(null);
    setRemoveDialogBooks([book]);
  };

  const confirmRemove = (plan: BookRemoveConfirmPlan) => {
    const targets = removeDialogBooks;
    if (!targets?.length) return;
    if (removeLock.current) return removeLock.current;
    if (selecting) {
      setRemoveDialogBooks(null);
      exitMultiSelect();
    }
    setRemoveBusy(true);
    const operation = Promise.resolve()
      .then(() =>
        onRemoveBooks(
          targets.map((book) => book.id),
          plan,
        ),
      )
      .then(() => {
        if (!selecting) setRemoveDialogBooks(null);
      })
      .catch((error: unknown) => {
        // Single-book failures stay in the dialog. A batch may have partly succeeded.
        if (!selecting) throw error;
        setDropNotice("部分书籍可能未移除，请核对书架后重试。");
      })
      .finally(() => {
        removeLock.current = null;
        setRemoveBusy(false);
      });
    removeLock.current = operation;
    return operation;
  };

  const runImport = async (start: () => void | Promise<void>) => {
    if (importDisabled) return;
    setDropNotice(null);
    try {
      await start();
    } catch {
      // Keep a more specific per-file report if the importer already supplied one.
      setDropNotice((notice) => notice ?? "导入失败，请检查文件和可用空间后重试。");
    }
  };

  const triggerCopyImport = () => {
    if (importDisabled) return;
    if (isTauriRuntime()) void runImport(() => onImportNativePicker("copy"));
    else fileInputRef.current?.click();
  };

  const resetDrag = () => {
    dragDepthRef.current = 0;
    nativeDragSeen.current = false;
    setIsDraggingFiles(false);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    const nativeDrop = nativeDragging || nativeDragSeen.current;
    resetDrag();
    if (importDisabled) return;
    if (nativeDrop && isTauriRuntime() && nativePlatform() === "desktop") return;
    setImportMenuOpen(false);
    const files = Array.from(event.dataTransfer.files);
    if (!files.length) {
      setDropNotice("请拖入书籍文件。");
      return;
    }
    void runImport(() => onImportFiles(files, "copy"));
  };

  const cardProps = (book: ShelfBook): BookshelfCardItemProps => ({
    book,
    selecting,
    selected: visibleSelection.has(book.id),
    onOpenBook: openCard,
    onToggleSelect: toggleSelect,
    onLongPress: selectByLongPress,
    onOpenActions: openActions,
  });

  return (
    <div
      ref={shelfRef}
      tabIndex={-1}
      onKeyDown={handleShelfKey}
      role="region"
      aria-label="书架"
      className={`ps-shelf-container relative mx-auto w-full max-w-[1180px] px-4 pt-3 sm:px-7 ${selecting ? "pb-28" : "pb-8"}`}
      onDragEnter={(event) => {
        event.preventDefault();
        dragDepthRef.current += 1;
        if (nativeDragging) nativeDragSeen.current = true;
        if (!importDisabled && !nativeDragSeen.current) setIsDraggingFiles(true);
      }}
      onDragOver={(event) => {
        event.preventDefault();
        if (nativeDragging) nativeDragSeen.current = true;
        event.dataTransfer.dropEffect = importDisabled ? "none" : "copy";
      }}
      onDragLeave={(event) => {
        event.preventDefault();
        dragDepthRef.current -= 1;
        if (dragDepthRef.current <= 0) resetDrag();
      }}
      onDrop={handleDrop}
    >
      <input
        ref={fileInputRef}
        type="file"
        multiple
        aria-label="选择一本或多本书籍"
        className="hidden"
        onChange={(event) => {
          const files = Array.from(event.target.files ?? []);
          if (files.length > 0) void runImport(() => onImportFiles(files, "copy"));
          event.target.value = "";
        }}
      />

      {exportTarget && exportChoice && (
        <WarmDrawer
          open
          title={exportChoice.destination === "save" ? "另存电子书" : "分享电子书"}
          onClose={closeExport}
        >
          <p className="truncate text-[14px] font-medium">{exportTarget.title}</p>
          <div className="flex flex-col divide-y divide-[var(--border-hair)]">
            {exportTarget.origin !== "coreading" && (
              <button
                type="button"
                className="min-h-[44px] text-left"
                onClick={() => void deliverBook("original")}
              >
                原文件（{exportTarget.format}）
              </button>
            )}
            <button
              type="button"
              className="min-h-[44px] text-left"
              onClick={() => void deliverBook("epub")}
            >
              EPUB 电子书
            </button>
            {exportTarget.format !== "CBZ" && exportTarget.format !== "ZIP" && (
              <button
                type="button"
                className="min-h-[44px] text-left"
                onClick={() => void deliverBook("txt")}
              >
                TXT 纯文本
              </button>
            )}
          </div>
        </WarmDrawer>
      )}
      <BookshelfDropOverlay
        reportContainer={dropReportHost}
        importingNote={reportsEnabled ? importingNote : null}
        opProgress={reportsEnabled ? (opProgress ?? null) : null}
        {...(onCancelLibraryOp && { onCancelOp: onCancelLibraryOp })}
        isDraggingFiles={isDraggingFiles || Boolean(nativeDragging)}
        dropNotice={dropNotice}
        onDismiss={dismissNotice}
      />

      <BookshelfToolbar
        empty={books.length === 0}
        importing={importDisabled}
        matchCount={matches.length}
        visibleCount={visibleBooks.length}
        searchOpen={searchOpen}
        filter={filter}
        groups={groups}
        selecting={selecting}
        selectedCount={visibleSelection.size}
        batchBusy={batchBusy || removeBusy || resultsPending}
        resultsPending={resultsPending}
        allVisibleSelected={allVisibleSelected}
        viewMode={viewMode}
        sortBy={sortBy}
        viewMenuOpen={viewMenuOpen && !dialogOpen}
        importMenuOpen={importMenuOpen && !dialogOpen}
        onFilterChange={(filter) => changePreferences({ filter })}
        onOpenGroups={() => openGroupManager()}
        onExitSelection={exitMultiSelect}
        onSelectAllVisible={() => {
          if (resultsPending) return;
          if (!batchLock.current) invalidateBatch();
          setSelectedIds(
            allVisibleSelected ? new Set() : new Set(visibleBooks.map((book) => book.id)),
          );
        }}
        onToggleViewMenu={toggleViewMenu}
        onToggleImportMenu={toggleImportMenu}
        onViewModeChange={(mode) => {
          changePreferences({ viewMode: mode });
          setViewMenuOpen(false);
        }}
        onSortChange={(sort) => {
          changePreferences({ sortBy: sort });
          setViewMenuOpen(false);
        }}
        onStartSelecting={() => {
          setSelecting(true);
          setViewMenuOpen(false);
        }}
        onImportCopy={() => {
          setImportMenuOpen(false);
          triggerCopyImport();
        }}
        onImportLink={() => {
          setImportMenuOpen(false);
          void runImport(() => onImportNativePicker("link"));
        }}
        onImportFolder={() => {
          setImportMenuOpen(false);
          void runImport(onImportNativeFolder);
        }}
        onToggleSearch={() => {
          setViewMenuOpen(false);
          setImportMenuOpen(false);
          if (searchOpen) closeSearch();
          else setSearch(EMPTY_SEARCH);
        }}
        onAssignSelected={() => {
          if (!resultsPending && !batchLock.current && visibleSelection.size) openGroupManager();
        }}
        onMarkSelectedFinished={() =>
          void runBatch((ids) => onMarkFinished(ids, true)).catch(() =>
            setDropNotice("标记失败，请重试。"),
          )
        }
        onRemoveSelected={() => {
          if (resultsPending || !selecting || batchLock.current || removeLock.current) return;
          const targets = visibleBooks.filter((book) => visibleSelection.has(book.id));
          if (targets.length) setRemoveDialogBooks(targets);
        }}
      />
      {isOffline ? (
        <div className="mb-3">
          <OfflineBanner />
        </div>
      ) : null}

      {initialState === "loading" ? (
        <p
          role="status"
          className="ps-ui-label m-0 py-12 text-center text-[14px] text-[var(--ink-secondary)]"
        >
          正在加载书架…
        </p>
      ) : initialState === "error" ? (
        <div role="alert">
          <EmptyPlate
            title="书架加载失败"
            primaryAction={
              onRetryShelf && (
                <button
                  type="button"
                  className="ps-action-btn ps-focus-inset ps-pressable"
                  onClick={retryShelf}
                >
                  重试
                </button>
              )
            }
          />
        </div>
      ) : books.length === 0 ? (
        <BookshelfEmptyHero
          importing={importDisabled}
          onImport={triggerCopyImport}
          onImportFolder={() => void runImport(onImportNativeFolder)}
          onGoCoReading={onGoCoReading}
          onGoByosRestore={onGoByosRestore}
        />
      ) : (
        <>
          {searchOpen ? (
            <div className="mb-3">
              <div>
                <label className="sr-only" htmlFor="shelf-search">
                  搜索书架
                </label>
                <SearchField
                  inputRef={searchRef}
                  onExit={closeSearch}
                  id="shelf-search"
                  aria-keyshortcuts="/"
                  aria-label="筛选书名、作者或简介"
                  value={query}
                  onValueChange={(query) => changeSearch({ ...search, query })}
                  placeholder="搜索书架…"
                  autoFocus
                />
              </div>
              <div className="-mx-1 flex min-w-0 flex-nowrap gap-x-3 overflow-x-auto overscroll-x-contain p-1 empty:hidden [&>select]:shrink-0 [&>select]:basis-auto">
                <button
                  type="button"
                  className="ps-touch-btn ps-ui-label shrink-0 sm:hidden"
                  onClick={onOpenGlobalSearch}
                >
                  全库搜索
                </button>
                <ShelfFacetSelect
                  label="作者"
                  options={authors}
                  value={author}
                  onChange={(author) => changeSearch({ ...search, author })}
                />
                <ShelfFacetSelect
                  label="格式"
                  options={formats}
                  value={format}
                  onChange={(format) => changeSearch({ ...search, format })}
                />
              </div>
            </div>
          ) : null}
          {!selecting && !searchOpen && continueBook ? (
            <ContinueReadingBanner
              book={continueBook}
              recentBooks={recentBooks}
              onOpenBook={onOpenBook}
            />
          ) : null}

          {coreadingFilter && visibleBooks.length > 0 ? (
            <div className="mb-4 flex min-w-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hair)] pb-3">
              <span className="ps-ui-label min-w-0 truncate text-[12px] text-[var(--ink-secondary)]">
                共读书目
              </span>
              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  className="ps-touch-btn ps-ui-label min-h-[44px] min-w-[44px] cursor-pointer border-0 bg-transparent px-1 text-[12px] text-[var(--ink-secondary)] underline decoration-[var(--border-control)] underline-offset-4 hover:text-[var(--ink-primary)]"
                  onClick={onGoCoReading}
                >
                  前往共读室 <span aria-hidden="true">→</span>
                </button>
                {onOpenSubmitCoReading ? (
                  <button
                    type="button"
                    className="ps-bracket-btn ps-bracket-btn--compact"
                    onClick={onOpenSubmitCoReading}
                  >
                    <Icon name="book-marked" size={16} />
                    发起共读
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}

          {visibleBooks.length === 0 ? (
            coreadingFilter ? (
              <EmptyPlate
                icon="users"
                title="书架里还没有共读书"
                description="去共读室加入当期书目，或将本地书发起共读。"
                primaryAction={
                  <button type="button" className="ps-cta" onClick={onGoCoReading}>
                    去共读室看看
                  </button>
                }
                secondaryActions={
                  onOpenSubmitCoReading ? (
                    <button
                      type="button"
                      className="ps-bracket-btn ps-bracket-btn--lobby"
                      onClick={onOpenSubmitCoReading}
                    >
                      发起共读
                    </button>
                  ) : null
                }
              />
            ) : (
              <EmptyPlate
                icon={filter === "coreading" ? "users" : "search"}
                title="没有符合条件的书"
                description={
                  hasSearchConditions
                    ? "试试其他关键词、作者或格式。"
                    : "清除筛选即可查看全部书籍。"
                }
                primaryAction={
                  <button
                    type="button"
                    className="ps-action-btn ps-focus-inset ps-pressable"
                    onClick={() => {
                      if (hasSearchConditions) {
                        changeSearch(EMPTY_SEARCH);
                        searchRef.current?.focus();
                        return;
                      }
                      changePreferences({ filter: "all" });
                      closeSearch();
                    }}
                  >
                    {hasSearchConditions ? "清除搜索" : "清除筛选"}
                  </button>
                }
              />
            )
          ) : (
            <div
              ref={cardsRef}
              aria-busy={resultsPending}
              inert={resultsPending}
              className={viewMode === "list" ? "flex flex-col" : "ps-shelf-grid"}
              data-density={viewMode === "large" ? "large" : "normal"}
              data-large-text={largeText ? "true" : "false"}
            >
              {visibleBooks.map((book) =>
                viewMode === "list" ? (
                  <BookListRow key={book.id} {...cardProps(book)} />
                ) : (
                  <BookGridTile key={book.id} {...cardProps(book)} />
                ),
              )}
            </div>
          )}
          {visibleBooks.length < matches.length ? (
            <button
              type="button"
              className="ps-focus-inset ps-ui-label mt-4 min-h-[44px] w-full cursor-pointer border-0 border-t border-[var(--border-hair)] bg-transparent text-[13px] text-[var(--ink-primary)]"
              disabled={resultsPending}
              onClick={() => {
                firstNewBook.current = visibleBooks.length;
                setLimit((current) => current + BATCH_SIZE);
              }}
            >
              显示更多（剩余 {matches.length - visibleBooks.length} 本）
            </button>
          ) : null}
        </>
      )}

      {liveBook || groupDialogOpen || dialogOpen ? (
        <Suspense fallback={null}>
          <BookshelfOverlays
            {...(downloadStates ? { downloadStates } : {})}
            activeMenuBook={bookSheet?.kind === "actions" ? liveBook : null}
            detailBook={bookSheet?.kind === "detail" ? liveBook : null}
            bookplateBook={bookSheet?.kind === "bookplate" ? liveBook : null}
            editBook={editBook && liveBook}
            groupDialogOpen={groupDialogOpen}
            groupTargetIds={groupTargetIds}
            groups={groups}
            onCloseActions={closeBookSheet}
            onCloseDetail={closeBookSheet}
            onCloseBookplate={() =>
              setBookSheet((current) =>
                current?.kind === "bookplate" ? { kind: "detail", book: current.book } : null,
              )
            }
            onCloseEdit={() => setEditSession(null)}
            onCloseGroups={() => closeGroups(true)}
            onOpenBook={(book) => {
              closeBookSheet();
              onOpenBook(book);
            }}
            onOpenBookAtLocation={onOpenBookAtLocation}
            onLoadBookJourney={onLoadBookJourney}
            onOpenDetail={() => {
              if (liveBook) setBookSheet({ kind: "detail", book: liveBook });
            }}
            onOpenBookplate={(book) => setBookSheet({ kind: "bookplate", book })}
            {...(onSavePng ? { onSavePng } : {})}
            {...(onSharePng ? { onSharePng } : {})}
            {...(onCopyPng ? { onCopyPng } : {})}
            onEditMetadata={() => openEditMetadata(liveBook)}
            onManageGroups={() => {
              if (liveBook) openGroupManager([liveBook.id]);
            }}
            {...(onSubmitToCoReading
              ? {
                  onSubmitToCoReading: (book: ShelfBook) => {
                    closeBookSheet();
                    onSubmitToCoReading(book);
                  },
                }
              : {})}
            onDownload={async (book) => {
              await onDownloadCoReading(book.coReadingBookId ?? book.id);
              closeBookSheet();
            }}
            {...(isTauriRuntime()
              ? {
                  ...(nativePlatform() === "android" || nativePlatform() === "ios"
                    ? {
                        onShareBookFile: (book: ShelfBook) => chooseExport(book, "share"),
                      }
                    : {}),
                  onSaveBookFile: (book: ShelfBook) => chooseExport(book, "save"),
                  onUpgradeEpub: async (book: ShelfBook) => {
                    closeBookSheet();
                    const port = getClientPort();
                    if (!port.upgradeEpub) {
                      setDropNotice("当前设备不支持重新解析。");
                      return;
                    }
                    setDropNotice("正在重新解析排版与注释…");
                    try {
                      const result = await port.upgradeEpub(book.id);
                      if (result.upgraded) {
                        await onRetryShelf?.();
                      }
                      setDropNotice(
                        result.upgraded
                          ? `已重新解析《${book.title}》排版与注释，找到 ${result.notesCount ?? 0} 条注释、${result.glyphsCount ?? 0} 个行内字形或插图。`
                          : "排版与注释已是最新。",
                      );
                    } catch {
                      setDropNotice("重新解析失败，请确认原 EPUB 文件完整可用。");
                    }
                  },
                }
              : {})}
            onRelink={async (book) => {
              closeBookSheet();
              await onRelinkFile(book.id).catch(() => setDropNotice("关联文件失败，请重试。"));
            }}
            onToggleFinished={async (book) => {
              closeBookSheet();
              await onMarkFinished([book.id], !book.isFinished).catch(() =>
                setDropNotice("标记失败，请重试。"),
              );
            }}
            onResetProgress={async (book) => {
              closeBookSheet();
              await onResetProgress(book.id).catch(() =>
                setDropNotice("重置阅读进度失败，请重试。"),
              );
            }}
            onRequestRemove={requestRemove}
            removeDialogBooks={removeDialogBooks}
            byosConnected={Boolean(byosConnected)}
            canWithdrawCoReading={canWithdrawCoReading}
            removeBusy={removeBusy}
            onCloseRemove={() => setRemoveDialogBooks(null)}
            onConfirmRemove={confirmRemove}
            folderScanPreview={folderScanPreview ?? null}
            onCloseFolderScanPreview={closeFolderScanPreview}
            onConfirmFolderScan={onConfirmFolderScan}
            onSaveMetadata={async (book, { coverDataUrl, ...metadata }) => {
              const saved = await onUpdateMetadata(book.id, {
                ...metadata,
                ...(coverDataUrl !== undefined && { coverUrl: coverDataUrl }),
              });
              if (saved !== false)
                setEditSession((current) => (current?.id === editSession?.id ? null : current));
            }}
            onCreateGroup={onCreateGroup}
            onDeleteGroup={onDeleteGroup}
            onAssignGroup={(ids, groupId) => {
              if (!groupDialog?.batch) return onAssignGroup(ids, groupId);
              if (groupDialog.id !== groupSequence.current) return Promise.resolve();
              return runBatch((targets) => onAssignGroup(targets, groupId));
            }}
          />
        </Suspense>
      ) : null}
    </div>
  );
}

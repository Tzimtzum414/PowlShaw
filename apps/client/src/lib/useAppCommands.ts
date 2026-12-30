import { useEffect, useEffectEvent, useMemo, useState } from "react";
import type { PrimaryTab } from "@/components/layout/AppShell";
import type { CommandPaletteProps } from "@/features/auth/CommandPalette";
import { createContextualCommands, type PaletteCommand } from "@/features/auth/commandResults";
import type { ReaderNoteLocation } from "@/features/profile/ProfileDashboardView";
import type { ReaderChapter, ReaderHighlightMark, ShelfBook } from "@/ports/types";

export type OpenTarget = {
  readonly chapterIndex: number;
  readonly chapterKey?: string;
  readonly paragraphIndex?: number;
  readonly startUtf16?: number;
  readonly endUtf16?: number;
  readonly exact?: string;
  readonly spans?: ReaderHighlightMark["spans"];
  readonly status?: string;
  readonly matchTerm?: string;
  /** 打开书时自动回到的位置，不是读者点的跳转。 */
  readonly resumed?: boolean;
};

type Options = {
  isDark: boolean;
  books: readonly ShelfBook[];
  chapters: readonly ReaderChapter[];
  marks: readonly ReaderHighlightMark[];
  activeBook: ShelfBook | null;
  readerKey: number | undefined;
  canOpenSearch: () => boolean;
  openSearch: () => void;
  canOpenBook: (book: ShelfBook) => boolean;
  openBook: (book: ShelfBook, target?: OpenTarget) => void;
  leaveReader: (next: () => void) => void;
  selectTab: (tab: PrimaryTab) => void;
  toggleTheme: () => void;
  showPaper: () => void;
  showComicDisplay: () => void;
  showWishes: () => void;
  showNotes: () => void;
  showSettings?: () => void;
};

const TAB_SHORTCUTS: readonly PrimaryTab[] = ["shelf", "coreading", "powlshaw", "profile"];

export function useAppCommands(options: Options) {
  const { activeBook, books, chapters, marks, readerKey } = options;
  const [startInShortcuts, setStartInShortcuts] = useState(false);
  const [jump, setJump] = useState<(OpenTarget & { nonce: number; readerKey: number }) | null>(
    null,
  );
  const shortcut = useEffectEvent((event: KeyboardEvent) => {
    const modified = event.ctrlKey || event.metaKey;
    const keyLower = event.key.toLowerCase();
    const help = !modified && (event.key === "?" || event.key === "？");
    const paletteKey = modified && !event.shiftKey && keyLower === "k";
    const tabDigit =
      modified && !event.shiftKey && !activeBook && /^[1-4]$/.test(event.key)
        ? Number(event.key) - 1
        : -1;
    const settingsKey =
      modified &&
      !event.shiftKey &&
      !activeBook &&
      event.key === "," &&
      Boolean(options.showSettings);
    if (!help && !paletteKey && tabDigit < 0 && !settingsKey) return;
    if (
      event.defaultPrevented ||
      event.isComposing ||
      event.keyCode === 229 ||
      event.repeat ||
      event.altKey ||
      !options.canOpenSearch() ||
      window.getSelection()?.isCollapsed === false ||
      (event.target instanceof Element &&
        event.target.closest(
          'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]',
        )) ||
      document.querySelector('dialog[open], [aria-modal="true"]') ||
      (typeof HTMLElement.prototype.showPopover === "function" &&
        document.querySelector(".reader-footnote:popover-open"))
    )
      return;
    event.preventDefault();
    if (tabDigit >= 0) {
      const targetTab = TAB_SHORTCUTS[tabDigit];
      if (targetTab) options.selectTab(targetTab);
      return;
    }
    if (settingsKey) {
      options.showSettings?.();
      return;
    }
    setStartInShortcuts(help);
    options.openSearch();
  });
  useEffect(() => {
    const listener = (event: KeyboardEvent) => shortcut(event);
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);

  const comic = activeBook?.format === "CBZ" || activeBook?.format === "ZIP";
  const commands: PaletteCommand[] = [
    ...createContextualCommands({
      isDark: options.isDark,
      onToggleTheme: options.toggleTheme,
      ...(activeBook && {
        comic,
        onChangePaper: comic ? options.showComicDisplay : options.showPaper,
      }),
      onOpenReading: () => options.selectTab("coreading"),
      onOpenHome: () => options.selectTab("powlshaw"),
      onOpenProfile: () => options.selectTab("profile"),
    }).filter((command) => command.onSelect),
    { id: "open-shelf", label: "打开书架", onSelect: () => options.selectTab("shelf") },
    { id: "open-wishes", label: "打开想读", onSelect: options.showWishes },
    { id: "open-notes", label: "打开全部笔记", keywords: ["划线"], onSelect: options.showNotes },
    ...(options.showSettings
      ? [
          {
            id: "open-settings",
            label: "打开设置",
            keywords: ["外观", "字体", "存储"],
            onSelect: options.showSettings,
          },
        ]
      : []),
  ];

  function navigate(book: ShelfBook, target?: OpenTarget) {
    if (!options.canOpenBook(book) || target?.status === "detached") return;
    if (activeBook?.id === book.id && readerKey !== undefined) {
      if (target) setJump((prev) => ({ ...target, readerKey, nonce: (prev?.nonce ?? 0) + 1 }));
      return;
    }
    options.leaveReader(() => {
      if (options.canOpenBook(book)) options.openBook(book, target);
    });
  }

  function openAtLocation(bookId: string, chapterIndex: number, location?: ReaderNoteLocation) {
    const book = books.find((entry) => entry.id === bookId);
    if (book) navigate(book, { chapterIndex, ...location });
  }

  // Passing currentBookId would restrict note results to this book. Scope only
  // the chapter candidates, and keep notes from other books navigable by ID.
  const activeChapters = useMemo(
    () =>
      chapters.map(({ index, key, title }) => ({
        index,
        key,
        title,
        ...(activeBook && { bookId: activeBook.id }),
      })),
    [chapters, activeBook],
  );
  const palette = {
    readerActive: !!activeBook && readerKey !== undefined,
    startInShortcuts,
    onShortcutsOpened: () => setStartInShortcuts(false),
    books,
    commands,
    activeChapters,
    marks,
    onOpenBook: (book) => navigate(book),
    onJumpChapter: (chapter) => {
      if (activeBook && chapter.bookId === activeBook.id)
        navigate(activeBook, {
          chapterIndex: chapter.index,
          ...(chapter.key && { chapterKey: chapter.key }),
        });
    },
    onOpenNoteLocation: (mark) => {
      if (!mark.bookId || mark.anchorState === "detached") {
        options.showNotes();
        return;
      }
      openAtLocation(mark.bookId, mark.chapterIndex, {
        status: mark.anchorState,
        chapterKey: mark.chapterKey,
        paragraphIndex: mark.paragraphIndex,
        startUtf16: mark.startUtf16,
        endUtf16: mark.endUtf16,
        exact: mark.exact,
        ...(mark.spans && { spans: mark.spans }),
      });
    },
    onOpenHit: (hit) => {
      const book = books.find((entry) => entry.id === hit.bookId);
      if (book)
        navigate(book, {
          chapterIndex: hit.chapterIndex,
          paragraphIndex: hit.paragraphIndex,
          matchTerm: hit.matchTerm,
        });
    },
  } satisfies Omit<CommandPaletteProps, "open" | "onClose" | "onSearch">;

  return {
    palette,
    openAtLocation,
    jumpRequest: jump && jump.readerKey === readerKey ? jump : null,
  };
}

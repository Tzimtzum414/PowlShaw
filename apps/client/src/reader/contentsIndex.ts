import type { ReaderChapter } from "@/ports/types";
import {
  buildTocTree,
  isNodeRead,
  type ReaderCatalog,
  type ReaderTocNode,
  type ReaderTocTarget,
  type TocChapter,
  type TocPosition,
  type TocReadRange,
  type TocTreeNode,
} from "./logicalToc";

type ContentsBook = {
  id: string;
  completedChapterKeys?: Iterable<string> | null;
};

type ContentsBookmark = {
  bookId: string;
  chapterKey?: string | null;
};

export function buildContentsIndex<Bookmark extends ContentsBookmark>(
  book: ContentsBook,
  chapters: readonly ReaderChapter[],
  bookmarks: readonly Bookmark[],
) {
  const chapterKeys = new Set(chapters.map((chapter) => chapter.key));
  const completed = new Set<string>();
  const bookBookmarks = bookmarks.filter((bookmark) => bookmark.bookId === book.id);
  const bookmarkCounts = new Map<string, number>();
  for (const key of book.completedChapterKeys ?? []) {
    if (key && chapterKeys.has(key)) completed.add(key);
  }
  for (const { chapterKey } of bookBookmarks) {
    if (!chapterKey || !chapterKeys.has(chapterKey)) continue;
    bookmarkCounts.set(chapterKey, (bookmarkCounts.get(chapterKey) ?? 0) + 1);
  }
  return { completed, bookmarkCounts, bookmarks: bookBookmarks };
}

/** Keep book order and the original identities. Window offsets are never chapter indices. */
export function filterContents(
  chapters: readonly ReaderChapter[],
  bookmarkCounts: ReadonlyMap<string, number>,
  query: string,
  bookmarkedOnly: boolean,
) {
  const term = query.trim().toLowerCase();
  if (!term && !bookmarkedOnly) return chapters;
  return chapters.filter(
    (chapter) =>
      (!bookmarkedOnly || bookmarkCounts.has(chapter.key)) &&
      (!term || chapter.title.toLowerCase().includes(term)),
  );
}

export const chapterWindowSize = 80;

function windowBounds(length: number, active: number, reverse = false) {
  const lastStart = Math.max(0, length - chapterWindowSize);
  const start =
    active === -1
      ? reverse
        ? lastStart
        : 0
      : Math.max(0, Math.min(active - chapterWindowSize / 2, lastStart));
  return { start, end: Math.min(start + chapterWindowSize, length) };
}

export function initialChapterWindow(
  chapters: readonly ReaderChapter[],
  currentKey: string,
  reverse: boolean,
) {
  const active = chapters.findIndex((chapter) => chapter.key === currentKey);
  return { ...windowBounds(chapters.length, active, reverse), focus: null as number | null };
}

type Catalog = ReaderCatalog | null | undefined;

export type TocBookmark = Omit<TocPosition, "chapterKey"> & {
  readonly bookId?: string;
  readonly chapterKey?: string | null;
  /** ReaderBookmark uses startUtf16 for the offset supplied as offsetUtf16. */
  readonly startUtf16?: number;
};

export type TocReadState = {
  readonly completedChapterKeys?: Iterable<string> | null;
  readonly completedNodeIds?: Iterable<string> | null;
  readonly readRanges?: Iterable<TocReadRange | string>;
};

export type TocOptions = {
  readonly chapters?: readonly TocChapter[];
  readonly bookId?: string;
  readonly currentNodeId?: string | null;
  readonly current?: TocBookmark | null;
  readonly currentAncestorIds?: Iterable<string>;
  /** Controlled set for the active book. An empty set means the user collapsed everything. */
  readonly expandedIds?: Iterable<string>;
  readonly expandedByBook?: ReadonlyMap<string, ReadonlySet<string>>;
  readonly reverseOrder?: boolean;
  readonly query?: string;
  readonly bookmarkedOnly?: boolean;
  readonly bookmarks?: readonly TocBookmark[];
  readonly readState?: TocReadState | Iterable<TocReadRange | string>;
};

export type VisibleTocRow = {
  readonly node: TocTreeNode;
  readonly depth: number;
  readonly hasChildren: boolean;
  readonly isExpanded: boolean;
  readonly isCurrent: boolean;
  readonly isRead: boolean;
  readonly parentPath: readonly string[];
  readonly bookmarkCount: number;
};

type Entry = {
  node: TocTreeNode;
  parent: Entry | null;
  end: ReaderTocTarget | undefined;
  children: Entry[];
  bookmarkCount: number;
  matches: boolean;
  matchingChild: boolean;
};

function ancestorsOf(entry: Entry) {
  const path: TocTreeNode[] = [];
  for (let parent = entry.parent; parent; parent = parent.parent) path.push(parent.node);
  return path.reverse();
}

function commonAncestor(a: Entry | null, b: Entry | null): Entry | null {
  while (a && b && a !== b) {
    if (a.node.depth > b.node.depth) a = a.parent;
    else if (b.node.depth > a.node.depth) b = b.parent;
    else {
      a = a.parent;
      b = b.parent;
    }
  }
  return a === b ? a : null;
}

type Point = Pick<ReaderTocTarget, "chapterIndex" | "paragraphIndex" | "startUtf16">;

function compare(a: Point, b: Point) {
  return (
    a.chapterIndex - b.chapterIndex ||
    (a.paragraphIndex ?? 0) - (b.paragraphIndex ?? 0) ||
    (a.startUtf16 ?? 0) - (b.startUtf16 ?? 0)
  );
}

/** Index physical starts once, before reversing, filtering or folding any siblings. */
function indexPositions(order: readonly Entry[], chapters: readonly TocChapter[]) {
  const indices = new Map<string, number>();
  const keys = new Map<number, string>();
  const anchors: { start: ReaderTocTarget; entry: Entry }[] = [];
  const fileOwners = new Map<number, Entry | null>();
  function remember(key: string, index: number) {
    indices.set(key, index);
    keys.set(index, key);
  }
  for (const entry of order) {
    const { target, endTarget } = entry.node;
    if (target) {
      anchors.push({ start: target, entry });
      remember(target.chapterKey, target.chapterIndex);
      // Finite sections can occupy only the middle of a file. Its edges alone cannot
      // identify their common parent, especially when that parent has no target.
      if (entry.node.kind !== "volume") {
        const prior = fileOwners.get(target.chapterIndex);
        const owner = prior === undefined ? entry : commonAncestor(prior, entry);
        fileOwners.set(target.chapterIndex, owner);
      }
    }
    if (endTarget) remember(endTarget.chapterKey, endTarget.chapterIndex);
  }
  for (const chapter of chapters) remember(chapter.key, chapter.index);
  anchors.sort((a, b) => compare(a.start, b.start) || a.entry.node.depth - b.entry.node.depth);

  // [target, endTarget). An ended subsection can fall back to its enclosing chapter.
  function at(point: Point) {
    let low = 0;
    let high = anchors.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (compare(anchors[mid]!.start, point) <= 0) low = mid + 1;
      else high = mid;
    }
    let entry: Entry | null = anchors[low - 1]?.entry ?? null;
    while (entry) {
      const start = entry.node.target;
      if (
        start &&
        compare(start, point) <= 0 &&
        (entry.end ? compare(point, entry.end) < 0 : start.chapterIndex === point.chapterIndex)
      ) {
        return entry;
      }
      entry = entry.parent;
    }
    return null;
  }

  return (position: TocBookmark) => {
    const { chapterKey, paragraphIndex } = position;
    const index = (chapterKey ? indices.get(chapterKey) : undefined) ?? position.chapterIndex;
    if (index == null || !Number.isSafeInteger(index) || index < 0) return null;
    if (chapterKey && keys.has(index) && keys.get(index) !== chapterKey) return null;
    const offset = position.offsetUtf16 ?? position.startUtf16;
    const paragraph = paragraphIndex ?? 0;
    if (!Number.isSafeInteger(paragraph) || paragraph < 0) return null;
    if (offset != null && (!Number.isSafeInteger(offset) || offset < 0)) return null;
    const start = at({ chapterIndex: index, paragraphIndex: paragraph, startUtf16: offset ?? 0 });
    if (offset != null) return start;

    // With no offset, only claim a node common to the possible positions in this paragraph.
    // With no paragraph either, never guess a section from the beginning of its file.
    const end = at({
      chapterIndex: index,
      paragraphIndex: paragraphIndex ?? Infinity,
      startUtf16: Infinity,
    });
    let owner = start && end ? commonAncestor(start, end) : (start ?? end);
    if (paragraphIndex == null) {
      const partial = fileOwners.get(index);
      if (partial !== undefined) {
        owner = start || end ? commonAncestor(owner, partial) : partial;
      }
      while (owner && (owner.node.kind === "section" || owner.node.kind === "subsection"))
        owner = owner.parent;
    }
    return owner;
  };
}

function readPredicate(state: TocOptions["readState"], fallback: boolean) {
  if (typeof state === "string") state = [state];
  const evidence: TocReadState =
    state && Symbol.iterator in state ? { readRanges: state } : (state ?? {});
  const completed = new Set(evidence.completedChapterKeys);
  const ids = new Set(evidence.completedNodeIds);
  const ranges = new Map<string | number, TocReadRange[]>();
  for (const range of evidence.readRanges ?? []) {
    if (typeof range === "string") completed.add(range);
    else if (range.nodeId) ids.add(range.nodeId);
    else {
      const key = range.chapterKey ?? range.chapterIndex;
      if (key == null) continue;
      const list = ranges.get(key) ?? [];
      list.push(range);
      ranges.set(key, list);
    }
  }
  return (node: TocTreeNode) => {
    if (ids.has(node.id)) return true;
    const target = node.target;
    if (!target) return false;
    const { chapterKey, chapterIndex } = target;
    return (
      (completed.has(chapterKey) && (fallback || isNodeRead(node, [chapterKey]))) ||
      isNodeRead(node, ranges.get(chapterKey)) ||
      isNodeRead(node, ranges.get(chapterIndex))
    );
  };
}

function prepareToc(catalog: Catalog, options: TocOptions) {
  const chapters = options.chapters ?? [];
  const order: Entry[] = [];
  // A next sibling or an enclosing end supplies the boundary when endTarget is absent.
  function siblings(nodes: readonly TocTreeNode[], parent: Entry | null) {
    let end = parent?.end;
    const entries: Entry[] = [];
    for (let i = nodes.length - 1; i >= 0; i--) {
      const node = nodes[i]!;
      const entry: Entry = {
        node,
        parent,
        end: node.endTarget ?? end,
        children: [],
        bookmarkCount: 0,
        matches: false,
        matchingChild: false,
      };
      entries.push(entry);
      order.push(entry);
      if (node.target) end = node.target;
    }
    return entries.reverse();
  }
  const roots = siblings(buildTocTree(catalog ?? undefined, chapters), null);
  for (const entry of order) {
    if (entry.node.children.length) entry.children = siblings(entry.node.children, entry);
  }
  let positions: ReturnType<typeof indexPositions> | undefined;
  function locate(position: TocBookmark) {
    positions ??= indexPositions(order, chapters);
    return positions(position);
  }
  const current =
    order.find(({ node }) => node.id === options.currentNodeId) ??
    (options.current ? locate(options.current) : null) ??
    (!catalog?.nodes.length && options.currentNodeId
      ? locate({ chapterKey: options.currentNodeId })
      : null);
  const bookId = options.bookId;
  const remembered = bookId == null ? undefined : options.expandedByBook?.get(bookId);
  return { order, roots, current, locate, bookId, remembered };
}

export function locateCurrentTocNode(catalog: Catalog, options: TocOptions) {
  const { current } = prepareToc(catalog, options);
  if (!current) return null;
  const path = ancestorsOf(current);
  return {
    node: current.node,
    ancestorIds: path.map((node) => node.id),
    parentPath: path.map((node) => node.title),
  };
}

function openingExpansion(
  current: Entry | null,
  options: TocOptions,
  remembered?: ReadonlySet<string>,
) {
  const saved = options.expandedIds ?? remembered;
  const expanded = new Set(saved);
  for (const id of options.currentAncestorIds ?? []) expanded.add(id);
  if (current) {
    // Reveal the path even when it crosses a collapsed group. Leave unrelated groups alone.
    for (const { id } of ancestorsOf(current)) expanded.add(id);
    const { node } = current;
    if (!saved && current.children.length && node.kind !== "frontmatter" && !node.defaultCollapsed)
      expanded.add(node.id);
  }
  return expanded;
}

/** Call on drawer open or explicit relocation. Store subsequent user edits under the book id. */
export function initialTocExpandedIds(catalog: Catalog, options: TocOptions = {}) {
  const { current, remembered } = prepareToc(catalog, options);
  return openingExpansion(current, options, remembered);
}

export function buildVisibleTocRows(catalog: Catalog, options: TocOptions = {}): VisibleTocRow[] {
  const { roots, order, current, locate, bookId, remembered } = prepareToc(catalog, options);
  const expanded = options.expandedIds
    ? new Set(options.expandedIds)
    : openingExpansion(current, options, remembered);
  for (const mark of options.bookmarks ?? []) {
    if (bookId != null && mark.bookId != null && mark.bookId !== bookId) continue;
    const entry = locate(mark);
    if (entry) entry.bookmarkCount++;
  }

  const term = options.query?.trim().toLowerCase();
  const filtering = Boolean(term || options.bookmarkedOnly);
  const isRead = readPredicate(options.readState, !catalog?.nodes.length);
  // Count each mark once before filtering, including descendants hidden by a fold or search.
  for (let i = order.length - 1; i >= 0; i--) {
    const entry = order[i]!;
    entry.matches =
      entry.matchingChild ||
      ((!term || entry.node.title.toLowerCase().includes(term)) &&
        (!options.bookmarkedOnly || entry.bookmarkCount > 0));
    if (entry.parent) {
      entry.parent.bookmarkCount += entry.bookmarkCount;
      if (entry.matches) entry.parent.matchingChild = true;
    }
  }

  const rows: VisibleTocRow[] = [];
  const stack: Entry[] = [];
  function pushSiblings(siblings: readonly Entry[]) {
    for (let i = 0; i < siblings.length; i++) {
      stack.push(siblings[options.reverseOrder ? i : siblings.length - 1 - i]!);
    }
  }
  pushSiblings(roots);
  while (stack.length) {
    const entry = stack.pop()!;
    if (!entry.matches) continue;
    const { node, children, bookmarkCount } = entry;
    const hasChildren = children.length > 0;
    const isExpanded = hasChildren && (filtering ? entry.matchingChild : expanded.has(node.id));
    rows.push({
      node,
      depth: Math.min(4, node.depth),
      hasChildren,
      isExpanded,
      isCurrent: entry === current,
      isRead: isRead(node),
      parentPath: ancestorsOf(entry).map((ancestor) => ancestor.title),
      bookmarkCount,
    });
    if (isExpanded) pushSiblings(children);
  }
  return rows;
}

/** Rows are already ordered. Numeric focus and [start, end) are absolute visible row offsets. */
export function tocWindow(rows: readonly VisibleTocRow[], target?: string | number) {
  const index =
    typeof target === "number"
      ? target
      : rows.findIndex((row) => (target == null ? row.isCurrent : row.node.id === target));
  const active = Number.isInteger(index) && index >= 0 && index < rows.length ? index : -1;
  const { start, end } = windowBounds(rows.length, active);
  return { start, end, focus: active < 0 ? null : active, rows: rows.slice(start, end) };
}

/** Opt-in, side-effect-free regression checks. An empty result means all checks passed. */
export function selfTestContentsIndex(): string[] {
  const failures: string[] = [];
  function check(ok: boolean, name: string) {
    if (!ok) failures.push(name);
  }
  const chapters = Array.from({ length: 125 }, (_, index) => ({
    index,
    key: String(index + 1),
    title: String(index + 1),
  }));
  const rows = buildVisibleTocRows(null, { chapters, currentNodeId: "81" });
  check(rows.length === 125 && tocWindow(rows).focus === 80, "legacy directory");
  const windows = [
    [80, 39],
    [81, 40],
    [90, 45],
    [124, 45],
  ] as const;
  for (const [number, start] of windows) {
    const page = tocWindow(rows, rows[number - 1]!.node.id);
    check(
      page.start === start &&
        page.end === start + 80 &&
        page.rows[number - 1 - start]?.node.target?.chapterIndex === number - 1,
      "window " + number,
    );
  }

  const node = (id: string, order: number, fields: Partial<ReaderTocNode>): ReaderTocNode => ({
    id,
    title: id,
    order,
    parentId: null,
    depth: 0,
    kind: "chapter",
    countAsChapter: false,
    defaultCollapsed: false,
    titleSource: "nav",
    ...fields,
  });
  const a = { chapterKey: "a", chapterIndex: 0 };
  const b = { chapterKey: "b", chapterIndex: 1, paragraphIndex: 2 };
  const c = { chapterKey: "c", chapterIndex: 2 };
  const section = (startUtf16: number) =>
    node("Section " + startUtf16, 4 + startUtf16, {
      parentId: "Chapter",
      kind: "section",
      target: { ...b, startUtf16 },
    });
  const catalog: ReaderCatalog = {
    version: 1,
    generation: 0,
    chapterCount: 1,
    nodes: [
      node("Front", 0, { kind: "frontmatter" }),
      node("Intro", 1, { parentId: "Front" }),
      node("Volume", 2, { kind: "volume", defaultCollapsed: true }),
      node("Chapter", 3, { parentId: "Volume", countAsChapter: true, target: a, endTarget: c }),
      section(0),
      section(8),
    ],
  };
  const options = {
    bookId: "book",
    current: { ...b, startUtf16: 8 },
    bookmarks: [
      a,
      { chapterKey: "b" },
      b,
      { ...b, offsetUtf16: 7 },
      { ...b, startUtf16: 8 },
      { ...a, bookId: "other" },
      c,
    ],
    readState: { completedChapterKeys: ["a", "b"] },
  };
  const open = buildVisibleTocRows(catalog, options);
  check(open.length === 5 && open[4]?.isCurrent === true, "current path");
  check(open[1]?.bookmarkCount === 5 && open[2]?.bookmarkCount === 5, "multi-file totals");
  check(
    open.slice(3).every((row) => row.bookmarkCount === 1 && !row.isRead),
    "section boundaries and evidence",
  );
  check(!initialTocExpandedIds(catalog, { currentNodeId: "Front" }).has("Front"), "frontmatter");
  const folded = { ...options, expandedIds: new Set<string>(), reverseOrder: true };
  const hits = buildVisibleTocRows(catalog, { ...folded, query: " SECTION " });
  check(hits.map((row) => row.node.id).join() === "Volume,Chapter,Section 8,Section 0", "reverse");
  check(
    hits[2]?.node.target === catalog.nodes[5]?.target &&
      hits[2]?.parentPath.join() === "Volume,Chapter",
    "search path and original target",
  );
  check(buildVisibleTocRows(catalog, folded).length === 2, "restore folds after search");
  const bounded = {
    ...catalog,
    nodes: [
      node("Chapter", 0, {}),
      section(0),
      { ...section(8), endTarget: { ...b, startUtf16: 12 } },
    ],
  };
  const partial = buildVisibleTocRows(bounded, {
    bookmarks: [{ chapterKey: "b" }, { ...b, startUtf16: 12 }],
  });
  check(partial[0]?.bookmarkCount === 1, "legacy mark under a targetless parent");
  return failures;
}

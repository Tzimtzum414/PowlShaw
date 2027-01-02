import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Icon } from "@/components/primitives";
import type { ReaderBookmark, ReaderChapter } from "@/ports/types";
import {
  buildVisibleTocRows,
  chapterWindowSize,
  initialTocExpandedIds,
  tocWindow,
  type VisibleTocRow,
} from "./contentsIndex";
import {
  buildLegacyCatalog,
  computeLogicalCounts,
  findCurrentTocPath,
  getNodeTarget,
  type ReaderCatalog,
  type ReaderTocNode,
  type ReaderTocTarget,
} from "./logicalToc";
import type { ReaderLocation } from "./readerAnchor";
import { resolveReaderTitle } from "./readerTitles";

function loadExpanded(key: string) {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    if (Array.isArray(value)) {
      return new Set(value.filter((id): id is string => typeof id === "string"));
    }
  } catch {
    // Storage may be unavailable in a restricted webview.
  }
  return new Set<string>();
}

interface DirectoryOptions {
  bookId: string;
  catalog: ReaderCatalog | undefined;
  chapters: readonly ReaderChapter[];
  chapter: ReaderChapter;
  firstParagraph: number | undefined;
  bookmarks: readonly ReaderBookmark[];
  completed: ReadonlySet<string>;
  query: string;
  bookmarkedOnly: boolean;
  reverse: boolean;
}

/** Contents is keyed by book id. Automatic reveals never overwrite the user's choices. */
export function useLogicalContents({
  bookId,
  catalog: source,
  chapters,
  chapter,
  firstParagraph,
  bookmarks,
  completed,
  query,
  bookmarkedOnly,
  reverse,
}: DirectoryOptions) {
  const catalog = useMemo(
    () => (source?.nodes.length ? source : buildLegacyCatalog(chapters)),
    [source, chapters],
  );
  const { chapterCount } = useMemo(() => computeLogicalCounts(catalog), [catalog]);
  const { parents, byId, byChapter } = useMemo(() => {
    const parents = new Set<string>();
    const byId = new Map<string, ReaderTocNode>();
    const byChapter = new Map<string, ReaderTocNode | null>();
    for (const node of catalog.nodes) {
      byId.set(node.id, node);
      if (node.parentId) parents.add(node.parentId);
      const key = node.target?.chapterKey;
      if (key) byChapter.set(key, byChapter.has(key) ? null : node);
    }
    return { parents, byId, byChapter };
  }, [catalog]);
  const current = useMemo(
    () =>
      findCurrentTocPath(
        catalog,
        {
          chapterKey: chapter.key,
          chapterIndex: chapter.index,
          ...(firstParagraph !== undefined && { paragraphIndex: firstParagraph }),
        },
        chapters,
      ),
    [catalog, chapter.key, chapter.index, firstParagraph, chapters],
  );
  const currentId = current.currentNode?.id ?? null;
  const files = useMemo(() => new Map(chapters.map((file) => [file.key, file])), [chapters]);
  const contextualTitle = useCallback(
    (node: ReaderTocNode, surface: "header" | "bookmark" | "toc", origin?: ReaderChapter) => {
      const parentPath: ReaderTocNode[] = [];
      const seen = new Set([node.id]);
      let parent = node.parentId;
      while (parent && !seen.has(parent)) {
        const ancestor = byId.get(parent);
        if (!ancestor) break;
        parentPath.push(ancestor);
        seen.add(parent);
        parent = ancestor.parentId;
      }
      const file = origin ?? (node.target && files.get(node.target.chapterKey));
      return resolveReaderTitle({
        node,
        parentPath: parentPath.reverse(),
        surface,
        ...(file && { chapter: file }),
      });
    },
    [byId, files],
  );

  function bookmarkTitle(mark: ReaderBookmark) {
    const origin = files.get(mark.chapterKey);
    const single = byChapter.get(mark.chapterKey);
    const node =
      single && !single.target?.paragraphIndex && !single.target?.startUtf16 && !single.endTarget
        ? single
        : findCurrentTocPath(
            catalog,
            { ...mark, offsetUtf16: mark.startUtf16 ?? mark.offsetUtf16 ?? 0 },
            chapters,
          ).currentNode;
    return node
      ? contextualTitle(node, "bookmark", origin)
      : resolveReaderTitle({
          chapter: origin ?? { index: mark.chapterIndex, title: "" },
          surface: "bookmark",
        });
  }

  const storageKey = `powlshaw:reader:toc-expanded:${bookId}`;
  const [saved, setSaved] = useState(() => loadExpanded(storageKey));
  const [manual, setManual] = useState<{ currentId: string | null; ids: Set<string> } | null>(null);
  const expandedIds = useMemo(() => {
    if (manual?.currentId === currentId) return manual.ids;
    const ids = initialTocExpandedIds(catalog, {
      currentNodeId: currentId,
      currentAncestorIds: current.ancestorIds,
    });
    for (const id of saved) if (parents.has(id)) ids.add(id);
    return ids;
  }, [catalog, current, currentId, manual, saved, parents]);

  // Filter on the same labels the reader sees, including generated page roles.
  const displayCatalog = useMemo(
    () => ({
      ...catalog,
      nodes: catalog.nodes.map((node) => ({ ...node, title: contextualTitle(node, "toc") })),
    }),
    [catalog, contextualTitle],
  );
  const filtering = !!query.trim() || bookmarkedOnly;
  const matches = useMemo(
    () =>
      buildVisibleTocRows(displayCatalog, {
        chapters,
        bookId,
        currentNodeId: currentId,
        expandedIds,
        reverseOrder: reverse,
        query,
        bookmarkedOnly,
        bookmarks,
        readState: {
          completedChapterKeys: completed,
          ...(!source?.nodes.length && {
            completedNodeIds: catalog.nodes
              .filter((node) => node.target && completed.has(node.target.chapterKey))
              .map((node) => node.id),
          }),
        },
      }),
    [
      displayCatalog,
      source,
      chapters,
      bookId,
      currentId,
      expandedIds,
      reverse,
      query,
      bookmarkedOnly,
      bookmarks,
      completed,
    ],
  );

  // A search reveals the matching paths. Folding those paths only affects these results.
  const [folds, setFolds] = useState<{ matches: VisibleTocRow[]; ids: Set<string> } | null>(null);
  const collapsed = folds?.matches === matches ? folds.ids : undefined;
  const rows = useMemo(() => {
    if (!filtering) return matches;
    const hidden = new Set<string>();
    const visible: VisibleTocRow[] = [];
    for (const row of matches) {
      const { id, parentId } = row.node;
      if (parentId && hidden.has(parentId)) {
        hidden.add(id);
        continue;
      }
      if (collapsed?.has(id)) hidden.add(id);
      visible.push({
        ...row,
        hasChildren: row.isExpanded,
        isExpanded: row.isExpanded && !hidden.has(id),
      });
    }
    return visible;
  }, [matches, filtering, collapsed]);
  const hasParents = filtering ? matches.some((row) => row.isExpanded) : parents.size > 0;
  const allExpanded = filtering
    ? !collapsed?.size
    : Array.from(parents).every((id) => expandedIds.has(id));

  function toggle(nodeId?: string) {
    if (filtering) {
      const ids = new Set(collapsed);
      if (nodeId !== undefined) {
        if (!ids.delete(nodeId)) ids.add(nodeId);
      } else if (allExpanded) {
        for (const row of matches) if (row.isExpanded) ids.add(row.node.id);
      } else ids.clear();
      setFolds({ matches, ids });
      return;
    }
    const ids = new Set(expandedIds);
    const remembered = new Set(saved);
    if (nodeId !== undefined) {
      if (ids.delete(nodeId)) remembered.delete(nodeId);
      else {
        ids.add(nodeId);
        remembered.add(nodeId);
      }
    } else {
      ids.clear();
      remembered.clear();
      if (!allExpanded) {
        for (const id of parents) {
          ids.add(id);
          remembered.add(id);
        }
      }
    }
    setManual({ currentId, ids });
    setSaved(remembered);
    try {
      localStorage.setItem(storageKey, JSON.stringify([...remembered]));
    } catch {
      // Keep the current drawer usable when persistence is unavailable.
    }
  }

  return {
    catalog,
    chapterCount,
    currentId,
    sectionTitle:
      current.currentNode?.kind === "section" || current.currentNode?.kind === "subsection"
        ? contextualTitle(current.currentNode, "header", chapter)
        : undefined,
    bookmarkTitle,
    rows,
    resultCount: matches.length,
    hasParents,
    allExpanded,
    toggle,
    revealCurrent: () => setManual(null),
  };
}

// Some navigation groups have no link of their own. Use the first linked child
// in book order, even when the user has reversed or filtered the displayed list.
function destinations(catalog: ReaderCatalog) {
  const targets = new Map<string, ReaderTocTarget>();
  const parents = new Map<string, string | null>();
  for (const node of catalog.nodes) {
    parents.set(node.id, node.parentId);
    const target = getNodeTarget(node);
    if (target) targets.set(node.id, target);
  }
  for (const node of [...catalog.nodes].sort((a, b) => a.order - b.order)) {
    const target = targets.get(node.id);
    if (!target) continue;
    let parent = node.parentId;
    while (parent && !targets.has(parent)) {
      targets.set(parent, target);
      parent = parents.get(parent) ?? null;
    }
  }
  return targets;
}

export interface LogicalContentsProps {
  catalog: ReaderCatalog;
  rows: readonly VisibleTocRow[];
  counts: ReadonlyMap<number, number>;
  searching: boolean;
  reverse: boolean;
  onToggle: (nodeId: string) => void;
  jump: (location: ReaderLocation) => void;
}

export function LogicalContents({
  catalog,
  rows,
  counts,
  searching,
  reverse,
  onToggle,
  jump,
}: LogicalContentsProps) {
  const targets = useMemo(() => destinations(catalog), [catalog]);
  const nested = useMemo(() => catalog.nodes.some((node) => node.parentId), [catalog]);
  const list = useRef<HTMLDivElement>(null);
  const target = useRef<HTMLButtonElement>(null);
  const [page, setPage] = useState(() => {
    const { start, focus } = tocWindow(rows, searching ? 0 : undefined);
    return { start, focus, moving: false };
  });
  const start =
    page.start < rows.length ? page.start : Math.max(0, rows.length - chapterWindowSize);
  const end = Math.min(rows.length, start + chapterWindowSize);

  useLayoutEffect(() => {
    const heading = list.current?.closest(".reader-side")?.querySelector(".reader-toc-header");
    const element = list.current;
    if (!heading || !element) return;
    const measure = () => {
      const height = getComputedStyle(heading).position === "sticky" ? heading.clientHeight : 0;
      element.style.setProperty("--toc-top", `${height + 12}px`);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(heading);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    if (searching && !page.moving) {
      const pane = list.current?.closest(".ps-drawer-scroll, .reader-pane-scroll");
      if (pane) pane.scrollTop = 0;
      return;
    }
    if (page.moving) target.current?.focus({ preventScroll: true });
    target.current?.scrollIntoView({ block: "center" });
  }, [page, searching]);

  const margin = "var(--toc-top, 108px)";
  return (
    <div ref={list} className="pt-3 pb-4">
      {!rows.length && <p>{searching ? "没有符合条件的章节" : "暂无章节"}</p>}
      {start > 0 && (
        <button
          type="button"
          className="ps-action-btn min-h-11 min-w-11"
          style={{ scrollMarginBlockStart: margin }}
          onClick={() =>
            setPage({
              start: Math.max(0, start - chapterWindowSize),
              focus: start - 1,
              moving: true,
            })
          }
        >
          {reverse ? "显示后续章节" : "显示更早章节"}
        </button>
      )}
      {rows.slice(start, end).map((row, index) => {
        const { node, depth, hasChildren, isExpanded, isCurrent, isRead, bookmarkCount } = row;
        const nodeId = node.nodeId;
        const location = targets.get(nodeId);
        const count = node.target?.chapterIndex == null ? 0 : counts.get(node.target.chapterIndex);
        return (
          <div
            key={nodeId}
            className="reader-row flex items-center"
            style={{
              paddingInlineStart: `min(${depth * 16}px, 16%)`,
              boxShadow: isCurrent ? "inset 3px 0 var(--reader-note-ink)" : undefined,
            }}
          >
            {hasChildren && (
              <button
                type="button"
                className="grid size-[44px] shrink-0 place-items-center text-[var(--ink-primary)]"
                style={{ scrollMarginBlockStart: margin }}
                aria-label={`${isExpanded ? "折叠" : "展开"}${node.title}`}
                aria-expanded={isExpanded}
                onClick={() => onToggle(nodeId)}
              >
                <Icon name={isExpanded ? "chevron-down" : "chevron-right"} size={17} />
              </button>
            )}
            <button
              type="button"
              ref={start + index === page.focus ? target : null}
              className="reader-entry reader-toc min-h-[44px] min-w-0 flex-1"
              style={{
                scrollMarginBlockStart: margin,
                color: "var(--ink-primary)",
                boxShadow: "none",
                paddingInlineStart: hasChildren ? 0 : nested ? 44 : 10,
              }}
              aria-current={isCurrent ? "location" : undefined}
              disabled={!location}
              onClick={() => location && jump(location)}
            >
              <span className="min-w-0">{node.title}</span>
              {(isCurrent || isRead || bookmarkCount > 0 || !!count) && (
                <span className="reader-toc-meta ps-ui-label ps-tabular">
                  {isCurrent && <span className="text-[var(--reader-note-ink)]">当前</span>}
                  {isRead && <span>已读</span>}
                  {bookmarkCount > 0 && (
                    <span>
                      <Icon name="bookmark" size={14} />
                      {bookmarkCount}
                      <span className="sr-only">个书签</span>
                    </span>
                  )}
                  {!!count && <span>{count} 条批注</span>}
                </span>
              )}
            </button>
          </div>
        );
      })}
      {end < rows.length && (
        <button
          type="button"
          className="ps-action-btn min-h-11 min-w-11"
          style={{ scrollMarginBlockStart: margin }}
          onClick={() => setPage({ start: end, focus: end, moving: true })}
        >
          {reverse ? "显示更早章节" : "显示后续章节"}
        </button>
      )}
    </div>
  );
}

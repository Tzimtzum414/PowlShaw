import { ConfirmDialog, useConfirmIntent } from "../components/ConfirmDialog";
import {
  createNoteEdits,
  noteEditKey,
  NoteEditsContext,
  type NoteEditsStore,
  type NoteEditsConfirmation,
} from "./noteEdits";
import {
  createContext,
  useCallback,
  useContext,
  useDeferredValue,
  useSyncExternalStore,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from "react";
import { splitHits, type TextPlace } from "./earlier-hits";
import { editableMark, hasPublishedReceipt, quoteIsVisible } from "./ReaderSelection";
import { BUBBLE_BODY_MAX_LENGTH, noteCapabilities } from "./NoteQuickEditor";
import {
  buildContentsIndex,
  chapterWindowSize,
  filterContents,
  initialChapterWindow,
} from "./contentsIndex";
import {
  Icon,
  MoonWindowAvatar,
  SearchField,
  SegmentTrack,
  WarmDialog,
  WarmDrawer,
} from "@/components/primitives";
import { useBackHandler } from "@/ports/client-port";
import type { ReaderChapter, ReaderHighlightMark, SearchHit } from "@/ports/types";
import type { UnifiedReaderViewProps } from "./UnifiedReaderView";
import { PinnedReaderPane, type ReaderPaneMode } from "./PinnedReaderPane";
import { ReaderDictionaryPanel } from "./ReaderDictionaryPanel";
import { BookImageGallery } from "./BookImageGallery";

export type PinnablePanel = "toc" | "notes" | { paragraphs: readonly number[]; chapterKey: string };
export type SidePanel =
  PinnablePanel | "search" | "memo" | "encoding" | { term: string; at: TextPlace };
type Props = {
  reader: UnifiedReaderViewProps;
  chapter: ReaderChapter;
  panel: SidePanel;
  dictionary?: { refreshKey: number; onOpenSettings: () => void } | undefined;
  close: () => void;
  jump: (location: NonNullable<UnifiedReaderViewProps["initialLocation"]>) => void;
  paneMode?: ReaderPaneMode;
  noteEdits?: NoteEditsStore;
  openMemo: () => void;
  firstParagraph?: number | undefined;
  openBubble: (bubble: Bubble) => void;
  returnActions: { backTitle: string | undefined; goBack: () => void; clearHistory: () => void };
  openExcerpt: (mark: ReaderHighlightMark) => void;
  onPreviewImage?: (src: string, alt: string) => void;
};
type Subject = Pick<Props, "reader" | "chapter" | "jump">;
type Bubble = UnifiedReaderViewProps["coReadingBubbles"][number];

export type BubbleDraft = { readonly text: string; readonly privateOnly: boolean };
type DraftMap = ReadonlyMap<string, BubbleDraft>;
export const BubbleDraftContext = createContext<
  [DraftMap, Dispatch<SetStateAction<DraftMap>>] | null
>(null);

function useBubbleDraft(
  bookId: string,
  chapterKey: string,
  paragraphIndex: number,
  replyTargetId: string | null = null,
) {
  const session = useContext(BubbleDraftContext);
  if (!session) throw new Error("Missing reader draft session");
  const [drafts, setDrafts] = session;
  const key = JSON.stringify([bookId, chapterKey, paragraphIndex, replyTargetId]);
  const draft = drafts.get(key);
  function write(text: string, privateOnly = draft?.privateOnly ?? false) {
    setDrafts((current) => new Map(current).set(key, { text, privateOnly }));
  }
  function clearSubmitted() {
    setDrafts((current) => {
      // Identity also protects a new draft typed back to exactly the submitted text.
      if (current.get(key) !== draft) return current;
      const next = new Map(current);
      next.delete(key);
      return next;
    });
  }
  return { draft, write, clearSubmitted };
}

function Tabs({
  labels,
  second,
  select,
}: {
  labels: [string, string];
  second: boolean;
  select: (second: boolean) => void;
}) {
  return (
    <div className="reader-tabs-track mb-3 flex min-h-11" role="tablist" aria-label="抽屉标签">
      {labels.map((label, index) => {
        const selected = Number(second) === index;
        return (
          <button
            type="button"
            key={index}
            role="tab"
            aria-selected={selected}
            tabIndex={selected ? 0 : -1}
            onKeyDown={(e) => {
              if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
              e.preventDefault();
              const next = e.key === "End" || (e.key !== "Home" && !second);
              select(next);
              e.currentTarget.parentElement?.querySelectorAll("button")[Number(next)]?.focus();
            }}
            className="reader-tab"
            onClick={() => select(index === 1)}
          >
            {label}
          </button>
        );
      })}
    </div>
  );
}

function Submit({
  reader,
  children,
  run,
  disabled = false,
  primary = false,
  label,
}: {
  reader: UnifiedReaderViewProps;
  children: ReactNode;
  run: () => Promise<unknown>;
  disabled?: boolean;
  primary?: boolean;
  label?: string;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      className={primary ? "ps-cta ps-cta--compact" : "ps-action-btn"}
      aria-label={label}
      disabled={busy || disabled}
      onClick={async () => {
        setBusy(true);
        try {
          await run();
        } catch {
          reader.onNotify("操作失败，请重试", "error");
        } finally {
          setBusy(false);
        }
      }}
    >
      {busy ? "请稍候…" : children}
    </button>
  );
}

// Compute the hierarchy in book order, before filtering, reversing or paging.
// Plain chapter lists stay flat unless there is a recognizable parent.
function chapterDepths(chapters: readonly ReaderChapter[]) {
  const depths = new Map<string, number>();
  let inVolume = false;
  let inChapter = false;
  for (const entry of chapters) {
    const title = entry.title.trim();
    const volume =
      /^(?:第[〇零一二三四五六七八九十百千万两\d０-９]+\s*[卷部编篇]|卷[〇零一二三四五六七八九十百\d]|(?:vol(?:ume)?\.?|book|part)\s+[\divxlcdm]+\b)/i.test(
        title,
      );
    const section = /^第[〇零一二三四五六七八九十百千万两\d０-９]+\s*节/.test(title);
    if (volume) {
      inVolume = true;
      inChapter = false;
    } else if (!section) {
      inChapter = true;
    }
    const depth = "depth" in entry ? entry.depth : undefined;
    const level = "level" in entry ? entry.level : undefined;
    const inferred = volume ? 0 : Number(inVolume) + Number(section && inChapter);
    const indent =
      typeof depth === "number" ? depth : typeof level === "number" ? level - 1 : inferred;
    if (Number.isFinite(indent) && indent > 0)
      depths.set(entry.key, Math.min(4, Math.trunc(indent)));
  }
  return depths;
}

function ChapterWindow({
  chapters,
  chapter,
  jump,
  counts,
  markers,
  depths,
  reverse,
  filtering,
  reset,
}: Pick<Subject, "chapter" | "jump"> & {
  reset: string;
  chapters: readonly ReaderChapter[];
  counts: ReadonlyMap<number, number>;
  markers: ReturnType<typeof buildContentsIndex>;
  depths: ReadonlyMap<string, number>;
  reverse: boolean;
  filtering: boolean;
}) {
  const target = useRef<HTMLButtonElement>(null);
  const initial = () => ({ reset, ...initialChapterWindow(chapters, chapter.key, reverse) });
  const [page, setPage] = useState(initial);
  const needsReset = page.reset !== reset;
  const current = needsReset ? initial() : page;
  if (needsReset) setPage(current);
  const { start, end, focus } = current;
  const setWindow = (next: ReturnType<typeof initialChapterWindow>) => setPage({ reset, ...next });
  const rows = chapters.slice(start, end);
  if (reverse) rows.reverse();

  useLayoutEffect(() => {
    if (!end || document.activeElement?.matches("[data-toc-filters] input")) return;
    if (focus !== null) target.current?.focus();
    else if (!filtering) target.current?.scrollIntoView({ block: "center" });
  }, [start, end, focus, filtering, reset]);
  if (!rows.length) return <p>{filtering ? "没有符合条件的章节" : "暂无章节"}</p>;

  // Keep ranges in book order. Focus the adjacent chapter when the old control disappears.
  const earlier = start > 0 && (
    <button
      type="button"
      className="ps-action-btn"
      onClick={() =>
        setWindow({ start: Math.max(0, start - chapterWindowSize), end: start, focus: start - 1 })
      }
    >
      显示更早章节
    </button>
  );
  const later = end < chapters.length && (
    <button
      type="button"
      className="ps-action-btn"
      onClick={() =>
        setWindow({
          start: end,
          end: Math.min(chapters.length, end + chapterWindowSize),
          focus: end,
        })
      }
    >
      显示后续章节
    </button>
  );
  return (
    <>
      {reverse ? later : earlier}
      {rows.map((ch, i) => {
        const here = chapter.key === ch.key;
        const count = counts.get(ch.index);
        const read = markers.completed.has(ch.key);
        const bookmarks = markers.bookmarkCounts.get(ch.key);
        const position = reverse ? end - 1 - i : start + i;
        return (
          <button
            key={ch.key}
            type="button"
            ref={(focus === null ? here : position === focus) ? target : null}
            className="reader-row reader-entry reader-toc"
            style={{ paddingInlineStart: 10 + (depths.get(ch.key) ?? 0) * 14 }}
            aria-current={here ? "location" : undefined}
            onClick={() => jump({ chapterIndex: ch.index, chapterKey: ch.key })}
          >
            <span className="min-w-0">{ch.title}</span>
            {(read || bookmarks || count) && (
              <span className="reader-toc-meta ps-ui-label ps-tabular">
                {read && <span>已读</span>}
                {bookmarks && (
                  <span>
                    <Icon name="bookmark" size={14} />
                    {bookmarks}
                    <span className="sr-only">个书签</span>
                  </span>
                )}
                {count && <span>{count} 条批注</span>}
              </span>
            )}
          </button>
        );
      })}
      {reverse ? earlier : later}
    </>
  );
}

function Contents({
  reader,
  chapter,
  jump,
  paneMode,
  returnActions,
  onPreviewImage,
}: Subject & Pick<Props, "paneMode" | "returnActions" | "onPreviewImage">) {
  const [tocTab, setTocTab] = useState<"chapters" | "bookmarks" | "images">("chapters");
  const bookmarks = tocTab === "bookmarks";
  const imagesTab = tocTab === "images";
  const [reverse, setReverse] = useState(false);
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const [bookmarkedOnly, setBookmarkedOnly] = useState(false);
  const [locate, setLocate] = useState(0);
  const header = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    // The portal moves between a drawer and a pinned pane. Size only the drawer,
    // leaving its scroll area free to shrink even when the keyboard is open.
    if (paneMode?.pinned) return;
    const sheet = header.current?.closest(".ps-sheet-panel");
    if (!sheet) return;
    const height = "max-sm:h-[min(78dvh,var(--ps-overlay-available,100dvh))]";
    sheet.classList.add(height);
    return () => sheet.classList.remove(height);
  }, [paneMode?.pinned]);
  useLayoutEffect(() => {
    if (searching) search.current?.focus();
  }, [searching]);
  const depths = useMemo(() => chapterDepths(reader.chapters), [reader.chapters]);
  const markers = useMemo(
    () => buildContentsIndex(reader.book, reader.chapters, reader.bookmarks),
    [reader.book, reader.chapters, reader.bookmarks],
  );
  const deferredQuery = useDeferredValue(query);
  const appliedQuery = searching ? deferredQuery : "";
  const chapters = useMemo(
    () => filterContents(reader.chapters, markers.bookmarkCounts, appliedQuery, bookmarkedOnly),
    [reader.chapters, markers.bookmarkCounts, appliedQuery, bookmarkedOnly],
  );
  function clearConditions() {
    setQuery("");
    setBookmarkedOnly(false);
  }

  const counts = useMemo(() => {
    const byChapter = new Map<number, number>();
    if (reader.book.origin === "coreading" && !reader.book.hideAnnotations) {
      for (const bubble of reader.coReadingBubbles) {
        if (bubble.visibility === "public")
          byChapter.set(bubble.chapterIndex, (byChapter.get(bubble.chapterIndex) ?? 0) + 1);
      }
    }
    return byChapter;
  }, [reader.coReadingBubbles, reader.book.origin, reader.book.hideAnnotations]);
  return (
    <>
      <div ref={header} className="reader-toc-header">
        {returnActions.backTitle !== undefined && (
          <div className="flex justify-between">
            <button type="button" className="reader-reaction" onClick={returnActions.goBack}>
              返回原位置
            </button>
            <button type="button" className="reader-reaction" onClick={returnActions.clearHistory}>
              清除返回点
            </button>
          </div>
        )}
        <div className="reader-tabs-track mb-3 flex min-h-11" role="tablist" aria-label="目录分栏">
          {(
            [
              ["chapters", `章节 · ${reader.chapters.length}`],
              ["bookmarks", `书签 · ${markers.bookmarks.length}`],
              ["images", "插图"],
            ] as const
          ).map(([key, label], index, list) => (
            <button
              type="button"
              key={key}
              role="tab"
              aria-selected={tocTab === key}
              tabIndex={tocTab === key ? 0 : -1}
              className="reader-tab"
              onKeyDown={(e) => {
                const move: Record<string, number> = {
                  ArrowLeft: (index + list.length - 1) % list.length,
                  ArrowRight: (index + 1) % list.length,
                  Home: 0,
                  End: list.length - 1,
                };
                const nextIdx = move[e.key];
                if (nextIdx === undefined) return;
                e.preventDefault();
                setTocTab(list[nextIdx]![0]);
                e.currentTarget.parentElement
                  ?.querySelectorAll<HTMLButtonElement>('button[role="tab"]')
                  [nextIdx]?.focus();
              }}
              onClick={() => setTocTab(key)}
            >
              {label}
            </button>
          ))}
        </div>
        {tocTab === "chapters" && (
          <div className="reader-toc-tools">
            <button
              type="button"
              className="reader-action"
              onClick={() => {
                clearConditions();
                setSearching(false);
                setLocate((value) => value + 1);
              }}
            >
              定位当前章
            </button>
            <button type="button" className="reader-action" onClick={() => setReverse(!reverse)}>
              {reverse ? "正序排列" : "倒序排列"}
            </button>
            <button
              className="reader-action"
              type="button"
              aria-expanded={searching}
              onClick={() => {
                if (searching) clearConditions();
                setSearching(!searching);
              }}
            >
              <Icon name="search" size={15} />
              查找章节
            </button>
          </div>
        )}
      </div>
      {imagesTab ? (
        <BookImageGallery
          bookId={reader.book.id}
          chapters={reader.chapters}
          onJumpToImage={(chapterIndex, paragraphIndex) =>
            jump({ chapterIndex, paragraphIndex, startUtf16: 0 })
          }
          {...(onPreviewImage ? { onPreviewImage } : {})}
        />
      ) : bookmarks ? (
        <>
          {!markers.bookmarks.length && <p>还没有书签</p>}
          {markers.bookmarks.map((b) => (
            <div className="reader-row reader-bookmark flex items-center" key={b.id}>
              <button
                type="button"
                className="reader-entry"
                onClick={() => jump({ ...b, startUtf16: b.startUtf16 ?? b.offsetUtf16 ?? 0 })}
              >
                <strong>{b.chapterTitle}</strong>
                <span className="line-clamp-2 text-[var(--ink-secondary)]">{b.excerpt}</span>
              </button>
              <Submit
                reader={reader}
                label={`删除书签 · ${b.chapterTitle}`}
                run={() =>
                  reader.onToggleBookmark({
                    bookmarkId: b.bookmarkId ?? b.id,
                    chapterIndex: b.chapterIndex,
                    chapterKey: b.chapterKey,
                    chapterTitle: b.chapterTitle,
                    ...(b.paragraphIndex !== undefined && {
                      paragraphIndex: b.paragraphIndex,
                      offsetUtf16: b.startUtf16 ?? b.offsetUtf16 ?? 0,
                    }),
                    excerpt: b.excerpt,
                  })
                }
              >
                删除
              </Submit>
            </div>
          ))}
        </>
      ) : (
        <>
          {searching && (
            <div className="my-2" data-toc-filters="">
              <SearchField
                inputRef={search}
                onExit={() => {
                  setSearching(false);
                  setQuery("");
                }}
                aria-label="输入章节名"
                placeholder="输入章节名"
                value={query}
                onValueChange={setQuery}
              />
              <label className="flex min-h-11 cursor-pointer items-center gap-2">
                <input
                  type="checkbox"
                  className="size-4 accent-current"
                  checked={bookmarkedOnly}
                  onChange={(e) => setBookmarkedOnly(e.target.checked)}
                />
                只看有书签的章节
              </label>
              <div className="flex items-center justify-between">
                <span role="status">找到 {chapters.length} 章</span>
                <button
                  type="button"
                  className="reader-action min-h-11 min-w-11 px-2 text-[var(--ink-secondary)]"
                  onClick={clearConditions}
                >
                  清除条件
                </button>
              </div>
            </div>
          )}
          <ChapterWindow
            {...{ chapters, chapter, jump, counts, markers, depths, reverse }}
            reset={JSON.stringify([
              chapter.key,
              reverse,
              appliedQuery,
              bookmarkedOnly,
              locate,
              chapters.length,
            ])}
            filtering={!!appliedQuery.trim() || bookmarkedOnly}
          />
        </>
      )}
    </>
  );
}

function searchPattern(hit: SearchHit, term: string) {
  const needle = hit.matchTerm.trim() || term;
  if (!needle) return null;
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(${escaped})`, "giu");
}

function Match({ hit, term }: { hit: SearchHit; term: string }) {
  const pattern = searchPattern(hit, term);
  if (!pattern) return hit.snippet;
  return hit.snippet.split(pattern).map((part, i) => (i % 2 ? <mark key={i}>{part}</mark> : part));
}

/** 查词先列选中处之前的出现；后文可能透露情节，由读者自己点开。 */
function LookupHits({
  hits,
  at,
  showLater,
  onShowLater,
  row,
}: {
  hits: readonly SearchHit[];
  at: TextPlace;
  showLater: boolean;
  onShowLater: () => void;
  row: (hit: SearchHit, index: number) => ReactNode;
}) {
  const { earlier, later } = useMemo(() => splitHits(hits, at), [hits, at]);
  return (
    <>
      {earlier.length ? earlier.map(row) : <p>这是书中第一次出现</p>}
      {later.length > 0 &&
        (showLater ? (
          <>
            <h3 className="mt-5">后文出现</h3>
            {later.map(row)}
          </>
        ) : (
          <button type="button" className="ps-action-btn mt-3" onClick={onShowLater}>
            也看后文（可能透露情节）
          </button>
        ))}
    </>
  );
}

function BookSearch({
  reader,
  jump,
  lookup,
  dictionary,
  at,
}: {
  reader: UnifiedReaderViewProps;
  jump: Props["jump"];
  lookup?: string;
  dictionary?: Props["dictionary"];
  at?: TextPlace;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState(lookup ?? "");
  const [composing, setComposing] = useState(false);
  const [cursor, setCursor] = useState(0);
  const [submitCount, setSubmitCount] = useState(0);
  const [showLater, setShowLater] = useState(false);
  const term = composing ? "" : query.trim();
  const [result, setResult] = useState<{
    term: string;
    hits: readonly SearchHit[];
    error?: boolean;
  } | null>(null);
  useEffect(() => {
    // React's autoFocus may run before WarmDrawer opens the native dialog.
    input.current?.focus({ preventScroll: true });
  }, []);
  function editQuery(value: string) {
    setQuery(value);
    setCursor(0);
    setSubmitCount(0);
  }
  function submitSearch() {
    if (!term) return;
    input.current?.closest(".ps-drawer-scroll")?.scrollTo({ top: 0 });
    if (result?.term !== term || result.error) setSubmitCount((count) => count + 1);
  }
  // BookSearch is keyed by book. A new inline callback from the parent
  // must not restart the debounce or duplicate an outstanding search.
  const inFlight = useRef(new Map<string, Promise<readonly SearchHit[]>>());
  const search = useEffectEvent((query: string) => {
    const requests = inFlight.current;
    const pending = requests.get(query);
    if (pending) return pending;
    const request = reader.onSearchBook(query).finally(() => requests.delete(query));
    requests.set(query, request);
    return request;
  });
  useEffect(() => {
    if (!term) return;
    let active = true;
    const timer = window.setTimeout(
      async () => {
        try {
          const hits = await search(term);
          if (active) setResult({ term, hits });
        } catch {
          if (active) setResult({ term, hits: [], error: true });
        }
      },
      lookup || submitCount ? 0 : 250,
    );
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [term, lookup, submitCount]);
  const hits = result?.term === term ? result.hits : [];
  function visit(hit: SearchHit) {
    jump({
      chapterIndex: hit.chapterIndex,
      paragraphIndex: hit.paragraphIndex,
      matchTerm: hit.matchTerm.trim() || term,
    });
  }
  function move(delta: number) {
    const index = (cursor + delta + hits.length) % hits.length;
    setCursor(index);
    input.current?.focus({ preventScroll: true });
    document.getElementById("book-hit-" + index)?.scrollIntoView({ block: "nearest" });
  }
  const row = (hit: SearchHit, i: number) => (
    <button
      type="button"
      key={i}
      id={lookup ? undefined : "book-hit-" + i}
      aria-current={!lookup && i === cursor ? "true" : undefined}
      className="reader-row reader-entry scroll-mt-24"
      onClick={() => visit(hit)}
    >
      <strong>
        {hit.chapterTitle} · 第 {hit.paragraphIndex + 1} 段
      </strong>
      <span>
        <Match hit={hit} term={term} />
      </span>
    </button>
  );
  return (
    <>
      {lookup ? (
        <div className="mb-4">
          <ReaderDictionaryPanel
            term={lookup}
            refreshKey={dictionary?.refreshKey ?? 0}
            onSelectTerm={setQuery}
            onOpenSystemLookup={reader.onOpenSystemLookup}
            onOpenDictionarySettings={dictionary?.onOpenSettings}
            onNotify={reader.onNotify}
          />
          <h3 className="mt-4">本书此前出现</h3>
        </div>
      ) : (
        <div role="search" className="reader-search-sticky">
          <div className="flex items-center gap-1">
            <label className="sr-only" htmlFor="book-search">
              书内关键词
            </label>
            <SearchField
              inputRef={input}
              enterKeyHint="search"
              autoFocus
              aria-label="书内关键词"
              id="book-search"
              aria-keyshortcuts="Control+f Meta+f"
              placeholder="搜索本书…"
              value={query}
              onValueChange={editQuery}
              onCompositionStart={() => setComposing(true)}
              onCompositionEnd={() => setComposing(false)}
              onKeyDown={(event) => {
                if (composing || event.nativeEvent.isComposing || event.keyCode === 229) return;
                if (event.key === "Enter") {
                  event.preventDefault();
                  const hit = hits[cursor];
                  if (hit) visit(hit);
                  else submitSearch();
                } else if (hits.length && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
                  event.preventDefault();
                  move(event.key === "ArrowDown" ? 1 : -1);
                }
              }}
            />
          </div>
          {hits.length > 0 && (
            <div className="ps-ui-label flex items-center">
              <span className="mr-auto" aria-live="polite">
                {hits.length} 个结果
              </span>
              <button type="button" className="reader-action" onClick={() => move(-1)}>
                上一个
              </button>
              <button type="button" className="reader-action" onClick={() => move(1)}>
                下一个
              </button>
            </div>
          )}
        </div>
      )}
      {term && (
        <div aria-live="polite">
          {result?.term !== term ? (
            <p>正在搜索…</p>
          ) : result.error ? (
            <p>搜索失败，请重试</p>
          ) : !result.hits.length ? (
            <p>本书中未找到相关内容</p>
          ) : at ? (
            <LookupHits
              hits={result.hits}
              at={at}
              showLater={showLater}
              onShowLater={() => setShowLater(true)}
              row={row}
            />
          ) : (
            result.hits.map(row)
          )}
        </div>
      )}
    </>
  );
}

function Memo({ reader, close }: Pick<Props, "reader" | "close">) {
  const [initial] = useState(reader.book.bookMemo ?? "");
  const [draft, setDraft] = useState(initial);
  const [saving, setSaving] = useState(false);
  const submitted = useRef<string | null>(null);
  const { pending, request, take, dismiss: cancel } = useConfirmIntent<string>();
  useLayoutEffect(() => {
    return () => {
      submitted.current = null;
    };
  }, []);

  function dismiss() {
    if (submitted.current !== null || pending) return;
    if (draft !== initial) request(draft);
    else close();
  }
  useBackHandler(true, dismiss);

  async function save() {
    if (submitted.current !== null || pending) return;
    submitted.current = draft;
    setSaving(true);
    try {
      await reader.onUpdateBookMemo(draft.trim());
    } catch {
      if (submitted.current === null) return;
      submitted.current = null;
      setSaving(false);
      reader.onNotify("备忘保存失败，请重试", "error");
      return;
    }
    if (submitted.current !== draft) return;
    reader.onNotify("全书备忘已保存", "success");
    close();
  }

  const editor = (
    <WarmDialog open title="全书备忘" subtitle={`《${reader.book.title}》`} onClose={dismiss}>
      <textarea
        className="reader-field"
        rows={6}
        aria-label="全书备忘内容"
        readOnly={saving}
        value={draft}
        onChange={(e) => {
          if (submitted.current === null) setDraft(e.target.value);
        }}
        placeholder="记录人物关系、线索或阅读随想…"
      />
      <div className="mt-3 flex justify-end gap-3">
        <button
          type="button"
          className="ps-cta ps-cta--quiet ps-cta--compact"
          onClick={dismiss}
          disabled={saving}
        >
          取消
        </button>
        <button type="button" className="ps-cta ps-cta--compact" onClick={save} disabled={saving}>
          {saving ? "正在保存…" : "保存备忘"}
        </button>
      </div>
    </WarmDialog>
  );
  return (
    <>
      {editor}
      {pending && (
        <ConfirmDialog
          key={pending.id}
          title="放弃全书备忘的修改？"
          message="全书备忘尚未保存，放弃后无法恢复。"
          cancelLabel="继续编辑"
          actions={[{ value: "discard", label: "放弃修改", tone: "danger" }]}
          onDismiss={() => cancel(pending.id)}
          onChoose={() => {
            if (take(pending.id) === draft && submitted.current === null) close();
          }}
        />
      )}
    </>
  );
}

function PersonalMark({
  reader,
  mark,
  origin,
  jump,
  openExcerpt,
}: Pick<Props, "reader" | "jump" | "openExcerpt"> & {
  mark: ReaderHighlightMark;
  origin: ReaderChapter | undefined;
}) {
  const edits = useContext(NoteEditsContext)!;
  const key = noteEditKey(reader.book.id, mark.partition, mark.id);
  const draft = useSyncExternalStore(
    useCallback((listener) => edits.subscribe(key, listener), [edits, key]),
    () => edits.getSnapshot(key),
    () => null,
  );
  const editButton = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const focusEditor = useRef(false);
  useLayoutEffect(() => {
    if (!focusEditor.current) return;
    focusEditor.current = false;
    (draft ? field : editButton).current?.focus();
  }, [draft]);
  const coReading = reader.book.origin === "coreading";
  const published = coReading && hasPublishedReceipt(mark);
  const { limit, visibility } = noteCapabilities(coReading, !!mark.spans, mark.visibility);
  const visible =
    mark.bookId === reader.book.id &&
    !reader.book.coReadingTakenDown &&
    mark.anchorState === "attached" &&
    !!origin &&
    quoteIsVisible(reader.book.id, origin, mark);
  const tooLong = (draft?.text.length ?? 0) > limit;
  const cancel = () =>
    edits.requestDiscardOne(key, () => {
      focusEditor.current = true;
    });
  return (
    <article className="reader-row">
      <button
        type="button"
        className="reader-entry"
        disabled={mark.anchorState === "detached" || mark.bookId !== reader.book.id}
        onClick={() => {
          jump({ ...mark, status: mark.anchorState });
        }}
      >
        {visible && <span className="ps-marginalia">{mark.exact}</span>}
        {!visible && mark.anchorState === "attached" && <span>查看原文位置</span>}
        {mark.anchorState === "needs_relocation" && (
          <span className="ps-ui-label">原文位置已变化，查看章节</span>
        )}
        {mark.anchorState === "detached" && <span className="ps-ui-label">仅保留笔记</span>}
        {draft === null && mark.note && <strong>{mark.note}</strong>}
      </button>
      {draft !== null ? (
        <>
          {published && <p className="ps-ui-label">这里只修改本机笔记，已发布的批注保持原样。</p>}
          <textarea
            ref={field}
            className="reader-field"
            aria-label="编辑笔记内容"
            aria-invalid={tooLong}
            value={draft.text}
            onChange={(e) => edits.update(key, e.target.value)}
          />
          {tooLong && <p role="alert">内容超过 {limit} 个字符，请缩短后再保存。</p>}
          <div className="flex justify-end gap-2">
            <button type="button" className="ps-cta ps-cta--quiet ps-cta--compact" onClick={cancel}>
              取消
            </button>
            <Submit
              reader={reader}
              primary
              disabled={tooLong}
              run={async () => {
                if (tooLong) return;
                // Preserve the original anchor, even while a different chapter is on screen.
                const source = editableMark(mark);
                const saved = await edits.save(key, draft, (note) =>
                  reader.onUpsertMark({ ...source, visibility, note }),
                );
                if (saved && coReading)
                  reader.onNotify(
                    published ? "已保存本机笔记，已发布的批注未修改。" : "已保存本机笔记",
                  );
              }}
            >
              {coReading ? "保存本机笔记" : "保存笔记"}
            </Submit>
          </div>
        </>
      ) : (
        <div className="flex flex-wrap justify-end gap-2">
          {mark.bookId === reader.book.id &&
            !reader.book.coReadingTakenDown &&
            mark.exact.trim() && (
              <button type="button" className="ps-action-btn" onClick={() => openExcerpt(mark)}>
                书摘图
              </button>
            )}
          {mark.anchorState !== "detached" && (
            <>
              <button
                type="button"
                className="ps-action-btn"
                ref={editButton}
                onClick={() => {
                  focusEditor.current = true;
                  edits.begin(key, mark.note);
                }}
              >
                编辑笔记
              </button>
              <Submit reader={reader} run={() => reader.onDeleteMark(mark.id, mark.partition)}>
                删除
              </Submit>
            </>
          )}
        </div>
      )}
    </article>
  );
}

function PersonalNotes({
  reader,
  jump,
  openExcerpt,
}: Pick<Props, "reader" | "jump" | "openExcerpt">) {
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<"all" | "noted" | "highlight" | "bookmarks">("all");
  const [color, setColor] = useState<"all" | "red" | "green" | "yellow" | "gray" | "custom">("all");
  const [collapsedChapters, setCollapsedChapters] = useState<Set<number>>(() => new Set());
  const needle = query.trim().toLowerCase();

  const origins = useMemo(() => {
    const byKey = new Map<string, ReaderChapter>();
    const byIndex = new Map<number, ReaderChapter>();
    for (const entry of reader.chapters) {
      if (!byKey.has(entry.key)) byKey.set(entry.key, entry);
      if (!byIndex.has(entry.index)) byIndex.set(entry.index, entry);
    }
    return { byKey, byIndex };
  }, [reader.chapters]);
  const renderMark = (mark: ReaderHighlightMark) => (
    <PersonalMark
      key={noteEditKey(reader.book.id, mark.partition, mark.id)}
      reader={reader}
      jump={jump}
      openExcerpt={openExcerpt}
      mark={mark}
      origin={
        mark.chapterKey
          ? origins.byKey.get(mark.chapterKey)
          : origins.byIndex.get(mark.chapterIndex)
      }
    />
  );

  const { attachedGroups, unanchored } = useMemo(() => {
    if (kind === "bookmarks") return { attachedGroups: [], unanchored: [] };
    const byChapter = new Map<number, ReaderHighlightMark[]>();
    const loose: ReaderHighlightMark[] = [];
    for (const mark of reader.marks) {
      if (kind === "noted" && !mark.note.trim()) continue;
      if (kind === "highlight" && mark.note.trim()) continue;
      if (color === "custom") {
        if (!mark.customColor) continue;
      } else if (color !== "all") {
        if (mark.customColor || mark.color !== color) continue;
      }
      if (
        needle &&
        ![mark.exact, mark.note, mark.chapterTitle]
          .filter(Boolean)
          .some((t) => t.toLowerCase().includes(needle))
      ) {
        continue;
      }
      if (mark.anchorState === "detached" || mark.anchorState === "needs_relocation") {
        loose.push(mark);
        continue;
      }
      const group = byChapter.get(mark.chapterIndex) ?? [];
      group.push(mark);
      byChapter.set(mark.chapterIndex, group);
    }
    return {
      attachedGroups: Array.from(byChapter).sort(([a], [b]) => a - b),
      unanchored: loose,
    };
  }, [reader.marks, kind, color, needle]);

  const matchingBookmarks = useMemo(() => {
    if (kind !== "bookmarks") return [];
    return reader.bookmarks.filter(
      (b) =>
        b.bookId === reader.book.id &&
        (!needle ||
          [b.chapterTitle, b.excerpt]
            .filter(Boolean)
            .some((t) => t!.toLowerCase().includes(needle))),
    );
  }, [reader.bookmarks, reader.book.id, kind, needle]);

  if (!reader.marks.length && !reader.bookmarks.length) {
    return (
      <p className="ps-ui-label text-[var(--ink-secondary)]">
        选中正文即可划线、写笔记或添加书签。
      </p>
    );
  }

  return (
    <div className="space-y-3">
      <div className="space-y-2 border-b border-[var(--border-hair)] pb-2.5">
        <SearchField
          value={query}
          onValueChange={setQuery}
          placeholder="搜索本书划线、笔记或书签…"
          aria-label="搜索本书笔记"
        />
        <div
          data-local=""
          className="ps-segment flex flex-wrap items-center gap-1"
          role="group"
          aria-label="笔记类型筛选"
        >
          {(
            [
              ["all", "全部"],
              ["noted", "笔记"],
              ["highlight", "划线"],
              [
                "bookmarks",
                `书签 (${reader.bookmarks.filter((b) => b.bookId === reader.book.id).length})`,
              ],
            ] as const
          ).map(([k, label]) => (
            <button
              key={k}
              type="button"
              aria-pressed={kind === k}
              onClick={() => setKind(k)}
              className="ps-choice min-h-[44px] min-w-[44px] text-[12px] whitespace-nowrap"
            >
              {label}
            </button>
          ))}
        </div>
        {kind !== "bookmarks" && (
          <div
            data-local=""
            className="ps-segment flex flex-wrap items-center gap-1"
            role="group"
            aria-label="划线颜色筛选"
          >
            {(
              [
                ["all", "全色"],
                ["red", "浅红"],
                ["green", "浅绿"],
                ["yellow", "浅黄"],
                ["gray", "蓝灰"],
                ["custom", "自选"],
              ] as const
            ).map(([c, label]) => (
              <button
                key={c}
                type="button"
                aria-pressed={color === c}
                onClick={() => setColor(c)}
                className="ps-choice ps-choice--compact min-h-[44px] min-w-[44px] text-[12px] whitespace-nowrap"
              >
                {label}
              </button>
            ))}
          </div>
        )}
      </div>

      {kind === "bookmarks" ? (
        matchingBookmarks.length ? (
          <ul className="m-0 list-none divide-y divide-[var(--border-hair)] p-0">
            {matchingBookmarks.map((b) => (
              <li key={b.id} className="py-2.5">
                <button
                  type="button"
                  className="block w-full cursor-pointer border-0 bg-transparent p-0 text-left"
                  onClick={() =>
                    jump({
                      chapterIndex: b.chapterIndex,
                      ...(b.chapterKey ? { chapterKey: b.chapterKey } : {}),
                      ...(b.paragraphIndex !== undefined
                        ? { paragraphIndex: b.paragraphIndex }
                        : {}),
                      ...(b.offsetUtf16 !== undefined ? { startUtf16: b.offsetUtf16 } : {}),
                    })
                  }
                >
                  <div className="ps-ui-label text-[13px] font-medium text-[var(--ink-primary)]">
                    {b.chapterTitle || `第 ${b.chapterIndex + 1} 章`}
                  </div>
                  {b.excerpt && (
                    <p className="ps-marginalia m-0 mt-1 line-clamp-2 text-[13px] text-[var(--ink-secondary)]">
                      {b.excerpt}
                    </p>
                  )}
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="ps-ui-label text-[var(--ink-secondary)]">没有匹配的书签。</p>
        )
      ) : !attachedGroups.length && !unanchored.length ? (
        <p className="ps-ui-label text-[var(--ink-secondary)]">没有匹配的划线或笔记。</p>
      ) : (
        <>
          {attachedGroups.map(([index, items]) => {
            const collapsed = collapsedChapters.has(index);
            return (
              <section key={index}>
                <h3 className="reader-note-heading ps-display-title">
                  <button
                    type="button"
                    aria-expanded={!collapsed}
                    onClick={() =>
                      setCollapsedChapters((prev) => {
                        const next = new Set(prev);
                        if (next.has(index)) next.delete(index);
                        else next.add(index);
                        return next;
                      })
                    }
                    className="flex w-full cursor-pointer items-center justify-between gap-2 border-0 bg-transparent p-0 text-left text-inherit"
                  >
                    <span className="min-w-0 truncate">{items[0]!.chapterTitle}</span>
                    <span className="ps-ui-label ps-tabular shrink-0 text-[12px] text-[var(--ink-muted)]">
                      {items.length} 条 {collapsed ? "▸" : "▾"}
                    </span>
                  </button>
                </h3>
                {!collapsed && items.map(renderMark)}
              </section>
            );
          })}
          {unanchored.length > 0 && (
            <section className="border-t border-[var(--border-hair)] pt-3">
              <h3 className="reader-note-heading ps-display-title">
                未定位笔记
                <span className="ps-ui-label ps-tabular">{unanchored.length} 条</span>
              </h3>
              {unanchored.map(renderMark)}
            </section>
          )}
        </>
      )}
    </div>
  );
}

function Composer({
  reader,
  chapter,
  paragraphIndex,
}: {
  reader: UnifiedReaderViewProps;
  chapter: ReaderChapter;
  paragraphIndex: number;
}) {
  const { draft, write, clearSubmitted } = useBubbleDraft(
    reader.book.id,
    chapter.key,
    paragraphIndex,
  );
  const [expanded, setExpanded] = useState(false);
  const whole = paragraphIndex === -1;
  const paragraph = chapter.paragraphs.find((p) => p.index === paragraphIndex);
  const text = whole ? "" : (paragraph?.text ?? "");
  const quoteText = text.slice(0, 180).replace(/[\uD800-\uDBFF]$/, "");
  const isComic =
    reader.book.format === "CBZ" ||
    reader.book.format === "ZIP" ||
    reader.book.presentation === "comic";
  const label = whole
    ? isComic
      ? "写本页批注"
      : "写整章批注"
    : `写第 ${paragraphIndex + 1} 段批注`;
  const body = draft?.text.trim() ?? "";
  const tooLong = (draft?.text.length ?? 0) > BUBBLE_BODY_MAX_LENGTH;
  return (
    <div className="reader-composer" data-expanded={expanded}>
      <textarea
        onFocus={() => setExpanded(true)}
        onClick={() => setExpanded(true)}
        className="reader-field"
        rows={1}
        aria-label={label}
        aria-invalid={tooLong}
        placeholder={expanded ? label : "写一条批注…"}
        value={draft?.text ?? ""}
        onChange={(e) => write(e.target.value)}
      />
      {tooLong && (
        <p role="alert">批注不能超过 {BUBBLE_BODY_MAX_LENGTH} 个字符，请缩短后再发送。</p>
      )}
      {expanded && (
        <div className="flex flex-wrap items-center justify-between">
          {!whole && <span className="ps-ui-label">第 {paragraphIndex + 1} 段</span>}
          <button type="button" className="reader-reaction" onClick={() => setExpanded(false)}>
            收起
          </button>
          <button
            type="button"
            className="reader-reaction"
            role="switch"
            aria-checked={draft?.privateOnly ?? false}
            aria-label="仅自己可见"
            onClick={() => write(draft?.text ?? "", !draft?.privateOnly)}
          >
            <Icon name={draft?.privateOnly ? "lock" : "unlock"} size={14} />{" "}
            {draft?.privateOnly ? "仅自己可见" : "公开共读"}
          </button>
          <Submit
            reader={reader}
            primary
            disabled={!body || tooLong}
            run={async () => {
              if (!body || tooLong) return;
              if (
                paragraph?.hasHeimu &&
                !quoteIsVisible(reader.book.id, chapter, {
                  paragraphIndex,
                  startUtf16: 0,
                  endUtf16: text.length,
                  exact: text,
                })
              ) {
                reader.onNotify("请先揭开黑幕再发送批注");
                return;
              }
              await reader.onCreateCoReadingBubble({
                chapterIndex: chapter.index,
                paragraphIndex,
                quoteText,
                charOffsetStart: 0,
                charOffsetEnd: quoteText.length,
                quotePrefix: "",
                quoteSuffix: text
                  .slice(quoteText.length, quoteText.length + 24)
                  .replace(/[\uD800-\uDBFF]$/, ""),
                body,
                visibility: draft?.privateOnly ? "private_self" : "public",
              });
              clearSubmitted();
              setExpanded(false);
              reader.onNotify("批注已发送", "success");
            }}
          >
            发送
          </Submit>
        </div>
      )}
    </div>
  );
}

function BubbleLike({ reader, bubble }: Pick<Props, "reader"> & { bubble: Bubble }) {
  const [override, setOverride] = useState<boolean | null>(null);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  // Keep a successful local choice until the refreshed list reflects it.
  useEffect(() => {
    if (!pending && override === bubble.viewerLiked) setOverride(null);
  }, [pending, override, bubble.viewerLiked]);
  const liked = override ?? bubble.viewerLiked;
  const count = Math.max(0, bubble.likeCount + Number(liked) - Number(bubble.viewerLiked));
  async function toggle() {
    if (pending) return;
    setFailed(false);
    setOverride(!liked);
    setPending(true);
    try {
      await reader.onToggleBubbleLike(bubble.id);
    } catch {
      setOverride(override);
      setFailed(true);
    } finally {
      setPending(false);
    }
  }
  return (
    <>
      {failed && (
        <span role="alert" className="ps-ui-label">
          未能更新，请重试
        </span>
      )}
      <button
        type="button"
        className="reader-reaction"
        aria-pressed={liked}
        aria-busy={pending}
        aria-disabled={pending}
        onClick={toggle}
      >
        {liked ? "取消赞" : "赞"} · {count}
      </button>
    </>
  );
}

function ThreadActions({
  reader,
  bubble,
  replyOpen,
  toggleReply,
  openBubble,
}: Pick<Props, "reader" | "openBubble"> & {
  bubble: Bubble;
  replyOpen: boolean;
  toggleReply: () => void;
}) {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const withdraw = reader.onWithdrawBubble;
  const own = bubble.isMine === true && !!withdraw;
  async function remove() {
    if (!own || busy) return;
    setBusy(true);
    setFailed(false);
    try {
      await withdraw(bubble.id);
      setConfirm(false);
      reader.onNotify("批注已撤回", "success");
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="reader-thread-actions">
      {bubble.visibility === "public" && (
        <>
          <BubbleLike reader={reader} bubble={bubble} />
          <button type="button" className="reader-reaction" onClick={toggleReply}>
            {replyOpen ? "取消回复" : "回复"}
          </button>
        </>
      )}
      <button type="button" className="reader-reaction" onClick={() => openBubble(bubble)}>
        书摘图
      </button>
      {own && (
        <button
          type="button"
          className="reader-reaction ml-auto"
          aria-expanded={confirm}
          disabled={busy}
          onClick={() => {
            setConfirm(!confirm);
            setFailed(false);
          }}
        >
          撤回
        </button>
      )}
      {own && confirm && (
        <div className="reader-confirm" role="group" aria-label="撤回这条批注">
          <span role={failed ? "alert" : "status"}>
            {failed ? "撤回失败，请重试。" : "确定撤回这条批注吗？"}
          </span>
          <button
            type="button"
            className="reader-reaction"
            disabled={busy}
            onClick={() => setConfirm(false)}
          >
            取消
          </button>
          <button type="button" className="ps-action-btn" disabled={busy} onClick={remove}>
            {busy ? "正在撤回…" : "确认撤回"}
          </button>
        </div>
      )}
    </div>
  );
}

function Thread({
  reader,
  chapter,
  bubble,
  jump,
  openBubble,
}: Subject & Pick<Props, "openBubble"> & { bubble: Bubble }) {
  const { draft, write, clearSubmitted } = useBubbleDraft(
    reader.book.id,
    chapter.key,
    bubble.paragraphIndex,
    bubble.id,
  );
  const [collapsed, setCollapsed] = useState(false);
  const withdrawn = bubble.isWithdrawnPlaceholder || bubble.revision === 2;
  const replyOpen = !withdrawn && !!draft && !collapsed && bubble.visibility === "public";
  const body = draft?.text.trim() ?? "";
  const tooLong = (draft?.text.length ?? 0) > BUBBLE_BODY_MAX_LENGTH;
  function jumpToLocation() {
    const { paragraphIndex, quoteText } = bubble;
    const whole = paragraphIndex === -1;
    const startUtf16 = whole ? 0 : (bubble.charOffsetStart ?? 0);
    const endUtf16 = bubble.charOffsetEnd ?? startUtf16 + quoteText.length;
    const text = chapter.paragraphs.find((p) => p.index === paragraphIndex)?.text;
    const matches =
      whole ||
      (Number.isSafeInteger(startUtf16) &&
        startUtf16 >= 0 &&
        endUtf16 === startUtf16 + quoteText.length &&
        text?.slice(startUtf16, endUtf16) === quoteText);
    jump({
      chapterIndex: bubble.chapterIndex,
      chapterKey: chapter.key,
      paragraphIndex,
      startUtf16,
      status: matches ? "attached" : "needs_relocation",
    });
  }

  return (
    <article className="reader-thread">
      <header className="flex items-center gap-2">
        <MoonWindowAvatar src={bubble.authorAvatarUrl} name={bubble.authorName} size={28} />
        <strong>{bubble.authorName}</strong>
        {bubble.visibility === "private_self" && (
          <span aria-label="仅自己可见" role="img">
            <Icon name="lock" size={14} />
          </span>
        )}
        <time dateTime={bubble.createdAt}>
          {new Date(bubble.createdAt).toLocaleDateString("zh-CN")}
        </time>
        <button type="button" className="reader-reaction ml-auto" onClick={jumpToLocation}>
          {bubble.paragraphIndex === -1 ? "回到章首" : `第 ${bubble.paragraphIndex + 1} 段`}
        </button>
      </header>
      {bubble.quoteText &&
        !chapter.paragraphs.find((p) => p.index === bubble.paragraphIndex)?.hasHeimu && (
          <blockquote>{bubble.quoteText}</blockquote>
        )}
      <p className="ps-marginalia whitespace-pre-wrap">{bubble.body}</p>
      {!withdrawn && (
        <ThreadActions
          reader={reader}
          bubble={bubble}
          openBubble={openBubble}
          replyOpen={replyOpen}
          toggleReply={() => {
            if (!draft) write("");
            setCollapsed(replyOpen);
          }}
        />
      )}
      {bubble.replies.length > 0 && (
        <div className="reader-replies">
          {bubble.replies.map((r) => (
            <div key={r.id} className="flex items-start gap-2 py-1">
              <MoonWindowAvatar
                src={r.authorAvatarUrl}
                name={r.authorName}
                size={22}
                className="mt-0.5"
              />
              <p className="m-0 min-w-0 flex-1">
                <strong>{r.authorName}</strong> · {r.body}
              </p>
            </div>
          ))}
        </div>
      )}
      {replyOpen && (
        <div className="mt-2 flex items-center gap-2">
          <input
            className="reader-field"
            aria-label={`回复${bubble.authorName}`}
            aria-invalid={tooLong}
            value={draft.text}
            onChange={(e) => write(e.target.value)}
            placeholder="写回复…"
          />
          <Submit
            reader={reader}
            primary
            disabled={!body || tooLong}
            run={async () => {
              if (!body || tooLong) return;
              await reader.onReplyCoReadingBubble(bubble.id, body);
              clearSubmitted();
            }}
          >
            发送
          </Submit>
        </div>
      )}
      {replyOpen && tooLong && (
        <p role="alert">回复不能超过 {BUBBLE_BODY_MAX_LENGTH} 个字符，请缩短后再发送。</p>
      )}
    </article>
  );
}

export function discussionItems(
  bubbles: readonly Bubble[],
  chapterIndex: number,
  focus: number | null,
  whole: boolean,
  mine: boolean,
) {
  const all = bubbles.filter(
    (b) => b.chapterIndex === chapterIndex && (b.visibility === "public" || b.isMine === true),
  );
  const lines = all.filter((b) => b.paragraphIndex >= 0);
  const general = all.filter((b) => b.paragraphIndex === -1);
  const items = whole
    ? general
    : focus === null
      ? lines
      : lines.filter((b) => b.paragraphIndex === focus);
  const hasMine = items.some((b) => b.isMine);
  return {
    lines,
    general,
    hasMine,
    visible: mine && hasMine ? items.filter((b) => b.isMine) : items,
  };
}

// 阅读区占满余高，筛选留在列表上方，发送是写作区唯一主操作。
function Discussion({
  reader,
  chapter,
  jump,
  paragraphs,
  openBubble,
  firstParagraph,
}: Subject & Pick<Props, "openBubble" | "firstParagraph"> & { paragraphs?: readonly number[] }) {
  const isComic =
    reader.book.format === "CBZ" ||
    reader.book.format === "ZIP" ||
    reader.book.presentation === "comic";
  const first = paragraphs?.[0];
  const [focus, setFocus] = useState(first !== undefined && first >= 0 ? first : null);
  const [whole, setWhole] = useState(first === -1 || isComic);
  const [mine, setMine] = useState(false);
  const { lines, general, hasMine, visible } = discussionItems(
    reader.coReadingBubbles,
    chapter.index,
    focus,
    whole,
    mine,
  );
  const results = useRef<HTMLDivElement>(null);
  const filterFocused = useRef(false);
  useLayoutEffect(() => {
    if (!hasMine && filterFocused.current) {
      filterFocused.current = false;
      results.current?.focus({ preventScroll: true });
    }
  }, [hasMine]);
  const target = whole
    ? -1
    : (focus ??
      chapter.paragraphs.find((p) => p.index === firstParagraph && p.text.trim())?.index ??
      chapter.paragraphs.find((p) => p.text.trim())?.index);
  return (
    <section className="reader-discussion">
      {!isComic && (
        <Tabs
          labels={[`划线批注 (${lines.length})`, `整章批注 (${general.length})`]}
          second={whole}
          select={(next) => {
            setMine(false);
            setWhole(next);
          }}
        />
      )}
      {hasMine && (
        <SegmentTrack
          role="group"
          aria-label="筛选批注"
          className="shrink-0"
          count={2}
          index={Number(mine)}
        >
          {["全部", "只看我的"].map((label, i) => (
            <button
              type="button"
              key={label}
              className="ps-choice min-h-[44px] min-w-[44px]"
              aria-pressed={mine === Boolean(i)}
              onFocus={() => {
                filterFocused.current = true;
              }}
              onBlur={() => {
                filterFocused.current = false;
              }}
              onClick={() => setMine(Boolean(i))}
            >
              {label}
            </button>
          ))}
        </SegmentTrack>
      )}
      <div
        ref={results}
        tabIndex={-1}
        className="reader-thread-list"
        key={String(whole) + focus + mine}
      >
        {!whole && focus !== null && (
          <div className="ps-ui-label">
            第 {focus + 1} 段 ·{" "}
            <button
              type="button"
              className="reader-reaction"
              onClick={() => {
                setFocus(null);
                setMine(false);
              }}
            >
              查看本章全部
            </button>
          </div>
        )}
        {!visible.length && <p className="py-4 text-center">暂无批注</p>}
        {visible.map((b) => (
          <Thread
            key={b.id}
            reader={reader}
            chapter={chapter}
            jump={jump}
            bubble={b}
            openBubble={openBubble}
          />
        ))}
      </div>
      {target !== undefined && (
        <Composer key={target} reader={reader} chapter={chapter} paragraphIndex={target} />
      )}
    </section>
  );
}

function Notes({
  reader,
  chapter,
  jump,
  openMemo,
  firstParagraph,
  openBubble,
  openExcerpt,
}: Subject & Pick<Props, "openMemo" | "openExcerpt" | "openBubble" | "firstParagraph">) {
  const [shared, setShared] = useState(false);
  const edits = useContext(NoteEditsContext);
  return (
    <>
      <details className="mb-3 border-b border-[var(--border-hair)]">
        <summary className="min-h-11 cursor-pointer py-3">全书备忘</summary>
        <p className="whitespace-pre-wrap">{reader.book.bookMemo || "还没有备忘"}</p>
        <button type="button" className="ps-action-btn mb-2" onClick={openMemo}>
          编辑全书备忘
        </button>
      </details>
      {reader.book.origin === "coreading" && (
        <Tabs
          labels={["我的笔记", "共读批注"]}
          second={shared}
          select={(next) => {
            if (next === shared) return;
            if (edits) edits.requestClose(() => setShared(next));
            else setShared(next);
          }}
        />
      )}
      {shared ? (
        <Discussion
          firstParagraph={firstParagraph}
          openBubble={openBubble}
          key={chapter.key}
          reader={reader}
          chapter={chapter}
          jump={jump}
        />
      ) : (
        <PersonalNotes reader={reader} jump={jump} openExcerpt={openExcerpt} />
      )}
    </>
  );
}

const textEncodings = [
  ["auto", "自动检测"],
  ["utf-8", "UTF-8"],
  ["gb18030", "GB18030 (简中)"],
  ["big5", "Big5 (繁中)"],
  ["shift_jis", "Shift-JIS (日文)"],
] as const;

function EncodingDrawer({ reader, close }: Pick<Props, "reader" | "close">) {
  const reload = reader.onReloadWithEncoding;
  const [busy, setBusy] = useState("");
  const [failed, setFailed] = useState(false);
  const current = reader.book.txtEncoding ?? "auto";
  if (reader.book.format !== "TXT" || !reload) return null;

  const choose = async (value: (typeof textEncodings)[number][0]) => {
    if (busy) return;
    setBusy(value);
    setFailed(false);
    try {
      await reload(value);
      close();
      reader.onNotify("已重新打开本书", "success");
    } catch {
      setFailed(true);
    } finally {
      setBusy("");
    }
  };
  return (
    <WarmDrawer
      open
      title="文本编码"
      mobileHeight="compact"
      maxHeightClass="reader-drawer max-h-[78dvh]"
      onClose={() => {
        if (!busy) close();
      }}
      autoHeightDesktop
      desktopFloating
    >
      <div className="reader-side">
        <p className="mb-2 text-[var(--ink-secondary)]" role="status">
          文字显示异常时，可换一种编码重新打开本书。
        </p>
        {textEncodings.map(([value, label]) => (
          <button
            className="reader-encoding"
            key={value}
            type="button"
            aria-pressed={current === value}
            disabled={!!busy}
            onClick={() => choose(value)}
          >
            {label}
            {busy === value ? (
              <span role="status">正在打开…</span>
            ) : (
              current === value && <Icon name="check" size={16} />
            )}
          </button>
        ))}
        {failed && (
          <p role="alert" className="mt-3">
            请确认原文件仍可读取，或选择其他编码。已保留原来的内容。
          </p>
        )}
      </div>
    </WarmDrawer>
  );
}

export function ReaderSideDrawers(props: Props) {
  const { reader, panel, close, jump } = props;
  const session = useContext(NoteEditsContext);
  const edits = useMemo(
    () => props.noteEdits ?? session ?? createNoteEdits(),
    [props.noteEdits, session, reader.book.id, reader.isLoggedIn],
  );
  const editingNotes = panel === "notes";
  const { pending, request, take, dismiss, invalidate } = useConfirmIntent<NoteEditsConfirmation>();
  useLayoutEffect(() => {
    invalidate();
    if (reader.book.coReadingTakenDown) {
      edits.clear();
      return;
    }
    if (editingNotes) return edits.bindConfirmation(request);
  }, [
    edits,
    editingNotes,
    request,
    invalidate,
    reader.book.coReadingTakenDown,
    reader.book.id,
    reader.isLoggedIn,
  ]);
  if (panel === "encoding") return <EncodingDrawer reader={reader} close={close} />;
  if (panel === "memo") return <Memo key={reader.book.id} reader={reader} close={close} />;
  const title =
    panel === "toc"
      ? "目录与书签"
      : panel === "notes"
        ? "笔记与批注"
        : panel === "search"
          ? "书内搜索"
          : "term" in panel
            ? "查词"
            : panel.paragraphs.length === 1 && panel.paragraphs[0] === -1
              ? "整章批注"
              : "段落批注";
  const paragraphs =
    typeof panel === "object" && "paragraphs" in panel && panel.chapterKey === props.chapter.key
      ? panel.paragraphs
      : undefined;
  const body = (
    <div
      className="reader-side"
      onPointerDown={
        typeof panel === "object" && "term" in panel
          ? (event) => event.stopPropagation()
          : undefined
      }
      onClick={
        typeof panel === "object" && "term" in panel
          ? (event) => event.stopPropagation()
          : undefined
      }
    >
      {panel === "toc" ? (
        <Contents key={reader.book.id} {...props} />
      ) : panel === "notes" ? (
        <NoteEditsContext value={edits}>
          <Notes {...props} />
        </NoteEditsContext>
      ) : panel === "search" ? (
        <BookSearch key={reader.book.id} reader={reader} jump={jump} />
      ) : "term" in panel ? (
        <BookSearch
          key={JSON.stringify([reader.book.id, panel.term])}
          reader={reader}
          jump={jump}
          lookup={panel.term}
          dictionary={props.dictionary}
          at={panel.at}
        />
      ) : (
        <Discussion
          key={JSON.stringify([props.chapter.key, paragraphs])}
          {...props}
          {...(paragraphs ? { paragraphs } : {})}
        />
      )}
    </div>
  );
  // Session-owned exits validate the live navigation ticket before discarding.
  const closeDrawer = editingNotes && !session ? () => edits.requestClose(close) : close;
  const drawer = props.paneMode ? (
    <PinnedReaderPane title={title} close={closeDrawer} mode={props.paneMode}>
      {body}
    </PinnedReaderPane>
  ) : (
    <WarmDrawer
      open
      title={title}
      onClose={closeDrawer}
      mobileHeight="browse"
      maxHeightClass={
        panel === "search"
          ? "reader-drawer reader-search-sheet max-h-[78dvh]"
          : "reader-drawer max-h-[78dvh]"
      }
    >
      {body}
    </WarmDrawer>
  );
  return (
    <>
      {drawer}
      {pending && (
        <ConfirmDialog
          key={pending.id}
          title="放弃笔记修改？"
          message="笔记尚未保存，放弃后无法恢复。"
          cancelLabel="继续编辑"
          actions={[{ value: "discard", label: "放弃修改", tone: "danger" }]}
          onDismiss={() => {
            pending.value.cancel();
            dismiss(pending.id);
          }}
          onChoose={() => take(pending.id)?.accept()}
        />
      )}
    </>
  );
}

import { HudStats, type ReaderDisplay } from "./ReaderDisplay";
import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from "react";
import {
  formatWholeBookPercent,
  resolveFractionToBookTarget,
  type ReadingProgressSnapshot,
} from "@powlshaw/reader-core";
import { Icon } from "@/components/primitives";
import type { ReaderCatalog, ReaderChapter } from "@/ports/types";
import { findCurrentTocPath } from "./logicalToc";
import { resolveReaderTitle, type ReaderTitleContext } from "./readerTitles";
import type { ReaderViewport } from "./ReaderNavigation";
import type { UnifiedReaderViewProps } from "./UnifiedReaderView";
import { ComicThumbnail } from "./ReaderComicView";
import type { ReadingRestMinutes } from "./readingClock";
import type { ShareRequest } from "./readerShare";

export type ReaderDrawerKind = "toc" | "search" | "typography" | "notes" | "encoding";

// Resolve labels from the physical anchor. Never substitute a TOC target for the anchor itself.
export function readerTitleContextAt(
  catalog: ReaderCatalog | undefined,
  chapter: ReaderChapter,
  paragraphIndex?: number,
  offsetUtf16?: number,
): ReaderTitleContext {
  if (!catalog?.nodes.length) return {};
  const { currentNode, ancestorIds } = findCurrentTocPath(catalog, {
    chapterKey: chapter.key,
    chapterIndex: chapter.index,
    ...(paragraphIndex != null &&
      paragraphIndex >= 0 && { paragraphIndex, offsetUtf16: offsetUtf16 ?? 0 }),
  });
  if (!currentNode) return {};
  const parentPath = ancestorIds.flatMap(
    (id) => catalog.nodes.find((entry) => entry.id === id) ?? [],
  );
  return { node: currentNode, parentPath };
}

const graphemes =
  typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

// Both destinations count UTF-16 units. Older readers iterate by code point.
export function excerptPrefix(text: string, limit: number) {
  if (text.length <= limit) return text;
  let end = 0;
  for (const part of graphemes?.segment(text) ?? text) {
    const length = typeof part === "string" ? part.length : part.segment.length;
    if (end + length > limit) break;
    end += length;
  }
  return text.slice(0, end);
}

function hudQuoteParagraph(chapter: Pick<ReaderChapter, "paragraphs">) {
  return chapter.paragraphs.find((p) => !p.hasHeimu && p.text.trim());
}

export function hudQuote(chapter: Pick<ReaderChapter, "paragraphs">): string {
  return excerptPrefix(hudQuoteParagraph(chapter)?.text ?? "", 140);
}

const hintStorageKey = "powlshaw:reader-gesture-hint-seen";

// The HUD itself mounts only after a tap. Wait for the first text canvas in
// this lazy reader chunk, then disconnect before any further page reflows.
function watchFirstReading() {
  try {
    if (localStorage.getItem(hintStorageKey)) return;
  } catch {
    // Storage may be unavailable. Still limit the hint to once per session.
  }
  const observer = new MutationObserver((records) => {
    // A comic may have opened first. Skip unrelated updates while waiting for text.
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (
          node instanceof Element &&
          (node.matches("[data-reader-book]") || node.querySelector("[data-reader-book]"))
        ) {
          show();
          return;
        }
      }
    }
  });
  function show() {
    const canvas = document.querySelector<HTMLElement>(
      ".ps-reader-root .reader-canvas[data-reader-book]",
    );
    if (!canvas) return;
    observer.disconnect();
    canvas.dataset.gestureHint = "轻点中央呼出菜单 · 长按文字划线记笔记";
    const events = new AbortController();
    const options = { capture: true, signal: events.signal };
    const dismiss = () => {
      events.abort();
      window.clearTimeout(timeout);
      canvas.dataset.hintFading = "";
      window.setTimeout(() => {
        delete canvas.dataset.gestureHint;
        delete canvas.dataset.hintFading;
      }, 180);
      try {
        localStorage.setItem(hintStorageKey, "1");
      } catch {
        // The one-shot observer is already disconnected.
      }
    };
    const timeout = window.setTimeout(dismiss, 5000);
    document.addEventListener("pointerdown", dismiss, options);
    document.addEventListener("keydown", dismiss, options);
    document.addEventListener("click", dismiss, options);
    document.addEventListener(
      "selectionchange",
      () => {
        const selection = document.getSelection();
        if (selection && !selection.isCollapsed && canvas.contains(selection.anchorNode)) dismiss();
      },
      options,
    );
  }
  observer.observe(document.documentElement, { childList: true, subtree: true });
  show();
}

if (typeof document !== "undefined" && typeof MutationObserver !== "undefined") watchFirstReading();

export function bookmarkAtPosition(
  { bookmarks, book }: Pick<UnifiedReaderViewProps, "bookmarks" | "book">,
  chapterIndex: number,
  paragraphIndex: number | undefined,
  offsetUtf16?: number,
) {
  // Native storage maps legacy chapter bookmarks and comic pages to paragraph zero.
  const paragraph = Math.max(0, paragraphIndex ?? 0);
  return bookmarks.find((b) => {
    if (
      b.bookId !== book.id ||
      b.chapterIndex !== chapterIndex ||
      (b.paragraphIndex ?? 0) !== paragraph
    ) {
      return false;
    }
    if (offsetUtf16 === undefined || b.offsetUtf16 === undefined) return true;
    return Math.abs(b.offsetUtf16 - offsetUtf16) <= 12;
  });
}

export type RequestExcerptShare = (
  destination: ShareRequest["destination"],
  quote: string,
  chapterTitle: string,
) => boolean;

interface HudProps {
  display: ReaderDisplay;
  minutes: () => number;
  reader: UnifiedReaderViewProps;
  viewport: RefObject<ReaderViewport | null>;
  ordinal: number;
  comic: boolean;
  comicGroup?: (page: number) => readonly number[];
  overallPercent?: number;
  progressSnapshot?: ReadingProgressSnapshot | null;
  menuOpen: boolean;
  setMenu: (open: boolean) => void;
  restMinutes: ReadingRestMinutes;
  setRestMinutes: (minutes: ReadingRestMinutes) => void;
  openDrawer: (kind: ReaderDrawerKind) => void;
  openDisplaySettings?: () => void;
  requestShare?: RequestExcerptShare;
  openMemo: () => void;
  openFinis: () => void;
  openTranslation?: () => void;
  translationActive?: boolean;
  backTitle: string | undefined;
  goBack: () => void;
  clearHistory: () => void;
  leave: () => void;
  bookmark: (chapterTitle: string) => void;
  jump: (chapterIndex: number, fraction: number) => void;
  step: (delta: -1 | 1) => void;
  canStep: [boolean, boolean];
}

function ReaderScrubber({
  reader,
  currentTitle,
  ordinal,
  comic,
  comicGroup,
  jump,
  step,
  canStep,
  overallPercent,
  progressSnapshot,
}: Pick<
  HudProps,
  | "reader"
  | "ordinal"
  | "comic"
  | "comicGroup"
  | "jump"
  | "step"
  | "canStep"
  | "overallPercent"
  | "progressSnapshot"
> & { currentTitle: string }) {
  const [preview, setPreview] = useState<number | null>(null);
  const pointer = useRef<number | null>(null);
  const { chapters } = reader;
  const last = chapters.length - 1;
  const current = Number(
    Math.max(0, Math.min(100, progressSnapshot?.percent ?? overallPercent ?? 0)).toFixed(1),
  );
  const pct = preview ?? current;
  const useWholeBookPages = !comic && Boolean(progressSnapshot?.chapterPages.length);
  const pageTarget = useWholeBookPages
    ? resolveFractionToBookTarget(progressSnapshot!.chapterPages, pct / 100)
    : null;
  const offset = (pct * chapters.length) / 100;
  const fallbackTarget = comic ? Math.max(0, Math.ceil(offset) - 1) : Math.floor(offset);
  const value =
    preview === null || pct === current
      ? ordinal
      : Math.min(last, pageTarget ? pageTarget.chapterOrdinal : fallbackTarget);
  const progress = formatWholeBookPercent(pct);
  const chapter = chapters[value]!;
  const previewing = !comic && preview !== null && pct !== current;
  const title = useMemo(
    () =>
      previewing
        ? resolveReaderTitle({
            chapter,
            ...readerTitleContextAt(reader.logicalToc, chapter),
            surface: "navigation",
          })
        : currentTitle,
    [chapter, currentTitle, previewing, reader.logicalToc],
  );
  const group = comic && comicGroup ? comicGroup(value) : [value];
  const pageLabel =
    group.length > 1
      ? `第 ${Math.min(...group) + 1}–${Math.max(...group) + 1} 页`
      : `第 ${value + 1} 页`;
  const bookTotalLabel = progressSnapshot
    ? progressSnapshot.isEstimated
      ? `≈${progressSnapshot.bookTotal}`
      : String(progressSnapshot.bookTotal)
    : null;
  const cancel = () => {
    pointer.current = null;
    setPreview(null);
  };
  const commit = () => {
    if (preview !== null && pct !== current) {
      if (pageTarget) {
        jump(chapter.index, pageTarget.chapterFraction);
      } else {
        jump(chapter.index, comic ? 0 : Math.max(0, Math.min(1, offset - value)));
      }
    }
    cancel();
  };
  return (
    <div className="reader-scrubber">
      {preview !== null && (
        <output className="reader-float reader-preview">
          {comic ? (
            <>
              <ComicThumbnail key={group[0]} pages={chapters} group={group} />
              <span className="ps-tabular">{pageLabel}</span>
            </>
          ) : (
            <>
              <span className="ps-tabular">
                {pageTarget && bookTotalLabel
                  ? `第 ${pageTarget.bookPage} / ${bookTotalLabel} 页`
                  : `${value + 1} / ${chapters.length}`}
              </span>
              <span className="truncate">{title}</span>
            </>
          )}
        </output>
      )}
      <button
        type="button"
        className="reader-scrubber-step"
        disabled={!canStep[0]}
        onClick={() => step(-1)}
      >
        <Icon name="chevron-left" size={20} />
        {comic ? "上一页" : "上一章"}
      </button>
      <input
        type="range"
        className="ps-range min-w-[44px] flex-1"
        min={0}
        max={100}
        step={0.1}
        value={pct}
        disabled={comic && !last}
        aria-label="全书进度"
        aria-valuetext={`${comic ? pageLabel : title} · ${progress}`}
        style={{ "--range-pct": `${pct}%` } as CSSProperties}
        onChange={(event) => setPreview(event.currentTarget.valueAsNumber)}
        onPointerDown={(event) => {
          if (!event.isPrimary || event.button !== 0) return;
          pointer.current = event.pointerId;
          event.currentTarget.setPointerCapture(event.pointerId);
          setPreview(pct);
        }}
        onPointerUp={(event) => {
          if (pointer.current === event.pointerId) commit();
        }}
        onKeyUp={() => {
          if (pointer.current === null) commit();
        }}
        onBlur={() => (pointer.current === null ? commit() : cancel())}
        onPointerCancel={cancel}
      />
      <span className="reader-scrubber-percent ps-tabular" aria-hidden="true">
        {progress}
      </span>
      <button
        type="button"
        className="reader-scrubber-step"
        disabled={!canStep[1]}
        onClick={() => step(1)}
      >
        {comic ? "下一页" : "下一章"}
        <Icon name="chevron-right" size={20} />
      </button>
    </div>
  );
}

export function ReaderFilament({
  overallPercent = 0,
  quiet = false,
}: {
  overallPercent?: number;
  quiet?: boolean;
}) {
  const value = Math.max(0, Math.min(100, overallPercent));
  return (
    <div
      className="reader-filament"
      data-quiet={quiet || undefined}
      role="progressbar"
      aria-label="全书阅读进度"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Number(value.toFixed(1))}
      style={{ transform: `scaleX(${value / 100})` }}
    />
  );
}

export type ReturnHint = { chapter: number; turns: number };
export function afterPageTurn(current: ReturnHint | null) {
  return current && current.turns === 0 ? { ...current, turns: 1 } : null;
}
export function watchReturnHint(el: HTMLElement | null | undefined, dismiss: () => void) {
  const timeout = window.setTimeout(dismiss, 7000);
  let origin: { x: number; y: number } | undefined;
  const id = requestAnimationFrame(() => {
    if (el) origin = { x: el.scrollLeft, y: el.scrollTop };
  });
  const scrolled = () => {
    if (
      el &&
      origin &&
      ((el.clientHeight && Math.abs(el.scrollTop - origin.y) >= el.clientHeight * 2) ||
        (el.clientWidth && Math.abs(el.scrollLeft - origin.x) >= el.clientWidth * 2))
    )
      dismiss();
  };
  el?.addEventListener("scroll", scrolled, { passive: true });
  return () => {
    clearTimeout(timeout);
    cancelAnimationFrame(id);
    el?.removeEventListener("scroll", scrolled);
  };
}

export function ReaderReturnChip({
  backTitle,
  goBack,
  clearHistory,
  dismiss,
  hidden,
}: Pick<HudProps, "backTitle" | "goBack"> & {
  clearHistory?: () => void;
  dismiss?: () => void;
  hidden?: boolean;
}) {
  if (backTitle === undefined) return null;
  return (
    <div
      className="reader-float reader-back rounded-[var(--ps-radius-float)]"
      data-reader-interactive="true"
      inert={hidden}
      data-hidden={hidden || undefined}
    >
      <button type="button" title={backTitle} onClick={goBack}>
        <Icon name="arrow-left" size={15} />
        <span className="max-w-[160px] truncate">
          {backTitle ? `返回 · ${backTitle}` : "返回原位置"}
        </span>
      </button>
      {clearHistory ? (
        <button type="button" onClick={clearHistory}>
          清除返回点
        </button>
      ) : (
        <button type="button" aria-label="收起返回提示" onClick={dismiss}>
          ×
        </button>
      )}
    </div>
  );
}

export function ReaderHud(props: HudProps) {
  const {
    reader,
    ordinal,
    comic,
    menuOpen,
    setMenu,
    openDrawer,
    openMemo,
    openTranslation,
    openFinis,
    backTitle,
    goBack,
    leave,
    bookmark,
  } = props;
  const { book, chapters, onToggleHideAnnotations, onShareExcerptToCircle, onSendExcerptToSalon } =
    reader;
  const chapter = chapters[ordinal]!;
  const isCoReading = book.origin === "coreading";
  const { display } = props;
  const { viewport, overallPercent, progressSnapshot } = props;
  const [position, setPosition] = useState<{
    chapterKey: string;
    paragraphIndex?: number | undefined;
    offsetUtf16?: number | undefined;
  }>();
  useLayoutEffect(() => {
    const live = viewport.current;
    if (
      !live ||
      (live.chapterKey != null && live.chapterKey !== chapter.key) ||
      chapter.windowInvalidated?.aborted ||
      (!reader.logicalToc?.nodes.length &&
        !reader.bookmarks.some((b) => b.chapterIndex === chapter.index))
    ) {
      setPosition(undefined);
      return;
    }
    const { paragraphIndex, startUtf16: offsetUtf16 } = live.snapshot();
    setPosition((previous) =>
      previous?.chapterKey === chapter.key &&
      previous.paragraphIndex === paragraphIndex &&
      previous.offsetUtf16 === offsetUtf16
        ? previous
        : { chapterKey: chapter.key, paragraphIndex, offsetUtf16 },
    );
  }, [
    viewport,
    reader.bookmarks,
    reader.logicalToc,
    chapter,
    overallPercent,
    progressSnapshot,
    menuOpen,
  ]);
  const point = position?.chapterKey === chapter.key ? position : undefined;
  const { paragraphIndex, offsetUtf16 } = point ?? {};
  const context = useMemo(
    () => readerTitleContextAt(reader.logicalToc, chapter, paragraphIndex, offsetUtf16),
    [reader.logicalToc, chapter, paragraphIndex, offsetUtf16],
  );
  const title = resolveReaderTitle({ chapter, ...context, surface: "header" });
  const bookmarked = !!bookmarkAtPosition(reader, chapter.index, paragraphIndex, offsetUtf16);
  const toggleLabel = book.hideAnnotations ? "显示批注" : "隐藏批注";
  const quote = hudQuote(chapter);
  function share(destination: ShareRequest["destination"]) {
    // The HUD quote is the first unmasked paragraph, which may precede the visible section.
    const source = hudQuoteParagraph(chapter);
    if (!source) return;
    const chapterTitle = resolveReaderTitle({
      chapter,
      ...readerTitleContextAt(reader.logicalToc, chapter, source.index),
      surface: "bookmark",
    });
    if (props.requestShare) props.requestShare(destination, quote, chapterTitle);
    else if (destination === "circle") onShareExcerptToCircle(quote, chapterTitle);
    else onSendExcerptToSalon?.(quote);
  }
  const format = book.format === "TXT" && reader.onReloadWithEncoding;
  const menuButton = useRef<HTMLButtonElement>(null);
  function run(action: () => void) {
    setMenu(false);
    action();
  }
  return (
    <>
      {menuOpen && (
        <button
          type="button"
          className="fixed inset-0 z-30 border-0 bg-transparent"
          aria-label="收起阅读选项"
          onClick={() => setMenu(false)}
        />
      )}
      <header className="reader-hud reader-top ps-hud-top">
        <button type="button" className="ps-action-btn" aria-label="返回书架" onClick={leave}>
          <Icon name="arrow-left" size={20} />
        </button>
        <div className="min-w-0 flex-1 px-1 text-center">
          <div className="truncate text-[15px]" title={title}>
            {title}
          </div>
        </div>
        {!comic && openTranslation && (
          <button
            type="button"
            className="ps-action-btn pointer-events-auto size-[44px] shrink-0"
            aria-haspopup="dialog"
            aria-label={props.translationActive ? "翻译设置（已开启）" : "沉浸式翻译"}
            aria-pressed={props.translationActive}
            onClick={() => run(openTranslation)}
          >
            <Icon name="globe" size={19} />
          </button>
        )}
        <button
          type="button"
          className="ps-action-btn"
          aria-label={bookmarked ? "移除书签" : "添加书签"}
          aria-pressed={bookmarked}
          onClick={() => bookmark(resolveReaderTitle({ chapter, ...context, surface: "bookmark" }))}
        >
          <Icon name="bookmark" size={20} filled={bookmarked} />
        </button>
        {isCoReading && (
          <button
            type="button"
            className="ps-action-btn"
            aria-label={toggleLabel}
            title={toggleLabel}
            aria-pressed={book.hideAnnotations}
            onClick={() => onToggleHideAnnotations(!book.hideAnnotations)}
          >
            <Icon name={book.hideAnnotations ? "eye-off" : "eye"} size={20} />
            <span className="ps-ui-label hidden sm:inline">{toggleLabel}</span>
          </button>
        )}
        <button
          type="button"
          className="ps-action-btn"
          ref={menuButton}
          aria-label="更多阅读选项"
          aria-expanded={menuOpen}
          onClick={() => setMenu(!menuOpen)}
        >
          <Icon name="more-horizontal" size={20} />
        </button>
        {menuOpen && (
          <div
            className="reader-menu reader-float"
            role="region"
            aria-label="更多阅读选项"
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.stopPropagation();
                setMenu(false);
                menuButton.current?.focus();
              }
            }}
          >
            {display.showTime && (
              <div className="ps-ui-label pt-2 pb-1">
                <HudStats minutes={props.minutes} />
              </div>
            )}
            <details>
              <summary>书籍信息</summary>
              <p>
                {book.title} · {book.author} · {book.format} · {chapters.length}{" "}
                {comic ? "页" : "章"}
              </p>
            </details>
            {!comic && openTranslation && (
              <button
                type="button"
                aria-haspopup="dialog"
                aria-pressed={props.translationActive}
                onClick={() => run(openTranslation)}
              >
                沉浸式翻译
              </button>
            )}
            <button type="button" onClick={() => run(openMemo)}>
              全书备忘
            </button>
            <label className="reader-rest-setting">
              休息提醒
              <select
                value={props.restMinutes}
                onChange={(event) => {
                  props.setRestMinutes(Number(event.currentTarget.value) as ReadingRestMinutes);
                  setMenu(false);
                }}
              >
                <option value={0}>关闭</option>
                <option value={20}>20 分钟</option>
                <option value={30}>30 分钟</option>
                <option value={45}>45 分钟</option>
              </select>
            </label>
            <h3>内容分享</h3>
            <button type="button" onClick={() => run(openFinis)}>
              生成藏书票
            </button>
            {quote && !isCoReading && (
              <>
                <button type="button" onClick={() => run(() => share("circle"))}>
                  分享书摘到书友圈
                </button>
                {(props.requestShare || (onSendExcerptToSalon && reader.isLoggedIn)) && (
                  <button type="button" onClick={() => run(() => share("salon"))}>
                    发到展厅随笔
                  </button>
                )}
              </>
            )}
            {format && (
              <button type="button" onClick={() => run(() => openDrawer("encoding"))}>
                文本编码
              </button>
            )}
            {comic && (
              <button type="button" onClick={() => run(() => openDrawer("typography"))}>
                漫画显示与方向
              </button>
            )}
            {!comic && props.openDisplaySettings && (
              <>
                <h3>偏好</h3>
                <button
                  type="button"
                  className="flex items-center justify-between"
                  onClick={() => run(props.openDisplaySettings!)}
                >
                  <span>显示与操作</span>
                  <Icon name="chevron-right" size={16} />
                </button>
              </>
            )}
          </div>
        )}
        {display.line.enabled && (
          <ReaderFilament
            overallPercent={
              props.progressSnapshot?.percent ??
              props.overallPercent ??
              ((ordinal + 1) * 100) / Math.max(1, chapters.length)
            }
          />
        )}
      </header>
      <footer className="reader-hud reader-bottom ps-hud-bottom">
        <div className="relative mx-auto max-w-[760px]">
          <ReaderReturnChip
            backTitle={backTitle}
            goBack={goBack}
            clearHistory={props.clearHistory}
          />
          <ReaderScrubber {...props} currentTitle={title} />
          <nav aria-label="阅读工具" className="grid grid-cols-4">
            {(
              [
                ["toc", "目录", "list"],
                ["search", "搜索", "search"],
                ["typography", comic ? "显示" : "排版", "type"],
                ["notes", isCoReading ? "笔记·批注" : "笔记", "pen-line"],
              ] as const
            ).map(([kind, label, icon]) => (
              <button
                type="button"
                key={kind}
                className="ps-action-btn"
                onClick={() => openDrawer(kind)}
              >
                <Icon name={icon} size={20} />
                {label}
              </button>
            ))}
          </nav>
        </div>
      </footer>
    </>
  );
}

export function ReadingRestBanner({
  message,
  snooze,
  dismiss,
}: {
  message: string;
  snooze: () => void;
  dismiss: () => void;
}) {
  return (
    <aside
      aria-label="休息提醒"
      className="reader-rest-banner reader-float"
      data-reader-interactive="true"
    >
      <span role="status">{message}</span>
      <div>
        <button type="button" className="ps-action-btn" onClick={snooze}>
          稍后提醒
        </button>
        <button type="button" className="ps-action-btn" onClick={dismiss}>
          关闭提醒
        </button>
      </div>
    </aside>
  );
}

import { SearchField } from "@/components/primitives";
import { DisplayOptions, type ReaderDisplay } from "@/reader/ReaderDisplay";
import { useEffect, useRef, useState } from "react";
import {
  Icon,
  MoonWindowAvatar,
  SlidingSegmentedControl,
  WarmDrawer,
} from "@/components/primitives";
import type { LibraryWorkContent } from "@/ports/types";
import { getClientPort } from "@/ports/client-port";
import { chapterOf, type WorkTarget } from "./libraryHistory";
import { libraryDestination } from "./libraryBacklinks";
import type { SalonTarget } from "./SalonDetailDrawer";
import { control, Feedback, usePendingAction } from "../coreading/CommunityControls";

import { excludedExcerptContent } from "./useLibraryPages";
export type LibraryPanel = "search" | "toc" | "related" | "type" | "more";
export type FollowLink = (target: SalonTarget) => void;

export function neighbours(work: LibraryWorkContent) {
  const index = work.toc.findIndex((item) => item.slug === chapterOf(work));
  return {
    prev:
      work.currentChapter?.prevChapterSlug || (index > 0 ? work.toc[index - 1]?.slug : undefined),
    next:
      work.currentChapter?.nextChapterSlug || (index >= 0 ? work.toc[index + 1]?.slug : undefined),
  };
}

function visibleByline(raw: string | null | undefined): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed || trimmed === "佚名") return "";
  return trimmed
    .split(/\s*[、,/·]\s*/u)
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && part !== "佚名")
    .join(" · ");
}

export function BookTitleBlock({ work, authors }: { work: LibraryWorkContent; authors: string }) {
  const chapter = work.currentChapter ?? work.toc.find((item) => item.isCurrent);
  const edition = [work.editionTitle?.trim(), work.trackLabel?.trim()].filter(Boolean).join(" · ");
  const stamp = work.updatedStampLabel?.trim();
  const displayAuthors = visibleByline(authors);
  return (
    <header className="ps-work-masthead">
      {edition && <div className="ps-ui-label ps-work-edition">{edition}</div>}
      <h1 className="ps-display-title">{work.title}</h1>
      {work.subtitle?.trim() && <p className="ps-marginalia">{work.subtitle}</p>}
      {displayAuthors && <div className="ps-work-byline">{displayAuthors}</div>}
      {(work.wordCount > 0 || stamp) && (
        <div className="ps-ui-label ps-work-stamp">
          {work.wordCount > 0 && <span>{work.wordCount.toLocaleString("zh-CN")} 字</span>}
          {stamp && <span>{stamp}</span>}
        </div>
      )}
      {chapter && chapter.title !== work.title && (
        <h2 className="ps-display-title">{chapter.title}</h2>
      )}
    </header>
  );
}

export function ChapterEnd({
  work,
  onRead,
}: {
  work: LibraryWorkContent;
  onRead: (work: WorkTarget) => void;
}) {
  const { next } = neighbours(work);
  const adjacent = work.adjacent;
  if (next || (!adjacent?.prev && !adjacent?.next)) return null;
  return (
    <footer className="ps-work-finis">
      {!next && (adjacent?.prev || adjacent?.next) && (
        <div className="ps-adjacent-works">
          {(["prev", "next"] as const).map((key) => {
            const item = adjacent[key];
            const pen = visibleByline(item?.penName);
            return (
              item && (
                <button type="button" key={key} data-direction={key} onClick={() => onRead(item)}>
                  <span className="ps-ui-label">{key === "prev" ? "上一篇" : "下一篇"}</span>
                  <span className="ps-display-title">{item.title}</span>
                  {pen && <span className="ps-marginalia">{pen}</span>}
                </button>
              )
            );
          })}
        </div>
      )}
    </footer>
  );
}

function ChapterSearch({
  onExit,
  article,
  onMatch,
}: {
  onExit: () => void;
  article: React.RefObject<HTMLElement | null>;
  onMatch: (range: Range) => void;
}) {
  const [query, setQuery] = useState("");
  const [pending, setPending] = useState(false);
  const [matches, setMatches] = useState<{ range: Range; label: string }[]>([]);
  useEffect(() => {
    const root = article.current?.querySelector(".ps-editorial-html");
    const term = query.trim();
    if (!term || !root) return;
    const timer = window.setTimeout(() => {
      const hits: { range: Range; label: string }[] = [];
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let block: Element | null = null;
      let text = "";
      const parts: { node: Text; start: number; end: number }[] = [];
      function flush() {
        for (
          let pos = text.indexOf(term);
          pos >= 0 && hits.length < 100;
          pos = text.indexOf(term, pos + term.length)
        ) {
          const first = parts.find((p) => p.end > pos)!;
          const last = parts.find((p) => p.end >= pos + term.length)!;
          const range = new Range();
          range.setStart(first.node, pos - first.start);
          range.setEnd(last.node, pos + term.length - last.start);
          hits.push({ range, label: text.slice(Math.max(0, pos - 18), pos + term.length + 22) });
        }
        text = "";
        parts.length = 0;
      }
      for (let node = walker.nextNode(); node && hits.length < 100; node = walker.nextNode()) {
        const el = node.parentElement;
        if (!el || el.closest(excludedExcerptContent)) {
          flush();
          continue;
        }
        const parent = el.closest("p,li,h1,h2,h3,h4,pre,blockquote,td,div");
        if (parent !== block) flush();
        block = parent;
        const start = text.length;
        text += (node as Text).data;
        parts.push({ node: node as Text, start, end: text.length });
      }
      flush();
      setMatches(hits);
      setPending(false);
    }, 120);
    return () => window.clearTimeout(timer);
  }, [article, query]);
  return (
    <div className="ps-work-list">
      <SearchField
        onExit={onExit}
        aria-label="搜索本章"
        placeholder="搜索本章"
        value={query}
        onValueChange={(value) => {
          setQuery(value);
          setMatches([]);
          setPending(true);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing && matches[0])
            onMatch(matches[0].range);
        }}
      />
      {query.trim() && !pending && !matches.length && <p className="ps-ui-label">未找到匹配内容</p>}
      {matches.map((hit, index) => (
        <button key={index} type="button" onClick={() => onMatch(hit.range)}>
          {hit.label}
        </button>
      ))}
    </div>
  );
}
export function LibraryReaderDrawers({
  panel,
  article,
  onMatch,
  work,
  onClose,
  onChapter,
  returnPoint,
  onFollow,
  onExcerpt,
  display,
}: {
  panel: Exclude<LibraryPanel, "type">;
  article: React.RefObject<HTMLElement | null>;
  onMatch: (range: Range) => void;
  work: LibraryWorkContent;
  onClose: () => void;
  onChapter: (slug: string) => void;
  returnPoint?: {
    title: string;
    ratio: number;
    busy: boolean;
    onReturn: () => void;
    onDiscard: () => void;
  } | null;
  onFollow: FollowLink;
  onExcerpt: () => void;
  display: ReaderDisplay;
}) {
  const tabs = [
    { value: "aside", label: "边注", count: work.sidenotes.length },
    { value: "links", label: "关联", count: work.backlinks.length },
    { value: "comments", label: "公开评注", count: work.comments.length },
  ];
  const [tab, setTab] = useState(() => tabs.find((entry) => entry.count)?.value ?? "aside");
  const external = usePendingAction();
  const current = chapterOf(work);
  const activeChapter = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (panel !== "toc") return;
    const frame = requestAnimationFrame(() => {
      activeChapter.current?.scrollIntoView({
        block: "center",
        inline: "nearest",
        behavior: "instant",
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [panel, current]);
  return (
    <WarmDrawer
      open
      onClose={onClose}
      title={{ search: "搜索", toc: "目录", related: "边注与关联", more: "更多" }[panel]}
      mobileHeight={panel === "more" ? "compact" : "browse"}
      desktopFloating
      autoHeightDesktop
      scrimLight
      maxHeightClass={panel === "related" ? "reader-preview-sheet" : "max-h-[85dvh]"}
    >
      {panel === "search" && <ChapterSearch article={article} onMatch={onMatch} onExit={onClose} />}
      {panel === "toc" && returnPoint && (
        <header className="flex flex-wrap items-center gap-x-3 border-b border-[var(--border-hair)] pb-2">
          <p className="ps-ui-label min-w-0 flex-[1_1_12rem] whitespace-normal [overflow-wrap:anywhere]">
            {returnPoint.title} ·{" "}
            <span className="ps-tabular">{Math.round(returnPoint.ratio * 100)}%</span>
          </p>
          <div className="flex flex-wrap items-center gap-x-2 [&>button]:rounded-[var(--ps-radius-control)]">
            <button
              type="button"
              className={control + " underline underline-offset-4"}
              disabled={returnPoint.busy}
              onClick={returnPoint.onReturn}
            >
              返回原位置
            </button>
            <button
              type="button"
              className={control}
              disabled={returnPoint.busy}
              onClick={returnPoint.onDiscard}
            >
              清除返回点
            </button>
          </div>
        </header>
      )}
      {panel === "toc" && (
        <nav aria-label="作品目录" className="ps-work-list ps-work-toc">
          {work.toc.map((item) => (
            <button
              key={item.slug}
              type="button"
              ref={current === item.slug ? activeChapter : undefined}
              aria-current={current === item.slug ? "page" : undefined}
              onClick={() => onChapter(item.slug)}
            >
              <span className="ps-tabular">{String(item.ordinal).padStart(2, "0")}</span>
              <span className="ps-display-title">{item.title}</span>
              {item.wordCount != null && (
                <span className="ps-ui-label">{item.wordCount.toLocaleString("zh-CN")} 字</span>
              )}
            </button>
          ))}
        </nav>
      )}
      {panel === "related" && (
        <>
          <div className="ps-no-scrollbar overflow-x-auto border-b border-[var(--border-hair)] [&_button]:rounded-[var(--ps-radius-control)]">
            <SlidingSegmentedControl
              ariaLabel="查看边注、关联或评注"
              options={tabs.map(({ value, label, count }) => ({
                value,
                label: label + (count ? " " + count : ""),
              }))}
              value={tab}
              onChange={setTab}
            />
          </div>
          <div className="ps-work-list ps-work-related">
            {!tabs.find((item) => item.value === tab)?.count && (
              <p className="ps-ui-label py-5 text-center text-[var(--ink-muted)]">
                暂无{tab === "links" ? "关联内容" : tab === "aside" ? "边注" : "公开评注"}
              </p>
            )}
            {tab === "aside" &&
              work.sidenotes.map((item, i) => (
                <section key={item.id}>
                  <div className="ps-ui-label">
                    <span className="ps-tabular">{String(i + 1).padStart(2, "0")}</span>{" "}
                    {[item.label || "边注", item.authorName].filter(Boolean).join(" · ")}
                  </div>
                  {item.anchorText && (
                    <blockquote className="ps-marginalia">{item.anchorText}</blockquote>
                  )}
                  <p className="ps-marginalia">{item.body}</p>
                </section>
              ))}
            {tab === "links" && external.error && <Feedback error={external.error} />}
            {tab === "links" &&
              work.backlinks.map((item) => {
                const destination = libraryDestination(work, item);
                const label = !destination
                  ? "链接不可用"
                  : destination.kind === "salon"
                    ? { folio: "合集", thread: "讨论", note: "随笔" }[destination.target.kind]
                    : {
                        volume: "在浏览器查看活动",
                        reviews: "在浏览器查看评议",
                        mentions: "在浏览器查看展厅提及",
                      }[destination.kind];
                return (
                  <button
                    type="button"
                    key={item.id}
                    disabled={!destination || external.pending}
                    onClick={() => {
                      if (!destination) return;
                      if (destination.kind === "salon") onFollow(destination.target);
                      else
                        void external.run(
                          () => getClientPort().openExternalUrl(destination.url),
                          "未能打开网页，请重试。",
                        );
                    }}
                  >
                    <Icon name={item.kind === "event" ? "calendar" : "link"} size={16} />
                    <span className="min-w-0 flex-1">
                      <span className="ps-display-title">
                        {item.kind === "event" ? "作品评议" : item.title}
                      </span>
                      <span className="ps-marginalia mt-1 block">
                        {label}
                        {item.subtitle ? " · " + item.subtitle : ""}
                      </span>
                    </span>
                    {destination && <Icon name="chevron-right" size={15} />}
                  </button>
                );
              })}
            {tab === "comments" &&
              work.comments.map((item) => (
                <section key={item.id}>
                  <div className="ps-ui-label flex items-center gap-2">
                    <MoonWindowAvatar
                      name={item.authorName}
                      src={item.authorAvatarUrl ?? null}
                      size={28}
                    />
                    <span className="min-w-0">{item.authorName}</span>
                    <time className="ps-tabular ml-auto shrink-0">
                      {item.createdAt.slice(0, 10)}
                    </time>
                  </div>
                  <p className="ps-marginalia">{item.body}</p>
                </section>
              ))}
          </div>
        </>
      )}
      {panel === "more" && (
        <div className="ps-work-list ps-work-more">
          <h3>阅读显示</h3>
          <DisplayOptions display={display} />
          <h3>内容操作</h3>
          <button type="button" className={control} onClick={onExcerpt}>
            <Icon name="image" size={20} />
            生成书摘图
          </button>
        </div>
      )}
    </WarmDrawer>
  );
}

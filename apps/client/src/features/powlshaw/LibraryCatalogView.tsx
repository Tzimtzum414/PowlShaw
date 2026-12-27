import { Activity, useMemo, useState } from "react";
import { ArictiaButton, Icon, TopProgressThread } from "@/components/primitives";
import type { WorkTarget } from "./libraryHistory";
import { control, Feedback } from "../coreading/CommunityControls";
import type { PowlshawSpaceViewProps } from "./PowlshawSpaceView";
import { LibraryEditionPicker, orderEditions, type LibraryCategory } from "./LibraryEditionPicker";
type CatalogProps = {
  recent: readonly string[];
  onRead: (work: WorkTarget) => void;
  view: PowlshawSpaceViewProps;
  refresh: () => void;
  loading: boolean;
  edition: string | undefined;
  error: string;
  onSelectEdition: (slug: string, commit: () => void) => void;
  onRetryEdition: () => void;
  searchQuery: string;
};

export function LibraryCatalogView({
  visible = true,
  ...props
}: CatalogProps & { visible?: boolean }) {
  return (
    <Activity mode={visible ? "visible" : "hidden"}>
      <LibraryCatalogContent {...props} />
    </Activity>
  );
}

function LibraryCatalogContent({
  error,
  onRetryEdition,
  view,
  refresh,
  loading,
  edition,
  onSelectEdition,
  recent,
  onRead,
  searchQuery,
}: CatalogProps) {
  const { libraryWorks, libraryEditions } = view;
  const busy = loading;
  const hasCatalog = !!(libraryWorks.length || libraryEditions.length);
  const hasPersonal = libraryWorks.some((work) => !work.editionSlug);
  const [requestedCategory, setCategory] = useState<LibraryCategory>("all");
  const [track, setTrack] = useState("");
  const [lastTotal, setLastTotal] = useState<number>();
  const editions = useMemo(() => orderEditions(libraryEditions), [libraryEditions]);
  const selectedEdition = editions.find((ed) => ed.slug === edition);
  const category =
    requestedCategory === "personal"
      ? hasPersonal
        ? "personal"
        : "all"
      : (!selectedEdition || selectedEdition.kind === requestedCategory) &&
          editions.some((ed) => ed.kind === requestedCategory)
        ? requestedCategory
        : "all";
  const active = category === "personal" ? undefined : selectedEdition;
  const editionBySlug = useMemo(() => new Map(editions.map((ed) => [ed.slug, ed])), [editions]);
  const { scopedWorks, total } = useMemo(() => {
    const slugs = new Set(editions.filter((ed) => ed.kind === category).map((ed) => ed.slug));
    const rows =
      category === "all"
        ? libraryWorks
        : category === "personal"
          ? libraryWorks.filter((work) => !work.editionSlug)
          : libraryWorks.filter((work) => slugs.has(work.editionSlug));
    // Filter before deduplication so a work can still appear in each of its editions.
    const scoped = active ? rows.filter((work) => work.editionSlug === active.slug) : rows;
    const scopedWorks = [...new Map(scoped.map((work) => [work.slug, work])).values()];
    // A single-edition response cannot tell us how many distinct works are in the catalog.
    const total =
      category === "personal"
        ? scopedWorks.length
        : edition === ""
          ? scopedWorks.length
          : scoped.length === rows.length
            ? lastTotal
            : new Set(rows.map((work) => work.slug)).size;
    return { scopedWorks, total };
  }, [active, category, edition, editions, libraryWorks, lastTotal]);
  const tracks = useMemo(() => {
    const counts = new Map<string, number>();
    for (const work of scopedWorks) {
      const name = work.trackLabel?.trim();
      if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    return counts;
  }, [scopedWorks]);
  const selectedTrack = tracks.size > 1 && tracks.has(track) ? track : "";
  const search = searchQuery.trim().toLowerCase();
  const works = useMemo(
    () =>
      scopedWorks.filter(
        (work) =>
          (!selectedTrack || work.trackLabel?.trim() === selectedTrack) &&
          (!search ||
            [work.title, work.penName].some((value) => value.toLowerCase().includes(search))),
      ),
    [scopedWorks, selectedTrack, search],
  );
  const recentWorks = recent.flatMap((slug) => works.filter((w) => w.slug === slug));
  function choose(next: LibraryCategory, slug: string) {
    if (busy) return;
    function commit() {
      setCategory(next);
      setTrack("");
      setLastTotal(next === category && slug ? total : undefined);
    }
    // The parent may replace the catalog with a single edition. Reload all
    // works when leaving it, then filter categories and tracks locally.
    if (slug === edition && !error) return commit();
    onSelectEdition(slug, commit);
  }
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <TopProgressThread active={busy} />
      {(editions.length > 0 || hasPersonal || tracks.size > 1) && (
        <div className="flex min-w-0 flex-col">
          {editions.length || hasPersonal ? (
            <LibraryEditionPicker
              editions={editions}
              category={category}
              hasPersonal={hasPersonal}
              current={edition}
              total={total}
              busy={busy}
              onChoose={choose}
            />
          ) : null}
          {tracks.size > 1 && (
            <div
              role="group"
              aria-label="筛选赛道"
              className="ps-filter-fade-x ps-no-scrollbar flex min-w-0 gap-1 overflow-x-auto pr-6"
            >
              {[["", total ?? scopedWorks.length] as const, ...tracks].map(([name, count]) => (
                <button
                  key={name}
                  type="button"
                  aria-pressed={selectedTrack === name}
                  className={
                    "ps-ui-label inline-flex min-h-11 min-w-11 shrink-0 cursor-pointer items-center " +
                    "justify-center gap-1 rounded-none border-0 border-b-2 border-transparent bg-transparent " +
                    "px-2 text-[13px] whitespace-nowrap text-[var(--ink-secondary)] " +
                    "hover:bg-[var(--bg-whisper)] aria-pressed:border-b-[var(--accent-vermilion)] " +
                    "aria-pressed:text-[var(--accent-vermilion-ink)]"
                  }
                  onClick={() => setTrack(name)}
                >
                  {name || "全部赛道"}
                  <span className="ps-tabular ml-1 text-[12px]">{count}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      {recentWorks.length > 0 && !search && (
        <section className="flex min-w-0 items-center gap-3 border-t border-[var(--border-hair)]">
          <h2 className="ps-ui-label m-0 flex shrink-0 items-center gap-1.5 text-[13px] text-[var(--ink-secondary)]">
            <Icon name="history" size={15} />
            最近阅读
          </h2>
          <div className="ps-no-scrollbar flex min-w-0 flex-1 gap-3 overflow-x-auto">
            {recentWorks.map((work) => (
              <button
                type="button"
                key={work.slug}
                className="ps-focus-inset inline-flex min-h-11 max-w-[82%] min-w-11 shrink-0 cursor-pointer items-center gap-1.5 border-0 bg-transparent px-1 text-[14px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
                onClick={() => onRead(work)}
              >
                <span className="truncate">{work.title}</span>
                <Icon name="arrow-right" size={14} className="shrink-0" />
              </button>
            ))}
          </div>
        </section>
      )}
      {error && (
        <div className="flex items-center justify-between gap-3">
          <Feedback error={error} />
          <button type="button" className={control} disabled={busy} onClick={onRetryEdition}>
            重试
          </button>
        </div>
      )}
      {busy && !works.length ? (
        <Feedback>正在加载文库…</Feedback>
      ) : !works.length ? (
        <div className="py-8 text-center">
          <p role="status" className="ps-ui-label mb-4 text-[var(--ink-secondary)]">
            {search ? "没有匹配的作品" : "暂无作品"}
          </p>
          {!hasCatalog ? (
            <ArictiaButton onClick={refresh}>刷新目录</ArictiaButton>
          ) : search ? null : (
            <button type="button" className="ps-action-btn" onClick={() => choose("all", "")}>
              查看全部作品
            </button>
          )}
        </div>
      ) : (
        <section>
          <div className="ps-library-entries">
            {works.map((work, index) => {
              const authorName = work.penName.trim();
              const trackLabel = work.trackLabel?.trim();
              const workKind = !work.editionSlug
                ? "personal"
                : editionBySlug.get(work.editionSlug)?.kind === "contest"
                  ? "contest"
                  : "event";
              const ordinal = work.ordinal || String(index + 1);
              return (
                <button
                  type="button"
                  key={work.id}
                  className="ps-library-entry ps-pressable min-h-11 w-full min-w-11 cursor-pointer"
                  data-entry-kind={workKind}
                  data-track={trackLabel || undefined}
                  onClick={() => onRead(work)}
                >
                  {workKind === "personal" ? (
                    <span
                      className="ps-tabular ps-library-ordinal max-w-[18cqi] min-w-6 text-[14px] [overflow-wrap:anywhere]"
                      aria-hidden="true"
                    >
                      —
                    </span>
                  ) : (
                    <span className="ps-tabular ps-library-ordinal max-w-[18cqi] min-w-6 text-[14px] [overflow-wrap:anywhere]">
                      {workKind === "contest" ? ordinal.padStart(2, "0") : ordinal}
                    </span>
                  )}
                  <span className="ps-library-entry-main">
                    <span className="ps-display-title">{work.title}</span>
                    {workKind === "personal" ? (
                      <span className="ps-library-personal-tag">个人发布</span>
                    ) : trackLabel ? (
                      <span className="ps-library-track [overflow-wrap:anywhere]">
                        {trackLabel}
                      </span>
                    ) : null}
                  </span>
                  {(authorName || work.wordCount > 0) && (
                    <span className="ps-entry-meta ps-ui-label [overflow-wrap:anywhere]">
                      {authorName && <span className="ps-entry-author">{authorName}</span>}
                      {work.wordCount > 0 && (
                        <span className="ps-tabular">
                          {work.wordCount.toLocaleString("zh-CN")} 字
                        </span>
                      )}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}

// 层次：时长与连续天数优先，年度热力图与时段分布次之，单书与完读书墙再次。
// 沿用 --bg-sheet、--ink-primary、--border-hair、--ps-cal-tier1..3，文案清晰直白。
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import { Icon, WarmDrawer } from "@/components/primitives";
import { getClientPort, useBackHandler } from "@/ports/client-port";
import type { ReadingStatsSummary, ShelfBook } from "@/ports/types";
import {
  loadReadingIdleMinutes,
  refreshReadingHabits,
  saveReadingIdleMinutes,
  subscribeReadingHabits,
} from "@/reader/readingTracker";
import { Choices } from "./ProfileShared";
import {
  buildArchive,
  changeScope,
  localCover,
  durationFromSeconds,
  localMonth,
  stepPeriod,
  type ArchivePeriod,
} from "./readingArchive";
import { ArchiveBreakdown, MonthGrid, DayCover, DayBooks } from "./ReadingCalendarCard";

export interface ReadingArchiveSheetProps {
  readonly open: boolean;
  readonly stats: ReadingStatsSummary;
  readonly books: readonly ShelfBook[];
  readonly period: ArchivePeriod;
  readonly onPeriod: (next: ArchivePeriod) => void;
  readonly onOpenBook?: ((book: ShelfBook) => void) | undefined;
  readonly onOpenReport: () => void;
  readonly onClose: () => void;
}

const HOUR_BANDS = [
  { label: "清晨", range: "05–09", hours: [5, 6, 7, 8] },
  { label: "白日", range: "09–18", hours: [9, 10, 11, 12, 13, 14, 15, 16, 17] },
  { label: "晚间", range: "18–23", hours: [18, 19, 20, 21, 22] },
  { label: "深夜", range: "23–05", hours: [23, 0, 1, 2, 3, 4] },
] as const;

const IDLE_OPTIONS = [
  ["3", "3 分钟"],
  ["5", "5 分钟"],
  ["10", "10 分钟"],
  ["0", "不暂停"],
] as const;

interface HeatmapDayItem {
  readonly date: string;
  readonly seconds: number;
  readonly tier: number;
  readonly booksCount: number;
}

const HeatmapCell = memo(function HeatmapCell({
  day,
  selected,
  onSelect,
}: {
  readonly day: HeatmapDayItem;
  readonly selected: boolean;
  readonly onSelect: (date: string) => void;
}) {
  const label = `${day.date} · ${durationFromSeconds(day.seconds)}`;
  return (
    <button
      type="button"
      className="profile-heat-cell"
      data-tier={day.tier}
      aria-pressed={selected}
      aria-label={`${day.date}，阅读 ${durationFromSeconds(day.seconds)}`}
      title={label}
      onClick={() => onSelect(day.date)}
    />
  );
});

const HeatmapGrid = memo(function HeatmapGrid({
  days,
  selectedDate,
  onSelect,
}: {
  readonly days: readonly HeatmapDayItem[];
  readonly selectedDate: string | null;
  readonly onSelect: (date: string) => void;
}) {
  return (
    <div className="profile-heatmap" role="group" aria-label="近一年阅读热力图">
      {days.map((day) => (
        <HeatmapCell
          key={day.date}
          day={day}
          selected={selectedDate === day.date}
          onSelect={onSelect}
        />
      ))}
    </div>
  );
});

export function ReadingArchiveSheet({
  open,
  stats,
  books,
  period,
  onPeriod,
  onOpenBook,
  onOpenReport,
  onClose,
}: ReadingArchiveSheetProps) {
  useBackHandler(open, onClose);
  const heatScroll = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = heatScroll.current;
    if (open && node) node.scrollLeft = node.scrollWidth;
  }, [open]);
  const [selectedWeekDay, setSelectedWeekDay] = useState<string | null>(null);
  const [selectedHeatDay, setSelectedHeatDay] = useState<string | null>(null);
  const handleSelectHeatDay = useCallback((date: string) => {
    setSelectedHeatDay((prev) => (prev === date ? null : date));
  }, []);
  const idleMin = useSyncExternalStore(
    subscribeReadingHabits,
    loadReadingIdleMinutes,
    loadReadingIdleMinutes,
  );
  const [savingIdle, setSavingIdle] = useState(false);
  const [idleError, setIdleError] = useState("");
  useEffect(() => {
    const port = getClientPort().readingHabits;
    if (!open || !port) return;
    let active = true;
    void refreshReadingHabits(port).then(
      () => {
        if (active) setIdleError("");
      },
      () => {
        if (active) setIdleError("读取计时设置失败，请稍后重试。");
      },
    );
    return () => {
      active = false;
    };
  }, [open]);

  const archive = useMemo(() => buildArchive(stats, books, period), [books, period, stats]);
  const bookMap = useMemo(() => new Map(books.map((b) => [b.id, b])), [books]);
  const finishedBooks = useMemo(
    () =>
      books
        .filter((book) => book.isFinished && !book.coReadingTakenDown)
        .sort((a, b) =>
          (b.completedAt ?? b.lastOpenedAt ?? "").localeCompare(
            a.completedAt ?? a.lastOpenedAt ?? "",
          ),
        ),
    [books],
  );

  const bands = useMemo(() => {
    const dist = archive.hourlyDistribution;
    const totals = HOUR_BANDS.map((band) => ({
      ...band,
      seconds: band.hours.reduce<number>((sum, h) => sum + (dist[h] ?? 0), 0),
    }));
    const maxSec = Math.max(1, ...totals.map((item) => item.seconds));
    const totalSec = totals.reduce((sum, item) => sum + item.seconds, 0);
    return { items: totals, maxSec, totalSec };
  }, [archive.hourlyDistribution]);

  const maxWeekSec = useMemo(
    () => Math.max(1, ...archive.weekCells.map((c) => c.seconds)),
    [archive.weekCells],
  );
  const heatDetail = selectedHeatDay
    ? archive.heatmapDays.find((day) => day.date === selectedHeatDay)
    : null;

  const avgDailySeconds =
    archive.activeDays > 0
      ? Math.round(Math.max(0, archive.seconds - archive.undatedRemoteSeconds) / archive.activeDays)
      : 0;

  return (
    <WarmDrawer
      open={open}
      title="阅读档案"
      onClose={onClose}
      maxHeightClass="max-h-[92dvh]"
      headerRight={
        <button type="button" className="profile-link ps-tap-44" onClick={onOpenReport}>
          <Icon name="file-text" size={15} />
          <span>{period.scope === "week" ? "生成月报" : "生成报告"}</span>
        </button>
      }
    >
      <div className="profile-stack pb-4">
        <div className="profile-period">
          <Choices
            label="统计维度"
            options={[
              ["week", "周"],
              ["month", "月"],
              ["year", "年"],
              ["all", "全部"],
            ]}
            value={period.scope}
            onChange={(scope) => onPeriod(changeScope(period, scope))}
          />
          {period.scope === "all" ? (
            <button type="button" className="profile-link" onClick={() => onPeriod(localMonth())}>
              返回本月
            </button>
          ) : (
            <div className="flex items-center">
              <button
                type="button"
                className="profile-icon"
                aria-label="上一时段"
                onClick={() => onPeriod(stepPeriod(period, -1))}
              >
                <Icon name="chevron-left" size={15} />
              </button>
              <button
                type="button"
                className="profile-current"
                title="返回当前时段"
                onClick={() => onPeriod({ ...localMonth(), scope: period.scope })}
              >
                {archive.title}
              </button>
              <button
                type="button"
                className="profile-icon"
                aria-label="下一时段"
                onClick={() => onPeriod(stepPeriod(period, 1))}
              >
                <Icon name="chevron-right" size={15} />
              </button>
            </div>
          )}
        </div>

        {/* 核心指标：总时长、连续天数、日均与书数 */}
        <dl className="profile-metrics border-y border-[var(--border-hair)]">
          <div className="profile-metric-hero">
            <dt>{archive.title}阅读时长</dt>
            <dd className="ps-tabular">{durationFromSeconds(archive.seconds)}</dd>
          </div>
          <div>
            <dt>连续阅读</dt>
            <dd className="ps-tabular">
              {archive.streakDays}
              <small>天</small>
            </dd>
          </div>
          <div>
            <dt>有效日均</dt>
            <dd className="ps-tabular">{durationFromSeconds(avgDailySeconds)}</dd>
          </div>
          <div>
            <dt>读过书目</dt>
            <dd className="ps-tabular">
              {archive.ranking.length}
              <small>本</small>
            </dd>
          </div>
        </dl>

        {archive.undatedRemoteSeconds > 0 && (
          <p className="profile-hint m-0">
            另含共读远端无日期历史 {durationFromSeconds(archive.undatedRemoteSeconds)}
            （不计入具体某天日历）。
          </p>
        )}

        {period.scope === "month" && (
          <MonthGrid key={archive.key} archive={archive} stats={stats} books={books} />
        )}
        {/* 周趋势条 */}
        {period.scope === "week" && (
          <section className="profile-archive-block">
            <h3 className="ps-display-title text-[15px]">每日阅读</h3>
            <div className="profile-week-bars" role="group" aria-label="每日阅读时长">
              {archive.weekCells.map((cell) => {
                const heightPct =
                  cell.seconds > 0
                    ? Math.max(12, Math.round((cell.seconds / maxWeekSec) * 100))
                    : 4;
                return (
                  <button
                    type="button"
                    key={cell.date}
                    className="profile-week-col"
                    aria-pressed={selectedWeekDay === cell.date}
                    aria-label={`${cell.date}，阅读 ${durationFromSeconds(cell.seconds)}`}
                    onClick={() =>
                      setSelectedWeekDay(selectedWeekDay === cell.date ? null : cell.date)
                    }
                  >
                    <span className="profile-hint ps-tabular text-[12px]">
                      {cell.seconds > 0
                        ? cell.seconds < 60
                          ? `${cell.seconds}秒`
                          : cell.minutes >= 60
                            ? `${Math.floor(cell.minutes / 60)}时`
                            : `${cell.minutes}分`
                        : ""}
                    </span>
                    <span className="profile-week-track">
                      <span
                        className="profile-week-fill"
                        data-tier={cell.tier}
                        style={{ height: `${heightPct}%` }}
                      />
                    </span>
                    <span className="profile-hint text-[12px]">周{cell.weekday}</span>
                  </button>
                );
              })}
            </div>
            {archive.weekCells
              .filter((cell) => cell.date === selectedWeekDay)
              .map((cell) => (
                <div className="profile-day-detail" key={cell.date}>
                  <p role="status">
                    {cell.date} · {durationFromSeconds(cell.seconds)}
                  </p>
                  <DayBooks stats={stats} books={books} date={cell.date} />
                </div>
              ))}
          </section>
        )}

        {(period.scope === "year" || period.scope === "all") && (
          <section className="profile-archive-block">
            <h3 className="ps-display-title text-[15px]">
              {period.scope === "year" ? "各月汇总" : "历年汇总"}
            </h3>
            <ArchiveBreakdown archive={archive} onPeriod={onPeriod} />
          </section>
        )}

        {/* 近一年墨印热力图（364天 = 52周×7天） */}
        <section className="profile-archive-block">
          <div className="flex items-baseline justify-between gap-2">
            <h3 className="ps-display-title text-[15px]">近一年阅读印记</h3>
            <span className="profile-hint ps-tabular">最长连续 {archive.longestStreakDays} 天</span>
          </div>
          <div className="profile-heatmap-scroll" ref={heatScroll}>
            <HeatmapGrid
              days={archive.heatmapDays}
              selectedDate={selectedHeatDay}
              onSelect={handleSelectHeatDay}
            />
          </div>
          {heatDetail && (
            <DayBooks key={heatDetail.date} date={heatDetail.date} stats={stats} books={books} />
          )}
          {heatDetail && (
            <p className="profile-hint m-0 ps-tabular" role="status">
              {heatDetail.date} · 阅读 {durationFromSeconds(heatDetail.seconds)}
              {heatDetail.booksCount > 0 ? ` · ${heatDetail.booksCount} 本` : ""}
            </p>
          )}
        </section>

        {/* 阅读时段分布 */}
        {bands.totalSec > 0 && (
          <section className="profile-archive-block">
            <h3 className="ps-display-title text-[15px]">常读时段（全部记录）</h3>
            <div className="profile-bands">
              {bands.items.map((band) => {
                const pct = Math.round((band.seconds / bands.maxSec) * 100);
                return (
                  <div key={band.label} className="profile-band-row">
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="text-[13px] font-medium text-[var(--ink-primary)]">
                        {band.label}
                        <span className="profile-hint ml-1.5">{band.range}</span>
                      </span>
                      <span className="profile-hint ps-tabular">
                        {durationFromSeconds(band.seconds)}
                      </span>
                    </div>
                    <div className="profile-band-track">
                      <span
                        className="profile-band-fill"
                        style={{ width: band.seconds > 0 ? `${Math.max(4, pct)}%` : "0%" }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {/* 单书时长与读速排行 */}
        <section className="profile-archive-block">
          <h3 className="ps-display-title text-[15px]">书目时长</h3>
          {archive.ranking.length === 0 ? (
            <p className="profile-hint m-0">这段时间还没有阅读记录。</p>
          ) : (
            <ol className="m-0 flex list-none flex-col divide-y divide-[var(--border-hair)] p-0">
              {archive.ranking.slice(0, 12).map((item) => {
                const shelfBook = bookMap.get(item.id);
                return (
                  <li
                    key={item.id}
                    className="profile-rank-row flex items-center justify-between gap-2 py-2.5"
                  >
                    {item.coverUrl && <DayCover src={item.coverUrl} />}
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[14px] font-medium text-[var(--ink-primary)]">
                        {item.title}
                      </div>
                      <div className="profile-hint ps-tabular">
                        {item.days} 天
                        {item.charsPerMinute ? ` · 约 ${item.charsPerMinute} 字/分` : ""}
                        {item.isFinished ? " · 已读完" : ""}
                      </div>
                    </div>
                    <span className="profile-hint ps-tabular shrink-0 text-[var(--ink-primary)]">
                      {item.seconds > 0 ? durationFromSeconds(item.seconds) : `${item.days} 天`}
                    </span>
                    {shelfBook && !shelfBook.coReadingTakenDown && onOpenBook && (
                      <button
                        type="button"
                        className="profile-link ps-tap-44 shrink-0"
                        onClick={() => {
                          onClose();
                          onOpenBook(shelfBook);
                        }}
                      >
                        打开
                      </button>
                    )}
                  </li>
                );
              })}
            </ol>
          )}
        </section>

        {/* 完读书墙 */}
        {finishedBooks.length > 0 && (
          <section className="profile-archive-block">
            <div className="flex items-baseline justify-between gap-2">
              <h3 className="ps-display-title text-[15px]">已读完</h3>
              <span className="profile-hint ps-tabular">{finishedBooks.length} 本</span>
            </div>
            <div className="profile-finished-wall">
              {finishedBooks.slice(0, 18).map((book) => (
                <button
                  key={book.id}
                  type="button"
                  disabled={!onOpenBook}
                  className="profile-finished-item"
                  onClick={() => {
                    onClose();
                    onOpenBook?.(book);
                  }}
                >
                  {localCover(book.coverUrl, true) ? (
                    <img src={localCover(book.coverUrl, true)} alt="" loading="lazy" />
                  ) : (
                    <span className="profile-finished-fallback">{book.title.slice(0, 8)}</span>
                  )}
                  <span className="profile-finished-title">{book.title}</span>
                </button>
              ))}
            </div>
          </section>
        )}

        {/* 静止自动暂停设置 */}
        <section className="profile-archive-block">
          <h3 className="ps-display-title text-[15px]">阅读计时静止暂停</h3>
          <p className="profile-hint m-0">
            停留页面且未翻页或滑动超过设定时长后，自动暂停累计阅读时长。
          </p>
          <Choices<string>
            label="阅读计时静止暂停"
            options={
              IDLE_OPTIONS.some(([key]) => Number(key) === idleMin)
                ? IDLE_OPTIONS
                : [...IDLE_OPTIONS, [String(idleMin), `${idleMin} 分钟`]]
            }
            value={String(idleMin)}
            disabled={savingIdle}
            onChange={(value) => {
              setIdleError("");
              setSavingIdle(true);
              void saveReadingIdleMinutes(Number(value), getClientPort().readingHabits)
                .catch(() => setIdleError("保存计时设置失败，请重试。"))
                .finally(() => setSavingIdle(false));
            }}
          />
          {idleError && <p role="alert">{idleError}</p>}
        </section>
      </div>
    </WarmDrawer>
  );
}

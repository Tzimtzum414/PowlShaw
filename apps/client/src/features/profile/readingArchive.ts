import type { ReadingStatsSummary, ShelfBook } from "@/ports/types";

export type Period = "week" | "month" | "year" | "all";
export interface ArchivePeriod {
  scope: Period;
  year: number;
  month: number;
  /** ISO date YYYY-MM-DD of Monday starting the week (used when scope === "week"). */
  weekStart?: string;
}

export const twoDigits = (n: number) => String(n).padStart(2, "0");

export function localDateIso(date = new Date()): string {
  return `${date.getFullYear()}-${twoDigits(date.getMonth() + 1)}-${twoDigits(date.getDate())}`;
}

export function startOfLocalWeek(now = new Date()): Date {
  const copy = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const weekday = (copy.getDay() + 6) % 7;
  copy.setDate(copy.getDate() - weekday);
  return copy;
}

export function localMonth(now = new Date()): ArchivePeriod {
  return {
    scope: "month",
    year: now.getFullYear(),
    month: now.getMonth() + 1,
    weekStart: localDateIso(startOfLocalWeek(now)),
  };
}

export function changeScope(period: ArchivePeriod, scope: Period, now = new Date()): ArchivePeriod {
  if (scope !== "week") return { ...period, scope };
  const current = localMonth(now);
  if (
    period.scope === "all" ||
    (period.year === current.year && (period.scope === "year" || period.month === current.month))
  )
    return { ...current, scope };
  const anchor = new Date(period.year, period.month - 1, 1);
  return { ...localMonth(anchor), scope };
}

export function stepPeriod(period: ArchivePeriod, step: number): ArchivePeriod {
  if (period.scope === "all") return period;
  if (period.scope === "week") {
    const base = period.weekStart
      ? new Date(`${period.weekStart}T00:00:00`)
      : startOfLocalWeek(new Date(period.year, period.month - 1, 1));
    base.setDate(base.getDate() + step * 7);
    if (base.getFullYear() < 1000 || base.getFullYear() > 9999) return period;
    return {
      scope: "week",
      year: base.getFullYear(),
      month: base.getMonth() + 1,
      weekStart: localDateIso(base),
    };
  }
  if (period.scope === "year")
    return { ...period, year: Math.min(9999, Math.max(1000, period.year + step)) };
  const date = new Date(period.year, period.month - 1 + step, 1);
  return date.getFullYear() < 1000 || date.getFullYear() > 9999 ? period : localMonth(date);
}

export function periodKey({ scope, year, month, weekStart }: ArchivePeriod) {
  if (scope === "all") return "";
  if (scope === "week") return weekStart ?? localDateIso(startOfLocalWeek());
  return scope === "year" ? String(year) : `${year}-${twoDigits(month)}`;
}

export function periodTitle({ scope, year, month, weekStart }: ArchivePeriod) {
  if (scope === "all") return "全部阅读记录";
  if (scope === "year") return `${year} 年`;
  if (scope === "week") {
    const start = weekStart
      ? new Date(`${weekStart}T00:00:00`)
      : startOfLocalWeek(new Date(year, month - 1, 1));
    const end = new Date(start);
    end.setDate(end.getDate() + 6);
    return `${start.getFullYear()} 年 ${start.getMonth() + 1} 月 ${start.getDate()} 日 – ${end.getMonth() + 1} 月 ${end.getDate()} 日`;
  }
  return `${year} 年 ${month} 月`;
}

export function duration(minutes: number) {
  if (minutes < 60) return `${minutes} 分钟`;
  return `${Math.floor(minutes / 60)} 小时${minutes % 60 ? ` ${minutes % 60} 分钟` : ""}`;
}

export function durationFromSeconds(seconds: number): string {
  const safe = Math.max(0, Math.round(seconds));
  if (safe === 0) return "0 分钟";
  if (safe < 60) return `${safe} 秒`;
  const mins = Math.floor(safe / 60);
  if (mins < 60) return `${mins} 分钟`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours} 小时 ${remMins} 分钟` : `${hours} 小时`;
}

export const sealTier = (seconds: number) =>
  seconds >= 3600 ? 3 : seconds >= 1200 ? 2 : seconds > 0 ? 1 : 0;

interface GroupedDay {
  seconds: number;
  books: Set<string>;
  bookSeconds: Map<string, number>;
}

function daySecondsOf(day: ReadingStatsSummary["days"][number]): number {
  if (typeof day.seconds === "number" && Number.isFinite(day.seconds) && day.seconds >= 0) {
    return Math.round(day.seconds);
  }
  return Math.max(0, Math.round(day.minutes * 60));
}

function groupAllDays(stats: ReadingStatsSummary): Map<string, GroupedDay> {
  const byDate = new Map<string, GroupedDay>();
  for (const day of stats.days) {
    const entry = byDate.get(day.date) ?? {
      seconds: 0,
      books: new Set<string>(),
      bookSeconds: new Map<string, number>(),
    };
    entry.seconds += daySecondsOf(day);
    for (const book of day.booksRead) if (book) entry.books.add(book);
    if (day.bookSeconds) {
      for (const [bookId, secs] of Object.entries(day.bookSeconds)) {
        if (bookId && secs > 0) {
          entry.books.add(bookId);
          entry.bookSeconds.set(bookId, (entry.bookSeconds.get(bookId) ?? 0) + Math.round(secs));
        }
      }
    }
    byDate.set(day.date, entry);
  }
  return byDate;
}

function inPeriod(date: string, period: ArchivePeriod): boolean {
  if (period.scope === "all") return true;
  if (period.scope === "year") return date.startsWith(`${period.year}-`);
  if (period.scope === "month")
    return date.startsWith(`${period.year}-${twoDigits(period.month)}-`);
  const start = period.weekStart ?? localDateIso(startOfLocalWeek());
  const endDate = new Date(`${start}T00:00:00`);
  endDate.setDate(endDate.getDate() + 6);
  const end = localDateIso(endDate);
  return date >= start && date <= end;
}

function plainTitle(value: string) {
  return /^(?:[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}|[a-f0-9]{32,}|[0-9A-HJKMNP-TV-Z]{26})$/i.test(
    value,
  )
    ? "未命名书籍"
    : value;
}

export function localCover(url: ShelfBook["coverUrl"], native: boolean) {
  if (!url) return undefined;
  if (/^(?:blob:|data:image\/(?:png|jpe?g|webp|gif|avif);base64,)/i.test(url)) return url;
  const localPath =
    /^(?:http:\/\/psreader\.localhost|psreader:\/\/localhost)\/v3\/[a-f0-9]{32}\/cover$/;
  return native && localPath.test(url) ? url : undefined;
}

export function computeStreaks(byDate: ReadonlyMap<string, GroupedDay>, now = new Date()) {
  const activeDates = Array.from(byDate.entries())
    .filter(([, day]) => day.seconds > 0)
    .map(([date]) => date)
    .sort();
  if (activeDates.length === 0) return { current: 0, longest: 0 };

  let longest = 1;
  let run = 1;
  const toEpochDay = (iso: string) => {
    const d = new Date(`${iso}T00:00:00Z`);
    return Math.round(d.getTime() / 86_400_000);
  };
  for (let i = 1; i < activeDates.length; i++) {
    if (toEpochDay(activeDates[i]!) - toEpochDay(activeDates[i - 1]!) === 1) {
      run += 1;
      if (run > longest) longest = run;
    } else {
      run = 1;
    }
  }

  const today = localDateIso(now);
  const yesterdayDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const yesterday = localDateIso(yesterdayDate);
  const last = activeDates[activeDates.length - 1]!;
  let current = 0;
  if (last === today || last === yesterday) {
    current = 1;
    for (let i = activeDates.length - 2; i >= 0; i--) {
      if (toEpochDay(activeDates[i + 1]!) - toEpochDay(activeDates[i]!) === 1) {
        current += 1;
      } else {
        break;
      }
    }
  }
  return { current, longest };
}

export interface DayBookEntry {
  readonly key: string;
  readonly title: string;
  readonly author?: string | undefined;
  readonly coverUrl?: string | undefined;
  readonly isFinished?: boolean | undefined;
  readonly seconds?: number | undefined;
}

export function booksForDay(
  stats: ReadingStatsSummary,
  books: readonly ShelfBook[],
  date: string,
  source: "id" | "title",
): DayBookEntry[] {
  const entry = groupAllDays(stats).get(date);
  const refs = entry?.books;
  if (!refs?.size) return [];

  const matches = new Map<string, ShelfBook | null>();
  for (const book of books) {
    const key = book[source];
    if (refs.has(key)) matches.set(key, matches.has(key) ? null : book);
  }
  return Array.from(refs, (key): DayBookEntry => {
    const book = matches.get(key);
    const archived =
      source === "id" ? stats.bookStats?.find((item) => item.bookId === key) : undefined;
    const fallback = source === "title" ? plainTitle(key.trim()) : archived?.title;
    const title = book?.title.trim() || fallback || "未命名书籍";
    const canInferDuration = refs.size === 1 && (book || archived) && !book?.coReadingTakenDown;
    const seconds = entry?.bookSeconds.get(key) ?? (canInferDuration ? (entry?.seconds ?? 0) : 0);
    const withSeconds = seconds > 0 ? { seconds } : {};
    if (book?.coReadingTakenDown || (!book && !archived)) return { key, title, ...withSeconds };
    return {
      key,
      title,
      author: book?.author.trim() || archived?.author,
      coverUrl: localCover(book?.coverUrl ?? archived?.coverUrl, source === "id"),
      isFinished: book?.isFinished ?? archived?.isFinished,
      ...withSeconds,
    };
  }).sort((a, b) => (b.seconds ?? 0) - (a.seconds ?? 0) || a.title.localeCompare(b.title, "zh-CN"));
}

export function buildArchive(
  stats: ReadingStatsSummary,
  books: readonly ShelfBook[],
  period: ArchivePeriod,
) {
  const { scope, year, month } = period;
  const key = periodKey(period);
  const bookById = new Map(books.map((b) => [b.id, b]));
  const allDays = groupAllDays(stats);

  const bookStatsMap = new Map((stats.bookStats ?? []).map((item) => [item.bookId, item]));

  const titleOf = (id: string) =>
    bookById.get(id)?.title || bookStatsMap.get(id)?.title || plainTitle(id);
  const bookAgg = new Map<string, { days: number; seconds: number }>();
  const byYear = new Map<number, { seconds: number; minutes: number; days: number }>();
  const months = Array.from({ length: 12 }, (_, i) => ({
    number: i + 1,
    seconds: 0,
    minutes: 0,
    days: 0,
  }));

  let periodSeconds = 0;
  let activeDays = 0;
  for (const [date, day] of allDays) {
    if (day.seconds <= 0 || !inPeriod(date, period)) continue;
    periodSeconds += day.seconds;
    activeDays++;
    const yearNumber = Number(date.slice(0, 4));
    const y = byYear.get(yearNumber) ?? { seconds: 0, minutes: 0, days: 0 };
    y.seconds += day.seconds;
    y.minutes = Math.floor(y.seconds / 60);
    y.days++;
    byYear.set(yearNumber, y);
    const m = months[Number(date.slice(5, 7)) - 1];
    if (m) {
      m.seconds += day.seconds;
      m.minutes = Math.floor(m.seconds / 60);
      m.days++;
    }
    for (const bookId of day.books) {
      const current = bookAgg.get(bookId) ?? { days: 0, seconds: 0 };
      current.days += 1;
      current.seconds += day.bookSeconds.get(bookId) ?? (day.books.size === 1 ? day.seconds : 0);
      bookAgg.set(bookId, current);
    }
  }

  const ranking = Array.from(bookAgg, ([id, agg]) => {
    const serverStat = bookStatsMap.get(id);
    const shelfBook = bookById.get(id);
    return {
      id,
      title: titleOf(id),
      author: shelfBook?.author.trim() || serverStat?.author || "",
      days: agg.days,
      seconds: agg.seconds || (scope === "all" ? (serverStat?.totalSeconds ?? 0) : 0),
      coverUrl: shelfBook?.coReadingTakenDown
        ? undefined
        : localCover(shelfBook?.coverUrl ?? serverStat?.coverUrl, true),
      charsPerMinute: serverStat?.charsPerMinute ? Math.round(serverStat.charsPerMinute) : null,
      isFinished: shelfBook?.isFinished ?? serverStat?.isFinished ?? false,
    };
  }).sort(
    (a, b) => b.seconds - a.seconds || b.days - a.days || a.title.localeCompare(b.title, "zh-CN"),
  );

  const firstWeekday = (new Date(year, month - 1, 1).getDay() + 6) % 7;
  const cells =
    scope === "month"
      ? Array.from({ length: new Date(year, month, 0).getDate() }, (_, index) => {
          const day = index + 1;
          const date = `${year}-${twoDigits(month)}-${twoDigits(day)}`;
          const entry = allDays.get(date);
          const seconds = entry?.seconds ?? 0;
          return {
            day,
            date,
            seconds,
            minutes: Math.floor(seconds / 60),
            tier: sealTier(seconds),
            books: entry ? Array.from(entry.books, titleOf) : [],
          };
        })
      : [];

  const weekCells =
    scope === "week"
      ? Array.from({ length: 7 }, (_, index) => {
          const start = new Date(
            `${period.weekStart ?? localDateIso(startOfLocalWeek())}T00:00:00`,
          );
          start.setDate(start.getDate() + index);
          const date = localDateIso(start);
          const entry = allDays.get(date);
          const seconds = entry?.seconds ?? 0;
          return {
            weekday: ["一", "二", "三", "四", "五", "六", "日"][index]!,
            day: start.getDate(),
            date,
            seconds,
            minutes: Math.floor(seconds / 60),
            tier: sealTier(seconds),
            books: entry ? Array.from(entry.books, titleOf) : [],
          };
        })
      : [];

  // 364-day trailing heatmap for the full Reading Archive workspace
  const today = new Date();
  const heatmapDays = Array.from({ length: 364 }, (_, idx) => {
    const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (363 - idx));
    const date = localDateIso(d);
    const entry = allDays.get(date);
    const seconds = entry?.seconds ?? 0;
    return { date, seconds, tier: sealTier(seconds), booksCount: entry?.books.size ?? 0 };
  });

  const years = Array.from(byYear, ([number, entry]) => ({ number, ...entry })).sort(
    (a, b) => b.number - a.number,
  );
  const streaks = computeStreaks(allDays, today);
  const todayEntry = allDays.get(localDateIso(today));
  const todaySeconds = stats.todaySeconds ?? todayEntry?.seconds ?? 0;
  const totalSeconds =
    scope === "all"
      ? (stats.totalSeconds ?? Math.max(periodSeconds, stats.totalMinutes * 60))
      : periodSeconds;

  return {
    key,
    period,
    title: periodTitle(period),
    seconds: totalSeconds,
    minutes: Math.floor(totalSeconds / 60),
    todaySeconds,
    activeDays,
    streakDays: stats.streakDays ?? streaks.current,
    longestStreakDays: stats.longestStreakDays ?? streaks.longest,
    undatedRemoteSeconds: scope === "all" ? (stats.undatedRemoteSeconds ?? 0) : 0,
    hourlyDistribution: stats.hourlyDistribution ?? Array.from({ length: 24 }, () => 0),
    ranking,
    firstWeekday,
    cells,
    weekCells,
    heatmapDays,
    months,
    years,
  };
}

export type ReadingArchive = ReturnType<typeof buildArchive>;

import type { ReadingBookRow, ReadingEssayRow } from "../entities/reading";
import type { ReadingDownloadChapterV3 } from "../mobile/v3/reading.ts";

export * from "./reading-projection.ts";

/** Shared by authorized views and downloads. Legacy chapters may omit semantics and status. */
export type ReadingChapterSnapshotDto = Readonly<
  Pick<ReadingDownloadChapterV3, "chapterIndex" | "semantics" | "semanticsStatus">
>;

/** A readable snapshot can still need a rebuild to recover a missing note. */
export interface ReadingRebuildStateDto {
  readonly status: "pending_rebuild" | "source_required" | "newer_version" | "unavailable";
  readonly contentRevision: number;
  readonly message: string;
  readonly canRequest: boolean;
}

export interface ReadingScheduleWeekDto {
  weekNumber: number;
  label: string;
  targetChapterIndex: number;
  dueAt?: string;
}

export interface ReadingBookSummaryDto {
  readonly sourceFormat?: "EPUB" | "FIXED_EPUB" | "TXT" | "MD" | "CBZ" | "ZIP" | "MOBI" | "AZW3";
  readonly presentation?: "prose" | "comic" | "fixed";
}
export interface PublicReadingBookDto extends ReadingBookSummaryDto {
  slug: string;
  title: string;
  bookAuthor: string;
  introMarkdown: string;
  scheduleWeeks: ReadingScheduleWeekDto[];
  status: Exclude<ReadingBookRow["status"], "taken_down">;
}

function readScheduleWeeks(json: string): ReadingScheduleWeekDto[] {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(value)) return [];

  const weeks: ReadingScheduleWeekDto[] = [];
  for (const week of value as unknown[]) {
    if (typeof week !== "object" || week === null) continue;
    const { weekNumber, label, targetChapterIndex, dueAt } = week as Record<string, unknown>;
    if (
      typeof weekNumber !== "number" ||
      !Number.isInteger(weekNumber) ||
      weekNumber < 1 ||
      typeof label !== "string" ||
      typeof targetChapterIndex !== "number" ||
      !Number.isInteger(targetChapterIndex) ||
      targetChapterIndex < 1
    ) {
      continue;
    }
    const dto: ReadingScheduleWeekDto = { weekNumber, label, targetChapterIndex };
    if (typeof dueAt === "string") dto.dueAt = dueAt;
    weeks.push(dto);
  }
  return weeks;
}

export function toPublicReadingBookDto(row: ReadingBookRow): PublicReadingBookDto | null {
  if (row.status === "taken_down") return null;
  return {
    slug: row.slug,
    title: row.title,
    bookAuthor: row.book_author,
    introMarkdown: row.intro_markdown,
    scheduleWeeks: readScheduleWeeks(row.schedule_weeks_json),
    status: row.status,
  };
}

export interface PublicReadingEssayDto {
  title: string;
  contentHtml: string | null;
  hasSpoilerWarning: boolean;
  maxSpoilerChapterIndex: number | null;
  likesCount: number;
}

/** D93 keeps the author warning as metadata without hiding public essay text. */
export function toPublicReadingEssayDto(
  row: ReadingEssayRow,
  book: Pick<ReadingBookRow, "id" | "status">,
): PublicReadingEssayDto | null {
  if (row.book_id !== book.id || book.status === "taken_down" || row.visibility !== "public") {
    return null;
  }

  const hasSpoilerWarning = row.has_spoiler_warning === 1;
  return {
    title: row.title,
    contentHtml: row.content_html,
    hasSpoilerWarning,
    maxSpoilerChapterIndex: row.max_spoiler_chapter_index,
    likesCount: row.likes_count,
  };
}

import {
  projectReadingChapter,
  READING_SEMANTICS_VERSION,
  type ReadingChapterRow,
  type ReadingChapterSemanticsDto,
} from "@powlshaw/contracts";

import type { LibsqlClient } from "../db/index.ts";
import {
  publishedSemantics,
  readingGenerationSql,
  readingChapterSnapshotSql,
  readingSnapshotVersions,
  readReadingChapterSnapshot,
} from "./chapter-snapshots/index.ts";
import { readingBodySql } from "./permissions.ts";

// Only legacy whole-book assets are candidates. Chapter images and unfinished
// uploads must never be offered as originals to a reader.
export const readingOriginalSql = `a.owner_type='reading_book' AND a.owner_id=b.id
  AND a.status='active' AND a.scope='published' AND a.chapter_index IS NULL
  AND a.mime_type IN ('application/epub+zip','text/plain','text/markdown',
    'application/vnd.comicbook+zip','application/zip','application/x-mobipocket-ebook',
    'application/vnd.amazon.ebook')`;

export const sourceRequiredMessage =
  "缺少原书文件，暂时无法重新解析。已保留原内容和笔记，请联系共读管理员补充原书。";
const hints = {
  pending_rebuild: "本章排版或注释需要重新解析。已保留原内容和笔记，可以继续阅读。",
  source_required: sourceRequiredMessage,
  newer_version: "本章使用了新版数据。已保留原内容和笔记，请更新后再试。",
  unavailable: "本章已从当前版本移除，仍保留历史批注。",
};

export type ChapterSemantics = (
  | { readonly semanticsStatus: "ready"; readonly semantics: ReadingChapterSemanticsDto }
  | { readonly semanticsStatus: "pending_rebuild"; readonly semantics?: never }
) & {
  readonly rebuildState?: {
    readonly status: keyof typeof hints;
    readonly message: string;
    readonly contentRevision: number;
  };
};

// A valid snapshot can still have a missing original note. Use the same
// definition of "missing" as the reading room, including unlinked endnotes.
export function inspectChapterSnapshot(raw: unknown, chapterIndex: number, html: string) {
  const { snapshot } = readReadingChapterSnapshot(raw, chapterIndex, html);
  if (snapshot) {
    const { semantics } = snapshot;
    const missing = projectReadingChapter({ chapterIndex, semantics })?.originalNotes.some(
      (note) => note.status === "missing",
    );
    return { snapshot, newer: false, needsRebuild: !!missing };
  }
  let newer = false;
  if (typeof raw === "string") {
    try {
      const value = JSON.parse(raw);
      newer =
        value?.semantics?.version > READING_SEMANTICS_VERSION ||
        Object.entries(readingSnapshotVersions).some(
          ([key, target]) => value?.[key] > target || value?.semantics?.[key] > target,
        );
    } catch {
      // Corrupt metadata is repairable, but never suitable for projection.
    }
  }
  return { snapshot: null, newer, needsRebuild: !newer && !!html.trim() };
}

/** Return null on access loss. A missing snapshot still permits reading the legacy body. */
export async function loadChapterSemantics(
  client: Pick<LibsqlClient, "execute">,
  actorId: string,
  chapter: ReadingChapterRow,
): Promise<ChapterSemantics | null> {
  const result = await client.execute({
    sql: `SELECT ${readingChapterSnapshotSql} AS snapshot_json, ${readingGenerationSql} AS generation, b.content_revision,
                 EXISTS (SELECT 1 FROM media_assets a WHERE ${readingOriginalSql}) AS has_source
            FROM reading_chapters c
            JOIN reading_books b ON b.id = c.book_id
            JOIN users viewer ON viewer.id = ?
            LEFT JOIN reading_enrollments enr ON enr.book_id = b.id AND enr.user_id = viewer.id
           WHERE c.id = ? AND c.book_id = ? AND c.chapter_index = ? AND ${readingBodySql()}
           LIMIT 1`,
    args: [actorId, chapter.id, chapter.book_id, chapter.chapter_index],
  });
  const row = result.rows[0];
  if (!row) return null;

  const { snapshot, newer, needsRebuild } = inspectChapterSnapshot(
    row["snapshot_json"],
    chapter.chapter_index,
    chapter.sanitized_html,
  );
  const projection: ChapterSemantics = snapshot
    ? {
        semanticsStatus: "ready",
        semantics: publishedSemantics(snapshot.semantics, row["generation"]),
      }
    : { semanticsStatus: "pending_rebuild" };
  if (snapshot && !needsRebuild) return projection;

  const status = !chapter.sanitized_html.trim()
    ? "unavailable"
    : newer
      ? "newer_version"
      : Number(row["has_source"])
        ? "pending_rebuild"
        : "source_required";
  return {
    ...projection,
    rebuildState: {
      status,
      message: hints[status],
      contentRevision: Number(row["content_revision"]),
    },
  };
}

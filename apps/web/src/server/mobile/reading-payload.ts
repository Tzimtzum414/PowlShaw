import {
  readingBookOutput,
  type MobileErrorCodeV3,
  type MobileV3Request,
  type ReadingChapterSemanticsV3,
  type ReadingDownloadChapterV3,
} from "@powlshaw/contracts";
import { unstable_rethrow } from "next/navigation";
import { getLiveDevice } from "../auth/session-store";
import { getDatabase } from "../db";
import { WITHDRAWN_BUBBLE_PLACEHOLDER } from "../reading/bubbles";
import {
  readReadingChapterSnapshot,
  publishedSemantics,
  readingGenerationSql,
  readingChapterSnapshotSql,
} from "../reading/chapter-snapshots";
import { parseReadingBookMeta } from "../reading/meta";
import { readingBodySql } from "../reading/permissions";

type Download = Extract<MobileV3Request<"POST reading/book">, { kind: "chapter" | "bundle" }>;
type Row = Record<string, unknown>;

const headers = {
  "Cache-Control": "private, no-store",
  Vary: "Authorization, Cookie, Accept-Encoding",
  "Content-Type": "application/json; charset=utf-8",
  "X-Content-Type-Options": "nosniff",
};

function failure(code: MobileErrorCodeV3, status: number, currentRevision?: number) {
  const details = currentRevision === undefined ? undefined : { currentRevision };
  return Response.json(
    { version: "v3", ok: false, error: { code, message: code, retryable: status >= 500, details } },
    { status, headers },
  );
}

function success(data: unknown) {
  return Response.json(
    { version: "v3", ok: true, data: readingBookOutput.parse(data) },
    { headers },
  );
}

// Preserve chapterBody's first-use order. The native cache indexes assets by
// mediaRefs, whereas the same image can have several distinct semantic roles.
function mobileBody(html: string, bookRef: string, bookSlug: string) {
  const refs = new Set<string>();
  const sanitizedHtml = html.replace(
    /\/api\/private\/media\/books\/([^/\s"']+)\/([^?"'\s<>]+)/g,
    (_path, id: string, file: string) => {
      try {
        if (decodeURIComponent(id) !== bookRef) return "";
        const ref = decodeURIComponent(file);
        if (!ref || ref.trim() !== ref || ref.length > 256 || /[\\/]/u.test(ref)) return "";
        refs.add(ref);
        return `/api/mobile/reading/media?bookSlug=${encodeURIComponent(bookSlug)}&amp;mediaRef=${encodeURIComponent(ref)}`;
      } catch {
        return "";
      }
    },
  );
  return { sanitizedHtml, mediaRefs: [...refs] };
}

function projectSemantics(
  raw: unknown,
  html: string,
  chapter: ReadingDownloadChapterV3,
): ReadingChapterSemanticsV3 | undefined {
  if (!html.trim()) return;
  const { snapshot } = readReadingChapterSnapshot(raw, chapter.chapterIndex, html);
  if (!snapshot) return;
  // The snapshot reader checks the parser versions, chapter number and digest
  // of the stored HTML. Only references retained by the mobile rewrite are usable.
  const media = new Set(chapter.mediaRefs);
  if (snapshot.semantics.imageOccurrences.some((image) => !media.has(image.mediaRef))) return;
  return snapshot.semantics;
}

function projectChapter(row: Row, bookRef: string, bookSlug: string): ReadingDownloadChapterV3 {
  const html = String(row["sanitized_html"]);
  const chapter: ReadingDownloadChapterV3 = {
    chapterIndex: Number(row["chapter_index"]),
    title: String(row["title"]),
    wordCount: Number(row["word_count"]),
    ...mobileBody(html, bookRef, bookSlug),
  };
  // No snapshot is the legacy signal. An empty, current semantic index would
  // incorrectly tell the offline reader that a reparse is unnecessary.
  const semantics = projectSemantics(row["snapshot_json"], html, chapter);
  if (semantics) chapter.semantics = publishedSemantics(semantics, row["generation"]);
  return chapter;
}

/** Opt-in V3 downloads only. The book, HTML and side data share a single live
 * authorization and revision snapshot, even for sparse or empty bundle pages. */
export async function downloadReadingPayload(token: string, input: Download) {
  try {
    const { client } = await getDatabase();
    const device = await getLiveDevice(client, token);
    if (!device) return failure("unauthorized", 401);

    const single = input.kind === "chapter";
    const start = single ? input.chapterIndex : (input.fromChapterIndex ?? 1);
    const limit = single ? 1 : (input.maxChapters ?? 100);
    const bubbleCount = single
      ? `,(SELECT COUNT(*) FROM margin_bubbles m WHERE m.target_type='book_chapter'
            AND m.target_id=c.id AND m.visibility='co_reading_shared' AND m.note_text<>?) AS bubble_count`
      : "";
    const { rows } = await client.execute({
      sql: `SELECT b.id, b.content_revision, b.total_chapters,
                   (SELECT value_json FROM site_settings WHERE key='reading.meta.'||b.id) AS meta_json,
                   c.chapter_index, c.title, c.word_count, c.sanitized_html,
                   ${readingChapterSnapshotSql} AS snapshot_json, ${readingGenerationSql} AS generation${bubbleCount}
              FROM reading_books b
              JOIN users viewer ON viewer.id=?
              LEFT JOIN reading_enrollments enr ON enr.book_id=b.id AND enr.user_id=viewer.id
              LEFT JOIN reading_chapters c ON c.book_id=b.id AND b.content_revision=?
                   AND c.chapter_index <= b.total_chapters
                   AND c.chapter_index ${single ? "=" : ">="} ?
             WHERE b.slug=? AND ${readingBodySql()}
             ORDER BY c.chapter_index ASC LIMIT ?`,
      args: [
        ...(single ? [WITHDRAWN_BUBBLE_PLACEHOLDER] : []),
        device.actor.id,
        input.contentRevision,
        start,
        input.bookSlug,
        single ? 1 : limit + 1,
      ],
    });
    const first = rows[0];
    if (!first) return failure("not_found", 404);
    const contentRevision = Number(first["content_revision"]);
    if (contentRevision !== input.contentRevision)
      return failure("revision_conflict", 409, contentRevision);
    const bookRef = String(first["id"]);
    const metadata = {
      ...parseReadingBookMeta(first["meta_json"]),
      bookRef,
      contentRevision,
      coverMediaRef: null,
    };
    if (single) {
      if (first["chapter_index"] === null) return failure("not_found", 404);
      return success({
        kind: "chapter",
        ...metadata,
        ...projectChapter(first, bookRef, input.bookSlug),
        bubbleCount: Number(first["bubble_count"]),
      });
    }

    const chapters: ReadingDownloadChapterV3[] = [];
    let nextChapterIndex: number | null = null;
    let remaining = input.maxBytes ?? 1_572_864;
    for (const row of rows) {
      if (row["chapter_index"] === null) break;
      if (chapters.length === limit) {
        nextChapterIndex = Number(row["chapter_index"]);
        break;
      }
      const chapter = projectChapter(row, bookRef, input.bookSlug);
      remaining -= Buffer.byteLength(JSON.stringify(chapter));
      // Never split a note or leave the cursor pointing at an oversized first chapter.
      if (remaining < 0 && chapters.length) {
        nextChapterIndex = chapter.chapterIndex;
        break;
      }
      chapters.push(chapter);
    }
    return success({
      kind: "bundle",
      ...metadata,
      totalChapters: Number(first["total_chapters"]),
      chapters,
      nextChapterIndex,
    });
  } catch (error) {
    unstable_rethrow(error);
    return failure("internal_error", 500);
  }
}

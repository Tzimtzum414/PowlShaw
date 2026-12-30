import type { HighlightColor, HighlightStyle } from "@/lib/v3-tokens";
import type { ReaderHighlightMark } from "@/ports/types";

export type NoteKind = "all" | "noted" | "highlight";
export type NoteCollection = "all" | "starred" | "recent" | "unanchored" | "library";
export type NoteSortMode = "recent" | "book_order";
export type NotesExportFormat = "markdown" | "txt" | "json";

export interface NotesExportOptions {
  readonly includeQuotes: boolean;
  readonly includeMeta: boolean;
  readonly includeTagsAndStyle: boolean;
}

export interface NoteMetaRecord {
  readonly starred?: boolean;
  readonly tags?: readonly string[];
}

const REMOVED = "原书已移除";
const LIBRARY_ORIGIN_LABEL = "破晓文库";
const META_STORAGE_KEY = "ps_v3_note_meta_v1";
// Unscoped v1 records cannot be safely attributed to the active account.
function libraryMetaKey(scope: string) {
  return "ps_v3_library_work_meta_v2:" + scope;
}

type NoteReference = Pick<ReaderHighlightMark, "partition" | "id" | "localLibraryScope">;

function readMetaMap(): Record<string, NoteMetaRecord> {
  try {
    const raw = localStorage.getItem(META_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, NoteMetaRecord>;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writeMetaMap(map: Record<string, NoteMetaRecord>) {
  try {
    localStorage.setItem(META_STORAGE_KEY, JSON.stringify(map));
  } catch {
    /* ignore storage limits */
  }
}

export function noteMetaKey(mark: NoteReference): string {
  if (mark.localLibraryScope) return "library:" + JSON.stringify([mark.localLibraryScope, mark.id]);
  return `${mark.partition ?? "personal"}:${mark.id}`;
}

export function getAllNoteMeta(): Record<string, NoteMetaRecord> {
  return readMetaMap();
}

export function toggleNoteStar(mark: NoteReference): Record<string, NoteMetaRecord> {
  const map = readMetaMap();
  const key = noteMetaKey(mark);
  const prev = map[key] ?? {};
  const starred = !prev.starred;
  if (!starred && !prev.tags?.length) delete map[key];
  else map[key] = { ...prev, starred };
  writeMetaMap(map);
  return map;
}

export function setNoteTags(
  mark: NoteReference,
  tags: readonly string[],
): Record<string, NoteMetaRecord> {
  const cleaned = [
    ...new Set(
      tags.map((t) => t.trim().replace(/^#+/, "").slice(0, 16)).filter((t) => t.length > 0),
    ),
  ].slice(0, 8);
  const map = readMetaMap();
  const key = noteMetaKey(mark);
  const prev = map[key] ?? {};
  if (!prev.starred && !cleaned.length) delete map[key];
  else map[key] = { ...prev, tags: cleaned };
  writeMetaMap(map);
  return map;
}

export function rememberLibraryWorkMeta(
  slug: string,
  title: string,
  author: string,
  chapterKey?: string,
  chapterTitle?: string,
  accountScope?: string | null,
) {
  try {
    const key = libraryMetaKey(accountScope?.trim() || "guest");
    const raw = localStorage.getItem(key);
    const map: Record<
      string,
      { title: string; author: string; chapters?: Record<string, string> }
    > = raw ? JSON.parse(raw) : {};
    const prev = map[slug] ?? { title, author, chapters: {} };
    const chapters = { ...(prev.chapters ?? {}) };
    if (chapterKey && chapterTitle) chapters[chapterKey] = chapterTitle;
    map[slug] = { title: title || prev.title, author: author || prev.author, chapters };
    localStorage.setItem(key, JSON.stringify(map));
  } catch {
    /* ignore */
  }
}

export function loadLibraryLocalMarks(accountScope?: string | null): ReaderHighlightMark[] {
  const out: ReaderHighlightMark[] = [];
  if (typeof localStorage === "undefined") return out;
  const targetScope = accountScope?.trim() || "guest";
  let workMeta: Record<
    string,
    { title?: string; author?: string; chapters?: Record<string, string> }
  > = {};
  try {
    const raw = localStorage.getItem(libraryMetaKey(targetScope));
    if (raw) workMeta = JSON.parse(raw) ?? {};
  } catch {
    workMeta = {};
  }
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const storageKey = localStorage.key(i);
      if (!storageKey?.startsWith("ps_local_marks_v2:")) continue;
      const scopePayload = storageKey.slice("ps_local_marks_v2:".length);
      let tuple: unknown;
      try {
        tuple = JSON.parse(scopePayload);
      } catch {
        continue;
      }
      if (!Array.isArray(tuple) || tuple[0] !== "library" || tuple[1] !== targetScope) continue;
      const workSlug = typeof tuple[2] === "string" ? tuple[2] : "";
      const chapterSlug = typeof tuple[3] === "string" ? tuple[3] : "";
      if (!workSlug) continue;
      const rawMarks = localStorage.getItem(storageKey);
      if (!rawMarks) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawMarks);
      } catch {
        continue;
      }
      if (!Array.isArray(parsed)) continue;
      const meta = workMeta[workSlug];
      parsed.forEach((entry: Record<string, unknown>) => {
        if (!entry || typeof entry !== "object") return;
        const { start, end, quote } = entry;
        if (
          typeof start !== "number" ||
          !Number.isSafeInteger(start) ||
          start < 0 ||
          typeof end !== "number" ||
          !Number.isSafeInteger(end) ||
          typeof quote !== "string" ||
          !quote.trim() ||
          quote.length !== end - start
        )
          return;
        const rawColor = typeof entry["color"] === "string" ? entry["color"] : "yellow";
        const color: HighlightColor =
          rawColor === "red" || rawColor === "green" || rawColor === "yellow" ? rawColor : "gray";
        const customColor =
          typeof entry["customColor"] === "string" && /^#[0-9a-f]{6}$/i.test(entry["customColor"])
            ? (entry["customColor"] as `#${string}`)
            : undefined;
        out.push({
          id: `lib:${workSlug}:${chapterSlug}:${start}:${end}`,
          localLibraryScope: targetScope,
          partition: "personal",
          bookId: `library:${workSlug}`,
          bookTitle: meta?.title || workSlug,
          bookAuthor: meta?.author || "",
          chapterIndex: 0,
          chapterKey: chapterSlug,
          chapterTitle: meta?.chapters?.[chapterSlug] || chapterSlug || "正文",
          paragraphIndex: 0,
          startUtf16: start,
          endUtf16: end,
          exact: quote,
          prefix: typeof entry["prefix"] === "string" ? entry["prefix"] : "",
          suffix: typeof entry["suffix"] === "string" ? entry["suffix"] : "",
          note: "",
          color,
          ...(customColor ? { customColor } : {}),
          style: "fill",
          visibility: "private_self",
          anchorState: "attached",
          originLabel: LIBRARY_ORIGIN_LABEL,
          createdAt: new Date(0).toISOString(),
          updatedAt: new Date(0).toISOString(),
        });
      });
    }
  } catch {
    /* ignore */
  }
  return out;
}

export function isLibraryMark(mark: Pick<ReaderHighlightMark, "id" | "originLabel">): boolean {
  return mark.id.startsWith("lib:") || mark.originLabel === LIBRARY_ORIGIN_LABEL;
}

export function isUnanchoredMark(
  mark: Pick<ReaderHighlightMark, "anchorState" | "bookId">,
): boolean {
  return (
    mark.anchorState === "detached" ||
    mark.anchorState === "needs_relocation" ||
    !mark.bookId?.trim()
  );
}

// A shared filter for unassigned notes is safe. It is never a book identity.
export function bookKey(mark: ReaderHighlightMark) {
  return mark.bookId?.trim() ? JSON.stringify([mark.partition, mark.bookId]) : null;
}

function hasText(mark: ReaderHighlightMark) {
  return Boolean(mark.note?.trim() || mark.exact?.trim());
}

export function indexNotes(source: readonly ReaderHighlightMark[]) {
  const marks = source.filter(hasText);
  const books = new Map<string, string>();
  const bookCounts = new Map<string, number>();
  const counts = new Map<string, number>();
  for (const mark of marks) {
    const key = bookKey(mark) ?? REMOVED;
    bookCounts.set(key, (bookCounts.get(key) ?? 0) + 1);
    if (books.has(key)) continue;
    const label =
      key !== REMOVED ? [mark.bookTitle, mark.bookAuthor].filter(Boolean).join(" · ") : REMOVED;
    const title = label || "未命名书籍";
    books.set(key, title);
    counts.set(title, (counts.get(title) ?? 0) + 1);
  }
  // Distinguish identical labels in the picker without displaying internal identifiers.
  const seen = new Map<string, number>();
  for (const [key, title] of books) {
    if (counts.get(title) === 1) continue;
    const ordinal = (seen.get(title) ?? 0) + 1;
    seen.set(title, ordinal);
    books.set(key, `${title}（${ordinal}）`);
  }
  return { marks, books, bookCounts };
}

function searchText(text: string) {
  // Lowercasing U+0130 normally adds a combining dot and shifts later UTF-16 offsets.
  return text.replaceAll("\u0130", "i").toLowerCase();
}

export function noteSearch(query: string) {
  const needle = searchText(query.trim());
  return {
    matches: (value?: string | null) => !needle || searchText(value ?? "").includes(needle),
    split(value: string) {
      if (!needle) return [{ text: value, matched: false }];
      const text = searchText(value);
      const parts = [];
      let start = 0;
      let hit = text.indexOf(needle);
      while (hit !== -1) {
        if (hit > start) parts.push({ text: value.slice(start, hit), matched: false });
        start = hit + needle.length;
        parts.push({ text: value.slice(hit, start), matched: true });
        hit = text.indexOf(needle, start);
      }
      if (start < value.length) parts.push({ text: value.slice(start), matched: false });
      return parts;
    },
  };
}

export type NoteFilters = {
  book: string;
  chapter?: string;
  collection?: NoteCollection;
  color: ReaderHighlightMark["color"] | "custom" | "all";
  style?: HighlightStyle | "all";
  tag?: string;
  kind: NoteKind;
  sort?: NoteSortMode;
  meta?: Record<string, NoteMetaRecord>;
  search: ReturnType<typeof noteSearch>;
};

export function filterNotes(
  marks: readonly ReaderHighlightMark[],
  {
    book,
    chapter = "",
    collection = "all",
    color,
    style = "all",
    tag = "",
    kind,
    sort = "recent",
    meta = {},
    search,
  }: NoteFilters,
) {
  const recentCutoff = Date.now() - 14 * 86400_000;
  const filtered = marks.filter((mark) => {
    const info = meta[noteMetaKey(mark)];
    if (collection === "starred" && !info?.starred) return false;
    if (collection === "unanchored" && !isUnanchoredMark(mark)) return false;
    if (collection === "library" && !isLibraryMark(mark)) return false;
    if (collection === "recent") {
      const ts = Date.parse(mark.updatedAt || mark.createdAt || "");
      if (!Number.isFinite(ts) || ts < recentCutoff) return false;
    }
    if (book && (bookKey(mark) ?? REMOVED) !== book) return false;
    if (chapter && (mark.chapterTitle || mark.chapterKey || "") !== chapter) return false;
    if (color === "custom") {
      if (!mark.customColor) return false;
    } else if (color !== "all") {
      if (mark.customColor || mark.color !== color) return false;
    }
    if (style !== "all" && (mark.style ?? "fill") !== style) return false;
    if (tag && !(info?.tags ?? []).includes(tag)) return false;
    if (kind === "noted" && !mark.note?.trim()) return false;
    if (kind === "highlight" && (mark.note?.trim() || !mark.exact?.trim())) return false;
    return [
      mark.bookTitle,
      mark.bookAuthor,
      mark.chapterTitle,
      mark.note,
      mark.exact,
      ...(info?.tags ?? []),
    ].some(search.matches);
  });

  if (sort === "book_order") {
    return [...filtered].sort(
      (a, b) =>
        (a.bookTitle || "").localeCompare(b.bookTitle || "", "zh") ||
        (a.chapterIndex ?? 0) - (b.chapterIndex ?? 0) ||
        (a.paragraphIndex ?? 0) - (b.paragraphIndex ?? 0) ||
        (a.startUtf16 ?? 0) - (b.startUtf16 ?? 0),
    );
  }
  return [...filtered].sort(
    (a, b) =>
      Date.parse(b.updatedAt || b.createdAt || "1970-01-01") -
      Date.parse(a.updatedAt || a.createdAt || "1970-01-01"),
  );
}

function groupNotes<Key>(
  marks: readonly ReaderHighlightMark[],
  keyOf: (mark: ReaderHighlightMark, index: number) => Key,
) {
  const groups = new Map<Key, [ReaderHighlightMark, ...ReaderHighlightMark[]]>();
  marks.forEach((mark, index) => {
    const key = keyOf(mark, index);
    const group = groups.get(key);
    if (group) group.push(mark);
    else groups.set(key, [mark]);
  });
  return groups.values();
}

function literalLine(text: string) {
  return text
    .replace(/[\\`*_[\]{}()#+.!|~:/=$^-]/g, "\\$&")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("@", "&#64;")
    .replace(/^ +| {2,}/g, (spaces) => "&nbsp;".repeat(spaces.length))
    .replaceAll("\t", "&emsp;");
}

function heading(text: string) {
  return literalLine(text.replace(/[\r\n]+/g, " "));
}

function markdownBlock(text: string, prefix = "") {
  const lines = text.split(/\r\n?|\n/);
  return lines
    .map((line, index) => {
      if (!line.trim()) return "";
      const hardBreak = lines[index + 1]?.trim() ? "  " : "";
      return prefix + literalLine(line) + hardBreak;
    })
    .join("\n");
}

const DEFAULT_EXPORT_OPTIONS: NotesExportOptions = {
  includeQuotes: true,
  includeMeta: true,
  includeTagsAndStyle: true,
};

export function notesMarkdown(
  marks: readonly ReaderHighlightMark[],
  options: Partial<NotesExportOptions> = {},
  meta: Record<string, NoteMetaRecord> = {},
) {
  const opts = { ...DEFAULT_EXPORT_OPTIONS, ...options };
  const lines = ["# PowlShaw 读书笔记", ""];
  const books = groupNotes(marks.filter(hasText), (mark, index) => bookKey(mark) ?? index);
  for (const book of books) {
    const first = book[0];
    if (opts.includeMeta) {
      const title = first.bookTitle ? `《${first.bookTitle}》` : "";
      const label = [bookKey(first) ? "" : REMOVED, title, first.bookAuthor].filter(Boolean);
      lines.push(`## ${heading(label.join(" · ") || "未命名书籍")}`, "");
    }
    book.sort((a, b) => (a.chapterIndex ?? 0) - (b.chapterIndex ?? 0));
    const chapters = groupNotes(book, (mark) => mark.chapterKey || mark.chapterIndex);
    for (const chapter of chapters) {
      if (opts.includeMeta) {
        lines.push(`### ${heading(chapter[0].chapterTitle || "未命名章节")}`, "");
      }
      chapter.sort(
        (a, b) =>
          (a.paragraphIndex ?? 0) - (b.paragraphIndex ?? 0) ||
          (a.startUtf16 ?? 0) - (b.startUtf16 ?? 0),
      );
      for (const mark of chapter) {
        if (opts.includeQuotes && mark.exact?.trim()) {
          lines.push(markdownBlock(mark.exact, "> "), "");
        }
        if (mark.note?.trim()) {
          lines.push("**我的笔记**", "", markdownBlock(mark.note), "");
        }
        if (opts.includeTagsAndStyle) {
          const info = meta[noteMetaKey(mark)];
          const chips = [
            info?.starred ? "收藏" : "",
            ...(info?.tags ?? []).map((t) => `#${t}`),
          ].filter(Boolean);
          if (chips.length) lines.push(literalLine(chips.join("  ")), "");
        }
      }
    }
  }
  return lines.join("\n");
}

export function notesPlainText(
  marks: readonly ReaderHighlightMark[],
  options: Partial<NotesExportOptions> = {},
  meta: Record<string, NoteMetaRecord> = {},
) {
  const opts = { ...DEFAULT_EXPORT_OPTIONS, ...options };
  const lines = ["PowlShaw 读书笔记", "=".repeat(24), ""];
  const books = groupNotes(marks.filter(hasText), (mark, index) => bookKey(mark) ?? index);
  for (const book of books) {
    const first = book[0];
    if (opts.includeMeta) {
      const title = first.bookTitle ? `《${first.bookTitle}》` : REMOVED;
      lines.push([title, first.bookAuthor].filter(Boolean).join(" · "), "-".repeat(20));
    }
    for (const mark of book) {
      if (opts.includeMeta && mark.chapterTitle) lines.push(`[${mark.chapterTitle}]`);
      if (opts.includeQuotes && mark.exact?.trim()) lines.push(`「${mark.exact.trim()}」`);
      if (mark.note?.trim()) lines.push(`笔记：${mark.note.trim()}`);
      if (opts.includeTagsAndStyle) {
        const info = meta[noteMetaKey(mark)];
        const tags = (info?.tags ?? []).map((t) => `#${t}`).join(" ");
        if (tags) lines.push(`标签：${tags}`);
      }
      lines.push("");
    }
  }
  return lines.join("\n");
}

export function notesJson(
  marks: readonly ReaderHighlightMark[],
  options: Partial<NotesExportOptions> = {},
  meta: Record<string, NoteMetaRecord> = {},
) {
  const opts = { ...DEFAULT_EXPORT_OPTIONS, ...options };
  const items = marks.filter(hasText).map((mark) => {
    const info = meta[noteMetaKey(mark)];
    return {
      id: mark.id,
      ...(opts.includeMeta && {
        bookTitle: mark.bookTitle || "",
        bookAuthor: mark.bookAuthor || "",
        chapterTitle: mark.chapterTitle || "",
        updatedAt: mark.updatedAt || mark.createdAt || "",
      }),
      ...(opts.includeQuotes && { quote: mark.exact || "" }),
      note: mark.note || "",
      ...(opts.includeTagsAndStyle && {
        color: mark.customColor ?? mark.color,
        style: mark.style ?? "fill",
        starred: Boolean(info?.starred),
        tags: info?.tags ?? [],
      }),
    };
  });
  return JSON.stringify(
    {
      format: "powlshaw-notes-v1",
      exportedAt: new Date().toISOString(),
      count: items.length,
      items,
    },
    null,
    2,
  );
}

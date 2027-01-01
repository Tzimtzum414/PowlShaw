export type ExcerptColumnMode = "auto" | "single" | "double";

/** Persist only layout options. No reader, text, font names or URLs. */
export const excerptDefaults = {
  includeReader: false,
  includeDate: true,
  includeChapter: true,
  includeSource: true,
  includeCover: false,
  includeNote: false,
  includePublicUrl: true,
  firstLineIndent: false,
  followReadingFont: false,
  columns: "auto" as ExcerptColumnMode,
};
export type ExcerptPreferences = typeof excerptDefaults;
export const excerptPreferenceKey = "ps:excerpt:options:v1";

export function readExcerptPreferences(raw: string | null) {
  const prefs = { ...excerptDefaults };
  try {
    const data = JSON.parse(raw ?? "{}");
    for (const key of Object.keys(prefs) as (keyof ExcerptPreferences)[]) {
      if (key !== "columns" && typeof data?.[key] === "boolean") prefs[key] = data[key];
    }
    const columns = data?.columns;
    if (columns === "auto" || columns === "single" || columns === "double") prefs.columns = columns;
  } catch {
    // Ignore corrupt preferences.
  }
  return prefs;
}

export function safeExcerptText(value?: string | null) {
  return value && !/\[\/?黑幕\]|data-heimu|ps-block-heimu/iu.test(value) ? value.trim() : "";
}

export function clampExcerptQuote(raw: string, limit = 1500) {
  const normalized = raw.replace(/\r\n?/g, "\n").trim();
  const chars: string[] = [];
  for (const char of normalized) {
    if (chars.length === limit) {
      return { text: chars.slice(0, -1).join("").trimEnd() + "…", truncated: true, limit };
    }
    chars.push(char);
  }
  return { text: normalized, truncated: false, limit };
}

/** Budget physical pixels after scaling, even for hundreds of short lines. */
export function excerptCanvasScale(width: number, height: number, preferred = 2) {
  const ceiling = Math.min(12_000 / height, Math.sqrt(14_000_000 / (width * height)));
  const scale = ceiling >= 2 ? 2 : ceiling >= 1.5 ? 1.5 : Math.min(1, ceiling);
  return Math.min(preferred, scale);
}

export function excerptAnnotation(item: {
  visibility: "private_self" | "co_reading_shared" | "public";
  isMine?: boolean;
  isWithdrawnPlaceholder?: boolean;
  displayName?: string;
  noteText?: string | null;
}) {
  const privateNote = item.visibility === "private_self";
  if (item.isWithdrawnPlaceholder || (privateNote && !item.isMine)) return null;
  const noteText = safeExcerptText(item.noteText);
  if (!noteText) return null;
  return {
    noteText,
    privateNote,
    noteAuthor: item.isMine ? "" : excerptDisplayName(item.displayName),
  };
}

export function excerptDisplayName(value?: string | null) {
  const name = value?.trim();
  return name &&
    !/[@＠\r\n]|^(?:user|account|member|reader|author|reviewer)[_:-]|^\d{6,}$|^(?:匿名|访客|成员|共读成员|游客|[0-9a-f]{16,}|[0-9a-f-]{36}|[0-9A-HJKMNP-TV-Z]{26})$/iu.test(
      name,
    )
    ? name
    : "";
}

export function normalizeExcerptAuthor(value?: string | null): string {
  const name = value?.trim() ?? "";
  return /^(?:unknown|unknown\s+author|未知|未知作者|佚名|匿名|无名氏|anonymous|n\/a|null|undefined|-)$/iu.test(
    name,
  )
    ? ""
    : name;
}

export function excerptDate(date = new Date()): string {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((n, i) => String(n).padStart(i === 0 ? 4 : 2, "0"))
    .join("-");
}

export function formatExcerptDate(value?: string | null): string {
  const label = value?.trim() ?? "";
  const parts = /^(\d{4})[./-](\d{1,2})[./-](\d{1,2})(?:T.+)?$/u.exec(label);
  if (!parts) return "";
  const year = Number(parts[1]),
    month = Number(parts[2]),
    day = Number(parts[3]);
  const date = new Date(year, month - 1, day);
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day
    ? excerptDate(date)
    : "";
}

export function formatExcerptChapter(
  chapterTitle?: string | null,
  chapterNumber?: number | null,
): string {
  const title = chapterTitle?.trim() ?? "";
  if (
    !chapterNumber ||
    !Number.isSafeInteger(chapterNumber) ||
    chapterNumber < 1 ||
    /^第\s*[\d０-９零〇一二三四五六七八九十百千万亿两壹贰叁肆伍陆柒捌玖拾佰仟]+\s*[章节回卷篇部]/u.test(
      title,
    )
  )
    return title;
  return ["第 " + chapterNumber + " 章", title].filter(Boolean).join(" · ");
}

const brandNames = {
  coreading: "共读",
  library_work: "文库",
  salon: "展厅",
  essay: "随笔",
  past: "时光机",
  local: "",
  unknown: "",
} as const;
export type ExcerptSourceBrandKind = keyof typeof brandNames;

export function resolveExcerptBrandLabel(input: {
  kind?: ExcerptSourceBrandKind;
  explicitBrandLabel?: string | null;
  includeSource?: boolean;
  isBookplate?: boolean;
}): string {
  if (input.includeSource === false && !input.isBookplate) return "POWLSHAW";
  const explicit = input.explicitBrandLabel?.trim();
  if (explicit) return explicit;
  const suffix = brandNames[input.kind ?? "unknown"] || (input.isBookplate ? "EX LIBRIS" : "");
  return suffix ? "POWLSHAW · " + suffix : "POWLSHAW";
}

export function excerptMetadata(input: {
  sourceTitle: string;
  sourceAuthor?: string | null | undefined;
  chapterNumber?: number | null;
  chapterTitle?: string | null | undefined;
  readerDisplayName?: string | null | undefined;
  dateLabel?: string | null;
  includeReader?: boolean;
  includeDate?: boolean;
  includeChapter: boolean;
  includeSource?: boolean;
  /** Legacy Web cards always printed the source. includeMeta controlled the date and brand. */
  includeMeta?: boolean;
}) {
  const title = input.sourceTitle.trim();
  const source =
    (input.includeSource ?? true)
      ? [title && `《${title}》`, normalizeExcerptAuthor(input.sourceAuthor)]
          .filter(Boolean)
          .join(" · ")
      : "";
  const chapter = input.includeChapter
    ? formatExcerptChapter(input.chapterTitle, input.chapterNumber)
    : "";
  const name = input.includeReader ? excerptDisplayName(input.readerDisplayName) : "";
  const date =
    (input.includeDate ?? input.includeMeta ?? true)
      ? formatExcerptDate(input.dateLabel) || excerptDate()
      : "";
  const signature = [name && "@" + name, date].filter(Boolean).join(" · ");
  return { source, chapter, signature };
}

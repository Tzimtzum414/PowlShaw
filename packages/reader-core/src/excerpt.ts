/** Only these switches are persisted. No reader, text, font names or URLs. */
export const excerptDefaults = {
  includeReader: false,
  includeDate: true,
  includeChapter: true,
  includeSource: true,
  includeNote: false,
  includePublicUrl: true,
  firstLineIndent: false,
  followReadingFont: false,
};
export type ExcerptPreferences = typeof excerptDefaults;
export const excerptPreferenceKey = "ps:excerpt:options:v1";

export function readExcerptPreferences(raw: string | null) {
  const prefs = { ...excerptDefaults };
  try {
    const data = JSON.parse(raw ?? "{}");
    for (const key of Object.keys(prefs) as (keyof ExcerptPreferences)[]) {
      if (typeof data?.[key] === "boolean") prefs[key] = data[key];
    }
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

export function excerptDate(date = new Date()) {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((n) => String(n).padStart(2, "0"))
    .join(".");
}

export function excerptMetadata(input: {
  sourceTitle: string;
  sourceAuthor?: string | undefined;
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
      ? [title && `《${title}》`, input.sourceAuthor?.trim()].filter(Boolean).join(" · ")
      : "";
  const chapter = input.includeChapter ? input.chapterTitle?.trim() || "" : "";
  const name = input.includeReader ? excerptDisplayName(input.readerDisplayName) : "";
  const date =
    (input.includeDate ?? input.includeMeta ?? true)
      ? (input.dateLabel?.trim() || excerptDate()).replace(/^(\d{4})-(\d{2})-(\d{2})$/, "$1.$2.$3")
      : "";
  const signature = [name && "@" + name, date].filter(Boolean).join(" · ");
  return { source, chapter, signature };
}

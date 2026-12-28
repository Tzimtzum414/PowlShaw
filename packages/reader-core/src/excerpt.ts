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

export function excerptDisplayName(value?: string | null) {
  const name = value?.trim();
  return name &&
    !/[@＠\r\n]|^(?:匿名|访客|成员|共读成员|游客|[0-9a-f]{16,}|[0-9a-f-]{36}|[0-9A-HJKMNP-TV-Z]{26})$/iu.test(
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

import type { ReaderChapter, ReaderTocNode } from "@/ports/types";

// Accept old opening records without widening the catalogue contract for new books.
type TitleNode = Omit<ReaderTocNode, "titleSource"> & {
  readonly titleSource: ReaderTocNode["titleSource"] | "opening";
};

export interface ReaderTitleContext {
  readonly node?: TitleNode | null | undefined;
  /** Root first, ending with the node's immediate parent. */
  readonly parentPath?: readonly TitleNode[];
}

export interface ReaderTitleInput extends ReaderTitleContext {
  readonly chapter?: Pick<ReaderChapter, "index" | "titleMetadata"> & {
    readonly title?: string;
    readonly paragraphs?: ReaderChapter["paragraphs"];
    readonly titleSource?: string;
    readonly source?: string;
  };
  readonly surface?: "navigation" | "header" | "bookmark" | "toc" | "body";
}

const pageNames = new Map([
  ["cover", "封面"],
  ["titlepage", "扉页"],
  ["about", "关于本书"],
  ["about-book", "关于本书"],
  ["copyright", "声明"],
  ["copyright-page", "版权页"],
  ["disclaimer", "声明"],
  ["statement", "声明"],
  ["notice", "书前说明"],
  ["front-note", "书前说明"],
  ["frontmatter", "书前内容"],
  ["toc", "目录"],
  ["dedication", "献词"],
  ["epigraph", "题词"],
  ["preface", "前言"],
  ["foreword", "序言"],
  ["acknowledgments", "致谢"],
  ["appendix", "附录"],
]);

const masked = "[黑幕]";

function cleanTitle(value: string): string {
  const title = value.replace(/[\s\u200b]+/gu, " ").trim();
  const text = title
    .normalize("NFKC")
    .replace(/\p{Cf}/gu, "")
    .replace(/\(续\)$/u, "")
    .trim();
  if (/\[\s*\/?\s*黑\s*幕\s*\]/u.test(text)) return masked;
  if (!text || /\.(?:x?html?|xml|epub)(?:[?#].*)?$/iu.test(text)) return "";
  // NFKC expands a single ellipsis to three periods.
  if (/^.{24,}\.{3}["'”’」』)]*$/u.test(text)) return "";
  // Keep short interrogative titles. Look for full sentences or narrative clauses.
  const subject = /^[“「『"]?[他她我你它]/u.test(text);
  if (
    /。/u.test(text) ||
    (/[！？!?][”’」』"]?$/u.test(text) && /[，,；;]/u.test(text)) ||
    (subject && /[，,]/u.test(text) && /[了着说]/u.test(text)) ||
    /^(?:\S+\s+){7,}\S+\.$/u.test(text)
  )
    return "";
  return title;
}

function nodeTitle(node: TitleNode): string {
  const role = pageNames.get(node.role?.replaceAll("_", "-") ?? "");
  if (node.titleSource === "opening" || node.titleSource === "generated") return role ?? "";
  return cleanTitle(node.title) || role || "";
}

function chapterTitle(chapter: ReaderTitleInput["chapter"]): string {
  if (!chapter) return "";
  const meta = chapter.titleMetadata;
  if (
    chapter.titleSource === "opening" ||
    chapter.source === "opening" ||
    meta?.source === "opening" ||
    meta?.source === "generated"
  )
    return "";
  const title = meta?.independentTitle?.trim() || meta?.navigationTitle?.trim() || chapter.title;
  return cleanTitle(title ?? "");
}

function parentTitle(path: readonly TitleNode[], node?: TitleNode | null): string {
  for (let i = path.length - 1; i >= 0; i--) {
    const parent = path[i];
    if (!parent || parent.id === node?.id || parent.kind !== "chapter") continue;
    const title = nodeTitle(parent);
    if (title) return title;
  }
  return "";
}

/** Only navigation gets a fallback label. An empty body title suppresses synthetic headings. */
export function resolveReaderTitle({
  chapter,
  node,
  parentPath = [],
  surface = "header",
}: ReaderTitleInput): string {
  let title = node ? nodeTitle(node) : chapterTitle(chapter);
  // Old physical titles may be a literal 24-character prefix without an
  // ellipsis. Explicit navigation and heading titles remain authoritative.
  if (
    chapter &&
    (!node || node.titleSource === "inferred") &&
    !chapter.titleMetadata &&
    !chapter.titleSource &&
    !chapter.source &&
    title.length >= 24
  ) {
    const opening = chapter.paragraphs?.find((line) => line.text.trim())?.text.trim();
    if (opening && opening.length > title.length && opening.startsWith(title)) title = "";
  }
  const spansPages =
    surface !== "toc" &&
    node?.kind === "chapter" &&
    node.target?.chapterIndex != null &&
    chapter != null &&
    chapter.index > node.target.chapterIndex;
  const continued =
    node?.titleSource === "continuation" ||
    node?.role === "continuation" ||
    (!node && (chapter?.titleSource === "continuation" || title === "续页"));
  if (surface === "body") {
    if (continued || spansPages || title === masked || title.endsWith("（续）")) return "";
    if ((node?.target?.paragraphIndex ?? 0) > 0) return "";
    return title;
  }

  if (title && !continued && !spansPages) {
    if (surface !== "toc" && (node?.kind === "section" || node?.kind === "subsection")) {
      const parent = parentTitle(parentPath, node);
      if (parent && parent !== title && !title.startsWith(parent + " · ")) {
        return parent + " · " + title;
      }
    }
    return title;
  }

  const stored = continued && !/^(?:续页|未命名章节\s*\d+)$/u.test(title) ? title : "";
  const parent = (spansPages && title) || parentTitle(parentPath, node) || stored;
  if (parent) return parent.endsWith("（续）") ? parent : parent + "（续）";
  if (node?.titleSource === "generated" && /^未命名章节\s*\d+$/u.test(node.title.trim()))
    return cleanTitle(node.title);
  const index = chapter?.index ?? node?.target?.chapterIndex ?? node?.order ?? 0;
  return `未命名章节 ${index + 1}`;
}

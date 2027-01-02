import type { ReaderDefinitionLocation, ReaderImageSemantic } from "@powlshaw/contracts";
import type { EpubChapter } from "./epub-splitter.ts";

/** Private staging data, not URLs to interpolate into the reader DOM. */
interface Target {
  path: string;
  fragment: string | null;
}
type NoteKind = "footnote" | "endnote";

export interface EpubNote extends Target {
  chapterIndex: number | null;
  /** Range in the unabridged source chapter, independent of the prose anchors. */
  definitionLocation?: ReaderDefinitionLocation;
  kind: NoteKind;
  text: string;
  startUtf16: number;
  endUtf16: number;
  backlinks: Target[];
}

export interface EpubNoteReference {
  id: string | null;
  label: string;
  startUtf16: number;
  endUtf16: number;
  /** Null when the marker has no containing paragraph in the published body. */
  sourceLocation: { paragraphIndex: number; offsetUtf16: number } | null;
  target: Target | null;
  status: "resolved" | "ambiguous" | "missing";
  candidates: number[];
}

export interface EpubImageOccurrence {
  /** Sanitized img order before any missing or failed conversions are removed. */
  order: number;
  occurrence: number;
  path: string;
  alt: string;
  reference: number | null;
  semantic: ReaderImageSemantic;
}

interface IndexMark {
  startUtf16: number;
  label: string;
  /** A prose link can name an entry instead of a printed page. */
  termLink?: boolean;
  /** A broken explicit href must never fall back to a same-number page. */
  target?: Target | null;
}

interface IndexEntry {
  term: string;
  text: string;
  startUtf16: number;
  endUtf16: number;
  parent?: number;
  pages: IndexMark[];
  seeAlso: string[];
}

interface IndexTarget {
  fragment: string | null;
  printedPageLabel?: string;
  entry?: number;
  startUtf16: number;
  endUtf16: number;
}

/**
 * Private v1 staging contract for chapter-snapshots/epub.ts. That adapter
 * produces ReadingChapterSemanticsV3 after media conversion. Chapters are
 * one-based, indices into notes/references are zero-based. Ranges are half-open
 * UTF-16 offsets with whitespace removed. References use the published prose,
 * definitions retain the original document range for identity and provenance.
 */
export interface EpubChapterSemantics {
  version: 1;
  chapterIndex: number;
  path: string;
  references: EpubNoteReference[];
  notes: EpubNote[];
  /** Indices of local definitions in document order, including orphans. */
  endnotes: number[];
  images: EpubImageOccurrence[];
  /** Flat, document-order rows. Parent indices survive JSON checkpoints. */
  indexEntries?: IndexEntry[];
  indexTargets?: IndexTarget[];
  indexLinks?: IndexMark[];
}

const NOTE_ID = /^[_-]*(?:fn|ftn|edn|footnote|endnote|note|zhu|n)[-_.:]*\d[\d_.-]*$/iu;
const REF_ID = /^_*(?:fnref|ftnref|ednref|noteref|footnotemark)[-_.:]*\d/iu;
const REFERENCE =
  /^(?:noteref|footnote-ref|endnoteref|endnote-ref|rearnoteref|annoref|annotation-ref|fnref|ftnref|ednref|note-ref|footnote-link|note-link|(?:foot|end)?note-(?:icon|marker)|zhushi-ref)$/u;
const DEFINITION =
  /^(?:footnote|footnote-item|footnote-content|endnote|endnote-item|rearnote|annotation|zhushi|zhushi-content)$/u;
const GROUP = /^(?:endnotes|rearnotes|footnotes|notes)$/u;
const BACKLINK = /^(?:backlink|backref|footnote-back|footnote-backref)$/u;
const BLOCK = /^(?:p|li|dd|dt|div|aside|section|blockquote|pre|h[1-6]|tr|figure|figcaption)$/u;
const NOTE_HEADING = /^(?:注释|注釋|尾注|章末注|notes|endnotes|footnotes)$/iu;
const INDEX_GROUP =
  /^(?:index|index-group|index-list|index-entry-list|book-index|back-of-book-index|subject-index|name-index|索引)$/u;
const INDEX_ROW = /^(?:index-?(?:entry|item|subentry)|index-?[1-9]|idx-?entry)$/u;
const PAGE_ID = /^(?:page(?:break)?|pg)[-_.:]?([0-9０-９]+|[ivxlcdm]+)$/iu;
const PAGE_LABEL =
  /^(?:第\s*|pp?\.\s*)?(?:[0-9０-９]+(?:\s*[-–—~～]\s*[0-9０-９]+)?|[ivxlcdm]+)(?:\s*[页頁])?$/iu;

// Read publisher hints before sanitization. A reused resource can have a
// different role in each wrapper. An actual note link takes precedence later.
function imageRole(tag: string, roles: string[]): ReaderImageSemantic | undefined {
  if (roles.some((r) => /(?:^|-)(?:glyph|gaiji|hanzi|rare-?char|furigana|in-word)(?:-|$)/u.test(r)))
    return "glyph";
  if (roles.some((r) => /(?:^|-)(?:math|mathml|formula|equation|latex|tex)(?:-|$)/u.test(r)))
    return "formula";
  if (
    roles.some((r) =>
      /(?:^|-)(?:ornament|decorative|decoration|divider|separator|seal|stamp|logo|signature|presentation)(?:-|$)/u.test(
        r,
      ),
    )
  )
    return "ornament";
  if (tag === "figure" || roles.some((r) => /^(?:illustration|figure|cover|cover-image)$/u.test(r)))
    return "illustration";
  return undefined;
}

// An archive path is resolved against the source document, never against a
// reader URL. Do not clamp traversal at the root or guess by basename / id.
function localTarget(source: string, raw: string | undefined): Target | null {
  if (!raw || raw.length > 2048) return null;
  const href = raw.trim();
  const hash = href.indexOf("#");
  try {
    const rawPath = hash < 0 ? href : href.slice(0, hash);
    if (
      /%(?:2f|5c)/iu.test(rawPath) ||
      rawPath.split("/").some((part) => part.includes("%") && decodeURIComponent(part) === "..")
    )
      return null;
    const path = decodeURIComponent(rawPath);
    const fragment = hash < 0 ? null : decodeURIComponent(href.slice(hash + 1)) || null;
    if (!fragment && (hash >= 0 || !path)) return null;
    if (/^\/|[\\:?#<>\u0000-\u001f\u007f]/u.test(path)) return null;
    if (fragment && /[<>\u0000-\u001f\u007f]/u.test(fragment)) return null;
    if (!path) return { path: source, fragment };
    const parts = source.split("/");
    parts.pop();
    for (const part of path.split("/")) {
      if (!part || part === ".") continue;
      if (part === "..") {
        if (!parts.length) return null;
        parts.pop();
      } else parts.push(part);
    }
    return { path: parts.join("/"), fragment };
  } catch {
    return null;
  }
}

interface Span {
  tag: string;
  indexed?: boolean;
  htmlStart?: number;
  /** Nested blocks or notes make this unsafe to infer as one plain definition. */
  composite?: boolean;
  returns?: { span: Span; target: Target; explicit: boolean }[];
  start: number;
  end: number;
  startUtf16: number;
  endUtf16: number;
}

interface Definition {
  fragment: string | null;
  kind: NoteKind;
  span: Span;
  marked: boolean;
  label?: string;
}

interface Link {
  id: string | null;
  target: Target | null;
  explicit: boolean;
  alt: string;
  span: Span;
  sourceLocation?: EpubNoteReference["sourceLocation"];
  printed?: Definition[];
  label?: string;
  navigation?: boolean;
  locator?: boolean;
}

interface Locator {
  span: Span;
  explicit: boolean;
  target?: Target | null;
}

interface IndexRow {
  span: Span;
  descriptions?: Span[];
  parent?: IndexRow;
  term?: Span;
  pages: Locator[];
  seeAlso: Span[];
  childrenStart?: number;
}

interface Frame {
  blocked: boolean;
  imageRole?: ReaderImageSemantic;
  group?: NoteKind;
  definition?: Definition;
  link?: Link;
  id?: string;
  span?: Span;
  block?: Span;
  navigation?: boolean;
  inIndex?: boolean;
  row?: IndexRow;
  lastTerm?: IndexRow;
  locator?: Locator;
  term?: boolean;
}

interface Scan {
  path: string;
  chapterIndex: number | null;
  text: string;
  definitions: Definition[];
  targets: Map<string, Definition[]>;
  links: Link[];
  rows: Set<IndexRow>;
  anchors: { span: Span; id?: string; page?: string; row?: IndexRow }[];
  paragraphs: { block: Span | undefined; start: number; end: number }[];
  headings: Span[];
  printed: Map<string, Definition[]>;
  images: {
    src: string;
    alt: string;
    link: Link | undefined;
    role: ReaderImageSemantic | undefined;
    position: number;
  }[];
}

function identifier(value?: string) {
  return value && value.length <= 512 && !/[<>\u0000-\u001f\u007f]/u.test(value)
    ? value
    : undefined;
}

function addTarget(scan: Scan, id: string, definition: Definition) {
  const found = scan.targets.get(id);
  if (!found) scan.targets.set(id, [definition]);
  else if (found.at(-1) !== definition) found.push(definition);
}

/**
 * Observe the sanitizer's original opening tokens before its allowlist
 * removes ids, roles, classes and relative links. Text arrives only through
 * textFilter and is never interpolated back into markup.
 */
export function createEpubAnnotationScan(path: string, chapterIndex: number | null) {
  const scan: Scan = {
    path,
    chapterIndex,
    text: "",
    links: [],
    rows: new Set(),
    anchors: [],
    paragraphs: [],
    headings: [],
    printed: new Map(),
    images: [],
    definitions: [],
    targets: new Map(),
  };
  const stack: Frame[] = [];
  let offset = 0;
  let paragraphStart = 0;
  let closed: Span | undefined;
  let indexHeading = false;

  function lineBreak() {
    scan.text += "\n";
    paragraphStart = scan.text.length;
  }

  function open(tag: string, attrs: Record<string, string>, blocked: boolean) {
    const parent = stack.at(-1);
    const frame: Frame = { blocked: blocked || !!parent?.blocked };
    stack.push(frame);
    if (frame.blocked) return;
    const id = identifier(
      attrs["id"] ?? attrs["xml:id"] ?? (tag === "a" ? attrs["name"] : undefined),
    );
    const roles = [
      attrs["epub:type"],
      attrs["role"],
      attrs["class"],
      attrs["data-semantic"],
      attrs["data-image-role"],
      attrs["data-role"],
    ]
      .join(" ")
      .toLowerCase()
      .replaceAll("_", "-")
      .split(/\s+/u)
      .map((word) =>
        word.replace(
          /^(?:doc-|epub:|duokan-|kindle-|calibre-|kobo-|ibooks-|weread-|ireader-|pandoc-)/u,
          "",
        ),
      );
    const role = imageRole(tag, roles) ?? parent?.imageRole;
    if (role) frame.imageRole = role;
    const isLink = tag === "a" && !!attrs["href"];
    const isReference = roles.some((word) => REFERENCE.test(word)) || REF_ID.test(id ?? "");
    const kind =
      roles.some((word) => /^(?:endnote|rearnote)/u.test(word)) ||
      /^_*(?:edn|endnote)/iu.test(id ?? "")
        ? "endnote"
        : "footnote";
    const group = roles.some((word) => GROUP.test(word));
    const marked = roles.some((word) => DEFINITION.test(word));
    const backlink = roles.some((word) => BACKLINK.test(word));
    const block = BLOCK.test(tag);

    if (block) lineBreak();
    // A soft break separates runs in the note but has no textContent.
    else if (tag === "br" || tag === "hr") scan.text += "\0";
    const span: Span = {
      tag,
      start: scan.text.length,
      end: scan.text.length,
      startUtf16: offset,
      endUtf16: offset,
    };
    frame.span = span;
    if (block) frame.block = span;
    else if (parent?.block) frame.block = parent.block;
    if (parent?.block && (block || marked || isReference)) parent.block.composite = true;
    if (group) frame.group = kind;
    else if (parent?.group) frame.group = parent.group;
    if (id) frame.id = id;
    if (parent?.definition) frame.definition = parent.definition;
    if (parent?.link) frame.link = parent.link;

    // Publishers often mark both an outer aside and its inner box. Every
    // nested id aliases the same definition, without adding another frame.
    if (
      !frame.definition &&
      !group &&
      !isLink &&
      !isReference &&
      !frame.link &&
      (marked ||
        (tag === "aside" && NOTE_ID.test(id ?? "")) ||
        (frame.group && (tag === "li" || tag === "dd" || (tag === "p" && id))))
    ) {
      frame.definition = {
        span,
        fragment: id ?? null,
        kind: frame.group ?? kind,
        marked: true,
      };
      scan.definitions.push(frame.definition);
    }
    if (id && frame.definition) {
      frame.definition.fragment ??= id;
      addTarget(scan, id, frame.definition);
    }
    const target = isLink ? localTarget(path, attrs["href"]) : null;
    // Only publisher semantics or an index heading establish an index. A
    // number, a chapter href, or an ordinary paragraph id is insufficient.
    frame.navigation =
      parent?.navigation ||
      tag === "nav" ||
      roles.some((r) => /^(?:toc|chapter-nav|page-list|navigation|landmarks)$/u.test(r));
    const heading = /^h[1-6]$/u.test(tag);
    if (heading) indexHeading = false;
    if (!frame.navigation && !frame.definition && !isReference && !backlink) {
      const term = roles.some((r) => /^(?:index-?term|index-term-category|idx-term)$/u.test(r));
      const locator = roles.some((r) => /^(?:index-?locator|index-page|idx-locator)$/u.test(r));
      const entry = roles.some((r) => INDEX_ROW.test(r));
      frame.inIndex =
        parent?.inIndex ||
        roles.some((r) => INDEX_GROUP.test(r)) ||
        (block && INDEX_GROUP.test(id?.toLowerCase() ?? "")) ||
        entry;
      if (parent?.row) frame.row = parent.row;
      if (tag === "dd" && parent?.lastTerm && (frame.inIndex || scan.rows.has(parent.lastTerm))) {
        frame.row = parent.lastTerm;
        (frame.row.descriptions ??= []).push(span);
      } else if (
        /^(?:p|li|dt|dd)$/u.test(tag) ||
        (tag === "div" && (frame.inIndex || indexHeading)) ||
        (block && (entry || term || locator))
      ) {
        const row: IndexRow = { span, pages: [], seeAlso: [] };
        if (frame.row) row.parent = frame.row;
        frame.row = row;
        if (tag === "dt" && parent) parent.lastTerm = row;
        if (frame.inIndex || indexHeading) scan.rows.add(row);
      }
      // "index-term" on a forward link in prose names the referenced term.
      // Do not also turn its enclosing sentence into a definition.
      const title = term && (!isLink || frame.inIndex);
      if ((title || locator) && !frame.row && frame.block) {
        frame.row = { span: frame.block, pages: [], seeAlso: [] };
        if (parent) parent.row = frame.row;
      }
      const row = frame.row;
      if (row && (title || locator)) scan.rows.add(row);
      if ((title || tag === "dt") && row) row.term = span;
      frame.term = (title && !block) || !!parent?.term;
      const see = roles.some((r) => /^(?:index-see|index-see-also)$/u.test(r));
      if (see && row) row.seeAlso.push(span);
      if (parent?.locator && !isLink) frame.locator = parent.locator;
      else if (locator || (isLink && row && scan.rows.has(row) && !frame.term && !see)) {
        // Prefer the clickable child over a wrapper containing separators or
        // several independent links. Keep each distinct href in source order.
        if (parent?.locator && row?.pages.at(-1) === parent.locator) row.pages.pop();
        frame.locator = { span, explicit: locator || !!parent?.locator };
        row?.pages.push(frame.locator);
      }
      if (isLink && frame.locator) frame.locator.target = target;
      const pageId = PAGE_ID.exec(id ?? "")?.[1];
      const page = roles.some((r) => /^(?:page-?break|page-number|pagenum)$/u.test(r))
        ? attrs["aria-label"] ||
          attrs["title"] ||
          attrs["data-page"] ||
          pageId ||
          /[0-9０-９]+$/u.exec(id ?? "")?.[0] ||
          ""
        : pageId;
      if ((id || page !== undefined) && !heading) {
        scan.anchors.push({
          span,
          ...(id && { id }),
          ...(page !== undefined && { page }),
          ...(row && { row }),
        });
      }
    }
    // Keep return controls on plain blocks too. Their role may only be known
    // after a reference in a later document has been scanned.
    const owner = frame.definition?.span ?? frame.block;
    if (target && owner) {
      (owner.returns ??= []).push({
        span,
        target,
        explicit: backlink || REF_ID.test(target.fragment ?? ""),
      });
    }
    if (
      !frame.definition &&
      !backlink &&
      (isReference || (isLink && (frame.link || marked || target?.fragment)))
    ) {
      if (!frame.link) {
        frame.link = {
          span,
          id: id ?? parent?.id ?? null,
          target,
          explicit: isReference || marked,
          alt: attrs["aria-label"] ?? attrs["title"] ?? "",
          navigation: frame.navigation,
          locator: !!frame.locator || !!frame.term,
        };
        scan.links.push(frame.link);
      } else {
        frame.link.target ??= target;
        frame.link.id ??= id ?? null;
        frame.link.explicit ||= isReference || marked;
      }
    }
  }

  function close(tag: string) {
    const frame = stack.pop();
    closed = frame?.span;
    if (!frame?.span) return;
    const { span, id } = frame;
    span.end = scan.text.length;
    span.endUtf16 = offset;
    if (/^h[1-6]$/u.test(tag)) {
      indexHeading =
        !frame.navigation &&
        /^(?:(?:人名|主题|主題|名词|名詞|关键词)?索引|(?:subject |name )?index)$/iu.test(
          scan.text.slice(span.start, span.end).trim(),
        );
    }
    if (frame.row?.span === span && frame.row.parent && scan.rows.has(frame.row)) {
      frame.row.parent.childrenStart ??= span.start;
    }
    if (
      id &&
      !frame.definition &&
      !frame.link &&
      frame.block &&
      /^(?:p|li|dd|aside|div)$/u.test(frame.block.tag)
    ) {
      // An empty anchor can only name the beginning of a self-contained
      // paragraph. Never promote an enclosing section or a mid-prose anchor.
      const range = frame.block;
      if (
        span === range ||
        (tag === "a" && span.end === span.start && !scan.text.slice(range.start, span.start).trim())
      ) {
        addTarget(scan, id, {
          span: range,
          fragment: id,
          kind: "footnote",
          marked: false,
        });
      }
    }

    if (BLOCK.test(tag)) lineBreak();
  }

  // sanitize-html reports this position in its escaped output, even for
  // empty anchors. Never match later by searching for repeated note text.
  function recordPosition({ tagPosition }: { tagPosition: number }) {
    if (closed) closed.htmlStart = tagPosition;
    return false;
  }

  // Index source blocks once, ignoring indentation and empty wrappers.
  function content(block: Span | undefined) {
    const last = scan.paragraphs.at(-1);
    if (last?.start === paragraphStart) last.end = scan.text.length;
    else scan.paragraphs.push({ block, start: paragraphStart, end: scan.text.length });
  }

  function text(value: string) {
    if (stack.at(-1)?.blocked) return;
    offset += value.replace(/\s/gu, "").length;
    scan.text += value.replaceAll("\0", "\uFFFD");
    if (value.trim()) content(stack.at(-1)?.block);
  }

  function image(src: string, attrs: Record<string, string>) {
    const alt = attrs["alt"] ?? "";
    const frame = stack.at(-1);
    if (!frame || frame.blocked) return;
    content(frame.block);
    // Image alt describes the asset. It is neither a printed marker nor evidence for matching a definition.
    scan.images.push({
      src,
      alt,
      link: frame.link,
      role: frame.imageRole,
      position: scan.text.length,
    });
  }

  return { scan, open, close, text, image, recordPosition };
}

// A numbered paragraph belongs to a printed series only immediately under
// a dedicated heading. Ordinary prose ends the series, even without another h2.
function indexDefinitions(scan: Scan) {
  const ordered = scan.definitions.sort((a, b) => a.span.start - b.span.start);
  let heading: Span | undefined;
  let next = 0;
  for (const { block } of scan.paragraphs) {
    if (!block) {
      heading = undefined;
      continue;
    }
    while (next < ordered.length && ordered[next]!.span.end <= block.start) next++;
    const def = ordered[next];
    const covered = def && def.span.start < block.end && def.span.end > block.start;
    if (/^h[1-6]$/u.test(block.tag)) {
      const title = scan.text.slice(block.start, block.end).trim();
      heading = !covered && NOTE_HEADING.test(title) ? block : undefined;
      continue;
    }
    if (!heading) continue;
    if (covered && (def.span.start > block.start || def.span.end < block.end)) {
      heading = undefined;
      continue;
    }
    if (!covered) {
      const label =
        block.tag === "p" && !block.composite
          ? /^\s*(\[\d{1,5}\])\s*(?=\S)/u.exec(scan.text.slice(block.start, block.end))?.[1]
          : undefined;
      if (!label) {
        heading = undefined;
        continue;
      }
      const group = scan.printed.get(label) ?? [];
      group.push({ span: block, label, fragment: null, kind: "endnote", marked: true });
      scan.printed.set(label, group);
    }
    if (scan.headings.at(-1) !== heading) scan.headings.push(heading);
  }
  if (scan.printed.size) {
    for (const group of scan.printed.values()) ordered.push(...group);
    ordered.sort((a, b) => a.span.start - b.span.start);
  }
}

function sourcePosition(scan: Scan, position: number) {
  let lo = 0;
  let hi = scan.paragraphs.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (scan.paragraphs[mid]!.start <= position) lo = mid + 1;
    else hi = mid;
  }
  const paragraph = scan.paragraphs[lo - 1];
  if (!paragraph || position > paragraph.end) return;
  const offset = scan.text.slice(paragraph.start, position).replaceAll("\0", "").length;
  return { index: lo - 1, offset };
}

type Sources = Map<string, Map<string, Target>>;

// Compact offsets are shared with staged.locations(). Account for removed
// notes once, before separateDefinitions rewrites the surviving link spans.
function printIndex(scan: Scan, referenced: Set<string> | undefined) {
  const entries: IndexEntry[] = [];
  const targets: IndexTarget[] = [];
  const rows = new Map<IndexRow, number>();
  const removed = [...scan.headings, ...scan.definitions.map((d) => d.span)].sort(
    (a, b) => a.start - b.start,
  );
  let skipped = 0;
  const cuts = removed.map((span) => {
    skipped += span.endUtf16 - span.startUtf16;
    return { span, skipped };
  });
  function position(span: Span) {
    let lo = 0;
    let hi = cuts.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (cuts[mid]!.span.start <= span.start) lo = mid + 1;
      else hi = mid;
    }
    const cut = cuts[lo - 1];
    if (cut && span.start < cut.span.end) return;
    return span.startUtf16 - (cut?.skipped ?? 0);
  }
  const content = (s: Span) => scan.text.slice(s.start, s.end).trim();
  const length = (s: string) => s.replace(/[\s\0]/gu, "").length;
  for (const row of scan.rows) {
    const startUtf16 = position(row.span);
    if (startUtf16 === undefined) continue;
    const end = row.childrenStart ?? row.descriptions?.at(-1)?.end ?? row.span.end;
    const raw = scan.text.slice(row.span.start, end);
    const text = raw
      .replaceAll("\0", "\n")
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean)
      .join("\n");
    if (!text) continue;
    const pages: IndexMark[] = [];
    const locators: Span[] = [];
    let prefix = raw;
    for (const { span, target, explicit } of row.pages) {
      const label = content(span);
      const at = position(span);
      if (!label || at === undefined || span.end > end) continue;
      if (!explicit && (!target?.fragment || !PAGE_LABEL.test(label))) continue;
      if (!pages.length) prefix = raw.slice(0, span.start - row.span.start);
      locators.push(span);
      pages.push({ startUtf16: at, label, ...(target !== undefined && { target }) });
    }
    // A plain printed list is meaningful only inside a recognized index.
    // Keep individual occurrences, including duplicate numbers and ranges.
    if (!row.pages.length) {
      const tokens = [...raw.matchAll(/[^\s,，、;；]+/gu)];
      let first = tokens.length;
      while (first && PAGE_LABEL.test(tokens[first - 1]![0])) first--;
      if (first && first < tokens.length) {
        prefix = raw.slice(0, tokens[first]!.index);
        let cursor = prefix.length;
        let at = startUtf16 + length(prefix);
        for (const token of tokens.slice(first)) {
          at += length(raw.slice(cursor, token.index));
          pages.push({ startUtf16: at, label: token[0] });
          at += token[0].length;
          cursor = token.index + token[0].length;
        }
      }
    }
    const seeAlso = row.seeAlso.map(content).filter(Boolean);
    if (!row.term && !pages.length && !seeAlso.length) continue;
    if (row.seeAlso.length) prefix = prefix.slice(0, row.seeAlso[0]!.start - row.span.start);
    const term =
      row.term && (row.term !== row.span || row.descriptions)
        ? content(row.term)
        : prefix.replace(/[\s,，、;；:：.·…]+$/gu, "").trim();
    if (!term || /^(?:第.+[章节節]|chapter\s+\d+)$/iu.test(term)) continue;
    for (const span of locators) span.indexed = true;
    if (row.term) row.term.indexed = true;
    const parent = row.parent && rows.get(row.parent);
    rows.set(row, entries.length);
    entries.push({
      term,
      text,
      startUtf16: row.term ? (position(row.term) ?? startUtf16) : startUtf16,
      endUtf16: startUtf16 + length(raw),
      pages,
      seeAlso,
      ...(parent !== undefined && { parent }),
    });
  }
  for (const { span, id, page, row } of scan.anchors) {
    const entry = row && rows.get(row);
    if (page === undefined && (!id || (entry === undefined && !referenced?.has(id)))) continue;
    let startUtf16 = position(span);
    if (startUtf16 === undefined) continue;
    const endUtf16 = startUtf16 + span.endUtf16 - span.startUtf16;
    const printedPageLabel = page === undefined ? undefined : page.trim() || content(span);
    // A visible pagebreak glyph is not itself the passage for the dialog.
    if (printedPageLabel && !BLOCK.test(span.tag) && PAGE_LABEL.test(content(span)))
      startUtf16 = endUtf16;
    targets.push({
      fragment: id ?? null,
      startUtf16,
      endUtf16,
      ...(entry !== undefined && { entry }),
      ...(printedPageLabel && { printedPageLabel }),
    });
  }
  return { indexEntries: entries, indexTargets: targets, rows };
}

// The reader counts only outer prose blocks (p, li, ...). Give text-only
// definition lists and div entries the same paragraph boundaries before
// separateDefinitions computes the final reference and image positions.
function wrapIndexRows(chapter: EpubChapter, scan: Scan, rows: Iterable<IndexRow>) {
  const html = chapter.html;
  const insertions: { at: number; tag: string }[] = [];
  for (const row of rows) {
    for (const span of [row.span, ...(row.descriptions ?? [])]) {
      const start = span.htmlStart;
      if (start === undefined || span.composite || !/^(?:div|dt|dd)$/u.test(span.tag)) continue;
      const open = html.indexOf(">", start) + 1;
      const close = html.indexOf("</" + span.tag + ">", open);
      if (open > start && close > open)
        insertions.push({ at: open, tag: "<p>" }, { at: close, tag: "</p>" });
    }
  }
  if (!insertions.length) return;
  insertions.sort((a, b) => a.at - b.at);
  const markers = [...scan.links, ...scan.definitions]
    .map(({ span }) => span)
    .concat(scan.headings)
    .filter((s) => s.htmlStart !== undefined)
    .sort((a, b) => a.htmlStart! - b.htmlStart!);
  const parts: string[] = [];
  let cursor = 0,
    delta = 0,
    next = 0;
  for (const { at, tag } of insertions) {
    while (next < markers.length && markers[next]!.htmlStart! < at) {
      markers[next++]!.htmlStart! += delta;
    }
    parts.push(html.slice(cursor, at), tag);
    cursor = at;
    delta += tag.length;
  }
  while (next < markers.length) markers[next++]!.htmlStart! += delta;
  chapter.html = parts.join("") + html.slice(cursor);
}

function noteFrom(scan: Scan, def: Definition, sources: Sources): EpubNote {
  const backlinks: Target[] = [];
  const seen = new Set<string>();
  const { span } = def;
  let cursor = span.start;
  if (def.label) cursor = scan.text.indexOf(def.label, cursor) + def.label.length;
  let text = "";
  let first: number | undefined;
  let last: number | undefined;
  function append(end: number) {
    const part = scan.text.slice(cursor, end).replaceAll("\0", "\n");
    text += part;
    if (part.trim()) {
      first ??= end - part.trimStart().length;
      last = cursor + part.trimEnd().length;
    }
  }
  for (const { target, span: link, explicit } of span.returns ?? []) {
    // Ordinary hyperlinks inside a note are prose. Exclude only return controls.
    const forward = target.fragment && sources.get(target.path)?.get(target.fragment);
    if (
      !explicit &&
      !(
        forward &&
        forward.path === scan.path &&
        forward.fragment &&
        scan.targets.get(forward.fragment)?.includes(def)
      )
    )
      continue;
    if (link.start < cursor || link.end > span.end) continue;
    append(link.start);
    cursor = link.end;
    const key = target.path + "\0" + (target.fragment ?? "");
    if (!seen.has(key)) backlinks.push(target);
    seen.add(key);
  }
  append(span.end);
  const start = first === undefined ? undefined : sourcePosition(scan, first);
  const end = last === undefined ? undefined : sourcePosition(scan, last);
  const chapter = scan.chapterIndex;
  const definitionLocation =
    chapter !== null && start && end
      ? {
          chapterKey: "chapter-" + chapter,
          chapterIndex: chapter - 1,
          startParagraphIndex: start.index,
          endParagraphIndex: end.index,
          startUtf16: start.offset,
          endUtf16: end.offset,
        }
      : undefined;
  return {
    path: scan.path,
    fragment: def.fragment,
    chapterIndex: chapter,
    ...(definitionLocation && { definitionLocation }),
    kind: def.kind,
    startUtf16: span.startUtf16,
    endUtf16: span.endUtf16,
    backlinks,
    text: text
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .join("\n"),
  };
}

// A TOC may split one document into several chapters. Index the original path
// and fragment, never a bare label shared by unrelated chapters.
export function attachEpubAnnotations(
  chapters: EpubChapter[],
  scans: Scan[],
  finishBody: (chapter: EpubChapter, scan: Scan) => void,
) {
  const documents = new Map<string, Scan[]>();
  const sources: Sources = new Map();
  const referenced = new Map<string, Set<string>>();
  for (const scan of scans) {
    const segments = documents.get(scan.path) ?? [];
    segments.push(scan);
    documents.set(scan.path, segments);
    const ids = sources.get(scan.path) ?? new Map<string, Target>();
    for (const link of scan.links) {
      if (link.id && link.target) ids.set(link.id, link.target);
      if (link.target?.fragment && link.locator) {
        const fragments = referenced.get(link.target.path) ?? new Set<string>();
        fragments.add(link.target.fragment);
        referenced.set(link.target.path, fragments);
      }
    }
    sources.set(scan.path, ids);
  }

  // A publisher may mark only the reference, leaving a plain id on the
  // definition. Resolve these before projecting any chapter, even backwards.
  const promoted = new Set<Span>();
  for (const scan of scans) {
    for (const link of scan.links) {
      const { target, span, id } = link;
      if (!target?.fragment || link.locator || link.navigation) continue;
      const fragment = target.fragment;
      const noteId = NOTE_ID.test(fragment) && !/^[_-]*n[-_.:]*\d/iu.test(fragment);
      if (!link.explicit && !noteId) continue;
      const marker =
        noteId &&
        /^(?:\[\d+\]|\d+|[①-⑳*†‡])$/u.test(
          scan.text.slice(span.start, span.end).trim() || link.alt,
        );
      const matches = (documents.get(target.path) ?? []).flatMap((doc) =>
        (doc.targets.get(fragment) ?? []).map((def) => ({ doc, def })),
      );
      // An id alone is not permission to discard a paragraph. In particular
      // n1, n2, ... are also common paragraph ids in ordinary navigation.
      if (matches.length !== 1) continue;
      const { doc, def } = matches[0]!;
      const block = def.span;
      if (def.marked || promoted.has(block) || block.composite || block.start === block.end)
        continue;
      if (doc === scan && block.start <= span.start && block.end >= span.end) continue;
      const reciprocal =
        id &&
        block.returns?.some(
          (link) => link.target.path === scan.path && link.target.fragment === id,
        );
      if (
        !reciprocal &&
        !marker &&
        !(link.explicit && (block.tag === "aside" || NOTE_ID.test(fragment)))
      )
        continue;
      def.marked = true;
      promoted.add(block);
      doc.definitions.push(def);
    }
  }
  const cache = new Map<Definition, EpubNote>();
  const indexes = new Map<Scan, Pick<EpubChapterSemantics, "indexEntries" | "indexTargets">>();
  const indexFragments = new Map<string, Map<string, "term" | "page">>();
  for (const scan of scans) {
    indexDefinitions(scan);
    scan.definitions = scan.definitions.filter((def) => {
      const note = noteFrom(scan, def, sources);
      // An image-only box cannot be represented by a text note. Leave its
      // original content in place if separation would lose it.
      if (!note.text || def.span.htmlStart === undefined) {
        def.marked = false;
        return false;
      }
      cache.set(def, note);
      return true;
    });
    if (scan.chapterIndex !== null) {
      const { rows, ...index } = printIndex(scan, referenced.get(scan.path));
      indexes.set(scan, index);
      const fragments = indexFragments.get(scan.path) ?? new Map<string, "term" | "page">();
      for (const { fragment, entry, printedPageLabel } of index.indexTargets) {
        if (!fragment) continue;
        if (entry !== undefined) fragments.set(fragment, "term");
        else if (printedPageLabel) fragments.set(fragment, "page");
      }
      indexFragments.set(scan.path, fragments);
      const chapter = chapters[scan.chapterIndex - 1]!;
      wrapIndexRows(chapter, scan, rows.keys());
      finishBody(chapter, scan);
    }
  }

  for (const scan of scans) {
    const chapterIndex = scan.chapterIndex;
    if (chapterIndex === null) continue;
    const chapter = chapters[chapterIndex - 1]!;
    const snapshot: EpubChapterSemantics = {
      version: 1,
      chapterIndex,
      path: scan.path,
      references: [],
      notes: [],
      endnotes: [],
      images: [],
      ...indexes.get(scan),
      indexLinks: [],
    };
    const indices = new Map<Definition, number>();
    const references = new Map<Link, number>();
    function intern(definition: Definition) {
      const previous = indices.get(definition);
      if (previous !== undefined) return previous;
      const index = snapshot.notes.push(cache.get(definition)!) - 1;
      indices.set(definition, index);
      return index;
    }

    for (const definition of scan.definitions) snapshot.endnotes.push(intern(definition));
    for (const link of scan.links) {
      const { span, id, target } = link;
      if (link.navigation || span.indexed) continue;
      // A stand-alone locator (e.g. a page list without an enclosing
      // term) still has a clickable label. Never resolve it as a footnote.
      if (link.locator) {
        const label = scan.text.slice(span.start, span.end).trim();
        if (target?.fragment && PAGE_LABEL.test(label)) {
          snapshot.indexLinks!.push({ target, label, startUtf16: span.startUtf16 });
        }
        continue;
      }
      const candidates = link.printed?.filter((def) => def.marked).map(intern) ?? [];
      if (target) {
        for (const doc of documents.get(target.path) ?? []) {
          const definitions = target.fragment
            ? (doc.targets.get(target.fragment) ?? [])
            : doc.definitions;
          for (const def of definitions) {
            if (!def.marked) continue;
            if (scan === doc && def.span.start <= span.start && def.span.end >= span.end) continue;
            candidates.push(intern(def));
          }
        }
      }
      if (!link.explicit && !candidates.length) {
        if (target?.fragment) {
          const label = scan.text.slice(span.start, span.end).trim();
          const kind = indexFragments.get(target.path)?.get(target.fragment);
          const page = (kind === "page" || PAGE_ID.test(target.fragment)) && PAGE_LABEL.test(label);
          if (label && (kind === "term" || page)) {
            snapshot.indexLinks!.push({
              target,
              label,
              startUtf16: span.startUtf16,
              termLink: kind === "term",
            });
          }
        }
        continue;
      }
      references.set(link, snapshot.references.length);
      snapshot.references.push({
        id,
        target,
        candidates,
        label:
          link.label ??
          (scan.text.slice(span.start, span.end).replaceAll("\0", "\n").trim() || link.alt),
        startUtf16: span.startUtf16,
        endUtf16: span.endUtf16,
        sourceLocation: link.sourceLocation ?? null,
        status: !candidates.length ? "missing" : candidates.length === 1 ? "resolved" : "ambiguous",
      });
    }

    const assets = new Map(chapter.images.map(({ src, href }) => [src, href]));
    for (const [order, { src, alt, link, role, position }] of scan.images.entries()) {
      const path = assets.get(src);
      if (!path) continue;
      const reference = link ? (references.get(link) ?? null) : null;
      const inWord =
        /^\p{Script=Han}$/u.test(alt) &&
        (/\p{Script=Han}$/u.test(scan.text.slice(Math.max(0, position - 2), position)) ||
          /^\p{Script=Han}/u.test(scan.text.slice(position, position + 2)));
      snapshot.images.push({
        order,
        occurrence: snapshot.images.length,
        path,
        alt,
        reference,
        semantic:
          reference !== null ? "note-marker" : (role ?? (inWord ? "glyph" : "illustration")),
      });
    }
    chapter.semantics = snapshot;
  }
}

import { Unzip, UnzipInflate } from "fflate";
import sanitizeHtml from "sanitize-html";
import {
  attachEpubAnnotations,
  createEpubAnnotationScan,
  type EpubChapterSemantics,
} from "./epub-annotations.ts";

/**
 * 07 §4 R2 — the original EPUB package must never become a reader-visible
 * media asset. The pipeline splits it into sanitized HTML5 chapters plus
 * illustrations carrying a chapter index, so access can be gated per reading progress.
 */

export interface EpubImage {
  /** Resolved archive path (unique per image). */
  href: string;
  /** Original src exactly as written in the chapter HTML. */
  src: string;
  bytes: Uint8Array;
  mimeType: string;
}

export interface EpubChapter {
  index: number;
  title: string;
  html: string;
  images: EpubImage[];
  /** EPUB only. Other formats share the same chapter ingestion contract. */
  semantics?: EpubChapterSemantics;
}

const ALLOWED_TAGS = new Set([
  "a",
  "abbr",
  "article",
  "aside",
  "b",
  "blockquote",
  "br",
  "caption",
  "cite",
  "code",
  "col",
  "colgroup",
  "dd",
  "del",
  "div",
  "dl",
  "dt",
  "em",
  "figcaption",
  "figure",
  "footer",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "i",
  "img",
  "ins",
  "li",
  "mark",
  "ol",
  "p",
  "pre",
  "q",
  "rp",
  "rt",
  "ruby",
  "s",
  "section",
  "small",
  "span",
  "strong",
  "sub",
  "sup",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "tr",
  "u",
  "ul",
]);

const VOID_TAGS = new Set(["br", "hr", "img", "col"]);

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  apos: "'",
  bull: "•",
  colon: ":",
  copy: "©",
  dagger: "†",
  deg: "°",
  divide: "÷",
  emsp: "\u2003",
  ensp: "\u2002",
  frasl: "⁄",
  gt: ">",
  hellip: "…",
  infin: "∞",
  laquo: "«",
  ldquo: "“",
  lpar: "(",
  lsaquo: "‹",
  lsquo: "‘",
  lt: "<",
  mdash: "—",
  middot: "·",
  minus: "−",
  nbsp: "\u00a0",
  ndash: "–",
  newline: "\n",
  para: "¶",
  permil: "‰",
  plusmn: "±",
  prime: "′",
  quot: '"',
  raquo: "»",
  rdquo: "”",
  reg: "®",
  rpar: ")",
  rsaquo: "›",
  rsquo: "’",
  sect: "§",
  sol: "/",
  tab: "\t",
  thinsp: "\u2009",
  times: "×",
  trade: "™",
};

function codePointOrEmpty(value: number): string {
  if (!Number.isInteger(value) || value <= 0 || value > 0x10ffff) return "";
  if (value >= 0xd800 && value <= 0xdfff) return "";
  return String.fromCodePoint(value);
}

/**
 * Decodes every entity the HTML tokenizer would decode in one pass. Named
 * entities are matched by the same regex as numeric ones, so `&amp;#106;`
 * stays literal instead of being decoded twice.
 */
export function decodeHtmlEntities(value: string): string {
  return value.replace(
    /&(?:#x([0-9a-f]{1,6})|#([0-9]{1,7})|([a-zA-Z][a-zA-Z0-9]{1,31}));/gu,
    (match, hex: string | undefined, decimal: string | undefined, name: string | undefined) => {
      if (hex) return codePointOrEmpty(Number.parseInt(hex, 16));
      if (decimal) return codePointOrEmpty(Number.parseInt(decimal, 10));
      if (name === "Dagger") return "‡";
      if (name === "Prime") return "″";
      const decoded = NAMED_ENTITIES[(name ?? "").toLowerCase()];
      return decoded ?? match;
    },
  );
}

function escapeAttribute(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

const URL_SCHEME = /^([a-z][a-z0-9+.-]*):/iu;

/**
 * URL policy for sanitized EPUB content. Links may leave the site over
 * http(s)/mailto; images only ever resolve into the archive. Everything with an
 * obfuscated scheme (numeric entities, `&colon;`, tabs) is decoded first and
 * then checked after stripping C0 controls and whitespace.
 */
function isSafeUrl(value: string, kind: "link" | "image"): boolean {
  const compact = value.replace(/[\u0000-\u0020\u007f]+/gu, "");
  if (compact.length === 0) return false;
  if (compact.startsWith("//")) return false;
  const scheme = URL_SCHEME.exec(compact)?.[1]?.toLowerCase();
  if (!scheme) return kind === "image";
  if (kind === "image") return false;
  return scheme === "http" || scheme === "https" || scheme === "mailto";
}

/**
 * Calibre and common EPUB producers wrap raster cover images in an `<svg><image xlink:href="..."/></svg>`.
 * Unwrap pure local raster image references into `<img>` before `<svg>` is stripped so cover pages
 * retain their illustration without ever permitting inline SVG markup or `.svg` assets.
 */
function unwrapSvgRasterImages(html: string): string {
  return html.replace(/<svg\b[^>]*>([\s\S]*?)<\/svg\s*>/giu, (_match, inner: string) => {
    if (/<script\b/iu.test(inner)) return "";
    const images: string[] = [];
    for (const imageTag of inner.matchAll(/<image\b[^>]*>/giu)) {
      const href = attrValue(imageTag[0], "xlink:href") ?? attrValue(imageTag[0], "href");
      if (!href || !isSafeUrl(href, "image")) continue;
      if (/\.svgz?(?:[?#].*)?$/iu.test(href.trim())) continue;
      images.push(`<img src="${escapeAttribute(href)}" alt="封面" />`);
    }
    return images.join("");
  });
}

/**
 * Balances HTML5 tags so fragments sliced out of an XHTML container never leave
 * unclosed wrappers (`<div>`, `<section>`, `<blockquote>`) or stray closing tags.
 */
function balanceHtmlTags(html: string): string {
  const stack: string[] = [];
  const out: string[] = [];
  const tokenPattern = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)([^<>]*?)(\/?)>/gu;
  let lastIndex = 0;

  for (const match of html.matchAll(tokenPattern)) {
    const start = match.index ?? 0;
    if (start > lastIndex) out.push(html.slice(lastIndex, start));
    lastIndex = start + match[0].length;

    const closing = match[1] === "/";
    const name = (match[2] ?? "").toLowerCase();
    const attrs = match[3] ?? "";
    const selfClosing = match[4] === "/";

    if (VOID_TAGS.has(name)) {
      if (!closing) out.push(`<${name}${attrs} />`);
      continue;
    }

    if (closing) {
      const found = stack.lastIndexOf(name);
      if (found < 0) {
        // Stray closing tag from before a split boundary: drop it cleanly.
        continue;
      }
      while (stack.length - 1 >= found) {
        const top = stack.pop()!;
        out.push(`</${top}>`);
      }
      continue;
    }

    if (selfClosing) {
      // XHTML empty non-void elements (`<a id="x"/>`, `<div/>`, `<span/>`) would break HTML5 parsing
      // if left self-closed. Drop bare empty anchors/spans/divs so they never swallow following text.
      if (name === "a" || name === "span" || name === "div" || name === "p") {
        continue;
      }
      out.push(`<${name}${attrs}></${name}>`);
      continue;
    }

    // HTML5 forbids nested `<p>`; close an open `<p>` before opening another block element.
    if (
      stack[stack.length - 1] === "p" &&
      /^(?:p|div|section|article|aside|header|footer|blockquote|h[1-6]|ul|ol|table|pre|figure|hr)$/u.test(
        name,
      )
    ) {
      stack.pop();
      out.push("</p>");
    }

    stack.push(name);
    out.push(`<${name}${attrs}>`);
  }

  if (lastIndex < html.length) out.push(html.slice(lastIndex));
  while (stack.length > 0) {
    out.push(`</${stack.pop()!}>`);
  }
  return out.join("");
}

const NON_TEXT_TAGS = new Set([
  "script",
  "style",
  "textarea",
  "option",
  "noscript",
  "iframe",
  "object",
  "embed",
  "svg",
  "math",
  "template",
  "head",
]);

/** Removes scripts, styles, embedded frames, inline CSS/event handlers, and repairs XHTML self-closing tags. */
export function sanitizeEpubHtml(input: string): string {
  return cleanChapter(input);
}

function cleanChapter(input: string, trace?: ReturnType<typeof createEpubAnnotationScan>): string {
  const prepped = unwrapSvgRasterImages(input.replace(/<!--[\s\S]*?-->/gu, ""));
  const html = sanitizeHtml(prepped, {
    allowedTags: [...ALLOWED_TAGS],
    allowedAttributes: {
      "*": ["dir", "lang", "title"],
      a: ["href", "title", "dir", "lang"],
      img: ["src", "alt", "width", "height", "title"],
      td: ["colspan", "rowspan", "scope", "dir", "lang"],
      th: ["colspan", "rowspan", "scope", "dir", "lang"],
      col: ["width"],
      colgroup: ["width"],
    },
    allowedSchemes: ["http", "https", "mailto"],
    allowedSchemesAppliedToAttributes: ["href"],
    allowProtocolRelative: false,
    disallowedTagsMode: "discard",
    parser: { recognizeSelfClosing: true },
    nonTextTags: [...NON_TEXT_TAGS],
    // onOpenTag runs before the URL/attribute transforms. Keep a single
    // tokenizer and a single policy for dropped subtrees and accepted images.
    onOpenTag(tag, attrs) {
      trace?.open(
        tag,
        ALLOWED_TAGS.has(tag) ? attrs : {},
        NON_TEXT_TAGS.has(tag) || attrs["data-bubble-ui"] === "true",
      );
    },
    onCloseTag: trace?.close,
    exclusiveFilter: trace?.recordPosition,
    textFilter(escaped) {
      trace?.text(decodeHtmlEntities(escaped));
      return escaped;
    },
    transformTags: {
      // Don't turn an excluded reader control into prose by stripping its
      // marker on re-sanitization. Template is discarded with its children.
      "*": (tagName, attribs) => ({
        tagName: attribs["data-bubble-ui"] === "true" ? "template" : tagName,
        attribs,
      }),
      a: (tagName, attribs) => {
        if (attribs["data-bubble-ui"] === "true") return { tagName: "template", attribs: {} };
        const next: Record<string, string> = {};
        if (attribs["dir"]) next["dir"] = attribs["dir"];
        if (attribs["lang"]) next["lang"] = attribs["lang"];
        if (attribs["title"]) next["title"] = attribs["title"];
        if (attribs["href"] && isSafeUrl(decodeHtmlEntities(attribs["href"]), "link")) {
          next["href"] = attribs["href"];
        }
        return { tagName, attribs: next };
      },
      img: (tagName, attribs) => {
        if (attribs["data-bubble-ui"] === "true") return { tagName: "template", attribs: {} };
        const src = attribs["src"] ? decodeHtmlEntities(attribs["src"]).trim() : "";
        if (!src || !isSafeUrl(src, "image") || /\.svgz?(?:[?#].*)?$/iu.test(src)) {
          return { tagName: "span", attribs: {} };
        }
        trace?.image(src, attribs);
        const next: Record<string, string> = { src };
        if (attribs["alt"] !== undefined) next["alt"] = attribs["alt"];
        if (attribs["title"]) next["title"] = attribs["title"];
        if (attribs["width"]) next["width"] = attribs["width"];
        if (attribs["height"]) next["height"] = attribs["height"];
        return { tagName, attribs: next };
      },
    },
  });
  // Keep sanitizer positions intact until references in later spine items
  // have identified all the definitions in this document.
  return trace ? html.replaceAll("\0", "\uFFFD") : finishChapter(html);
}

function finishChapter(input: string) {
  let html = balanceHtmlTags(input);
  // Strip empty filler paragraphs, empty spans from dropped imgs, and bare empty anchors/divs.
  let prev = "";
  while (html !== prev) {
    prev = html;
    html = html.replace(/<(?:span|div)><\/(?:span|div)>/giu, "").replace(/<a(?:\s*)><\/a>/giu, "");
  }
  html = html.replace(/<p>(?:&nbsp;|\u00a0|\s|<br\s*\/?>)*<\/p>/giu, "").trim();
  return html;
}

type AnnotationScan = ReturnType<typeof createEpubAnnotationScan>["scan"];

/** Strip whole definition subtrees, including their images and return controls.
 * Only generated markers survive until paragraph cleanup. NUL cannot occur
 * in sanitized XHTML text and is removed before the chapter leaves the splitter. */
function separateDefinitions(chapter: EpubChapter, scan: AnnotationScan) {
  if (!scan.definitions.length && !scan.links.length) {
    chapter.html = finishChapter(chapter.html);
    return;
  }
  const definitions = new Set(scan.definitions.map((def) => def.span.htmlStart));
  for (const heading of scan.headings) definitions.add(heading.htmlStart);
  const links = new Map(scan.links.map((link) => [link.span.htmlStart, link]));
  const raw = chapter.html;
  const parts: string[] = [];
  const images = scan.images;
  scan.images = [];
  scan.links = [];
  let cursor = 0,
    depth = 0,
    image = 0;
  for (const token of raw.matchAll(/<(\/?)([a-z0-9]+)\b[^>]*>/giu)) {
    const tag = token[2]!;
    const closing = !!token[1];
    const skip = depth > 0 || definitions.has(token.index);
    if (tag === "img" && !closing) {
      const slot = images[image++];
      if (!skip && slot) scan.images.push(slot);
    }
    if (skip) {
      if (!depth) parts.push(raw.slice(cursor, token.index));
      if (!VOID_TAGS.has(tag)) depth += closing ? -1 : 1;
      cursor = token.index + token[0].length;
      continue;
    }
    const link = links.get(token.index);
    if (link) {
      parts.push(raw.slice(cursor, token.index), "\0");
      cursor = token.index;
      scan.links.push(link);
    }
  }
  parts.push(raw.slice(cursor));
  let body = finishChapter(parts.join(""));
  // Removing a note can leave nested empty containers. Keep point markers
  // in order, but don't give an otherwise empty paragraph a bubble index.
  let previous;
  do {
    previous = body;
    body = body
      .replace(/<(span|sup|sub|em|strong|b|i|a)\b[^>]*>([\s\0]*)<\/\1>/giu, "$2")
      .replace(
        /<(p|blockquote|li|ol|ul|dl|dd|section|aside|div)\b[^>]*>((?:[\s\0]|<br\s*\/?>)*)<\/\1>/giu,
        (_match, _tag, inside: string) => inside.replace(/[^\0]/gu, ""),
      );
  } while (body !== previous);
  // Empty HTML denotes a retired chapter. A notes-only spine item still has
  // a live snapshot, its own chapter number and possibly cross-chapter links.
  chapter.html =
    body.replaceAll("\0", "").trim() || (scan.definitions.length ? "<section></section>" : "");
  if (images.length !== scan.images.length) {
    const used = new Set(scan.images.map((img) => img.src));
    chapter.images = chapter.images.filter((img) => used.has(img.src));
  }
  const explicit = scan.links;
  scan.links = [];
  let paragraphIndex = 0,
    offsetUtf16 = 0,
    compact = 0,
    marker = 0;
  const whitespace = /\s/gu;
  depth = 0;
  for (const match of body.matchAll(/<[^>]+>|\0|[^<\0]+/gu)) {
    const token = match[0];
    if (token === "\0") {
      const link = explicit[marker++]!;
      scan.links.push(link);
      if (depth) link.sourceLocation = { paragraphIndex, offsetUtf16 };
      const span = link.span;
      span.endUtf16 = compact + span.endUtf16 - span.startUtf16;
      span.startUtf16 = compact;
    } else if (token.startsWith("<")) {
      if (/^<(?:p|blockquote|li|h2|h3|h5|pre)\b/iu.test(token)) {
        if (depth++ === 0) offsetUtf16 = 0;
      } else if (/^<\/(?:p|blockquote|li|h2|h3|h5|pre)>/iu.test(token) && depth && --depth === 0) {
        paragraphIndex++;
      }
    } else {
      const text = decodeHtmlEntities(token);
      if (depth && scan.printed.size) {
        let cursor = 0;
        for (const item of text.matchAll(/\[\d{1,5}\]/gu)) {
          const label = item[0];
          const printed = scan.printed.get(label);
          if (!printed) continue;
          compact += text.slice(cursor, item.index).replace(whitespace, "").length;
          cursor = item.index;
          if ((scan.links.at(-1)?.span.endUtf16 ?? 0) > compact) continue;
          scan.links.push({
            id: null,
            target: null,
            explicit: true,
            alt: "",
            label,
            printed,
            sourceLocation: { paragraphIndex, offsetUtf16: offsetUtf16 + item.index },
            span: {
              tag: "",
              start: 0,
              end: 0,
              startUtf16: compact,
              endUtf16: compact + label.length,
            },
          });
        }
        compact += text.slice(cursor).replace(whitespace, "").length;
      } else compact += text.replace(whitespace, "").length;
      offsetUtf16 += text.length;
    }
  }
}

function attrValue(tag: string, name: string): string | null {
  for (const [, attr, doubleQuoted, singleQuoted] of tag.matchAll(
    /\s([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/gu,
  )) {
    if (attr?.toLowerCase() === name) return decodeHtmlEntities(doubleQuoted ?? singleQuoted ?? "");
  }
  return null;
}

function normalizePath(path: string): string {
  const parts: string[] = [];
  for (const part of path.replace(/\\/g, "/").split("/")) {
    if (part.length === 0 || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return parts.join("/");
}

function decodePercent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function splitHref(href: string): { path: string; fragment: string | null } {
  const hash = href.indexOf("#");
  if (hash < 0) return { path: href.trim(), fragment: null };
  return {
    path: href.slice(0, hash).trim(),
    fragment: decodePercent(href.slice(hash + 1).trim()) || null,
  };
}

function resolveHref(baseDir: string, href: string): string {
  const clean = decodePercent(splitHref(href).path);
  return normalizePath(baseDir.length > 0 ? `${baseDir}/${clean}` : clean);
}

function dirOf(path: string): string {
  const index = path.lastIndexOf("/");
  return index < 0 ? "" : path.slice(0, index);
}

function findEntry(
  entries: ReadonlyMap<string, Uint8Array>,
  rawPath: string,
): { key: string; bytes: Uint8Array } | null {
  const candidates = [normalizePath(rawPath), normalizePath(decodePercent(rawPath))];
  for (const key of candidates) {
    const exact = entries.get(key);
    if (exact) return { key, bytes: exact };
  }
  const lowered = new Set(candidates.map((candidate) => candidate.toLowerCase()));
  for (const [key, bytes] of entries) {
    if (lowered.has(key.toLowerCase())) return { key, bytes };
  }
  return null;
}

function textOf(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]*>/gu, " "))
    .replace(/\s+/gu, " ")
    .trim();
}

function countWords(text: string): number {
  const cjk = (text.match(/[\u3400-\u9fff\uf900-\ufaff]/gu) ?? []).length;
  const latin = (text.replace(/[\u3400-\u9fff\uf900-\ufaff]/gu, " ").match(/[A-Za-z0-9]+/gu) ?? [])
    .length;
  return cjk + latin;
}

interface ManifestItem {
  href: string;
  mediaType: string;
  properties: string;
}

interface TocEntry {
  path: string;
  fragment: string | null;
  title: string;
}

function parseNavToc(xml: string, navKey: string): TocEntry[] {
  const baseDir = dirOf(navKey);
  const tocNavMatch =
    /<nav\b[^>]*(?:epub:type\s*=\s*["'][^"']*\btoc\b[^"']*["']|role\s*=\s*["'][^"']*\bdoc-toc\b[^"']*["'])[^>]*>([\s\S]*?)<\/nav\s*>/iu.exec(
      xml,
    ) ?? /<nav\b[^>]*>([\s\S]*?)<\/nav\s*>/iu.exec(xml);
  const scope = tocNavMatch?.[1] ?? "";
  const entries: TocEntry[] = [];
  for (const match of scope.matchAll(/<a\b[^>]*>([\s\S]*?)<\/a\s*>/giu)) {
    const href = attrValue(match[0], "href");
    if (!href) continue;
    const { path, fragment } = splitHref(href);
    const resolvedPath = path.length > 0 ? resolveHref(baseDir, path) : normalizePath(navKey);
    const title = textOf(match[1] ?? "");
    entries.push({ path: resolvedPath, fragment, title });
  }
  return entries;
}

/**
 * Stack-based NCX `<navPoint>` parser: unlike a non-greedy regex, this handles
 * arbitrarily nested parts/chapters (`<navPoint>...<navPoint>...</navPoint></navPoint>`)
 * in exact document order without dropping child chapters or scrambling labels.
 */
function parseNcxToc(xml: string, baseDir: string): TocEntry[] {
  const entries: TocEntry[] = [];
  const navMap =
    /<(?:[a-zA-Z_][\w.-]*:)?navMap\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z_][\w.-]*:)?navMap\s*>/iu.exec(
      xml,
    )?.[1] ?? xml;

  const tokenRe = /<(\/?)(?:[a-zA-Z_][\w.-]*:)?(navPoint|text|content)\b([^>]*)(\/?)>/giu;
  interface Frame {
    title: string;
    src: string | null;
    emitted: boolean;
  }
  const stack: Frame[] = [];
  let capturingText = false;
  let textStart = 0;

  const emitFrame = (frame: Frame) => {
    if (frame.emitted || !frame.src) return;
    frame.emitted = true;
    const { path, fragment } = splitHref(frame.src);
    if (!path) return;
    entries.push({
      path: resolveHref(baseDir, path),
      fragment,
      title: frame.title,
    });
  };

  for (const match of navMap.matchAll(tokenRe)) {
    const closing = match[1] === "/";
    const tag = (match[2] ?? "").toLowerCase();
    const rawAttrs = match[3] ?? "";
    const selfClosing = match[4] === "/";
    const index = match.index ?? 0;

    if (tag === "navpoint") {
      if (!closing) {
        // Parent navPoint starts its nested children: flush parent entry first in document order.
        const parent = stack[stack.length - 1];
        if (parent) emitFrame(parent);
        stack.push({ title: "", src: null, emitted: false });
      } else {
        const finished = stack.pop();
        if (finished) emitFrame(finished);
      }
      continue;
    }

    const current = stack[stack.length - 1];
    if (!current) continue;

    if (tag === "text") {
      if (!closing && !selfClosing && current.title.length === 0) {
        capturingText = true;
        textStart = index + match[0].length;
      } else if (closing && capturingText) {
        current.title = textOf(navMap.slice(textStart, index));
        capturingText = false;
      }
      continue;
    }

    if (tag === "content" && !closing && current.src === null) {
      const src = attrValue(`<content ${rawAttrs}>`, "src");
      if (src) current.src = src;
    }
  }

  while (stack.length > 0) {
    const frame = stack.pop();
    if (frame) emitFrame(frame);
  }
  return entries;
}

function groupToc(entries: TocEntry[]): Map<string, TocEntry[]> {
  const grouped = new Map<string, TocEntry[]>();
  for (const entry of entries) {
    const key = normalizePath(entry.path).toLowerCase();
    const list = grouped.get(key) ?? [];
    if (!list.some((candidate) => candidate.fragment === entry.fragment)) {
      list.push(entry);
    }
    grouped.set(key, list);
  }
  return grouped;
}

function tocByPath(input: {
  opf: string;
  manifest: Map<string, ManifestItem>;
  entries: ReadonlyMap<string, Uint8Array>;
}): { map: Map<string, TocEntry[]>; navKeys: Set<string> } {
  const navKeys = new Set<string>();
  const navItem = [...input.manifest.values()].find((item) =>
    item.properties.split(/\s+/u).includes("nav"),
  );
  if (navItem) {
    const found = findEntry(input.entries, navItem.href);
    if (found) {
      navKeys.add(found.key.toLowerCase());
      const entries = parseNavToc(new TextDecoder("utf-8").decode(found.bytes), found.key);
      if (entries.length > 0) return { map: groupToc(entries), navKeys };
    }
  }
  const spineTag = /<(?:[a-zA-Z_][\w.-]*:)?spine\b[^>]*>/iu.exec(input.opf)?.[0] ?? "";
  const ncxId = attrValue(spineTag, "toc");
  const ncxItem =
    (ncxId ? input.manifest.get(ncxId) : undefined) ??
    [...input.manifest.values()].find(
      (item) =>
        item.mediaType.toLowerCase() === "application/x-dtbncx+xml" ||
        item.href.toLowerCase().endsWith(".ncx"),
    );
  if (ncxItem) {
    const found = findEntry(input.entries, ncxItem.href);
    if (found) {
      const entries = parseNcxToc(new TextDecoder("utf-8").decode(found.bytes), dirOf(found.key));
      if (entries.length > 0) return { map: groupToc(entries), navKeys };
    }
  }
  return { map: new Map(), navKeys };
}

interface SplitSegment {
  title: string;
  html: string;
}

const HOISTABLE_BLOCK_TAG = /^(?:h[1-6]|p|div|section|article|header)$/iu;

function splitAtFragments(html: string, toc: TocEntry[]): SplitSegment[] {
  if (toc.length < 2) return [{ title: toc[0]?.title ?? "", html }];
  const topEntry = toc.find((entry) => entry.fragment === null) ?? null;
  const fragments = new Map<string, string>();
  for (const entry of toc) {
    if (entry.fragment !== null && !fragments.has(entry.fragment)) {
      fragments.set(entry.fragment, entry.title);
    }
  }
  const anchors: Array<{ index: number; title: string }> = [];
  if (fragments.size > 0) {
    const openBlocks: Array<{ tag: string; index: number; end: number }> = [];
    for (const match of html.matchAll(
      /<!--[\s\S]*?-->|<(\/?)([a-zA-Z][\w:-]*)(?=[\s/>])((?:[^<>'"]|"[^"]*"|'[^']*')*?)(\/?)>/gu,
    )) {
      if (match[0].startsWith("<!--")) continue;
      const start = match.index ?? 0;
      const closing = match[1] === "/";
      const tagName = (match[2] ?? "").toLowerCase();
      const selfClosing = match[4] === "/";

      if (closing) {
        const idx = openBlocks.findLastIndex((b) => b.tag === tagName);
        if (idx >= 0) openBlocks.splice(idx);
        continue;
      }

      const id =
        attrValue(match[0], "id") ?? (tagName === "a" ? attrValue(match[0], "name") : null);
      if (id !== null) {
        const title = fragments.get(id);
        if (title !== undefined) {
          // If the anchor is an inline tag at the very start of an enclosing heading/block
          // (e.g. `<h2><a id="ch2"/>第二章</h2>`), hoist the split point before `<h2>`.
          let splitIndex = start;
          const enclosing = openBlocks[openBlocks.length - 1];
          if (
            enclosing &&
            HOISTABLE_BLOCK_TAG.test(enclosing.tag) &&
            /^[\s\u00a0]*$/u.test(html.slice(enclosing.end, start).replace(/<[^>]*>/gu, ""))
          ) {
            splitIndex = enclosing.index;
          }
          anchors.push({ index: splitIndex, title });
          fragments.delete(id);
          if (fragments.size === 0) break;
        }
      }

      if (!selfClosing && !VOID_TAGS.has(tagName) && HOISTABLE_BLOCK_TAG.test(tagName)) {
        openBlocks.push({ tag: tagName, index: start, end: start + match[0].length });
      }
    }
  }
  anchors.sort((a, b) => a.index - b.index);
  if (topEntry && anchors.length > 0) {
    const firstAnchor = anchors[0];
    if (firstAnchor && firstAnchor.index > 0) {
      const prefixText = textOf(html.slice(0, firstAnchor.index));
      const prefixHasImage = /<img\b/iu.test(html.slice(0, firstAnchor.index));
      if (prefixText.length > 0 || prefixHasImage) {
        anchors.unshift({ index: 0, title: topEntry.title });
      }
    }
  }
  if (anchors.length < 2) return [{ title: topEntry?.title ?? toc[0]?.title ?? "", html }];
  const segments: SplitSegment[] = [];
  for (let index = 0; index < anchors.length; index += 1) {
    const start = index === 0 ? 0 : (anchors[index]?.index ?? 0);
    const end = anchors[index + 1]?.index ?? html.length;
    segments.push({
      title: anchors[index]?.title ?? "",
      html: html.slice(start, end),
    });
  }
  return segments;
}

function collectImages(input: {
  html: string;
  itemHref: string;
  manifest: Map<string, ManifestItem>;
  entries: ReadonlyMap<string, Uint8Array>;
}): EpubImage[] {
  const images: EpubImage[] = [];
  const seen = new Set<string>();
  for (const img of input.html.matchAll(/<img\b[^>]*>/giu)) {
    const src = attrValue(img[0], "src");
    if (!src || seen.has(src)) continue;
    const resolved = resolveHref(dirOf(input.itemHref), src);
    const resolvedLower = resolved.toLowerCase();
    const imageItem =
      [...input.manifest.values()].find(
        (candidate) => candidate.href === resolved && candidate.mediaType.startsWith("image/"),
      ) ??
      [...input.manifest.values()].find(
        (candidate) =>
          candidate.href.toLowerCase() === resolvedLower &&
          candidate.mediaType.startsWith("image/"),
      );
    const imageEntry = findEntry(input.entries, resolved);
    if (!imageItem || !imageEntry) continue;
    // D87: strictly reject SVG vector assets inside EPUB packages.
    const mimeLower = imageItem.mediaType.toLowerCase();
    if (mimeLower.includes("svg") || /\.svgz?(?:[?#].*)?$/iu.test(imageEntry.key)) continue;
    seen.add(src);
    images.push({
      href: imageEntry.key,
      src,
      bytes: imageEntry.bytes,
      mimeType: imageItem.mediaType,
    });
  }
  return images;
}

const GENERIC_TITLES =
  /^(?:unknown|untitled|index_split_\d+|part\d+|chapter\d+|text\d+|calibre.*|xhtml)$/iu;
const TOC_ONLY_TITLE = /^(?:目\s*录|目\s*次|contents|table\s+of\s+contents|toc)$/iu;

function isTocLinkPage(rawBody: string, tocTitle: string): boolean {
  if (/<img\b/iu.test(rawBody)) return false;
  const totalText = textOf(rawBody);
  if (totalText.length === 0) return false;
  const linkTexts = [...rawBody.matchAll(/<a\b[^>]*>([\s\S]*?)<\/a\s*>/giu)].map((m) =>
    textOf(m[1] ?? ""),
  );
  if (linkTexts.length < 4) return false;
  const linkChars = linkTexts.reduce((sum, item) => sum + item.length, 0);
  const ratio = linkChars / Math.max(1, totalText.length);
  if (ratio >= 0.72) return true;
  if (TOC_ONLY_TITLE.test(tocTitle.trim()) && ratio >= 0.45) return true;
  return false;
}

/** 07 §4 R2 — the archive is streamed, never inflated as one whole buffer. */
const READ_SLICE_BYTES = 64 * 1024;
/** Mirrors `uploads/validation.ts` ZIP_MAX_ENTRIES without importing that layer. */
const EPUB_MAX_ENTRIES = 2_000;
/** Safe in-memory cap for serverless EPUB splitting (`128 MiB` protects Vercel Function heap). */
const EPUB_MAX_UNCOMPRESSED_BYTES = 128 * 1024 * 1024;
/** Actual inflated-to-compressed ratio limit (prevents forged central-directory ZIP bombs). */
const EPUB_MAX_EXPANSION_RATIO = 100;
const EPUB_RATIO_FLOOR_BYTES = 10 * 1024 * 1024;
/** Yield to the event loop roughly once per MiB of pushed archive. */
const SLICES_PER_YIELD = 16;

const NOT_A_ZIP_MESSAGE = "EPUB is not a readable ZIP archive";
const TOO_MANY_ENTRIES_MESSAGE = `EPUB has more than ${EPUB_MAX_ENTRIES} entries`;
const TOO_MUCH_DATA_MESSAGE = "EPUB archive expands beyond the size cap";
const DRM_MESSAGE = "EPUB is DRM-protected or font-obfuscated (META-INF/encryption.xml)";

function hasZipSignature(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 4) return false;
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) return false;
  return (bytes[2] === 0x03 && bytes[3] === 0x04) || (bytes[2] === 0x05 && bytes[3] === 0x06);
}

function concatChunks(chunks: readonly Uint8Array[], byteLength: number): Uint8Array {
  if (chunks.length === 1) return chunks[0]!;
  const merged = new Uint8Array(byteLength);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

/**
 * Streams the archive through fflate's `Unzip` decoder in 64 KiB slices and
 * resolves with every finished entry.
 */
async function readArchiveEntries(bytes: Uint8Array): Promise<Map<string, Uint8Array>> {
  if (!hasZipSignature(bytes)) throw new Error(NOT_A_ZIP_MESSAGE);
  const entries = new Map<string, Uint8Array>();
  const archive = new Unzip();
  archive.register(UnzipInflate);

  let failure: Error | null = null;
  let entryCount = 0;
  let expandedBytes = 0;

  archive.onfile = (file) => {
    entryCount += 1;
    if (entryCount > EPUB_MAX_ENTRIES) {
      failure = new Error(TOO_MANY_ENTRIES_MESSAGE);
      throw failure;
    }
    if (normalizePath(file.name).toLowerCase() === "meta-inf/encryption.xml") {
      failure = new Error(DRM_MESSAGE);
      throw failure;
    }
    if ((file.originalSize ?? 0) > EPUB_MAX_UNCOMPRESSED_BYTES - expandedBytes) {
      failure = new Error(TOO_MUCH_DATA_MESSAGE);
      throw failure;
    }
    const directory = file.name.endsWith("/");
    const chunks: Uint8Array[] = [];
    let byteLength = 0;
    file.ondata = (error, chunk, final) => {
      if (error) {
        failure = new Error(NOT_A_ZIP_MESSAGE);
        throw failure;
      }
      expandedBytes += chunk.byteLength;
      const ratioCeiling = Math.max(
        EPUB_RATIO_FLOOR_BYTES,
        bytes.byteLength * EPUB_MAX_EXPANSION_RATIO,
      );
      if (expandedBytes > EPUB_MAX_UNCOMPRESSED_BYTES || expandedBytes > ratioCeiling) {
        failure = new Error(TOO_MUCH_DATA_MESSAGE);
        throw failure;
      }
      if (directory) return;
      if (chunk.byteLength > 0) {
        chunks.push(chunk);
        byteLength += chunk.byteLength;
      }
      if (final) entries.set(normalizePath(file.name), concatChunks(chunks, byteLength));
    };
    file.start();
  };

  try {
    for (let offset = 0; offset < bytes.byteLength; offset += READ_SLICE_BYTES) {
      const end = Math.min(offset + READ_SLICE_BYTES, bytes.byteLength);
      archive.push(bytes.subarray(offset, end), end === bytes.byteLength);
      if (failure) break;
      if ((offset / READ_SLICE_BYTES) % SLICES_PER_YIELD === SLICES_PER_YIELD - 1) {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 0);
        });
      }
    }
  } catch {
    throw failure ?? new Error(NOT_A_ZIP_MESSAGE);
  }
  if (failure) throw failure;
  if (entries.size === 0) throw new Error(NOT_A_ZIP_MESSAGE);
  return entries;
}

const RASTER_IMAGE_PATH = /\.(?:avif|bmp|gif|jpe?g|png|tiff?|webp)(?:[?#].*)?$/iu;

function rasterEntry(
  entries: ReadonlyMap<string, Uint8Array>,
  path: string,
  mediaType = "",
): { key: string; bytes: Uint8Array } | null {
  if (mediaType.toLowerCase().includes("svg") || /\.svgz?(?:[?#].*)?$/iu.test(path)) return null;
  if (!mediaType.toLowerCase().startsWith("image/") && !RASTER_IMAGE_PATH.test(path)) return null;
  return findEntry(entries, path);
}

// Ignore inert XML before interpreting any declaration as public cover permission.
function activeMarkup(xml: string): string {
  return xml.replace(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>/gu, "");
}

function epubPackage(entries: Map<string, Uint8Array>) {
  const container = findEntry(entries, "META-INF/container.xml")?.bytes;
  const rootOpf = [...entries.keys()].find((name) => /^[^/]+\.opf$/iu.test(name));
  if (!container && !rootOpf) throw new Error("EPUB is missing META-INF/container.xml");
  const containerXml = activeMarkup(new TextDecoder().decode(container));
  const rootfile = /<(?:[a-zA-Z_][\w.-]*:)?rootfile\b[^>]*>/iu.exec(containerXml)?.[0] ?? "";
  const opfPath = container ? attrValue(rootfile, "full-path") : rootOpf;
  if (!opfPath) throw new Error("EPUB container has no rootfile");

  const opfEntry = findEntry(entries, opfPath);
  if (!opfEntry) throw new Error(`EPUB rootfile not found: ${opfPath}`);
  const opf = activeMarkup(new TextDecoder().decode(opfEntry.bytes));
  const opfDir = dirOf(opfEntry.key);
  const manifest = new Map<string, ManifestItem>();
  const manifestXml =
    /<(?:[\w.-]+:)?manifest\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?manifest\s*>/iu.exec(opf)?.[1] ?? "";
  let ambiguous = false;
  for (const item of manifestXml.matchAll(/<(?:[\w.-]+:)?item(?=\s)[^>]*>/giu)) {
    const id = attrValue(item[0], "id");
    const href = attrValue(item[0], "href");
    if (!id || !href) continue;
    if (manifest.has(id)) ambiguous = true;
    manifest.set(id, {
      href: resolveHref(opfDir, href),
      mediaType: attrValue(item[0], "media-type") ?? "",
      properties: attrValue(item[0], "properties") ?? "",
    });
  }
  return { entries, opf, opfDir, manifest, ambiguous };
}

type EpubPackage = ReturnType<typeof epubPackage>;

function declaredCover({
  entries,
  opf,
  opfDir,
  manifest,
  ambiguous,
}: EpubPackage): Uint8Array | null {
  if (ambiguous) return null;
  const fromItem = (item: ManifestItem | undefined): Uint8Array | null => {
    if (!item) return null;
    return rasterEntry(entries, item.href, item.mediaType)?.bytes ?? null;
  };

  for (const item of manifest.values()) {
    if (!item.properties.toLowerCase().split(/\s+/u).includes("cover-image")) continue;
    const propertyBytes = fromItem(item);
    if (propertyBytes) return propertyBytes;
  }

  const metadata =
    /<(?:[\w.-]+:)?metadata\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?metadata\s*>/iu.exec(opf)?.[1] ?? "";
  for (const meta of metadata.matchAll(/<(?:[\w.-]+:)?meta(?=\s)[^>]*>/giu)) {
    if ((attrValue(meta[0], "name") ?? "").toLowerCase() !== "cover") continue;
    const metaItem = manifest.get(attrValue(meta[0], "content") ?? "");
    const metaBytes = fromItem(metaItem);
    if (metaBytes) return metaBytes;
  }

  const mediaTypes = new Map<string, string>();
  for (const item of manifest.values()) mediaTypes.set(item.href.toLowerCase(), item.mediaType);
  const guideImage = (path: string) =>
    rasterEntry(entries, path, mediaTypes.get(path.toLowerCase()));
  const guide =
    /<(?:[\w.-]+:)?guide\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?guide\s*>/iu.exec(opf)?.[1] ?? "";
  const covers = [...guide.matchAll(/<(?:[\w.-]+:)?reference(?=\s)[^>]*>/giu)].filter(
    ([tag]) => attrValue(tag, "type")?.toLowerCase() === "cover",
  );
  if (covers.length !== 1) return null;
  const href = attrValue(covers[0]![0], "href");
  if (!href) return null;
  const referencePath = resolveHref(opfDir, href);
  const direct = guideImage(referencePath);
  if (direct) return direct.bytes;
  const page = findEntry(entries, referencePath);
  if (!page) return null;
  const markup = activeMarkup(new TextDecoder().decode(page.bytes));
  // A guide may point into a chapter. Only an image-only page is safe to publish.
  const body =
    /<(?:[\w.-]+:)?body\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?body\s*>/iu.exec(markup)?.[1] ?? markup;
  if (textOf(body) || /<(?:[\w.-]+:)?(?:source|object|video)(?=\s|\/?>)/iu.test(body)) return null;
  // Count tags before resolving URLs. Even a missing second image makes this ambiguous.
  const images = body.matchAll(/<(?:[\w.-]+:)?(?:img|image)(?=\s|\/?>)[^>]*>/giu);
  const image = images.next().value?.[0];
  if (!image || !images.next().done || attrValue(image, "srcset") !== null) return null;
  const sources = [
    attrValue(image, "src"),
    attrValue(image, "xlink:href"),
    attrValue(image, "href"),
  ].filter((value) => value !== null);
  const src = sources[0];
  if (!src || sources.length !== 1 || !isSafeUrl(src, "image")) return null;
  return guideImage(resolveHref(dirOf(page.key), src))?.bytes ?? null;
}

export async function extractEpubCoverImage(bytes: Uint8Array): Promise<Uint8Array | null> {
  const entries = await readArchiveEntries(bytes);
  try {
    return declaredCover(epubPackage(entries));
  } catch {
    return null;
  }
}

export async function splitEpubWithCover(bytes: Uint8Array) {
  const pkg = epubPackage(await readArchiveEntries(bytes));
  const chapters = splitChapters(pkg);
  let cover: Uint8Array | null = null;
  try {
    cover = declaredCover(pkg);
  } catch {
    // Optional cover metadata must never block a readable book.
  }
  const isFixedLayout =
    /<(?:[\w.-]+:)?meta\b[^>]*\bproperty\s*=\s*["']rendition:layout["'][^>]*>\s*pre-paginated\s*</iu.test(
      pkg.opf,
    );
  return { chapters, cover, isFixedLayout };
}

export async function splitEpub(bytes: Uint8Array): Promise<EpubChapter[]> {
  return splitChapters(epubPackage(await readArchiveEntries(bytes)));
}

function splitChapters({ entries, opf, manifest }: EpubPackage): EpubChapter[] {
  const spine =
    /<(?:[a-zA-Z_][\w.-]*:)?spine\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z_][\w.-]*:)?spine\s*>/iu.exec(
      opf,
    )?.[1] ?? "";
  const spineRefs = [...spine.matchAll(/<(?:[a-zA-Z_][\w.-]*:)?itemref\b[^>]*>/giu)]
    .map((match) => ({
      idref: attrValue(match[0], "idref") ?? "",
      linear: (attrValue(match[0], "linear") ?? "yes").toLowerCase(),
    }))
    .filter((entry) => entry.idref.length > 0);
  if (spineRefs.length === 0) throw new Error("EPUB spine is empty");

  const linearRefs = spineRefs.filter((entry) => entry.linear !== "no");
  const activeRefs = linearRefs.length > 0 ? linearRefs : spineRefs;

  const { map: toc, navKeys } = tocByPath({ opf, manifest, entries });

  // Pre-scan `<title>` frequency across spine documents so repeated Calibre book-title
  // `<title>` tags are not mistakenly stamped onto every untitled chapter.
  const docTitleCounts = new Map<string, number>();
  const rawDocs: Array<{
    key: string;
    href: string;
    raw: string;
    body: string;
    docTitle: string;
    tocEntries: TocEntry[];
  }> = [];

  for (const { idref } of activeRefs) {
    const item = manifest.get(idref);
    if (!item || !/xhtml|html|image\/svg|image\/(?:jpeg|png|webp|gif)/iu.test(item.mediaType))
      continue;
    const chapterEntry = findEntry(entries, item.href);
    if (!chapterEntry) continue;
    // Skip the EPUB 3 navigation TOC document itself when other spine documents exist.
    if (activeRefs.length > 1 && navKeys.has(chapterEntry.key.toLowerCase())) continue;
    const raw = /^image\/(?:jpeg|png|webp|gif)$/iu.test(item.mediaType)
      ? `<img src="${escapeAttribute(chapterEntry.key.split("/").at(-1)!)}" />`
      : new TextDecoder("utf-8").decode(chapterEntry.bytes);
    const body = /<body\b[^>]*>([\s\S]*?)<\/body\s*>/iu.exec(raw)?.[1] ?? raw;
    const docTitle = textOf(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/iu.exec(raw)?.[1] ?? "");
    if (docTitle) docTitleCounts.set(docTitle, (docTitleCounts.get(docTitle) ?? 0) + 1);
    const tocEntries =
      toc.get(chapterEntry.key.toLowerCase()) ?? toc.get(item.href.toLowerCase()) ?? [];
    if (activeRefs.length > 1 && isTocLinkPage(body, tocEntries[0]?.title ?? docTitle)) {
      continue;
    }
    rawDocs.push({
      key: chapterEntry.key,
      href: item.href,
      raw,
      body,
      docTitle,
      tocEntries,
    });
  }

  const chapters: EpubChapter[] = [];
  const scans = [];
  for (const doc of rawDocs) {
    const segments = splitAtFragments(doc.body, doc.tocEntries);
    const usableDocTitle =
      doc.docTitle &&
      !GENERIC_TITLES.test(doc.docTitle) &&
      (docTitleCounts.get(doc.docTitle) ?? 0) <= 2
        ? doc.docTitle
        : "";
    for (const segment of segments) {
      const trace = createEpubAnnotationScan(doc.key, chapters.length + 1);
      const html = cleanChapter(segment.html, trace);
      const images = collectImages({ html, itemHref: doc.key, manifest, entries });
      // Drop pure whitespace/empty chapters that carry neither text nor illustrations.
      if (textOf(html).length === 0 && images.length === 0) continue;

      const headingMatch = /<h[1-3]\b[^>]*>([\s\S]*?)<\/h[1-3]\s*>/iu.exec(segment.html);
      const headingText = textOf(headingMatch?.[1] ?? "");
      const cleanTocTitle =
        segment.title && !GENERIC_TITLES.test(segment.title) ? segment.title : "";
      const title =
        cleanTocTitle ||
        headingText ||
        usableDocTitle ||
        (images.length > 0 && textOf(html).length === 0 && chapters.length === 0
          ? "封面"
          : `第${chapters.length + 1}章`);

      scans.push(trace.scan);
      chapters.push({
        index: chapters.length + 1,
        title: title.slice(0, 120),
        html,
        images,
      });
    }
  }
  if (chapters.length === 0) throw new Error("EPUB contains no readable spine chapters");
  // Footnotes often live in linear="no" items. Only follow direct archive
  // references to declared XHTML. Never publish these as additional chapters.
  const auxiliary = new Set(
    [...manifest.values()]
      .filter((item) => /^(?:application\/xhtml\+xml|text\/html)$/iu.test(item.mediaType))
      .map((item) => item.href),
  );
  for (const doc of rawDocs) auxiliary.delete(doc.key);
  for (const { links } of scans.slice()) {
    for (const { target } of links) {
      if (!target || !auxiliary.delete(target.path) || navKeys.has(target.path.toLowerCase()))
        continue;
      const bytes = entries.get(target.path);
      if (!bytes) continue;
      const trace = createEpubAnnotationScan(target.path, null);
      cleanChapter(new TextDecoder().decode(bytes), trace);
      scans.push(trace.scan);
    }
  }
  attachEpubAnnotations(chapters, scans, separateDefinitions);
  return chapters;
}

export function epubWordCount(html: string): number {
  return countWords(textOf(html));
}

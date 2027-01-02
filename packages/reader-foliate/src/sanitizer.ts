import type { ParagraphToken, TextRole } from "@powlshaw/reader-core";
import { isReaderIdentifier, isReaderResource, resolveReaderTarget } from "./protocol.ts";

const tags = new Set(
  "article section nav aside header footer main h1 h2 h3 h4 h5 h6 p div span blockquote pre code b i em strong sup sub br hr ruby rb rt rp ol ul li dl dt dd table thead tbody tfoot tr th td figure figcaption a img small cite q s u abbr time wbr".split(
    " ",
  ),
);
type Leaf = Extract<ParagraphToken, { type: "text" }>;
export interface ChapterElement {
  readonly type: "element";
  readonly tag: string;
  readonly role?: TextRole;
  readonly id?: string;
  /** A local ID or a package document path#ID, never an href to navigate. */
  readonly target?: string;
  readonly image?: string;
  readonly children: readonly ChapterNode[];
}
export type ChapterNode = Leaf | ChapterElement;
export interface SanitizedChapter {
  readonly nodes: readonly ChapterNode[];
  /** Empty markers stay in nodes but have no body or candidate, so lookup reports missing. */
  readonly footnotes: ReadonlyMap<string, readonly ChapterNode[]>;
  /** Original ID (also path#ID when known) -> ordered keys in footnotes. Anonymous notes
   * are listed in footnotes but cannot accidentally satisfy a reference. */
  readonly footnoteCandidates: ReadonlyMap<string, readonly string[]>;
}

function semantic(el: Element, name: string) {
  return [el.getAttribute("epub:type"), el.getAttribute("role")].some((value) =>
    value
      ?.toLowerCase()
      .split(/\s+/)
      .some((word) => word === name || word === "doc-" + name),
  );
}

function blank(node: ChapterNode) {
  return node.type === "text" && !node.text.trim();
}

function hasNoteBody(node: ChapterNode): boolean {
  if (node.type === "text") return !blank(node);
  return !node.role && (!!node.image || node.children.some(hasNoteBody));
}

function emptyAnchor(node: ChapterElement) {
  return (
    (node.tag === "a" || node.tag === "span") &&
    node.role !== "noteref" &&
    node.children.every(blank)
  );
}

function leadingAnchor(children: readonly ChapterNode[]) {
  const first = children.find((child) => !blank(child));
  return first?.type === "element" && emptyAnchor(first) ? first : undefined;
}

const paragraphs = new Set(["p", "li", "dd"]);

/** A named bookmark at the start of a declared note can be the actual link target. */
function noteBookmark(children: readonly ChapterNode[]) {
  const first = children.find((child) => !blank(child));
  if (first?.type !== "element" || first.role) return;
  if (emptyAnchor(first)) return first.id;
  if (paragraphs.has(first.tag)) return leadingAnchor(first.children)?.id ?? first.id;
}

/** Parse only in an inert, windowless HTML document. Never adopt, clone or serialize input nodes.
 * The AST has no arbitrary attribute bag, CSS, external URL or executable markup slot. */
export function sanitizeChapter(
  source: string,
  owner: Document = document,
  context: {
    /** Decoded path of this spine document within the book. */
    documentPath?: string;
    /** Exact path#ID entries from explicit notes or noterefs elsewhere in this book. */
    knownNoteTargets?: ReadonlySet<string>;
  } = {},
): SanitizedChapter {
  if (/<!ENTITY|<!DOCTYPE[^>]*\[|<\?xml-stylesheet/i.test(source)) throw new Error("Unsafe XML");
  const inert = owner.implementation.createHTMLDocument("");
  const range = inert.createRange();
  range.selectNodeContents(inert.body);
  const raw = range.createContextualFragment(source);
  const { documentPath, knownNoteTargets } = context;
  const path = documentPath && isReaderResource(documentPath) ? documentPath : undefined;
  const declared = new Set<string>();
  const referenced = new Set<string>();
  const reserved = new Set<string>();

  // Only accepted nodes may supply evidence for a note. A remote noteref never claims
  // an identically named element in the current chapter.
  let count = 0;
  function visit(parent: Node, depth: number): ChapterNode[] {
    const nodes: ChapterNode[] = [];
    for (const child of parent.childNodes) {
      if (++count > 100000 || depth > 128) throw new RangeError("Chapter too complex");
      if (child.nodeType === 3) {
        nodes.push({ type: "text", nodeId: "t" + count, text: child.textContent ?? "" });
        continue;
      }
      if (child.nodeType !== 1) continue;
      const el = child as Element;
      const tag = el.localName;
      if (el.namespaceURI !== "http://www.w3.org/1999/xhtml" || !tags.has(tag)) continue;
      const name = el.id || (tag === "a" ? el.getAttribute("name") : null);
      let id = name && isReaderIdentifier(name) ? name : undefined;
      const target =
        tag === "a" ? resolveReaderTarget(el.getAttribute("href") ?? "", documentPath) : undefined;
      const image = tag === "img" ? el.getAttribute("src") : null;
      if (
        tag === "img" &&
        (!image || !isReaderResource(image) || !/\.(?:png|jpe?g|webp|gif|avif)$/i.test(image))
      )
        continue;
      const role =
        semantic(el, "footnote") || semantic(el, "endnote")
          ? "footnote"
          : semantic(el, "noteref")
            ? "noteref"
            : undefined;
      const children = visit(child, depth + 1);
      if (role === "footnote") {
        const bookmark = noteBookmark(children);
        if (bookmark) declared.add(bookmark);
        id ??= bookmark;
      }
      if (id) {
        reserved.add(id);
        if (role === "footnote") declared.add(id);
        if (path && knownNoteTargets?.has(path + "#" + id)) referenced.add(id);
      }
      if (target) {
        if (!target.includes("#")) reserved.add(target);
        if (role === "noteref") referenced.add(target);
      }
      nodes.push({
        type: "element",
        tag,
        children,
        ...(id && { id }),
        ...(role && { role }),
        ...(image && { image }),
        ...(target && { target }),
      });
    }
    return nodes;
  }

  const footnotes = new Map<string, readonly ChapterNode[]>();
  const footnoteCandidates = new Map<string, string[]>();
  let serial = 0;
  function addCandidate(id: string, key: string) {
    const keys = footnoteCandidates.get(id) ?? [];
    keys.push(key);
    footnoteCandidates.set(id, keys);
    if (path) footnoteCandidates.set(path + "#" + id, keys);
  }
  function register(original: string | undefined, content: ChapterNode[]) {
    let key = original;
    if (!key || footnotes.has(key)) {
      do {
        key = "ps-note-" + ++serial;
      } while (reserved.has(key) || (path && knownNoteTargets?.has(path + "#" + key)));
    }
    footnotes.set(key, content);
    if (original) addCandidate(original, key);
    return key;
  }

  function isNote(node: ChapterElement) {
    // A declared note wins over unrelated prose with a duplicate bookmark.
    if (node.role) return node.role === "footnote";
    return !!node.id && referenced.has(node.id) && !declared.has(node.id);
  }

  // Resolve forward references after parsing, retaining the original text leaf IDs.
  function extract(nodes: readonly ChapterNode[], output: ChapterNode[]) {
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i]!;
      if (node.type === "text") {
        output.push(node);
        continue;
      }
      let { id, role, children } = node;
      const { tag, target } = node;
      if (isNote(node)) role = "footnote";
      else if (
        target &&
        (declared.has(target) ||
          referenced.has(target) ||
          (path && target.includes("#") && knownNoteTargets?.has(target)))
      )
        role = "noteref";

      // An inline bookmark may identify the paragraph that contains the explanation.
      if (!role && paragraphs.has(tag)) {
        const anchor = leadingAnchor(children);
        if (anchor && isNote(anchor)) {
          id = anchor.id;
          role = "footnote";
          children = children.slice(children.indexOf(anchor) + 1);
        }
      }

      // Adjacency alone cannot distinguish a note body from the next paragraph of prose.
      // Only join an explicitly marked, anonymous footnote/endnote to the empty target.
      if (
        role === "footnote" &&
        id &&
        (emptyAnchor(node) || tag === "p" || tag === "div") &&
        children.every(blank)
      ) {
        let next = i + 1;
        while (next < nodes.length && blank(nodes[next]!)) next++;
        const sibling = nodes[next];
        if (
          sibling?.type === "element" &&
          sibling.role === "footnote" &&
          !sibling.id &&
          !sibling.children.some((child) => child.type === "element" && isNote(child))
        ) {
          children = sibling.children;
          i = next;
        }
      }
      const content: ChapterNode[] = [];
      if (role === "footnote" && children.some(hasNoteBody)) {
        const bookmark = node.role === "footnote" ? noteBookmark(children) : undefined;
        const key = register(id, content);
        if (bookmark && bookmark !== id) addCandidate(bookmark, key);
        id = key;
      }
      extract(children, content);
      output.push({ ...node, children: content, ...(id && { id }), ...(role && { role }) });
    }
  }
  const nodes: ChapterNode[] = [];
  extract(visit(raw, 0), nodes);
  return { nodes, footnotes, footnoteCandidates };
}

/** Shared by both surfaces. Text node identities match the canonical paragraph's runs. */
export function renderChapter(
  root: HTMLElement,
  chapter: SanitizedChapter,
  resolveImage: (resource: string) => string,
): ReadonlyMap<string, Text> {
  const doc = root.ownerDocument;
  const leaves = new Map<string, Text>();
  function append(parent: HTMLElement, nodes: readonly ChapterNode[]) {
    for (const node of nodes) {
      if (node.type === "text") {
        const leaf = doc.createTextNode(node.text);
        leaves.set(node.nodeId, leaf);
        parent.append(leaf);
        continue;
      }
      if (!tags.has(node.tag) || node.role === "footnote") continue;
      const el = doc.createElement(node.tag);
      if (node.id) el.id = "ps-" + node.id;
      if (node.tag === "a" && node.target) el.dataset.readerTarget = node.target;
      if (node.tag === "img" && node.image) el.setAttribute("src", resolveImage(node.image));
      append(el, node.children);
      parent.append(el);
    }
  }
  append(root, chapter.nodes);
  return leaves;
}

import type { ReaderCatalog, ReaderTocEntry, ReaderTocNode, ReaderTocTarget } from "@/ports/types";

export type { ReaderCatalog, ReaderTocNode, ReaderTocTarget };

/** Both deferred directory entries and loaded chapters can supply the fallback. */
export type TocChapter = Omit<ReaderTocEntry, "titleMetadata"> & {
  readonly titleMetadata?: Partial<NonNullable<ReaderTocEntry["titleMetadata"]>>;
  readonly titleSource?: string;
  readonly source?: string;
};

export interface TocPosition {
  readonly chapterKey?: string;
  readonly chapterIndex?: number;
  readonly paragraphIndex?: number;
  readonly offsetUtf16?: number;
}

export interface TocTreeNode extends ReaderTocNode {
  /** Stable list key. Multiple rows can point into the same physical chapter. */
  readonly nodeId: string;
  parentId: string | null;
  depth: number;
  readonly children: TocTreeNode[];
}

export interface CurrentTocPath {
  readonly currentNode: TocTreeNode | undefined;
  /** Root first, excluding currentNode. */
  readonly ancestorIds: string[];
}

export interface LogicalCounts {
  readonly chapterCount: number;
  readonly sectionCount: number;
  readonly nodeCount: number;
}

function validIndex(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0;
}

export function getNodeTarget(node: ReaderTocNode): ReaderTocTarget | undefined {
  const target = node.target;
  if (!target || (!target.chapterKey && !validIndex(target.chapterIndex))) return undefined;
  // An image-only spine has no text anchor. Preserve that distinction on navigation.
  return target;
}

function preorder(roots: readonly TocTreeNode[], expand: (node: TocTreeNode) => boolean) {
  const rows: TocTreeNode[] = [];
  const stack = [...roots].reverse();
  while (stack.length) {
    const node = stack.pop()!;
    rows.push(node);
    if (!expand(node)) continue;
    for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]!);
  }
  return rows;
}

function indexCatalog(catalog: ReaderCatalog | undefined, chapters: readonly TocChapter[] = []) {
  const source = catalog?.nodes.length ? catalog : buildFallbackCatalogFromChapters(chapters);
  const byId = new Map<string, TocTreeNode>();
  for (const node of [...source.nodes].sort((a, b) => a.order - b.order)) {
    if (!node.id || byId.has(node.id)) continue;
    byId.set(node.id, {
      ...node,
      nodeId: node.id,
      parentId: node.parentId || null,
      depth: 0,
      children: [],
    });
  }

  // Follow each parent edge once. Break just the repeated edge, preserving all descendants.
  const done = new Set<TocTreeNode>();
  for (const node of byId.values()) {
    if (done.has(node)) continue;
    const chain = new Set<TocTreeNode>();
    let cursor = node;
    while (cursor.parentId && !done.has(cursor)) {
      const parent = byId.get(cursor.parentId);
      if (!parent || chain.has(cursor)) {
        cursor.parentId = null;
        break;
      }
      chain.add(cursor);
      cursor = parent;
    }
    for (const entry of chain) done.add(entry);
  }

  const roots: TocTreeNode[] = [];
  for (const node of byId.values()) {
    const parent = node.parentId && byId.get(node.parentId);
    (parent ? parent.children : roots).push(node);
  }
  const rows = preorder(roots, () => true);
  for (const row of rows) {
    if (row.parentId) row.depth = byId.get(row.parentId)!.depth + 1;
  }
  return { roots, rows, byId };
}

export function buildTocTree(
  catalog: ReaderCatalog | undefined,
  chapters: readonly TocChapter[] = [],
): TocTreeNode[] {
  return indexCatalog(catalog, chapters).roots;
}

/** With no controlled expansion set, respect the catalog's initial state. */
export function flattenVisibleToc(
  roots: readonly TocTreeNode[],
  expandedIds?: ReadonlySet<string>,
): TocTreeNode[] {
  return preorder(roots, (node) =>
    expandedIds ? expandedIds.has(node.nodeId) : !node.defaultCollapsed,
  );
}

function ancestorIds(byId: ReadonlyMap<string, TocTreeNode>, nodeId: string) {
  const ids: string[] = [];
  let parent = byId.get(nodeId)?.parentId;
  while (parent) {
    ids.push(parent);
    parent = byId.get(parent)?.parentId;
  }
  return ids.reverse();
}

export function findAncestors(catalog: ReaderCatalog | undefined, nodeId: string): string[] {
  return ancestorIds(indexCatalog(catalog).byId, nodeId);
}

type Point = TocPosition & { readonly startUtf16?: number };

function sameSpine(a: Point, b: Point) {
  if (a.chapterKey && b.chapterKey) return a.chapterKey === b.chapterKey;
  return validIndex(a.chapterIndex) && a.chapterIndex === b.chapterIndex;
}

/** Incomparable keys must never be ordered lexically or treated as spine zero. */
function compare(a: Point, b: Point): number | undefined {
  if (!sameSpine(a, b)) {
    if (!validIndex(a.chapterIndex) || !validIndex(b.chapterIndex)) return undefined;
    return a.chapterIndex - b.chapterIndex || undefined;
  }
  return (
    (a.paragraphIndex ?? 0) - (b.paragraphIndex ?? 0) ||
    (a.startUtf16 ?? a.offsetUtf16 ?? 0) - (b.startUtf16 ?? b.offsetUtf16 ?? 0)
  );
}

function resolvePosition(
  position: TocPosition,
  chapters: readonly TocChapter[],
  rows: readonly TocTreeNode[],
): TocPosition {
  const key = position.chapterKey;
  if (!key) return position;
  const chapter = chapters.find((entry) => entry.key === key);
  if (chapter) return { ...position, chapterIndex: chapter.index };
  for (const { target, endTarget } of rows) {
    if (target?.chapterKey === key) return { ...position, chapterIndex: target.chapterIndex };
    if (endTarget?.chapterKey === key) return { ...position, chapterIndex: endTarget.chapterIndex };
  }
  return position;
}

function precision(target: ReaderTocTarget) {
  return Number(target.paragraphIndex !== undefined) + Number(target.startUtf16 !== undefined);
}

/** Intervals are [target, endTarget). Never use expansion state to filter candidates. */
export function findCurrentTocPath(
  catalog: ReaderCatalog | undefined,
  position: TocPosition,
  chapters: readonly TocChapter[] = [],
): CurrentTocPath {
  const { roots, rows, byId } = indexCatalog(catalog, chapters);
  const here = resolvePosition(position, chapters, rows);
  // A non-navigable group still closes the previous subtree at its first
  // destination. Reverse preorder leaves the earliest child in the map.
  const groupStarts = new Map<string, ReaderTocTarget>();
  for (let i = rows.length - 1; i >= 0; i--) {
    const node = rows[i]!;
    const start = getNodeTarget(node) ?? groupStarts.get(node.id);
    if (node.parentId && start) groupStarts.set(node.parentId, start);
  }

  const ends = new Map<string, ReaderTocTarget>();
  // Parents precede children. An omitted end inherits the next sibling's
  // anchor or, for a last child, the enclosing interval's end.
  for (const parent of [undefined, ...rows]) {
    const siblings = parent ? parent.children : roots;
    let next = parent && ends.get(parent.id);
    for (let i = siblings.length - 1; i >= 0; i--) {
      const node = siblings[i]!;
      const end = node.endTarget ?? next;
      if (end) ends.set(node.id, end);
      const start = getNodeTarget(node) ?? groupStarts.get(node.id);
      if (start) next = start;
    }
  }

  let currentNode: TocTreeNode | undefined;
  let bestStart: ReaderTocTarget | undefined;
  for (const node of rows) {
    const start = getNodeTarget(node);
    if (!start || (compare(here, start) ?? -1) < 0) continue;
    const end = ends.get(node.id);
    if (end ? (compare(here, end) ?? 0) >= 0 : !sameSpine(here, start)) continue;

    if (currentNode && node.depth < currentNode.depth) continue;
    if (currentNode && bestStart && node.depth === currentNode.depth) {
      const delta = compare(start, bestStart) ?? 0;
      if (delta < 0 || (delta === 0 && precision(start) <= precision(bestStart))) continue;
    }
    currentNode = node;
    bestStart = start;
  }
  return { currentNode, ancestorIds: currentNode ? ancestorIds(byId, currentNode.id) : [] };
}

export interface TocReadRange extends Partial<ReaderTocTarget> {
  readonly nodeId?: string;
  /** Exclusive end in the same paragraph, or a full endTarget for longer spans. */
  readonly endUtf16?: number;
  readonly endTarget?: ReaderTocTarget;
}

/** A bare key is a legacy file completion, never proof for a section or fragment. */
export function isNodeRead(
  node: ReaderTocNode,
  readRanges: Iterable<TocReadRange | string> | undefined,
): boolean {
  const start = getNodeTarget(node);
  for (const evidence of readRanges ?? []) {
    const range: TocReadRange = typeof evidence === "string" ? { chapterKey: evidence } : evidence;
    if (range.nodeId) {
      if (range.nodeId === node.id) return true;
      continue;
    }
    if (!start) continue;
    if (range.paragraphIndex === undefined) {
      if (
        range.startUtf16 === undefined &&
        range.endUtf16 === undefined &&
        !range.endTarget &&
        sameSpine(start, range) &&
        countsAsChapter(node) &&
        !node.fragment &&
        !node.endTarget &&
        start.paragraphIndex === undefined &&
        start.startUtf16 === undefined
      ) {
        return true;
      }
      continue;
    }
    if (
      !validIndex(start.paragraphIndex) ||
      !validIndex(range.paragraphIndex) ||
      !validIndex(range.startUtf16)
    ) {
      continue;
    }
    const end =
      range.endTarget ??
      (validIndex(range.endUtf16) ? { ...range, startUtf16: range.endUtf16 } : undefined);
    if (!end) continue;
    const from = compare(start, range);
    const to = compare(end, start);
    if (from === undefined || from < 0 || to === undefined || to <= 0) continue;
    if (!node.endTarget || (compare(end, node.endTarget) ?? -1) >= 0) return true;
  }
  return false;
}

// A continuation or duplicate contents page may carry a chapter-like heading.
const auxiliaryRole = /^(?:cover|frontmatter|toc|contents|toc_page|duplicate_toc|continuation)$/i;

function countsAsChapter(node: ReaderTocNode) {
  return (
    node.kind === "chapter" &&
    node.countAsChapter &&
    node.titleSource !== "continuation" &&
    !auxiliaryRole.test(node.role ?? "")
  );
}

export function computeLogicalCounts(catalog: ReaderCatalog | undefined): LogicalCounts {
  const { rows } = indexCatalog(catalog);
  let chapterCount = 0;
  let sectionCount = 0;
  for (const node of rows) {
    if (countsAsChapter(node)) chapterCount++;
    if (node.kind === "section" || node.kind === "subsection") sectionCount++;
  }
  return { chapterCount, sectionCount, nodeCount: rows.length };
}

const numberedHeading = /^第\s*[〇零一二三四五六七八九十百千万两\d０-９]+\s*([章回卷节])/;
const chapterHeading = /^chapter\s+(?:\d+|[ivxlcdm]+)\b/i;
const numberOnly = /^[〇零一二三四五六七八九十百千万两\d０-９]+$/;
const continuation = /(?:续页|[（(]续[)）]|[（(]\d+\s*\/\s*\d+[)）])$/;

function fallbackKind(title: string, numberedBook: boolean): ReaderTocNode["kind"] {
  if (!title) return "auxiliary";
  const unit = numberedHeading.exec(title)?.[1];
  if (unit === "卷") return "volume";
  if (unit === "节") return "section";
  if (unit || chapterHeading.test(title) || numberedBook) return "chapter";
  return "auxiliary";
}

/** Without explicit links even numbered headings remain siblings. */
export function buildFallbackCatalogFromChapters(chapters: readonly TocChapter[]): ReaderCatalog {
  const entries = chapters.map((chapter) => {
    const source = chapter.titleMetadata?.source ?? chapter.titleSource ?? chapter.source;
    const title = source === "opening" ? "" : chapter.title.trim();
    return { chapter, source, title };
  });
  const numberedBook = entries.every(({ title }) => !title || numberOnly.test(title));
  const seen = new Set<string>();
  const nodes = entries.map(({ chapter, source, title }, order): ReaderTocNode => {
    const generated = !title || source === "generated" || source === "filename";
    const repeated = source === "continuation" || seen.has(title) || continuation.test(title);
    const kind = repeated || generated ? "auxiliary" : fallbackKind(title, numberedBook);
    if (kind === "volume") seen.clear();
    if (kind === "chapter") seen.add(title);
    let titleSource: ReaderTocNode["titleSource"] = source === "heading" ? "heading" : "inferred";
    if (generated) titleSource = "generated";
    if (repeated) titleSource = "continuation";
    return {
      id: `physical:${chapter.index}:${chapter.key}`,
      parentId: null,
      order,
      depth: 0,
      kind,
      title: title || `未命名章节 ${chapter.index + 1}`,
      titleSource,
      target: { chapterKey: chapter.key, chapterIndex: chapter.index },
      countAsChapter: kind === "chapter",
      defaultCollapsed: false,
    };
  });
  return { version: 1, generation: 0, chapterCount: nodes.filter(countsAsChapter).length, nodes };
}

export function buildLegacyCatalog(chapters: readonly TocChapter[], generation = 0): ReaderCatalog {
  // Older books can have numbered continuations between explicit chapter headings.
  // Never infer parents over the book's own navigation or in a numbers-only book.
  const fallback = buildFallbackCatalogFromChapters(chapters);
  let volume: string | null = null;
  let chapter: string | null = null;
  const nodes = fallback.nodes.map((node): ReaderTocNode => {
    if (node.kind === "volume") {
      volume = node.id;
      chapter = null;
    } else if (node.countAsChapter) {
      chapter = node.id;
      if (volume) return { ...node, parentId: volume, depth: 1 };
    } else if (chapter && (node.kind === "section" || numberOnly.test(node.title))) {
      return { ...node, kind: "section", parentId: chapter, depth: volume ? 2 : 1 };
    } else chapter = null;
    return node;
  });
  return { ...fallback, generation, nodes };
}

/** Return failure labels only. Safe to call from a test runner without a reader window. */
export function selfTestLogicalToc(): string[] {
  const failures: string[] = [];
  const check = (ok: boolean, label: string) => {
    if (!ok) failures.push(label);
  };
  const spine = (chapterIndex: number) => ({ chapterIndex, chapterKey: `s${chapterIndex}` });
  const entry = (id: string, order: number, extra: Partial<ReaderTocNode> = {}): ReaderTocNode => ({
    id,
    parentId: null,
    order,
    depth: 0,
    kind: "chapter",
    title: id,
    titleSource: "nav",
    target: spine(order),
    countAsChapter: true,
    defaultCollapsed: false,
    ...extra,
  });
  const book = (nodes: ReaderTocNode[]): ReaderCatalog => ({
    version: 1,
    generation: 0,
    chapterCount: 0,
    nodes,
  });

  const mixed = book([
    entry("第一章", 0, { defaultCollapsed: true }),
    entry("二", 1, { kind: "section", parentId: "第一章" }),
    entry("第二章", 2),
    entry("四", 3, { kind: "section", parentId: "第二章" }),
    entry("五", 4, { kind: "section", parentId: "第二章" }),
    entry("六", 5, { kind: "section", parentId: "第二章" }),
    entry("第三章", 6),
    entry("八", 7, { kind: "section", parentId: "第三章" }),
  ]);
  const tree = buildTocTree(mixed);
  const counts = computeLogicalCounts(mixed);
  check(counts.chapterCount === 3 && counts.sectionCount === 5, "章节分计");
  check(tree.map((n) => n.children.length).join() === "1,3,1", "显式父子层级");
  check(flattenVisibleToc(tree).length === 7, "初始折叠");
  check(flattenVisibleToc(tree, new Set()).length === 3, "全部折叠");

  const numbered = buildFallbackCatalogFromChapters(
    ["一", "二", "三"].map((title, index) => ({ key: title, index, title })),
  );
  check(numbered.chapterCount === 3 && buildTocTree(numbered).length === 3, "独立数字标题");

  const anchor = { ...spine(1), paragraphIndex: 4 };
  const section = entry("节", 2, {
    parentId: "章",
    kind: "section",
    target: { ...anchor, startUtf16: 0 },
  });
  const sub = entry("小节", 3, {
    parentId: "节",
    kind: "subsection",
    target: { ...anchor, startUtf16: 6 },
    endTarget: { ...anchor, startUtf16: 12 },
  });
  const shared = book([entry("章", 1), section, sub]);
  const at = (offsetUtf16: number) => findCurrentTocPath(shared, { ...anchor, offsetUtf16 });
  const path = at(6);
  check(at(5).currentNode?.id === "节" && path.currentNode?.id === "小节", "同段偏移");
  check(at(12).currentNode?.id === "节" && path.ancestorIds.join() === "章,节", "右开边界");
  const visible = flattenVisibleToc(buildTocTree(shared), new Set(path.ancestorIds));
  check(visible.map((node) => node.nodeId).join() === "章,节,小节", "共享 XHTML 的行标识");
  check(!isNodeRead(sub, ["s1", anchor]), "文件或段落记录不能推定小节已读");
  check(!isNodeRead(sub, [{ ...anchor, startUtf16: 0, endUtf16: 6 }]), "相邻范围");
  check(isNodeRead(sub, [{ ...anchor, startUtf16: 6, endUtf16: 12 }]), "精确已读范围");

  const volumes = book([
    entry("卷甲", 0, { kind: "volume", target: null }),
    entry("章", 1, { parentId: "卷甲" }),
    section,
    entry("卷乙", 3, { kind: "volume", target: null }),
    entry("新章", 4, { parentId: "卷乙", target: { ...anchor, startUtf16: 9 } }),
  ]);
  const nextVolume = findCurrentTocPath(volumes, { ...anchor, offsetUtf16: 9 });
  check(
    nextVolume.currentNode?.id === "新章" && nextVolume.ancestorIds.join() === "卷乙",
    "无跳转目标的卷按首个子节点划分区间",
  );

  const spanning = book([entry("跨页", 1, { endTarget: spine(4) }), entry("下一章", 4)]);
  check(findCurrentTocPath(spanning, { chapterIndex: 3 }).currentNode?.id === "跨页", "跨文件章");
  check(findCurrentTocPath(spanning, { chapterKey: "s4" }).currentNode?.id === "下一章", "换章");
  check(!findCurrentTocPath(spanning, { chapterKey: "missing" }).currentNode, "未知文件");

  const physical = Array.from({ length: 125 }, (_, index) => ({
    key: `s${index}`,
    index,
    title: index < 26 ? `第${index + 1}章` : "续页",
  }));
  const fallback = buildFallbackCatalogFromChapters(physical);
  const totals = computeLogicalCounts({ ...fallback, chapterCount: 125 });
  check(totals.chapterCount === 26 && totals.nodeCount === 125, "125 个物理项与 26 章");
  const middle = findCurrentTocPath(spanning, { chapterKey: "s2" }, physical);
  check(middle.currentNode?.id === "跨页", "通过物理目录解析跨章区间中的文件键");
  const excluded = book([
    entry("卷", 0, { kind: "volume" }),
    entry("书前", 1, { kind: "frontmatter" }),
    entry("目录", 2, { role: "toc" }),
    entry("续", 3, { titleSource: "continuation" }),
    entry("附", 4, { countAsChapter: false }),
  ]);
  check(computeLogicalCounts(excluded).chapterCount === 0, "排除非章节点");

  const broken = book([
    entry("孤", 3, { parentId: "缺" }),
    entry("甲", 1, { parentId: "乙" }),
    entry("乙", 1, { parentId: "甲" }),
    entry("自", 3, { parentId: "自" }),
  ]);
  const repaired = flattenVisibleToc(buildTocTree(broken));
  check(repaired.map((n) => n.id).join() === "甲,乙,孤,自", "稳定排序与断环");
  check(findAncestors(broken, "乙").join() === "甲" && repaired[2]?.depth === 0, "孤儿提升");
  check(broken.nodes[1]?.parentId === "乙", "输入未修改");

  const cover = entry("封面", 0, { kind: "frontmatter" });
  const target = getNodeTarget(cover);
  check(
    target?.chapterIndex === 0 && !("paragraphIndex" in target) && !("startUtf16" in target),
    "图片封面保留无文本锚点的目标",
  );
  const old: TocChapter[] = [
    { key: "old", index: 0, title: "第一章 正文摘录", titleMetadata: { source: "opening" } },
    { key: "page", index: 1, title: "2", source: "generated" },
  ];
  const oldNode = buildTocTree(undefined, old)[0];
  check(oldNode?.title === "未命名章节 1" && !oldNode.countAsChapter, "旧书不使用正文摘录");
  check(buildFallbackCatalogFromChapters(old).chapterCount === 0, "自动页码不计为章");
  check(
    !findCurrentTocPath(undefined, {}).currentNode && !buildTocTree(undefined).length,
    "空目录",
  );
  return failures;
}

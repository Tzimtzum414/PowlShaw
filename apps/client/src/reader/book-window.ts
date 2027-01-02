import { buildLegacyCatalog } from "./logicalToc";
import type { ClientPort } from "@/ports/client-port";
import type {
  ReaderAnnotationBodyLoad,
  ReaderCatalog,
  ReaderChapter,
  ReaderEndnoteQuery,
  ReaderTocEntry,
  ReaderTocTarget,
  ReaderWindow,
  ReaderWindowRequest,
} from "@/ports/types";

type Port = Pick<
  ClientPort,
  | "loadBookChapters"
  | "loadBookWindow"
  | "loadAnnotationBody"
  | "loadChapterEndnotes"
  | "releaseBookWindow"
>;
type WindowResult = ReaderWindow & {
  readonly bookId?: string;
  readonly generation?: number;
  readonly semanticGeneration?: number;
};
type Snapshot = {
  chapters: readonly ReaderChapter[];
  logicalToc?: ReaderCatalog;
  semanticGeneration: number | undefined;
  chapterEndIndex: Map<number, ReaderTocTarget>;
};

function emptySnapshot(): Snapshot {
  return { chapters: [], semanticGeneration: undefined, chapterEndIndex: new Map() };
}

type Opening = Extract<ReaderWindowRequest, { mode: "open" }>;
type PreviewRequest = {
  readonly from: number;
  readonly preview: { readonly chapterIndex: number; readonly chapterKey: string };
  readonly signal: AbortSignal;
};
export type ChapterRequest =
  number | { readonly from: number; readonly prefetch: -1 | 1 } | PreviewRequest;
type ChapterMiss = {
  readonly id: symbol;
  ticket: number;
  promise: Promise<ReaderChapter | undefined>;
};
type QueuedForeground = {
  entry: ReaderChapter;
  ticket: number;
  promise: Promise<ReaderChapter | undefined>;
  resolve: (chapter: ReaderChapter | undefined) => void;
};

export function validChapter(entry: ReaderChapter): ReaderChapter {
  return entry.windowInvalidated?.aborted ? placeholder(entry) : entry;
}
function boundChapter(view: ReaderWindow, chapter: ReaderChapter): ReaderChapter {
  const generation = view.windowGeneration;
  if (
    chapter.windowInvalidated?.aborted ||
    (generation && chapter.windowGeneration && generation !== chapter.windowGeneration)
  )
    throw new Error("Chapter window expired");
  return generation && !chapter.windowGeneration
    ? { ...chapter, windowGeneration: generation }
    : chapter;
}
// Only copy directory data. A released body must not keep resources, signals,
// paragraph text or annotation bodies alive through its placeholder.
function metadata(entry: ReaderTocEntry) {
  const { titleMetadata, depth, level, headingLevel, stableChapterKey } = entry;
  const { endTarget, endnoteIds } = entry;
  const { semanticGeneration, contentVersion, definitionRanges, definitionRangeVerified } = entry;
  const { resolution, ownerChapterKey, ownerNodeId, trustedMarker } = entry;
  return {
    ...(titleMetadata && { titleMetadata }),
    ...(depth !== undefined && { depth }),
    ...(level !== undefined && { level }),
    ...(headingLevel !== undefined && { headingLevel }),
    ...(stableChapterKey !== undefined && { stableChapterKey }),
    ...(endTarget && { endTarget }),
    ...(endnoteIds && { endnoteIds }),
    ...(semanticGeneration !== undefined && { semanticGeneration }),
    ...(contentVersion !== undefined && { contentVersion }),
    ...(definitionRanges && { definitionRanges }),
    ...(definitionRangeVerified !== undefined && { definitionRangeVerified }),
    ...(resolution && { resolution }),
    ...(ownerChapterKey && { ownerChapterKey }),
    ...(ownerNodeId && { ownerNodeId }),
    ...(trustedMarker && { trustedMarker }),
  };
}

function placeholder(entry: ReaderTocEntry): ReaderChapter {
  return {
    ...metadata(entry),
    index: entry.index,
    key: entry.key,
    title: entry.title,
    deferred: true,
    html: "",
    paragraphs: [],
    wordCount: entry.wordCount ?? 0,
  };
}

function withMetadata(entry: ReaderTocEntry, body: ReaderChapter): ReaderChapter {
  return {
    ...metadata(entry),
    ...body,
    ...(entry.titleMetadata &&
      body.titleMetadata && {
        titleMetadata: { ...entry.titleMetadata, ...body.titleMetadata },
      }),
  };
}

function chapterEnd(chapter: ReaderChapter): ReaderTocTarget | undefined {
  if (chapter.endTarget) return chapter.endTarget;
  const last = chapter.paragraphs.at(-1);
  if (!last) return;
  return {
    chapterIndex: chapter.index,
    chapterKey: chapter.key,
    paragraphIndex: last.index,
    startUtf16: last.text.length,
  };
}

// Catalog and annotation generations are independent counters. Check every
// physical entry, even when an incremental response also includes the spine.
function semanticGenerationOf(result: WindowResult) {
  let generation = result.semanticGeneration;
  function matches(value: number | undefined) {
    if (value === undefined) return true;
    generation ??= value;
    return Number.isSafeInteger(value) && value >= 0 && value === generation;
  }
  if (!matches(generation)) return null;
  for (const entries of [result.toc, result.chapters]) {
    for (const entry of entries ?? []) {
      if (!matches(entry.semanticGeneration)) return null;
    }
  }
  // A stale body must not replace a live snapshot even when its header is current.
  for (const chapter of result.chapters ?? []) {
    for (const body of Object.values(chapter.annotationBodies ?? {})) {
      if (!matches(body.semanticGeneration)) return null;
    }
    for (const line of chapter.paragraphs) {
      for (const ref of line.inlineRefs ?? []) {
        if (!matches(ref.generation) || !matches(ref.semanticGeneration)) return null;
      }
    }
  }
  return generation;
}

function snapshotCatalog(result: WindowResult, chapters: readonly ReaderChapter[]) {
  const catalog = result.logicalToc;
  // window.rs also projects a missing catalog as one chapter per physical file.
  // Recognize only that projection. A real tree, even an empty one, is authoritative.
  const physical =
    catalog?.generation === 0 &&
    catalog.nodes.length === chapters.length &&
    catalog.nodes.every((node, i) => {
      const { index, key } = chapters[i]!;
      return (
        node.id === `physical:${index}:${key}` &&
        node.parentId === null &&
        node.kind === "chapter" &&
        node.role === "chapter" &&
        node.target?.chapterKey === key &&
        node.target.chapterIndex === index &&
        node.target.paragraphIndex === undefined &&
        node.target.startUtf16 === undefined &&
        !node.endTarget &&
        !node.fragment
      );
    });
  return catalog && !physical
    ? structuredClone(catalog)
    : buildLegacyCatalog(result.toc ?? chapters, result.generation);
}

function prepareSnapshot(result: WindowResult, semanticGeneration: number | undefined): Snapshot {
  const bodies = (result.chapters ?? []).map((chapter) => boundChapter(result, chapter));
  const opening = bodies[0];
  // The physical directory alone defines ordinals, neighbours and cache keys.
  let matched = false;
  const chapters = result.toc
    ? result.toc.map((entry) => {
        if (!opening || entry.index !== opening.index || entry.key !== opening.key)
          return placeholder(entry);
        matched = true;
        return withMetadata(entry, opening);
      })
    : bodies;
  if (opening && result.toc && !matched) throw new Error("Chapter directory changed");
  if (!chapters.length) throw new Error("Empty reader window");

  const chapterEndIndex = new Map<number, ReaderTocTarget>();
  for (const chapter of chapters) {
    const end = chapterEnd(chapter);
    if (end) chapterEndIndex.set(chapter.index, end);
  }
  return {
    chapters,
    logicalToc: snapshotCatalog(result, chapters),
    semanticGeneration,
    chapterEndIndex,
  };
}

/** One opening of one book. Keep the directory stable and only three chapter
 * bodies. Comic pages share one image session and contain only lazy URLs. */
export class BookWindow {
  // A resource windowGeneration changes per bind. An epoch spans all binds of
  // one opening, including prefetches promoted to foreground navigation.
  private epoch = 0;
  private activeRevision = 0;
  private opening = false;
  private revision = 0;
  private closed = false;
  private activeIndex: number | undefined;
  private previousIndex: number | undefined;
  private lastDemand: number | undefined;
  private foregroundIndex: number | undefined;
  private queuedForeground: QueuedForeground | undefined;
  private readonly inFlight = new Map<number, ChapterMiss>();
  private readonly refreshes = new Map<number, symbol>();
  private windows = new Map<number, string | undefined>();
  private snapshot = emptySnapshot();
  constructor(
    private readonly port: Port,
    private readonly bookId: string,
  ) {}
  publisherStatus: ReaderWindow["publisherStatus"];
  get chapters() {
    return this.snapshot.chapters;
  }
  get logicalToc(): ReaderCatalog | undefined {
    return this.snapshot.logicalToc;
  }
  get semanticGeneration() {
    return this.snapshot.semanticGeneration;
  }
  /** Last known physical text positions, independent of body residency. */
  get chapterEndIndex(): ReadonlyMap<number, ReaderTocTarget> {
    return this.snapshot.chapterEndIndex;
  }

  private release(token?: string) {
    if (token && !Array.from(this.windows.values()).includes(token))
      void this.port.releaseBookWindow?.(this.bookId, token).catch(() => {});
  }

  private invalidateRequests() {
    this.epoch++;
    this.revision++;
    this.inFlight.clear();
    this.refreshes.clear();
    this.foregroundIndex = undefined;
    this.queuedForeground?.resolve(undefined);
    this.queuedForeground = undefined;
  }

  private replace(snapshot: Snapshot, index?: number, result?: WindowResult) {
    const previous = this.windows;
    this.windows = new Map();
    if (index !== undefined) this.windows.set(index, result?.windowId);
    this.activeIndex = index;
    this.previousIndex = undefined;
    this.lastDemand = undefined;
    this.publisherStatus = result?.publisherStatus ?? result?.chapters?.[0]?.publisherStatus;
    this.snapshot = snapshot;
    // Release can synchronously abort old images. Observers must see the new book first.
    for (const token of new Set(previous.values())) this.release(token);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.invalidateRequests();
    this.replace(emptySnapshot());
  }

  private accepts(result: WindowResult, semantic: number | undefined) {
    if (result.bookId !== undefined && result.bookId !== this.bookId) return false;
    const generation = result.logicalToc?.generation ?? result.generation;
    if (result.generation !== undefined && generation !== result.generation) return false;
    return (
      (generation === undefined || generation >= (this.logicalToc?.generation ?? 0)) &&
      (semantic === undefined || semantic >= (this.semanticGeneration ?? 0))
    );
  }

  async open(request: Opening) {
    if (this.closed) return false;
    this.invalidateRequests();
    this.opening = true;
    const epoch = this.epoch;
    let result: WindowResult | undefined;
    try {
      result = this.port.loadBookWindow
        ? await this.port.loadBookWindow(this.bookId, request)
        : { chapters: await this.port.loadBookChapters(this.bookId) };
      const semantic = semanticGenerationOf(result);
      if (epoch !== this.epoch || semantic === null || !this.accepts(result, semantic)) {
        this.release(result.windowId);
        return false;
      }
      const snapshot = prepareSnapshot(result, semantic);
      this.replace(snapshot, result.chapters?.[0]?.index ?? request.chapterIndex, result);
      return true;
    } catch (error) {
      this.release(result?.windowId);
      if (epoch !== this.epoch) return false;
      throw error;
    } finally {
      if (epoch === this.epoch) this.opening = false;
    }
  }

  /** Invalidate a slower request even if the latest navigation was cached. */
  activate(index: number) {
    this.revision++;
    if (index !== this.activeIndex) {
      this.previousIndex = this.activeIndex;
      this.activeRevision++;
    }
    this.activeIndex = index;
    this.lastDemand = index;
    if (this.windows.has(index)) {
      const token = this.windows.get(index);
      this.windows.delete(index);
      this.windows.set(index, token);
    }
  }

  // Prefetch and progress updates may keep the same source alive. A turn away
  // and back, a rebind, or revocation must discard a reply even at the same generation.
  private annotationRead(signal?: AbortSignal) {
    if (this.closed || this.opening || signal?.aborted) return;
    const source = this.chapters.find((chapter) => chapter.index === this.activeIndex);
    if (
      (this.activeIndex !== undefined && !source) ||
      source?.deferred ||
      source?.windowInvalidated?.aborted
    )
      return;
    const { epoch, activeRevision } = this;
    return () =>
      epoch === this.epoch &&
      activeRevision === this.activeRevision &&
      !signal?.aborted &&
      !source?.windowInvalidated?.aborted &&
      (!source || this.chapters.includes(source));
  }

  /** A definition read never changes navigation, window residency or release order. */
  async loadAnnotationBody(request: ReaderAnnotationBodyLoad, signal: AbortSignal) {
    const current = this.annotationRead(signal);
    if (!current) return;
    const generation = request.semanticGeneration;
    if (this.semanticGeneration !== undefined && generation !== this.semanticGeneration) return;
    const body = await this.port.loadAnnotationBody?.(this.bookId, request, signal);
    if (body?.semanticGeneration !== undefined && body.semanticGeneration !== generation) return;
    if (current()) return body;
  }

  /** Resolve notes by logical owner without pinning their definition chapters. */
  async loadChapterEndnotes(query: ReaderEndnoteQuery, signal?: AbortSignal) {
    const current = this.annotationRead(signal);
    if (!current) return;
    const generation = query.semanticGeneration ?? this.semanticGeneration;
    if (this.semanticGeneration !== undefined && generation !== this.semanticGeneration) return;
    const notes = await this.port.loadChapterEndnotes?.(
      this.bookId,
      generation === undefined ? query : { ...query, semanticGeneration: generation },
      signal,
    );
    if (!current()) return;
    if (generation === undefined) return notes;
    return notes?.filter(
      (note) => note.semanticGeneration === undefined || note.semanticGeneration === generation,
    );
  }

  load(request: ChapterRequest): Promise<ReaderChapter | undefined> {
    if (this.closed || this.opening) return Promise.resolve(undefined);
    if (this.chapters.some((ch) => ch.windowInvalidated?.aborted))
      this.snapshot.chapters = this.chapters.map(validChapter);
    if (typeof request !== "number") {
      if (request.from !== this.activeIndex) return Promise.resolve(undefined);
      if ("preview" in request) return this.loadPreview(request);
      const ordinal = this.chapters.findIndex((entry) => entry.index === request.from);
      const adjacent = this.chapters[ordinal + request.prefetch];
      if (ordinal < 0 || !adjacent?.deferred) return Promise.resolve(undefined);
      const pending = this.inFlight.get(adjacent.index);
      if (pending?.ticket === this.revision) return pending.promise;
      // Keep one foreground request plus one replaceable speculative request.
      // A newer direction supersedes only the old speculative response.
      for (const [index, miss] of this.inFlight) {
        if (index !== this.foregroundIndex && index !== adjacent.index) {
          miss.ticket = -1;
          this.inFlight.delete(index);
        }
      }
      if (
        (this.inFlight.size &&
          !Array.from(this.inFlight.keys()).every((index) => index === this.foregroundIndex)) ||
        (this.windows.size >= 3 && this.coldest() === undefined)
      )
        return Promise.resolve(undefined);
      return this.startMiss(adjacent, this.revision);
    }
    const index = request;
    const ticket = ++this.revision;
    this.lastDemand = index;
    this.foregroundIndex = index;
    this.queuedForeground?.resolve(undefined);
    this.queuedForeground = undefined;
    const pending = this.inFlight.get(index);
    if (pending) {
      // A foreground turn can promote an outstanding prefetch, even after
      // an intervening jump. Only one owner validates and releases the token.
      pending.ticket = ticket;
      return pending.promise;
    }
    const entry = this.chapters.find((item) => item.index === index);
    if (!entry?.deferred) return Promise.resolve(entry);
    const foreground = Array.from(this.inFlight.values()).find((miss) => miss.ticket >= 0);
    if (foreground) {
      let resolve!: (chapter: ReaderChapter | undefined) => void;
      const promise = new Promise<ReaderChapter | undefined>((done) => {
        resolve = done;
      });
      this.queuedForeground = { entry, ticket, promise, resolve };
      return promise;
    }
    return this.startMiss(entry, ticket);
  }

  /** A note can borrow a resident body or fill a cold slot. It must never
   * promote speculation, invalidate a pending turn or change the return pair. */
  private async loadPreview({ from, preview, signal }: PreviewRequest) {
    const { chapterIndex: index, chapterKey } = preview;
    const entry = this.chapters.find((item) => item.index === index);
    if (!entry || !chapterKey || entry.key !== chapterKey || signal.aborted) return;
    if (!entry.deferred) return entry;
    const ticket = this.revision;
    const current = () =>
      !this.closed && !signal.aborted && this.activeIndex === from && this.revision === ticket;
    const pending = this.inFlight.get(index);
    if (pending?.ticket === ticket) {
      const ready = await pending.promise;
      return current() && !ready?.windowInvalidated?.aborted ? ready : undefined;
    }
    if (!this.port.loadBookWindow || (this.windows.size >= 3 && this.coldest() === undefined))
      return;
    return this.requestChapter(entry, current);
  }

  /** Rebind only resident bodies. A refresh never claims foreground navigation. */
  async refreshChapter(index: number): Promise<ReaderChapter | undefined> {
    if (this.closed || this.opening || !this.port.loadBookWindow) return;
    const epoch = this.epoch;
    const pending = this.inFlight.get(index);
    if (pending) await pending.promise;
    if (epoch !== this.epoch) return;
    const entry = this.chapters.find((item) => item.index === index);
    if (!entry || (entry.deferred && index !== this.activeIndex)) return;
    const ticket = Symbol();
    this.refreshes.set(index, ticket);
    try {
      return await this.requestChapter(
        entry,
        () => this.refreshes.get(index) === ticket,
        () => index === this.activeIndex,
      );
    } finally {
      if (this.refreshes.get(index) === ticket) this.refreshes.delete(index);
    }
  }

  private coldest() {
    return Array.from(this.windows.keys()).find(
      (key) => key !== this.activeIndex && key !== this.previousIndex && key !== this.lastDemand,
    );
  }

  private startMiss(entry: ReaderChapter, ticket: number) {
    const index = entry.index;
    const id = Symbol();
    const current = () => {
      const miss = this.inFlight.get(index);
      return miss?.id === id && miss.ticket === this.revision;
    };
    const request = this.requestChapter(entry, current, () => index === this.foregroundIndex);
    const promise = request.finally(() => {
      if (this.inFlight.get(index)?.promise !== promise) return;
      this.inFlight.delete(index);
      const queued = this.queuedForeground;
      if (queued && !this.inFlight.size) {
        this.queuedForeground = undefined;
        if (queued.ticket !== this.revision) return queued.resolve(undefined);
        const next = this.startMiss(queued.entry, queued.ticket);
        void next.then(queued.resolve, () => queued.resolve(undefined));
      }
    });
    this.inFlight.set(index, { id, ticket, promise });
    return promise;
  }

  private async requestChapter(
    entry: ReaderChapter,
    current: () => boolean,
    foreground?: () => boolean,
  ) {
    if (!this.port.loadBookWindow) return;
    let result: ReaderWindow;
    try {
      result = await this.port.loadBookWindow(this.bookId, {
        mode: "chapter",
        chapterIndex: entry.index,
      });
    } catch (error) {
      if (current() && this.chapters.includes(entry)) throw error;
      return;
    }
    if (!current() || !this.chapters.includes(entry)) {
      this.release(result.windowId);
      return;
    }
    return this.install(entry, result, foreground?.());
  }

  private install(entry: ReaderChapter, result: WindowResult, foreground = false) {
    const index = entry.index;
    const raw = result.chapters?.[0];
    const semantic = semanticGenerationOf(result);
    if (semantic === null || !this.accepts(result, semantic)) {
      this.release(result.windowId);
      return;
    }
    const generation = result.logicalToc?.generation ?? result.generation;
    const changed = generation !== undefined && generation !== this.logicalToc?.generation;
    const expected = entry.semanticGeneration ?? this.semanticGeneration;
    // A partial reply cannot establish a new book-wide directory. Neither a
    // preview nor a speculative bind may replace the active navigation context.
    if (
      (changed && (!foreground || !result.toc?.length || !result.logicalToc)) ||
      (!changed && semantic !== undefined && expected !== undefined && semantic !== expected)
    ) {
      this.release(result.windowId);
      return;
    }
    let body: ReaderChapter;
    try {
      if (!raw || raw.index !== index || (!changed && raw.key !== entry.key))
        throw new Error("Chapter directory changed");
      if (changed) {
        const snapshot = prepareSnapshot(result, semantic);
        this.invalidateRequests();
        this.replace(snapshot, index, result);
        return this.chapters.find((chapter) => chapter.index === index);
      }
      body = withMetadata(entry, boundChapter(result, raw));
    } catch (error) {
      this.release(result.windowId);
      throw error;
    }
    const needsSpace = !this.windows.has(index) && this.windows.size >= 3;
    const oldest = needsSpace ? this.coldest() : undefined;
    if (needsSpace && oldest === undefined) {
      this.release(result.windowId);
      return;
    }
    const evicted = oldest !== undefined ? this.windows.get(oldest) : undefined;
    if (oldest !== undefined) this.windows.delete(oldest);
    const priorToken = this.windows.get(index);
    this.windows.set(index, result.windowId);
    if (body.publisherStatus) this.publisherStatus = body.publisherStatus;
    else if (result.publisherStatus) this.publisherStatus = result.publisherStatus;
    this.snapshot.chapters = this.chapters.map((item) =>
      item.index === index ? body : item.index === oldest ? placeholder(item) : item,
    );
    const end = chapterEnd(body);
    if (end) this.snapshot.chapterEndIndex.set(index, end);
    this.snapshot.semanticGeneration ??= semantic;
    this.release(evicted);
    this.release(priorToken);
    return body;
  }
}

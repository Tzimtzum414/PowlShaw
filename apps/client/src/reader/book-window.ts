import type { ClientPort } from "@/ports/client-port";
import type {
  ReaderAnnotationBodyLoad,
  ReaderChapter,
  ReaderWindow,
  ReaderWindowRequest,
} from "@/ports/types";

type Port = Pick<
  ClientPort,
  "loadBookChapters" | "loadBookWindow" | "loadAnnotationBody" | "releaseBookWindow"
>;
type Opening = Extract<ReaderWindowRequest, { mode: "open" }>;
type PreviewRequest = {
  readonly from: number;
  readonly preview: { readonly chapterIndex: number; readonly chapterKey: string };
  readonly signal: AbortSignal;
};
export type ChapterRequest =
  number | { readonly from: number; readonly prefetch: -1 | 1 } | PreviewRequest;
type ChapterMiss = {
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
function placeholder(
  entry: Pick<ReaderChapter, "index" | "title" | "key"> & { wordCount?: number },
): ReaderChapter {
  return {
    index: entry.index,
    key: entry.key,
    title: entry.title,
    deferred: true,
    html: "",
    paragraphs: [],
    wordCount: entry.wordCount ?? 0,
  };
}

/** One opening of one book. Keep the directory stable and only three chapter
 * bodies. Comic pages share one image session and contain only lazy URLs. */
export class BookWindow {
  private revision = 0;
  private closed = false;
  private activeIndex?: number;
  private previousIndex: number | undefined;
  private lastDemand?: number;
  private foregroundIndex: number | undefined;
  private queuedForeground: QueuedForeground | undefined;
  private readonly inFlight = new Map<number, ChapterMiss>();
  private readonly refreshes = new Map<number, symbol>();
  private windows = new Map<number, string | undefined>();
  private entries: readonly ReaderChapter[] = [];
  constructor(
    private readonly port: Port,
    private readonly bookId: string,
  ) {}
  publisherStatus: ReaderWindow["publisherStatus"];
  get chapters() {
    return this.entries;
  }

  private release(token?: string) {
    if (token) void this.port.releaseBookWindow?.(this.bookId, token).catch(() => {});
  }

  close() {
    this.closed = true;
    this.revision++;
    this.inFlight.clear();
    this.refreshes.clear();
    this.foregroundIndex = undefined;
    this.queuedForeground?.resolve(undefined);
    this.queuedForeground = undefined;
    for (const token of this.windows.values()) this.release(token);
    this.windows.clear();
    this.entries = [];
  }

  async open(request: Opening) {
    const ticket = ++this.revision;
    const result: ReaderWindow = this.port.loadBookWindow
      ? await this.port.loadBookWindow(this.bookId, request)
      : { chapters: await this.port.loadBookChapters(this.bookId) };
    if (ticket !== this.revision || this.closed) {
      this.release(result.windowId);
      return false;
    }
    let bodies;
    try {
      bodies = result.chapters?.map((ch) => boundChapter(result, ch));
    } catch (error) {
      this.release(result.windowId);
      throw error;
    }
    this.publisherStatus = result.publisherStatus ?? bodies?.[0]?.publisherStatus;
    const opening = bodies?.[0];
    if (!opening) {
      if (!result.toc?.length) {
        this.release(result.windowId);
        throw new Error("Empty reader window");
      }
      this.activeIndex = request.chapterIndex;
      this.windows.set(request.chapterIndex, result.windowId);
      this.entries = result.toc.map(placeholder);
      return true;
    }
    this.activeIndex = opening.index;
    this.windows.set(opening.index, result.windowId);
    if (result.toc) {
      this.entries = result.toc.map((entry) =>
        entry.index === opening.index && entry.key === opening.key ? opening : placeholder(entry),
      );
      if (!this.entries.includes(opening)) {
        this.close();
        throw new Error("Chapter directory changed");
      }
    } else {
      this.entries = bodies ?? [];
    }
    return true;
  }

  /** Invalidate a slower request even if the latest navigation was cached. */
  activate(index: number) {
    this.revision++;
    if (index !== this.activeIndex) this.previousIndex = this.activeIndex;
    this.activeIndex = index;
    this.lastDemand = index;
    if (this.windows.has(index)) {
      const token = this.windows.get(index);
      this.windows.delete(index);
      this.windows.set(index, token);
    }
  }

  /** A definition read never changes navigation, window residency or release order. */
  async loadAnnotationBody(request: ReaderAnnotationBodyLoad, signal: AbortSignal) {
    if (this.closed || signal.aborted) return;
    const body = await this.port.loadAnnotationBody?.(this.bookId, request, signal);
    if (!this.closed && !signal.aborted) return body;
  }

  load(request: ChapterRequest): Promise<ReaderChapter | undefined> {
    if (this.closed) return Promise.resolve(undefined);
    if (this.entries.some((ch) => ch.windowInvalidated?.aborted))
      this.entries = this.entries.map(validChapter);
    if (typeof request !== "number") {
      if (request.from !== this.activeIndex) return Promise.resolve(undefined);
      if ("preview" in request) return this.loadPreview(request);
      const ordinal = this.entries.findIndex((entry) => entry.index === request.from);
      const adjacent = this.entries[ordinal + request.prefetch];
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
    const pending = this.inFlight.get(index);
    if (pending) {
      // A foreground turn can promote an outstanding prefetch, even after
      // an intervening jump. Only one owner validates and releases the token.
      pending.ticket = ticket;
      return pending.promise;
    }
    // A foreground destination replaces the queued prefetch while the previous
    // foreground request is allowed to finish and release its remote window.
    if (this.queuedForeground) this.queuedForeground.resolve(undefined);
    this.queuedForeground = undefined;
    const entry = this.entries.find((item) => item.index === index);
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
    const entry = this.entries.find((item) => item.index === index);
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
    const result = await this.port.loadBookWindow(this.bookId, {
      mode: "chapter",
      chapterIndex: index,
    });
    if (!current() || !this.entries.includes(entry)) {
      this.release(result.windowId);
      return;
    }
    return this.install(entry, result);
  }

  /** Rebind only resident bodies. A refresh never claims foreground navigation. */
  async refreshChapter(index: number): Promise<ReaderChapter | undefined> {
    if (this.closed || !this.port.loadBookWindow) return;
    const pending = this.inFlight.get(index);
    if (pending) await pending.promise;
    const entry = this.entries.find((item) => item.index === index);
    if (!entry || (entry.deferred && index !== this.activeIndex)) return;
    const ticket = Symbol();
    this.refreshes.set(index, ticket);
    try {
      const result = await this.port.loadBookWindow(this.bookId, {
        mode: "chapter",
        chapterIndex: index,
      });
      if (this.closed || this.refreshes.get(index) !== ticket || !this.entries.includes(entry)) {
        this.release(result.windowId);
        return;
      }
      return this.install(entry, result);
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
    const promise = this.loadMissing(entry).finally(() => {
      if (this.inFlight.get(index)?.promise === promise) this.inFlight.delete(index);
      const queued = this.queuedForeground;
      if (queued && !this.inFlight.size) {
        this.queuedForeground = undefined;
        const next = this.startMiss(queued.entry, queued.ticket);
        void next.then(queued.resolve, () => queued.resolve(undefined));
      }
    });
    this.inFlight.set(index, { ticket, promise });
    return promise;
  }

  private async loadMissing(entry: ReaderChapter) {
    const index = entry.index;
    const result = await this.port.loadBookWindow!(this.bookId, {
      mode: "chapter",
      chapterIndex: index,
    });
    if (this.closed || this.inFlight.get(index)?.ticket !== this.revision) {
      this.release(result.windowId);
      return;
    }
    return this.install(entry, result);
  }

  private install(entry: ReaderChapter, result: ReaderWindow) {
    const index = entry.index;
    const raw = result.chapters?.[0];
    let body;
    try {
      body = raw && boundChapter(result, raw);
    } catch (error) {
      this.release(result.windowId);
      throw error;
    }
    if (!body || body.index !== index || body.key !== entry.key) {
      this.release(result.windowId);
      throw new Error("Chapter directory changed");
    }
    const needsSpace = !this.windows.has(index) && this.windows.size >= 3;
    const oldest = needsSpace ? this.coldest() : undefined;
    if (needsSpace) {
      if (oldest === undefined) {
        this.release(result.windowId);
        return;
      }
      this.release(this.windows.get(oldest));
      this.windows.delete(oldest);
    }
    const priorToken = this.windows.get(index);
    this.windows.set(index, result.windowId);
    if (body.publisherStatus) this.publisherStatus = body.publisherStatus;
    else if (result.publisherStatus) this.publisherStatus = result.publisherStatus;
    this.entries = this.entries.map((item) =>
      item.index === index ? body : item.index === oldest ? placeholder(item) : item,
    );
    if (priorToken && priorToken !== result.windowId) this.release(priorToken);
    return body;
  }
}

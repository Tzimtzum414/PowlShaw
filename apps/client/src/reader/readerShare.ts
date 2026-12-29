import type { CircleExcerptInput, ShelfBook } from "@/ports/types";

type ShareBook = Pick<
  ShelfBook,
  | "id"
  | "origin"
  | "stableIdentity"
  | "title"
  | "author"
  | "coReadingBookId"
  | "coReadingSlug"
  | "coReadingTakenDown"
>;

export type ShareRequest = Readonly<{
  destination: "circle" | "salon";
  quote: string;
  chapterKey: string;
  chapterIndex: number;
  visible: () => boolean;
}>;

export type ShareTicket = ShareRequest &
  Readonly<{
    id: number;
    phase: "auth" | "compose";
    generation: number;
    bookId: string;
    bookTitle: string;
    bookAuthor: string;
    aliases: readonly string[];
    sourceLive: () => boolean;
  }>;

export type SharePost =
  | { readonly destination: "circle"; readonly input: CircleExcerptInput }
  | {
      readonly destination: "salon";
      readonly input: {
        readonly title: string;
        readonly body: string;
        readonly categoryLabel: string;
      };
    };

export type ShareGuard = {
  readonly signal: AbortSignal;
  readonly current: () => boolean;
};

export type ShareResult = "published" | "pending" | "failed" | "ignored";

export function salonExcerptSeed(quote: string, title: string): string {
  return `> ${quote}\n\n—— 摘自《${title}》\n\n`;
}

export function createReaderShare(
  render: (next: ShareTicket | null) => void,
  generation: () => number,
  mayWrite: () => boolean,
) {
  let nextId = 0;
  let active: ShareTicket | null = null;
  let flight: AbortController | null = null;

  function replace(next: ShareTicket | null) {
    const past = flight;
    flight = null;
    active = next;
    render(next);
    past?.abort();
  }

  function live(ticket: ShareTicket): boolean {
    return (
      active === ticket &&
      ticket.generation === generation() &&
      ticket.sourceLive() &&
      ticket.visible()
    );
  }

  function close(ticket: ShareTicket | null = active) {
    if (ticket && active === ticket) replace(null);
  }

  function begin(
    request: ShareRequest,
    book: ShareBook,
    signedIn: boolean,
    sourceLive: () => boolean,
  ): boolean {
    if (
      active ||
      book.origin !== "local" ||
      book.coReadingTakenDown ||
      !request.quote.trim() ||
      !sourceLive() ||
      !request.visible()
    ) {
      return false;
    }
    const aliases = [book.id, book.coReadingBookId, book.coReadingSlug].filter((x): x is string =>
      Boolean(x),
    );
    replace({
      ...request,
      id: ++nextId,
      generation: generation(),
      sourceLive,
      phase: signedIn ? "compose" : "auth",
      aliases,
      bookId: book.id,
      bookTitle: book.title,
      bookAuthor: book.author,
    });
    return true;
  }

  function resume(ticket: ShareTicket): boolean {
    if (
      active !== ticket ||
      ticket.phase !== "auth" ||
      generation() !== ticket.generation + 1 ||
      !ticket.sourceLive() ||
      !ticket.visible()
    ) {
      close(ticket);
      return false;
    }
    replace({ ...ticket, phase: "compose", generation: generation() });
    return true;
  }

  function revoke(ids: ReadonlySet<string>) {
    if (active?.aliases.some((id) => ids.has(id))) close();
  }

  async function publish(
    ticket: ShareTicket,
    write: (guard: ShareGuard) => Promise<"published" | "pending">,
    committed: () => void,
  ): Promise<ShareResult> {
    if (active !== ticket || ticket.phase !== "compose" || flight) return "ignored";
    if (!live(ticket) || !mayWrite()) {
      close(ticket);
      return "ignored";
    }
    const attempt = new AbortController();
    flight = attempt;
    const current = () =>
      flight === attempt && !attempt.signal.aborted && live(ticket) && mayWrite();
    let result: ShareResult;
    try {
      result = await write({ signal: attempt.signal, current });
    } catch {
      result = "failed";
    }
    if (!current()) {
      close(ticket);
      return "ignored";
    }
    flight = null;
    if (result === "published") {
      close(ticket);
      committed();
    }
    return result;
  }

  return { begin, close, live, resume, revoke, publish, peek: () => active };
}

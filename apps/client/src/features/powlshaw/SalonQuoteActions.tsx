import {
  createContext,
  lazy,
  Suspense,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { WishAction } from "@/features/wishlist/WishProvider";
import {
  buildSalonCollectionWishKey,
  buildSalonWorkWishKey,
  type WishRecord,
} from "@/features/wishlist/wishSources";
import { useBackHandler } from "@/ports/client-port";
import type { SalonPostItem } from "@/ports/types";
import type { ExcerptCardModalProps, ExcerptSourceAccess } from "@/reader/ExcerptAndLightbox";
import type { PowlshawSpaceViewProps } from "./PowlshawSpaceView";

const ExcerptCardModal = lazy(() =>
  import("@/reader/ExcerptAndLightbox").then((module) => ({ default: module.ExcerptCardModal })),
);

export const SalonWorkGuard = createContext<PowlshawSpaceViewProps["isDeniedWork"]>(undefined);

type LinkedWork = NonNullable<SalonPostItem["linkedWorks"]>[number];
type WishTarget = { collection: SalonPostItem } | { work: LinkedWork };

export function SalonWishAction(target: WishTarget) {
  const collection = "collection" in target;
  const sourceId = (collection ? target.collection.id : target.work.slug)?.trim();
  const title = (collection ? target.collection.title : target.work.title)?.trim();
  if (!sourceId || !title) return null;

  const item: WishRecord = {
    sourceId,
    title,
    createdAt: new Date().toISOString(),
    ...(collection
      ? {
          sourceKind: "salon_collection" as const,
          key: buildSalonCollectionWishKey(sourceId),
          postId: sourceId,
        }
      : {
          sourceKind: "salon_work" as const,
          key: buildSalonWorkWishKey(sourceId),
          workSlug: sourceId,
          author: target.work.penName,
        }),
  };

  return (
    <WishAction
      item={item}
      className="ps-salon-wish ml-auto min-h-11 min-w-11 shrink-0 aria-pressed:underline underline-offset-4"
    />
  );
}

// The guest detail endpoint admits only public posts and published works. A member
// response can include members-only content, so both visibilities must be explicit.
type ShareState = Partial<Pick<ExcerptSourceAccess, "revoked" | "available" | "heimuLocked">> & {
  readonly visibility?: string;
  readonly isPublic?: boolean;
  readonly status?: string;
  readonly hasHeimu?: boolean;
  readonly hasHeimuSpoiler?: boolean;
  readonly isDeleted?: boolean;
  readonly isCollapsed?: boolean;
};
type QuotePost = SalonPostItem &
  ShareState & {
    readonly sourceWorkPublic?: boolean;
    readonly sourceWork?:
      | (NonNullable<SalonPostItem["sourceWork"]> &
          ShareState & { readonly chapterVisibility?: string })
      | null;
  };
type QuoteProps = {
  post: QuotePost;
  isLoggedIn: boolean;
  onSavePng: PowlshawSpaceViewProps["onSavePng"];
  onSharePng?: PowlshawSpaceViewProps["onSharePng"];
  onCopyPng?: PowlshawSpaceViewProps["onCopyPng"];
};

function isPublic(item: ShareState, guest: boolean, confirmed?: boolean) {
  return (
    item.available !== false &&
    item.status !== "taken_down" &&
    !item.revoked &&
    !item.heimuLocked &&
    !item.hasHeimu &&
    !item.hasHeimuSpoiler &&
    !item.isDeleted &&
    !item.isCollapsed &&
    item.isPublic !== false &&
    confirmed !== false &&
    (item.visibility === "public" ||
      item.visibility === "published" ||
      (item.visibility === undefined && (guest || item.isPublic === true || confirmed === true)))
  );
}

export function canShareSalonSource(post: QuotePost, isLoggedIn: boolean) {
  const guest = isLoggedIn === false;
  const source = post.sourceWork;
  return (
    !post.pendingSync &&
    !!source &&
    isPublic(post, guest) &&
    // A negative work/chapter decision always wins over a public post.
    isPublic(source, guest, post.sourceWorkPublic) &&
    (source.chapterVisibility === undefined ||
      source.chapterVisibility === "public" ||
      source.chapterVisibility === "published")
  );
}

export function SalonQuoteActions({
  post,
  isLoggedIn,
  onSavePng,
  onSharePng,
  onCopyPng,
}: QuoteProps) {
  const isDeniedWork = useContext(SalonWorkGuard);
  const source = post.sourceWork;
  const slug = source?.slug?.trim();
  const bookTitle = source?.title?.trim();
  const author = source?.penName?.trim();
  const quote = post.quoteText?.trim();
  if (
    !post.id?.trim() ||
    !canShareSalonSource(post, isLoggedIn) ||
    !source ||
    !slug ||
    !quote ||
    isDeniedWork?.(slug) ||
    /\[\/?黑幕\]|data-heimu|ps-block-heimu/i.test(quote)
  )
    return null;

  return (
    <QuoteButton
      key={JSON.stringify([post.id, slug, quote, bookTitle, author])}
      slug={slug}
      quote={quote}
      bookTitle={bookTitle ?? ""}
      author={author === "Anonymous" ? "" : (author ?? "")}
      onSavePng={onSavePng}
      onSharePng={onSharePng}
      onCopyPng={onCopyPng}
    />
  );
}

type QuoteCard = Pick<QuoteProps, "onSavePng" | "onSharePng" | "onCopyPng"> & {
  slug: string;
  quote: string;
  bookTitle: string;
  author: string;
};

function QuoteButton({ slug, onSavePng, onSharePng, onCopyPng, ...card }: QuoteCard) {
  const isDeniedWork = useContext(SalonWorkGuard);
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  useBackHandler(open, close);

  // Invalidate pending font/canvas work on close, withdrawal, or a change of source.
  const active = useRef(false);
  useLayoutEffect(() => {
    active.current = open;
    return () => {
      active.current = false;
    };
  }, [open]);

  const save: NonNullable<ExcerptCardModalProps["onSavePng"]> = async (filename, base64Png) => {
    if (!active.current || isDeniedWork?.(slug)) {
      close();
      return { cancelled: true };
    }
    const result = await onSavePng?.(filename, base64Png);
    // A late browser fallback must not download a withdrawn quote.
    if (!active.current || isDeniedWork?.(slug)) return { cancelled: true };
    return result ?? false;
  };

  return (
    <div className="ps-salon-quote-actions ps-ui-label">
      <button
        type="button"
        onClick={() => {
          if (!isDeniedWork?.(slug)) setOpen(true);
        }}
      >
        生成书摘图
      </button>
      {open &&
        createPortal(
          <div onKeyDown={(event) => event.stopPropagation()}>
            <Suspense fallback={<span role="status">正在准备书摘图…</span>}>
              <ExcerptCardModal
                open
                onClose={close}
                brandKind="salon"
                {...card}
                source={{ visibility: "public", available: true, canShareNote: false }}
                onSavePng={save}
                {...(onSharePng ? { onSharePng } : {})}
                {...(onCopyPng ? { onCopyPng } : {})}
              />
            </Suspense>
          </div>,
          document.body,
        )}
    </div>
  );
}

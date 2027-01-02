import { z } from "zod";
import {
  createMarginBubbleInputSchema,
  readingTimeIntervalSchema,
  READING_ESSAY_MAX_PUBLIC_QUOTE_WORDS,
} from "../../dto/actions.ts";
import {
  cursorPageRequestSchema as page,
  cursorPageResponseSchema as paged,
} from "./pagination.ts";
import { readingChapterSemanticsSchema } from "./reading-semantics.ts";
import { liveReadingStatusSchema } from "./revocation.ts";
import { edit, reaction, ref, revision, timestamp, visibility, write } from "./shared.ts";

export * from "./reading-semantics.ts";

const book = z.strictObject({ bookSlug: ref });
const pageOfBook = page.extend(book.shape);
const chapterIndex = z.int().positive();
const count = z.int().nonnegative();
export const readingSourceFormat = z.enum([
  "EPUB",
  "FIXED_EPUB",
  "TXT",
  "MD",
  "CBZ",
  "ZIP",
  "MOBI",
  "AZW3",
]);
export const readingPresentation = z.enum(["prose", "comic", "fixed"]);
export const readingBookMetadata = z.object({
  sourceFormat: readingSourceFormat,
  presentation: readingPresentation,
});
const formatFields = {
  sourceFormat: readingSourceFormat.optional(),
  presentation: readingPresentation.optional(),
};
const summary = book.extend({
  ...formatFields,
  bookRef: ref,
  title: ref,
  author: z.string(),
  status: liveReadingStatusSchema,
  enrolled: z.boolean(),
  contentRevision: revision,
  chapterCount: count,
  coverMediaRef: ref.nullish(),
  coverUrl: z.string().nullish(),
  description: z.string().optional(),
  editionNo: z.string().optional(),
  enrolledCount: count.optional(),
  bubbleCount: count.optional(),
  essayCount: count.optional(),
});
const chapter = z.strictObject({
  chapterIndex,
  title: z.string(),
  wordCount: count.optional(),
  bubbleCount: count,
});
export const readingLobbyInput = page.extend({ status: liveReadingStatusSchema.optional() });
export const readingLobbyOutput = paged(
  summary.extend({
    submittedByLabel: z.string().nullish(),
    canWithdraw: z.boolean().optional(),
  }),
);
export const readingOverviewInput = pageOfBook.extend({
  includeProgress: z.literal("1").optional(),
});
export const readingOverviewOutput = summary
  .extend({
    description: z.string(),
    softDeleted: z.boolean(),
    viewerProgress: z
      .lazy(() => z.strictObject({ ...progress, revision, readingSeconds: count }))
      .optional(),
    chapters: paged(chapter),
  })
  .refine((b) => b.enrolled || (!b.softDeleted && b.viewerProgress === undefined));
export const readingEnrollInput = write.extend(book.shape);
export const readingEnrollOutput = book.extend({ bookRef: ref, enrolled: z.literal(true) });
const submissionStatus = z.enum(["active", "recruiting"]);
const submissionMime = z.enum([
  "application/epub+zip",
  "text/plain",
  "text/markdown",
  "application/vnd.comicbook+zip",
  "application/zip",
  "application/x-mobipocket-ebook",
  "application/vnd.amazon.ebook",
]);
export const MEMBER_SUBMIT_CHUNK_BYTES = 2 * 1024 * 1024;
const sha256Hex = z.string().regex(/^[a-f0-9]{64}$/);
export const readingSubmitInput = write.extend({
  title: z.string().trim().min(1).max(120),
  bookAuthor: z.string().trim().min(1).max(80),
  introMarkdown: z.string().max(2000).optional(),
  status: submissionStatus,
  copyrightBasis: z.enum(["club_internal_study", "public_domain", "licensed"]),
  copyrightAcknowledged: z.literal(true),
  mimeType: submissionMime,
  byteLength: z
    .int()
    .min(1)
    .max(100 * 1024 * 1024),
  filename: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .regex(/^(?!\.{1,2}$)[^/\\:*?"<>|\p{Cc}]+$/u),
});
export const readingSubmitOutput = z.strictObject({
  bookId: ref,
  slug: ref,
  jobId: ref,
  uploadUrl: z.string().min(1),
  method: z.literal("PUT"),
  headers: z.strictObject({ "Content-Type": submissionMime }),
  expiresInSeconds: z.int().positive(),
  transport: z.literal("same_origin_chunked").optional(),
  chunkSizeBytes: z.int().positive().max(MEMBER_SUBMIT_CHUNK_BYTES).optional(),
  totalChunks: z.int().min(1).max(50).optional(),
});
export const readingSubmitChunkInput = z.strictObject({
  bookId: ref,
  jobId: ref,
  chunkIndex: z.int().min(0).max(49),
  totalChunks: z.int().min(1).max(50),
  chunkSha256: sha256Hex,
  bytes: z
    .instanceof(Uint8Array)
    .refine((b) => b.byteLength >= 1 && b.byteLength <= MEMBER_SUBMIT_CHUNK_BYTES),
});
export const readingSubmitChunkOutput = z.strictObject({
  jobId: ref,
  chunkIndex: z.int().min(0).max(49),
  receivedBytes: z.int().positive().max(MEMBER_SUBMIT_CHUNK_BYTES),
  sha256: sha256Hex,
});
export const readingSubmitCompleteInput = write.extend({
  bookId: ref,
  jobId: ref,
  totalChunks: z.int().min(1).max(50).optional(),
  fileSha256: sha256Hex.optional(),
  cursor: count.optional(),
});
export const readingSubmitCompleteOutput = z.union([
  z.strictObject({
    status: z.literal("processing"),
    bookId: ref,
    jobId: ref,
    processedCount: count,
    totalCount: count,
    nextCursor: count,
  }),
  z.strictObject({
    ...formatFields,
    completed: z.literal(true).optional(),
    bookId: ref,
    slug: ref,
    title: ref,
    bookAuthor: ref,
    status: liveReadingStatusSchema,
    totalChapters: z.int().positive(),
  }),
]);
export const readingWithdrawInput = write.extend({ bookId: ref });
export const readingWithdrawOutput = z.strictObject({
  bookId: ref,
  slug: ref,
  withdrawn: z.literal(true),
});
export const readingMatrixInput = pageOfBook;
export const readingMatrixOutput = paged(
  z.strictObject({
    readerRef: ref,
    displayName: ref,
    chapterIndex,
    completed: z.boolean(),
    readingSeconds: count,
    avatarUrl: z.string().nullish(),
    completedChapterIndices: z.array(chapterIndex).optional(),
    totalMinutes: count.optional(),
  }),
);

// POST /book is a read. Page the account shelf and manifests independently of the chapter body.
// Only send semantics when requested. Older clients validate strict response objects.
const download = book.extend({
  contentRevision: revision,
  semanticsVersion: readingChapterSemanticsSchema.shape.version.optional(),
});
export const readingBookInput = z.discriminatedUnion("kind", [
  page.extend({ kind: z.literal("shelf") }),
  pageOfBook.extend({ kind: z.literal("manifest") }),
  download.extend({ kind: z.literal("chapter"), chapterIndex }),
  download.extend({
    kind: z.literal("bundle"),
    fromChapterIndex: chapterIndex.optional(),
    maxChapters: z.int().min(1).max(100).optional(),
    maxBytes: z.int().min(65536).max(2_097_152).optional(),
  }),
]);
const downloadMetadata = {
  ...formatFields,
  bookRef: ref,
  contentRevision: revision,
  coverMediaRef: ref.nullish(),
};
export const readingDownloadChapterSchema = chapter
  .omit({ bubbleCount: true })
  .extend({
    sanitizedHtml: z.string(),
    mediaRefs: z.array(ref),
    semantics: readingChapterSemanticsSchema.optional(),
    semanticsStatus: z.enum(["ready", "pending_rebuild"]).optional(),
  })
  // Older downloads signal an unavailable snapshot by omitting semantics.
  .refine(
    ({ semanticsStatus, semantics }) =>
      semanticsStatus === undefined || (semanticsStatus === "ready") === (semantics !== undefined),
    { path: ["semanticsStatus"], message: "Snapshot status does not match chapter semantics" },
  )
  .refine(
    ({ semantics, mediaRefs }) => {
      if (!semantics?.imageOccurrences.length) return true;
      const media = new Set(mediaRefs);
      return semantics.imageOccurrences.every((image) => media.has(image.mediaRef));
    },
    { path: ["semantics", "imageOccurrences"], message: "Unknown chapter media reference" },
  );
export type ReadingDownloadChapterV3 = z.infer<typeof readingDownloadChapterSchema>;

export const readingBookOutput = z.discriminatedUnion("kind", [
  paged(summary).extend({ kind: z.literal("shelf") }),
  paged(chapter).extend({
    kind: z.literal("manifest"),
    ...downloadMetadata,
  }),
  readingDownloadChapterSchema.safeExtend({
    kind: z.literal("chapter"),
    ...downloadMetadata,
    bubbleCount: chapter.shape.bubbleCount,
  }),
  z.strictObject({
    kind: z.literal("bundle"),
    ...downloadMetadata,
    totalChapters: count,
    chapters: z
      .array(readingDownloadChapterSchema)
      .max(100)
      .refine((chapters) => {
        // Legacy chapters can lack snapshots during a batched rebuild. They
        // neither establish a generation nor reset the one already seen.
        let generation: number | undefined;
        for (const { semantics } of chapters) {
          const current = semantics?.semanticGeneration;
          if (current === undefined) continue;
          generation ??= current;
          if (current !== generation) return false;
        }
        return true;
      }, "Conflicting chapter semantic generations"),
    nextChapterIndex: chapterIndex.nullable(),
  }),
]);
export const readingMediaInput = book
  .extend({
    mediaRef: ref,
    kind: z.enum(["cover", "thumbnail"]).optional(),
    width: z.enum(["240", "480"]).optional(),
  })
  .refine((input) => (input.kind === "thumbnail") === (input.width !== undefined));
// Binary success travels directly in the private no-store response body.
export const readingMediaBundleInput = book.extend({
  mediaRefs: z.array(ref).min(1).max(32),
  maxBytes: z.int().min(65536).max(3_670_016).optional(),
});
export const readingMediaBundleOutput = z.instanceof(Uint8Array);
export const readingMediaBundleManifest = z.strictObject({
  items: z.array(
    z.strictObject({
      mediaRef: ref,
      mime: z.literal("image/webp"),
      offset: count,
      length: count,
      sha256: sha256Hex,
    }),
  ),
  missing: z.array(ref),
  remaining: z.array(ref),
});
export const readingMediaOutput = z.instanceof(Uint8Array);

export const readingLocatorSchema = z.strictObject({
  chapterIndex,
  paragraphIndex: count,
  offsetUtf16: count,
  scrollRatio: z.number().min(0).max(1).optional(),
});
const intervals = z.array(readingTimeIntervalSchema.strict()).max(24);
const progress = {
  currentLocator: readingLocatorSchema,
  furthestLocator: readingLocatorSchema,
  chapterCompletions: z
    .array(chapterIndex)
    .max(2000)
    .refine((ids) => new Set(ids).size === ids.length),
};
const bookWrite = write.extend(book.shape);
export const readingSyncInput = bookWrite.extend({ ...progress, readingTimeIntervals: intervals });
export type ReadingSyncInputV3 = z.infer<typeof readingSyncInput>;
export const readingSyncOutput = book.extend({ ...progress, revision, creditedSeconds: count });
export const readingTimeInput = bookWrite.extend({ readingTimeIntervals: intervals.min(1) });
export const readingTimeOutput = book.extend({ creditedSeconds: count });
export const readingBookmarksInput = pageOfBook;
export const readingBookmarksOutput = paged(
  z.strictObject({ bookmarkRef: ref, locator: readingLocatorSchema, createdAt: timestamp }),
);
export const readingBookmarkSetInput = reaction.extend({
  ...book.shape,
  locator: readingLocatorSchema,
});
export const readingBookmarkSetOutput = z.strictObject({ bookmarked: z.boolean() });

export const readingBubblesInput = pageOfBook.extend({ chapterIndex, readerRef: ref.optional() });
// Reuse the whole-chapter (-1) and quote-range invariants on both sides of the wire.
const bubble = createMarginBubbleInputSchema
  .safeExtend({ targetType: z.literal("book_chapter") })
  .strict();
export const readingBubbleCreateInput = bubble.safeExtend(write.shape);
export const readingBubblesOutput = paged(
  bubble.safeExtend({
    bubbleRef: ref,
    readerRef: ref,
    displayName: ref,
    parentRef: ref.nullable(),
    revision,
    createdAt: timestamp,
    cleverCount: count,
    agreeCount: count,
    authorAvatarUrl: z.string().nullish(),
    isMine: z.boolean().optional(),
    likeCount: count.optional(),
    viewerLiked: z.boolean().optional(),
    rootRef: ref.optional(),
  }),
);
export const readingBubbleWithdrawInput = edit.extend({ bubbleRef: ref });
export const readingBubbleReplyInput = write.extend({
  bubbleRef: ref,
  noteText: z.string().trim().min(1).max(2000),
});
export const readingBubbleReactInput = reaction.extend({
  bubbleRef: ref,
  kind: z.enum(["clever", "agree"]),
});

const essayHeader = z.strictObject({
  title: z.string().trim().min(1).max(200),
  authorSlug: ref,
  hasSpoilerWarning: z.boolean(),
  visibility: visibility.or(z.literal("draft")),
});
// Plain-text blocks make the aggregate quote budget verifiable without an HTML parser.
// The server must still recount the final rendered document before publication.
export const readingEssaySchema = essayHeader
  .extend({
    blocks: z
      .array(z.strictObject({ kind: z.enum(["paragraph", "quote"]), text: z.string() }))
      .min(1),
    quotedOriginalWordsCount: count,
  })
  .refine(
    (essay) => {
      if (essay.visibility !== "public") return true;
      let remaining = READING_ESSAY_MAX_PUBLIC_QUOTE_WORDS;
      if (essay.quotedOriginalWordsCount > remaining) return false;
      for (const block of essay.blocks) {
        if (block.kind !== "quote") continue;
        if (block.text.length > remaining * 2) return false;
        remaining -= Array.from(block.text).length;
        if (remaining < 0) return false;
      }
      return true;
    },
    { path: ["quotedOriginalWordsCount"], message: "Public essay quote limit exceeded" },
  );
export const readingEssaysInput = pageOfBook;
const essayProjection = {
  authorAvatarUrl: z.string().nullish(),
  authorName: z.string().optional(),
  body: z.string().optional(),
  excerpt: z.string().optional(),
  quoteCountChars: count.optional(),
};
export const readingEssaysOutput = paged(
  essayHeader.extend({ ...essayProjection, essayRef: ref, updatedAt: timestamp, revision }),
);
export const readingEssayDetailInput = z.strictObject({ essayRef: ref });
export const readingEssayDetailOutput = readingEssaySchema.safeExtend({
  ...essayProjection,
  bookRef: ref.optional(),
  essayRef: ref,
  updatedAt: timestamp,
  revision,
});
export const readingEssaySaveInput = readingEssaySchema
  .safeExtend({ ...edit.shape, bookSlug: ref, essayRef: ref.optional() })
  .refine((e) => e.essayRef !== undefined || e.expectedRevision === 0);

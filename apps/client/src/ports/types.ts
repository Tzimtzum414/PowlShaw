import type {
  BookTypographySwitch,
  ChapterTitleMetadata,
  CustomMarkColor,
  ReaderAnnotationBody,
  ReaderCatalog,
  ReaderDefinitionLocation,
  ReaderDefinitionMetadata,
  ReaderInlineNote,
  ReaderTocTarget,
  TypographyField,
  TypographyOverride,
} from "@powlshaw/contracts";
import type {
  DayReadingPaper,
  ExtraDimLevel,
  HighlightColor,
  HighlightStyle,
  InterfacePaper,
  NightReadingPaper,
  PageTurnMode,
  ThemePreference,
  WritingDirection,
} from "@/lib/v3-tokens";

export type CoReadingSourceFormat =
  "EPUB" | "FIXED_EPUB" | "TXT" | "MD" | "CBZ" | "ZIP" | "MOBI" | "AZW3";

export type CoReadingPresentation = "prose" | "comic" | "fixed";

export type BookFormat = CoReadingSourceFormat | "COREADING";

export type ShelfBookOrigin = "local" | "coreading";

export interface ExportCoverAsset {
  readonly mime: "image/png" | "image/jpeg" | "image/webp";
  readonly base64: string;
  readonly width?: number;
  readonly height?: number;
}
export type TxtEncoding = "auto" | "utf-8" | "gb18030" | "big5" | "shift_jis";
export type StorageMode = "copy" | "link";
export type FileBindingStatus = "ready" | "missing" | "permission_lost" | "changed" | "offline";

export type BookRemoveMode = "remove_entry" | "release_copy" | "delete_with_file";

export interface BookRemoveOptions {
  readonly mode: BookRemoveMode;
  readonly deleteDiskFile?: boolean;
  readonly deleteCloudCopy?: boolean;
  readonly purgeReadingData?: boolean;
}

export interface BookRemoveDiskResult {
  readonly bookId: string;
  readonly title: string;
  readonly status:
    "deleted" | "trashed" | "permission_denied" | "unsupported" | "not_found" | "skipped";
  readonly reason?: string;
}

export interface BookRemoveResult {
  readonly cloudDeletePendingBookIds?: readonly string[];
  readonly removedBookIds: readonly string[];
  readonly releasedBookIds: readonly string[];
  readonly failedBookIds: readonly string[];
  readonly failedDetails?: readonly {
    readonly bookId: string;
    readonly title?: string;
    readonly reason: string;
  }[];
  readonly diskFileResults?: readonly BookRemoveDiskResult[];
  readonly partial: boolean;
}

export interface FolderScanSubfolder {
  readonly name: string;
  readonly count: number;
}

export interface FolderScanPreview {
  readonly scanId: string;
  readonly rootPath: string;
  readonly rootName: string;
  readonly totalFound: number;
  readonly newCount: number;
  readonly alreadyImportedCount: number;
  readonly skippedCount: number;
  readonly truncated: boolean;
  readonly subfolders: readonly FolderScanSubfolder[];
  readonly canWatch: boolean;
}

export interface FolderCommitOptions {
  readonly mode: StorageMode;
  readonly groupBySubfolder: boolean;
  readonly watchFolder?: boolean;
}

export interface LibraryOpProgress {
  readonly opId?: string;
  readonly kind: "scan" | "import" | "remove";
  readonly phase: "scanning" | "importing" | "removing" | "done" | "cancelled";
  readonly completed: number;
  readonly total: number;
  readonly currentTitle?: string;
  readonly importedCount?: number;
  readonly failedCount?: number;
  readonly cancellable?: boolean;
}

export interface LibraryFtsStatus {
  readonly pendingBooks: number;
  readonly indexing: boolean;
}

export interface TextLocator {
  readonly chapterIndex: number;
  readonly chapterKey?: string;
  readonly paragraphIndex: number;
  readonly offsetUtf16: number;
}

export interface ReadingHabits {
  /** null follows the five-minute default, zero disables idle pause. */
  readonly idlePauseMinutes: number | null;
}

export interface ReadingHabitsPort {
  /** Older native builds do not expose a timer patch. */
  read(): Promise<ReadingHabits | null>;
  save(minutes: number, migrate: boolean): Promise<ReadingHabits>;
}

export interface ReadingInterval {
  readonly sessionId: string;
  readonly segmentIndex: number;
  readonly startedAtMs: number;
  readonly endedAtMs: number;
  readonly creditedSeconds: number;
  readonly localDay: string;
  readonly utcOffsetMin: number;
  readonly timezoneId?: string;
  readonly readChars?: number;
}

export interface ReadingProgress {
  readonly chapterIndex: number;
  readonly chapterKey: string;
  readonly chapterTitle: string;
  readonly paragraphIndex?: number;
  readonly offsetUtf16?: number;
  readonly progressPercent: number;
  readonly completedChapterKey?: string;
  readonly elapsedSeconds?: number;
  readonly intervals?: readonly ReadingInterval[];
}

export interface BookmarkInput {
  readonly chapterIndex: number;
  readonly chapterKey: string;
  readonly chapterTitle: string;
  readonly paragraphIndex?: number;
  readonly offsetUtf16?: number;
  readonly excerpt: string;
  readonly bookmarkId?: string;
}

export interface ShelfBook {
  readonly id: string;
  readonly origin: ShelfBookOrigin;
  readonly stableIdentity: string;
  readonly title: string;
  readonly author: string;
  readonly description?: string;
  readonly publisher?: string;
  readonly isbn?: string;
  readonly language?: string;
  readonly format: BookFormat;
  readonly sourceFormat?: CoReadingSourceFormat;
  readonly presentation?: CoReadingPresentation;
  readonly txtEncoding?: TxtEncoding;
  readonly coverUrl?: string | null;
  readonly coverAspectRatio?: number;
  readonly groupIds: readonly string[];
  readonly storageMode: StorageMode;
  readonly bindingStatus: FileBindingStatus;
  readonly currentChapterIndex: number;
  readonly currentChapterTitle: string;
  readonly currentLocator?: TextLocator | null;
  readonly furthestLocator?: TextLocator | null;
  readonly totalChapters: number;
  readonly completedChapterKeys: readonly string[];
  readonly progressPercent: number;
  readonly isFinished: boolean;
  /** Missing only on legacy preview records. Never derived from lastOpenedAt. */
  readonly completedAt?: string | null;
  readonly lastOpenedAt?: string | null;
  readonly importedAt: string;
  readonly fileSizeBytes: number;
  readonly offlineReady: boolean;
  readonly localFileReleased?: boolean;
  readonly coReadingBookId?: string;
  readonly coReadingScope?: string;
  readonly coReadingSlug?: string;
  readonly coReadingTakenDown?: boolean;
  readonly hideAnnotations?: boolean;
  readonly bookMemo?: string;
}

export interface ShelfGroup {
  readonly id: string;
  readonly name: string;
  readonly sortOrder: number;
  readonly bookCount: number;
}

export type {
  ReaderAnnotationBody,
  ReaderCatalog,
  ReaderDefinitionMetadata,
  ReaderDefinitionRange,
  ReaderTocNode,
  ReaderTocTarget,
} from "@powlshaw/contracts";

export type ReaderWindowRequest =
  | { mode: "contents" }
  | { mode: "open"; chapterIndex: number; chapterKey?: string }
  | { mode: "chapter"; chapterIndex: number };

/** A definition read is deliberately separate from a chapter window. It does
 * not acquire, replace or evict a resource session. */
export type ReaderAnnotationBodyRequest = {
  readonly mode: "annotationBody";
  readonly definitionId: string;
  readonly semanticGeneration: number;
  readonly candidateId?: string;
};

/** Local validation context stays out of the native request. */
export type ReaderAnnotationBodyLoad = Omit<ReaderAnnotationBodyRequest, "mode"> &
  ReaderDefinitionMetadata & {
    readonly definitionLocation?: ReaderDefinitionLocation;
    readonly isCurrent?: () => boolean;
  };

/** Read confirmed endnotes without opening the physical chapters containing their definitions. */
export type ReaderEndnoteQuery = {
  readonly semanticGeneration?: number;
} & (
  | { readonly logicalNodeId: string; readonly chapterKey?: string }
  | { readonly chapterKey: string; readonly logicalNodeId?: never }
);

export type ReaderAnnotationBodiesRequest = ReaderEndnoteQuery & {
  readonly mode: "annotationBodies";
};

export type ReaderEndnote = ReaderAnnotationBody & {
  readonly kind: "endnote";
  readonly resolution: "confirmed";
};

export type ReaderTitleMetadata = ChapterTitleMetadata & {
  readonly depth?: number | null;
};

/** Physical spine entry. Several logical destinations can share a single entry. */
export interface ReaderTocEntry extends ReaderDefinitionMetadata {
  readonly index: number;
  readonly key: string;
  readonly title: string;
  readonly wordCount?: number;
  readonly titleMetadata?: ReaderTitleMetadata;
  readonly semanticGeneration?: number;
  readonly contentVersion?: number;
  /** Older adapters also provide heading information directly on the spine entry. */
  readonly headingLevel?: number | null;
  readonly depth?: number | null;
  readonly level?: number | null;
  readonly stableChapterKey?: string;
  readonly endTarget?: ReaderTocTarget;
  readonly endnoteIds?: readonly string[];
}

export type PublisherStatus =
  "restored" | "no_styles" | "partial_unavailable" | "reselect_required" | "parse_failed";

export interface ReaderChapterWindow {
  /** Parser capability. A definition must carry its own semantic version. */
  readonly semanticVersion?: number;
  /** Opaque bind identity. Evict all matching bodies on release or close. */
  readonly windowGeneration?: string;
  /** Book-wide on open, chapter-specific on subsequent loads. */
  readonly publisherStatus?: PublisherStatus;
  readonly toc?: readonly ReaderTocEntry[];
  readonly logicalToc?: ReaderCatalog;
  readonly chapters?: readonly ReaderChapter[];
  readonly windowId?: string;
}

export type ReaderWindow = ReaderChapterWindow;

export interface ReaderChapter extends ReaderTocEntry {
  readonly semanticVersion?: number;
  /** Resource-bearing chapters share this signal. Never reuse an aborted body. */
  readonly windowInvalidated?: AbortSignal;
  readonly windowGeneration?: string;
  readonly windowId?: string;
  readonly publisherStatus?: PublisherStatus;
  readonly publisher?: import("@powlshaw/contracts").PublisherChapter;
  readonly publisherUnavailable?: boolean;
  /** Directory entry. Resolve its body before navigating to it. */
  readonly deferred?: true;
  readonly annotationBodies?: Readonly<Record<string, ReaderAnnotationBody>>;
  readonly html: string;
  readonly paragraphs: readonly ReaderParagraph[];
  readonly wordCount: number;
  readonly imageUrl?: string;
  readonly imageWidth?: number;
  readonly imageHeight?: number;
}

export interface ReloadedTxt {
  readonly chapters: readonly ReaderChapter[];
  readonly marks: readonly ReaderHighlightMark[];
  readonly bookmarks: readonly ReaderBookmark[];
}

export type ImageKind =
  "illustration" | "glyph" | "inline" | "formula" | "note-icon" | "fixed-page";

export interface InlineImageSlot {
  readonly occurrence: number;
  readonly offsetUtf16: number;
  readonly url: string;
  readonly maskUrl?: string | null;
  readonly kind: ImageKind;
  readonly width?: number | null;
  readonly height?: number | null;
  readonly alt?: string;
}

export interface ReaderParagraph {
  readonly index: number;
  readonly id: string;
  readonly text: string;
  readonly hasHeimu?: boolean;
  readonly footnotes?: readonly ReaderInlineNote[];
  readonly inlineRefs?: readonly import("@powlshaw/contracts").ReaderInlineReference[];
  readonly imageUrl?: string;
  readonly imageAlt?: string;
  readonly imageWidth?: number | null;
  readonly imageHeight?: number | null;
  readonly imageKind?: ImageKind;
  readonly isCaption?: boolean;
  readonly inlineImages?: readonly InlineImageSlot[];
  readonly additionalBlockImages?: readonly (Omit<InlineImageSlot, "offsetUtf16"> & {
    readonly ordinal: number;
    readonly paragraph: number;
    readonly offsetUtf16?: number | null;
  })[];
}

export interface MarkSpan {
  readonly paragraphIndex: number;
  readonly startUtf16: number;
  readonly endUtf16: number;
}

export interface ReaderHighlightMark {
  /** A multi-paragraph mark is still one annotation. The first span also fills
   * the legacy position fields. The quotation joins the spans with newlines. */
  readonly spans?: readonly MarkSpan[];
  readonly id: string;
  readonly partition?: "personal" | "account";
  readonly bookId: string | null;
  readonly bookTitle: string;
  readonly bookAuthor: string;
  readonly chapterIndex: number;
  readonly chapterKey: string;
  readonly chapterTitle: string;
  readonly paragraphIndex: number;
  readonly startUtf16: number;
  readonly endUtf16: number;
  readonly exact: string;
  readonly prefix: string;
  readonly suffix: string;
  readonly color: HighlightColor;
  readonly customColor?: CustomMarkColor;
  readonly style: HighlightStyle;
  readonly note: string;
  readonly visibility: "private_self" | "public";
  readonly anchorState: "attached" | "needs_relocation" | "detached";
  readonly originLabel?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ReaderBookmark {
  readonly id: string;
  readonly bookmarkId?: string;
  readonly bookId: string;
  readonly chapterIndex: number;
  readonly chapterKey: string;
  readonly chapterTitle: string;
  readonly paragraphIndex?: number;
  readonly offsetUtf16?: number;
  /** Bookmark output uses startUtf16 for the offset supplied as offsetUtf16. */
  readonly startUtf16?: number;
  readonly excerpt: string;
  readonly createdAt: string;
}

export interface ReaderTypographyPrefs {
  readonly typographyV2?: TypographyOverride;
  readonly fontSizePx: number;
  readonly lineHeight: number;
  readonly marginPreset: "compact" | "standard" | "wide";
  readonly fontKey: string;
  readonly usePublisherStyles: boolean;
  readonly dayPaper: DayReadingPaper;
  readonly nightPaper: NightReadingPaper;
  readonly extraDim: ExtraDimLevel;
  readonly pageTurnMode: PageTurnMode;
  readonly writingDirection: WritingDirection;
  readonly twoColumnDesktop: boolean;
  readonly oneHandNextOnly: boolean;
  readonly showHeaderFooterMeta: boolean;
  readonly immersiveHideStatusBar: boolean;
  readonly volumeKeyTurn: boolean;
  readonly defaultHighlightStyle: HighlightStyle;
}

/** Only explicitly changed fields shadow the global reader preferences. */
export interface BookTypographyOverride extends BookTypographySwitch {
  readonly typographyV2?: TypographyOverride;
  readonly fontFamily?: ReaderTypographyPrefs["fontKey"];
  readonly fontSizePx?: number;
  readonly lineHeight?: number;
  readonly marginLevel?: ReaderTypographyPrefs["marginPreset"];
  readonly layoutMode?: WritingDirection;
  readonly pageTurnAnimation?: PageTurnMode;
  readonly spreadColumns?: 1 | 2;
  readonly usePublisherStyles?: boolean;
}

export type BookTypographyPatch = BookTypographyOverride & {
  readonly resetField?: TypographyField;
  readonly resetFields?: readonly TypographyField[];
};

export interface BookJourneySummary {
  readonly completedAt: string | null;
  readonly bookId: string;
  readonly totalCreditedSeconds: number;
  readonly recentSessions: readonly {
    readonly startedAt: string;
    readonly endedAt: string;
    readonly seconds: number;
  }[];
  readonly markCount: number;
  readonly noteCount: number;
  readonly chaptersTotal: number;
  readonly chaptersCompleted: number;
  readonly chapterItems?: readonly {
    readonly index: number;
    readonly key: string;
    readonly title: string;
    readonly completed: boolean;
  }[];
  readonly nextCursor?: number | null;
}

export interface WishItem {
  readonly key: string;
  readonly sourceKind: "coreading" | "booklist" | "salon_collection" | "salon_work";
  readonly sourceId: string;
  readonly title: string;
  readonly author?: string;
  readonly workSlug?: string;
  readonly postId?: string;
  readonly bookId?: string;
  readonly createdAt: string;
}

export interface AppearancePrefs {
  readonly themePreference: ThemePreference;
  readonly interfacePaper: InterfacePaper;
  readonly paperMist: boolean;
  readonly largeText: boolean;
}

export interface SearchHit {
  readonly bookId: string;
  readonly bookTitle: string;
  readonly chapterIndex: number;
  readonly chapterTitle: string;
  readonly paragraphIndex: number;
  readonly snippet: string;
  readonly matchTerm: string;
}

export interface UserSession {
  readonly authenticated: boolean;
  readonly userId: string;
  readonly accountScope: string;
  readonly username: string;
  readonly displayName: string;
  readonly bio: string;
  readonly avatarUrl: string | null;
  readonly role: string;
  readonly primaryPenName: string;
  readonly authorSlug?: string | null;
}

export interface DeviceSessionInfo {
  readonly id: string;
  readonly deviceLabel: string;
  readonly devicePlatform: string;
  readonly appVersion: string;
  readonly lastSeenAt: string;
  readonly isCurrent: boolean;
}

export interface CoReadingBookSummary {
  readonly id: string;
  readonly slug: string;
  readonly editionNo: string;
  readonly title: string;
  readonly author: string;
  readonly description: string;
  readonly coverUrl: string | null;
  readonly status: "active" | "concluded" | "taken_down";
  readonly enrolled: boolean;
  readonly enrolledCount: number;
  readonly bubbleCount: number;
  readonly essayCount: number;
  readonly totalChapters: number;
  readonly viewerCompletedChapters: number;
  readonly viewerCurrentChapter: number;
  readonly offlineCached: boolean;
  readonly sourceFormat?: CoReadingSourceFormat;
  readonly presentation?: CoReadingPresentation;
  readonly concludedAt?: string | null;
  readonly submittedByLabel?: string | null;
  readonly canWithdraw?: boolean;
  readonly isRecruiting?: boolean;
}

export type CoReadingSubmitStage = "preparing" | "uploading" | "processing" | "done";

export interface CoReadingSubmitPickedFile {
  readonly path: string;
  readonly filename: string;
  readonly title: string;
  readonly author: string;
  readonly mimeType:
    | "application/epub+zip"
    | "text/plain"
    | "text/markdown"
    | "application/vnd.comicbook+zip"
    | "application/zip"
    | "application/x-mobipocket-ebook"
    | "application/vnd.amazon.ebook";
  readonly byteLength: number;
}

export interface CoReadingSubmitInput {
  readonly localBookId?: string;
  readonly filePath?: string;
  readonly title: string;
  readonly bookAuthor: string;
  readonly introMarkdown?: string;
  readonly status: "active" | "recruiting";
  readonly copyrightBasis: "club_internal_study" | "public_domain" | "licensed";
  readonly copyrightAcknowledged: true;
}

export interface CoReadingSubmitResult {
  readonly bookId: string;
  readonly slug: string;
  readonly title: string;
  readonly bookAuthor: string;
  readonly status: "active" | "recruiting" | "concluded";
  readonly totalChapters: number;
  readonly sourceFormat?: CoReadingSourceFormat;
  readonly presentation?: CoReadingPresentation;
}

interface CoReadingQuoteAnchor {
  readonly charOffsetStart?: number | null;
  readonly charOffsetEnd?: number | null;
  readonly quotePrefix?: string | null;
  readonly quoteSuffix?: string | null;
}

export interface CoReadingBubbleInput extends CoReadingQuoteAnchor {
  readonly bookId: string;
  readonly chapterIndex: number;
  readonly paragraphIndex: number;
  readonly quoteText: string;
  readonly body: string;
  readonly visibility: "public" | "private_self";
}

export type MarginBubble = CoReadingBubbleItem;

export interface CoReadingBubbleItem extends CoReadingQuoteAnchor {
  readonly isMine?: boolean;
  readonly revision?: number;
  readonly isWithdrawnPlaceholder?: boolean;
  readonly id: string;
  readonly bookId: string;
  readonly chapterIndex: number;
  readonly paragraphIndex: number;
  readonly quoteText: string;
  readonly body: string;
  readonly authorName: string;
  readonly authorAvatarUrl: string | null;
  readonly authorFilterKey: string;
  readonly visibility: "public" | "private_self";
  readonly likeCount: number;
  readonly viewerLiked: boolean;
  readonly createdAt: string;
  readonly replies: readonly {
    readonly id: string;
    readonly authorName: string;
    readonly authorAvatarUrl: string | null;
    readonly body: string;
    readonly createdAt: string;
  }[];
}

export interface CoReadingEssayItem {
  readonly revision?: number;
  readonly id: string;
  readonly bookId: string;
  readonly title: string;
  readonly authorName: string;
  readonly authorAvatarUrl: string | null;
  readonly excerpt: string;
  readonly body: string;
  readonly hasSpoilerWarning: boolean;
  readonly quoteCountChars: number;
  readonly updatedAt: string;
}

export interface CoReadingMatrixRow {
  readonly readerFilterKey: string;
  readonly readerName: string;
  readonly avatarUrl: string | null;
  readonly currentChapterIndex: number;
  readonly completedChapterIndices: readonly number[];
  readonly totalMinutes: number;
}

export interface CircleExcerptInput {
  readonly bookId?: string;
  readonly bookTitle: string;
  readonly bookAuthor: string;
  readonly quoteText: string;
  readonly commentary: string;
  readonly policyMask: number;
  /** Percentage points, 0–100. Only sent with the progress policy bit. */
  readonly progressPercent?: number;
}

/** 只含已展开的页；hasMore 表示还有更早的内容。 */
export interface TimelineCursor {
  readonly sortKey: string | number;
  readonly id: string;
}

export interface ListCacheNotice {
  readonly stale: boolean;
  readonly cachedAt?: string;
  readonly reason?: string;
}

export interface ListReadOptions {
  readonly cacheOnly?: boolean;
}

export type CoReadingDownloadPhase =
  "checking" | "chapters" | "media" | "committing" | "ready" | "error";

export interface CoReadingDownloadProgress {
  readonly bookId: string;
  readonly slug?: string | null;
  readonly phase: CoReadingDownloadPhase;
  readonly completedChapters: number;
  readonly totalChapters: number;
  readonly completedMedia: number;
  readonly totalMedia: number;
  readonly textReady: boolean;
  readonly errorCode?: string | null;
}

export interface Timeline<T> {
  readonly nextCursor?: TimelineCursor | null;
  readonly items: readonly T[];
  readonly hasMore: boolean;
  readonly cache?: ListCacheNotice;
}

export interface CircleFeedEntry {
  readonly lastReplyAt?: string | null;
  readonly visibility?: string;
  readonly revision?: number;
  readonly isWithdrawnPlaceholder?: boolean;
  readonly id: string;
  readonly kind: "coreading_bubble" | "local_excerpt" | "book_list";
  readonly authorName: string;
  readonly authorAvatarUrl: string | null;
  readonly createdAt: string;
  readonly quoteText?: string;
  readonly commentary: string;
  readonly bookTitle?: string;
  readonly bookAuthor?: string;
  readonly bookCoverUrl?: string | null;
  readonly progressPercent?: number | null;
  readonly chapterLabel?: string;
  readonly coReadingSlug?: string;
  readonly listTitle?: string;
  readonly listItems?: readonly {
    readonly title: string;
    readonly author: string;
    readonly coverUrl?: string | null;
    readonly recommendation: string;
  }[];
  readonly likeCount: number;
  readonly viewerLiked: boolean;
  readonly replyCount: number;
  readonly replies: readonly {
    readonly id: string;
    readonly authorName: string;
    readonly authorAvatarUrl?: string | null;
    readonly body: string;
    readonly createdAt: string;
  }[];
}

export type LocalBackupRequest =
  { action: "preview" } | { action: "cancel" | "restore" | "notes" | "undo"; ticket: string };

export interface BackupPreview {
  readonly restored: false;
  readonly ticket: string;
  readonly preview: {
    readonly books: number;
    readonly marks: number;
    readonly groups: number;
    readonly originals: number;
    readonly conflicts: number;
    readonly removed: number;
    readonly invalidBooks: number;
    readonly notes: { matched: number; duplicates: number; unmatched: number };
  };
}

export type LocalBackupPreview = BackupPreview;

export type LocalBackupImportResult =
  | BackupPreview
  | { restored: false; cancelled: true }
  | { restored: false; undone: number; kept: number }
  | ByosRestoreResult;

export interface ByosRestoreResult {
  readonly restored: true;
  readonly booksRestored: number;
  readonly marksRestored: number;
  readonly groupsRestored: number;
  readonly partial?: boolean;
  readonly booksFailed?: number;
  readonly failedBookIds?: string[];
  readonly conflicts?: readonly SyncConflictItem[];
  readonly undoTicket?: string;
}

export interface PowlshawBulletinItem {
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  readonly body: string;
  readonly pinned: boolean;
  readonly publishedAt: string;
}

export type SalonSortOption = "recent" | "reply";

export interface SalonPost {
  readonly repliesNextCursor?: string | TimelineCursor | null;
  readonly visibility?: string;
  readonly id: string;
  readonly kind: "folio" | "note" | "thread";
  readonly title: string;
  readonly summary: string;
  readonly body: string;
  readonly sanitizedHtml?: string;
  readonly authorName: string;
  readonly authorAvatarUrl: string | null;
  readonly authors?: readonly {
    readonly name: string;
    readonly profileSlug?: string | null;
    readonly avatarUrl?: string | null;
  }[];
  readonly categoryLabel: string;
  readonly prefixTag?: string | null;
  readonly folioType?: "official_work" | "personal_collection";
  readonly workSlug?: string;
  readonly quoteText?: string;
  readonly sourceWork?: {
    readonly slug: string;
    readonly title: string;
    readonly penName: string;
    readonly chapterSlug?: string;
  } | null;
  readonly linkedWorks?: readonly {
    readonly slug: string;
    readonly title: string;
    readonly penName: string;
    readonly trackLabel?: string;
    readonly curatorNote?: string;
  }[];
  readonly publishedMonth?: string;
  readonly likeCount: number;
  readonly viewerLiked: boolean;
  readonly entryCount?: number;
  readonly replyCount: number;
  readonly lastReplyAt?: string | null;
  readonly pinned?: boolean;
  readonly pendingSync?: boolean;
  readonly createdAt: string;
  readonly replies: readonly {
    readonly id: string;
    readonly parentRef?: string | null;
    readonly authorName: string;
    readonly authorAvatarUrl?: string | null;
    readonly body: string;
    readonly createdAt: string;
  }[];
}

export type SalonPostItem = SalonPost;

export interface ApiOriginInfo {
  readonly origin: string;
  readonly defaultOrigin: string;
  readonly isCustom: boolean;
}

export interface ApiConnectionProbeResult {
  readonly ok: boolean;
  readonly baseUrl: string;
  readonly latencyMs: number;
  readonly serverVersion?: string;
  readonly errorCode?: string;
  readonly message: string;
}

export interface AppUpdateInfo {
  readonly status: "available" | "current" | "unavailable";
  readonly currentVersion: string;
  readonly latestVersion: string;
  readonly hasUpdate: boolean;
  readonly tagName: string;
  readonly title: string;
  readonly notesSummary: readonly string[];
  readonly publishedAt: string | null;
  readonly downloadUrl: string | null;
  readonly releaseUrl: string | null;
  readonly platform?: string;
  readonly fileName?: string | null;
  readonly byteSize?: number | null;
  readonly sha256?: string | null;
  readonly canInAppDownload?: boolean;
  readonly canDirectInstall?: boolean;
  readonly isFallback?: boolean;
  readonly errorCode?: string | null;
}

export interface AppUpdatePrefs {
  readonly autoCheckOnLaunch: boolean;
  readonly autoUpdateEnabled: boolean;
  readonly checkIntervalHours: number;
  readonly lastCheckedAtMs: number;
  readonly lastAttemptAtMs?: number;
  readonly lastSuccessAtMs?: number;
  readonly consecutiveFailures?: number;
  readonly lastErrorCode?: string | null;
  readonly nextRetryAtMs?: number;
  readonly ignoredVersion: string | null;
  readonly lastDownloadedVersion: string | null;
  readonly lastDownloadedFileName: string | null;
  readonly lastDownloadedPath: string | null;
  readonly lastDownloadedSha256: string | null;
}

export interface AppUpdateDownloadProgress {
  readonly phase: "downloading" | "verifying" | "ready" | "cancelled" | "error";
  readonly version: string;
  readonly downloadedBytes: number;
  readonly totalBytes: number;
  readonly bytesPerSec: number;
  readonly sha256Verified?: boolean;
  readonly fileName?: string | null;
  readonly savedPath?: string | null;
  readonly errorCode?: string | null;
}

export interface AppUpdateDownloadResult {
  readonly downloaded: boolean;
  readonly version: string;
  readonly fileName: string;
  readonly savedPath: string;
  readonly byteSize: number;
  readonly sha256: string;
  readonly sha256Verified: boolean;
}

export interface AppUpdateInstallResult {
  readonly launched: boolean;
  readonly needsPermission?: boolean;
  readonly sideloadRequired?: boolean;
  readonly mode?: "installer" | "reveal" | "sideload";
}

export interface ByosConnectionTestResult {
  readonly ok: boolean;
  readonly latencyMs?: number;
  readonly detail?: string;
  readonly errorCode?: string;
  readonly message?: string;
}

export interface LibraryEventEdition {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
  readonly editionNumber: string;
  readonly kind: "contest" | "event";
  readonly theme: string;
  readonly workCount: number;
}

export interface LibraryWorkSummary {
  readonly id: string;
  readonly slug: string;
  readonly editionSlug: string;
  readonly ordinal: string;
  readonly title: string;
  readonly penName: string;
  readonly trackLabel: string;
  readonly wordCount: number;
}

export interface LibraryWorkContent extends LibraryWorkSummary {
  readonly allowBookshelf: false;
  readonly chapterSlug?: string | null;
  readonly sanitizedHtml: string;
  readonly subtitle?: string;
  readonly penNames: readonly string[];
  readonly editionTitle?: string;
  readonly updatedStampLabel?: string | null;
  readonly toc: readonly {
    readonly slug: string;
    readonly title: string;
    readonly ordinal: number;
    readonly wordCount?: number;
    readonly isCurrent: boolean;
  }[];
  readonly currentChapter: {
    readonly slug: string;
    readonly title: string;
    readonly ordinal: number;
    readonly prevChapterSlug: string | null;
    readonly nextChapterSlug: string | null;
  } | null;
  readonly sidenotes: readonly {
    readonly id: string;
    readonly anchorText?: string;
    readonly label?: string;
    readonly body: string;
    readonly authorName?: string;
  }[];
  readonly backlinks: readonly {
    readonly id: string;
    readonly kind: "folio" | "event" | "thread" | "note";
    readonly title: string;
    readonly subtitle?: string;
    readonly targetSlug?: string;
    readonly trackSlug?: string;
    readonly postId?: string;
  }[];
  readonly adjacent: {
    readonly prev: {
      readonly slug: string;
      readonly title: string;
      readonly penName: string;
    } | null;
    readonly next: {
      readonly slug: string;
      readonly title: string;
      readonly penName: string;
    } | null;
  };
  readonly comments: readonly {
    readonly id: string;
    readonly authorName: string;
    readonly authorAvatarUrl?: string | null;
    readonly body: string;
    readonly createdAt: string;
  }[];
  readonly paragraphs: readonly ReaderParagraph[];
}

export interface InboxMessage {
  readonly id: string;
  readonly kind: "bubble_reply" | "like" | "salon_reply" | "askbox" | "system";
  readonly title: string;
  readonly preview: string;
  readonly read: boolean;
  readonly createdAt: string;
  readonly targetUrl?: string | null;
  readonly notificationType?: string | null;
}

export interface ReadingDayStat {
  readonly date: string;
  readonly minutes: number;
  readonly seconds?: number;
  readonly booksRead: readonly string[];
  readonly bookSeconds?: Readonly<Record<string, number>>;
}

export interface ReadingBookStat {
  readonly bookId: string;
  readonly title: string;
  readonly author?: string;
  readonly totalSeconds: number;
  readonly activeDays: number;
  readonly readChars?: number;
  readonly charsPerMinute?: number | null;
  readonly isFinished?: boolean;
  readonly completedAt?: string | null;
  readonly coverUrl?: string | null;
}

export interface ReadingStatsSummary {
  readonly totalMinutes: number;
  readonly totalSeconds?: number;
  readonly todaySeconds?: number;
  readonly monthActiveDays: number;
  readonly finishedCount: number;
  readonly notesCount: number;
  readonly streakDays?: number;
  readonly longestStreakDays?: number;
  readonly hourlyDistribution?: readonly number[];
  readonly bookStats?: readonly ReadingBookStat[];
  readonly undatedRemoteSeconds?: number;
  readonly days: readonly ReadingDayStat[];
}

export type ByosProviderKind = "webdav" | "s3" | "gdrive" | "onedrive";

export interface ByosSyncConfigInput {
  readonly provider: ByosProviderKind;
  readonly endpointUrl?: string;
  readonly bucket?: string;
  readonly region?: string;
  readonly username?: string;
  readonly secret?: string;
  readonly syncBookFiles?: boolean;
  readonly autoSyncOnLaunch?: boolean;
}

export type LocalBackupExportResult =
  | { readonly status: "saved"; readonly filename: string; readonly bytes: number }
  | { readonly status: "cancelled" };

export type NotesExportResult =
  { readonly status: "saved"; readonly filename: string } | { readonly status: "cancelled" };

export interface ByosGdriveAuthStart {
  readonly started: boolean;
  readonly nonce: string;
  readonly expiresAtMs: number;
}

export type ByosAutoSyncMode = "off" | "launch" | "smart";

export type ByosProxyMode = "system" | "direct" | "custom";
export type ByosApiProxyMode = ByosProxyMode | "auto" | "inherit";

export type DriveProvider = "gdrive" | "onedrive";
export type DriveChoices = Pick<DriveFinishInput, "syncBookFiles" | "autoSyncOnLaunch">;
export interface DriveFinishInput {
  code: string;
  nonce: string;
  syncBookFiles?: boolean;
  autoSyncOnLaunch?: boolean;
}
export interface PendingDriveAuth {
  provider?: DriveProvider;
  nonce: string;
  expiresAtMs: number;
  syncBookFiles: boolean;
  autoSyncOnLaunch: boolean;
}
export type PendingDriveCallback = Partial<PendingDriveAuth> & { url: string | null };
export type ByosPolicyPatch = Partial<ByosSyncPolicy> & {
  autoSyncOnLaunch?: boolean;
  restoreBookId?: string;
};
export type ByosCancelResult = {
  cancelled: boolean;
  state: "accepted" | "queued_cancelled" | "committing" | "already_finished";
};
export interface ByosSystemNetworkSnapshot {
  readonly networkType: string;
  readonly metered: boolean;
  readonly vpnActive: boolean;
  readonly httpProxy?: string | null;
  readonly httpsProxy?: string | null;
  readonly socksProxy?: string | null;
  readonly pacUrl?: string | null;
  readonly bypassList?: readonly string[];
  readonly source: string;
}
export interface ByosDetectedLocalProxy {
  readonly url: string;
  readonly protocol: string;
  readonly port: number;
  readonly label: string;
  readonly latencyMs: number;
}
export interface ByosLocalProxyDetectionResult {
  readonly proxies: readonly ByosDetectedLocalProxy[];
  readonly systemNetwork: ByosSystemNetworkSnapshot;
  readonly effectiveSystemProxy: string | null;
}
export interface ByosNetworkSegment {
  ok: boolean;
  status: number | null;
  errorCode: string;
  latencyMs: number;
  routeUsed?: "direct" | "proxy" | "vpn" | null;
}
export interface ByosDiagnosis {
  provider: DriveProvider;
  systemNetwork?: ByosSystemNetworkSnapshot;
  effectiveSystemProxy?: string | null;
  relay: ByosNetworkSegment;
  cloud: ByosNetworkSegment;
  authState?: "authorized" | "expired" | "forbidden" | "unconfigured" | "unknown";
  vaultAccess?: boolean | null;
  journalReadable?: boolean | null;
  writeCapability?: boolean | null;
  capabilityErrors?: Partial<
    Record<"vaultAccess" | "journalReadable" | "writeCapability", ByosFailure>
  >;
  pacNotice?: string | null;
}
export interface ByosQuota {
  provider: ByosProviderKind;
  checkedAt: string;
  usedBytes: number | null;
  totalBytes: number | null;
  remainingBytes: number | null;
  localBytes?: number;
  lastAudit?: ByosCloudAudit | null;
}
export interface ByosNetworkPrefs {
  readonly mobileDataOriginals?: boolean;
  readonly apiProxyMode?: ByosApiProxyMode;
  readonly apiProxyUrl?: string | null;
  readonly updaterProxyMode?: ByosProxyMode | "inherit";
  readonly updaterProxyUrl?: string | null;
  readonly proxyMode: ByosProxyMode;
  readonly proxyUrl?: string | null;
  readonly weakNetworkMode: boolean;
}

export interface ByosSyncPolicy {
  readonly syncReadingData: boolean;
  readonly syncNotes: boolean;
  readonly syncPreferences: boolean;
  readonly syncBookFiles: boolean;
  readonly excludedBookIds: readonly string[];
  readonly autoSyncMode?: ByosAutoSyncMode;
  readonly syncConcurrency?: number;
  readonly extensions?: ByosExtensionPolicy;
}

export type ByosSyncPhase =
  | "preparing"
  | "metadataUpload"
  | "metadataDownload"
  | "originalsUpload"
  | "originalsDownload"
  | "auditing"
  | "pruning"
  | "deleting"
  | "failed"
  | "partial"
  | "completed"
  | "cancelled";

export const BYOS_SYNC_PHASES: readonly ByosSyncPhase[] = [
  "preparing",
  "metadataUpload",
  "metadataDownload",
  "originalsUpload",
  "originalsDownload",
  "auditing",
  "pruning",
  "deleting",
  "failed",
  "partial",
  "completed",
  "cancelled",
];

export interface ByosSyncProgress {
  readonly jobId: string;
  readonly seq: number;
  readonly lastProgressAt: number;
  readonly queued: boolean;
  readonly cancellable: boolean;
  readonly errorSummary?: string;
  readonly phase: ByosSyncPhase;
  readonly bookId?: string | null;
  readonly bookTitle?: string | null;
  readonly completedItems: number;
  readonly totalItems: number;
  readonly completedBytes: number;
  readonly totalBytes: number;
  readonly bytesPerSec: number;
  readonly message: string;
}

export interface ByosActiveSyncState {
  readonly queue?: readonly ByosSyncProgress[];
  readonly syncing: boolean;
  readonly progress: ByosSyncProgress | null;
}

export interface ByosSyncHistoryEntry {
  readonly id: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly durationMs: number;
  readonly trigger:
    "manual" | "auto_launch" | "auto_debounced" | "book" | "prune" | "audit" | "delete";
  readonly outcome: "success" | "partial" | "cancelled" | "error";
  readonly uploadedBooks: number;
  readonly downloadedBooks: number;
  readonly bytesTransferred: number;
  readonly conflictsCount: number;
  readonly omittedCount: number;
  readonly errorSummary?: string | null;
}

export interface ByosCloudBookEntry {
  readonly hash: string;
  readonly complete: boolean;
  readonly chunkCount: number;
  readonly estimatedBytes: number;
  readonly hasDeletionMarker: boolean;
  readonly hasPendingDelete: boolean;
  readonly isOrphan: boolean;
  readonly bookId?: string | null;
  readonly title?: string | null;
}

export interface ByosCloudAudit {
  readonly journalSegmentCount: number;
  readonly bookCount: number;
  readonly completeBookCount: number;
  readonly orphanBookCount: number;
  readonly orphanChunkCount: number;
  readonly stalePendingDeletions: number;
  readonly totalBookChunks: number;
  readonly estimatedBookBytes: number;
  readonly estimatedOrphanBytes: number;
  readonly auditedAt?: string | null;
  readonly books: readonly ByosCloudBookEntry[];
}

export interface ByosOrphanPruneReport {
  readonly removedChunks: number;
  readonly removedMarkers: number;
  readonly freedEstimatedBytes: number;
  readonly skippedActive: number;
}

export interface ByosHistoryResult {
  readonly entries: readonly ByosSyncHistoryEntry[];
  readonly lastAudit: ByosCloudAudit | null;
}

export interface ByosFailure {
  readonly code: string;
  readonly stage: string;
  readonly message?: string;
  readonly status?: number;
  readonly retryable?: boolean;
  readonly retryAfterSeconds?: number | null;
  readonly action?: string;
  readonly attemptId?: string;
}

export interface ByosInvokeError extends Error {
  readonly code?: string;
  readonly status?: number;
  readonly failure?: ByosFailure;
}

export interface ByosSyncAttempt {
  readonly id: string;
  readonly startedAt: string;
  readonly finishedAt?: string | null;
  readonly trigger: string;
  readonly outcome: string;
  readonly phase?: string;
  readonly errorCode?: string;
  readonly retryable?: boolean;
  readonly retryAfterSeconds?: number | null;
  readonly uploadCount?: number;
  readonly downloadCount?: number;
  readonly omittedCount?: number;
  readonly failure?: ByosFailure | null;
}

export interface ByosAttemptsResult {
  readonly entries: readonly ByosSyncAttempt[];
}

// The native policy owns the stream flags and their defaults.
export type ByosExtensionPolicy = Readonly<Record<string, boolean | number | undefined>> & {
  readonly encryptedTranslationKeys?: boolean;
  readonly syncDictionaryFiles?: false;
  readonly syncFontFiles?: false;
  /** Local status from getByosExtensionPolicy, never sent as a patch. */
  readonly translationKeysUnlocked?: boolean;
};

export type ByosTranslationKeySyncInput =
  | { readonly enabled: true; readonly passphrase: string }
  | { readonly enabled: false; readonly passphrase?: never };

export type PortableTranslationProfiles = readonly (Omit<
  TranslationProviderProfile,
  "hasApiKey" | "allowLocal"
> & { readonly apiKey?: never })[];

export type PortableDictionaryCatalog = readonly Pick<
  DictionaryInfo,
  "id" | "name" | "format" | "language" | "enabled" | "sortOrder"
>[];

// Portable font identity only. Local font files and reader layout stay on the device.
export interface PortableFontPreferences {
  readonly fontKey?: string;
  readonly fonts?: readonly Pick<CustomReadingFont, "id" | "name" | "family">[];
}

export interface ByosExtensionBundle {
  readonly version: number;
  readonly translation?: PortableTranslationProfiles;
  readonly dictionaries?: PortableDictionaryCatalog;
  readonly fonts?: PortableFontPreferences;
  readonly habits?: Readonly<Record<string, unknown>>;
}

// Envelopes are opaque to the webview. Only the native key store opens them.
export type TranslationKeyEnvelope = {
  readonly version: 1;
  readonly mCost: number;
  readonly tCost: number;
  readonly pCost: number;
  readonly salt: readonly number[];
  readonly nonce: readonly number[];
  readonly ciphertext: readonly number[];
  readonly apiKey?: never;
  readonly passphrase?: never;
};

interface TranslationKeyBinding {
  readonly vaultId: string;
  readonly profileId: string;
  readonly endpointOrigin: string;
}

export interface SealTranslationKeyInput extends TranslationKeyBinding {
  readonly passphrase: string;
  readonly apiKey: string;
}

export interface OpenTranslationKeyInput extends TranslationKeyBinding {
  readonly passphrase: string;
  readonly envelope: TranslationKeyEnvelope;
}

export interface RewrapTranslationKeyInput extends TranslationKeyBinding {
  readonly oldPassphrase: string;
  readonly newPassphrase: string;
  readonly envelope: TranslationKeyEnvelope;
}

export type ByosOmissionReason =
  | "missing"
  | "permission_lost"
  | "changed"
  | "unreadable"
  | "remote_missing"
  | "invalid_identity"
  | "cleanup_failed";

export interface ByosBookSyncItem {
  readonly cloudAvailable: boolean;
  readonly cloudDeleted: boolean;
  readonly deletePending: boolean;
  readonly bookId: string;
  readonly title: string;
  readonly author: string;
  readonly format: ShelfBook["format"];
  readonly fileSizeBytes: number;
  readonly storageMode: StorageMode;
  readonly includeOriginal: boolean;
  readonly remoteStored: boolean;
  readonly state: "synced" | "pending_upload" | "pending_download" | "excluded" | "error";
  readonly reason?: ByosOmissionReason;
}

export type DeleteState = "confirmed" | "pending" | "failed" | "skipped" | "missing";
export interface ByosDeleteResult {
  bookId: string;
  state: DeleteState;
  status: DeleteState;
  errorSummary: string | null;
}
export interface ByosContentInventory {
  readonly results?: readonly ByosDeleteResult[];
  readonly policy: ByosSyncPolicy;
  readonly counts: {
    readonly books: number;
    readonly syncedOriginals: number;
    readonly pendingOriginals: number;
    readonly excludedOriginals: number;
    readonly errorOriginals: number;
    readonly marks: number;
    readonly bookmarks: number;
    readonly groups: number;
  };
  readonly books: readonly ByosBookSyncItem[];
}

export interface ByosStatus {
  /** Local snapshot returned by setByosTranslationKeySync only. */
  readonly translationKeyPolicy?: ByosExtensionPolicy;
  readonly pendingAuth?: PendingDriveAuth;
  readonly syncPolicy?: ByosSyncPolicy;
  readonly omittedBookFiles?: number;
  readonly omissionReasons?: Partial<Record<ByosOmissionReason, number>>;
  readonly omittedBooks?: readonly {
    readonly bookId: string;
    readonly title: string;
    readonly reason: ByosOmissionReason;
  }[];
  readonly available?: boolean;
  readonly connected: boolean;
  readonly provider: ByosProviderKind | null;
  readonly endpointLabel: string;
  readonly syncBookFiles: boolean;
  readonly autoSyncOnLaunch?: boolean;
  readonly lastSyncAt: string | null;
  readonly retryAt?: number;
  readonly latestAttempt?: {
    readonly outcome?: string;
    readonly finishedAt?: number | null;
    readonly retryAfterSeconds?: number | null;
  } | null;
  readonly pendingKnown?: boolean;
  readonly pendingOps: number;
  readonly pendingOpsForDestination?: number;
  readonly pendingMainOps?: number;
  readonly pendingExtensionOps?: number;
  readonly pendingDeletions?: number;
  readonly conflicts: readonly SyncConflictItem[];
}

export interface SyncConflictItem {
  readonly id: string;
  readonly entityLabel: string;
  readonly bookTitle: string;
  readonly localText: string;
  readonly remoteText: string;
  readonly localUpdatedAt: string;
  readonly remoteUpdatedAt: string;
}

export type SnapshotField =
  "id" | "bookId" | "kind" | "visibility" | "title" | "quote" | "note" | "updatedAt";
export interface NotesSnapshot {
  records: readonly ({ id: string; kind?: "mark" | "bookmark" } & (
    | { scopeKey: string; partition?: "personal" | "account" }
    | { partition: "personal"; scopeKey?: "device" }
  ))[];
  format: "markdown" | "md" | "txt" | "json";
  fields?: readonly SnapshotField[];
  public?: boolean;
}
export type NotesSnapshotResult =
  | { status: "saved"; cancelled: false; filename: string; count: number }
  | { status: "cancelled"; cancelled: true };
export interface StorageUsageBreakdown {
  readonly notesAndDbBytes?: number;
  readonly localParsedTextBytes?: number;
  readonly dbOverheadBytes?: number;
  readonly unclassifiedBytes?: number;
  readonly importedFontsBytes?: number;
  readonly dictionariesBytes?: number;
  readonly translationCacheBytes?: number;
  readonly netCacheBytes?: number;
  readonly tempFilesBytes?: number;
  readonly pendingInstallerBytes?: number;
  readonly oldInstallersBytes?: number;
  readonly incompleteTransfersBytes?: number;
  readonly safeCleanableBytes?: number;
  readonly reclaimableDbBytes?: number;
  readonly totalDiskBytes?: number;
  readonly freedBytes?: number;
  readonly localBooksBytes: number;
  readonly coReadingCacheBytes: number;
  readonly coverThumbnailsBytes: number;
  readonly ftsIndexBytes: number;
}

export interface StorageLocationItem {
  readonly id: string;
  readonly kind: "data_root" | "books_dir" | "backup_dir";
  readonly backend: "local_fs" | "android_saf" | "ios_sandbox";
  readonly displayName: string;
  readonly locator: string;
  readonly state: "ready" | "permission_lost" | "missing" | "migrating";
  readonly isDefault?: boolean;
  readonly updatedAt: number;
}

export interface LocationPickTicket {
  readonly ticketId: string;
  readonly displayName: string;
  readonly locator: string;
  readonly availableBytes?: number | null;
}

export interface BookStorageUsage {
  readonly bookId: string;
  readonly originalBytes: number;
  readonly textBytes: number;
  readonly imageBytes: number;
  readonly indexBytes: number;
  readonly cacheBytes: number;
  readonly reclaimableBytes: number;
  readonly indexEstimated: boolean;
}

export interface JobRef {
  readonly jobId: string;
}

export interface JobSnapshot {
  readonly jobId: string;
  readonly state: "queued" | "running" | "done" | "failed" | "cancelled";
  readonly phase: string;
  readonly completed: number;
  readonly total?: number;
  readonly errorCode?: string | null;
  readonly result?: Record<string, unknown> | null;
}

export type BookExportFormat = "original" | "epub" | "txt";
export type BookExportDestination = "share" | "save";

export interface BookImageItem {
  readonly id: string;
  readonly chapterIndex: number;
  readonly chapterKey: string;
  readonly chapterTitle: string;
  readonly paragraphIndex: number;
  readonly imageOrdinal: number;
  readonly url: string;
  readonly width?: number | null;
  readonly height?: number | null;
  readonly alt?: string;
}

export type TranslationProviderKind = "openai_compatible" | "anthropic" | "gemini" | "deepl";
export type TranslationDisplayMode = "off" | "bilingual" | "translation_only";

export interface TranslationProviderProfile {
  readonly id: string;
  readonly name: string;
  readonly kind: TranslationProviderKind;
  readonly allowLocal?: boolean;
  readonly presetId?: string;
  readonly baseUrl: string;
  readonly model: string;
  readonly systemPrompt?: string;
  readonly temperature?: number;
  readonly hasApiKey: boolean;
}

export interface TranslationSettings {
  readonly activeProviderId: string | null;
  readonly targetLang: string;
  readonly concurrency: number;
  readonly providers: readonly TranslationProviderProfile[];
}

export interface TranslationRequest {
  readonly bookId: string;
  readonly chapterKey: string;
  readonly providerId: string;
  readonly targetLang: string;
  readonly mode: "selection" | "visible" | "retry";
  readonly paragraphs?: readonly number[];
  readonly texts?: readonly string[];
  readonly selection?: {
    readonly paragraphIndex: number;
    readonly startUtf16: number;
    readonly endUtf16: number;
  };
  readonly generation: number;
}

export interface TranslationDeltaEvent {
  readonly mode?: TranslationRequest["mode"];
  readonly jobId: string;
  readonly generation: number;
  readonly bookId: string;
  readonly chapterKey: string;
  readonly paragraphIndex: number;
  readonly text: string;
  readonly done: boolean;
  readonly cached?: boolean;
  readonly error?: string | null;
}

export interface TranslationModelsResult extends TranslationTestResult {
  readonly models: readonly string[];
}

export interface TranslationTestResult {
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly sample?: string;
  readonly errorCode?: string;
  readonly message: string;
}

export type DictionaryFormat = "stardict" | "mdict" | "tsv" | "json";

export interface DictionaryInfo {
  readonly id: string;
  readonly name: string;
  readonly format: DictionaryFormat;
  readonly language?: string;
  readonly byteSize: number;
  readonly entryCount: number;
  readonly enabled: boolean;
  readonly sortOrder: number;
  readonly state: "ready" | "indexing" | "error";
  readonly importedAt: number;
}

export interface DictionaryEntryResult {
  readonly dictionaryId: string;
  readonly dictionaryName: string;
  readonly headword: string;
  readonly matchedLemma?: string | null;
  readonly definitionHtml: string;
  readonly definitionText: string;
}

export interface DictionaryLookupResponse {
  readonly term: string;
  readonly entries: readonly DictionaryEntryResult[];
  readonly suggestions: readonly string[];
}

export type AppLockState = "hidden" | "visible" | "idle";

export interface AppLockConfig {
  readonly enabled: boolean;
  readonly hasPin: boolean;
  readonly biometricSupported?: boolean;
  readonly biometricEnabled: boolean;
  readonly idleLockSeconds: number;
  readonly privacyMaskOnBackground: boolean;
  readonly hideTitleInShortcuts: boolean;
}

export interface SystemChromeState {
  readonly fullscreen: boolean;
  readonly reader: boolean;
  readonly reconcile: boolean;
  readonly volumeTurnBlocked?: boolean;
  readonly surfaceHex: string;
  readonly isDarkIcons: boolean;
  readonly hideStatusBar: boolean;
  readonly revision: number;
}

export interface WatchRootItem {
  readonly failedCount?: number;
  readonly id: string;
  readonly path: string;
  readonly bookCount: number;
  readonly lastScannedAt: string | null;
}

export interface FontImportFailure {
  readonly name: string;
  readonly reason: string;
}

export interface FontBatchImportResult {
  readonly fonts: readonly CustomReadingFont[];
  readonly failures: readonly FontImportFailure[];
  readonly skippedDuplicates?: number;
}

export interface FontRemovalBatchResult {
  readonly removedIds: readonly string[];
  readonly pendingCleanup: number;
}

export interface CustomReadingFont {
  readonly id: string;
  readonly aliasIds?: readonly string[];
  /** Set only on an import receipt that reused an existing file. */
  readonly duplicate?: boolean;
  readonly faceIndex?: number;
  readonly faceCount?: number;
  readonly rawWeight?: number;
  readonly name: string;
  readonly family: string;
  readonly fileName: string;
  readonly url: string;
  readonly bytes: number;
  readonly familyGroup?: string;
  readonly originalFamily?: string;
  readonly variantCode?: string;
  readonly variantLabel?: string;
  readonly weight?: number;
  readonly weightMin?: number;
  readonly weightMax?: number;
  readonly isVariable?: boolean;
  readonly italic?: boolean;
  readonly style?: "normal" | "italic" | "oblique";
  readonly stretch?: string | number;
  readonly cssFamily?: string;
  readonly faces?: readonly {
    readonly family?: string;
    readonly weight?: number;
    readonly stretch?: string | number;
    readonly italic?: boolean;
    readonly isVariable?: boolean;
    readonly weightMin?: number;
    readonly weightMax?: number;
  }[];
}

export interface PngSaveResult {
  readonly saved: boolean;
  readonly path?: string;
  readonly shared?: boolean;
  readonly copied?: boolean;
}

export interface RevocationEvent {
  readonly bookSlug?: string | null;
  readonly bookId: string;
  readonly bookRef: string;
  readonly status: string;
}

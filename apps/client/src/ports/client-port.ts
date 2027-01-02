import type { LocalFace } from "../lib/local-fonts";
import { applyBookTypographyPatch } from "../lib/bookTypography";
import {
  isTypographyField,
  normalizeCustomMarkColor,
  readerAnnotationBodySchema,
  readerCatalogSchema,
  typographyOverrideSchema,
} from "@powlshaw/contracts";
import type { BoxAction, BoxPage, BoxQuery, BoxWorkDirectoryItem } from "@powlshaw/contracts";
import { verifiedSpans } from "@/reader/mark-ranges";
import { refreshReadingHabits } from "../reader/readingTracker";
import { useEffect, useRef } from "react";
import { BYOS_SYNC_PHASES } from "./types";
import type {
  ApiConnectionProbeResult,
  ApiOriginInfo,
  AppLockState,
  BackupPreview,
  CustomReadingFont,
  FontBatchImportResult,
  FontImportFailure,
  FontRemovalBatchResult,
  ListCacheNotice,
  LocalBackupExportResult,
  LocalBackupImportResult,
  LocalBackupRequest,
  NotesExportResult,
  PngSaveResult,
  AppLockConfig,
  AppUpdateDownloadProgress,
  AppUpdateDownloadResult,
  AppUpdateInfo,
  AppUpdateInstallResult,
  AppUpdatePrefs,
  AppearancePrefs,
  BookExportDestination,
  BookExportFormat,
  BookImageItem,
  BookJourneySummary,
  BookStorageUsage,
  DictionaryInfo,
  DictionaryLookupResponse,
  ExportCoverAsset,
  JobRef,
  JobSnapshot,
  LocationPickTicket,
  StorageLocationItem,
  TranslationDeltaEvent,
  TranslationRequest,
  TranslationSettings,
  TranslationTestResult,
  TranslationModelsResult,
  BookRemoveDiskResult,
  BookRemoveMode,
  BookRemoveOptions,
  BookRemoveResult,
  BookTypographyOverride,
  BookTypographyPatch,
  ByosActiveSyncState,
  ByosAttemptsResult,
  ByosSyncAttempt,
  ByosTranslationKeySyncInput,
  ByosExtensionBundle,
  ByosExtensionPolicy,
  OpenTranslationKeyInput,
  PortableDictionaryCatalog,
  PortableFontPreferences,
  PortableTranslationProfiles,
  RewrapTranslationKeyInput,
  SealTranslationKeyInput,
  TranslationKeyEnvelope,
  ByosApiProxyMode,
  ByosDiagnosis,
  ByosLocalProxyDetectionResult,
  ByosProxyMode,
  ByosQuota,
  DriveProvider,
  PendingDriveCallback,
  ByosPolicyPatch,
  DriveFinishInput,
  DriveChoices,
  ByosCancelResult,
  NotesSnapshot,
  NotesSnapshotResult,
  ByosCloudAudit,
  ByosGdriveAuthStart,
  ByosHistoryResult,
  ByosNetworkPrefs,
  ByosOrphanPruneReport,
  ByosSyncPolicy,
  ByosSyncProgress,
  ByosContentInventory,
  ByosSyncConfigInput,
  ByosStatus,
  ByosConnectionTestResult,
  CircleExcerptInput,
  CircleFeedEntry,
  Timeline,
  TimelineCursor,
  CoReadingBookSummary,
  CoReadingDownloadProgress,
  CoReadingSubmitInput,
  CoReadingSubmitPickedFile,
  CoReadingSubmitResult,
  CoReadingBubbleInput,
  CoReadingBubbleItem,
  CoReadingEssayItem,
  CoReadingMatrixRow,
  DeviceSessionInfo,
  FolderCommitOptions,
  FolderScanPreview,
  InboxMessage,
  LibraryEventEdition,
  LibraryFtsStatus,
  LibraryOpProgress,
  LibraryWorkContent,
  LibraryWorkSummary,
  ListReadOptions,
  PowlshawBulletinItem,
  ReaderAnnotationBodiesRequest,
  ReaderAnnotationBody,
  ReaderAnnotationBodyLoad,
  ReaderAnnotationBodyRequest,
  ReaderBookmark,
  ReaderChapterWindow,
  ReadingProgress,
  ReaderChapter,
  ReaderEndnote,
  ReaderEndnoteQuery,
  ReaderWindowRequest,
  ReaderHighlightMark,
  ReaderTypographyPrefs,
  ReadingHabits,
  ReadingHabitsPort,
  ReadingStatsSummary,
  ReloadedTxt,
  SalonPostItem,
  SalonSortOption,
  SearchHit,
  ShelfBook,
  ShelfGroup,
  StorageMode,
  StorageUsageBreakdown,
  SystemChromeState,
  TxtEncoding,
  UserSession,
  WatchRootItem,
  WishItem,
} from "./types";

export const DEFAULT_APPEARANCE_PREFS: AppearancePrefs = {
  themePreference: "system",
  interfacePaper: "washi",
  paperMist: true,
  largeText: false,
};

export const DEFAULT_TYPOGRAPHY_PREFS: ReaderTypographyPrefs = {
  typographyV2: { version: 2, layout: { columns: "auto" } },
  fontSizePx: 18,
  lineHeight: 1.85,
  marginPreset: "standard",
  fontKey: "default",
  usePublisherStyles: false,
  dayPaper: "app",
  nightPaper: "app",
  extraDim: 0,
  pageTurnMode: "slide",
  writingDirection: "horizontal",
  twoColumnDesktop: true,
  oneHandNextOnly: false,
  showHeaderFooterMeta: true,
  immersiveHideStatusBar: false,
  volumeKeyTurn: false,
  defaultHighlightStyle: "fill",
};

export function isTauriRuntime(): boolean {
  return (
    typeof window !== "undefined" && ("__TAURI_INTERNALS__" in window || "__TAURI__" in window)
  );
}

export function nativePlatform() {
  if (!isTauriRuntime()) return "browser";
  if ("__PS_DESKTOP_CHROME__" in window) return "desktop";
  return (
    (window as Window & { __PS_MOBILE_OS__?: "ios" | "android" }).__PS_MOBILE_OS__ ?? "unknown"
  );
}

export function desktopOs(): "macos" | "windows" | "linux" | "unknown" {
  if (typeof window === "undefined") return "unknown";
  const injected = (window as Window & { __PS_DESKTOP_OS__?: string }).__PS_DESKTOP_OS__;
  if (injected === "macos" || injected === "windows" || injected === "linux") return injected;
  const ua = typeof navigator !== "undefined" ? navigator.userAgent.toLowerCase() : "";
  if (ua.includes("mac") && !ua.includes("iphone") && !ua.includes("ipad")) return "macos";
  if (ua.includes("win")) return "windows";
  if (ua.includes("linux") && !ua.includes("android")) return "linux";
  return "unknown";
}

export function formatShortcut(key: string): string {
  return desktopOs() === "macos" ? `⌘ ${key}` : `Ctrl ${key}`;
}

export function supportsSystemLookup(): boolean {
  const platform = nativePlatform();
  return (
    platform === "android" ||
    platform === "ios" ||
    (platform === "desktop" && desktopOs() === "macos")
  );
}

function errorNumber(value: unknown): number | undefined {
  if (typeof value === "string" && /^\d+$/.test(value)) value = Number(value);
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function errorRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function transportErrorCode(detail: string): string | undefined {
  if (/offline|internet_disconnected|network is unreachable|enetunreach/i.test(detail))
    return "offline";
  if (/timeout|timed[ _-]?out/i.test(detail)) return "timeout";
  if (/tls|ssl|certificate|handshake|cert_/i.test(detail)) return "tls_error";
  if (
    /dns|enotfound|eai_again|name_not_resolved|name resolution|unknown host|getaddrinfo/i.test(
      detail,
    )
  )
    return "dns_error";
  if (/network|failed to fetch|econn/i.test(detail))
    return globalThis.navigator?.onLine === false ? "offline" : "network_error";
  return undefined;
}

function normalizeAuthError(error: unknown, command: string): Error {
  const outer = errorRecord(error);
  const nested = errorRecord(outer.error);
  const message = [nested.message, outer.message, error].find((v) => typeof v === "string");
  const explicit = nested.code ?? outer.code;
  const raw = (typeof explicit === "string" ? explicit : (message ?? "")).trim();
  const http = /^(?:http[\s_:-]*)?([45]\d\d)\b/i.exec(raw);
  const status = errorNumber(outer.status) ?? errorNumber(nested.status) ?? errorNumber(http?.[1]);
  const limit = /^(?:rate_limited|too_many_requests|(?:http_)?429):\s*(\d+)$/i.exec(raw);
  const retryAfterSec =
    errorNumber(nested.retryAfterSec) ??
    errorNumber(outer.retryAfterSec) ??
    errorNumber(limit?.[1]);
  const publicCode = /^[a-z][a-z0-9_]{0,63}$/i.test(raw) ? raw : undefined;
  let code = publicCode;
  if (status && status >= 500) code = `http_${status}`;
  else if (status === 429 || limit || raw === "too_many_requests") code = "rate_limited";
  else if (status === 408) code = "timeout";
  else if (status === 401 && (!explicit || http))
    code = command === "auth_login" ? "invalid_credentials" : "unauthorized";
  else if (status && status >= 400 && !explicit) code = `http_${status}`;
  else if (
    !code ||
    code === "network_error" ||
    code === "request_failed" ||
    code.startsWith("auth_")
  )
    code = transportErrorCode(message ?? raw) ?? code;
  code ??= "request_failed";
  const publicMessage =
    code === "rate_limited" && retryAfterSec !== undefined ? `rate_limited:${retryAfterSec}` : code;
  return Object.assign(new Error(publicMessage), {
    code: explicit && publicCode && !http ? publicCode : code,
    ...(status !== undefined && { status }),
    ...(retryAfterSec !== undefined && { retryAfterSec }),
  });
}

function normalizeByosError(error: unknown): Error {
  if (error instanceof Error) return error;
  const outer = errorRecord(error);
  const nested = errorRecord(outer.error);
  const failure = outer.failure ?? nested.failure;
  const detail = errorRecord(failure);
  const code = outer.code ?? nested.code ?? detail.code;
  const status = outer.status ?? nested.status ?? detail.status;
  const message = [outer.message, nested.message, detail.message, error, code].find(
    (value): value is string => typeof value === "string",
  );
  // Copy only public error fields. Never stringify the rejection or attach invoke arguments.
  return Object.assign(new Error(message ?? "byos_failed"), {
    ...(code !== undefined && { code }),
    ...(status !== undefined && { status }),
    ...(failure !== undefined && { failure }),
  });
}

async function tauriInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  try {
    return await invoke<T>(cmd, args);
  } catch (error) {
    if (cmd.startsWith("auth_") || cmd === "profile_update") throw normalizeAuthError(error, cmd);
    if (cmd.startsWith("byos_") || cmd.endsWith("_catalog") || cmd.endsWith("_portable")) {
      throw normalizeByosError(error);
    }
    throw error;
  }
}

function attemptTime(value: unknown): string | null {
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value)) {
    return Number.isFinite(Date.parse(value)) ? value : null;
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return null;
  return new Date(value).toJSON();
}

// Match the native attempt log's tag format. Never forward diagnostic text or raw rows.
function attemptTag(value: unknown): string | undefined {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(value) ? value : undefined;
}

function attemptCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

// Device-local unlock status must never be forwarded as a sync policy field.
function stripUnlockStatus<T extends ByosExtensionPolicy>(
  policy: T,
): Omit<T, "translationKeysUnlocked"> {
  const copy = { ...policy };
  delete (copy as { translationKeysUnlocked?: boolean }).translationKeysUnlocked;
  return copy;
}

function normalizeByosAttempts(value: unknown): ByosAttemptsResult {
  const rows = Array.isArray(value) ? value : errorRecord(value).entries;
  if (!Array.isArray(rows)) throw new Error("invalid_byos_attempts");

  const entries: ByosSyncAttempt[] = [];
  for (const item of rows) {
    const row = errorRecord(item);
    const id = attemptTag(row.attemptId ?? row.id);
    const trigger = attemptTag(row.triggerKind ?? row.trigger);
    const outcome = attemptTag(row.outcome);
    const startedAt = attemptTime(row.startedAt);
    if (!id || !trigger || !outcome || !startedAt) continue;

    const prior = errorRecord(row.failure);
    const code = attemptTag(row.errorCode ?? prior.code);
    const phase = attemptTag(row.phase ?? prior.phase ?? prior.stage);
    const status = errorNumber(row.httpStatus ?? prior.httpStatus ?? prior.status);
    const retryable = row.retryable ?? prior.retryable;
    const retryAfter = attemptCount(row.retryAfterSeconds ?? prior.retryAfterSeconds);
    const uploadCount = attemptCount(row.uploadCount);
    const downloadCount = attemptCount(row.downloadCount);
    const omittedCount = attemptCount(row.omittedCount);
    const failure =
      code || outcome === "failed" || outcome === "error" || outcome === "interrupted"
        ? {
            code: code ?? "byos_failed",
            stage: phase ?? "unknown",
            ...(status !== undefined && status >= 100 && status <= 599 && { status }),
            ...(typeof retryable === "boolean" && { retryable }),
            ...(retryAfter !== undefined &&
              retryAfter <= 86400 && { retryAfterSeconds: retryAfter }),
          }
        : null;

    entries.push({
      id,
      trigger,
      outcome,
      startedAt,
      finishedAt: attemptTime(row.finishedAt),
      ...(phase && { phase }),
      ...(code && { errorCode: code }),
      ...(typeof retryable === "boolean" && { retryable }),
      ...(retryAfter !== undefined && retryAfter <= 86400 && { retryAfterSeconds: retryAfter }),
      ...(uploadCount !== undefined && { uploadCount }),
      ...(downloadCount !== undefined && { downloadCount }),
      ...(omittedCount !== undefined && { omittedCount }),
      failure,
    });
  }
  return { entries };
}

// Older native builds may lack a read command. Never mask a sync or storage failure.
async function optionalNativeRead<T, F>(read: Promise<T>, fallback: F): Promise<T | F> {
  try {
    return await read;
  } catch (error) {
    const { code, message, failure, status } = errorRecord(error);
    const detail = code ?? message ?? error;
    if (
      !failure &&
      status == null &&
      typeof detail === "string" &&
      /^(?:unknown[_ ]command\b|command[_ ]not[_ ]found\b|command \S+ not found$)/i.test(detail)
    ) {
      return fallback;
    }
    throw error;
  }
}

export interface ImportedBookInput {
  readonly title: string;
  readonly author: string;
  readonly format: ShelfBook["format"];
  readonly coverUrl?: string | null;
  readonly fileSizeBytes: number;
  readonly storageMode: StorageMode;
  readonly chapters: readonly ReaderChapter[];
}

type ListCacheEvent = { kind: string } & ListCacheNotice;

type EndnoteSource = Pick<ReaderChapter, "semanticGeneration" | "windowInvalidated"> & {
  readonly annotationBodies?: ReaderChapter["annotationBodies"] | readonly ReaderAnnotationBody[];
};

function validEndnoteQuery({ logicalNodeId, chapterKey, semanticGeneration }: ReaderEndnoteQuery) {
  return (
    !!(logicalNodeId ?? chapterKey)?.trim() &&
    (semanticGeneration === undefined ||
      (Number.isSafeInteger(semanticGeneration) && semanticGeneration >= 0))
  );
}

function isConfirmedEndnote(body: ReaderAnnotationBody): body is ReaderEndnote {
  return body.kind === "endnote" && body.resolution === "confirmed";
}

/** Use the declared owner, never the physical chapter that happens to contain a citation. */
export function collectChapterEndnotes(
  sources: readonly EndnoteSource[],
  query: ReaderEndnoteQuery,
): readonly ReaderEndnote[] {
  if (!validEndnoteQuery(query)) return [];
  const notes = new Map<string, ReaderEndnote>();
  for (const { annotationBodies, semanticGeneration, windowInvalidated } of sources) {
    if (!annotationBodies || windowInvalidated?.aborted) continue;
    if (
      query.semanticGeneration !== undefined &&
      semanticGeneration !== undefined &&
      semanticGeneration !== query.semanticGeneration
    )
      continue;
    const generation = query.semanticGeneration ?? semanticGeneration;
    for (const [key, raw] of Object.entries(annotationBodies)) {
      if (raw?.kind !== "endnote") continue;
      const parsed = readerAnnotationBodySchema.safeParse(raw);
      if (!parsed.success || !isConfirmedEndnote(parsed.data)) continue;
      const body = parsed.data;
      if (!Array.isArray(annotationBodies) && key !== body.id) continue;
      if (
        generation !== undefined &&
        body.semanticGeneration !== undefined &&
        body.semanticGeneration !== generation
      )
        continue;
      const owned =
        query.logicalNodeId !== undefined
          ? body.ownerNodeId === query.logicalNodeId
          : body.ownerChapterKey === query.chapterKey;
      if (owned && !notes.has(body.id)) notes.set(body.id, body);
    }
  }
  return [...notes.values()];
}

/** Invalidate cached chapter objects synchronously, before IPC can race a new bind. */
export function readerWindowBindings() {
  const live = new Map<string, AbortController>();
  function release(book: string, token: string) {
    const key = JSON.stringify([book, token]);
    const current = live.get(key);
    live.delete(key);
    current?.abort();
  }
  function bind(book: string, view: ReaderChapterWindow): ReaderChapterWindow {
    // Keep the physical spine usable even when the cached catalog format is unsupported.
    if (view.logicalToc !== undefined && !readerCatalogSchema.safeParse(view.logicalToc).success) {
      const physical = { ...view };
      delete physical.logicalToc;
      view = physical;
    }
    const windowId = view.windowId;
    if (!windowId || !view.chapters?.length) return view;
    const key = JSON.stringify([book, windowId]);
    const controller = new AbortController();
    live.set(key, controller);
    return {
      ...view,
      chapters: view.chapters.map((ch) => ({
        ...ch,
        windowId,
        windowInvalidated: controller.signal,
      })),
    };
  }
  return { bind, release };
}

export interface SelectionMenuStatus {
  installed: boolean;
  pending: boolean;
  enabled: boolean;
  error: string | null;
}

export interface ClientPort {
  // System chrome, predictive back & window
  applySystemChrome(state: SystemChromeState): Promise<void>;
  readSystemChrome(): Promise<boolean | null>;
  setSelectionMenuSuppressed(
    enabled: boolean,
    report?: (status: SelectionMenuStatus) => void,
  ): Promise<void>;
  savePng(
    filename: string,
    base64Png: string,
    bookKey?: string,
    scopeKey?: string,
  ): Promise<PngSaveResult>;
  sharePng(
    filename: string,
    base64Png: string,
    bookKey?: string,
    scopeKey?: string,
  ): Promise<{
    readonly shared: boolean;
    readonly opened?: boolean;
    readonly cancelled?: boolean;
    readonly status?: "opened" | "completed" | "cancelled";
  }>;
  copyPng(
    filename: string,
    base64Png: string,
    bookKey?: string,
    scopeKey?: string,
  ): Promise<{ readonly copied: boolean }>;
  clearShareCacheForBook(bookKey: string, scopeKey?: string): Promise<void>;
  listSystemFonts?: () => Promise<LocalFace[]>;
  listCustomFonts(preferredIds?: readonly string[]): Promise<CustomReadingFont[]>;
  importCustomFont(filename: string, base64Font: string): Promise<CustomReadingFont>;
  importCustomFontFile(file: File): Promise<CustomReadingFont>;
  importCustomFontsFromPicker?(): Promise<FontBatchImportResult>;
  importCustomFontFiles?(files: readonly File[]): Promise<FontBatchImportResult>;
  importCustomFontFromPath?(path: string): Promise<CustomReadingFont>;
  removeCustomFont(id: string): Promise<void>;
  removeCustomFonts(ids: readonly string[]): Promise<FontRemovalBatchResult>;
  getApiOrigin(): Promise<ApiOriginInfo>;
  setApiOrigin(origin: string | null): Promise<ApiOriginInfo>;
  probeApiOrigin(origin?: string | null): Promise<ApiConnectionProbeResult>;
  subscribeListCache?(listener: (ev: ListCacheEvent) => void): () => void;
  setVolumeTurn(enabled: boolean): Promise<void>;
  onCoReadingDownloadProgress?(listener: (progress: CoReadingDownloadProgress) => void): () => void;
  getCoReadingDownloadStates?(): Promise<Readonly<Record<string, CoReadingDownloadProgress>>>;
  resetPassword(input: {
    username: string;
    resetToken: string;
    newPassword: string;
  }): Promise<UserSession>;
  withdrawCoReadingBubble(bubbleId: string): Promise<void>;
  getCoReadingEssayDetail(essayId: string): Promise<CoReadingEssayItem>;
  setBackIntercept(enabled: boolean): Promise<void>;
  getAppearancePrefs(): Promise<AppearancePrefs>;
  saveAppearancePrefs(prefs: AppearancePrefs): Promise<void>;
  getTypographyPrefs(): Promise<ReaderTypographyPrefs>;
  readonly readingHabits?: ReadingHabitsPort;
  saveTypographyPrefs(prefs: ReaderTypographyPrefs): Promise<void>;
  getBookTypography(bookId: string): Promise<BookTypographyOverride | null>;
  /** { enabled: false } suspends without erasing. Only null resets all fields. */
  patchBookTypography(
    bookId: string,
    patch: BookTypographyPatch | null,
  ): Promise<BookTypographyOverride | null>;
  getBookJourney(bookId: string, cursor?: number): Promise<BookJourneySummary>;
  getExportCover(
    bookId: string,
    purpose: "excerpt" | "bookplate",
  ): Promise<ExportCoverAsset | null>;
  listWishes(): Promise<readonly WishItem[]>;
  setWish(input: { action: "add" | "remove"; item: WishItem }): Promise<readonly WishItem[]>;

  // Bookshelf & local library (ZERO demo books)
  listShelfBooks(): Promise<readonly ShelfBook[]>;
  listShelfGroups(): Promise<readonly ShelfGroup[]>;
  createShelfGroup(name: string): Promise<ShelfGroup>;
  deleteShelfGroup(groupId: string): Promise<void>;
  assignBooksToGroup(bookIds: readonly string[], groupId: string | null): Promise<void>;
  updateBookMetadata(
    bookId: string,
    patch: {
      title?: string;
      author?: string;
      description?: string;
      coverUrl?: string | null;
      bookMemo?: string;
    },
  ): Promise<ShelfBook | null>;
  markBooksFinished(bookIds: readonly string[], finished: boolean): Promise<void>;
  resetBookProgress(bookId: string): Promise<void>;
  removeBooks(
    bookIds: readonly string[],
    options?: BookRemoveOptions,
  ): Promise<BookRemoveResult | void>;
  setBookHideAnnotations(bookId: string, hide: boolean): Promise<void>;
  importFromNativePicker(mode: StorageMode): Promise<readonly ShelfBook[]>;
  importFromNativeFolder(): Promise<readonly ShelfBook[]>;
  scanNativeFolder?(): Promise<FolderScanPreview | null>;
  commitNativeFolderScan?(
    scanId: string,
    options: FolderCommitOptions,
  ): Promise<readonly ShelfBook[]>;
  importFromNativePaths?(
    paths: readonly string[],
    mode: StorageMode,
  ): Promise<readonly ShelfBook[]>;
  cancelLibraryImport?(): Promise<{ readonly cancelled: boolean }>;
  getLibraryOpState?(): Promise<LibraryOpProgress | null>;
  onLibraryOpProgress?(listener: (progress: LibraryOpProgress) => void): () => void;
  getLibraryFtsStatus?(): Promise<LibraryFtsStatus>;
  onLibraryFtsProgress?(listener: (status: LibraryFtsStatus) => void): () => void;
  importBrowserFiles(files: readonly File[], mode: StorageMode): Promise<readonly ShelfBook[]>;
  relinkBookFile(bookId: string): Promise<ShelfBook | null>;
  listWatchRoots(): Promise<readonly WatchRootItem[]>;
  addWatchRoot(): Promise<WatchRootItem | null>;
  removeWatchRoot(id: string): Promise<void>;

  // Reader content, FTS5 search, progress, highlights & bookmarks
  loadBookWindow?(bookId: string, request: ReaderWindowRequest): Promise<ReaderChapterWindow>;
  loadAnnotationBody?(
    bookId: string,
    request: ReaderAnnotationBodyLoad,
    signal: AbortSignal,
  ): Promise<ReaderAnnotationBody | undefined>;
  /** Undefined leaves the current chapter's legacy notes in use. */
  loadChapterEndnotes?(
    bookId: string,
    query: ReaderEndnoteQuery,
    signal?: AbortSignal,
  ): Promise<readonly ReaderEndnote[] | undefined>;
  releaseBookWindow?(bookId: string, windowId: string): Promise<void>;
  readerLoadWindow?(bookId: string, request: ReaderWindowRequest): Promise<ReaderChapterWindow>;
  readerReleaseWindow?(bookId: string, windowId: string): Promise<void>;
  loadBookChapters(bookId: string, chapterIndex?: number): Promise<readonly ReaderChapter[]>;
  reloadTxtEncoding(bookId: string, encoding: TxtEncoding): Promise<ReloadedTxt>;
  saveReadingProgress(params: ReadingProgress & { bookId: string }): Promise<ShelfBook | null>;
  searchFullText(query: string, bookId?: string): Promise<readonly SearchHit[]>;
  listMarks(bookId?: string): Promise<readonly ReaderHighlightMark[]>;
  upsertMark(
    mark: Omit<ReaderHighlightMark, "createdAt" | "updatedAt"> & {
      createdAt?: string;
      updatedAt?: string;
    },
  ): Promise<ReaderHighlightMark>;
  deleteMark(markId: string, partition?: "personal" | "account"): Promise<void>;
  listBookmarks(bookId: string): Promise<readonly ReaderBookmark[]>;
  toggleBookmark(input: Omit<ReaderBookmark, "id" | "createdAt">): Promise<boolean>;
  openSystemDictionary(term: string): Promise<boolean>;

  // Auth, devices & profile (100% native API)
  getCachedSession(): Promise<UserSession | null>;
  getSession(): Promise<UserSession | null>;
  loginNative(input: { identifier: string; password: string }): Promise<UserSession>;
  registerNative(input: {
    inviteCode: string;
    username: string;
    password: string;
    displayName: string;
  }): Promise<UserSession>;
  changePassword(input: { currentPassword: string; newPassword: string }): Promise<void>;
  logout(): Promise<void>;
  listDevices(): Promise<readonly DeviceSessionInfo[]>;
  revokeDevice(sessionId: string): Promise<void>;
  updateProfile(patch: {
    displayName?: string;
    bio?: string;
    avatarDataUrl?: string;
  }): Promise<UserSession>;

  // Co-reading room
  listCoReadingLobby(options: {
    readonly cacheOnly: true;
  }): Promise<readonly CoReadingBookSummary[] | null>;
  listCoReadingLobby(options?: {
    readonly cacheOnly?: false;
  }): Promise<readonly CoReadingBookSummary[]>;
  listCoReadingLobby(options?: ListReadOptions): Promise<readonly CoReadingBookSummary[] | null>;
  enrollCoReadingBook(bookId: string): Promise<void>;
  downloadCoReadingOffline(
    bookId: string,
  ): Promise<
    | void
    | { status: "ready"; textReady: true }
    | { status: "in_progress"; phase: "media"; textReady: boolean }
    | { status: "in_progress"; progress: CoReadingDownloadProgress }
  >;
  pickCoReadingSubmitFile(): Promise<CoReadingSubmitPickedFile | null>;
  submitCoReadingBook(input: CoReadingSubmitInput): Promise<CoReadingSubmitResult>;
  withdrawCoReadingBook(
    bookId: string,
  ): Promise<{ readonly bookId: string; readonly slug: string; readonly withdrawn: true }>;
  listCoReadingMatrix(bookId: string): Promise<readonly CoReadingMatrixRow[]>;
  listCoReadingBubbles(
    bookId: string,
    chapterIndex: number,
  ): Promise<readonly CoReadingBubbleItem[]>;
  createCoReadingBubble(input: CoReadingBubbleInput): Promise<CoReadingBubbleItem>;
  replyCoReadingBubble(bubbleId: string, body: string): Promise<void>;
  toggleBubbleLike(bubbleId: string): Promise<void>;
  listCoReadingEssays(bookId: string): Promise<readonly CoReadingEssayItem[]>;
  saveCoReadingEssay(input: {
    bookId: string;
    revision?: number;
    title: string;
    body: string;
    hasSpoilerWarning: boolean;
  }): Promise<CoReadingEssayItem>;

  // Book circle
  listCircleFeed(
    filter: "all" | "coreading" | "excerpt" | "list",
    pages?: number,
    sort?: SalonSortOption,
    cursor?: TimelineCursor | null,
  ): Promise<Timeline<CircleFeedEntry>>;
  publishCircleExcerpt(input: CircleExcerptInput): Promise<CircleFeedEntry>;
  publishCircleBookList(input: {
    title: string;
    description: string;
    items: readonly { title: string; author: string; recommendation: string }[];
  }): Promise<CircleFeedEntry>;
  toggleCircleLike(entryId: string): Promise<void>;
  replyCircleEntry(entryId: string, body: string): Promise<void>;

  // PowlShaw independent space (Bulletins + Salon + Read-only Library — NEVER added to bookshelf)
  listBulletins(options: {
    readonly cacheOnly: true;
  }): Promise<readonly PowlshawBulletinItem[] | null>;
  listBulletins(options?: { readonly cacheOnly?: false }): Promise<readonly PowlshawBulletinItem[]>;
  listBulletins(options?: ListReadOptions): Promise<readonly PowlshawBulletinItem[] | null>;
  listSalonPosts(
    kind: "folio" | "note" | "thread",
    month: string | undefined,
    pages: number | undefined,
    sort: SalonSortOption | undefined,
    cursor: TimelineCursor | null | undefined,
    options: { readonly cacheOnly: true },
  ): Promise<Timeline<SalonPostItem> | null>;
  listSalonPosts(
    kind: "folio" | "note" | "thread",
    month?: string,
    pages?: number,
    sort?: SalonSortOption,
    cursor?: TimelineCursor | null,
    options?: { readonly cacheOnly?: false },
  ): Promise<Timeline<SalonPostItem>>;
  listSalonPosts(
    kind: "folio" | "note" | "thread",
    month?: string,
    pages?: number,
    sort?: SalonSortOption,
    cursor?: TimelineCursor | null,
    options?: ListReadOptions,
  ): Promise<Timeline<SalonPostItem>>;
  publishSalonNote(input: {
    title: string;
    body: string;
    categoryLabel: string;
    kind?: "note" | "thread";
  }): Promise<SalonPostItem>;
  getSalonPostDetail(postId: string, cursor?: string | TimelineCursor): Promise<SalonPostItem>;
  replySalonPost(postId: string, body: string, parentReplyId?: string): Promise<void>;
  listLibraryEditions(): Promise<readonly LibraryEventEdition[]>;
  listLibraryWorks(
    editionSlug: string | undefined,
    query: string | undefined,
    options: { readonly cacheOnly: true },
  ): Promise<readonly LibraryWorkSummary[] | null>;
  listLibraryWorks(
    editionSlug?: string,
    query?: string,
    options?: { readonly cacheOnly?: false },
  ): Promise<readonly LibraryWorkSummary[]>;
  listLibraryWorks(
    editionSlug?: string,
    query?: string,
    options?: ListReadOptions,
  ): Promise<readonly LibraryWorkSummary[] | null>;
  loadLibraryWork(workSlug: string, chapterSlug?: string): Promise<LibraryWorkContent | null>;
  toggleSalonLike(postId: string): Promise<void>;
  getAskboxPage(query?: BoxQuery): Promise<BoxPage>;
  listAskboxWorks(
    scope: "event" | "standalone",
    eventSlug?: string,
  ): Promise<readonly BoxWorkDirectoryItem[]>;
  runAskboxAction(action: BoxAction): Promise<void>;

  // Inbox, stats, BYOS, backup, storage & privacy lock
  listInbox(): Promise<readonly InboxMessage[]>;
  markAllInboxRead(): Promise<void>;
  getReadingStats(): Promise<ReadingStatsSummary>;
  getByosStatus(): Promise<ByosStatus>;
  getByosSyncState?(): Promise<ByosActiveSyncState>;
  getByosNetworkPrefs?(): Promise<ByosNetworkPrefs>;
  saveByosNetworkPrefs?(prefs: ByosNetworkPrefs): Promise<ByosNetworkPrefs>;
  updateByosPolicy(policy: ByosPolicyPatch): Promise<ByosStatus>;
  listByosContent(): Promise<ByosContentInventory>;
  deleteByosCloudBook(bookId: string): Promise<ByosContentInventory>;
  byosGdriveStartAuth(): Promise<ByosGdriveAuthStart>;
  startGoogleDriveAuth(options?: DriveChoices): Promise<ByosGdriveAuthStart>;
  byosGdriveCancelAuth(nonce: string): Promise<void>;
  byosGdriveTakePendingCallback(): Promise<PendingDriveCallback>;
  finishGoogleDriveAuth(input: DriveFinishInput): Promise<ByosStatus>;
  startOneDriveAuth(customClientId?: string, options?: DriveChoices): Promise<ByosGdriveAuthStart>;
  finishOneDriveAuth(input: DriveFinishInput): Promise<ByosStatus>;
  cancelOneDriveAuth(nonce: string): Promise<void>;
  detectByosLocalProxies?(): Promise<ByosLocalProxyDetectionResult>;
  clearByosHistory(options: {
    clearHistory: boolean;
    clearAudit: boolean;
  }): Promise<ByosHistoryResult>;
  getByosCloudQuota(): Promise<ByosQuota>;
  byosNetworkChanged(): Promise<{ rebuilt: true }>;
  diagnoseByosNetwork(provider: DriveProvider, checkWrite?: boolean): Promise<ByosDiagnosis>;
  takePendingOAuthUrl(): Promise<string | null>;
  configureByos(input: ByosSyncConfigInput): Promise<ByosStatus>;
  testByosConnection(input: ByosSyncConfigInput): Promise<ByosConnectionTestResult>;
  triggerByosSync(trigger?: "manual" | "auto_launch" | "auto_debounced"): Promise<ByosStatus>;
  cancelByosSync(jobId?: string): Promise<ByosCancelResult>;
  syncByosBook?(bookId: string): Promise<{
    readonly status: ByosStatus;
    readonly inventory: ByosContentInventory;
  }>;
  batchUpdateByosBooks?(
    bookIds: readonly string[],
    action: "include" | "exclude" | "delete_cloud",
  ): Promise<ByosContentInventory>;
  auditByosCloud?(): Promise<ByosCloudAudit>;
  pruneByosOrphans?(): Promise<{
    readonly report: ByosOrphanPruneReport;
    readonly audit: ByosCloudAudit;
  }>;
  listByosHistory?(): Promise<ByosHistoryResult>;
  listByosAttempts?(): Promise<ByosAttemptsResult>;
  getByosExtensionPolicy?(): Promise<ByosExtensionPolicy | null>;
  updateByosExtensionPolicy?(policy: Partial<ByosExtensionPolicy>): Promise<ByosStatus>;
  setByosTranslationKeySync?(input: ByosTranslationKeySyncInput): Promise<ByosStatus>;
  exportByosExtensions?(policy: ByosExtensionPolicy): Promise<ByosExtensionBundle | null>;
  applyByosExtensions?(bundle: ByosExtensionBundle): Promise<void>;
  sealTranslationKey?(input: SealTranslationKeyInput): Promise<TranslationKeyEnvelope>;
  openTranslationKey?(input: OpenTranslationKeyInput): Promise<void>;
  rewrapTranslationKey?(input: RewrapTranslationKeyInput): Promise<TranslationKeyEnvelope>;
  exportPortableTranslationProfiles?(): Promise<PortableTranslationProfiles | null>;
  applyPortableTranslationProfiles?(profiles: PortableTranslationProfiles): Promise<void>;
  exportPortableDictionaries?(): Promise<PortableDictionaryCatalog | null>;
  applyPortableDictionaries?(catalog: PortableDictionaryCatalog): Promise<void>;
  exportPortableFontPreferences?(): Promise<PortableFontPreferences | null>;
  applyPortableFontPreferences?(bundle: PortableFontPreferences): Promise<void>;
  resolveAllByosConflicts?(
    resolution: "keep_both" | "keep_local" | "keep_remote",
  ): Promise<ByosStatus>;
  onByosSyncProgress?(listener: (progress: ByosSyncProgress) => void): () => void;
  resolveByosConflict(
    conflictId: string,
    resolution: "keep_both" | "keep_local" | "keep_remote",
  ): Promise<ByosStatus>;
  disconnectByos(): Promise<ByosStatus>;
  importLocalBackup(request: LocalBackupRequest): Promise<LocalBackupImportResult>;
  backupPreviewLocal(): Promise<BackupPreview | { restored: false; cancelled: true }>;
  exportLocalBackup(includeOriginals: boolean): Promise<LocalBackupExportResult>;
  exportNotes(markdown: string): Promise<NotesExportResult>;
  exportNotesMarkdown(markdown: string): Promise<NotesExportResult>;
  getStorageUsage(): Promise<StorageUsageBreakdown>;
  clearCache(
    clearIncompleteTransfers?: boolean,
    categories?: readonly string[],
  ): Promise<StorageUsageBreakdown>;
  getStorageLocations?(): Promise<readonly StorageLocationItem[]>;
  pickStorageLocation?(
    kind: "data_root" | "books_dir" | "backup_dir",
  ): Promise<LocationPickTicket | null>;
  openStorageLocation?(locationId: string): Promise<void>;
  migrateStorageLocation?(ticketId: string, mode: "move" | "copy"): Promise<JobRef>;
  compactStorage?(
    scope?: "all" | "personal" | "account",
  ): Promise<{ readonly freedBytes?: number; readonly jobId?: string }>;
  getBookStorageUsage?(bookId: string): Promise<BookStorageUsage>;
  releaseBookCache?(bookId: string, categories: readonly string[]): Promise<JobRef>;
  exportBook?(
    bookId: string,
    format: BookExportFormat,
    destination: BookExportDestination,
  ): Promise<{
    readonly exported: boolean;
    readonly filename?: string;
    readonly path?: string;
    readonly cancelled?: boolean;
  }>;
  listBookImages?(bookId: string): Promise<readonly BookImageItem[]>;
  saveReaderImage?(
    bookId: string,
    imageId: string,
  ): Promise<{ readonly saved: boolean; readonly filename?: string }>;
  upgradeEpub?(bookId: string): Promise<{
    readonly upgraded: boolean;
    readonly notesCount?: number;
    readonly glyphsCount?: number;
  }>;
  getTranslationSettings?(): Promise<TranslationSettings>;
  saveTranslationSettings?(
    settings: TranslationSettings,
    apiKey?: string,
    clearKey?: boolean,
    keyProviderId?: string,
  ): Promise<TranslationSettings>;
  listTranslationModels?(
    providerId: string,
    draft?: Record<string, unknown>,
    apiKey?: string,
  ): Promise<TranslationModelsResult>;
  deleteTranslationProfile?(providerId: string): Promise<TranslationSettings>;
  testTranslationProvider?(
    providerId: string,
    draft?: Record<string, unknown>,
    apiKey?: string,
  ): Promise<TranslationTestResult>;
  startTranslation?(request: TranslationRequest): Promise<JobRef>;
  clearTranslationCache?(
    bookId?: string,
    providerId?: string,
  ): Promise<{ readonly removed: number }>;
  onTranslationDelta?(listener: (event: TranslationDeltaEvent) => void): () => void;
  listDictionaries?(): Promise<readonly DictionaryInfo[]>;
  importDictionary?(
    source: "file" | "folder",
  ): Promise<DictionaryInfo | { readonly imported: number; readonly cancelled?: boolean }>;
  configureDictionaries?(
    items: readonly {
      readonly id: string;
      readonly enabled: boolean;
      readonly sortOrder: number;
    }[],
  ): Promise<readonly DictionaryInfo[]>;
  removeDictionary?(dictionaryId: string): Promise<void>;
  lookupDictionary?(
    term: string,
    language?: string,
    limit?: number,
  ): Promise<DictionaryLookupResponse>;
  getJobStatus?(jobId: string): Promise<JobSnapshot | null>;
  cancelJob?(jobId: string): Promise<boolean>;
  onJobProgress?(listener: (snapshot: JobSnapshot) => void): () => void;
  exportNotesSnapshot?(snapshot: NotesSnapshot): Promise<NotesSnapshotResult>;
  getAppLockConfig(): Promise<AppLockConfig>;
  saveAppLockConfig(config: AppLockConfig, newPin?: string): Promise<AppLockConfig>;
  verifyAppLockPin(pin: string): Promise<boolean>;
  setAppLockState(state: AppLockState): Promise<boolean>;
  checkForAppUpdate(fresh?: boolean): Promise<AppUpdateInfo>;
  getAppUpdatePrefs?(): Promise<AppUpdatePrefs>;
  saveAppUpdatePrefs?(prefs: Partial<AppUpdatePrefs>): Promise<AppUpdatePrefs>;
  downloadAppUpdate?(input: {
    readonly downloadUrl: string;
    readonly version: string;
    readonly fileName: string;
    readonly sha256?: string | null;
    readonly byteSize?: number | null;
  }): Promise<AppUpdateDownloadResult>;
  cancelAppUpdateDownload?(): Promise<{ readonly cancelled: boolean }>;
  installAppUpdate?(savedPath?: string | null): Promise<AppUpdateInstallResult>;
  onAppUpdateProgress?(listener: (progress: AppUpdateDownloadProgress) => void): () => void;
  setAppForegroundState?(active: boolean): Promise<void>;
  openExternalUrl(url: string): Promise<void>;
}

// ============================================================================
// Local browser adapter used outside Tauri or as a fallback.
// ============================================================================
const LS_PREFIX = "ps_v3_";
const CURRENT_APP_VERSION = "3.10.1";

export function getCurrentAppVersion(): string {
  return CURRENT_APP_VERSION;
}

function browserPlatform(): string {
  if (typeof navigator === "undefined") return "windows";
  const ua = navigator.userAgent.toLowerCase();
  if (ua.includes("android")) return "android";
  if (ua.includes("iphone") || ua.includes("ipad")) return "ios";
  if (ua.includes("mac")) return "macos";
  if (ua.includes("linux")) return "linux";
  return "windows";
}

// Releases use a numeric major.minor.patch. Invalid metadata cannot confirm currency.
function releaseStatus(current: string, latest: string): AppUpdateInfo["status"] {
  const valid = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;
  if (!valid.test(current) || !valid.test(latest)) return "unavailable";
  const previous = current.split(".").map(Number);
  const candidate = latest.split(".").map(Number);
  if (![...previous, ...candidate].every(Number.isSafeInteger)) return "unavailable";
  for (const [i, part] of candidate.entries()) {
    const diff = part - previous[i]!;
    if (diff !== 0) return diff > 0 ? "available" : "current";
  }
  return "current";
}

function emptyAppUpdateInfo(): AppUpdateInfo {
  return {
    status: "unavailable",
    currentVersion: CURRENT_APP_VERSION,
    latestVersion: "",
    hasUpdate: false,
    tagName: "",
    title: "",
    notesSummary: [],
    publishedAt: null,
    downloadUrl: null,
    releaseUrl: null,
  };
}

function isStaticLoopbackPreview(): boolean {
  if (typeof window === "undefined") return false;
  const host = window.location.hostname.toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
}

function isAllowedExternalUrl(url: string): boolean {
  if (!/^https:\/\/[^\s\u0000-\u001f"'<>]+$/u.test(url)) return false;
  return (
    url.startsWith("https://powlshaw.com/") ||
    url.startsWith("https://github.com/Tzimtzum414/PowlShaw/")
  );
}

function lsGet<T>(key: string, fallback: T): T {
  try {
    const raw = window.localStorage.getItem(LS_PREFIX + key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function lsSetStrict(key: string, value: unknown): void {
  window.localStorage.setItem(LS_PREFIX + key, JSON.stringify(value));
}

// Keep the previous PIN, marks or group list if the companion write fails.
function lsSetPairStrict(key: string, value: unknown, otherKey: string, otherValue: unknown): void {
  const previous = window.localStorage.getItem(LS_PREFIX + key);
  lsSetStrict(key, value);
  try {
    lsSetStrict(otherKey, otherValue);
  } catch (error) {
    if (previous === null) window.localStorage.removeItem(LS_PREFIX + key);
    else window.localStorage.setItem(LS_PREFIX + key, previous);
    throw error;
  }
}

function lsSet(key: string, value: unknown): void {
  try {
    lsSetStrict(key, value);
  } catch {
    // ignore storage quota
  }
}

function uid(prefix: string): string {
  const rand =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().slice(0, 12)
      : Math.random().toString(36).slice(2, 14);
  return `${prefix}_${rand}`;
}

interface TxtSource {
  bytes: ArrayBuffer;
  lengths: number[];
}

// Store the immutable original once, outside the small shelf metadata quota.
// A decoder change only commits one localStorage item (the shelf) after the
// entire replacement view has been built. Cached chapters are disposable.
async function txtSource(id: string, value?: TxtSource | null): Promise<TxtSource | undefined> {
  if (typeof indexedDB === "undefined") {
    const key = LS_PREFIX + "txt_" + id;
    if (value === null) window.localStorage.removeItem(key);
    else if (value) {
      const bytes = new Uint8Array(value.bytes);
      let binary = "";
      for (let i = 0; i < bytes.length; i += 32768) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
      }
      window.localStorage.setItem(
        key,
        JSON.stringify({ bytes: btoa(binary), lengths: value.lengths }),
      );
    } else {
      const raw = window.localStorage.getItem(key);
      if (!raw) return;
      const saved = JSON.parse(raw) as { bytes: string; lengths: number[] };
      return {
        bytes: Uint8Array.from(atob(saved.bytes), (c) => c.charCodeAt(0)).buffer,
        lengths: saved.lengths,
      };
    }
    return;
  }
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(LS_PREFIX + "txt", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("originals");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      try {
        const tx = db.transaction("originals", value === undefined ? "readonly" : "readwrite");
        const store = tx.objectStore("originals");
        const read = value === undefined ? store.get(id) : null;
        if (value === null) store.delete(id);
        else if (value) store.put(value, id);
        tx.oncomplete = () => resolve(read?.result as TxtSource | undefined);
        tx.onabort = () => reject(tx.error);
      } catch (error) {
        reject(error);
      } finally {
        db.close();
      }
    };
  });
}

function detectTxtEncoding(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return "utf-16le";
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return "utf-16be";
  const first = bytes.findIndex((b) => b > 127 || b === 0);
  if (first < 0) return "utf-8";
  const sample = bytes.subarray(Math.max(0, first - 1), first + 65536);
  const stream = first + 65536 < bytes.length;
  if (first < 2 && sample[first] === 0) return first ? "utf-16le" : "utf-16be";
  let best = "gb18030";
  let score = -Infinity;
  for (const name of ["utf-8", "gb18030", "big5", "shift_jis"]) {
    try {
      const part = new TextDecoder(name, { fatal: true }).decode(sample, { stream });
      if (name === "utf-8") return name;
      const points =
        (part.match(/[。、「」！？，第章節节的了是我你這这個个們们說说ぁ-んァ-ヶ]/gu)?.length ??
          0) - (part.match(/[\ue000-\uf8ff\uff61-\uff9f]/gu)?.length ?? 0);
      if (points > score) {
        score = points;
        best = name;
      }
    } catch {
      // This sample is not valid in the candidate encoding.
    }
  }
  return best;
}

function decodeTxt(bytes: ArrayBuffer, encoding: TxtEncoding, layout?: number[]) {
  if (!["auto", "utf-8", "gb18030", "big5", "shift_jis"].includes(encoding)) {
    throw new Error("不支持此文本编码");
  }
  const label = encoding === "auto" ? detectTxtEncoding(new Uint8Array(bytes)) : encoding;
  const text = new TextDecoder(label, { fatal: encoding !== "auto" }).decode(bytes);
  if (!text.trim() || text.includes("\0")) throw new Error("无法读取文本");
  const heading =
    /^(?:第\s*[零〇两兩一二三四五六七八九十百千万萬0-9０-９]+\s*[部卷章节節回篇幕]|chapter\s+(?:\d+|[ivxlcdm]+\b)|序章|楔子|尾[声聲]|番外|#{1,6}\s+\S)/i;
  const groups: string[][] = [];
  let lines: string[] = [];
  let size = 0;
  for (const raw of text.split(/\r\n?|\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const split = layout
      ? lines.length === layout[groups.length]
      : heading.test(line) || size >= 1048576;
    if (lines.length && split) {
      groups.push(lines);
      lines = [];
      size = 0;
    }
    lines.push(line);
    size += line.length;
  }
  if (lines.length) groups.push(lines);
  if (
    layout &&
    (groups.length !== layout.length || groups.some((g, i) => g.length !== layout[i]))
  ) {
    throw new Error("无法保留原来的章节位置");
  }
  return plainChapters(
    groups.map((paras) => ({
      title: Array.from(paras[0]!.replace(/^#+/, "").trim()).slice(0, 100).join(""),
      paras,
    })),
  );
}

function quoteContext(chars: Iterable<string>): string {
  let remaining = 24;
  let result = "";
  for (const char of chars) {
    const units = char.length;
    if (units > remaining) break;
    remaining -= units;
    result += char;
  }
  return result;
}

function refreshTxtAnchor(mark: ReaderHighlightMark, line: string): ReaderHighlightMark | null {
  if (!mark.exact) return null;
  const quote = mark.exact;
  const first = line.indexOf(quote);
  if (first < 0) return null;
  let at = first;
  if (line.lastIndexOf(quote) !== first) {
    const prefix = typeof mark.prefix === "string" ? mark.prefix : "";
    const suffix = typeof mark.suffix === "string" ? mark.suffix : "";
    const context = `${prefix}${quote}${suffix}`;
    const contextAt = line.indexOf(context);
    if (contextAt >= 0 && line.lastIndexOf(context) === contextAt) {
      at = contextAt + prefix.length;
    } else {
      const original = mark.startUtf16;
      const contextStart = original - prefix.length;
      if (
        !Number.isSafeInteger(original) ||
        contextStart < 0 ||
        mark.endUtf16 !== original + quote.length ||
        line.slice(contextStart, contextStart + context.length) !== context
      )
        return null;
      at = original;
    }
  }
  const before = Array.from(line.slice(0, at)).reverse();
  const after = at + quote.length;
  return {
    ...mark,
    prefix: Array.from(quoteContext(before)).reverse().join(""),
    suffix: quoteContext(line.slice(after)),
    startUtf16: at,
    endUtf16: at + quote.length,
  };
}

function txtMark(
  mark: ReaderHighlightMark,
  chapters: readonly ReaderChapter[],
): ReaderHighlightMark {
  if (mark.anchorState === "detached" || !mark.exact) return mark;
  const chapter = chapters[mark.chapterIndex];
  const line = chapter?.paragraphs[mark.paragraphIndex]?.text;
  const relocated = mark.spans
    ? verifiedSpans(mark, new Map(chapter?.paragraphs.map((p) => [p.index, p])))
      ? mark
      : null
    : line
      ? refreshTxtAnchor(mark, line)
      : null;
  if (!chapter || !line || !relocated) {
    return { ...mark, anchorState: "needs_relocation" };
  }
  return {
    ...relocated,
    chapterTitle: chapter.title,
    chapterKey: chapter.key,
    anchorState: "attached",
  };
}

function normalizeBookmark(mark: ReaderBookmark): ReaderBookmark {
  const startUtf16 = mark.startUtf16 ?? mark.offsetUtf16 ?? 0;
  return { ...mark, startUtf16, offsetUtf16: startUtf16 };
}

function txtBookmark(mark: ReaderBookmark, chapters: readonly ReaderChapter[]): ReaderBookmark {
  const chapter = chapters[mark.chapterIndex];
  return chapter ? { ...mark, chapterKey: chapter.key, chapterTitle: chapter.title } : mark;
}

function previewBookmarks(bookId: string): ReaderBookmark[] {
  return lsGet<ReaderBookmark[]>("bookmarks", [])
    .filter((mark) => mark.bookId === bookId)
    .sort((a, b) => a.chapterIndex - b.chapterIndex)
    .map((mark) => {
      const position = /^rb:(\d+):(\d+):.+$/u.exec(mark.id);
      return normalizeBookmark({
        ...mark,
        bookmarkId: mark.id,
        paragraphIndex: mark.paragraphIndex ?? (position ? Number(position[1]) : 0),
        offsetUtf16: mark.offsetUtf16 ?? (position ? Number(position[2]) : 0),
      });
    });
}

function bookmarkCoordinate(value = 0): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("bookmark_invalid_position");
  return value;
}

function splitPlainTextToChapters(title: string, text: string): readonly ReaderChapter[] {
  const normalized = text.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const chapterHeadingRe =
    /^(?:第[一二三四五六七八九十百千万0-9]+[章节回卷部篇]|#{1,3}\s+|Chapter\s+\d+)/i;
  const rawChapters: { title: string; paras: string[] }[] = [];
  let current = { title: title || "正文", paras: [] as string[] };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (chapterHeadingRe.test(line)) {
      const cleanHeading = line.replace(/^#{1,3}\s+/, "");
      if (current.paras.length === 0 && rawChapters.length === 0) {
        current = { title: cleanHeading, paras: [] };
      } else {
        if (current.paras.length > 0) rawChapters.push(current);
        current = { title: cleanHeading, paras: [] };
      }
    } else {
      current.paras.push(line);
    }
  }
  if (current.paras.length > 0 || rawChapters.length === 0) {
    rawChapters.push(current);
  }

  return plainChapters(rawChapters);
}

function plainChapters(
  rawChapters: { title: string; paras: string[] }[],
): readonly ReaderChapter[] {
  return rawChapters.map((ch, idx) => {
    const paragraphs = ch.paras.map((p, pIdx) => ({
      index: pIdx,
      id: `ch-${idx}-p-${pIdx}`,
      text: p,
    }));
    const wordCount = ch.paras.reduce((sum, p) => sum + p.length, 0);
    return {
      index: idx,
      key: `ch-${idx + 1}`,
      title: ch.title,
      html: paragraphs
        .map((p) => {
          const safe = p.text
            .replaceAll("&", "&amp;")
            .replaceAll("<", "&lt;")
            .replaceAll(">", "&gt;");
          return `<p data-p="${p.index}">${safe}</p>`;
        })
        .join(""),
      paragraphs,
      wordCount,
    };
  });
}

export const circlePolicyBits = { title: 1, author: 2, progress: 16 } as const;

export function isProgressPercent(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100;
}

function sharedExcerpt({
  policyMask,
  progressPercent,
  ...input
}: CircleExcerptInput): CircleExcerptInput {
  const bits = circlePolicyBits;
  if (
    !Number.isInteger(policyMask) ||
    policyMask <= 0 ||
    (policyMask & (bits.title | bits.author | bits.progress)) !== policyMask
  ) {
    throw new Error("请至少选择一项公开信息。");
  }
  const shared = {
    ...input,
    policyMask,
    bookTitle: policyMask & bits.title ? input.bookTitle : "",
    bookAuthor: policyMask & bits.author ? input.bookAuthor : "",
  };
  if (!(policyMask & bits.progress)) return shared;
  if (!isProgressPercent(progressPercent)) throw new Error("无法读取这本书的阅读进度。");
  return { ...shared, progressPercent };
}

function browserTextFormat(file: File): "MD" | "TXT" {
  if (/\.(epub|cbz|zip|mobi|azw3)$/i.test(file.name)) throw new Error("native_required");
  if (file.type === "application/pdf" || /^(image|video|audio)\//.test(file.type))
    throw new Error("import_unsupported_format");
  if (/\.(md|markdown)$/i.test(file.name) || file.type === "text/markdown") return "MD";
  return "TXT";
}

async function nativeOnly(): Promise<never> {
  throw new Error("native_required");
}

function removalResult(
  succeeded: readonly string[],
  failedBookIds: readonly string[],
  mode?: BookRemoveMode,
): BookRemoveResult {
  return {
    removedBookIds: mode === "release_copy" ? [] : succeeded,
    releasedBookIds: mode === "release_copy" ? succeeded : [],
    failedBookIds,
    partial: failedBookIds.length > 0,
  };
}

const diskStatuses: ReadonlySet<string> = new Set([
  "deleted",
  "trashed",
  "permission_denied",
  "unsupported",
  "not_found",
  "skipped",
] satisfies BookRemoveDiskResult["status"][]);

function isBookId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function uniqueBookIds(value: unknown, seen = new Set<string>()): string[] {
  if (!Array.isArray(value)) return [];
  const ids: string[] = [];
  for (const id of value) {
    if (!isBookId(id) || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

function validRemovalRows<T extends { readonly bookId: string }>(
  rows: readonly T[] | undefined,
  valid: (row: T) => boolean,
): readonly T[] | undefined {
  if (!Array.isArray(rows)) return;
  const seen = new Set<string>();
  return rows.filter((row) => {
    if (!isBookId(row?.bookId) || seen.has(row.bookId) || !valid(row)) return false;
    seen.add(row.bookId);
    return true;
  });
}

export function normalizeRemoveResult(
  raw: unknown,
  requestedIds: readonly string[],
  mode?: BookRemoveMode,
): BookRemoveResult {
  // Older hosts resolve without a payload on success. Explicit outcomes take precedence.
  if (raw == null) return removalResult(uniqueBookIds(requestedIds), [], mode);

  const result = raw as Partial<BookRemoveResult>;
  // A conflicting success must not hide a failure or count the same book twice.
  const seen = new Set<string>();
  const failedBookIds = uniqueBookIds(result.failedBookIds, seen);
  const removedBookIds = uniqueBookIds(result.removedBookIds, seen);
  const releasedBookIds = uniqueBookIds(result.releasedBookIds, seen);
  const failedDetails = validRemovalRows(
    result.failedDetails,
    (row) =>
      typeof row.reason === "string" &&
      row.reason.trim().length > 0 &&
      (row.title === undefined || typeof row.title === "string"),
  );
  const diskFileResults = validRemovalRows(
    result.diskFileResults,
    (row) =>
      typeof row.title === "string" &&
      diskStatuses.has(row.status) &&
      (row.reason === undefined || typeof row.reason === "string"),
  );
  return {
    removedBookIds,
    releasedBookIds,
    failedBookIds,
    ...(Array.isArray(result.cloudDeletePendingBookIds) && {
      cloudDeletePendingBookIds: uniqueBookIds(result.cloudDeletePendingBookIds).filter((id) =>
        removedBookIds.includes(id),
      ),
    }),
    ...(failedDetails && { failedDetails }),
    ...(diskFileResults && { diskFileResults }),
    partial: result.partial === true || failedBookIds.length > 0,
  };
}

function isExportCancelled(value: unknown): boolean {
  return (
    value !== null &&
    typeof value === "object" &&
    (("cancelled" in value && value.cancelled === true) ||
      ("status" in value && value.status === "cancelled"))
  );
}

function normalizeLocalBackupExport(value: unknown): LocalBackupExportResult {
  if (isExportCancelled(value)) return { status: "cancelled" };
  const result = value as { filename?: unknown; bytes?: unknown } | null;
  if (typeof result?.filename !== "string" || typeof result.bytes !== "number")
    throw new Error("backup_export_invalid_result");
  return { status: "saved", filename: result.filename, bytes: result.bytes };
}

function normalizeNotesExport(value: unknown): NotesExportResult {
  // Older versions of notes_export_markdown return null when the picker is dismissed.
  if (value === null || isExportCancelled(value)) return { status: "cancelled" };
  const result = value as { filename?: unknown } | undefined;
  if (typeof result?.filename !== "string") throw new Error("notes_export_invalid_result");
  return { status: "saved", filename: result.filename };
}

function previewAccount(): string | null {
  const session = lsGet<UserSession | null>("session", null);
  return session?.authenticated && session.accountScope
    ? JSON.stringify([session.accountScope, session.userId])
    : null;
}

function previewBookKey(book: ShelfBook): string {
  const scope = book.origin === "coreading" ? previewAccount() : "device";
  if (!scope || book.coReadingTakenDown) throw new Error("本书暂时无法查看");
  return JSON.stringify([scope, book.id]);
}

function previewTypography(
  bookId: string,
  patch?: BookTypographyPatch | null,
): BookTypographyOverride | null {
  const book = lsGet<ShelfBook[]>("books", []).find((b) => b.id === bookId);
  if (!book) return null;
  const key = `typography.v1:${previewBookKey(book)}`;
  const v2Key = `typography.v2:${previewBookKey(book)}`;
  const raw = lsGet<unknown>(v2Key, null);
  const parsed = typographyOverrideSchema.safeParse(raw);
  if (patch === null) {
    window.localStorage.removeItem(LS_PREFIX + key);
    if (parsed.success) window.localStorage.removeItem(LS_PREFIX + v2Key);
    return null;
  }
  const legacy = lsGet<BookTypographyOverride | null>(key, null);
  const stored = parsed.success ? { ...legacy, typographyV2: parsed.data } : legacy;
  if (patch === undefined) return stored;
  if (typeof patch !== "object" || Array.isArray(patch)) throw new Error("本书排版设置无效");
  const validators: Record<keyof BookTypographyPatch, (v: unknown) => boolean> = {
    enabled: (v) => typeof v === "boolean",
    typographyV2: (v) => typographyOverrideSchema.safeParse(v).success,
    resetField: isTypographyField,
    resetFields: (v) => Array.isArray(v) && v.length <= 21 && v.every(isTypographyField),
    fontFamily: (v) =>
      typeof v === "string" &&
      /^(default|genryumin|fangsong|wenkai|system_sans|system_serif|[a-f0-9]{32})$/.test(v),
    fontSizePx: (v) => typeof v === "number" && Number.isInteger(v) && v >= 13 && v <= 28,
    lineHeight: (v) => typeof v === "number" && v >= 1 && v <= 3,
    marginLevel: (v) => v === "compact" || v === "standard" || v === "wide",
    layoutMode: (v) => v === "horizontal" || v === "vertical-rl",
    pageTurnAnimation: (v) => v === "cover" || v === "slide" || v === "none" || v === "scroll",
    spreadColumns: (v) => v === 1 || v === 2,
    usePublisherStyles: (v) => typeof v === "boolean",
  };
  for (const [field, value] of Object.entries(patch)) {
    if (!Object.hasOwn(validators, field) || !validators[field as keyof BookTypographyPatch](value))
      throw new Error("本书排版设置无效");
  }
  if (
    (patch.typographyV2 || patch.resetField || patch.resetFields) &&
    raw !== null &&
    !parsed.success
  )
    throw new Error("本书排版版本不受支持");
  const next = applyBookTypographyPatch(stored, patch)!;
  const { typographyV2, ...legacyNext } = next;
  if (typographyV2 && (patch.typographyV2 || patch.resetField || patch.resetFields))
    lsSetPairStrict(key, legacyNext, v2Key, typographyV2);
  else lsSetStrict(key, legacyNext);
  return next;
}

type ChapterHeading = Pick<ReaderChapter, "index" | "key" | "title" | "titleMetadata">;
type JourneyTime = Pick<BookJourneySummary, "totalCreditedSeconds" | "recentSessions">;

function rememberHeadings(book: ShelfBook, chapters: readonly ReaderChapter[]) {
  lsSet(
    `headings:${previewBookKey(book)}`,
    chapters.map(({ index, key, title, titleMetadata }) => ({ index, key, title, titleMetadata })),
  );
}

function previewTime(key: string): JourneyTime {
  return lsGet<JourneyTime>(`journey:${key}`, { totalCreditedSeconds: 0, recentSessions: [] });
}

// Keep exact credits and only the last three display intervals. The old
// day totals are rounded to minutes and cannot be attributed to a title.
function recordPreviewTime(book: ShelfBook, elapsed: number, endedAt: string) {
  const seconds = Math.min(86400, Math.floor(elapsed));
  if (!Number.isFinite(elapsed) || seconds <= 0) return;
  const key = previewBookKey(book);
  const time = previewTime(key);
  const recent = [...time.recentSessions];
  const start = Date.parse(endedAt) - seconds * 1000;
  const last = recent[0];
  if (last && start - Date.parse(last.endedAt) <= 300_000) {
    recent[0] = {
      startedAt: new Date(Math.min(start, Date.parse(last.startedAt))).toISOString(),
      endedAt,
      seconds: last.seconds + seconds,
    };
  } else {
    recent.unshift({ startedAt: new Date(start).toISOString(), endedAt, seconds });
  }
  lsSetStrict(`journey:${key}`, {
    totalCreditedSeconds: time.totalCreditedSeconds + seconds,
    recentSessions: recent.slice(0, 3),
  });
}

function previewCover(bookId: string): ExportCoverAsset | null {
  const book = lsGet<ShelfBook[]>("books", []).find((item) => item.id === bookId);
  if (
    book?.origin !== "local" ||
    book.coReadingTakenDown ||
    book.coReadingScope ||
    book.coReadingBookId
  )
    return null;
  const url = book.coverUrl;
  const max = 8 << 20;
  if (!url || url.length > Math.ceil(max / 3) * 4 + 24) return null;
  const header = /^data:(image\/(?:png|jpeg|webp));base64,/.exec(url);
  if (!header) return null;
  const base64 = url.slice(header[0].length);
  try {
    const bytes = atob(base64);
    if (bytes.length > max) return null;
    const mime = bytes.startsWith("\x89PNG\r\n\x1a\n")
      ? "image/png"
      : bytes.startsWith("\xff\xd8\xff")
        ? "image/jpeg"
        : bytes.startsWith("RIFF") && bytes.slice(8, 12) === "WEBP"
          ? "image/webp"
          : null;
    return mime && mime === header[1] ? { mime, base64 } : null;
  } catch {
    return null;
  }
}

function previewJourney(bookId: string, cursor?: number): BookJourneySummary {
  const book = lsGet<ShelfBook[]>("books", []).find((b) => b.id === bookId);
  const key = book ? previewBookKey(book) : null;
  const marks = book
    ? lsGet<ReaderHighlightMark[]>("marks", []).filter((m) => m.bookId === bookId)
    : [];
  const completed = new Set(book?.completedChapterKeys);
  const summary: BookJourneySummary = {
    bookId,
    completedAt: book?.isFinished ? (book.completedAt ?? null) : null,
    ...(key ? previewTime(key) : { totalCreditedSeconds: 0, recentSessions: [] }),
    markCount: marks.length,
    noteCount: marks.filter((m) => m.note?.trim()).length,
    chaptersTotal: book?.totalChapters ?? 0,
    chaptersCompleted: completed.size,
  };
  if (cursor === undefined) return summary;
  if (!Number.isSafeInteger(cursor) || cursor < 0) throw new Error("目录位置无效");
  const headings = key ? lsGet<ChapterHeading[]>(`headings:${key}`, []) : [];
  const chapterItems = headings.slice(cursor, cursor + 40).map((heading) => ({
    ...heading,
    completed: completed.has(heading.key),
  }));
  const next = cursor + chapterItems.length;
  return { ...summary, chapterItems, nextCursor: next < headings.length ? next : null };
}

function previewWishes(input?: Parameters<ClientPort["setWish"]>[0]): readonly WishItem[] {
  const scope = previewAccount();
  if (!scope) return [];
  const key = `wishlist.v1:${scope}`;
  const denied = new Set<string>();
  for (const book of lsGet<ShelfBook[]>("books", [])) {
    if (!book.coReadingTakenDown) continue;
    denied.add(book.id);
    if (book.coReadingBookId) denied.add(book.coReadingBookId);
    if (book.coReadingSlug) denied.add(book.coReadingSlug);
  }
  const stored = lsGet<WishItem[]>(key, []);
  const wishes = new Map(stored.map((item) => [item.key, item]));
  if (input?.action === "remove") wishes.delete(input.item.key);
  if (input?.action === "add" && !wishes.has(input.item.key)) {
    const { key, sourceKind, sourceId, title, createdAt, author, bookId, workSlug, postId } =
      input.item;
    if (
      !["coreading", "booklist", "salon_collection", "salon_work"].includes(sourceKind) ||
      !key.trim() ||
      !sourceId.trim() ||
      !title.trim() ||
      !Number.isFinite(Date.parse(createdAt))
    )
      throw new Error("想读条目信息不完整");
    wishes.set(key, {
      key,
      sourceKind,
      sourceId,
      title,
      createdAt,
      ...(author !== undefined && { author }),
      ...(bookId !== undefined && { bookId }),
      ...(workSlug !== undefined && { workSlug }),
      ...(postId !== undefined && { postId }),
    });
  }
  const visible = [...wishes.values()]
    .filter(
      (item) =>
        !(item.bookId && denied.has(item.bookId)) &&
        !(item.sourceKind === "coreading" && denied.has(item.sourceId)),
    )
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  if (input || stored.length !== visible.length)
    window.localStorage.setItem(LS_PREFIX + key, JSON.stringify(visible));
  return visible;
}

function validateLockConfig(config: AppLockConfig): AppLockConfig {
  if (
    !config ||
    typeof config.enabled !== "boolean" ||
    typeof config.hasPin !== "boolean" ||
    (config.enabled && !config.hasPin) ||
    typeof config.privacyMaskOnBackground !== "boolean" ||
    !Number.isSafeInteger(config.idleLockSeconds) ||
    config.idleLockSeconds < 0 ||
    typeof config.hideTitleInShortcuts !== "boolean" ||
    typeof config.biometricEnabled !== "boolean"
  )
    throw new Error("applock_unavailable");
  return config;
}

// Unlike optional preview preferences, a damaged lock must never become a fresh install.
function readPreviewPin(): string | null {
  const raw = window.localStorage.getItem(LS_PREFIX + "applock_pin_hash");
  if (raw === null) return null;
  const value: unknown = JSON.parse(raw);
  if (typeof value === "string") {
    const [kind, data, digest, ...rest] = value.split(":");
    if (data && !rest.length) {
      if (kind === "pbkdf2-v1" && digest && atob(data).length === 16 && atob(digest).length === 32)
        return value;
      if (
        digest === undefined &&
        /^[0-9]{4,32}$/u.test(atob(data)) &&
        String(atob(data).length) === kind
      )
        return value;
    }
  }
  throw new Error("applock_unavailable");
}

async function previewPin(pin: string, priorSalt?: string): Promise<string> {
  const salt = priorSalt
    ? Uint8Array.from(atob(priorSalt), (ch) => ch.charCodeAt(0))
    : crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(pin), "PBKDF2", false, [
    "deriveBits",
  ]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", iterations: 600000, salt },
    key,
    256,
  );
  return [
    "pbkdf2-v1",
    btoa(String.fromCharCode(...salt)),
    btoa(String.fromCharCode(...new Uint8Array(bits))),
  ].join(":");
}
const MAX_FONT_BYTES = 96 * 1024 * 1024;
const FONT_EXTENSION = /\.(?:ttf|otf|woff2?|ttc)$/i;

function validateFontFile(filename: string, bytes: number) {
  if (!FONT_EXTENSION.test(filename))
    throw new Error("请选择 TTF、OTF、WOFF、WOFF2 或 TTC 字体文件");
  if (!bytes) throw new Error("字体文件为空");
  if (bytes > MAX_FONT_BYTES) throw new Error("字体文件不能超过 96 MiB");
}

function fontRemovalIds(ids: readonly string[]): string[] {
  const unique = Array.isArray(ids) ? [...new Set<string>(ids)] : [];
  if (
    !unique.length ||
    !unique.every((id) => typeof id === "string" && /^[a-f0-9]{32}$/.test(id))
  ) {
    throw new Error("请选择有效的字体文件");
  }
  return unique;
}

function fontFailureReason(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return /[\u4e00-\u9fff]/.test(message) ? message : "无法导入字体，请检查文件格式和读取权限";
}

// Older callbacks return strings or void. Only an explicit duplicate receipt is a skip.
export async function importFontFiles<T>(
  files: readonly File[],
  importOne: (file: File) => Promise<T>,
) {
  const fonts: T[] = [];
  const failures: FontImportFailure[] = [];
  let skippedDuplicates = 0;
  for (const file of files) {
    try {
      validateFontFile(file.name, file.size);
      const font = await importOne(file);
      if (font && typeof font === "object" && "duplicate" in font && font.duplicate === true)
        skippedDuplicates++;
      else fonts.push(font);
    } catch (error) {
      failures.push({ name: file.name, reason: fontFailureReason(error) });
    }
  }
  return { fonts, failures, ...(skippedDuplicates > 0 && { skippedDuplicates }) };
}

export function fontImportNotice({
  fonts,
  failures,
  skippedDuplicates = 0,
}: {
  fonts: readonly unknown[];
  failures: readonly FontImportFailure[];
  skippedDuplicates?: number;
}) {
  if (!fonts.length && !failures.length && !skippedDuplicates) return "";
  if (!fonts.length && !failures.length && skippedDuplicates === 1) return "该字体已存在";
  const summary = [
    (fonts.length || !skippedDuplicates) && `已导入 ${fonts.length} 款字体`,
    skippedDuplicates && `已跳过 ${skippedDuplicates} 个重复字体`,
  ]
    .filter(Boolean)
    .join("，");
  if (!failures.length) return summary;
  return [
    `${summary}，另有 ${failures.length} 个文件未导入：`,
    ...failures.map(({ name, reason }) => `${name} · ${reason}`),
  ].join("\n");
}

function normalizeFontBatch(result: FontBatchImportResult): FontBatchImportResult {
  if (
    !Array.isArray(result?.fonts) ||
    !Array.isArray(result.failures) ||
    (result.skippedDuplicates !== undefined && !isProgressCount(result.skippedDuplicates))
  ) {
    throw new Error("无法读取字体导入结果");
  }
  const failures = result.failures.map((item) => ({
    name: item?.name || "字体文件",
    reason: fontFailureReason(item?.reason),
  }));
  let flagged = 0;
  const fonts = result.fonts.filter((font) => {
    if (font?.duplicate === true) {
      flagged++;
      return false;
    }
    if (font?.id && font.family && font.url && font.name && font.fileName && font.bytes > 0)
      return true;
    failures.push({ name: font?.fileName || "字体文件", reason: "无法读取字体信息" });
    return false;
  });
  // A picker may include the skipped receipts as well as the aggregate count.
  const skippedDuplicates = Math.max(flagged, result.skippedDuplicates ?? 0);
  return { fonts, failures, ...(skippedDuplicates > 0 && { skippedDuplicates }) };
}

const DEFAULT_API_ORIGIN = "https://powlshaw.com";

function previewOrigin(input: string | null): ApiOriginInfo {
  const value = input?.trim() || DEFAULT_API_ORIGIN;
  if (!/^https:\/\/[^/\\@?#%\s]+\/?$/.test(value)) throw new Error("请输入有效的 HTTPS 服务地址");
  const { origin } = new URL(value);
  return { origin, defaultOrigin: DEFAULT_API_ORIGIN, isCustom: origin !== DEFAULT_API_ORIGIN };
}

export function networkConnection() {
  return typeof navigator === "undefined"
    ? undefined
    : (navigator as Navigator & { connection?: EventTarget & { type?: string } }).connection;
}
function networkType() {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return "offline";
  const explicit = networkConnection()?.type?.toLowerCase();
  if (explicit) return explicit;
  return "unknown";
}

export function validProxyUrl(raw: string) {
  const url = raw.trim();
  if (
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(raw) ||
    [...url].length > 512 ||
    !/^(https?|socks5h?):\/\/[^\s\\/@?#]+\/?$/i.test(url) ||
    /:\/?$/.test(url)
  )
    return false;
  try {
    const parsed = new URL(url);
    return !!parsed.hostname && parsed.port !== "0";
  } catch {
    return false;
  }
}
function normalizeByosNetworkPrefs(
  prefs: ByosNetworkPrefs | null,
  action: "read" | "write" = "read",
): ByosNetworkPrefs {
  let proxyMode = prefs?.proxyMode;
  if (proxyMode !== "system" && proxyMode !== "direct" && proxyMode !== "custom") {
    if (action === "write") throw new Error("请选择有效的代理模式");
    proxyMode = "system";
  }

  let proxyUrl: string | null = null;
  if (proxyMode === "custom") {
    const raw = typeof prefs?.proxyUrl === "string" ? prefs.proxyUrl : "";
    const url = raw.trim();
    if (!validProxyUrl(raw)) {
      if (action === "write") throw new Error("请输入有效的代理地址");
      proxyMode = "system";
    } else {
      proxyUrl = url;
    }
  }
  function route(
    mode: ByosApiProxyMode | undefined,
    url: string | null | undefined,
    allowAuto: boolean,
  ): { proxyMode: ByosApiProxyMode; proxyUrl: string | null } {
    if (!mode) return { proxyMode: allowAuto ? "auto" : "inherit", proxyUrl: null };
    if (mode === "inherit") return { proxyMode: "inherit", proxyUrl: null };
    if (mode === "auto" && allowAuto) return { proxyMode: "auto", proxyUrl: null };
    if (mode === "auto") {
      if (action === "write") throw new Error("请选择有效的代理模式");
      return { proxyMode: "inherit", proxyUrl: null };
    }
    const normalized = normalizeByosNetworkPrefs(
      { proxyMode: mode, proxyUrl: url ?? null, weakNetworkMode: false },
      action,
    );
    return { proxyMode: normalized.proxyMode, proxyUrl: normalized.proxyUrl ?? null };
  }
  const base = { proxyMode, proxyUrl, weakNetworkMode: prefs?.weakNetworkMode === true };
  if (
    !prefs ||
    typeof prefs !== "object" ||
    !("mobileDataOriginals" in prefs || "apiProxyMode" in prefs || "updaterProxyMode" in prefs)
  )
    return base;
  const api = route(prefs.apiProxyMode, prefs.apiProxyUrl, true),
    updater = route(prefs.updaterProxyMode, prefs.updaterProxyUrl, false);
  return {
    ...base,
    mobileDataOriginals: prefs.mobileDataOriginals === true,
    apiProxyMode: api.proxyMode,
    apiProxyUrl: api.proxyUrl ?? null,
    updaterProxyMode: updater.proxyMode as ByosProxyMode | "inherit",
    updaterProxyUrl: updater.proxyUrl ?? null,
  };
}

function previewUpdatePrefs(patch: Partial<AppUpdatePrefs> = {}): AppUpdatePrefs {
  const prefs = { ...lsGet<Partial<AppUpdatePrefs>>("app_update_prefs", {}), ...patch };
  const text = (value: unknown) => (typeof value === "string" ? value : null);
  return {
    autoCheckOnLaunch: prefs.autoCheckOnLaunch !== false,
    autoUpdateEnabled: prefs.autoUpdateEnabled === true,
    checkIntervalHours:
      typeof prefs.checkIntervalHours === "number" && prefs.checkIntervalHours > 0
        ? prefs.checkIntervalHours
        : 24,
    lastCheckedAtMs: typeof prefs.lastCheckedAtMs === "number" ? prefs.lastCheckedAtMs : 0,
    ignoredVersion: text(prefs.ignoredVersion),
    lastDownloadedVersion: text(prefs.lastDownloadedVersion),
    lastDownloadedFileName: text(prefs.lastDownloadedFileName),
    lastDownloadedPath: text(prefs.lastDownloadedPath),
    lastDownloadedSha256: text(prefs.lastDownloadedSha256),
  };
}

function createZeroDemoWebAdapter(drops = createDropImports()): ClientPort {
  let apiOrigin = previewOrigin(null);
  let fontsPromise: Promise<ReturnType<typeof import("../lib/browserFonts").browserFonts>> | null =
    null;
  const loadFonts = () =>
    (fontsPromise ??= import("../lib/browserFonts").then((m) => m.browserFonts()));
  async function importCustomFontFile(file: File) {
    validateFontFile(file.name, file.size);
    return (await loadFonts()).add(file);
  }

  let hiddenAt: number | null = null;
  const pendingTxtReloads = new Map<string, symbol>();
  const pendingTxtLoads = new Map<
    string,
    { encoding: TxtEncoding; request: Promise<readonly ReaderChapter[]> }
  >();
  const chaptersStore = new Map<
    string,
    { encoding: TxtEncoding | undefined; chapters: readonly ReaderChapter[] }
  >();
  let activeBookId: string | undefined;

  // The pending promise is the book's generation, including when switching back
  // to the same encoding. Forget it synchronously before touching the source.
  function invalidateChapters(bookId: string) {
    pendingTxtLoads.delete(bookId);
    pendingTxtReloads.delete(bookId);
    chaptersStore.delete(bookId);
  }

  function cacheChapters(book: ShelfBook, chapters: readonly ReaderChapter[]) {
    if (book.origin === "local") rememberHeadings(book, chapters);
    chaptersStore.delete(book.id);
    chaptersStore.set(book.id, { encoding: book.txtEncoding, chapters });
    // A shelf-wide search or note refresh must not retain every decoded book.
    if (chaptersStore.size > 4) {
      for (const id of chaptersStore.keys()) {
        if (id === activeBookId) continue;
        chaptersStore.delete(id);
        break;
      }
    }
    return chapters;
  }

  let policy: ByosSyncPolicy = {
    syncReadingData: true,
    syncNotes: true,
    syncPreferences: true,
    syncBookFiles: true,
    excludedBookIds: [],
  };
  let autoSyncOnLaunch = true;
  const previewByosStatus = async (): Promise<ByosStatus> => ({
    available: false,
    connected: false,
    provider: null,
    endpointLabel: "",
    syncBookFiles: policy.syncBookFiles,
    syncPolicy: policy,
    autoSyncOnLaunch,
    lastSyncAt: null,
    pendingOps: 0,
    conflicts: [],
  });
  const previewAudit = (): ByosCloudAudit => ({
    journalSegmentCount: 0,
    bookCount: 0,
    completeBookCount: 0,
    orphanBookCount: 0,
    orphanChunkCount: 0,
    stalePendingDeletions: 0,
    totalBookChunks: 0,
    estimatedBookBytes: 0,
    estimatedOrphanBytes: 0,
    auditedAt: null,
    books: [],
  });
  const previewInventory = (): ByosContentInventory => {
    const books = lsGet<ShelfBook[]>("books", [])
      .filter((b) => b.origin === "local")
      .map((b) => {
        const includeOriginal = !policy.excludedBookIds.includes(b.id);
        return {
          bookId: b.id,
          title: b.title,
          author: b.author,
          format: b.format,
          fileSizeBytes: b.fileSizeBytes,
          storageMode: b.storageMode,
          includeOriginal,
          remoteStored: false,
          cloudAvailable: false,
          cloudDeleted: false,
          deletePending: false,
          state:
            policy.syncBookFiles && includeOriginal
              ? ("pending_upload" as const)
              : ("excluded" as const),
        };
      });
    const excluded = books.filter((b) => b.state === "excluded").length;
    return {
      policy,
      books,
      counts: {
        books: books.length,
        syncedOriginals: 0,
        pendingOriginals: books.length - excluded,
        excludedOriginals: excluded,
        errorOriginals: 0,
        marks: lsGet<unknown[]>("marks", []).length,
        bookmarks: lsGet<unknown[]>("bookmarks", []).length,
        groups: lsGet<unknown[]>("groups", []).length,
      },
    };
  };
  function loadChaptersMap(bookId: string): Promise<readonly ReaderChapter[]> {
    const book = lsGet<ShelfBook[]>("books", []).find((item) => item.id === bookId);
    if (!book || book.localFileReleased) {
      invalidateChapters(bookId);
      return Promise.resolve([]);
    }
    const encoding = book.txtEncoding;
    const cached = chaptersStore.get(bookId);
    if (cached && cached.encoding === encoding) return Promise.resolve(cached.chapters);
    if (!encoding) {
      pendingTxtLoads.delete(bookId);
      const chapters = lsGet<readonly ReaderChapter[]>(`chapters_${bookId}`, []);
      return Promise.resolve(cacheChapters(book, chapters));
    }
    const pending = pendingTxtLoads.get(bookId);
    if (pending?.encoding === encoding) return pending.request;
    const request = txtSource(bookId)
      .then((source): readonly ReaderChapter[] => {
        if (pendingTxtLoads.get(bookId)?.request !== request) return [];
        const current = lsGet<ShelfBook[]>("books", []).find((item) => item.id === bookId);
        if (!current || current.localFileReleased || current.txtEncoding !== encoding) return [];
        if (!source) throw new Error("找不到原文件");
        return cacheChapters(current, decodeTxt(source.bytes, encoding, source.lengths));
      })
      .finally(() => {
        if (pendingTxtLoads.get(bookId)?.request === request) pendingTxtLoads.delete(bookId);
      });
    pendingTxtLoads.set(bookId, { encoding, request });
    return request;
  }

  return {
    async setSelectionMenuSuppressed() {},
    async savePng() {
      return { saved: false };
    },
    async sharePng() {
      return { shared: false };
    },
    async clearShareCacheForBook() {},
    async copyPng() {
      return { copied: false };
    },
    listCustomFonts: async (preferredIds) => (await loadFonts()).list(preferredIds),
    async importCustomFont(filename, base64Font) {
      validateFontFile(filename, Math.floor((base64Font.length * 3) / 4));
      const binary = atob(base64Font);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
      return importCustomFontFile(new File([bytes], filename));
    },
    importCustomFontFile,
    importCustomFontFiles: (files) => importFontFiles(files, importCustomFontFile),
    async importCustomFontFromPath() {
      throw new Error("请在浏览器中选择字体文件");
    },
    async removeCustomFont(id) {
      await (await loadFonts()).remove(id);
    },
    async removeCustomFonts(ids) {
      return (await loadFonts()).removeMany(fontRemovalIds(ids));
    },
    async getApiOrigin() {
      return apiOrigin;
    },
    async setApiOrigin(origin) {
      apiOrigin = previewOrigin(origin);
      return apiOrigin;
    },
    async probeApiOrigin(origin) {
      return {
        ok: false,
        baseUrl: previewOrigin(origin ?? apiOrigin.origin).origin,
        latencyMs: 0,
        errorCode: "browser_preview",
        message: "请在客户端中测试服务器连接",
      };
    },
    subscribeListCache: () => () => undefined,
    onCoReadingDownloadProgress: () => () => undefined,
    getCoReadingDownloadStates: async () => ({}),
    async setVolumeTurn() {},
    resetPassword: nativeOnly,
    withdrawCoReadingBubble: nativeOnly,
    getCoReadingEssayDetail: nativeOnly,
    async readSystemChrome() {
      return !!document.fullscreenElement;
    },
    async applySystemChrome(state) {
      if (typeof document !== "undefined") {
        let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
        if (!meta) {
          meta = document.createElement("meta");
          meta.name = "theme-color";
          document.head.appendChild(meta);
        }
        meta.content = state.surfaceHex;
      }
    },
    async setBackIntercept() {},
    async getAppearancePrefs() {
      return { ...DEFAULT_APPEARANCE_PREFS, ...lsGet<Partial<AppearancePrefs>>("appearance", {}) };
    },
    async saveAppearancePrefs(prefs) {
      lsSetStrict("appearance", prefs);
      try {
        if (prefs.themePreference === "system") {
          window.localStorage.removeItem("ps_v3_color_scheme");
        } else {
          window.localStorage.setItem("ps_v3_color_scheme", prefs.themePreference);
        }
        window.localStorage.setItem("ps_v3_interface_paper", prefs.interfacePaper);
        window.localStorage.setItem("ps_v3_paper_mist", prefs.paperMist ? "on" : "off");
      } catch {
        // ignore
      }
    },
    async getTypographyPrefs() {
      const saved = lsGet<Partial<ReaderTypographyPrefs> | null>("typography", null);
      const prefs = { ...DEFAULT_TYPOGRAPHY_PREFS, ...saved };
      const raw = lsGet<unknown>("typography.v2", null);
      const extra = typographyOverrideSchema.safeParse(raw);
      if (extra.success) prefs.typographyV2 = extra.data;
      else if (saved || raw !== null) delete prefs.typographyV2;
      return prefs;
    },
    async saveTypographyPrefs({ typographyV2, ...prefs }) {
      if (!typographyV2) return lsSetStrict("typography", prefs);
      const previous = lsGet<unknown>("typography.v2", null);
      if (previous !== null) typographyOverrideSchema.parse(previous);
      lsSetPairStrict(
        "typography",
        prefs,
        "typography.v2",
        typographyOverrideSchema.parse(typographyV2),
      );
    },
    async getBookTypography(bookId) {
      return previewTypography(bookId);
    },
    async patchBookTypography(bookId, patch) {
      return previewTypography(bookId, patch);
    },
    async getExportCover(bookId, purpose) {
      return purpose === "excerpt" || purpose === "bookplate" ? previewCover(bookId) : null;
    },
    async getBookJourney(bookId, cursor) {
      return previewJourney(bookId, cursor);
    },
    async listWishes() {
      return previewWishes();
    },
    async setWish(input) {
      return previewWishes(input);
    },

    async listShelfBooks() {
      return lsGet<readonly ShelfBook[]>("books", []).map((book) => ({
        ...book,
        completedAt: book.isFinished ? (book.completedAt ?? null) : null,
      }));
    },
    async listShelfGroups() {
      const books = lsGet<readonly ShelfBook[]>("books", []);
      const groups = lsGet<readonly ShelfGroup[]>("groups", []);
      return groups.map((g) => ({
        ...g,
        bookCount: books.filter((b) => b.groupIds.includes(g.id)).length,
      }));
    },
    async createShelfGroup(name) {
      const trimmed = name.trim();
      const groups = lsGet<ShelfGroup[]>("groups", []);
      const created: ShelfGroup = {
        id: uid("grp"),
        name: trimmed || "未命名分组",
        sortOrder: groups.length,
        bookCount: 0,
      };
      lsSetStrict("groups", [...groups, created]);
      return created;
    },
    async deleteShelfGroup(groupId) {
      const groups = lsGet<ShelfGroup[]>("groups", []).filter((g) => g.id !== groupId);
      const books = lsGet<ShelfBook[]>("books", []).map((b) => ({
        ...b,
        groupIds: b.groupIds.filter((id) => id !== groupId),
      }));
      lsSetPairStrict("groups", groups, "books", books);
    },
    async assignBooksToGroup(bookIds, groupId) {
      const idSet = new Set(bookIds);
      const books = lsGet<ShelfBook[]>("books", []).map((b) => {
        if (!idSet.has(b.id)) return b;
        if (!groupId) return { ...b, groupIds: [] };
        const next = b.groupIds.includes(groupId) ? b.groupIds : [...b.groupIds, groupId];
        return { ...b, groupIds: next };
      });
      lsSetStrict("books", books);
    },
    async updateBookMetadata(bookId, patch) {
      let updated: ShelfBook | null = null;
      const books = lsGet<ShelfBook[]>("books", []).map((b) => {
        if (b.id !== bookId) return b;
        updated = {
          ...b,
          completedAt: b.isFinished ? (b.completedAt ?? null) : null,
          title: patch.title !== undefined ? patch.title : b.title,
          author: patch.author !== undefined ? patch.author : b.author,
          ...(patch.description !== undefined ? { description: patch.description } : {}),
          coverUrl: patch.coverUrl !== undefined ? patch.coverUrl : (b.coverUrl ?? null),
          ...(patch.bookMemo !== undefined
            ? { bookMemo: patch.bookMemo }
            : b.bookMemo !== undefined
              ? { bookMemo: b.bookMemo }
              : {}),
        };
        return updated;
      });
      lsSetStrict("books", books);
      return updated;
    },
    async markBooksFinished(bookIds, finished) {
      const idSet = new Set(bookIds);
      const books = lsGet<ShelfBook[]>("books", []).map((book) => {
        if (!idSet.has(book.id)) return book;
        const headings = lsGet<ChapterHeading[]>(`headings:${previewBookKey(book)}`, []);
        const completedChapterKeys = !finished
          ? []
          : headings.length
            ? headings.map((chapter) => chapter.key)
            : book.completedChapterKeys;
        return {
          ...book,
          isFinished: finished,
          completedAt: finished ? (book.completedAt ?? new Date().toISOString()) : null,
          completedChapterKeys,
          progressPercent: finished ? 100 : 0,
        };
      });
      lsSetStrict("books", books);
    },
    async resetBookProgress(bookId) {
      const books = lsGet<ShelfBook[]>("books", []).map((b) =>
        b.id === bookId
          ? {
              ...b,
              currentChapterIndex: 0,
              currentChapterTitle: "",
              completedChapterKeys: [],
              progressPercent: 0,
              isFinished: false,
              completedAt: null,
            }
          : b,
      );
      lsSetStrict("books", books);
    },
    async removeBooks(bookIds, options) {
      if (options?.deleteCloudCopy) throw new Error("请在客户端中删除云端原书");
      const books = lsGet<ShelfBook[]>("books", []);
      const release = options?.mode === "release_copy";
      const requested = uniqueBookIds(bookIds);
      const eligible = new Set(
        books.filter((book) => !release || book.storageMode === "copy").map((book) => book.id),
      );
      const matched = requested.filter((id) => eligible.has(id));
      const failed = requested.filter((id) => !eligible.has(id));
      const result = removalResult(matched, failed, options?.mode);
      if (!matched.length) return result;

      const idSet = new Set(matched);
      for (const id of matched) {
        invalidateChapters(id);
        if (activeBookId === id) activeBookId = undefined;
      }
      if (release) {
        const updated = books.map<ShelfBook>((book) =>
          idSet.has(book.id)
            ? { ...book, localFileReleased: true, offlineReady: false, bindingStatus: "missing" }
            : book,
        );
        lsSetStrict("books", updated);
      } else {
        // Keep notes and detach them atomically with their shelf entries.
        const purge = new Set(
          books
            .filter(
              (book) => book.origin === "local" && idSet.has(book.id) && options?.purgeReadingData,
            )
            .map((book) => book.id),
        );
        const marks = lsGet<ReaderHighlightMark[]>("marks", [])
          .filter((m) => !m.bookId || !purge.has(m.bookId))
          .map((m) =>
            m.bookId && idSet.has(m.bookId)
              ? { ...m, bookId: null, anchorState: "detached" as const, originLabel: m.bookTitle }
              : m,
          );
        const kept = books.filter((book) => !idSet.has(book.id));
        lsSetPairStrict("marks", marks, "books", kept);
      }
      for (const book of books) {
        if (!idSet.has(book.id)) continue;
        window.localStorage.removeItem(LS_PREFIX + `chapters_${book.id}`);
        if (!release && book.origin === "local") {
          for (const prefix of ["typography.v1", "typography.v2", "headings", "journey"])
            window.localStorage.removeItem(LS_PREFIX + prefix + ":" + previewBookKey(book));
        }
        if (book.txtEncoding) await txtSource(book.id, null);
      }
      return result;
    },
    async setBookHideAnnotations(bookId, hide) {
      const books = lsGet<ShelfBook[]>("books", []).map((b) =>
        b.id === bookId ? { ...b, hideAnnotations: hide } : b,
      );
      lsSetStrict("books", books);
    },
    async importFromNativePicker() {
      return [];
    },
    async importFromNativeFolder() {
      return [];
    },
    scanNativeFolder: nativeOnly,
    commitNativeFolderScan: nativeOnly,
    importFromNativePaths: nativeOnly,
    cancelLibraryImport: async () => ({ cancelled: drops.cancel() }),
    getLibraryOpState: async () => drops.getState(),
    onLibraryOpProgress: drops.subscribe,
    getLibraryFtsStatus: async () => ({ pendingBooks: 0, indexing: false }),
    async importBrowserFiles(files, mode) {
      return drops.importIndividually(files, async function* (file, position, signal) {
        const format = browserTextFormat(file);
        const title = file.name.replace(/\.(txt|md|markdown)$/i, "") || file.name;
        const bytes = format === "TXT" ? await file.arrayBuffer() : undefined;
        if (bytes) {
          // The browser has no native sniffer for extensionless files.
          const header = String.fromCharCode(...new Uint8Array(bytes).subarray(0, 68));
          if (
            header.startsWith("%PDF-") ||
            header.startsWith("\x89PNG") ||
            header.startsWith("\xff\xd8\xff") ||
            header.startsWith("GIF8")
          )
            throw new Error("import_unsupported_format");
          if (header.startsWith("PK\x03\x04") || header.slice(60) === "BOOKMOBI")
            throw new Error("native_required");
        }
        const chapters = bytes
          ? decodeTxt(bytes, "auto")
          : splitPlainTextToChapters(title, await file.text());
        if (signal.aborted) return;
        if (!chapters.some((chapter) => chapter.wordCount > 0))
          throw new Error("import_empty_file");
        const bookId = uid("book");
        invalidateChapters(bookId);
        const now = new Date().toISOString();
        const book: ShelfBook = {
          id: bookId,
          origin: "local",
          stableIdentity: `local:${file.name}:${file.size}`,
          title,
          author: "",
          format,
          ...(bytes ? { txtEncoding: "auto" as const } : {}),
          coverUrl: null,
          groupIds: [],
          storageMode: mode,
          bindingStatus: "ready",
          currentChapterIndex: 0,
          currentChapterTitle: chapters[0]?.title ?? "正文",
          totalChapters: chapters.length,
          completedChapterKeys: [],
          progressPercent: 0,
          isFinished: false,
          completedAt: null,
          lastOpenedAt: null,
          importedAt: now,
          fileSizeBytes: file.size,
          offlineReady: true,
        };
        if (bytes) {
          await txtSource(bookId, { bytes, lengths: chapters.map((ch) => ch.paragraphs.length) });
          if (signal.aborted) {
            await txtSource(bookId, null);
            return;
          }
        }
        try {
          if (!bytes) lsSetStrict(`chapters_${bookId}`, chapters);
          const existing = lsGet<ShelfBook[]>("books", []);
          existing.splice(position, 0, book);
          lsSetStrict("books", existing);
        } catch (error) {
          if (bytes) await txtSource(bookId, null);
          else window.localStorage.removeItem(LS_PREFIX + `chapters_${bookId}`);
          throw error;
        }
        cacheChapters(book, chapters);
        yield [book];
      });
    },
    async relinkBookFile(bookId) {
      const books = lsGet<ShelfBook[]>("books", []);
      return books.find((b) => b.id === bookId) ?? null;
    },
    async listWatchRoots() {
      return lsGet<WatchRootItem[]>("watch_roots", []);
    },
    async addWatchRoot() {
      return null;
    },
    async removeWatchRoot(id) {
      lsSetStrict(
        "watch_roots",
        lsGet<WatchRootItem[]>("watch_roots", []).filter((r) => r.id !== id),
      );
    },

    loadBookChapters(bookId) {
      activeBookId = bookId;
      return loadChaptersMap(bookId);
    },
    async loadChapterEndnotes(bookId, query, signal) {
      const cached = chaptersStore.get(bookId);
      if (signal?.aborted || !cached) return;
      return collectChapterEndnotes(cached.chapters, query);
    },
    async reloadTxtEncoding(bookId, encoding) {
      invalidateChapters(bookId);
      const request = Symbol();
      pendingTxtReloads.set(bookId, request);
      let source: TxtSource | undefined;
      try {
        source = await txtSource(bookId);
        if (pendingTxtReloads.get(bookId) !== request) throw new Error("已选择其他编码");
      } finally {
        if (pendingTxtReloads.get(bookId) === request) pendingTxtReloads.delete(bookId);
      }
      const books = lsGet<ShelfBook[]>("books", []);
      const book = books.find((item) => item.id === bookId);
      if (
        !source ||
        book?.origin !== "local" ||
        book.localFileReleased ||
        book.format !== "TXT" ||
        book.bindingStatus !== "ready" ||
        source.bytes.byteLength !== book.fileSizeBytes
      ) {
        throw new Error("找不到可用的原文件");
      }
      const chapters = decodeTxt(source.bytes, encoding, source.lengths);
      const allMarks = lsGet<ReaderHighlightMark[]>("marks", []);
      const refreshed = allMarks.map((m) => (m.bookId === bookId ? txtMark(m, chapters) : m));
      const marks = refreshed.filter((m) => m.bookId === bookId);
      const bookmarks = previewBookmarks(bookId).map((b) => txtBookmark(b, chapters));
      const updated = {
        ...book,
        txtEncoding: encoding,
        currentChapterTitle: chapters[book.currentChapterIndex]?.title ?? book.currentChapterTitle,
      };
      books[books.indexOf(book)] = updated;
      // Reuse the updated UTF-16 context on the next reload, including after a restart.
      if (marks.length) lsSetPairStrict("marks", refreshed, "books", books);
      else lsSetStrict("books", books);
      // Discard reads begun while this replacement was being decoded.
      invalidateChapters(bookId);
      cacheChapters(updated, chapters);
      return { chapters, marks, bookmarks };
    },
    async saveReadingProgress(params) {
      const now = new Date().toISOString();
      const books = lsGet<ShelfBook[]>("books", []).map((b) => {
        if (b.id !== params.bookId) return b;
        const completed = params.completedChapterKey
          ? b.completedChapterKeys.includes(params.completedChapterKey)
            ? b.completedChapterKeys
            : [...b.completedChapterKeys, params.completedChapterKey]
          : b.completedChapterKeys;
        const finished =
          b.isFinished || (b.totalChapters > 0 && completed.length >= b.totalChapters);
        return {
          ...b,
          currentChapterIndex: params.chapterIndex,
          currentLocator: {
            chapterIndex: params.chapterIndex,
            chapterKey: params.chapterKey,
            paragraphIndex: params.paragraphIndex ?? 0,
            offsetUtf16: params.offsetUtf16 ?? 0,
          },
          currentChapterTitle: params.chapterTitle,
          completedChapterKeys: completed,
          progressPercent: params.progressPercent,
          isFinished: finished,
          completedAt: b.isFinished ? (b.completedAt ?? null) : finished ? now : null,
          lastOpenedAt: now,
        };
      });
      lsSetStrict("books", books);

      const book = books.find((b) => b.id === params.bookId);
      const intervals = params.intervals ?? [];
      const totalAddedSec =
        intervals.length > 0
          ? intervals.reduce((sum, item) => sum + Math.max(0, item.creditedSeconds), 0)
          : Math.max(0, params.elapsedSeconds ?? 0);
      if (book && totalAddedSec > 0) recordPreviewTime(book, totalAddedSec, now);
      if (totalAddedSec > 0) {
        const localDate = (ms: number) => {
          const d = new Date(ms);
          return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
        };
        const days = lsGet<
          {
            date: string;
            minutes: number;
            seconds?: number;
            booksRead: string[];
            bookSeconds?: Record<string, number>;
          }[]
        >("stats_days", []);
        const bookTitle = book?.title ?? "";
        const slices =
          intervals.length > 0
            ? intervals.map((item) => ({ day: item.localDay, sec: item.creditedSeconds }))
            : [{ day: localDate(Date.now()), sec: totalAddedSec }];
        for (const slice of slices) {
          if (slice.sec <= 0) continue;
          const existing = days.find((d) => d.date === slice.day);
          if (existing) {
            const nextSec = (existing.seconds ?? existing.minutes * 60) + slice.sec;
            existing.seconds = nextSec;
            existing.minutes = Math.floor(nextSec / 60);
            if (bookTitle) {
              if (!existing.booksRead.includes(bookTitle)) existing.booksRead.push(bookTitle);
              existing.bookSeconds = {
                ...(existing.bookSeconds ?? {}),
                [bookTitle]: (existing.bookSeconds?.[bookTitle] ?? 0) + slice.sec,
              };
            }
          } else {
            days.push({
              date: slice.day,
              seconds: slice.sec,
              minutes: Math.floor(slice.sec / 60),
              booksRead: bookTitle ? [bookTitle] : [],
              ...(bookTitle ? { bookSeconds: { [bookTitle]: slice.sec } } : {}),
            });
          }
        }
        lsSetStrict("stats_days", days);
      }
      return book ?? null;
    },
    async searchFullText(query, bookId) {
      const q = query.trim().toLowerCase();
      if (!q) return [];
      const books = lsGet<ShelfBook[]>("books", []).filter((b) =>
        !bookId ? true : b.id === bookId,
      );
      const hits: SearchHit[] = [];
      for (const book of books) {
        const chapters = await loadChaptersMap(book.id);
        for (const ch of chapters) {
          for (const p of ch.paragraphs) {
            const idx = p.text.toLowerCase().indexOf(q);
            if (idx >= 0) {
              const start = Math.max(0, idx - 24);
              const end = Math.min(p.text.length, idx + q.length + 42);
              hits.push({
                bookId: book.id,
                bookTitle: book.title,
                chapterIndex: ch.index,
                chapterTitle: ch.title,
                paragraphIndex: p.index,
                snippet:
                  (start > 0 ? "…" : "") +
                  p.text.slice(start, end) +
                  (end < p.text.length ? "…" : ""),
                matchTerm: query.trim(),
              });
              if (hits.length >= 80) return hits;
            }
          }
        }
      }
      return hits;
    },
    async listMarks(bookId) {
      const all = lsGet<ReaderHighlightMark[]>("marks", []);
      const marks = bookId ? all.filter((m) => m.bookId === bookId) : all;
      // Derive the displayed range from the original quote on every reopen.
      // Switching back can therefore reattach a mark without rewriting notes.
      const ids = new Set(marks.map((m) => m.bookId));
      const views = new Map<string, readonly ReaderChapter[]>();
      for (const book of lsGet<ShelfBook[]>("books", [])) {
        if (book.txtEncoding && !book.localFileReleased && ids.has(book.id)) {
          views.set(book.id, await loadChaptersMap(book.id).catch(() => []));
        }
      }
      return marks.map((m) => {
        const chapters = m.bookId && views.get(m.bookId);
        const mark = chapters ? txtMark(m, chapters) : m;
        if (mark.customColor === undefined) return mark;
        try {
          return { ...mark, customColor: normalizeCustomMarkColor(mark.customColor) };
        } catch {
          // A malformed extension must not make the legacy annotation unreadable.
          const fallback = { ...mark };
          delete fallback.customColor;
          return fallback;
        }
      });
    },
    async upsertMark(input) {
      const now = new Date().toISOString();
      const all = lsGet<ReaderHighlightMark[]>("marks", []);
      const idx = all.findIndex(
        (m) => m.id === input.id && (m.partition ?? "personal") === (input.partition ?? "personal"),
      );
      const saved: ReaderHighlightMark = {
        ...input,
        ...(input.customColor !== undefined && {
          customColor: normalizeCustomMarkColor(input.customColor),
        }),
        createdAt: input.createdAt ?? (idx >= 0 ? all[idx]!.createdAt : now),
        updatedAt: now,
      };
      if (idx >= 0) {
        all[idx] = saved;
      } else {
        all.unshift(saved);
      }
      lsSetStrict("marks", all);
      return saved;
    },
    async deleteMark(markId, partition) {
      const marks = lsGet<ReaderHighlightMark[]>("marks", []);
      const remaining = marks.filter(
        (m) =>
          m.id !== markId || (partition !== undefined && (m.partition ?? "personal") !== partition),
      );
      if (marks.length - remaining.length > 1) throw new Error("无法确定要删除的笔记");
      lsSetStrict("marks", remaining);
    },
    async listBookmarks(bookId) {
      const bookmarks = previewBookmarks(bookId);
      if (
        !bookmarks.length ||
        !lsGet<ShelfBook[]>("books", []).some(
          (b) => b.id === bookId && b.txtEncoding && !b.localFileReleased,
        )
      ) {
        return bookmarks;
      }
      const chapters = await loadChaptersMap(bookId);
      return bookmarks.map((mark) => txtBookmark(mark, chapters));
    },
    async toggleBookmark(input) {
      const { bookId, chapterIndex, chapterKey, bookmarkId } = input;
      if (!Number.isSafeInteger(chapterIndex) || chapterIndex < 0)
        throw new Error("bookmark_invalid_chapter");
      const all = lsGet<ReaderBookmark[]>("bookmarks", []);
      const sameChapter = (b: ReaderBookmark) =>
        b.bookId === bookId && b.chapterIndex === chapterIndex && b.chapterKey === chapterKey;
      if (bookmarkId !== undefined) {
        if (!bookmarkId) return false;
        const index = all.findIndex((b) => b.bookId === bookId && b.id === bookmarkId);
        if (index < 0) return false;
        all.splice(index, 1);
        lsSetStrict("bookmarks", all);
        return false;
      }
      const paragraphIndex = bookmarkCoordinate(input.paragraphIndex);
      const offsetUtf16 = bookmarkCoordinate(input.startUtf16 ?? input.offsetUtf16 ?? 0);
      if (
        all.some(
          (b) =>
            sameChapter(b) &&
            (b.paragraphIndex ?? Number(/^rb:(\d+):/u.exec(b.id)?.[1] ?? 0)) === paragraphIndex,
        )
      )
        return true;
      const id = `rb:${paragraphIndex}:${offsetUtf16}:${uid("bm")}`;
      all.push({
        ...input,
        id,
        bookmarkId: id,
        paragraphIndex,
        offsetUtf16,
        startUtf16: offsetUtf16,
        createdAt: new Date().toISOString(),
      });
      lsSetStrict("bookmarks", all);
      return true;
    },
    async openSystemDictionary() {
      return false;
    },

    async getCachedSession() {
      return this.getSession();
    },
    async getSession() {
      return lsGet<UserSession | null>("session", null);
    },
    async loginNative(input) {
      throw new Error(`请先连接破晓服务器，再登录账号（${input.identifier}）`);
    },
    async registerNative() {
      throw new Error("请连接破晓服务器后使用邀请码完成原生注册");
    },
    async changePassword() {
      throw new Error("请先登录破晓账号");
    },
    async logout() {
      lsSet("session", null);
    },
    async listDevices() {
      return [];
    },
    async revokeDevice() {},
    async updateProfile() {
      throw new Error("请先登录破晓账号");
    },

    listCoReadingLobby: (async (options?: ListReadOptions) => {
      return options?.cacheOnly ? null : [];
    }) as ClientPort["listCoReadingLobby"],
    async enrollCoReadingBook() {
      throw new Error("请先登录破晓账号以加入共读");
    },
    async downloadCoReadingOffline() {},
    async pickCoReadingSubmitFile() {
      return null;
    },
    async submitCoReadingBook() {
      throw new Error("请先登录破晓账号以发起共读");
    },
    async withdrawCoReadingBook() {
      throw new Error("请先登录破晓账号以撤下共读书目");
    },
    async listCoReadingMatrix() {
      return [];
    },
    async listCoReadingBubbles() {
      return [];
    },
    async createCoReadingBubble() {
      throw new Error("请先登录破晓账号以发表同读批注");
    },
    async replyCoReadingBubble() {},
    async toggleBubbleLike() {},
    async listCoReadingEssays() {
      return [];
    },
    async saveCoReadingEssay() {
      throw new Error("请先登录破晓账号以保存书评");
    },

    async listCircleFeed(filter, _pages, sort = "recent") {
      const kinds = { coreading: "coreading_bubble", excerpt: "local_excerpt", list: "book_list" };
      const at = (entry: CircleFeedEntry) =>
        Date.parse(
          sort === "reply"
            ? (entry.lastReplyAt ?? entry.replies.at(-1)?.createdAt ?? entry.createdAt)
            : entry.createdAt,
        );
      const items = lsGet<CircleFeedEntry[]>("circle_local", [])
        .filter((entry) => filter === "all" || entry.kind === kinds[filter])
        .sort((a, b) => at(b) - at(a));
      return { items, hasMore: false, nextCursor: null };
    },
    async publishCircleExcerpt(submission) {
      const input = sharedExcerpt(submission);
      const entry: CircleFeedEntry = {
        id: uid("cex"),
        kind: "local_excerpt",
        visibility: "public",
        authorName: "我",
        authorAvatarUrl: null,
        createdAt: new Date().toISOString(),
        quoteText: input.quoteText,
        commentary: input.commentary,
        bookTitle: input.bookTitle,
        bookAuthor: input.bookAuthor,
        ...(input.progressPercent !== undefined ? { progressPercent: input.progressPercent } : {}),
        likeCount: 0,
        viewerLiked: false,
        replyCount: 0,
        replies: [],
      };
      const list = lsGet<CircleFeedEntry[]>("circle_local", []);
      lsSet("circle_local", [entry, ...list]);
      return entry;
    },
    async publishCircleBookList(input) {
      const entry: CircleFeedEntry = {
        id: uid("clist"),
        kind: "book_list",
        authorName: "我",
        authorAvatarUrl: null,
        createdAt: new Date().toISOString(),
        commentary: input.description,
        listTitle: input.title,
        listItems: input.items,
        likeCount: 0,
        viewerLiked: false,
        replyCount: 0,
        replies: [],
      };
      const list = lsGet<CircleFeedEntry[]>("circle_local", []);
      lsSet("circle_local", [entry, ...list]);
      return entry;
    },
    async toggleCircleLike(entryId) {
      const list = lsGet<CircleFeedEntry[]>("circle_local", []).map((item) =>
        item.id === entryId
          ? {
              ...item,
              viewerLiked: !item.viewerLiked,
              likeCount: item.likeCount + (item.viewerLiked ? -1 : 1),
            }
          : item,
      );
      lsSet("circle_local", list);
    },
    async replyCircleEntry(entryId, body) {
      const list = lsGet<CircleFeedEntry[]>("circle_local", []).map((item) =>
        item.id === entryId
          ? {
              ...item,
              replyCount: item.replyCount + 1,
              replies: [
                ...item.replies,
                { id: uid("rep"), authorName: "我", body, createdAt: new Date().toISOString() },
              ],
            }
          : item,
      );
      lsSet("circle_local", list);
    },

    listBulletins: (async (options?: ListReadOptions) => {
      return options?.cacheOnly ? null : [];
    }) as ClientPort["listBulletins"],
    listSalonPosts: (async (
      kind: SalonPostItem["kind"],
      month?: string,
      _pages?: number,
      sort: SalonSortOption = "recent",
      _cursor?: TimelineCursor | null,
      options?: ListReadOptions,
    ) => {
      const items = lsGet<SalonPostItem[]>("salon_outbox", [])
        .filter((p) => p.kind === kind && (!month || p.publishedMonth === month))
        .sort((a, b) => {
          const aAt = sort === "reply" ? (a.lastReplyAt ?? a.createdAt) : a.createdAt;
          const bAt = sort === "reply" ? (b.lastReplyAt ?? b.createdAt) : b.createdAt;
          return Date.parse(bAt) - Date.parse(aAt);
        });
      return options?.cacheOnly && items.length === 0
        ? null
        : { items, hasMore: false, nextCursor: null };
    }) as ClientPort["listSalonPosts"],
    async getSalonPostDetail(postId) {
      const post = lsGet<SalonPostItem[]>("salon_outbox", []).find((item) => item.id === postId);
      if (!post) throw new Error("讨论不存在");
      return post;
    },
    async publishSalonNote(input) {
      const post: SalonPostItem = {
        id: uid("snote"),
        kind: input.kind ?? "note",
        title: input.title,
        summary: input.body.slice(0, 120),
        body: input.body,
        sanitizedHtml: `<p>${input.body}</p>`,
        authorName: "我",
        authorAvatarUrl: null,
        categoryLabel: input.categoryLabel || "随笔",
        replyCount: 0,
        likeCount: 0,
        viewerLiked: false,
        pendingSync: true,
        createdAt: new Date().toISOString(),
        publishedMonth: new Date().toISOString().slice(0, 7),
        replies: [],
      };
      lsSet("salon_outbox", [post, ...lsGet<SalonPostItem[]>("salon_outbox", [])]);
      return post;
    },
    async replySalonPost(postId, body, parentReplyId) {
      const lastReplyAt = new Date().toISOString();
      const list = lsGet<SalonPostItem[]>("salon_outbox", []).map((item) =>
        item.id === postId
          ? {
              ...item,
              replyCount: item.replyCount + 1,
              lastReplyAt,
              replies: [
                ...item.replies,
                {
                  id: uid("sreply"),
                  parentRef: parentReplyId ?? null,
                  authorName: "Member",
                  authorAvatarUrl: null,
                  body,
                  createdAt: new Date().toISOString(),
                },
              ],
            }
          : item,
      );
      lsSet("salon_outbox", list);
    },
    async listLibraryEditions() {
      return [];
    },
    listLibraryWorks: (async (
      _editionSlug?: string,
      _query?: string,
      options?: ListReadOptions,
    ) => {
      return options?.cacheOnly ? null : [];
    }) as ClientPort["listLibraryWorks"],
    async loadLibraryWork() {
      return null;
    },
    async toggleSalonLike(postId) {
      const list = lsGet<SalonPostItem[]>("salon_outbox", []).map((item) =>
        item.id === postId
          ? {
              ...item,
              viewerLiked: !item.viewerLiked,
              likeCount: item.likeCount + (item.viewerLiked ? -1 : 1),
            }
          : item,
      );
      lsSet("salon_outbox", list);
    },
    async getAskboxPage(): Promise<BoxPage> {
      return {
        viewer: null,
        work: null,
        person: null,
        event: null,
        search: null,
        peopleDirectory: [],
        penDirectory: [],
        workCatalog: { events: [], standaloneCount: 0 },
        groups: [],
        more: false,
        missing: false,
      };
    },
    async listAskboxWorks() {
      return [];
    },
    async runAskboxAction() {
      throw new Error("请在 PowlShaw 客户端中操作提问箱");
    },

    async listInbox() {
      return [];
    },
    async markAllInboxRead() {},
    async getReadingStats() {
      const books = lsGet<ShelfBook[]>("books", []);
      const marks = lsGet<ReaderHighlightMark[]>("marks", []);
      const days = lsGet<{ date: string; minutes: number; booksRead: string[] }[]>(
        "stats_days",
        [],
      );
      const monthPrefix = new Date().toISOString().slice(0, 7);
      return {
        totalMinutes: days.reduce((s, d) => s + d.minutes, 0),
        monthActiveDays: days.filter((d) => d.date.startsWith(monthPrefix) && d.minutes > 0).length,
        finishedCount: books.filter((b) => b.isFinished).length,
        notesCount: marks.length,
        days,
      };
    },
    async updateByosPolicy({ autoSyncOnLaunch: launch, restoreBookId, ...next }) {
      policy = { ...policy, ...next };
      if (restoreBookId)
        policy = {
          ...policy,
          excludedBookIds: policy.excludedBookIds.filter((id) => id !== restoreBookId),
        };
      autoSyncOnLaunch = launch ?? autoSyncOnLaunch;
      return previewByosStatus();
    },
    async listByosContent() {
      return previewInventory();
    },
    async deleteByosCloudBook(bookId) {
      policy = { ...policy, excludedBookIds: [...new Set([...policy.excludedBookIds, bookId])] };
      return previewInventory();
    },
    getByosStatus: previewByosStatus,
    getByosSyncState: async () => ({ syncing: false, progress: null }),
    getByosNetworkPrefs: async () =>
      normalizeByosNetworkPrefs(lsGet<ByosNetworkPrefs | null>("byos_network_prefs", null)),
    async saveByosNetworkPrefs(prefs) {
      const normalized = normalizeByosNetworkPrefs(prefs, "write");
      lsSetStrict("byos_network_prefs", normalized);
      return normalized;
    },
    byosGdriveStartAuth: nativeOnly,
    startGoogleDriveAuth: nativeOnly,
    startOneDriveAuth: nativeOnly,
    finishOneDriveAuth: nativeOnly,
    cancelOneDriveAuth: nativeOnly,
    detectByosLocalProxies: async () => ({
      proxies: [],
      systemNetwork: {
        networkType: networkType(),
        metered: false,
        vpnActive: false,
        httpProxy: null,
        httpsProxy: null,
        socksProxy: null,
        pacUrl: null,
        bypassList: [],
        source: "browser",
      },
      effectiveSystemProxy: null,
    }),
    byosNetworkChanged: nativeOnly,
    diagnoseByosNetwork: nativeOnly,
    getByosCloudQuota: nativeOnly,
    clearByosHistory: nativeOnly,
    async byosGdriveCancelAuth() {},
    async byosGdriveTakePendingCallback() {
      return { url: null };
    },
    finishGoogleDriveAuth: nativeOnly,
    async takePendingOAuthUrl() {
      return null;
    },
    configureByos: nativeOnly,
    triggerByosSync: previewByosStatus,
    async cancelByosSync() {
      return { cancelled: false, state: "already_finished" };
    },
    async syncByosBook() {
      return { status: await previewByosStatus(), inventory: previewInventory() };
    },
    async batchUpdateByosBooks() {
      return previewInventory();
    },
    async auditByosCloud() {
      return previewAudit();
    },
    async pruneByosOrphans() {
      return {
        report: { removedChunks: 0, removedMarkers: 0, freedEstimatedBytes: 0, skippedActive: 0 },
        audit: previewAudit(),
      };
    },
    async listByosHistory() {
      return { entries: [], lastAudit: null };
    },
    listByosAttempts: async () => ({ entries: [] }),
    getByosExtensionPolicy: async () => null,
    resolveAllByosConflicts: previewByosStatus,
    onByosSyncProgress: () => () => undefined,
    async testByosConnection() {
      return { ok: false, message: "请在客户端中测试云盘连接", latencyMs: 0 };
    },
    resolveByosConflict: nativeOnly,
    disconnectByos: nativeOnly,
    importLocalBackup: nativeOnly,
    backupPreviewLocal: nativeOnly,
    async exportNotes(markdown) {
      const filename = `powlshaw-notes-${new Date().toISOString().slice(0, 10)}.md`;
      const url = URL.createObjectURL(
        new Blob([markdown], { type: "text/markdown;charset=utf-8" }),
      );
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 30000);
      return { status: "saved", filename };
    },
    async exportNotesMarkdown(markdown) {
      return this.exportNotes(markdown);
    },
    exportLocalBackup: nativeOnly,
    async getStorageUsage() {
      const books = lsGet<ShelfBook[]>("books", []);
      const localBooksBytes = books
        .filter((b) => b.origin === "local" && !b.localFileReleased)
        .reduce((s, b) => s + b.fileSizeBytes, 0);
      return {
        localBooksBytes,
        coReadingCacheBytes: 0,
        coverThumbnailsBytes: 0,
        ftsIndexBytes: 0,
      };
    },
    async clearCache() {
      return this.getStorageUsage();
    },
    async getAppLockConfig() {
      const raw = window.localStorage.getItem(LS_PREFIX + "applock");
      const stored = readPreviewPin();
      if (raw === null && stored === null)
        return {
          enabled: false,
          hasPin: false,
          biometricSupported: false,
          biometricEnabled: false,
          idleLockSeconds: 300,
          privacyMaskOnBackground: false,
          hideTitleInShortcuts: false,
        };
      const config = raw === null ? null : JSON.parse(raw);
      if (!config || config.hasPin !== (stored !== null)) throw new Error("applock_unavailable");
      return { ...validateLockConfig(config), biometricSupported: false, biometricEnabled: false };
    },
    async saveAppLockConfig(config, newPin) {
      const next = {
        ...config,
        hasPin: newPin ? true : config.hasPin,
        biometricSupported: false,
        biometricEnabled: false,
      };
      validateLockConfig(next);
      if (!newPin && next.hasPin !== (readPreviewPin() !== null))
        throw new Error("applock_unavailable");
      if (newPin) {
        if (!/^[0-9]{4,32}$/u.test(newPin)) throw new Error("applock_invalid_pin");
        const pin = await previewPin(newPin);
        lsSetPairStrict("applock_pin_hash", pin, "applock", next);
      } else {
        lsSetStrict("applock", next);
      }
      return next;
    },
    async setAppLockState(state) {
      const config = await this.getAppLockConfig();
      if (state === "hidden") hiddenAt ??= Date.now();
      const elapsed = hiddenAt === null ? 0 : Date.now() - hiddenAt;
      if (state === "visible") hiddenAt = null;
      return (
        config.enabled &&
        (state === "idle" ||
          (config.idleLockSeconds > 0 && elapsed >= config.idleLockSeconds * 1000))
      );
    },
    async verifyAppLockPin(pin) {
      if (!/^[0-9]{4,32}$/.test(pin)) return false;
      const stored = readPreviewPin();
      if (!stored) throw new Error("applock_unavailable");
      if (stored.startsWith("pbkdf2-v1:")) {
        const salt = stored.split(":")[1];
        return !!salt && stored === (await previewPin(pin, salt));
      }
      // Retire legacy reversible preview records only after a successful unlock.
      if (stored !== String(pin.length) + ":" + btoa(pin)) return false;
      if (globalThis.crypto?.subtle) {
        try {
          const upgraded = await previewPin(pin);
          if (lsGet("applock_pin_hash", "") === stored) lsSetStrict("applock_pin_hash", upgraded);
        } catch {
          /* Keep the last usable record on a storage failure. */
        }
      }
      return true;
    },
    async getAppUpdatePrefs() {
      return previewUpdatePrefs();
    },
    async saveAppUpdatePrefs(prefs) {
      const next = previewUpdatePrefs(prefs);
      lsSet("app_update_prefs", next);
      return next;
    },
    async downloadAppUpdate({ version, fileName }) {
      return {
        downloaded: false,
        version,
        fileName,
        savedPath: "",
        byteSize: 0,
        sha256: "",
        sha256Verified: false,
      };
    },
    async cancelAppUpdateDownload() {
      return { cancelled: false };
    },
    async installAppUpdate() {
      return { launched: false };
    },
    onAppUpdateProgress: () => () => undefined,
    async setAppForegroundState() {},
    async checkForAppUpdate(fresh = false) {
      if (isStaticLoopbackPreview()) return emptyAppUpdateInfo();
      try {
        const query = new URLSearchParams({ platform: browserPlatform() });
        if (fresh) query.set("fresh", "1");
        const response = await fetch(`/api/app/version?${query.toString()}`, {
          cache: fresh ? "no-store" : "default",
        });
        if (!response.ok) return emptyAppUpdateInfo();
        const payload = (await response.json()) as Record<string, unknown>;
        const latestVersion = payload.latestVersion;
        if (typeof latestVersion !== "string" || payload.unavailable === true)
          return emptyAppUpdateInfo();
        const status = releaseStatus(CURRENT_APP_VERSION, latestVersion);
        if (
          status === "unavailable" ||
          payload.status === "unavailable" ||
          (payload.source !== undefined &&
            payload.source !== "github" &&
            payload.source !== "atom") ||
          (payload.tagName !== undefined && payload.tagName !== `app-v${latestVersion}`)
        )
          return emptyAppUpdateInfo();
        const platform = browserPlatform();
        const candidate =
          platform === "android"
            ? (payload.directAndroidApkUrl ?? payload.androidApkUrl)
            : platform === "ios"
              ? (payload.directIosIpaUrl ?? payload.iosIpaUrl)
              : null;
        return {
          currentVersion: CURRENT_APP_VERSION,
          latestVersion,
          platform,
          canInAppDownload: false,
          canDirectInstall: false,
          status,
          hasUpdate: status === "available",
          tagName: typeof payload.tagName === "string" ? payload.tagName : `app-v${latestVersion}`,
          title: typeof payload.title === "string" ? payload.title : "PowlShaw",
          notesSummary: Array.isArray(payload.notesSummary)
            ? payload.notesSummary.filter((value): value is string => typeof value === "string")
            : [],
          publishedAt: typeof payload.publishedAt === "string" ? payload.publishedAt : null,
          downloadUrl: typeof candidate === "string" ? candidate : null,
          releaseUrl:
            typeof payload.releaseUrl === "string"
              ? payload.releaseUrl
              : emptyAppUpdateInfo().releaseUrl,
        };
      } catch {
        return emptyAppUpdateInfo();
      }
    },
    async openExternalUrl(url) {
      if (!isAllowedExternalUrl(url)) throw new Error("链接地址不受支持");
      window.open(url, "_blank", "noopener,noreferrer");
    },
  };
}

function validateImportFile(file: File) {
  if (!file.size) throw new Error("import_empty_file");
  if (file.size > 512 * 1024 * 1024) throw new Error("import_file_too_large");
  // Keep extensionless names intact for native content detection.
  if (
    /^.+\.[^.]+$/.test(file.name) &&
    !/\.(epub|txt|md|markdown|cbz|zip|mobi|azw3)$/i.test(file.name)
  )
    throw new Error("import_unsupported_format");
}

export interface ImportFailureReport {
  readonly importedCount: number;
  readonly failures: readonly { name: string; reason: string }[];
  readonly cancelled?: boolean;
}

// The shelf callback returns void. Report failures separately so its normal
// success path can refresh the shelf with every book that actually committed.
const importListeners = new Set<(report: ImportFailureReport) => void>();
export function onImportFailures(listener: (report: ImportFailureReport) => void) {
  importListeners.add(listener);
  return () => {
    importListeners.delete(listener);
  };
}

type NativeImport =
  | readonly ShelfBook[]
  | {
      readonly books: readonly ShelfBook[];
      readonly failures?: ImportFailureReport["failures"];
      readonly cancelled?: boolean;
    };

function unpackImport(result: NativeImport): readonly ShelfBook[] {
  if (!("books" in result)) return result;
  const failures = result.failures ?? [];
  if (!failures.length && result.cancelled !== true) return result.books;
  const report: ImportFailureReport = {
    importedCount: result.books.length,
    failures,
    ...(typeof result.cancelled === "boolean" && { cancelled: result.cancelled }),
  };
  for (const listener of importListeners) listener(report);
  return result.books;
}

type DropImporter = (
  file: File,
  position: number,
  signal: AbortSignal,
) => AsyncIterable<NativeImport>;

function createDropImports() {
  const active = new Map<AbortController, LibraryOpProgress>();
  const listeners = new Set<(progress: LibraryOpProgress) => void>();

  function subscribe(listener: (progress: LibraryOpProgress) => void) {
    const receive = (progress: LibraryOpProgress) => listener(progress);
    listeners.add(receive);
    return () => {
      listeners.delete(receive);
    };
  }

  function getState() {
    return Array.from(active.values()).at(-1) ?? null;
  }

  function cancel() {
    for (const [controller, op] of active) {
      active.set(controller, { ...op, cancellable: false });
      controller.abort();
    }
    return active.size > 0;
  }

  async function importIndividually(
    files: readonly File[],
    importFile: DropImporter,
    units: (file: File) => number = () => 1,
  ): Promise<readonly ShelfBook[]> {
    const controller = new AbortController();
    const { signal } = controller;
    const opId = uid("drop");
    const imported: ShelfBook[] = [];
    const seen = new Set<string>();
    const failures: { name: string; reason: string }[] = [];
    // Preview counts files. Native drops count transfers so large files advance per chunk.
    const total = files.reduce((sum, file) => sum + units(file), 0);
    let completed = 0;

    function progress(phase: "importing" | "done" | "cancelled", file?: File) {
      const event: LibraryOpProgress = {
        opId,
        kind: "import",
        phase,
        completed,
        total,
        importedCount: imported.length,
        failedCount: failures.length,
        cancellable: phase === "importing",
        ...(file && { currentTitle: file.name }),
      };
      if (phase === "importing") active.set(controller, event);
      for (const listener of listeners) listener(event);
    }

    try {
      for (const file of files) {
        if (signal.aborted) break;
        progress("importing", file);
        if (completed && !signal.aborted) await new Promise((resolve) => setTimeout(resolve, 0));
        if (signal.aborted) break;
        const end = completed + units(file);
        const before = imported.length;
        const failedBefore = failures.length;
        let duplicate = false;
        try {
          validateImportFile(file);
          for await (const result of importFile(file, before, signal)) {
            // An in-flight transfer may commit even after the user has cancelled.
            const books = "books" in result ? result.books : result;
            for (const book of books) {
              if (seen.has(book.id)) {
                duplicate = true;
                continue;
              }
              seen.add(book.id);
              imported.push(book);
            }
            if ("books" in result) {
              if (result.failures) failures.push(...result.failures);
              if (result.cancelled === true) controller.abort();
            }
            if (!signal.aborted || books.length) completed++;
            if (signal.aborted || failures.length > failedBefore) break;
            if (completed < end) progress("importing", file);
          }
          if (!signal.aborted && before === imported.length && failedBefore === failures.length)
            throw new Error(duplicate ? "import_duplicate" : "import_no_book");
        } catch (error) {
          if (!signal.aborted) {
            failures.push({
              name: file.name,
              reason: error instanceof Error ? error.message : String(error),
            });
          }
        }
        if (!signal.aborted) completed = end;
      }
    } finally {
      active.delete(controller);
      progress(signal.aborted ? "cancelled" : "done");
    }
    unpackImport({ books: imported, failures, ...(signal.aborted && { cancelled: true }) });
    if (!signal.aborted && failures.length && !imported.length)
      throw new Error("未能导入书籍，请检查文件后重试。");
    return imported;
  }

  return { subscribe, getState, cancel, importIndividually };
}

async function blobBase64(blob: Blob, signal?: AbortSignal): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  signal?.throwIfAborted();
  const chunks: string[] = [];
  // Complete triples keep padding at the payload end. Limit spread arguments
  // separately from the amount of work performed in one event-loop task.
  const slice = 3 * 8192;
  for (let start = 0; start < bytes.length; start += slice) {
    if (start && start % (8 * slice) === 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      signal?.throwIfAborted();
    }
    chunks.push(btoa(String.fromCharCode(...bytes.subarray(start, start + slice))));
  }
  return chunks.join("");
}

function importNativeFont(filename: string, base64Font: string): Promise<CustomReadingFont> {
  return tauriInvoke("fonts_import_custom", { filename, base64Font });
}

async function importNativeFontFile(file: File): Promise<CustomReadingFont> {
  const { name: filename, size: total } = file;
  validateFontFile(filename, total);
  if (total <= 4 * 1024 * 1024) {
    return importNativeFont(filename, await blobBase64(file));
  }
  const transferId = crypto.randomUUID();
  const chunk = 2 * 1024 * 1024;
  for (let offset = 0; offset < total; offset += chunk) {
    const end = Math.min(offset + chunk, total);
    const font = await tauriInvoke<CustomReadingFont | null>("fonts_import_chunk", {
      filename,
      transferId,
      offset,
      total,
      base64: await blobBase64(file.slice(offset, end)),
    });
    if (font && end === total) return font;
  }
  throw new Error("字体导入未完成，请重试");
}

// Older native list responses wrap the notice and use epoch milliseconds.
type NativeListCacheEvent =
  | ListCacheEvent
  | {
      command: string;
      _cache: (Omit<ListCacheNotice, "cachedAt"> & { cachedAt?: number | string }) | null;
    };

function subscribeListCache(listener: (ev: ListCacheEvent) => void) {
  let active = true;
  const subscription = loadTauriEvent()
    .then(({ listen }) =>
      listen<NativeListCacheEvent>("ps-list-cache", ({ payload }) => {
        if (!active) return;
        if ("kind" in payload) return listener(payload);
        if (!payload._cache) return;
        const { cachedAt, ...notice } = payload._cache;
        const time = typeof cachedAt === "number" ? new Date(cachedAt).toISOString() : cachedAt;
        listener({
          kind: payload.command,
          ...notice,
          ...(time !== undefined && { cachedAt: time }),
        });
      }),
    )
    .catch(() => undefined);
  return () => {
    if (!active) return;
    active = false;
    void subscription.then((unlisten) => unlisten?.());
  };
}

function isCacheMiss(value: unknown): boolean {
  const record = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  return [
    record.code,
    record.errorCode,
    record.status,
    record.reason,
    record.error,
    record.message,
    value instanceof Error ? value.message : value,
  ]
    .filter((item) => typeof item === "string")
    .some((item) => /(?:^|[_ -])cache[_ -]?miss(?:$|[_ -])/i.test(String(item)));
}

async function readCacheAware<T>(
  command: string,
  args: Record<string, unknown> | undefined,
  options?: ListReadOptions,
): Promise<T | null> {
  try {
    const value = await tauriInvoke<T>(command, args);
    return options?.cacheOnly === true && isCacheMiss(value) ? null : value;
  } catch (error) {
    if (options?.cacheOnly === true && isCacheMiss(error)) return null;
    throw error;
  }
}

let tauriEventModule: Promise<typeof import("@tauri-apps/api/event")> | null = null;
function loadTauriEvent() {
  if (tauriEventModule) return tauriEventModule;
  const request = import("@tauri-apps/api/event").catch((error) => {
    if (tauriEventModule === request) tauriEventModule = null;
    throw error;
  });
  tauriEventModule = request;
  return request;
}

function subscribeProgress<T>(
  listener: (progress: T) => void,
  register: (
    listen: typeof import("@tauri-apps/api/event").listen,
    receive: (event: { payload: T }) => void,
  ) => Promise<() => void>,
) {
  let active = true;
  const subscription = loadTauriEvent()
    .then(({ listen }) =>
      register(listen, ({ payload }) => {
        if (active) listener(payload);
      }),
    )
    .catch(() => undefined);
  return () => {
    if (!active) return;
    active = false;
    void subscription.then((unlisten) => unlisten?.());
  };
}

function importDroppedFiles(input: readonly File[], drops: ReturnType<typeof createDropImports>) {
  const chunk = 3 * 1024 * 1024;
  return drops.importIndividually(
    input,
    async function* (file, _position, signal) {
      const transferId = crypto.randomUUID();
      for (let offset = 0; offset < file.size && !signal.aborted; offset += chunk) {
        if (offset > 0) await new Promise((resolve) => setTimeout(resolve, 0));
        if (signal.aborted) return;
        const base64 = await blobBase64(file.slice(offset, offset + chunk), signal);
        if (signal.aborted) return;
        const files = [{ filename: file.name, transferId, offset, total: file.size, base64 }];
        yield await tauriInvoke<NativeImport>("library_import_bytes", { files });
      }
    },
    (file) => Math.max(1, Math.ceil(file.size / chunk)),
  );
}

function isProgressCount(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

const libraryPhases = {
  scan: "scanning",
  import: "importing",
  remove: "removing",
} satisfies Record<LibraryOpProgress["kind"], LibraryOpProgress["phase"]>;

function normalizeLibraryOpState(op: LibraryOpProgress | null): LibraryOpProgress | null {
  if (
    !op ||
    typeof op.kind !== "string" ||
    !Object.hasOwn(libraryPhases, op.kind) ||
    (op.phase !== libraryPhases[op.kind] && op.phase !== "done" && op.phase !== "cancelled") ||
    !isProgressCount(op.completed) ||
    !isProgressCount(op.total) ||
    (op.importedCount !== undefined && !isProgressCount(op.importedCount)) ||
    (op.failedCount !== undefined && !isProgressCount(op.failedCount)) ||
    (op.opId !== undefined && typeof op.opId !== "string") ||
    (op.currentTitle !== undefined && typeof op.currentTitle !== "string") ||
    (op.cancellable !== undefined && typeof op.cancellable !== "boolean")
  )
    return null;
  return op;
}

function normalizeByosSyncState(state: ByosActiveSyncState | null): ByosActiveSyncState {
  const idle = { syncing: false, progress: null };
  if (!state || typeof state.syncing !== "boolean") return idle;
  const { progress } = state;
  if (progress === null) return state;
  if (
    !progress ||
    !BYOS_SYNC_PHASES.includes(progress.phase) ||
    !isProgressCount(progress.completedItems) ||
    !isProgressCount(progress.totalItems) ||
    !isProgressCount(progress.completedBytes) ||
    !isProgressCount(progress.totalBytes) ||
    !Number.isFinite(progress.bytesPerSec) ||
    progress.bytesPerSec < 0 ||
    typeof progress.message !== "string" ||
    (progress.bookId != null && typeof progress.bookId !== "string") ||
    (progress.bookTitle != null && typeof progress.bookTitle !== "string")
  )
    return idle;
  return state;
}

function createTauriClientAdapter(): ClientPort {
  const drops = createDropImports();
  const fallback = createZeroDemoWebAdapter(drops);
  const byosGdriveStartAuth = (options?: DriveChoices): Promise<ByosGdriveAuthStart> =>
    tauriInvoke(
      "byos_gdrive_start_auth",
      options && {
        syncBookFiles: options.syncBookFiles,
        autoSyncOnLaunch: options.autoSyncOnLaunch,
      },
    );
  const windows = readerWindowBindings();
  const loadBookWindow = async (
    bookId: string,
    request: ReaderWindowRequest,
  ): Promise<ReaderChapterWindow> =>
    windows.bind(
      bookId,
      await tauriInvoke<ReaderChapterWindow>("reader_load_window", { bookId, request }),
    );
  const releaseBookWindow = (bookId: string, windowId: string): Promise<void> => {
    windows.release(bookId, windowId);
    return tauriInvoke("reader_release_window", { bookId, windowId });
  };
  const importLocalBackup = mutation(
    async (request: LocalBackupRequest): Promise<LocalBackupImportResult> => {
      const result = await tauriInvoke("backup_import_local", { request });
      return result as LocalBackupImportResult;
    },
  );
  const backupPreviewLocal = async (): Promise<
    BackupPreview | { restored: false; cancelled: true }
  > => {
    const result = await importLocalBackup({ action: "preview" });
    return result as BackupPreview | { restored: false; cancelled: true };
  };
  const exportNotes = async (markdown: string): Promise<NotesExportResult> => {
    const result = await tauriInvoke("notes_export_markdown", { markdown });
    return normalizeNotesExport(result);
  };
  const exportLocalBackup = async (includeOriginals: boolean): Promise<LocalBackupExportResult> => {
    const result = await tauriInvoke("backup_export_local", { includeOriginals });
    return normalizeLocalBackupExport(result);
  };
  const byosGdriveTakePendingCallback = (): Promise<PendingDriveCallback> =>
    tauriInvoke("byos_gdrive_take_pending_callback");
  let account: string | null = null;
  let authRevision = 0;
  let sessionRequest: Promise<UserSession | null> | null = null;
  let sessionMutation: Promise<void> = Promise.resolve();
  const retries = new Map<string, string>();
  const pendingWrites = new Map<string, Promise<unknown>>();
  const typographyWrites = new Map<string, Promise<BookTypographyOverride | null>>();
  const reads = new Map<string, Promise<unknown>>();
  let readEpoch = 0;

  // A read started before or during a mutation must not serve a later caller.
  function mutation<A extends unknown[], T>(write: (...args: A) => Promise<T>) {
    return async (...args: A): Promise<T> => {
      readEpoch++;
      try {
        return await write(...args);
      } finally {
        readEpoch++;
      }
    };
  }

  function shareRead<T>(key: readonly [keyof ClientPort, ...unknown[]], read: () => Promise<T>) {
    const id = JSON.stringify([authRevision, account, readEpoch, ...key]);
    const pending = reads.get(id);
    if (pending) return pending as Promise<T>;
    const request = read().finally(() => {
      if (reads.get(id) === request) reads.delete(id);
    });
    reads.set(id, request);
    return request;
  }

  function readCustomFonts(preferredIds?: readonly string[]) {
    return tauriInvoke<CustomReadingFont[]>("fonts_list_custom", {
      ...(preferredIds !== undefined && { preferredIds }),
    });
  }

  function listCustomFonts(preferredIds?: readonly string[]) {
    // Omission is a legacy read. Even an empty ordered list opts into alias resolution.
    const hints = preferredIds?.slice();
    return shareRead(["listCustomFonts", hints], async () => {
      try {
        return await readCustomFonts(hints);
      } catch (error) {
        const detail = errorRecord(error);
        const code = detail.code ?? detail.message ?? error;
        if (hints === undefined || code !== "invalid_input") throw error;
        return readCustomFonts();
      }
    });
  }

  const importCustomFontFile = mutation(importNativeFontFile);

  let libraryRevision = 0;
  let librarySubscribers = 0;
  let nativeLibraryOp: LibraryOpProgress | null = null;
  function getLibraryOpState() {
    const revision = libraryRevision;
    const epoch = readEpoch;
    return shareRead(["getLibraryOpState", revision], async () => {
      const snapshot = await tauriInvoke<LibraryOpProgress | null>("library_get_op_state")
        .then(normalizeLibraryOpState)
        .catch(() => nativeLibraryOp);
      // A live event (including completion) outranks a snapshot already in flight.
      const native = revision === libraryRevision ? snapshot : nativeLibraryOp;
      const running = native && native.phase === libraryPhases[native.kind] ? native : null;
      if (librarySubscribers && revision === libraryRevision && epoch === readEpoch)
        nativeLibraryOp = running;
      const local = drops.getState();
      return running ?? local ?? native;
    });
  }

  // Native commands run on a blocking pool. Keep edits (including resets)
  // in input order even when the previous write hasn't finished yet.
  const patchBookTypography: ClientPort["patchBookTypography"] = async (bookId, patch) => {
    const owner = account;
    const write = (): Promise<BookTypographyOverride | null> => {
      if (owner !== account) throw new Error("账号已切换");
      if (patch?.typographyV2)
        patch = { ...patch, typographyV2: typographyOverrideSchema.parse(patch.typographyV2) };
      return tauriInvoke("prefs_patch_book_typography", { bookId, patch });
    };
    const previous = typographyWrites.get(bookId);
    const pending = previous ? previous.then(write, write) : write();
    typographyWrites.set(bookId, pending);
    try {
      return await pending;
    } finally {
      if (typographyWrites.get(bookId) === pending) typographyWrites.delete(bookId);
    }
  };

  function rememberAccount(session: UserSession | null) {
    account = session?.authenticated
      ? JSON.stringify([session.accountScope, session.userId])
      : null;
  }

  function queueSessionMutation<T extends UserSession | void>(
    operation: () => Promise<T>,
  ): Promise<T> {
    const revision = ++authRevision;
    sessionRequest = null;
    account = null;
    const pending = sessionMutation.then(operation);
    sessionMutation = pending.then(
      (session) => {
        readEpoch++;
        if (revision === authRevision && session) rememberAccount(session);
      },
      () => {
        readEpoch++;
      },
    );
    return pending;
  }

  async function readCurrentSession(): Promise<UserSession | null> {
    const revision = authRevision;
    const checkCurrent = () => {
      if (revision !== authRevision)
        throw normalizeAuthError("session_superseded", "auth_get_session");
    };
    await sessionMutation;
    checkCurrent();
    let session: UserSession | null;
    try {
      session = await tauriInvoke("auth_get_session");
    } catch (error) {
      checkCurrent();
      throw error;
    }
    checkCurrent();
    rememberAccount(session);
    return session;
  }

  function readSession(): Promise<UserSession | null> {
    if (sessionRequest) return sessionRequest;
    const request = readCurrentSession().finally(() => {
      if (sessionRequest === request) sessionRequest = null;
    });
    sessionRequest = request;
    return request;
  }

  async function submit<T>(command: string, args: Record<string, unknown>): Promise<T> {
    if (!account) await readSession();
    const owner = account;
    if (!owner) throw new Error("请先登录破晓账号");
    const payload = JSON.stringify([owner, command, args], (_, value: unknown) =>
      value && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
        : value,
    );
    // Register synchronously, before hashing. Two simultaneous clicks must
    // share one request even when the first native response is immediate.
    const pending = pendingWrites.get(payload);
    if (pending) return pending as Promise<T>;
    const write = invokeSubmission<T>(owner, command, args, payload);
    pendingWrites.set(payload, write);
    try {
      return await write;
    } finally {
      pendingWrites.delete(payload);
    }
  }

  // Keep only a digest and a UUID on disk. A failed POST or follow-up read can
  // be retried after a restart without storing the submitted text or account.
  async function invokeSubmission<T>(
    owner: string,
    command: string,
    args: Record<string, unknown>,
    payload: string,
  ): Promise<T> {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(payload));
    if (owner !== account) throw new Error("账号已切换，请重新提交。");
    const key =
      "submission_" +
      Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
    const operationId = retries.get(key) ?? lsGet<string | null>(key, null) ?? crypto.randomUUID();
    retries.set(key, operationId);
    lsSet(key, operationId);
    const result = await tauriInvoke<T>(command, { ...args, operationId });
    retries.delete(key);
    try {
      window.localStorage.removeItem(LS_PREFIX + key);
    } catch {
      // Storage can be unavailable. The native write already succeeded.
    }
    return result;
  }

  type NativeTypography = ReaderTypographyPrefs & { readingHabits?: ReadingHabits | null };
  const readTypography = () =>
    shareRead(["getTypographyPrefs"], () => tauriInvoke<NativeTypography>("prefs_get_typography"));
  const saveTypography = <T>(
    prefs:
      ReaderTypographyPrefs | { readingHabits: { idlePauseMinutes: number; migrate: boolean } },
  ) => tauriInvoke<T>("prefs_save_typography", { prefs });
  let timerPatchSupported = false;
  const readingHabits: ReadingHabitsPort = {
    async read() {
      const { readingHabits: habits } = await readTypography();
      timerPatchSupported = habits != null;
      if (habits === null) throw new Error("reading_habits_unavailable");
      return habits ?? null;
    },
    async save(idlePauseMinutes, migrate) {
      // An older shell would treat the patch as a full typography replacement.
      if (!timerPatchSupported) throw new Error("reading_habits_unavailable");
      return saveTypography<ReadingHabits>({ readingHabits: { idlePauseMinutes, migrate } });
    },
  };
  const refreshTimer = () => refreshReadingHabits(readingHabits).catch(() => undefined);

  return {
    ...fallback,
    readingHabits,
    async setSelectionMenuSuppressed(enabled, report) {
      const status = await tauriInvoke<SelectionMenuStatus | null>("selection_menu_set", {
        enabled,
      });
      if (status) report?.(status);
    },
    savePng: (filename, base64Png, bookKey, scopeKey) =>
      tauriInvoke("media_save_png", {
        filename,
        base64Png,
        ...(bookKey ? { bookKey } : {}),
        ...(scopeKey ? { scopeKey } : {}),
      }),
    sharePng: (filename, base64Png, bookKey, scopeKey) =>
      tauriInvoke("media_share_png", {
        filename,
        base64Png,
        ...(bookKey ? { bookKey } : {}),
        ...(scopeKey ? { scopeKey } : {}),
      }),
    copyPng: (filename, base64Png, bookKey, scopeKey) =>
      tauriInvoke("media_copy_png", {
        filename,
        base64Png,
        ...(bookKey ? { bookKey } : {}),
        ...(scopeKey ? { scopeKey } : {}),
      }),
    clearShareCacheForBook: (bookKey, scopeKey) =>
      tauriInvoke<void>("media_clear_share_cache", { bookKey, ...(scopeKey ? { scopeKey } : {}) }),
    listSystemFonts: () =>
      shareRead(["listSystemFonts"], async () => {
        // OpenType widths arrive as percentages. The browser font API and
        // LocalFace both consume CSS strings, including for variable fonts.
        const faces =
          await tauriInvoke<
            Array<Omit<LocalFace, "stretch"> & { stretch?: number | string; familyGroup?: string }>
          >("fonts_list_system");
        return faces.map((face) =>
          typeof face.stretch === "number"
            ? { ...face, stretch: face.stretch + "%" }
            : (face as LocalFace),
        );
      }),
    listCustomFonts,
    importCustomFont: mutation(importNativeFont),
    importCustomFontFile,
    importCustomFontFiles: (files) => importFontFiles(files, importCustomFontFile),
    importCustomFontsFromPicker: mutation(async () =>
      normalizeFontBatch(await tauriInvoke("fonts_import_picker", {})),
    ),
    importCustomFontFromPath: mutation((path) =>
      tauriInvoke<CustomReadingFont>("fonts_import_from_path", { path }),
    ),
    removeCustomFont: mutation((id) => tauriInvoke<void>("fonts_remove_custom", { id })),
    removeCustomFonts: mutation(async (input) => {
      const ids = fontRemovalIds(input);
      const result = await tauriInvoke<FontRemovalBatchResult>("fonts_remove_custom_batch", {
        ids,
      });
      if (
        !Array.isArray(result?.removedIds) ||
        result.removedIds.length !== ids.length ||
        !ids.every((id, i) => result.removedIds[i] === id) ||
        !isProgressCount(result.pendingCleanup)
      )
        throw new Error("无法确认字体移除结果，请刷新字体列表");
      return result;
    }),
    getApiOrigin: () => tauriInvoke("api_origin_get"),
    setApiOrigin: mutation((origin) => tauriInvoke<ApiOriginInfo>("api_origin_set", { origin })),
    probeApiOrigin: (origin) => tauriInvoke("api_origin_probe", { origin: origin ?? null }),
    subscribeListCache,
    onCoReadingDownloadProgress: (listener) =>
      subscribeProgress(listener, (listen, receive) =>
        listen<CoReadingDownloadProgress>("ps-coreading-download-progress", receive),
      ),
    getCoReadingDownloadStates: () =>
      shareRead(["getCoReadingDownloadStates"], async () => {
        try {
          return await tauriInvoke<Readonly<Record<string, CoReadingDownloadProgress>>>(
            "reading_get_download_states",
          );
        } catch {
          // Older native binaries do not expose the registry command.
          return {};
        }
      }),
    setVolumeTurn: (enabled) => tauriInvoke("volume_turn_set", { enabled }),
    resetPassword: (input) =>
      queueSessionMutation(() => tauriInvoke("auth_reset_password", { input })),
    withdrawCoReadingBubble: (bubbleId) => tauriInvoke("reading_withdraw_bubble", { bubbleId }),
    getCoReadingEssayDetail: (essayId) => tauriInvoke("reading_get_essay_detail", { essayId }),
    importBrowserFiles: mutation((files) => importDroppedFiles(files, drops)),
    readSystemChrome: () => tauriInvoke("chrome_status", {}),
    applySystemChrome: (state) => tauriInvoke("chrome_apply", { state }),
    setBackIntercept: (enabled) => tauriInvoke("back_intercept_set", { enabled }),
    getAppearancePrefs: () => tauriInvoke("prefs_get_appearance"),
    saveAppearancePrefs: (prefs) => tauriInvoke("prefs_save_appearance", { prefs }),
    async getTypographyPrefs() {
      const request = readTypography();
      void refreshTimer();
      const prefs = { ...(await request) };
      delete prefs.readingHabits;
      return prefs;
    },
    saveTypographyPrefs: mutation((prefs: ReaderTypographyPrefs) => {
      if (prefs.typographyV2)
        prefs = { ...prefs, typographyV2: typographyOverrideSchema.parse(prefs.typographyV2) };
      return saveTypography<void>(prefs);
    }),
    getBookTypography: (bookId) =>
      shareRead(["getBookTypography", bookId], async () => {
        const pending = typographyWrites.get(bookId);
        if (pending) await pending.catch(() => null);
        return tauriInvoke<BookTypographyOverride | null>("prefs_get_book_typography", { bookId });
      }),
    patchBookTypography: mutation(patchBookTypography),
    getBookJourney: (bookId, cursor) => tauriInvoke("library_get_book_journey", { bookId, cursor }),
    getExportCover: (bookId, purpose) =>
      tauriInvoke("library_get_export_cover", { bookId, purpose }),
    listWishes: () => tauriInvoke("wishlist_list"),
    setWish: (input) => tauriInvoke("wishlist_set", { input }),
    listShelfBooks: () =>
      shareRead(["listShelfBooks"], () => tauriInvoke<readonly ShelfBook[]>("library_list_shelf")),
    listShelfGroups: () => tauriInvoke("library_list_groups"),
    createShelfGroup: mutation((name) => tauriInvoke("library_create_group", { name })),
    deleteShelfGroup: mutation((groupId) => tauriInvoke("library_delete_group", { groupId })),
    assignBooksToGroup: mutation((bookIds, groupId) =>
      tauriInvoke("library_assign_group", { bookIds, groupId }),
    ),
    updateBookMetadata: mutation((bookId, patch) =>
      tauriInvoke("library_update_metadata", { bookId, patch }),
    ),
    markBooksFinished: mutation((bookIds, finished) =>
      tauriInvoke("library_mark_finished", { bookIds, finished }),
    ),
    resetBookProgress: mutation((bookId) => tauriInvoke("library_reset_progress", { bookId })),
    removeBooks: mutation(async (bookIds, options) => {
      const raw = await tauriInvoke("library_remove_books", {
        bookIds,
        ...(options ? { options } : {}),
      });
      return normalizeRemoveResult(raw, bookIds, options?.mode);
    }),
    setBookHideAnnotations: mutation((bookId, hide) =>
      tauriInvoke("library_set_hide_annotations", { bookId, hide }),
    ),
    importFromNativePicker: mutation(async (mode) =>
      unpackImport(await tauriInvoke("library_import_picker", { mode })),
    ),
    importFromNativeFolder: mutation(async () =>
      unpackImport(await tauriInvoke("library_import_folder")),
    ),
    scanNativeFolder: mutation(() =>
      tauriInvoke<FolderScanPreview | null>("library_scan_folder_preview"),
    ),
    commitNativeFolderScan: mutation(async (scanId, options) =>
      unpackImport(await tauriInvoke("library_commit_folder_scan", { scanId, options })),
    ),
    importFromNativePaths: mutation(async (paths, mode) =>
      unpackImport(await tauriInvoke("library_import_paths", { paths, mode })),
    ),
    cancelLibraryImport: mutation(async () => {
      const local = drops.cancel();
      try {
        const result = await tauriInvoke<{ cancelled: boolean }>("library_cancel_import");
        return { cancelled: local || result.cancelled };
      } catch (error) {
        // Older hosts may lack cancellation, but no more drop chunks will be sent.
        if (local) return { cancelled: true };
        throw error;
      }
    }),
    getLibraryOpState,
    onLibraryOpProgress(listener) {
      let active = true;
      librarySubscribers++;
      function publish(op: LibraryOpProgress) {
        listener(op);
        if (!active || op.phase === libraryPhases[op.kind]) return;
        // The terminal event closes just this operation, not another active drop.
        const remaining = nativeLibraryOp ?? drops.getState();
        if (remaining && remaining.opId !== op.opId) listener(remaining);
      }
      const stopLocal = drops.subscribe(publish);
      const stopNative = subscribeProgress<LibraryOpProgress>(
        (progress) => {
          const op = normalizeLibraryOpState(progress);
          if (!op) return;
          libraryRevision++;
          if (op.phase === libraryPhases[op.kind]) nativeLibraryOp = op;
          else if (!op.opId || !nativeLibraryOp?.opId || nativeLibraryOp.opId === op.opId)
            nativeLibraryOp = null;
          publish(op);
        },
        (listen, receive) => listen<LibraryOpProgress>("ps-library-op-progress", receive),
      );
      return () => {
        if (!active) return;
        active = false;
        stopLocal();
        stopNative();
        if (--librarySubscribers === 0) {
          libraryRevision++;
          nativeLibraryOp = null;
        }
      };
    },
    getLibraryFtsStatus: () =>
      shareRead(["getLibraryFtsStatus"], () =>
        tauriInvoke<LibraryFtsStatus>("library_fts_status").catch(() => ({
          pendingBooks: 0,
          indexing: false,
        })),
      ),
    onLibraryFtsProgress: (listener) =>
      subscribeProgress(listener, (listen, receive) =>
        listen<LibraryFtsStatus>("ps-fts-index-progress", receive),
      ),
    relinkBookFile: mutation((bookId) => tauriInvoke("library_relink_file", { bookId })),
    listWatchRoots: () => tauriInvoke("library_list_watch_roots"),
    addWatchRoot: () => tauriInvoke("library_add_watch_root"),
    removeWatchRoot: (id) => tauriInvoke("library_remove_watch_root", { id }),
    loadBookWindow,
    async loadAnnotationBody(bookId, input, signal) {
      const context = { ...input, bookId };
      const { definitionId, semanticGeneration, candidateId, resolution } = context;
      const current = () => !signal.aborted && (context.isCurrent?.() ?? true);
      if (
        !current() ||
        !bookId.trim() ||
        !definitionId.trim() ||
        !Number.isSafeInteger(semanticGeneration) ||
        semanticGeneration < 0 ||
        (resolution !== undefined && resolution !== "confirmed") ||
        (candidateId !== undefined && !candidateId.trim())
      )
        return;
      const { validateNoteBodyResponse } = await import("@/reader/noteContent");
      if (!current()) return;
      const request: ReaderAnnotationBodyRequest = {
        mode: "annotationBody",
        definitionId,
        semanticGeneration,
        ...(candidateId !== undefined && { candidateId }),
      };
      const raw = await tauriInvoke<unknown>("reader_load_window", { bookId, request });
      if (!current()) return;
      // The modal validator checks and strips envelope fields, including resolution.
      const body = validateNoteBodyResponse(context, raw);
      if (
        body &&
        raw &&
        typeof raw === "object" &&
        "resolution" in raw &&
        raw.resolution === "confirmed"
      )
        return { ...body, resolution: raw.resolution };
      return body;
    },
    async loadChapterEndnotes(bookId, query, signal) {
      if (signal?.aborted || !bookId.trim() || !validEndnoteQuery(query)) return;
      const request: ReaderAnnotationBodiesRequest = { ...query, mode: "annotationBodies" };
      try {
        // Like annotationBody this is a snapshot. Opening a window here would evict live images.
        const result = await tauriInvoke<EndnoteSource | ReaderAnnotationBody[]>(
          "reader_load_window",
          { bookId, request },
        );
        if (signal?.aborted || !result) return;
        const source = Array.isArray(result) ? { annotationBodies: result } : result;
        if (!source.annotationBodies) return;
        return collectChapterEndnotes([source], query);
      } catch (error) {
        // Older native adapters reject the new mode before opening a resource session.
        if (signal?.aborted || String(error).includes("invalid reader window")) return;
        throw error;
      }
    },
    releaseBookWindow,
    readerLoadWindow: loadBookWindow,
    readerReleaseWindow: releaseBookWindow,
    loadBookChapters: (bookId, chapterIndex) =>
      tauriInvoke("reader_load_chapters", { bookId, chapterIndex }),
    reloadTxtEncoding: mutation(async (bookId, encoding) => {
      const result = await tauriInvoke<ReloadedTxt>("reader_reload_txt_encoding", {
        bookId,
        encoding,
      });
      return { ...result, bookmarks: result.bookmarks.map(normalizeBookmark) };
    }),
    saveReadingProgress: mutation((params) => tauriInvoke("reader_save_progress", { params })),
    searchFullText: (query, bookId) => tauriInvoke("reader_search_fts", { query, bookId }),
    listMarks: (bookId) =>
      shareRead(["listMarks", bookId], () =>
        tauriInvoke<readonly ReaderHighlightMark[]>("reader_list_marks", { bookId }),
      ),
    upsertMark: mutation((input) => {
      const mark =
        input.customColor === undefined
          ? input
          : { ...input, customColor: normalizeCustomMarkColor(input.customColor) };
      return tauriInvoke("reader_upsert_mark", { mark });
    }),
    deleteMark: mutation((markId, partition) =>
      tauriInvoke("reader_delete_mark", { markId, partition }),
    ),
    listBookmarks: (bookId) =>
      shareRead(["listBookmarks", bookId], async () =>
        (await tauriInvoke<ReaderBookmark[]>("reader_list_bookmarks", { bookId })).map(
          normalizeBookmark,
        ),
      ),
    toggleBookmark: mutation((input) => tauriInvoke("reader_toggle_bookmark", { input })),
    openSystemDictionary: (term) => tauriInvoke("reader_system_lookup", { term }),
    getCachedSession: () =>
      shareRead(["getCachedSession"], () =>
        tauriInvoke<UserSession | null>("auth_get_cached_session"),
      ),
    getSession: readSession,
    loginNative: (input) => queueSessionMutation(() => tauriInvoke("auth_login", { input })),
    registerNative: (input) => queueSessionMutation(() => tauriInvoke("auth_register", { input })),
    changePassword: (input) =>
      queueSessionMutation(() => tauriInvoke("auth_change_password", { input })),
    logout: () => queueSessionMutation(() => tauriInvoke("auth_logout")),
    listDevices: () => tauriInvoke("auth_list_devices"),
    revokeDevice: mutation((sessionId) => tauriInvoke("auth_revoke_device", { sessionId })),
    updateProfile: mutation((patch) => tauriInvoke("profile_update", { patch })),
    listCoReadingLobby: (async (options?: ListReadOptions) =>
      readCacheAware<readonly CoReadingBookSummary[]>(
        "reading_list_lobby",
        options?.cacheOnly === true ? { cacheOnly: true } : undefined,
        options,
      )) as ClientPort["listCoReadingLobby"],
    enrollCoReadingBook: mutation((bookId) => tauriInvoke("reading_enroll", { bookId })),
    downloadCoReadingOffline: mutation((bookId) =>
      tauriInvoke("reading_download_offline", { bookId }),
    ),
    pickCoReadingSubmitFile: () => tauriInvoke("reading_submit_pick_file"),
    submitCoReadingBook: (input) => tauriInvoke("reading_submit_book", { input }),
    withdrawCoReadingBook: (bookId) => tauriInvoke("reading_withdraw_book", { bookId }),
    listCoReadingMatrix: (bookId) => tauriInvoke("reading_list_matrix", { bookId }),
    listCoReadingBubbles: (bookId, chapterIndex) =>
      tauriInvoke("reading_list_bubbles", { bookId, chapterIndex }),
    createCoReadingBubble: (input) => submit("reading_create_bubble", { input }),
    replyCoReadingBubble: (bubbleId, body) => submit("reading_reply_bubble", { bubbleId, body }),
    toggleBubbleLike: (bubbleId) => submit("reading_toggle_bubble_like", { bubbleId }),
    listCoReadingEssays: (bookId) => tauriInvoke("reading_list_essays", { bookId }),
    saveCoReadingEssay: (input) => {
      const { revision } = input;
      return submit("reading_save_essay", { input, revision });
    },
    listCircleFeed: (filter, pages, sort, cursor) =>
      tauriInvoke("circle_list_feed", { filter, pages, sort, cursor }),
    publishCircleExcerpt: async (submission) => {
      const input = sharedExcerpt(submission);
      return submit("circle_publish_excerpt", { input });
    },
    publishCircleBookList: (input) => submit("circle_publish_book_list", { input }),
    toggleCircleLike: (entryId) => submit("circle_toggle_like", { entryId }),
    replyCircleEntry: (entryId, body) => submit("circle_reply_entry", { entryId, body }),
    listBulletins: ((options?: ListReadOptions) => {
      const read = () =>
        readCacheAware<readonly PowlshawBulletinItem[]>(
          "powlshaw_list_bulletins",
          options?.cacheOnly === true ? { cacheOnly: true } : undefined,
          options,
        );
      return options?.cacheOnly === true
        ? shareRead(["listBulletins", true], read)
        : mutation(read)();
    }) as ClientPort["listBulletins"],
    listSalonPosts: (async (
      kind: SalonPostItem["kind"],
      month?: string,
      pages?: number,
      sort?: SalonSortOption,
      cursor?: TimelineCursor | null,
      options?: ListReadOptions,
    ) =>
      readCacheAware<Timeline<SalonPostItem>>(
        "powlshaw_list_salon",
        {
          kind,
          month,
          pages,
          sort,
          cursor,
          ...(options?.cacheOnly === true ? { cacheOnly: true } : {}),
        },
        options,
      )) as ClientPort["listSalonPosts"],
    getSalonPostDetail: (postId, cursor) =>
      tauriInvoke<SalonPostItem>("powlshaw_get_salon_detail", { postId, cursor }),
    publishSalonNote: (input) => submit("powlshaw_publish_salon_note", { input }),
    replySalonPost: (postId, body, parentReplyId) =>
      submit("powlshaw_reply_salon_post", { postId, body, parentReplyId }),
    toggleSalonLike: (postId) => submit("powlshaw_toggle_salon_like", { postId }),
    listLibraryEditions: () => tauriInvoke("powlshaw_list_library_editions"),
    listLibraryWorks: (async (editionSlug?: string, query?: string, options?: ListReadOptions) =>
      readCacheAware<readonly LibraryWorkSummary[]>(
        "powlshaw_list_library_works",
        {
          editionSlug,
          query,
          ...(options?.cacheOnly === true ? { cacheOnly: true } : {}),
        },
        options,
      )) as ClientPort["listLibraryWorks"],
    loadLibraryWork: (workSlug, chapterSlug) =>
      tauriInvoke("powlshaw_load_library_work", { workSlug, chapterSlug }),
    getAskboxPage: (query = {}) => tauriInvoke<BoxPage>("askbox_get_page", { query }),
    listAskboxWorks: (scope, eventSlug) =>
      tauriInvoke<readonly BoxWorkDirectoryItem[]>("askbox_list_works", {
        scope,
        ...(eventSlug ? { eventSlug } : {}),
      }),
    runAskboxAction: async (action) => {
      await tauriInvoke("askbox_run_action", { action });
    },
    listInbox: () => tauriInvoke("inbox_list"),
    markAllInboxRead: () => tauriInvoke("inbox_mark_all_read"),
    getReadingStats: () => tauriInvoke("stats_get_summary"),
    getByosStatus: () => tauriInvoke("byos_get_status"),
    getByosSyncState: () =>
      shareRead(["getByosSyncState"], () =>
        optionalNativeRead(
          tauriInvoke<ByosActiveSyncState | null>("byos_get_sync_state"),
          null,
        ).then(normalizeByosSyncState),
      ),
    getByosNetworkPrefs: () =>
      tauriInvoke<ByosNetworkPrefs | null>("byos_get_network_prefs").then(
        normalizeByosNetworkPrefs,
      ),
    async saveByosNetworkPrefs(prefs) {
      const saved = await tauriInvoke<ByosNetworkPrefs>("byos_save_network_prefs", {
        prefs: normalizeByosNetworkPrefs(prefs, "write"),
      });
      return normalizeByosNetworkPrefs(saved);
    },
    updateByosPolicy: (policy) => tauriInvoke("byos_update_policy", { policy }),
    listByosContent: () => tauriInvoke("byos_list_content"),
    deleteByosCloudBook: (bookId) => tauriInvoke("byos_delete_cloud_book", { bookId }),
    byosGdriveStartAuth,
    startOneDriveAuth: (customClientId, options) =>
      tauriInvoke("byos_onedrive_auth_start", {
        ...(customClientId ? { customClientId } : {}),
        ...(options && { syncBookFiles: options.syncBookFiles }),
        ...(options && { autoSyncOnLaunch: options.autoSyncOnLaunch }),
      }),
    finishOneDriveAuth: ({ code, nonce, syncBookFiles, autoSyncOnLaunch }) =>
      tauriInvoke("byos_onedrive_auth_finish", { code, nonce, syncBookFiles, autoSyncOnLaunch }),
    cancelOneDriveAuth: (nonce) => tauriInvoke("byos_onedrive_auth_cancel", { nonce }),
    detectByosLocalProxies: () => tauriInvoke("byos_detect_local_proxies"),
    byosNetworkChanged: () => tauriInvoke("byos_network_changed", { networkType: networkType() }),
    diagnoseByosNetwork: (provider, checkWrite = false) =>
      tauriInvoke("byos_diagnose_network", { provider, checkWrite }),
    getByosCloudQuota: () => tauriInvoke("byos_cloud_quota", {}),
    clearByosHistory: ({ clearHistory, clearAudit }) =>
      tauriInvoke("byos_clear_history", { clearHistory, clearAudit }),
    startGoogleDriveAuth: byosGdriveStartAuth,
    byosGdriveCancelAuth: (nonce) => tauriInvoke("byos_gdrive_cancel_auth", { nonce }),
    byosGdriveTakePendingCallback,
    finishGoogleDriveAuth: (input) => {
      const code = input.code;
      const nonce = input.nonce;
      const syncBookFiles = input.syncBookFiles;
      const autoSyncOnLaunch = input.autoSyncOnLaunch ?? true;
      // prettier-ignore
      return tauriInvoke("byos_gdrive_finish_auth", { code, nonce, syncBookFiles, autoSyncOnLaunch });
    },
    takePendingOAuthUrl: async () => (await byosGdriveTakePendingCallback()).url,
    configureByos: (input) => tauriInvoke("byos_configure", { input }),
    testByosConnection: (input) => tauriInvoke("byos_test_connection", { input }),
    triggerByosSync: mutation(async (trigger = "manual") => {
      const status = await tauriInvoke<ByosStatus>("byos_trigger_sync", {
        trigger,
        automatic: trigger !== "manual",
        networkType: networkType(),
      });
      // The terminal event can be lost while a webview is being rebound.
      if (status?.connected) await refreshTimer();
      return status;
    }),
    cancelByosSync: (jobId) => tauriInvoke("byos_cancel_sync", jobId ? { jobId } : undefined),
    syncByosBook: (bookId) => tauriInvoke("byos_sync_book", { bookId }),
    batchUpdateByosBooks: (bookIds, action) =>
      tauriInvoke("byos_batch_update_books", { bookIds, action }),
    auditByosCloud: () => tauriInvoke("byos_audit_cloud"),
    pruneByosOrphans: () => tauriInvoke("byos_prune_orphans"),
    listByosHistory: () => tauriInvoke("byos_list_history"),
    listByosAttempts: () =>
      optionalNativeRead(tauriInvoke<unknown>("byos_list_attempts"), []).then(
        normalizeByosAttempts,
      ),
    getByosExtensionPolicy: () =>
      optionalNativeRead(tauriInvoke<ByosExtensionPolicy>("byos_get_extension_policy"), null),
    // The unlock status belongs to this device and is never a sync preference.
    updateByosExtensionPolicy: (policy) =>
      tauriInvoke<ByosStatus>("byos_update_extension_policy", {
        policy: stripUnlockStatus(policy),
      }),
    setByosTranslationKeySync: (input) =>
      tauriInvoke<ByosStatus>("byos_set_translation_key_sync", {
        enabled: input.enabled,
        ...(input.enabled ? { passphrase: input.passphrase } : {}),
      }).catch(() => {
        // A native rejection can echo the supplied passphrase. Never retry this write.
        throw new Error("byos_translation_key_sync_failed");
      }),
    exportByosExtensions: (policy) =>
      optionalNativeRead(
        tauriInvoke<ByosExtensionBundle>("byos_export_extensions", {
          policy: stripUnlockStatus(policy),
        }),
        null,
      ),
    applyByosExtensions: mutation(async (bundle) => {
      await tauriInvoke<void>("byos_apply_extensions", { bundle });
      await refreshTimer();
    }),
    sealTranslationKey: ({ passphrase, profileId, apiKey, vaultId, endpointOrigin }) =>
      tauriInvoke<TranslationKeyEnvelope>("byos_seal_translation_key", {
        passphrase,
        profileId,
        apiKey,
        vaultId,
        endpointOrigin,
      }),
    async openTranslationKey({ passphrase, envelope, vaultId, profileId, endpointOrigin }) {
      await tauriInvoke<void>("byos_open_translation_key", {
        passphrase,
        envelope,
        vaultId,
        profileId,
        endpointOrigin,
      });
    },
    rewrapTranslationKey: ({
      oldPassphrase,
      newPassphrase,
      envelope,
      vaultId,
      profileId,
      endpointOrigin,
    }) =>
      tauriInvoke<TranslationKeyEnvelope>("byos_rewrap_translation_key", {
        oldPassphrase,
        newPassphrase,
        envelope,
        vaultId,
        profileId,
        endpointOrigin,
      }),
    exportPortableTranslationProfiles: () =>
      optionalNativeRead(
        tauriInvoke<PortableTranslationProfiles>("translation_export_portable"),
        null,
      ),
    applyPortableTranslationProfiles: mutation((profiles) =>
      tauriInvoke<void>("translation_apply_portable", { profiles }),
    ),
    exportPortableDictionaries: () =>
      optionalNativeRead(tauriInvoke<PortableDictionaryCatalog>("dictionary_export_catalog"), null),
    applyPortableDictionaries: mutation((catalog) =>
      tauriInvoke<void>("dictionary_apply_catalog", { catalog }),
    ),
    exportPortableFontPreferences: () =>
      optionalNativeRead(tauriInvoke<PortableFontPreferences>("font_export_portable"), null),
    applyPortableFontPreferences: mutation((bundle) =>
      tauriInvoke<void>("font_apply_portable", { bundle }),
    ),
    resolveAllByosConflicts: (resolution) =>
      tauriInvoke("byos_resolve_all_conflicts", { resolution }),
    onByosSyncProgress: (listener) =>
      subscribeProgress<ByosSyncProgress>(
        (progress) => {
          if (["completed", "partial", "failed", "cancelled"].includes(progress.phase)) {
            void refreshTimer();
          }
          listener(progress);
        },
        (listen, receive) => listen<ByosSyncProgress>("ps-byos-sync-progress", receive),
      ),
    resolveByosConflict: mutation((conflictId, resolution) =>
      tauriInvoke("byos_resolve_conflict", { conflictId, resolution }),
    ),
    disconnectByos: mutation(() => tauriInvoke("byos_disconnect")),
    importLocalBackup,
    backupPreviewLocal,
    exportNotes,
    exportNotesMarkdown: exportNotes,
    exportLocalBackup,
    getStorageUsage: () => tauriInvoke("storage_get_usage"),
    clearCache: mutation((clearIncompleteTransfers = false, categories) =>
      tauriInvoke("storage_clear_cache", {
        clearIncompleteTransfers,
        ...(categories ? { categories } : {}),
      }),
    ),
    getStorageLocations: () => tauriInvoke("storage_get_locations"),
    pickStorageLocation: (kind) => tauriInvoke("storage_pick_location", { kind }),
    openStorageLocation: (locationId) => tauriInvoke("storage_open_location", { locationId }),
    migrateStorageLocation: mutation((ticketId, mode) =>
      tauriInvoke("storage_migrate", { ticketId, mode }),
    ),
    compactStorage: mutation((scope = "all") => tauriInvoke("storage_compact", { scope })),
    getBookStorageUsage: (bookId) => tauriInvoke("storage_get_book_usage", { bookId }),
    releaseBookCache: mutation((bookId, categories) =>
      tauriInvoke("storage_release_book_cache", { bookId, categories }),
    ),
    exportBook: (bookId, format, destination) =>
      tauriInvoke("library_export_book", { bookId, format, destination }),
    listBookImages: (bookId) => tauriInvoke("reader_get_images", { bookId }),
    saveReaderImage: (bookId, imageId) => tauriInvoke("reader_save_image", { bookId, imageId }),
    upgradeEpub: mutation((bookId) => tauriInvoke("reader_upgrade_epub", { bookId })),
    getTranslationSettings: () => tauriInvoke("translation_get_settings"),
    saveTranslationSettings: (input, apiKey, clearKey, keyProviderId) => {
      // A provider switch may spread an old translation_get_settings response.
      const settings = { ...input, readingHabits: undefined };
      return tauriInvoke("translation_save_settings", {
        settings,
        ...(apiKey?.trim() ? { apiKey: apiKey.trim() } : {}),
        ...(clearKey !== undefined ? { clearKey } : {}),
        ...(keyProviderId !== undefined ? { keyProviderId } : {}),
      });
    },
    listTranslationModels: (providerId, draft, apiKey) =>
      tauriInvoke("translation_list_models", {
        providerId,
        ...(draft ? { draft } : {}),
        ...(apiKey !== undefined ? { apiKey } : {}),
      }),
    deleteTranslationProfile: (providerId) =>
      tauriInvoke("translation_delete_profile", { providerId }),
    testTranslationProvider: (providerId, draft, apiKey) =>
      tauriInvoke("translation_test", {
        providerId,
        ...(draft !== undefined ? { draft } : {}),
        ...(apiKey !== undefined ? { apiKey } : {}),
      }),
    startTranslation: (request) => tauriInvoke("translation_start", { request }),
    clearTranslationCache: (bookId, providerId) =>
      tauriInvoke("translation_clear_cache", {
        ...(bookId ? { bookId } : {}),
        ...(providerId ? { providerId } : {}),
      }),
    onTranslationDelta: (listener) =>
      subscribeProgress(listener, (listen, receive) =>
        listen<TranslationDeltaEvent>("ps-translation-delta", receive),
      ),
    listDictionaries: () => tauriInvoke("dictionary_list"),
    importDictionary: mutation((source) => tauriInvoke("dictionary_import", { source })),
    configureDictionaries: (items) => tauriInvoke("dictionary_configure", { items }),
    removeDictionary: mutation((dictionaryId) =>
      tauriInvoke("dictionary_remove", { dictionaryId }),
    ),
    lookupDictionary: (term, language, limit = 16) =>
      tauriInvoke("dictionary_lookup", {
        term,
        ...(language ? { language } : {}),
        limit,
      }),
    getJobStatus: (jobId) => tauriInvoke("job_get_status", { jobId }),
    cancelJob: (jobId) => tauriInvoke("job_cancel", { jobId }),
    onJobProgress: (listener) =>
      subscribeProgress(listener, (listen, receive) =>
        listen<JobSnapshot>("ps-job-progress", receive),
      ),
    exportNotesSnapshot: ({ records, format, fields, public: shared = false }) =>
      tauriInvoke("export_notes_snapshot", { records, format, fields, public: shared }),
    getAppLockConfig: async () =>
      validateLockConfig(await tauriInvoke<AppLockConfig>("applock_get_config")),
    saveAppLockConfig: (config, newPin) => tauriInvoke("applock_save_config", { config, newPin }),
    verifyAppLockPin: (pin) => tauriInvoke("applock_verify_pin", { pin }),
    setAppLockState: (state) => tauriInvoke("applock_set_state", { state }),
    async checkForAppUpdate(fresh) {
      try {
        const info = await tauriInvoke<AppUpdateInfo>("app_check_update", { fresh });
        const status =
          info.status === "unavailable"
            ? info.status
            : releaseStatus(info.currentVersion, info.latestVersion);
        return { ...info, status, hasUpdate: status === "available" };
      } catch {
        return emptyAppUpdateInfo();
      }
    },
    getAppUpdatePrefs: () => tauriInvoke("app_get_update_prefs"),
    saveAppUpdatePrefs: (prefs) => tauriInvoke("app_save_update_prefs", { prefs }),
    downloadAppUpdate: (input) => tauriInvoke("app_download_update", { input }),
    cancelAppUpdateDownload: () => tauriInvoke("app_cancel_update_download"),
    installAppUpdate: (savedPath) =>
      tauriInvoke("app_install_update", { savedPath: savedPath ?? null }),
    onAppUpdateProgress: (listener) =>
      subscribeProgress(listener, (listen, receive) =>
        listen<AppUpdateDownloadProgress>("ps-app-update-progress", receive),
      ),
    setAppForegroundState: (active) => tauriInvoke("app_set_foreground_state", { active }),
    openExternalUrl: (url) => tauriInvoke("app_open_external_url", { url }),
  };
}

let cachedPort: ClientPort | null = null;
export function getClientPort(): ClientPort {
  if (!cachedPort) {
    cachedPort = isTauriRuntime() ? createTauriClientAdapter() : createZeroDemoWebAdapter();
  }
  return cachedPort;
}

// ============================================================================
// Single State Machine for Android 16 Predictive Back (`ps-native-back`)
// ============================================================================
interface BackStackEntry {
  readonly id: number;
  handler: () => void;
}

const backStack: BackStackEntry[] = [];
let nextBackId = 1;
let backBridgeOwners = 0;
let confirmedBackIntercept: boolean | null = null;
let backSyncRunning = false;
let backRetry: ReturnType<typeof setTimeout> | undefined;

function wantsBackIntercept() {
  return backBridgeOwners > 0 && backStack.length > 0;
}

async function syncNativeBackIntercept(attempt = 0): Promise<void> {
  if (backSyncRunning) return;
  clearTimeout(backRetry);
  backRetry = undefined;
  const enabled = wantsBackIntercept();
  if (confirmedBackIntercept === enabled) return;
  backSyncRunning = true;
  try {
    await getClientPort().setBackIntercept(enabled);
    confirmedBackIntercept = enabled;
  } catch {
    // The host may have applied a change even if its acknowledgement failed.
    confirmedBackIntercept = null;
  } finally {
    backSyncRunning = false;
  }
  // An unbind can race a late enable. Always reconcile the current owner and stack.
  if (enabled !== wantsBackIntercept()) void syncNativeBackIntercept();
  else if (confirmedBackIntercept === null && attempt < 3)
    backRetry = setTimeout(() => void syncNativeBackIntercept(attempt + 1), 50 * 2 ** attempt);
}

function onNativeBack() {
  backStack.at(-1)?.handler();
}

export function bindNativeBackBridge(): () => void {
  if (typeof window === "undefined") return () => {};
  if (++backBridgeOwners === 1) {
    window.addEventListener("ps-native-back", onNativeBack);
    confirmedBackIntercept = null;
  }
  void syncNativeBackIntercept();
  let bound = true;
  return () => {
    if (!bound) return;
    bound = false;
    if (--backBridgeOwners > 0) return;
    window.removeEventListener("ps-native-back", onNativeBack);
    void syncNativeBackIntercept();
  };
}

/**
 * Registers a LIFO back handler while `active` is true.
 * When the stack becomes empty, Android predictive-back-to-home is re-enabled natively.
 */
export function useBackHandler(active: boolean, handler: () => void): void {
  const handlerRef = useRef(handler);
  handlerRef.current = handler;

  useEffect(() => {
    if (!active) return;
    const entry: BackStackEntry = {
      id: nextBackId++,
      handler: () => handlerRef.current(),
    };
    backStack.push(entry);
    if (backBridgeOwners) void syncNativeBackIntercept();
    return () => {
      const idx = backStack.findIndex((item) => item.id === entry.id);
      if (idx >= 0) backStack.splice(idx, 1);
      if (backBridgeOwners) void syncNativeBackIntercept();
    };
  }, [active]);
}

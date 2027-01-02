import { ReaderDisplayName, publicReaderName } from "./reader/ReaderDisplayName";
import { readStartupLock } from "./startupLock";
import { createReaderChrome } from "./reader/useReaderChrome";
import {
  Activity,
  Component,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  createReaderShare,
  type SharePost,
  type ShareRequest,
  type ShareResult,
  type ShareTicket,
} from "@/reader/readerShare";
import type { CSSProperties, ReactNode } from "react";
import { flushSync } from "react-dom";
import {
  AppShell,
  CoReadingWishSource,
  PowlshawWishSource,
  ShellWishDrawer,
  type PrimaryTab,
} from "@/components/layout/AppShell";
import { isLibraryReaderActive, ToastViewport, type ToastItem } from "@/components/primitives";
import { useOverlayViewport } from "@/components/primitives/useOverlayViewport";
import type { NativeAuthModalHandle } from "@/features/auth/AuthAndGlobalOverlays";

import type { BookRemoveConfirmPlan } from "@/features/bookshelf/BookRemoveDialog";
import type { CoReadingViewProps } from "@/features/coreading/CoReadingView";
import type { PowlshawSpaceViewProps } from "@/features/powlshaw/PowlshawSpaceView";
import type { AskboxFocusTarget } from "@/features/powlshaw/AskboxView";
import { ReadingSync, retryDeadline } from "@/features/profile/readingSync";
import type { ProfileDashboardViewProps } from "@/features/profile/ProfileDashboardView";
import {
  mergeTypographyOverrides,
  pickDeviceLocalTypographyOverride,
  pickSyncableTypographyOverride,
} from "@powlshaw/contracts";
import type { CloudSyncFocusTarget } from "@/components/layout/BackgroundJobsPill";
import type { DriveProvider, DriveChoices } from "@/ports/types";
import { WishProvider } from "@/features/wishlist/WishProvider";
import { ProgressQueue } from "@/reader/reading-progress";
import { BookWindow } from "@/reader/book-window";
import { useAppCommands, type OpenTarget } from "@/lib/useAppCommands";
import {
  delayedSave,
  bookFields,
  resolveTypography,
  publisherEdits,
  storedTypography,
  loadDeviceTypographyOverride,
  saveDeviceTypographyOverride,
} from "@/lib/typography";
import { publisherMessages } from "./reader/publisherMessages";
import { useBookTypography } from "@/lib/useBookTypography";
import {
  collectPreferredFontIds,
  resolveCustomFontAlias as resolveFontAlias,
} from "@/lib/font-aliases";
import { useWishList } from "@/lib/useWishList";
import { useAppUpdater } from "@/features/update/useAppUpdater";
import type { UnifiedReaderViewProps } from "@/reader/UnifiedReaderView";
import type { ReaderSyncNotice } from "@/reader/ReaderNavigation";

import {
  deriveEffectiveTheme,
  ensureOptionalReadingFontsLoaded,
  getReadingSurfaceCssVars,
  resolveReadingPaperPalette,
  resolveShellSurfaceHex,
} from "@/lib/v3-tokens";
import {
  DEFAULT_APPEARANCE_PREFS,
  DEFAULT_TYPOGRAPHY_PREFS,
  bindNativeBackBridge,
  type ClientPort,
  getClientPort,
  normalizeRemoveResult,
  networkConnection,
  onImportFailures,
  fontImportNotice,
  importFontFiles,
  supportsSystemLookup,
  isTauriRuntime,
  nativePlatform,
  useBackHandler,
} from "@/ports/client-port";
import type {
  AppLockConfig,
  AppearancePrefs,
  BookRemoveOptions,
  BookRemoveResult,
  ByosStatus,
  ByosSyncProgress,
  CircleFeedEntry,
  CoReadingBookSummary,
  CoReadingBubbleItem,
  CoReadingDownloadProgress,
  CustomReadingFont,
  FolderCommitOptions,
  FolderScanPreview,
  FontBatchImportResult,
  ListCacheNotice,
  DeviceSessionInfo,
  InboxMessage,
  LibraryEventEdition,
  LibraryFtsStatus,
  LibraryOpProgress,
  LibraryWorkSummary,
  PowlshawBulletinItem,
  ReaderBookmark,
  ReaderChapter,
  ReaderHighlightMark,
  ReaderTypographyPrefs,
  ReadingStatsSummary,
  RevocationEvent,
  SalonPostItem,
  ShelfBook,
  ShelfGroup,
  StorageUsageBreakdown,
  TimelineCursor,
  SalonSortOption,
  TxtEncoding,
  UserSession,
  WatchRootItem,
} from "@/ports/types";

const BookshelfView = lazy(() =>
  import("@/features/bookshelf/BookshelfView").then((m) => ({ default: m.BookshelfView })),
);
const AUTO_SYNC_KEY = "powlshaw.profile.autoSyncOnLaunch";
function readAutoSyncOnLaunch(initial = false) {
  try {
    const stored = localStorage.getItem(AUTO_SYNC_KEY);
    return stored === null ? initial : stored === "true";
  } catch {
    return initial;
  }
}

const LazyBackgroundJobsPill = lazy(() =>
  import("@/components/layout/BackgroundJobsPill").then((m) => ({
    default: m.BackgroundJobsPill,
  })),
);

// The auth module also exports the palette. Keep every runtime import of it on demand.
const loadOverlays = () => import("@/features/auth/AuthAndGlobalOverlays");
const GlobalSearchDialog = lazy(() =>
  loadOverlays().then((m) => ({ default: m.GlobalSearchDialog })),
);
const NativeAuthModal = lazy(() => loadOverlays().then((m) => ({ default: m.NativeAuthModal })));
const PrivacyLockCurtain = lazy(() =>
  loadOverlays().then((m) => ({ default: m.PrivacyLockCurtain })),
);
const AllNotesSheet = lazy(() =>
  import("@/features/profile/AllNotesSheet").then((m) => ({ default: m.AllNotesSheet })),
);
const CoReadingSubmitDrawer = lazy(() =>
  import("@/features/coreading/CoReadingSubmitDrawer").then((m) => ({
    default: m.CoReadingSubmitDrawer,
  })),
);
const LazyCoReadingView = lazy(() =>
  import("@/features/coreading/CoReadingView").then(({ CoReadingView }) => ({
    default: CoReadingView,
  })),
);
const LazyPowlshawSpaceView = lazy(() =>
  import("@/features/powlshaw/PowlshawSpaceView").then(({ PowlshawSpaceView }) => ({
    default: PowlshawSpaceView,
  })),
);
const LazyProfileDashboardView = lazy(() =>
  import("@/features/profile/ProfileDashboardView").then(({ ProfileDashboardView }) => ({
    default: ProfileDashboardView,
  })),
);
const LazyAppUpdateModal = lazy(() =>
  import("@/features/update/AppUpdateModal").then((m) => ({ default: m.AppUpdateModal })),
);
function loadUnifiedReader() {
  return import("@/reader/UnifiedReaderView").then(({ UnifiedReaderView }) => ({
    default: UnifiedReaderView,
  }));
}
const LazyUnifiedReaderView = lazy(loadUnifiedReader);

function ClientSurfaceFallback() {
  return <div className="min-h-[calc(100dvh-var(--ps-bottom-nav-h))] w-full" aria-hidden="true" />;
}

function ReaderSurfaceFallback({
  prefs,
  isDark,
  interfacePaper,
}: Pick<UnifiedReaderViewProps, "prefs" | "isDark" | "interfacePaper">) {
  const palette = resolveReadingPaperPalette({
    isDark,
    dayPaper: prefs.dayPaper,
    nightPaper: prefs.nightPaper,
    extraDim: isDark ? prefs.extraDim : 0,
    ...(interfacePaper ? { interfacePaper } : {}),
  });
  return (
    <div
      data-reading-surface="true"
      className="ps-reader-root fixed inset-0 z-40 overflow-hidden bg-[var(--bg-sheet)]"
      style={getReadingSurfaceCssVars(palette) as CSSProperties}
    >
      <span role="status" className="sr-only">
        正在打开…
      </span>
    </div>
  );
}

type LeaveAction = (next: () => void, current: () => boolean) => void;

function TabScrollRestore({
  tab,
  ticket,
  restore,
}: {
  tab: PrimaryTab;
  ticket: number;
  restore: (tab: PrimaryTab, ticket: number) => (() => void) | undefined;
}) {
  useLayoutEffect(() => restore(tab, ticket), [tab, ticket, restore]);
  return null;
}

class ReaderSurfaceErrorBoundary extends Component<
  Readonly<{ children: ReactNode; onClose: () => void }>,
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  render() {
    if (this.state.error) {
      return (
        <div className="fixed inset-0 z-50 grid place-items-center bg-[var(--bg-page)] p-6 text-center text-[var(--ink-primary)]">
          <div className="ps-card max-w-[360px] p-6">
            <p role="alert" className="ps-ui-label text-[14px]">
              阅读器暂时无法打开
            </p>
            <button
              type="button"
              className="ps-touch-btn ps-ui-label mt-4 min-h-[44px] rounded-[2px] border border-[var(--ink-primary)] px-4 cursor-pointer"
              onClick={this.props.onClose}
            >
              返回书架
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

type SalonKind = SalonPostItem["kind"];
type ListSection = "room" | "circle" | "salon" | "library" | "bulletins";

function listFailure(error: unknown) {
  const data = error && typeof error === "object" ? error : {};
  const text = [
    typeof error === "string" ? error : "",
    "code" in data && data.code,
    "errorCode" in data && data.errorCode,
    "status" in data && data.status,
    "message" in data && data.message,
  ]
    .filter(Boolean)
    .join(" ");
  if (/expired|unauthorized|401|过期|重新登录/i.test(text))
    return { issue: "expired", message: "登录已过期，请重新登录" } as const;
  if (/offline|disconnected|断网|离线/i.test(text))
    return { issue: "offline", message: "当前离线，请检查网络连接" } as const;
  if (/timeout|timed.?out|超时/i.test(text))
    return { issue: "timeout", message: "连接主站超时，请重试" } as const;
  if (/dns|enotfound|resolve|域名/i.test(text))
    return { issue: "unreachable", message: "无法解析主站域名，请检查网络设置" } as const;
  if (/maintenance|维护/i.test(text))
    return { issue: "maintenance", message: "主站维护中，请稍后重试" } as const;
  if (/unavailable|50[0234]|不可用/i.test(text))
    return { issue: "unreachable", message: "主站暂时不可用，请稍后重试" } as const;
  return { issue: "unreachable", message: "无法连接主站，请稍后重试" } as const;
}

function listCacheNotice(value: unknown): ListCacheNotice | undefined {
  if (
    !value ||
    typeof value !== "object" ||
    !("stale" in value) ||
    typeof value.stale !== "boolean"
  )
    return undefined;
  const at = "cachedAt" in value ? value.cachedAt : undefined;
  const date = typeof at === "number" ? new Date(at < 1e12 ? at * 1000 : at) : undefined;
  const cachedAt =
    date && Number.isFinite(date.getTime())
      ? date.toISOString()
      : typeof at === "string"
        ? at
        : undefined;
  const reason =
    value.stale && "reason" in value && value.reason
      ? listFailure(value.reason).message
      : undefined;
  return { stale: value.stale, ...(cachedAt && { cachedAt }), ...(reason && { reason }) };
}
type CircleFilter = "all" | "coreading" | "excerpt" | "list";
type SalonQuery = { kind: SalonKind; month: string; sort: SalonSortOption };
type CircleQuery = { filter: CircleFilter; sort: SalonSortOption };

function timeline<Q>(query: Q) {
  return { query, pages: 1, nextCursor: null as TimelineCursor | null, generation: 0 };
}

function commitTimelinePage(
  state: { pages: number; nextCursor: TimelineCursor | null },
  pages: number,
  cursor: TimelineCursor | null | undefined,
  next: TimelineCursor | null | undefined,
  hasMore: boolean,
) {
  state.pages = pages;
  // An omitted continuation is a legacy prefix response. Null explicitly ends the list.
  const repeated = cursor && next && cursor.id === next.id && cursor.sortKey === next.sortKey;
  state.nextCursor = repeated ? null : (next ?? null);
  return next === undefined ? hasMore : !!state.nextCursor;
}

function mergePage<T extends { readonly id: string }>(
  previous: readonly T[],
  incoming: readonly T[],
) {
  const items = new Map(previous.map((item) => [item.id, item]));
  for (const item of incoming) items.set(item.id, item);
  return [...items.values()];
}

// Share only identical reads. Replacing or clearing a slot detaches older completions.
type PendingRead = { key: string; result: Promise<boolean>; dirty?: boolean };
function coalesce(
  reads: Map<string, PendingRead>,
  id: string,
  key: string,
  load: () => Promise<boolean>,
  invalidate = false,
) {
  const pending = reads.get(id);
  if (pending?.key === key) {
    if (invalidate) pending.dirty = true;
    return pending.result;
  }
  // A write during the read requires one fresh pass. All callers await that pass,
  // even if the first read failed. Clearing the map detaches old account work.
  const attempt = async () => load();
  async function drain(): Promise<boolean> {
    try {
      for (;;) {
        try {
          const ok = await attempt();
          if (!entry.dirty || reads.get(id) !== entry) return ok;
        } catch (error) {
          if (!entry.dirty || reads.get(id) !== entry) throw error;
        }
        entry.dirty = false;
      }
    } finally {
      if (reads.get(id) === entry) reads.delete(id);
    }
  }
  const entry: PendingRead = { key, result: drain() };
  reads.set(id, entry);
  return entry.result;
}

const SESSION_FOCUS_COOLDOWN_MS = 10 * 60 * 1000;
const FEED_FRESHNESS_MS = {
  coreading: 3 * 60 * 1000,
  powlshaw: 5 * 60 * 1000,
  profile: 3 * 60 * 1000,
};

function importErrorCode(error: unknown) {
  const detail = error as { code?: unknown; message?: unknown } | null;
  return detail?.code ?? detail?.message ?? error;
}

function importErrorMessage(error: unknown, fallback: string) {
  switch (importErrorCode(error)) {
    case "import_unsupported_format":
      return "无法读取这本书，请检查文件格式或换一个文件";
    case "import_file_too_large":
      return "文件过大，请选择不超过 512 MB 的书籍";
    case "import_permission_denied":
      return "无法访问文件，请授予读取权限后重试";
    case "import_empty_file":
      return "文件为空，请重新选择";
    case "import_file_not_found":
      return "找不到文件，请重新选择";
    case "import_duplicate":
      return "这本书已在书架中";
    case "import_drm_protected":
      return "书籍受 DRM 加密保护，无法导入";
    case "native_required":
      return "请在 PowlShaw 客户端中导入";
    default:
      return fallback;
  }
}

// Older native clients only send the local id and the server reference.
// Some command targets explicitly carry undefined. ReaderLocation uses an absent field.
function readerLocation<T extends OpenTarget>(target: T | null) {
  if (!target) return null;
  const { spans, ...location } = target;
  return spans ? { ...location, spans } : location;
}

type OpenReaderSession = {
  readonly target: OpenTarget & { key: number };
  readonly book: ShelfBook;
  chapterIndex: number;
  window: BookWindow;
  reparsing?: boolean;
};

const emptyReaderChapters: readonly ReaderChapter[] = [];

function readerSnapshot(session: OpenReaderSession) {
  const { book, target, window: view } = session;
  return {
    bookId: book.id,
    target,
    window: view,
    chapters: view.chapters,
    logicalToc: view.logicalToc,
    semanticGeneration: view.semanticGeneration,
  };
}

const readingKey = (id: string) => `coreading:${id}`;

type DownloadMap = Record<string, CoReadingDownloadProgress>;

function downloadComplete(progress?: CoReadingDownloadProgress) {
  return progress?.phase === "ready" && progress.completedMedia >= progress.totalMedia;
}

function indexDownloadProgress(current: DownloadMap, progress: CoReadingDownloadProgress) {
  const prior = current[progress.bookId] ?? (progress.slug ? current[progress.slug] : undefined);
  if (
    prior &&
    prior.bookId === progress.bookId &&
    prior.slug === progress.slug &&
    prior.phase === progress.phase &&
    prior.textReady === progress.textReady &&
    prior.completedChapters === progress.completedChapters &&
    prior.totalChapters === progress.totalChapters &&
    prior.completedMedia === progress.completedMedia &&
    prior.totalMedia === progress.totalMedia &&
    prior.errorCode === progress.errorCode
  )
    return current;
  const next = { ...current, [progress.bookId]: progress };
  const slug = progress.slug || prior?.slug;
  if (slug) next[slug] = progress;
  if (prior) next[prior.bookId] = progress;
  return next;
}

function downloadErrorCode(error: unknown) {
  if (error && typeof error === "object") {
    const value =
      (error as Record<string, unknown>).errorCode ?? (error as Record<string, unknown>).code;
    if (typeof value === "string" && value) return value;
  }
  if (error instanceof Error && error.message) return error.message;
  return "download_failed";
}

// The composer stores one map of account drafts per book. Keep quote as an
// empty string so its schema check still accepts the author's remaining prose.
function clearEssayQuotes(aliases: ReadonlySet<string>) {
  let failed = false;
  for (const id of aliases) {
    const key = `ps:v3:essay-draft:${id}`;
    try {
      const raw = localStorage.getItem(key);
      if (!raw) continue;
      const drafts: unknown = JSON.parse(raw);
      if (!drafts || typeof drafts !== "object" || Array.isArray(drafts)) continue;
      let changed = false;
      for (const draft of Object.values(drafts)) {
        if (!draft || typeof draft !== "object") continue;
        if (draft.quote) {
          draft.quote = "";
          changed = true;
        }
        if (typeof draft.body === "string") {
          const body = draft.body
            .split("\n")
            .filter((line: string) => !/^\s*[>＞]/u.test(line))
            .join("\n");
          if (body !== draft.body) {
            draft.body = body;
            changed = true;
          }
        }
      }
      if (changed) localStorage.setItem(key, JSON.stringify(drafts));
    } catch {
      failed = true;
    }
  }
  return !failed;
}

function isWithdrawn(book: ShelfBook, denied: ReadonlySet<string>) {
  return (
    book.origin === "coreading" &&
    (book.coReadingTakenDown ||
      [book.id, book.coReadingBookId, book.coReadingSlug].some(
        (id) => id && denied.has(readingKey(id)),
      ))
  );
}

const emptyStats: ReadingStatsSummary = {
  totalMinutes: 0,
  monthActiveDays: 0,
  finishedCount: 0,
  notesCount: 0,
  days: [],
};

const emptyLibrary: {
  edition: string;
  works: readonly LibraryWorkSummary[];
  editionLoading: boolean;
  editionError: string | null;
} = { edition: "", works: [], editionLoading: false, editionError: null };

async function requireRefresh(result: Promise<boolean>) {
  if (!(await result)) throw new Error("刷新失败，请重试");
}

// The native V1 mirrors also travel with preferences. Keep their screen-specific
// values here, and project only neutral defaults into the portable payload.
const deviceKeys = [
  "fontSizePx",
  "marginPreset",
  "pageTurnMode",
  "twoColumnDesktop",
  "oneHandNextOnly",
  "immersiveHideStatusBar",
  "volumeKeyTurn",
  "extraDim",
] as const;
const deviceKey = "ps_v35_device_reading";
function localMirrors(value: ReaderTypographyPrefs) {
  return Object.fromEntries(deviceKeys.map((key) => [key, value[key]]));
}
function saveDeviceReading(value: ReaderTypographyPrefs) {
  const local = pickDeviceLocalTypographyOverride(value.typographyV2 ?? { version: 2 });
  if (/^[a-f0-9]{32}$/i.test(value.fontKey)) local.font = { ...local.font, family: value.fontKey };
  localStorage.setItem(deviceKey, JSON.stringify(localMirrors(value)));
  saveDeviceTypographyOverride(local);
}
function restoreDeviceReading(value: ReaderTypographyPrefs) {
  let mirrors = localMirrors(DEFAULT_TYPOGRAPHY_PREFS);
  try {
    const raw = localStorage.getItem(deviceKey);
    if (!raw) {
      // Migrate once, before the first automatic sync can replace legacy settings.
      const local = pickDeviceLocalTypographyOverride(loadDeviceTypographyOverride());
      saveDeviceReading({
        ...value,
        typographyV2: mergeTypographyOverrides(value.typographyV2 ?? { version: 2 }, local),
      });
      mirrors = localMirrors(value);
    } else {
      const saved = JSON.parse(raw);
      for (const key of deviceKeys)
        if (typeof saved[key] === typeof DEFAULT_TYPOGRAPHY_PREFS[key]) mirrors[key] = saved[key];
    }
  } catch {
    /* use defaults if the device store is unavailable */
  }
  const portable = pickSyncableTypographyOverride(value.typographyV2 ?? { version: 2 });
  let local;
  try {
    local = pickDeviceLocalTypographyOverride(loadDeviceTypographyOverride());
  } catch {
    local = pickDeviceLocalTypographyOverride({ version: 2 });
  }
  return storedTypography({
    ...value,
    ...mirrors,
    fontKey: /^[a-f0-9]{32}$/i.test(value.fontKey) ? "default" : value.fontKey,
    typographyV2: mergeTypographyOverrides(portable, local),
  });
}

function withSyncPreference(status: ByosStatus) {
  return {
    ...status,
    autoSyncOnLaunch: status.syncPolicy?.autoSyncMode
      ? status.syncPolicy.autoSyncMode !== "off"
      : (status.autoSyncOnLaunch ?? readAutoSyncOnLaunch(true)),
  };
}

async function readSetting<T>(
  state: { readGeneration: number; chain: Promise<void> },
  load: () => Promise<T>,
  commit: (value: T) => void,
) {
  const generation = ++state.readGeneration;
  // A read issued during a save must see the persisted result of that save.
  await state.chain;
  if (generation !== state.readGeneration) return;
  try {
    const value = await load();
    if (generation === state.readGeneration) commit(value);
  } catch (error) {
    if (generation === state.readGeneration) throw error;
  }
}

interface FolderScanRun {
  opId?: string;
}

// Older ports expose progress events without the optional startup snapshots.
interface ByosActiveSyncState {
  readonly active?: boolean;
  readonly syncing?: boolean;
  readonly progress?: ByosSyncProgress | null;
  readonly queue?: readonly ByosSyncProgress[];
}

type Cloud = {
  id: string;
  progress: ByosSyncProgress;
  tucked: boolean;
  stop: "idle" | "requesting" | "stopping";
};
type JobWatermark = { lastFiniteSeq: number; terminalSeen: boolean };
const emptyReaderMarks: readonly ReaderHighlightMark[] = [];

function createCloudLedger() {
  const active = new Map<string, JobWatermark>();
  const retired = new Map<string, JobWatermark>();
  function retire(id: string) {
    const mark = active.get(id);
    if (!mark) return;
    active.delete(id);
    retired.set(id, mark);
    if (retired.size > 32) retired.delete(retired.keys().next().value!);
  }
  return { active, retired, retire, newestHeadSeq: -1 };
}

// Keep at most one trailing sample. New counters never push the deadline out.
function progressSampler<T>(publish: (sample: T) => void) {
  let last = -Infinity;
  let timer: number | undefined;
  let latest: T;
  function cancel() {
    if (timer !== undefined) window.clearTimeout(timer);
    timer = undefined;
  }
  function flush() {
    cancel();
    last = performance.now();
    publish(latest);
  }
  return {
    cancel,
    push(value: T, immediate: boolean) {
      latest = value;
      const remaining = 100 - (performance.now() - last);
      if (immediate || remaining <= 0) flush();
      else timer ??= window.setTimeout(flush, remaining);
    },
  };
}

function withoutToasts(items: readonly ToastItem[], remove: (item: ToastItem) => boolean) {
  return items.some(remove) ? items.filter((item) => !remove(item)) : items;
}

function libraryReaderOpen() {
  return (
    isLibraryReaderActive() || !!document.querySelector("dialog[data-ps-library-reader][open]")
  );
}
function noticeSurface() {
  if (document.hidden) return "hidden";
  if (libraryReaderOpen()) return "library";
  return document.querySelector('dialog[open], [aria-modal="true"]') ? "modal" : "shell";
}
function subscribeSurface(update: () => void) {
  const changed = () => queueMicrotask(update);
  const events = ["visibilitychange", "beforetoggle", "toggle", "close", "focusin", "focusout"];
  for (const name of events) document.addEventListener(name, changed, true);
  return () => {
    for (const name of events) document.removeEventListener(name, changed, true);
  };
}

function isSyncToast(item: ToastItem) {
  return ["sync", "cloud", "cloudStatus", "sync-done", "sync-tucked", "sync-issue"].includes(
    item.id,
  );
}

interface BackgroundJobSnapshots {
  getLibraryOpState?(): Promise<LibraryOpProgress | null>;
  getByosSyncState?(): Promise<ByosActiveSyncState | null>;
}

function observeJob<T>(
  subscribe: (listener: (value: T) => void) => (() => void) | undefined,
  snapshot: () => Promise<T> | undefined,
  apply: (value: T) => void,
) {
  let disposed = false;
  let receivedEvent = false;
  const stop = subscribe((value) => {
    receivedEvent = true;
    if (!disposed) apply(value);
  });
  // An older snapshot must never replace a live update, even a terminal one.
  void snapshot()
    ?.then((value) => {
      if (!disposed && !receivedEvent) apply(value);
    })
    .catch(() => {});
  return () => {
    disposed = true;
    stop?.();
  };
}

export function App() {
  useOverlayViewport();
  const port = useMemo<ClientPort & BackgroundJobSnapshots>(() => getClientPort(), []);
  const volumeTurnBlockedRef = useRef(false);
  const savedTypography = useRef(DEFAULT_TYPOGRAPHY_PREFS);
  const [typeSaver] = useState(delayedSave);
  useEffect(() => typeSaver.listen(), [typeSaver]);
  const [publisherStatus, setPublisherStatus] = useState<ReaderChapter["publisherStatus"]>();
  const typographySaveRef = useRef({ sequence: 0, readGeneration: 0, chain: Promise.resolve() });
  const appearanceSaveRef = useRef({ sequence: 0, readGeneration: 0, chain: Promise.resolve() });
  const appLockSaveRef = useRef({ readGeneration: 0, chain: Promise.resolve() });

  const [activeTab, setActiveTab] = useState<PrimaryTab>("shelf");
  const [openCloudSyncNonce, setOpenCloudSyncNonce] = useState(0);
  const [cloudSyncSection, setCloudSyncSection] = useState<CloudSyncFocusTarget>("overview");
  const reconcileSync = useRef<() => void>(() => {});
  const [openSettingsNonce, setOpenSettingsNonce] = useState(0);
  const [systemTheme, setSystemTheme] = useState<"light" | "dark">(() =>
    typeof window !== "undefined" && window.matchMedia("(prefers-color-scheme: dark)").matches
      ? "dark"
      : "light",
  );
  const [isOffline, setIsOffline] = useState<boolean>(() =>
    typeof navigator !== "undefined" ? !navigator.onLine : false,
  );
  const [appearance, setAppearance] = useState<AppearancePrefs>(DEFAULT_APPEARANCE_PREFS);
  const [typography, setTypography] = useState<ReaderTypographyPrefs>(DEFAULT_TYPOGRAPHY_PREFS);

  // Domain state starts empty on a clean install.
  const [books, setBooks] = useState<readonly ShelfBook[]>([]);
  const [shelfLoadState, setShelfLoadState] = useState<"loading" | "error" | "ready">("loading");
  const [groups, setGroups] = useState<readonly ShelfGroup[]>([]);
  const [marks, setMarks] = useState<readonly ReaderHighlightMark[]>([]);
  const [session, setSession] = useState<UserSession | null>(null);
  // Undefined means the native partition is still unknown. Null is a verified guest.
  const currentSession = useRef<UserSession | null | undefined>(undefined);
  const sessionRequest = useRef(0);
  const lastSessionVerifiedAtRef = useRef(0);
  const feedFetchedAtRef = useRef<Record<string, number>>({});
  const sessionWriteInFlight = useRef(false);
  const changingSession = useRef(false);
  const [sessionIssue, setSessionIssue] = useState<"logout" | "session" | null>(null);
  const accountGeneration = useRef(0);
  const [accountVersion, setAccountVersion] = useState(0);
  // Shared with detail drawers and read guards. The shell stays keyed only by account.
  const [revocationGeneration, setRevocationGeneration] = useState(0);
  const overlayGeneration = useRef(0);
  const deniedBooks = useRef(new Set<string>());
  const deniedLocalIds = useRef(new Set<string>());
  const denials = useRef(
    new Map<string, { aliases: Set<string>; keys: Set<string>; takenDown: boolean }>(),
  );
  const requests = useRef(new Map<string, symbol>());
  const deviceRequests = useRef(new Map<string, symbol>());
  const pendingReads = useRef(new Map<string, PendingRead>());
  const [devices, setDevices] = useState<readonly DeviceSessionInfo[]>([]);
  const [lobbyBooks, setLobbyBooks] = useState<readonly CoReadingBookSummary[]>([]);
  const withdrawableCoReadingIds = useMemo(() => {
    const ids = new Set<string>();
    for (const book of lobbyBooks) {
      if (book.canWithdraw === true) {
        ids.add(book.id);
        ids.add(book.slug);
      }
    }
    return ids;
  }, [lobbyBooks]);
  const [coReadingDownloads, setCoReadingDownloads] = useState<
    Record<string, CoReadingDownloadProgress>
  >({});
  const coReadingDownloadsRef = useRef<Record<string, CoReadingDownloadProgress>>({});
  const downloadReadyNotified = useRef(new Set<string>());
  const activeTabRef = useRef<PrimaryTab>("shelf");
  const tabScrollY = useRef<Partial<Record<PrimaryTab, number>>>({});
  const [visitedTabs, setVisitedTabs] = useState<ReadonlySet<PrimaryTab>>(
    () => new Set<PrimaryTab>(["shelf"]),
  );
  // The requested tab can change several times before Suspense reveals a destination.
  const scrollOwner = useRef<PrimaryTab | null>("shelf");
  const scrollFrame = useRef<number | null>(null);
  const scrollTicket = useRef(0);
  const [visitTicket, setVisitTicket] = useState(0);
  const visitTab = useCallback((tab: PrimaryTab) => {
    if (activeTabRef.current === tab) return;
    const owner = scrollOwner.current;
    if (owner) tabScrollY.current[owner] = window.scrollY;
    scrollOwner.current = null;
    if (scrollFrame.current !== null) cancelAnimationFrame(scrollFrame.current);
    scrollFrame.current = null;
    activeTabRef.current = tab;
    setVisitTicket(++scrollTicket.current);
    setActiveTab(tab);
    setVisitedTabs((previous) => (previous.has(tab) ? previous : new Set(previous).add(tab)));
  }, []);
  const restoreTabScroll = useCallback((tab: PrimaryTab, ticket: number) => {
    const current = () => scrollTicket.current === ticket && activeTabRef.current === tab;
    if (!current() || scrollOwner.current === tab) return;
    const frame = requestAnimationFrame(() => {
      if (!current() || frame !== scrollFrame.current) return;
      window.scrollTo({ top: tabScrollY.current[tab] ?? 0, behavior: "instant" });
      scrollOwner.current = tab;
      scrollFrame.current = null;
    });
    scrollFrame.current = frame;
    return () => {
      cancelAnimationFrame(frame);
      if (scrollFrame.current === frame) scrollFrame.current = null;
    };
  }, []);
  const downloadSnapshot = useRef<Set<string> | null>(null);
  const publishDownloads = useCallback((next: DownloadMap) => {
    if (coReadingDownloadsRef.current === next) return;
    coReadingDownloadsRef.current = next;
    setCoReadingDownloads(next);
  }, []);
  const clearCoReadingDownloadEntries = useCallback(
    (ids: readonly (string | null | undefined)[]) => {
      const matches = new Set(ids.filter((id): id is string => !!id));
      if (!matches.size) return;
      const previous = coReadingDownloadsRef.current;
      let next = previous;
      for (const [key, progress] of Object.entries(previous)) {
        if (!matches.has(key) && !matches.has(progress.bookId) && !matches.has(progress.slug ?? ""))
          continue;
        if (next === previous) next = { ...previous };
        delete next[key];
        matches.add(progress.bookId);
        if (progress.slug) matches.add(progress.slug);
      }
      for (const id of matches) {
        downloadSnapshot.current?.add(id);
        downloadReadyNotified.current.delete(id);
      }
      publishDownloads(next);
    },
    [publishDownloads],
  );
  const [circleFeed, setCircleFeed] = useState<readonly CircleFeedEntry[]>([]);
  const [bulletins, setBulletins] = useState<readonly PowlshawBulletinItem[]>([]);
  const [salonByKind, setSalonByKind] = useState<Record<SalonKind, readonly SalonPostItem[]>>({
    folio: [],
    note: [],
    thread: [],
  });
  const [salonLoadingByKind, setSalonLoadingByKind] = useState<Record<SalonKind, boolean>>({
    folio: false,
    note: false,
    thread: false,
  });
  const [salonErrorByKind, setSalonErrorByKind] = useState<Record<SalonKind, string | null>>({
    folio: null,
    note: null,
    thread: null,
  });
  const salonQuery = useRef(timeline<SalonQuery>({ kind: "folio", month: "", sort: "recent" }));
  const [listCache, setListCache] = useState<Partial<Record<ListSection, ListCacheNotice>>>({});
  const [listIssues, setListIssues] = useState<
    Partial<Record<ListSection, ReturnType<typeof listFailure>["issue"] | "stale">>
  >({});
  const recordListCache = useCallback((section: ListSection, value: unknown) => {
    const notice = listCacheNotice(value);
    if (!notice) return;
    setListCache((prev) => ({ ...prev, [section]: notice }));
    setListIssues((prev) => ({
      ...prev,
      [section]: notice.stale
        ? notice.reason
          ? listFailure(notice.reason).issue
          : "stale"
        : undefined,
    }));
  }, []);
  useEffect(
    () =>
      port.subscribeListCache?.((event) => {
        if (changingSession.current) return;
        switch (event.kind) {
          case "reading_list_lobby":
          case "lobby":
          case "room":
            recordListCache("room", event);
            break;
          case "circle_list_feed":
          case "circle":
            recordListCache("circle", event);
            break;
          case "powlshaw_list_salon":
          case "salon":
            recordListCache("salon", event);
            break;
          case "powlshaw_list_bulletins":
          case "bulletins":
            recordListCache("bulletins", event);
            break;
          case "powlshaw_list_library_editions":
          case "powlshaw_list_library_works":
          case "library":
            recordListCache("library", event);
            break;
        }
      }),
    [port, recordListCache],
  );
  const circleQuery = useRef(timeline<CircleQuery>({ filter: "all", sort: "recent" }));
  const [salonHasMore, setSalonHasMore] = useState<Partial<Record<SalonKind, boolean>>>({});
  const [circleHasMore, setCircleHasMore] = useState(false);
  const libraryRequest = useRef({ generation: 0, requested: "" });
  const [libraryEditions, setLibraryEditions] = useState<readonly LibraryEventEdition[]>([]);
  const [library, setLibrary] = useState(emptyLibrary);
  const { works: libraryWorks, ...editionState } = library;
  const [inbox, setInbox] = useState<readonly InboxMessage[]>([]);
  // Committing a feed must not retrigger the tab-switch effect.
  const feedDataRef = useRef({ lobbyBooks, salonByKind, bulletins });
  useEffect(() => {
    feedDataRef.current = { lobbyBooks, salonByKind, bulletins };
  }, [lobbyBooks, salonByKind, bulletins]);
  const [stats, setStats] = useState<ReadingStatsSummary>(emptyStats);
  const statsRead = useRef({ dirty: true, version: 0 });
  const byosConnectionGeneration = useRef(0);
  const readingSync = useRef(new ReadingSync());
  const smartByosEnabled = useRef(false);
  const syncInFlight = useRef<{
    account: number;
    connection: number;
    result: Promise<ByosStatus | void>;
  } | null>(null);
  const [autoSyncDraft, setAutoSyncDraft] = useState<boolean | null>(null);
  const driveAttempt = useRef<{
    provider: DriveProvider;
    nonce: string;
    expiresAtMs: number;
    finishing: boolean;
  } | null>(null);
  const [byos, setByos] = useState<ByosStatus>({
    connected: false,
    provider: null,
    endpointLabel: "",
    syncBookFiles: true,
    autoSyncOnLaunch: true,
    lastSyncAt: null,
    pendingOps: 0,
    conflicts: [],
  });
  const [storage, setStorage] = useState<StorageUsageBreakdown>({
    localBooksBytes: 0,
    coReadingCacheBytes: 0,
    coverThumbnailsBytes: 0,
    ftsIndexBytes: 0,
  });
  const [appLockLoaded, setAppLockLoaded] = useState<"pending" | "slow" | "ready" | "error">(
    "pending",
  );
  const [appLock, setAppLock] = useState<AppLockConfig>({
    enabled: false,
    hasPin: false,
    biometricEnabled: false,
    idleLockSeconds: 300,
    privacyMaskOnBackground: false,
    hideTitleInShortcuts: false,
  });
  const [watchRoots, setWatchRoots] = useState<readonly WatchRootItem[]>([]);
  const [customFonts, setCustomFonts] = useState<readonly CustomReadingFont[]>([]);
  const fontCatalog = useRef<readonly CustomReadingFont[] | null>(null);
  const fontWrites = useRef(Promise.resolve());
  const publishFonts = useCallback((fonts: readonly CustomReadingFont[]) => {
    deviceRequests.current.delete("fonts");
    fontCatalog.current = fonts;
    setCustomFonts(fonts);
  }, []);

  // Active reader state
  const [openReader, setOpenReader] = useState<ReturnType<typeof readerSnapshot> | null>(null);
  const openBookId = openReader?.bookId ?? null;
  const openTarget = openReader?.target ?? null;
  const openChapters = openReader?.chapters ?? emptyReaderChapters;
  const openWindow = openReader?.window;
  const openSemanticGeneration = openReader?.semanticGeneration;
  const [progressWrites] = useState(() => new ProgressQueue());
  const opener = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!openBookId && opener.current) {
      const previous = opener.current;
      opener.current = null;
      if (previous.isConnected && document.activeElement === document.body)
        previous.focus({ preventScroll: true });
    }
  }, [openBookId]);
  const mountedReaderId = useRef<string | null>(null);
  const openGeneration = useRef(0);
  const txtReloadSequence = useRef(0);
  const pendingBook = useRef<ShelfBook | null>(null);
  const upgradedWhileOpening = useRef(false);
  const retainChapterAnchor = useRef<((index: number) => void) | null>(null);
  const cancelPendingOpen = useCallback(() => {
    ++openGeneration.current;
    pendingBook.current = null;
  }, []);
  const reader = useRef<OpenReaderSession | null>(null);
  const syncReaderWindow = useCallback((session: OpenReaderSession) => {
    if (reader.current !== session) return;
    // Capture now. React can process the update after another load or even a close.
    const next = readerSnapshot(session);
    setOpenReader((previous) =>
      previous?.window === next.window &&
      previous.chapters === next.chapters &&
      previous.logicalToc === next.logicalToc &&
      previous.semanticGeneration === next.semanticGeneration
        ? previous
        : next,
    );
  }, []);
  const replaceReaderWindow = useCallback(
    async (
      session: OpenReaderSession,
      replacement: BookWindow,
      live: () => boolean,
      accept?: (view: BookWindow) => boolean,
    ) => {
      const source = session.window;
      const current = () => reader.current === session && session.window === source && live();
      try {
        const chapterIndex = session.chapterIndex;
        const chapterKey = source.chapters.find((ch) => ch.index === chapterIndex)?.key;
        if (
          !(await replacement.open({
            mode: "open",
            chapterIndex,
            ...(chapterKey && { chapterKey }),
          })) ||
          !current()
        )
          return false;
        // A turn can finish during the rebuild. Never pair the new directory with
        // the reader's retained body from the previous window.
        let requested: number;
        let index: number;
        do {
          requested = session.chapterIndex;
          // Match the reader's first-entry fallback if reparsing removed a spine item.
          const entry =
            replacement.chapters.find((ch) => ch.index === requested) ?? replacement.chapters[0];
          if (!entry || entry.windowInvalidated?.aborted) return false;
          index = entry.index;
          if (!entry.deferred) break;
          const chapter = await replacement.load(index);
          if (!current() || !chapter || chapter.windowInvalidated?.aborted) return false;
        } while (session.chapterIndex !== requested);
        if (
          source.logicalToc &&
          replacement.logicalToc &&
          replacement.logicalToc.generation < source.logicalToc.generation
        )
          return false;
        if (accept && !accept(replacement)) return false;
        replacement.activate(index);
        retainChapterAnchor.current?.(requested);
        session.chapterIndex = index;
        session.window = replacement;
        if (!accept) setPublisherStatus(replacement.publisherStatus);
        syncReaderWindow(session);
        source.close();
        return true;
      } finally {
        if (session.window !== replacement) replacement.close();
      }
    },
    [syncReaderWindow],
  );
  const [openBookmarks, setOpenBookmarks] = useState<readonly ReaderBookmark[]>([]);
  const [openBubbles, setOpenBubbles] = useState<readonly CoReadingBubbleItem[]>([]);

  // Overlays & cross-tab handoffs
  const [authModalOpen, setAuthModalOpen] = useState(false);
  const authModalRef = useRef<NativeAuthModalHandle>(null);
  const [globalSearchOpen, setGlobalSearchOpen] = useState(false);
  const searchRequest = useRef(0);
  const searchHitBooks = useRef(new Set<string>());
  const [searchVersion, setSearchVersion] = useState(0);
  const displayAction = useRef<(() => void) | null>(null);
  const leaveAction = useRef<LeaveAction | null>(null);
  const [notesOpen, setNotesOpen] = useState(false);
  const [submitCoReading, setSubmitCoReading] = useState<{
    readonly open: boolean;
    readonly book: ShelfBook | null;
  }>({ open: false, book: null });
  const [importingNote, setImportingNote] = useState<string | null>(null);
  const [folderScanPreview, setFolderScanPreview] = useState<FolderScanPreview | null>(null);
  const [nativeDragging, setNativeDragging] = useState(false);
  const [libraryOp, setLibraryOp] = useState<LibraryOpProgress | null>(null);
  const libraryHead = useRef<LibraryOpProgress | null>(null);
  const librarySequence = useRef(0);
  const completedOps = useRef(new Set<string>());
  const [hiddenLibraryId, setHiddenLibraryId] = useState<string | null>(null);
  const [ftsPendingBooks, setFtsPendingBooks] = useState(0);
  const [suppressIndex, setSuppressIndex] = useState(false);
  const indexRun = useRef(false);
  const [cloud, setCloud] = useState<Cloud | null>(null);
  const cloudHead = useRef<Cloud | null>(null);
  const ledger = useRef(createCloudLedger());
  const [connectionVersion, setConnectionVersion] = useState(0);
  const [syncFailure, setSyncFailure] = useState<ReaderSyncNotice | null>(null);
  const failureRevision = useRef(0);
  const [syncConflict, setSyncConflict] = useState<ReaderSyncNotice | null>(null);
  const checkConflictsOnReturn = useRef(false);
  const cloudIssue = syncFailure ?? syncConflict;
  const delivered = useRef(new WeakSet<ReaderSyncNotice>());
  const reassured = useRef(false);
  const focusProfileRef = useRef<(() => void) | null>(null);
  const focusRequest = useRef<{ id: string; target: "nav" | "card"; from: Element | null } | null>(
    null,
  );
  const [toastSlot, toastSlotRef] = useState<HTMLDivElement | null>(null);
  const [shelfSlot, shelfSlotRef] = useState<HTMLDivElement | null>(null);
  const [shelfReport, setShelfReport] = useState(false);
  const byosBgProgress = useMemo(
    () =>
      cloud && cloud.stop !== "idle"
        ? { ...cloud.progress, cancellable: false, message: "正在停止同步" }
        : (cloud?.progress ?? null),
    [cloud],
  );
  const byosBgSyncing = !!byosBgProgress;
  const hasBackgroundJobs = Boolean(libraryOp || cloud || ftsPendingBooks > 0);
  const importBusy = useRef(false);
  const activeFolderScan = useRef<FolderScanRun | null>(null);
  const lastFinishedScan = useRef<FolderScanRun | null>(null);
  const [importNotice, setImportNotice] = useState<string | null>(null);
  const [toasts, setToasts] = useState<readonly ToastItem[]>([]);
  const [isAppLocked, setIsAppLocked] = useState(false);
  const [backgroundMaskActive, setBackgroundMaskActive] = useState(false);
  const lockEvents = useRef(Promise.resolve());
  const lockEpoch = useRef(0);
  const verifyingPin = useRef(false);
  const verifiedEpoch = useRef<number | null>(null);
  const changeLockState = useCallback(
    (state: "hidden" | "visible" | "idle") => {
      const epoch = ++lockEpoch.current;
      if (state !== "idle") setBackgroundMaskActive(true);
      lockEvents.current = lockEvents.current
        .then(async () => {
          const locked = await port.setAppLockState(state);
          if (typeof locked !== "boolean") throw new Error("applock_unavailable");
          if (locked) setIsAppLocked(true);
          if (
            epoch === lockEpoch.current &&
            state !== "hidden" &&
            document.visibilityState === "visible"
          ) {
            setBackgroundMaskActive(false);
          }
        })
        .catch(() => {
          setIsAppLocked(true);
          setAppLockLoaded("error");
        });
    },
    [port],
  );
  const loadAppLock = useCallback(async () => {
    ++lockEpoch.current;
    const generation = ++appLockSaveRef.current.readGeneration;
    setAppLockLoaded("pending");
    try {
      const config = await readStartupLock(
        async () => {
          await lockEvents.current;
          await appLockSaveRef.current.chain;
          return port.getAppLockConfig();
        },
        () => {
          if (generation === appLockSaveRef.current.readGeneration)
            setAppLockLoaded((current) => (current === "pending" ? "slow" : current));
        },
      );
      if (generation !== appLockSaveRef.current.readGeneration) return;
      setAppLock(config);
      setIsAppLocked(config.enabled && config.hasPin);
      setBackgroundMaskActive(
        document.visibilityState === "hidden" && (config.enabled || config.privacyMaskOnBackground),
      );
      setAppLockLoaded("ready");
    } catch {
      if (generation === appLockSaveRef.current.readGeneration) setAppLockLoaded("error");
    }
  }, [port]);
  const [circleDraftQuote, setCircleDraftQuote] = useState<{
    quote: string;
    bookTitle: string;
    bookAuthor: string;
  } | null>(null);
  const [salonDraftText, setSalonDraftText] = useState<string | null>(null);
  const [readerShare, setReaderShare] = useState<ShareTicket | null>(null);
  const [readerShares] = useState(() =>
    createReaderShare(
      setReaderShare,
      () => accountGeneration.current,
      () => !!currentSession.current?.authenticated && !changingSession.current,
    ),
  );
  const shareLogin = readerShare?.phase === "auth" ? readerShare : null;
  const showAuthModal = authModalOpen || shareLogin !== null;
  const [askboxFocus, setAskboxFocus] = useState<AskboxFocusTarget | null>(null);

  const effectiveTheme = deriveEffectiveTheme({
    themePreference: appearance.themePreference,
    systemTheme,
    extraDim: typography.extraDim,
  });
  const isDark = effectiveTheme === "dark";
  const presentationMode =
    appearance.themePreference === "system" && typography.extraDim === 0
      ? "system"
      : effectiveTheme;

  const privateScreen = appLockLoaded !== "ready" || isAppLocked || backgroundMaskActive;
  const privacy = useRef(privateScreen);
  const surface = useSyncExternalStore(subscribeSurface, noticeSurface, () => "shell");
  const reading = !!openBookId || surface === "library";
  const committedReading = useRef(reading);
  const readingNow = useCallback(
    () => !!reader.current || committedReading.current || libraryReaderOpen(),
    [],
  );
  const cloudSampler = useMemo(
    () =>
      progressSampler<Cloud | null>((sample) => {
        if (sample === cloudHead.current) setCloud(sample);
      }),
    [],
  );
  const librarySampler = useMemo(
    () =>
      progressSampler<LibraryOpProgress | null>((sample) => {
        if (sample === libraryHead.current) setLibraryOp(sample);
      }),
    [],
  );
  useLayoutEffect(() => {
    privacy.current = privateScreen;
    committedReading.current = reading;
    if (privateScreen || reading || surface === "hidden") {
      focusRequest.current = null;
      setToasts((items) => withoutToasts(items, isSyncToast));
    }
    if (privateScreen) {
      cloudSampler.cancel();
      librarySampler.cancel();
    }
  }, [privateScreen, reading, surface, cloudSampler, librarySampler]);

  const pushToast = useCallback((toast: ToastItem) => {
    setToasts((items) => [...items.filter((item) => item.id !== toast.id).slice(-2), toast]);
  }, []);
  const notify = useCallback(
    (message: string, tone: ToastItem["tone"] = "neutral") => {
      const id = `t_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      pushToast({ id, message, tone });
    },
    [pushToast],
  );
  const reportSyncFailure = useCallback(() => {
    ++failureRevision.current;
    setToasts((items) => withoutToasts(items, (item) => item.id === "sync-done"));
    setSyncFailure((previous) => previous ?? { kind: "error", text: "云盘同步失败" });
  }, []);
  const acceptCloudStatus = useCallback((next: ByosStatus) => {
    checkConflictsOnReturn.current = false;
    readingSync.current.retryAt = Math.max(next.retryAt ?? 0, retryDeadline(next.latestAttempt));
    setByos(withSyncPreference(next));
    setSyncConflict((previous) =>
      next.connected && next.conflicts.length
        ? (previous ?? { kind: "conflict", text: "同步有冲突待处理" })
        : null,
    );
  }, []);
  const readerSyncNotice = !reading || privateScreen || surface === "hidden" ? null : cloudIssue;
  useEffect(() => {
    // Both readers mount this line only after the reserved header passes their
    // clearance checks. Passing a notice to a hidden header is not delivery.
    if (!readerSyncNotice || delivered.current.has(readerSyncNotice)) return;
    const check = () => {
      if (document.hidden || privacy.current) return;
      const line = document.querySelector(
        `.reader-running .reader-sync-warning[data-kind="${readerSyncNotice.kind}"]`,
      );
      if (line?.getClientRects().length && !line.closest('[aria-hidden="true"], [inert]')) {
        delivered.current.add(readerSyncNotice);
        stop();
      }
    };
    const frame = requestAnimationFrame(check);
    const events = ["pointerdown", "keydown", "beforetoggle"];
    function stop() {
      cancelAnimationFrame(frame);
      for (const name of events) document.removeEventListener(name, check, true);
    }
    for (const name of events) document.addEventListener(name, check, true);
    return stop;
  }, [readerSyncNotice]);

  const updater = useAppUpdater({
    port,
    onNotify: notify,
    onOpenExternalUrl: (url) => port.openExternalUrl(url),
    enabled: appLockLoaded === "ready" && !isAppLocked,
    readingActive: Boolean(openTarget),
  });
  const canDownloadUpdate =
    nativePlatform() !== "ios" && updater.info?.canInAppDownload && !updater.downloadFallback;
  const updateControls = {
    updatePrefs: updater.prefs,
    onUpdateUpdatePrefs: updater.updatePrefs,
    ...(canDownloadUpdate && { onOpenUpdateModal: () => updater.setModalOpen(true) }),
    updateDownloadedVersion: updater.downloadedVersion,
    onInstallDownloadedUpdate: updater.installDownloaded,
  };

  const { loadBookTypography, clearBookTypography, ...bookType } = useBookTypography(
    port,
    typography,
    accountGeneration,
    deniedLocalIds,
    notify,
  );
  // Keep persisted overrides untouched. Project each scope before merging so a
  // removed book-specific face falls back to its sibling, not the global face.
  const fontHints = useRef<string[] | undefined>(undefined);
  const rawBook = bookType.bookTypographyOverride;
  const bookFontHint = useRef(rawBook);
  useLayoutEffect(() => {
    bookFontHint.current = rawBook;
    if (fontHints.current)
      fontHints.current = collectPreferredFontIds(
        rawBook,
        typography,
        loadDeviceTypographyOverride(),
      );
  }, [rawBook, typography]);
  const displayTypography = useMemo(() => {
    const key = typography.typographyV2?.font?.family ?? typography.fontKey;
    const family = resolveFontAlias(customFonts, key);
    if (family === key) return typography;
    const fields = typography.typographyV2 ?? { version: 2 as const };
    return {
      ...typography,
      fontKey: family,
      typographyV2: { ...fields, font: { ...fields.font, family } },
    };
  }, [customFonts, typography]);
  const displayBook = useMemo(() => {
    const key = rawBook?.typographyV2?.font?.family ?? rawBook?.fontFamily;
    if (!rawBook || !key) return rawBook;
    const family = resolveFontAlias(customFonts, key);
    if (family === key) return rawBook;
    const fields = bookFields(rawBook);
    return {
      ...rawBook,
      fontFamily: family,
      typographyV2: { ...fields, font: { ...fields.font, family } },
    };
  }, [customFonts, rawBook]);
  const displayPrefs = useMemo(
    () =>
      displayBook === rawBook && displayTypography === typography
        ? bookType.prefs
        : resolveTypography(displayTypography, displayBook),
    [bookType.prefs, displayBook, rawBook, displayTypography, typography],
  );
  const effectivePublisherEdits = useMemo(
    () => publisherEdits(displayTypography, displayBook),
    [displayTypography, displayBook],
  );
  const posts = useMemo(() => Object.values(salonByKind).flat(), [salonByKind]);
  const wishes = useWishList(port, accountGeneration, changingSession, deniedBooks, notify, {
    lobby: lobbyBooks,
    shelf: books,
    feed: circleFeed,
    posts,
    works: libraryWorks,
  });
  const { resetAccount: resetWishAccount, resetOverlays: resetWishes } = wishes;

  const offerRetry = useCallback(
    (id: string, message: string, retry: () => void) => {
      const toast: ToastItem = {
        id,
        message,
        tone: "error",
        actionLabel: "重试",
        onAction: retry,
      };
      if (isSyncToast(toast) && (readingNow() || privacy.current || document.hidden)) return;
      pushToast(toast);
    },
    [pushToast, readingNow],
  );

  // A failed read keeps the last good value. Its retry never replays a write.
  const read = useCallback(
    async function load<T>(
      id: string,
      message: string,
      fetchValue: () => Promise<T>,
      commit: (value: T) => void,
      options?: {
        device?: boolean;
        section?: "room" | "circle";
        onState?: (state: "loading" | "ready" | "error") => void;
        retry?: () => void;
      },
    ): Promise<boolean> {
      const owner = options?.device ? deviceRequests.current : requests.current;
      const request = Symbol(id);
      owner.set(id, request);
      const current = () => owner.get(id) === request;
      const section = options?.section;
      if (section) setListIssues((prev) => ({ ...prev, [section]: undefined }));
      options?.onState?.("loading");
      try {
        const value = await fetchValue();
        if (current()) {
          commit(value);
          options?.onState?.("ready");
          setToasts((items) => withoutToasts(items, (item) => item.id === id));
        }
        return true;
      } catch (error) {
        if (!current()) return true;
        options?.onState?.("error");
        const failure = section ? listFailure(error) : undefined;
        if (section && failure) setListIssues((prev) => ({ ...prev, [section]: failure.issue }));
        offerRetry(id, failure?.message ?? message, () => {
          if (!current()) return;
          if (options?.retry) options.retry();
          else void load(id, message, fetchValue, commit, options);
        });
        return false;
      }
    },
    [offerRetry],
  );

  const chromeController = useMemo(() => createReaderChrome(port, nativePlatform()), [port]);
  const setReaderDrawerBlocking = useCallback(
    (blocked: boolean) => {
      volumeTurnBlockedRef.current = blocked;
      void chromeController.block(blocked);
    },
    [chromeController],
  );

  // Bind Android 16 predictive-back bridge & root tab/modal unwind handlers
  useEffect(() => bindNativeBackBridge(), []);
  useBackHandler(activeTab !== "shelf" && !openBookId, () => {
    if (pendingBook.current) cancelPendingOpen();
    visitTab("shelf");
  });
  useBackHandler(globalSearchOpen, () => setGlobalSearchOpen(false));
  useBackHandler(authModalOpen, () => authModalRef.current?.requestClose());
  useBackHandler(appLockLoaded !== "ready" || isAppLocked || backgroundMaskActive, () => {});

  // Reflect theme, paper & paper-mist onto DOM + <meta name="color-scheme"> per modern-web-guidance
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.dataset.paper = appearance.interfacePaper;
    root.dataset.mist = appearance.paperMist ? "on" : "off";
    const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
    if (presentationMode === "system") root.removeAttribute("data-theme");
    else root.dataset.theme = presentationMode;
    if (meta) meta.content = presentationMode === "system" ? "light dark" : presentationMode;
    chromeController.shell(resolveShellSurfaceHex(appearance.interfacePaper, isDark), !isDark);
  }, [appearance.interfacePaper, appearance.paperMist, presentationMode, isDark, chromeController]);

  // Listen for OS theme and background privacy changes.
  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onMq = (e: MediaQueryListEvent) => setSystemTheme(e.matches ? "dark" : "light");
    mq.addEventListener("change", onMq);

    const onVis = () => {
      const hidden = document.visibilityState === "hidden";
      if (appLock.enabled && appLock.hasPin) {
        // Cover the previous frame synchronously. Only the newest foreground result can uncover it.
        flushSync(() => changeLockState(hidden ? "hidden" : "visible"));
      } else if (appLock.privacyMaskOnBackground) {
        flushSync(() => setBackgroundMaskActive(hidden));
      }
      if (!hidden) {
        setSystemTheme(mq.matches ? "dark" : "light");
        chromeController.retryShell?.();
      }
    };
    document.addEventListener("visibilitychange", onVis);

    return () => {
      mq.removeEventListener("change", onMq);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [
    appLock.privacyMaskOnBackground,
    appLock.enabled,
    appLock.hasPin,
    changeLockState,
    chromeController,
  ]);

  useEffect(() => {
    const { enabled, hasPin, idleLockSeconds } = appLock;
    if (!enabled || !hasPin || isAppLocked || idleLockSeconds <= 0) return;
    const timeout = idleLockSeconds * 1000;
    let deadline = Date.now() + timeout;
    let timer: number;
    const check = () => {
      window.clearTimeout(timer);
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        setIsAppLocked(true);
        changeLockState("idle");
      } else timer = window.setTimeout(check, remaining);
    };
    const activity = () => {
      if (Date.now() >= deadline) check();
      else deadline = Date.now() + timeout;
    };
    const events = ["pointerdown", "keydown", "touchstart", "wheel"];
    for (const name of events)
      window.addEventListener(name, activity, { capture: true, passive: true });
    document.addEventListener("visibilitychange", check);
    check();
    return () => {
      window.clearTimeout(timer);
      for (const name of events) window.removeEventListener(name, activity, true);
      document.removeEventListener("visibilitychange", check);
    };
  }, [appLock.enabled, appLock.hasPin, appLock.idleLockSeconds, isAppLocked, changeLockState]);

  const refreshGroups = useCallback(
    (dirty = false) =>
      coalesce(
        pendingReads.current,
        "groups",
        String(accountGeneration.current),
        () => read("groups", "书架分组刷新失败", () => port.listShelfGroups(), setGroups),
        dirty,
      ),
    [port, read],
  );
  const refreshShelf = useCallback(
    function reloadShelf(dirty = false): Promise<boolean> {
      return coalesce(
        pendingReads.current,
        "shelf",
        String(accountGeneration.current),
        () =>
          read(
            "shelf",
            "书架刷新失败",
            async () => ({ session: reader.current, items: await port.listShelfBooks() }),
            ({ session, items }) => {
              if (pendingReads.current.get("shelf")?.dirty) return;
              const visible = items.filter(
                (book) =>
                  book.origin === "local" ||
                  (currentSession.current?.authenticated &&
                    !isWithdrawn(book, deniedBooks.current)),
              );
              // A read started before this reader opened cannot retire its session.
              const live = reader.current;
              if (live && live !== session && !visible.some((book) => book.id === live.book.id)) {
                void reloadShelf(true);
                return;
              }
              setBooks(visible);
            },
            { onState: setShelfLoadState, retry: () => void reloadShelf() },
          ),
        dirty,
      );
    },
    [port, read],
  );

  const refreshFonts = useCallback(() => {
    const preferredIds = fontHints.current;
    return read(
      "fonts",
      "本机字体读取失败",
      () => port.listCustomFonts(preferredIds),
      publishFonts,
      {
        device: true,
      },
    );
  }, [port, read, publishFonts]);

  // The importer emits one event per spine. Batch annotation reads across a burst,
  // but publish a refreshed visible chapter as soon as its new window is bound.
  const upgradeTimer = useRef<number | undefined>(undefined);
  const refreshUpgradedBook = useCallback(
    (bookId: string, indices: readonly number[]) => {
      const current = reader.current;
      if (
        !current ||
        current.book.id !== bookId ||
        current.book.origin !== "local" ||
        current.reparsing
      )
        return;
      const source = current.window;
      const owner = accountGeneration.current;
      const live = () =>
        reader.current === current &&
        !current.reparsing &&
        owner === accountGeneration.current &&
        !changingSession.current;
      // A rebuild can emit one event per spine item, including non-resident ones.
      // Catalog-aware windows need one fresh open after the burst, even for an empty diff.
      const reopen =
        source.logicalToc !== undefined ||
        source.semanticGeneration !== undefined ||
        !indices.length;
      if (!reopen) {
        for (const index of new Set(indices)) {
          void source
            .refreshChapter(index)
            .then((chapter) => {
              if (
                !chapter ||
                !live() ||
                current.window !== source ||
                chapter.windowInvalidated?.aborted
              )
                return;
              retainChapterAnchor.current?.(index);
              syncReaderWindow(current);
            })
            .catch(() => {}); // Keep the old window usable if the replacement failed.
        }
      }
      window.clearTimeout(upgradeTimer.current);
      const timer = window.setTimeout(() => {
        const latest = () => live() && upgradeTimer.current === timer;
        if (!latest() || current.window !== source) return;
        if (reopen) {
          const replacement = new BookWindow(port, bookId);
          void replaceReaderWindow(current, replacement, latest).catch(() => {
            // Leave the current snapshot intact on a failed background read.
          });
        }
        const marksRequest = requests.current.get("marks");
        const bookmarksRequest = requests.current.get("bookmarks");
        void port
          .listMarks(bookId)
          .then((items) => {
            if (latest() && requests.current.get("marks") === marksRequest) {
              setMarks((previous) => [
                ...previous.filter((mark) => mark.bookId !== bookId),
                ...items,
              ]);
            }
          })
          .catch(() => {});
        void port
          .listBookmarks(bookId)
          .then((items) => {
            if (latest() && requests.current.get("bookmarks") === bookmarksRequest)
              setOpenBookmarks(items);
          })
          .catch(() => {});
      }, 120);
      upgradeTimer.current = timer;
    },
    [port, replaceReaderWindow, syncReaderWindow],
  );

  const refreshWatchRoots = useCallback(
    () =>
      read("watchRoots", "文件夹列表刷新失败", () => port.listWatchRoots(), setWatchRoots, {
        device: true,
      }),
    [port, read],
  );

  useEffect(() => {
    if (!isTauriRuntime() || appLockLoaded !== "ready" || isAppLocked) return;
    let disposed = false;
    const listen = import("@tauri-apps/api/event")
      .then((events) =>
        events.listen("ps-shelf-changed", () => {
          if (disposed) return;
          void refreshShelf(true);
          void refreshGroups(true);
          void refreshWatchRoots();
        }),
      )
      .catch(() => undefined);
    const upgraded = import("@tauri-apps/api/event")
      .then((events) =>
        events.listen<{ bookId: string; chapterIndices: number[] }>(
          "ps-book-upgraded",
          ({ payload }) => {
            if (disposed || !Array.isArray(payload?.chapterIndices)) return;
            if (pendingBook.current?.id === payload.bookId) upgradedWhileOpening.current = true;
            refreshUpgradedBook(payload.bookId, payload.chapterIndices);
          },
        ),
      )
      .catch(() => undefined);
    return () => {
      disposed = true;
      window.clearTimeout(upgradeTimer.current);
      upgradeTimer.current = undefined;
      void upgraded.then((unlisten) => unlisten?.());
      void listen.then((unlisten) => unlisten?.());
    };
  }, [
    appLockLoaded,
    isAppLocked,
    refreshShelf,
    refreshGroups,
    refreshWatchRoots,
    refreshUpgradedBook,
  ]);

  const clearLibrary = useCallback(() => {
    libraryHead.current = null;
    librarySampler.push(null, true);
    setHiddenLibraryId(null);
  }, [librarySampler]);

  const finishFolderScan = useCallback(
    (scan: FolderScanRun, cancelled = false) => {
      // The cancel response, progress event and scan promise can finish in any order.
      if (activeFolderScan.current !== scan) return;
      activeFolderScan.current = null;
      lastFinishedScan.current = scan;
      importBusy.current = false;
      setImportingNote(null);
      if (libraryHead.current?.kind === "scan") clearLibrary();
      if (cancelled) notify("已取消文件夹扫描");
    },
    [clearLibrary, notify],
  );

  useEffect(() => {
    if (privateScreen) {
      setFtsPendingBooks(0);
      return;
    }
    const current = () => accountVersion === accountGeneration.current && !changingSession.current;
    if (libraryHead.current) setLibraryOp(libraryHead.current);
    const finishedBeforeRead = lastFinishedScan.current;
    const stopLibrary = observeJob<LibraryOpProgress | null>(
      (listener) => port.onLibraryOpProgress?.(listener),
      () =>
        port
          .getLibraryOpState?.()
          .then((op) =>
            op?.kind === "scan" && finishedBeforeRead !== lastFinishedScan.current ? null : op,
          ),
      (progress) => {
        if (!current()) return;
        if (!progress) return clearLibrary();
        const prior = libraryHead.current;
        const scan = activeFolderScan.current;
        const terminal = progress.phase === "done" || progress.phase === "cancelled";
        if (progress.kind === "scan" && progress.opId) {
          if (progress.opId === lastFinishedScan.current?.opId && (scan || !terminal)) return;
          if (scan?.opId && scan.opId !== progress.opId) return;
          if (scan && !terminal) scan.opId = progress.opId;
        }
        const sameKind = prior?.kind === progress.kind;
        const id = progress.opId || (sameKind ? prior?.opId : null);
        const finished = completedOps.current;
        if (id && finished.has(id)) return;
        if (terminal) {
          if (!id) return;
          finished.add(id);
          if (finished.size > 32) finished.delete(finished.values().next().value!);
          if (progress.phase === "cancelled" && progress.kind === "scan" && scan)
            finishFolderScan(scan, true);
          if (prior?.opId === id) clearLibrary();
          void refreshShelf(true);
          void refreshGroups(true);
          return;
        }
        const opId = id || "local:" + ++librarySequence.current;
        const next = progress.opId ? progress : { ...progress, opId };
        if (prior?.opId !== opId) setHiddenLibraryId(null);
        libraryHead.current = next;
        librarySampler.push(
          next,
          !sameKind ||
            prior?.opId !== opId ||
            prior.phase !== next.phase ||
            prior.cancellable !== next.cancellable,
        );
      },
    );
    const stopIndex = observeJob<LibraryFtsStatus>(
      (listener) => port.onLibraryFtsProgress?.(listener),
      () => port.getLibraryFtsStatus?.(),
      ({ pendingBooks }) => {
        if (!current()) return;
        const count = Number.isFinite(pendingBooks) ? Math.max(0, Math.floor(pendingBooks)) : 0;
        setFtsPendingBooks(count);
        if (count > 0) indexRun.current = true;
        else if (indexRun.current) {
          indexRun.current = false;
          setSuppressIndex(false);
        }
      },
    );
    return () => {
      librarySampler.cancel();
      stopLibrary();
      stopIndex();
    };
  }, [
    accountVersion,
    privateScreen,
    port,
    refreshGroups,
    refreshShelf,
    finishFolderScan,
    clearLibrary,
    librarySampler,
  ]);

  const refreshCloudStatus = useCallback(
    () => read("cloudStatus", "云盘状态读取失败", () => port.getByosStatus(), acceptCloudStatus),
    [acceptCloudStatus, port, read],
  );

  const showCloud = useCallback(
    (next: Cloud | null) => {
      const previous = cloudHead.current;
      if (previous === next) return;
      if (previous && previous.id !== next?.id) {
        ledger.current.retire(previous.id);
        focusRequest.current = null;
        setToasts((items) => withoutToasts(items, (item) => item.id === "sync-tucked"));
      }
      cloudHead.current = next;
      const immediate =
        !next ||
        !previous ||
        previous.id !== next.id ||
        previous.tucked !== next.tucked ||
        previous.stop !== next.stop ||
        previous.progress.phase !== next.progress.phase ||
        previous.progress.queued !== next.progress.queued ||
        previous.progress.cancellable !== next.progress.cancellable;
      if (!privacy.current || !next) cloudSampler.push(next, immediate);
    },
    [cloudSampler],
  );

  const resetCloud = useCallback(() => {
    showCloud(null);
    ledger.current = createCloudLedger();
    syncInFlight.current = null;
    failureRevision.current = 0;
    checkConflictsOnReturn.current = false;
    focusRequest.current = null;
    setOpenCloudSyncNonce(0);
    setSyncFailure(null);
    setSyncConflict(null);
    setToasts((items) => withoutToasts(items, isSyncToast));
  }, [showCloud]);

  useEffect(() => {
    if (appLockLoaded !== "ready") return;
    let disposed = false;
    let revision = 0;
    let readingState = false;
    let again = false;
    const jobs = ledger.current;
    const sequences = jobs.active;
    const current = () =>
      !disposed &&
      accountVersion === accountGeneration.current &&
      connectionVersion === byosConnectionGeneration.current &&
      !changingSession.current;
    if (!privateScreen && current()) {
      setCloud(cloudHead.current);
      if (checkConflictsOnReturn.current) void refreshCloudStatus();
    }

    function receive(progress: ByosSyncProgress, snapshot = false, queueEntry = false) {
      if (!current()) return;
      const { jobId, seq, phase } = progress;
      if (typeof jobId !== "string" || !jobId.trim() || !Number.isSafeInteger(seq) || seq < 0)
        return;
      const head = cloudHead.current;
      const known = sequences.get(jobId) ?? jobs.retired.get(jobId);
      // Idle closes progress only. A retired job can still report a newer
      // outcome, even when the live head has advanced past its sequence.
      if (["completed", "cancelled", "failed", "partial"].includes(phase)) {
        if (!known) {
          if (!snapshot) void reconcile();
          return;
        }
        if (known.terminalSeen || seq <= known.lastFiniteSeq) return;
        known.terminalSeen = true;
        known.lastFiniteSeq = seq;
        jobs.retire(jobId);
        if (head?.id === jobId) {
          revision++;
          jobs.newestHeadSeq = Math.max(jobs.newestHeadSeq, seq);
          showCloud(null);
        }
        if (phase === "failed") {
          reportSyncFailure();
          if (!privacy.current) void refreshCloudStatus();
        }
        if (phase === "partial") {
          if (privacy.current) checkConflictsOnReturn.current = true;
          else void refreshCloudStatus();
        }
        // A late outcome is not evidence that a different live head changed.
        if (!snapshot && (!head || head.id === jobId)) void reconcile();
        return;
      }
      if (jobs.retired.has(jobId) || (known && seq < known.lastFiniteSeq)) return;
      // A queue event may be the only evidence of this job before an idle snapshot.
      if (progress.queued === true && head?.id !== jobId && (!known || seq > known.lastFiniteSeq)) {
        sequences.set(jobId, { lastFiniteSeq: seq, terminalSeen: false });
        if (!snapshot) revision++;
      }
      if (queueEntry) return;
      if (!snapshot && (progress.queued || (head && head.id !== jobId))) {
        void reconcile();
        return;
      }
      if (!snapshot && seq <= jobs.newestHeadSeq) return;
      if (head?.id === jobId && seq <= head.progress.seq) return;
      sequences.set(jobId, { lastFiniteSeq: seq, terminalSeen: false });
      jobs.newestHeadSeq = Math.max(jobs.newestHeadSeq, seq);
      revision++;
      showCloud(
        head?.id === jobId
          ? { ...head, progress }
          : { id: jobId, progress, tucked: false, stop: "idle" },
      );
    }

    async function reconcile() {
      if (!current() || privacy.current || !port.getByosSyncState) return;
      if (readingState) {
        again = true;
        return;
      }
      readingState = true;
      const before = revision;
      try {
        const state = await port.getByosSyncState();
        if (!current() || before !== revision) return;
        if (state?.progress) receive(state.progress, true);
        else showCloud(null);
        const queued = new Set<string>();
        for (const progress of state?.queue ?? []) {
          queued.add(progress.jobId);
          receive(progress, true, true);
        }
        for (const id of sequences.keys()) {
          if (id !== cloudHead.current?.id && !queued.has(id)) jobs.retire(id);
        }
      } catch {
        // A failed snapshot is not evidence that the job ended.
      } finally {
        readingState = false;
        if (again) {
          again = false;
          void reconcile();
        }
      }
    }
    const stop = port.onByosSyncProgress?.((progress) => receive(progress));
    reconcileSync.current = reconcile;
    void reconcile();
    const poll = window.setInterval(() => {
      if (cloudHead.current && !document.hidden) void reconcile();
    }, 2500);
    const visible = () => {
      if (!document.hidden) void reconcile();
    };
    window.addEventListener("focus", visible);
    document.addEventListener("visibilitychange", visible);
    return () => {
      disposed = true;
      stop?.();
      cloudSampler.cancel();
      window.clearInterval(poll);
      reconcileSync.current = () => {};
      window.removeEventListener("focus", visible);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [
    accountVersion,
    connectionVersion,
    appLockLoaded,
    privateScreen,
    port,
    showCloud,
    cloudSampler,
    refreshCloudStatus,
    reportSyncFailure,
  ]);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    const connection = networkConnection();
    const changed = () => {
      void port.byosNetworkChanged().catch(() => {});
    };
    window.addEventListener("online", changed);
    connection?.addEventListener("change", changed);
    return () => {
      window.removeEventListener("online", changed);
      connection?.removeEventListener("change", changed);
    };
  }, [port]);

  const cancelLibraryOp = useCallback(() => {
    const scan = activeFolderScan.current;
    void port
      .cancelLibraryImport?.()
      .then(({ cancelled }) => {
        if (cancelled && scan) finishFolderScan(scan, true);
      })
      .catch(() => {
        if (scan === activeFolderScan.current) notify("取消失败，请重试", "error");
      });
  }, [finishFolderScan, notify, port]);

  const cancelByosBackground = useCallback(async () => {
    const head = cloudHead.current;
    const current = () =>
      accountVersion === accountGeneration.current &&
      connectionVersion === byosConnectionGeneration.current &&
      !changingSession.current &&
      cloudHead.current?.id === head?.id;
    if (
      !head ||
      !current() ||
      privacy.current ||
      head.id !== cloud?.id ||
      head.stop !== "idle" ||
      !head.progress.cancellable
    )
      return;
    showCloud({ ...head, stop: "requesting" });
    try {
      const result = await port.cancelByosSync(head.id);
      const latest = cloudHead.current;
      if (!current() || !latest || latest.stop !== "requesting") return;
      if (result.state === "already_finished") showCloud(null);
      else {
        showCloud({ ...latest, stop: result.cancelled ? "stopping" : "idle" });
        if (result.state === "committing") notify("正在完成最后提交…");
      }
      reconcileSync.current();
      return result;
    } catch (error) {
      const latest = cloudHead.current;
      if (!current() || !latest || latest.stop !== "requesting") return;
      if (importErrorCode(error) === "byos_sync_cancelled") {
        showCloud(null);
        reconcileSync.current();
        return;
      }
      showCloud({ ...latest, stop: "idle" });
      // The initiating surface owns the error and may have already settled its sync.
      throw error;
    }
  }, [accountVersion, connectionVersion, cloud?.id, showCloud, notify, port]);

  // A reconnect can change the cloud destination without changing the app account.
  const captureByosOwner = useCallback(() => {
    const account = accountGeneration.current;
    const connection = byosConnectionGeneration.current;
    return () =>
      account === accountGeneration.current &&
      connection === byosConnectionGeneration.current &&
      !changingSession.current;
  }, []);

  const cancelSmartByosSync = useCallback(() => {
    readingSync.current.clear();
  }, []);

  useEffect(() => {
    const mode = byos.syncPolicy?.autoSyncMode ?? (byos.autoSyncOnLaunch ? "smart" : "off");
    smartByosEnabled.current = byos.connected && !byos.conflicts.length && mode === "smart";
    if (!smartByosEnabled.current) cancelSmartByosSync();
  }, [byos, cancelSmartByosSync]);
  useEffect(
    () => () => {
      smartByosEnabled.current = false;
      cancelSmartByosSync();
    },
    [cancelSmartByosSync],
  );
  useEffect(() => {
    const onOnline = () => readingSync.current.resume();
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, []);

  const invalidateByosConnection = useCallback(() => {
    cancelSmartByosSync();
    readingSync.current.lastAuto = 0;
    readingSync.current.retryAt = 0;
    setConnectionVersion(++byosConnectionGeneration.current);
    requests.current.delete("cloudStatus");
    const pending = driveAttempt.current;
    driveAttempt.current = null;
    resetCloud();
    if (pending && !pending.finishing)
      void (pending.provider === "onedrive" ? port.cancelOneDriveAuth : port.byosGdriveCancelAuth)(
        pending.nonce,
      ).catch(() => {});
  }, [cancelSmartByosSync, port, resetCloud]);

  const refreshMarks = useCallback(() => {
    if (changingSession.current || currentSession.current === undefined)
      return Promise.resolve(false);
    return read(
      "marks",
      "笔记刷新失败",
      () => port.listMarks(),
      (items) => {
        setMarks(
          items.filter(
            (mark) =>
              mark.partition === "personal" ||
              !mark.bookId ||
              !deniedLocalIds.current.has(mark.bookId),
          ),
        );
      },
    );
  }, [port, read]);

  // Writes during an aggregate read require one trailing read, never a stale commit.
  const refreshStats = useCallback(
    function refresh(): Promise<boolean> {
      if (changingSession.current || currentSession.current === undefined)
        return Promise.resolve(false);
      const state = statsRead.current;
      if (!state.dirty) return Promise.resolve(true);
      return coalesce(pendingReads.current, "stats", "", async () => {
        while (state === statsRead.current && !changingSession.current) {
          const version = state.version;
          try {
            const value = await port.getReadingStats();
            if (state !== statsRead.current || changingSession.current) return true;
            if (version !== state.version) continue;
            state.dirty = false;
            setStats(value);
            setToasts((items) => withoutToasts(items, (item) => item.id === "stats"));
            return true;
          } catch {
            if (state !== statsRead.current || changingSession.current) return true;
            if (version !== state.version) continue;
            offerRetry("stats", "阅读统计刷新失败", () => {
              if (state === statsRead.current) void refresh();
            });
            return false;
          }
        }
        return true;
      });
    },
    [offerRetry, port],
  );

  const profileVisible = useRef(false);
  const invalidateStats = useCallback(() => {
    ++statsRead.current.version;
    statsRead.current.dirty = true;
    if (profileVisible.current) void refreshStats();
  }, [refreshStats]);
  const refreshStorage = useCallback(() => {
    void read("storage", "存储用量刷新失败", () => port.getStorageUsage(), setStorage);
  }, [port, read]);

  useEffect(() => {
    profileVisible.current = activeTab === "profile" && !openBookId;
    if (profileVisible.current) {
      void refreshStats();
      refreshStorage();
    }
  }, [activeTab, openBookId, refreshStats, refreshStorage, accountVersion]);

  const refreshPartition = useCallback(
    async (dirty = false) => {
      if (changingSession.current) return;
      // Native aggregates include the active account as well as personal books.
      if (currentSession.current === undefined) {
        await refreshShelf(dirty);
        return;
      }
      invalidateStats();
      await Promise.all([
        refreshShelf(dirty),
        refreshMarks(),
        refreshStats(),
        ...(profileVisible.current
          ? [read("storage", "存储用量刷新失败", () => port.getStorageUsage(), setStorage)]
          : []),
      ]);
    },
    [port, read, refreshMarks, refreshShelf, refreshStats, invalidateStats],
  );
  const refreshAllLocal = useCallback(
    async function reloadLocal(launch = false): Promise<void> {
      // Local preferences and the lock must not wait for session verification.
      typeSaver.flush();
      const results = await Promise.allSettled([
        readSetting(appearanceSaveRef.current, () => port.getAppearancePrefs(), setAppearance),
        readSetting(
          typographySaveRef.current,
          () => port.getTypographyPrefs(),
          (value) => {
            const device = loadDeviceTypographyOverride();
            savedTypography.current = restoreDeviceReading(value);
            fontHints.current = collectPreferredFontIds(
              bookFontHint.current,
              value,
              device.font?.family,
            );
            setTypography(savedTypography.current);
          },
        ).then(refreshFonts),
        Promise.all([
          refreshWatchRoots(),
          launch ? undefined : refreshPartition(true),
          launch ? undefined : refreshGroups(true),
        ]),
        launch
          ? undefined
          : readSetting(appLockSaveRef.current, () => port.getAppLockConfig(), setAppLock).catch(
              () => {
                setAppLockLoaded("error");
              },
            ),
        launch ? undefined : refreshCloudStatus(),
      ]);
      if (results.some((result) => result.status === "rejected")) {
        offerRetry("local", "部分本机设置读取失败", () => void reloadLocal(launch));
      }
    },
    [
      typeSaver,
      offerRetry,
      port,
      refreshFonts,
      refreshCloudStatus,
      refreshGroups,
      refreshPartition,
      refreshWatchRoots,
    ],
  );

  // Cursor requests fetch just the next page. Older native clients only return hasMore.
  const refreshCircle = useCallback(
    function refresh(
      older = false,
      filter = circleQuery.current.query.filter,
      sort = circleQuery.current.query.sort,
    ): Promise<boolean> {
      if (!currentSession.current?.authenticated || changingSession.current)
        return Promise.resolve(true);
      const previous = circleQuery.current.query;
      if (previous.filter !== filter || previous.sort !== sort) {
        circleQuery.current = timeline({ filter, sort });
        setCircleFeed([]);
        setCircleHasMore(false);
        older = false;
      }
      const state = circleQuery.current;
      const cursor = older ? (state.nextCursor ?? undefined) : state.pages === 1 ? null : undefined;
      const pages = older ? state.pages + 1 : state.pages;
      return coalesce(
        pendingReads.current,
        "circle",
        JSON.stringify([filter, sort, pages, cursor]),
        () => {
          const generation = ++state.generation;
          return read(
            "circle",
            "书友圈刷新失败",
            () => port.listCircleFeed(filter, cursor ? 1 : pages, sort, cursor),
            ({ items, hasMore, nextCursor }) => {
              if (state !== circleQuery.current || generation !== state.generation) return;
              setCircleHasMore(commitTimelinePage(state, pages, cursor, nextCursor, hasMore));
              const visible = items.filter(
                (entry) =>
                  !deniedBooks.current.has(`booklist:${entry.id}`) &&
                  (!entry.coReadingSlug ||
                    !deniedBooks.current.has(readingKey(entry.coReadingSlug))),
              );
              setCircleFeed((prev) => (cursor ? mergePage(prev, visible) : visible));
            },
            { section: "circle", retry: () => void refresh(older, filter, sort) },
          );
        },
      );
    },
    [port, read],
  );

  const commitLobbyBooks = useCallback((items: readonly CoReadingBookSummary[]) => {
    const denied = deniedBooks.current;
    setLobbyBooks(
      items.filter(
        (book) =>
          book.status !== "taken_down" &&
          !denied.has(readingKey(book.id)) &&
          !denied.has(readingKey(book.slug)),
      ),
    );
  }, []);

  const refreshLobby = useCallback(
    async function reloadLobby(): Promise<boolean> {
      if (changingSession.current) return false;
      const results = await Promise.all([
        coalesce(pendingReads.current, "lobby", "", () =>
          read("lobby", "共读室刷新失败", () => port.listCoReadingLobby(), commitLobbyBooks, {
            section: "room",
            retry: () => void reloadLobby(),
          }),
        ),
        refreshCircle(),
      ]);
      return results.every(Boolean);
    },
    [commitLobbyBooks, port, read, refreshCircle],
  );

  const refreshLibrary = useCallback(
    async function load(edition = libraryRequest.current.requested) {
      if (changingSession.current) return false;
      libraryRequest.current.requested = edition;
      const generation = ++libraryRequest.current.generation;
      const current = () => generation === libraryRequest.current.generation;
      setLibrary((prev) => ({ ...prev, editionLoading: true, editionError: null }));
      setToasts((items) => withoutToasts(items, (item) => item.id === "works"));
      try {
        const works = await port.listLibraryWorks(edition || undefined);
        if (!current()) return true;
        setLibrary({ edition, works, editionLoading: false, editionError: null });
        return true;
      } catch {
        if (!current()) return true;
        const editionError = "文库作品加载失败，请重试";
        setLibrary((prev) => ({ ...prev, editionLoading: false, editionError }));
        offerRetry("works", editionError, () => {
          if (current()) void load(edition);
        });
        return false;
      }
    },
    [offerRetry, port],
  );

  const loadSalon = useCallback(
    async (query = salonQuery.current.query, refreshSpace = false, older = false) => {
      if (changingSession.current) return false;
      const { kind, month, sort } = query;
      const previous = salonQuery.current.query;
      if (previous.kind !== kind || previous.month !== month || previous.sort !== sort) {
        delete feedFetchedAtRef.current.powlshaw;
        salonQuery.current = timeline(query);
        older = false;
        setSalonHasMore((prev) => ({ ...prev, [kind]: undefined }));
      }
      const state = salonQuery.current;
      const cursor = older ? (state.nextCursor ?? undefined) : state.pages === 1 ? null : undefined;
      const pages = older ? state.pages + 1 : state.pages;
      const posts = coalesce(
        pendingReads.current,
        "salon",
        JSON.stringify([kind, month, sort, pages, cursor]),
        async () => {
          const generation = ++state.generation;
          const current = () => state === salonQuery.current && generation === state.generation;
          setSalonLoadingByKind({ folio: false, note: false, thread: false, [kind]: true });
          setSalonErrorByKind((prev) => ({ ...prev, [kind]: null }));
          try {
            const page = await port.listSalonPosts(
              kind,
              month || undefined,
              cursor ? 1 : pages,
              sort,
              cursor,
            );
            if (!current()) return true;
            const { items, hasMore, nextCursor } = page;
            if ("_cache" in page) recordListCache("salon", page._cache);
            setSalonHasMore((previous) => ({
              ...previous,
              [kind]: commitTimelinePage(state, pages, cursor, nextCursor, hasMore),
            }));
            setSalonByKind((prev) => ({
              ...prev,
              [kind]: cursor ? mergePage(prev[kind], items) : items,
            }));
            return true;
          } catch (error) {
            if (!current()) return true;
            const failure = listFailure(error);
            setListIssues((prev) => ({ ...prev, salon: failure.issue }));
            setSalonErrorByKind((prev) => ({ ...prev, [kind]: failure.message }));
            return false;
          } finally {
            if (current()) setSalonLoadingByKind((prev) => ({ ...prev, [kind]: false }));
          }
        },
      );
      if (!refreshSpace) return posts;
      const results = await Promise.all([
        posts,
        read("bulletins", "公告刷新失败", () => port.listBulletins(), setBulletins),
      ]);
      return results.every(Boolean);
    },
    [port, read],
  );

  const warmLobbyCache = useCallback(
    async (canCommit: () => boolean) => {
      try {
        const cached = await port.listCoReadingLobby({ cacheOnly: true });
        if (!canCommit()) return;
        if (cached !== null && !feedDataRef.current.lobbyBooks.length) commitLobbyBooks(cached);
      } catch {
        // A cache miss must leave the last committed lobby rows in place.
      }
    },
    [commitLobbyBooks, port],
  );

  const warmSalonCache = useCallback(
    async (canCommit: () => boolean) => {
      const state = salonQuery.current;
      const { query } = state;
      try {
        const page = await port.listSalonPosts(
          query.kind,
          query.month || undefined,
          1,
          query.sort,
          null,
          { cacheOnly: true },
        );
        if (
          !page ||
          !canCommit() ||
          state !== salonQuery.current ||
          feedDataRef.current.salonByKind[query.kind].length
        )
          return;
        setSalonByKind((previous) => ({ ...previous, [query.kind]: page.items }));
        setSalonHasMore((previous) => ({
          ...previous,
          [query.kind]: commitTimelinePage(state, 1, null, page.nextCursor, page.hasMore),
        }));
        if (page.cache) recordListCache("salon", page.cache);
      } catch {
        // A cache miss must leave the last committed salon rows in place.
      }
    },
    [port, recordListCache],
  );

  const warmBulletinsCache = useCallback(
    async (canCommit: () => boolean) => {
      try {
        const cached = await port.listBulletins({ cacheOnly: true });
        if (!canCommit()) return;
        if (cached !== null) setBulletins((previous) => (previous.length ? previous : cached));
      } catch {
        // A cache miss must leave the last committed bulletin rows in place.
      }
    },
    [port],
  );

  const warmLibraryCache = useCallback(
    async (edition = libraryRequest.current.requested) => {
      try {
        const cached = await port.listLibraryWorks(edition || undefined, undefined, {
          cacheOnly: true,
        });
        if (cached === null || changingSession.current) return false;
        setLibrary((previous) => ({
          ...previous,
          edition,
          works: cached,
          editionLoading: false,
          editionError: null,
        }));
        return true;
      } catch {
        return false;
      }
    },
    [port],
  );

  const ensureLibrary = useCallback(async () => {
    if (changingSession.current) return false;
    const edition = libraryRequest.current.requested;
    await warmLibraryCache(edition);
    const worksOk = await refreshLibrary(edition);
    const editionsOk = libraryEditions.length
      ? true
      : await read(
          "editions",
          "文库期次刷新失败",
          () => port.listLibraryEditions(),
          setLibraryEditions,
        );
    return worksOk && editionsOk;
  }, [libraryEditions.length, port, read, refreshLibrary, warmLibraryCache]);

  const refreshOnlineFeeds = useCallback(
    async (force = false, query?: SalonQuery): Promise<boolean> => {
      const tab = activeTabRef.current;
      if (changingSession.current || tab === "shelf") return false;
      const fetchedAt = feedFetchedAtRef.current;
      const { lobbyBooks, salonByKind, bulletins } = feedDataRef.current;
      const selected = salonQuery.current.query;
      const sameQuery =
        !query ||
        (query.kind === selected.kind &&
          query.month === selected.month &&
          query.sort === selected.sort);
      const lastFetch = fetchedAt[tab];
      const loaded =
        tab === "profile" ||
        (tab === "coreading"
          ? lobbyBooks.length > 0
          : sameQuery && salonByKind[selected.kind].length > 0);
      if (!force && loaded && lastFetch !== undefined) {
        const age = Date.now() - lastFetch;
        if (age >= 0 && age < FEED_FRESHNESS_MS[tab]) return true;
      }
      // Start warmers only for missing slices, and fence them against newer reads.
      let refreshed = false;
      const current = () => !changingSession.current && fetchedAt === feedFetchedAtRef.current;
      const canCommit = () => current() && !refreshed && fetchedAt[tab] === lastFetch;
      if (tab === "coreading" && !lobbyBooks.length) void warmLobbyCache(canCommit);
      if (tab === "powlshaw") {
        if (sameQuery && !salonByKind[selected.kind].length) void warmSalonCache(canCommit);
        if (!bulletins.length) void warmBulletinsCache(canCommit);
      }

      if (tab === "coreading") refreshed = await refreshLobby();
      else if (tab === "powlshaw") {
        const pending = loadSalon(query, true);
        const selection = salonQuery.current;
        refreshed = await pending;
        if (selection !== salonQuery.current) return refreshed;
      } else if (currentSession.current?.authenticated)
        refreshed = await read(
          "inbox",
          "消息刷新失败",
          () => port.listInbox(),
          (items) => {
            if (!current() || !currentSession.current?.authenticated) return;
            setInbox(items);
            fetchedAt.profile = Date.now();
          },
        );
      else return false;
      if (!current()) return false;
      if (refreshed && tab !== "profile") fetchedAt[tab] = Date.now();
      return refreshed;
    },
    [loadSalon, port, read, refreshLobby, warmBulletinsCache, warmLobbyCache, warmSalonCache],
  );

  useEffect(() => {
    void refreshOnlineFeeds();
  }, [activeTab, refreshOnlineFeeds]);

  function applyCoReadingDownloadProgress(progress: CoReadingDownloadProgress) {
    if (
      changingSession.current ||
      deniedBooks.current.has(readingKey(progress.bookId)) ||
      (progress.slug && deniedBooks.current.has(readingKey(progress.slug)))
    )
      return;
    const previous = coReadingDownloadsRef.current;
    const prior =
      previous[progress.bookId] ?? (progress.slug ? previous[progress.slug] : undefined);
    const keys = [progress.bookId, progress.slug, prior?.bookId, prior?.slug];
    for (const id of keys) if (id) downloadSnapshot.current?.add(id);
    const next = indexDownloadProgress(previous, progress);
    if (next === previous) return;
    publishDownloads(next);
    if (progress.phase === "checking" && prior?.phase !== "checking") {
      for (const id of keys) if (id) downloadReadyNotified.current.delete(id);
    }
    const textReadyFlipped = progress.textReady && !prior?.textReady;
    const mediaReadyFlipped = downloadComplete(progress) && !downloadComplete(prior);
    if (!textReadyFlipped && !mediaReadyFlipped) return;
    void refreshPartition(true);
    void refreshLobby();
    if (!keys.some((key) => key && downloadReadyNotified.current.has(key))) {
      for (const key of keys) if (key) downloadReadyNotified.current.add(key);
      const lobbyBook = lobbyBooks.find(
        (book) => book.id === progress.bookId || (!!progress.slug && book.slug === progress.slug),
      );
      const shelfBook = books.find(
        (book) =>
          book.id === progress.bookId ||
          book.coReadingBookId === progress.bookId ||
          (!!progress.slug && book.coReadingSlug === progress.slug),
      );
      const title = lobbyBook?.title ?? shelfBook?.title;
      notify(
        textReadyFlipped && title ? `《${title}》已可阅读` : "整本共读内容已离线就绪",
        "success",
      );
    }
  }
  const receiveDownload = useEffectEvent(applyCoReadingDownloadProgress);

  useEffect(() => {
    let disposed = false;
    const generation = accountGeneration.current;
    const touched = new Set<string>();
    downloadSnapshot.current = touched;
    const current = () =>
      !disposed && generation === accountGeneration.current && !changingSession.current;
    const onProgress = port.onCoReadingDownloadProgress?.((progress) => {
      if (current()) receiveDownload(progress);
    });
    const finish = () => {
      if (downloadSnapshot.current === touched) downloadSnapshot.current = null;
    };
    void Promise.resolve(port.getCoReadingDownloadStates?.())
      .then((states) => {
        if (!current()) return;
        let indexed = coReadingDownloadsRef.current;
        for (const [key, progress] of Object.entries(states ?? {})) {
          if (
            [key, progress.bookId, progress.slug].some(
              (id) => id && (touched.has(id) || deniedBooks.current.has(readingKey(id))),
            )
          )
            continue;
          indexed = indexDownloadProgress(indexed, progress);
        }
        publishDownloads(indexed);
      })
      .catch(() => {})
      .finally(finish);
    return () => {
      disposed = true;
      finish();
      onProgress?.();
    };
  }, [accountVersion, port, publishDownloads]);

  const refreshDevices = useCallback(() => {
    if (!currentSession.current?.authenticated || changingSession.current)
      return Promise.resolve(false);
    return read("devices", "设备列表刷新失败", () => port.listDevices(), setDevices);
  }, [port, read]);

  const syncCloud = useCallback(
    (trigger: "manual" | "auto_launch" | "auto_debounced" = "manual") => {
      const current = captureByosOwner();
      if (!current()) return Promise.resolve();
      const account = accountGeneration.current;
      const connection = byosConnectionGeneration.current;
      const pending = syncInFlight.current;
      if (pending?.account === account && pending.connection === connection) return pending.result;
      const startedAtRevision = failureRevision.current;
      const result = Promise.resolve()
        .then(() => (current() ? port.triggerByosSync(trigger) : undefined))
        .then((next) => {
          if (!current() || !next) return;
          requests.current.delete("cloudStatus");
          acceptCloudStatus(next);
          void refreshAllLocal();
          // A concurrent transfer may have failed since this request started.
          if (failureRevision.current !== startedAtRevision) return next;
          setSyncFailure(null);
          if (
            trigger === "auto_debounced" ||
            next.conflicts.length ||
            readingNow() ||
            privacy.current ||
            document.hidden
          )
            return next;
          const omitted = next.omittedBookFiles ?? 0;
          const partial = next.latestAttempt?.outcome === "partial";
          pushToast({
            id: "sync-done",
            message: omitted
              ? `同步完成，有 ${omitted} 份原书未同步`
              : partial
                ? "部分项目未同步，请检查同步记录。"
                : "云盘同步完成",
            tone: omitted || partial ? "neutral" : "success",
          });
          return next;
        })
        .catch((error: unknown) => {
          if (!current()) return;
          if (importErrorCode(error) === "byos_sync_cancelled") {
            // The sync may settle before the cancel reply or the terminal progress event.
            reconcileSync.current();
            return;
          }
          reportSyncFailure();
          throw error;
        })
        .finally(() => {
          if (syncInFlight.current?.result === result) syncInFlight.current = null;
          if (current()) readingSync.current.resume();
        });
      syncInFlight.current = { account, connection, result };
      return result;
    },
    [
      captureByosOwner,
      acceptCloudStatus,
      port,
      refreshAllLocal,
      pushToast,
      readingNow,
      reportSyncFailure,
    ],
  );

  const scheduleSmartByosSync = useCallback(() => {
    const current = captureByosOwner();
    readingSync.current.schedule(
      () => current() && smartByosEnabled.current,
      () => !!syncInFlight.current,
      () => void syncCloud("auto_debounced").catch(() => {}),
    );
  }, [captureByosOwner, syncCloud]);

  const closeReader = useCallback(
    (keepPendingOpen = false) => {
      readerShares.close();
      if (!keepPendingOpen) cancelPendingOpen();
      window.clearTimeout(upgradeTimer.current);
      upgradeTimer.current = undefined;
      ++txtReloadSequence.current;
      requests.current.delete("bubbles");
      requests.current.delete("bookmarks");
      setToasts((items) =>
        withoutToasts(items, (item) => item.id === "bubbles" || item.id === "bookmarks"),
      );
      if (reader.current?.book.origin === "local") scheduleSmartByosSync();
      reader.current?.window.close();
      reader.current = null;
      mountedReaderId.current = null;
      clearBookTypography();
      setOpenReader(null);
      setPublisherStatus(undefined);
      setOpenBookmarks([]);
      setOpenBubbles([]);
    },
    [cancelPendingOpen, clearBookTypography, scheduleSmartByosSync],
  );

  const resetOverlays = useCallback(() => {
    setRevocationGeneration(++overlayGeneration.current);
    setGlobalSearchOpen(false);
    setNotesOpen(false);
    setSubmitCoReading({ open: false, book: null });
    resetWishes();
    setCircleDraftQuote(null);
    setSalonDraftText(null);
  }, [resetWishes]);

  const applySession = useCallback(
    (next: UserSession | null, forceReset = false, preserveReader = false) => {
      const previous = currentSession.current;
      const changed =
        forceReset ||
        previous?.accountScope !== next?.accountScope ||
        previous?.userId !== next?.userId ||
        previous?.authenticated !== next?.authenticated;
      currentSession.current = next;
      setSession(next);
      setSessionIssue(null);
      if (!changed) return false;

      lastSessionVerifiedAtRef.current = 0;
      feedFetchedAtRef.current = {};
      setAccountVersion(++accountGeneration.current);
      if (activeFolderScan.current) finishFolderScan(activeFolderScan.current);
      setFolderScanPreview(null);
      reassured.current = false;
      clearLibrary();
      completedOps.current.clear();
      setFtsPendingBooks(0);
      setSuppressIndex(false);
      indexRun.current = false;
      downloadSnapshot.current = null;
      setNativeDragging(false);
      coReadingDownloadsRef.current = {};
      downloadReadyNotified.current.clear();
      setCoReadingDownloads({});
      setAutoSyncDraft(null);
      if (previous !== undefined || driveAttempt.current) invalidateByosConnection();
      else resetCloud();
      requests.current.clear();
      pendingReads.current.clear();
      statsRead.current = { dirty: true, version: 0 };
      resetOverlays();
      for (const [ref, denial] of denials.current) {
        if (!denial.takenDown) denials.current.delete(ref);
      }
      resetWishAccount(!!next?.authenticated);
      const keepingLocalReader =
        preserveReader && reader.current?.book.origin === "local" && !pendingBook.current;
      if (!keepingLocalReader) {
        readerShares.close();
        if (reader.current || pendingBook.current) closeReader();
      }
      cancelSmartByosSync();
      readingSync.current.lastAuto = 0;
      readingSync.current.retryAt = 0;
      setBooks((prev) => prev.filter((book) => book.origin === "local"));
      setMarks([]);
      setStats(emptyStats);
      setStorage((prev) => ({
        ...prev,
        coReadingCacheBytes: 0,
        coverThumbnailsBytes: 0,
        ftsIndexBytes: 0,
      }));
      setDevices([]);
      setInbox([]);
      setLobbyBooks([]);
      setCircleFeed([]);
      setCircleHasMore(false);
      circleQuery.current = timeline<CircleQuery>({ filter: "all", sort: "recent" });
      setBulletins([]);
      setLibraryEditions([]);
      libraryRequest.current = { generation: libraryRequest.current.generation + 1, requested: "" };
      setLibrary(emptyLibrary);
      setSalonByKind({ folio: [], note: [], thread: [] });
      setListCache({});
      setListIssues({});
      salonQuery.current = timeline<SalonQuery>({ kind: "folio", month: "", sort: "recent" });
      setSalonHasMore({});
      setSalonLoadingByKind({ folio: false, note: false, thread: false });
      setSalonErrorByKind({ folio: null, note: null, thread: null });
      setToasts((items) =>
        withoutToasts(
          items,
          (item) => !["local", "revocation", "fonts", "watchRoots"].includes(item.id),
        ),
      );
      return true;
    },
    [
      cancelSmartByosSync,
      closeReader,
      finishFolderScan,
      clearLibrary,
      resetCloud,
      invalidateByosConnection,
      resetOverlays,
      resetWishAccount,
    ],
  );

  const refreshAccount = useCallback(() => {
    void refreshPartition();
    void refreshGroups();
    void refreshOnlineFeeds(true);
  }, [refreshOnlineFeeds, refreshPartition, refreshGroups]);

  const verifySession = useCallback(
    async (reload: boolean, localReady = false): Promise<UserSession | null> => {
      if (changingSession.current) return null;
      const request = ++sessionRequest.current;
      try {
        const user = await port.getSession();
        if (request !== sessionRequest.current) return null;
        const firstResolution = currentSession.current === undefined;
        const expired = currentSession.current?.authenticated && !user?.authenticated;
        const changed = applySession(user);
        lastSessionVerifiedAtRef.current = Date.now();
        if (expired) notify("登录已失效，请重新登录", "error");
        if (firstResolution || changed || reload) refreshAccount();
        else if (localReady) void refreshOnlineFeeds(true);
        return user;
      } catch (error) {
        if (request !== sessionRequest.current) return null;
        const code = error instanceof Error ? error.message : error;
        void loadOverlays().then(
          ({ formatClientAuthError }) => {
            if (request === sessionRequest.current) notify(formatClientAuthError(error), "error");
          },
          () => {
            if (request === sessionRequest.current) notify("暂时无法确认登录状态", "error");
          },
        );
        if (code === "unauthorized" || code === "session_expired" || code === "session_revoked") {
          applySession(null, true);
          refreshAccount();
          return null;
        }
        // A transient failure must not sign out a previously verified account.
        setSessionIssue("session");
        if (reload) refreshAccount();
        return null;
      }
    },
    [applySession, notify, port, refreshAccount, refreshOnlineFeeds],
  );

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let disposed = false;
    const subscription = import("@tauri-apps/api/event")
      .then(({ listen }) =>
        listen<string>("ps-session-ended", ({ payload }) => {
          if (
            disposed ||
            changingSession.current ||
            payload !== currentSession.current?.accountScope
          )
            return;
          const gen = accountGeneration.current;
          void port
            .getCachedSession()
            .then((cached) => {
              if (
                disposed ||
                changingSession.current ||
                gen !== accountGeneration.current ||
                cached?.authenticated
              )
                return;
              ++sessionRequest.current;
              applySession(null, true);
              notify("登录已失效，请重新登录", "error");
              refreshAccount();
            })
            .catch(() => {
              if (!disposed) void verifySession(false);
            });
        }),
      )
      .catch(() => undefined);
    return () => {
      disposed = true;
      void subscription.then((off) => off?.());
    };
  }, [applySession, notify, port, refreshAccount, verifySession]);

  const onCheckSession = useCallback(() => verifySession(false), [verifySession]);

  async function authenticate(
    action: () => Promise<UserSession>,
    message: (user: UserSession) => string,
  ) {
    if (!sameView() || changingSession.current) throw new Error("账号切换中，请稍后重试");
    const request = ++sessionRequest.current;
    sessionWriteInFlight.current = true;
    changingSession.current = true;
    try {
      const user = await action();
      if (request !== sessionRequest.current) return;
      const pendingShare = readerShares.peek();
      const keepLocalReader =
        pendingShare?.phase === "auth" && reader.current?.book.origin === "local";
      applySession(user, true, keepLocalReader);
      if (keepLocalReader && pendingShare) {
        readerShares.resume(pendingShare);
      }
      notify(message(user), "success");
    } finally {
      if (request === sessionRequest.current) {
        sessionWriteInFlight.current = false;
        changingSession.current = false;
        if (currentSession.current === undefined) void verifySession(true);
        else refreshAccount();
      }
    }
  }

  async function logout() {
    if (!sameView() || sessionWriteInFlight.current) return;
    const request = ++sessionRequest.current;
    sessionWriteInFlight.current = true;
    changingSession.current = true;
    // Native deactivation can succeed before secure storage cleanup fails.
    flushSync(() => applySession(null, true));
    let inactive = false;
    try {
      await port.logout();
      inactive = true;
    } catch {
      if (request !== sessionRequest.current) return;
      // Only resume guest reads if the native partition really was closed.
      inactive = await port.getSession().then(
        (value) => !value?.authenticated,
        () => false,
      );
      if (request === sessionRequest.current) setSessionIssue("logout");
    } finally {
      if (request === sessionRequest.current) {
        sessionWriteInFlight.current = false;
        // Allow another logout attempt even if reads must remain suspended.
        changingSession.current = !inactive;
        if (inactive) refreshAccount();
      }
    }
  }

  const startCloud = useCallback(
    async function start() {
      const current = captureByosOwner();
      const retry = () => {
        if (current()) void start();
      };
      try {
        const cloud = withSyncPreference(await port.getByosStatus());
        if (!current()) return;
        acceptCloudStatus(cloud);
        if (
          cloud.pendingAuth ||
          !cloud.connected ||
          !cloud.autoSyncOnLaunch ||
          readingSync.current.retryAt > Date.now()
        )
          return;
        if (!navigator.onLine) {
          offerRetry("sync", "当前离线，云盘尚未同步", retry);
          return;
        }
        try {
          await syncCloud("auto_launch");
          if (current()) readingSync.current.lastAuto = Date.now();
        } catch {
          // syncCloud owns the failure notice, including joined attempts.
        }
      } catch {
        if (current()) offerRetry("cloud", "云盘状态读取失败", retry);
      }
    },
    [captureByosOwner, acceptCloudStatus, offerRetry, port, syncCloud],
  );

  const lockRequested = useRef(false);
  useEffect(() => {
    if (lockRequested.current) return;
    lockRequested.current = true;
    void loadAppLock();
  }, [loadAppLock]);

  const started = useRef(false);
  useEffect(() => {
    if (appLockLoaded !== "ready" || isAppLocked || started.current) return;
    started.current = true;
    const migrated = refreshAllLocal(true);
    // The vault and the active partition are already checked on open. Start
    // offline reading immediately while the server refreshes the account.
    const expected = sessionRequest.current;
    const connection = byosConnectionGeneration.current;
    void port
      .getCachedSession()
      .catch(() => null)
      .then((cached) => {
        if (changingSession.current || sessionRequest.current !== expected) return;
        applySession(cached);
        void refreshPartition();
        void refreshGroups();
        void Promise.all([verifySession(false, true), migrated]).then(() => {
          if (connection === byosConnectionGeneration.current) void startCloud();
        });
      });
  }, [
    appLockLoaded,
    isAppLocked,
    refreshAllLocal,
    startCloud,
    verifySession,
    applySession,
    port,
    refreshGroups,
    refreshPartition,
  ]);

  useEffect(() => {
    const onOnline = () => {
      setIsOffline(false);
      if (!started.current) return;
      // The lobby command also restarts native withdrawal reconciliation.
      void verifySession(true);
    };
    const onOffline = () => setIsOffline(true);
    const onFocus = () => {
      if (
        navigator.onLine &&
        currentSession.current?.authenticated &&
        (sessionIssue !== null ||
          Date.now() - lastSessionVerifiedAtRef.current >= SESSION_FOCUS_COOLDOWN_MS)
      )
        void verifySession(false);
    };
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("focus", onFocus);
    };
  }, [sessionIssue, verifySession]);

  useEffect(() => {
    const onVisibilityChange = () => {
      void port.setAppForegroundState?.(document.visibilityState === "visible").catch(() => {});
    };
    if (document.visibilityState === "hidden") onVisibilityChange();
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, [port]);

  const refreshBubbles = useCallback(
    async (book: ShelfBook, chapterIndex?: number) => {
      const current = reader.current;
      if (!current || current.book.id !== book.id || book.origin !== "coreading") return;
      if (chapterIndex !== undefined && current.chapterIndex !== chapterIndex) {
        current.chapterIndex = chapterIndex;
        setOpenBubbles([]);
      }
      await read(
        "bubbles",
        "批注刷新失败",
        () => port.listCoReadingBubbles(book.coReadingBookId ?? book.id, current.chapterIndex),
        setOpenBubbles,
      );
    },
    [port, read],
  );

  const refreshBookmarks = useCallback(
    (id: string) =>
      read("bookmarks", "书签刷新失败", () => port.listBookmarks(id), setOpenBookmarks),
    [port, read],
  );

  const openBook = useCallback(
    async (book: ShelfBook, target?: OpenTarget) => {
      if (appLockLoaded !== "ready" || isAppLocked || backgroundMaskActive) return;
      if (accountGeneration.current !== accountVersion || changingSession.current) return;
      if (book.origin === "coreading" && overlayGeneration.current !== revocationGeneration) return;
      if (book.origin === "coreading" && !currentSession.current?.authenticated) return;
      if (isWithdrawn(book, deniedBooks.current)) {
        notify("该共读书目已下架");
        return;
      }
      void loadUnifiedReader().catch(() => {
        // The real lazy mount can retry and report a persistent failure.
      });
      const key = ++openGeneration.current;
      const owner = accountGeneration.current;
      const current = () =>
        key === openGeneration.current &&
        owner === accountGeneration.current &&
        !changingSession.current &&
        !isWithdrawn(book, deniedBooks.current);
      ++txtReloadSequence.current;
      upgradedWhileOpening.current = false;
      pendingBook.current = book;
      const point = book.currentLocator;
      if (!target && point) {
        target = {
          chapterIndex: point.chapterIndex,
          ...(point.chapterKey && { chapterKey: point.chapterKey }),
          paragraphIndex: point.paragraphIndex,
          startUtf16: point.offsetUtf16,
          resumed: true,
        };
      }
      const chapterIndex = target?.chapterIndex ?? book.currentChapterIndex;
      const view = new BookWindow(port, book.id);
      try {
        const [loaded, applyTypography] = await Promise.all([
          view.open({
            mode: "open",
            chapterIndex,
            ...(target?.chapterKey ? { chapterKey: target.chapterKey } : {}),
          }),
          loadBookTypography(book.id),
        ]);
        if (!loaded || !current() || pendingBook.current?.id !== book.id) return;
        applyTypography();
        mountedReaderId.current = null;
        if (!reader.current && document.activeElement instanceof HTMLElement)
          opener.current = document.activeElement;
        const chapters = view.chapters;
        const index =
          chapters.find((ch) => ch.key === target?.chapterKey)?.index ??
          chapters.find((ch) => ch.index === chapterIndex)?.index ??
          chapters[0]!.index;
        const session = {
          target: { ...target, chapterIndex: index, key },
          book,
          chapterIndex: index,
          window: view,
        };
        const previous = reader.current;
        reader.current = session;
        syncReaderWindow(session);
        previous?.window.close();
        requests.current.delete("bubbles");
        setPublisherStatus(view.publisherStatus);
        setToasts((items) =>
          withoutToasts(
            items,
            (item) =>
              item.id === "import:" + book.id || item.id === "undo-typography" || isSyncToast(item),
          ),
        );
        setOpenBookmarks([]);
        setOpenBubbles([]);
        void refreshBookmarks(book.id);
        void refreshBubbles(book);
        if (upgradedWhileOpening.current) refreshUpgradedBook(book.id, []);
      } catch {
        if (current()) notify("这本书暂时无法打开，请检查本地文件后重试", "error");
      } finally {
        if (reader.current?.window !== view) view.close();
        if (key === openGeneration.current) pendingBook.current = null;
      }
    },
    [
      accountVersion,
      appLockLoaded,
      isAppLocked,
      backgroundMaskActive,
      loadBookTypography,
      notify,
      revocationGeneration,
      port,
      refreshBookmarks,
      refreshUpgradedBook,
      refreshBubbles,
      syncReaderWindow,
    ],
  );

  const activeBook = useMemo(
    () => (openBookId === null ? null : (books.find((book) => book.id === openBookId) ?? null)),
    [books, openBookId],
  );
  // Keep pending endnote reads alive across progress and shelf updates.
  const annotationWindow = useCallback(() => {
    const session = reader.current;
    if (
      !session ||
      session.window !== openWindow ||
      session.window.semanticGeneration !== openSemanticGeneration ||
      session.book.id !== openBookId ||
      changingSession.current ||
      accountVersion !== accountGeneration.current ||
      isWithdrawn(session.book, deniedBooks.current)
    )
      return;
    return session.window;
  }, [accountVersion, openBookId, openWindow, openSemanticGeneration]);
  const loadAnnotationBody = useCallback<BookWindow["loadAnnotationBody"]>(
    async (request, signal) => {
      const view = annotationWindow();
      if (!view) return;
      const body = await view.loadAnnotationBody(request, signal);
      if (!signal.aborted && view === annotationWindow()) return body;
    },
    [annotationWindow],
  );
  const loadChapterEndnotes = useCallback<BookWindow["loadChapterEndnotes"]>(
    async (query, signal) => {
      const view = annotationWindow();
      if (view?.semanticGeneration === undefined) return;
      const notes = await view.loadChapterEndnotes(query, signal);
      if (!signal?.aborted && view === annotationWindow()) return notes;
    },
    [annotationWindow],
  );
  useLayoutEffect(() => {
    if (shelfLoadState !== "ready" || !openBookId || activeBook) return;
    const session = reader.current;
    if (session?.book.id !== openBookId || session.target !== openTarget) return;
    // The removed book no longer mounts a leave handler. Keep any newer open in flight.
    closeReader(!!pendingBook.current);
  }, [shelfLoadState, openBookId, activeBook, openTarget, closeReader]);

  const readerMarks = useMemo(() => {
    if (openBookId === null) return emptyReaderMarks;
    const selected = marks.filter((mark) => mark.bookId === openBookId);
    return selected.length ? selected : emptyReaderMarks;
  }, [marks, openBookId]);
  const unreadCount = useMemo(
    () => inbox.reduce((count, item) => count + Number(!item.read), 0),
    [inbox],
  );

  useLayoutEffect(() => {
    const ticket = readerShares.peek();
    if (ticket && !readerShares.live(ticket)) {
      readerShares.close(ticket);
    }
  });

  useLayoutEffect(() => {
    if (!readerShare) return;
    const ch = reader.current?.window.chapters.find((c) => c.index === readerShare.chapterIndex);
    const sig = ch?.windowInvalidated;
    if (!sig) return;
    if (sig.aborted) {
      readerShares.close(readerShare);
      return;
    }
    const onAbort = () => readerShares.close(readerShare);
    sig.addEventListener("abort", onAbort, { once: true });
    return () => sig.removeEventListener("abort", onAbort);
  }, [readerShare, readerShares]);

  async function reloadTxtEncoding(encoding: TxtEncoding) {
    const session = reader.current;
    if (!session || pendingBook.current || session.window !== openWindow) return;
    const id = session.book.id;
    const sequence = ++txtReloadSequence.current;
    const isCurrent = () =>
      sequence === txtReloadSequence.current &&
      !pendingBook.current &&
      reader.current === session &&
      session.book.id === id;
    try {
      const view = await port.reloadTxtEncoding(id, encoding);
      if (!isCurrent() || session.window !== openWindow) return;
      // TXT already returned all bodies. Bind those exact bytes without a second read.
      const { chapters } = view;
      const replacement = new BookWindow({ loadBookChapters: async () => chapters }, id);
      if (!(await replaceReaderWindow(session, replacement, isCurrent)) || !isCurrent()) return;
      setBooks((prev) =>
        prev.map((book) =>
          book.id === id
            ? {
                ...book,
                txtEncoding: encoding,
                currentChapterTitle:
                  chapters.find((ch) => ch.index === book.currentChapterIndex)?.title ??
                  book.currentChapterTitle,
              }
            : book,
        ),
      );
      setMarks((prev) => [...prev.filter((mark) => mark.bookId !== id), ...view.marks]);
      requests.current.delete("bookmarks");
      setOpenBookmarks(view.bookmarks);
    } catch (error) {
      if (isCurrent()) throw error;
    }
  }
  const volumeEnabled = Boolean(
    activeBook &&
    typography.volumeKeyTurn &&
    !isAppLocked &&
    !backgroundMaskActive &&
    !globalSearchOpen &&
    !wishes.open &&
    !notesOpen &&
    !authModalOpen,
  );
  useEffect(() => {
    // LibraryWorkReader owns interception when no shelf reader is active.
    if (!volumeEnabled) return;
    void port.setVolumeTurn(true).catch(() => {});
    return () => {
      void port.setVolumeTurn(false).catch(() => {});
    };
  }, [port, volumeEnabled]);

  const [listenerVersion, setListenerVersion] = useState(0);
  const handleRevocation = useEffectEvent((payload: RevocationEvent) => {
    // Only native reconciliation can confirm a restore. It may no longer have
    // the local id or slug once the original shelf rows have been purged.
    const eventKey = payload.bookRef || payload.bookId;
    if (!eventKey) return;
    // A restore can arrive under the remote ref after the local shelf row is gone.
    const ref = denials.current.has(eventKey)
      ? eventKey
      : ([...denials.current].find(
          ([, denial]) => denial.aliases.has(eventKey) || denial.aliases.has(payload.bookId),
        )?.[0] ?? eventKey);
    const previous = denials.current.get(ref);
    const aliases = new Set(previous?.aliases);
    const learn = (...ids: (string | null | undefined)[]) => {
      for (const id of ids) if (id) aliases.add(id);
    };
    learn(payload.bookId, payload.bookRef, payload.bookSlug);
    // A local id can be the only identifier in the event. Resolve it to the
    // remote key before looking up the lobby slug used by circle entries.
    for (const book of books) {
      if (book.origin === "coreading" && aliases.has(book.id)) {
        learn(book.coReadingBookId, book.coReadingSlug);
      }
    }
    for (const book of lobbyBooks) {
      if (aliases.has(book.id) || aliases.has(book.slug)) learn(book.id, book.slug);
    }
    for (const book of books) {
      if (book.origin !== "coreading") continue;
      const ids = [book.id, book.coReadingBookId, book.coReadingSlug];
      if (ids.some((id) => id && aliases.has(id))) learn(...ids);
    }
    clearCoReadingDownloadEntries([...aliases, payload.bookId, payload.bookRef, payload.bookSlug]);
    const denied = new Set(previous?.keys);
    for (const id of aliases) denied.add(readingKey(id));
    for (const entry of circleFeed) {
      if (entry.coReadingSlug && aliases.has(entry.coReadingSlug)) {
        denied.add(`booklist:${entry.id}`);
      }
    }

    if (payload.status === "restored") {
      denials.current.delete(ref);
      for (const key of denied) deniedBooks.current.delete(key);
      for (const id of aliases) deniedLocalIds.current.delete(id);
      wishes.restore(denied);
      for (const id of ["lobby", "circle", "salon"]) pendingReads.current.delete(id);
      if (started.current && !changingSession.current) {
        void refreshPartition(true);
        void refreshLobby();
        void loadSalon();
      }
      return;
    }

    const takenDown = payload.status === "taken_down" || !!previous?.takenDown;
    // Reconciliation may repeat an event while cleanup retries.
    if (previous?.takenDown === takenDown && previous.keys.size === denied.size) return;
    const denial = { aliases, keys: denied, takenDown };
    denials.current.set(ref, denial);
    if (takenDown) {
      for (const key of denied) deniedBooks.current.add(key);
      for (const id of aliases) deniedLocalIds.current.add(id);
    }
    for (const id of ["shelf", "marks", "lobby", "circle"]) requests.current.delete(id);
    for (const id of ["lobby", "circle", "salon"]) pendingReads.current.delete(id);
    ++salonQuery.current.generation;
    ++circleQuery.current.generation;
    flushSync(() => {
      // Invalidate cached search results and outstanding community reads. Only an
      // account reset may remount the shell or discard unrelated local drafts.
      setRevocationGeneration(++overlayGeneration.current);
      if (globalSearchOpen && [...aliases].some((id) => searchHitBooks.current.has(id))) {
        searchHitBooks.current.clear();
        setSearchVersion((version) => version + 1);
      }
      // Book-chapter quotes do not carry a book ref. Only the server can
      // re-authorize them. A failed refresh must leave the filtered cache.
      setSalonByKind((prev) => {
        const safe = (post: SalonPostItem) => !post.quoteText || !!post.sourceWork;
        return {
          folio: prev.folio.filter(safe),
          note: prev.note.filter(safe),
          thread: prev.thread.filter(safe),
        };
      });
      setSalonLoadingByKind({ folio: false, note: false, thread: false });
      setSalonErrorByKind({ folio: null, note: null, thread: null });
      wishes.prune(denied);
      readerShares.revoke(aliases);
      const open = reader.current && isWithdrawn(reader.current.book, denied);
      const opening = pendingBook.current && isWithdrawn(pendingBook.current, denied);
      if (open || opening) {
        if (open) closeReader(!!pendingBook.current && !opening);
        else cancelPendingOpen();
        notify(
          payload.status === "taken_down"
            ? "该共读书目已因版权原因下架，个人笔记已保留"
            : "当前账号已无法阅读该书",
        );
      }
      setBooks((prev) => prev.filter((book) => !isWithdrawn(book, denied)));
      setMarks((prev) =>
        prev.filter(
          (mark) => mark.partition === "personal" || !mark.bookId || !aliases.has(mark.bookId),
        ),
      );
      setLobbyBooks((prev) =>
        prev.filter(
          (book) => !denied.has(readingKey(book.id)) && !denied.has(readingKey(book.slug)),
        ),
      );
      setCircleFeed((prev) =>
        prev.filter(
          (entry) =>
            !(takenDown && entry.kind === "coreading_bubble" && !entry.coReadingSlug) &&
            !denied.has(`booklist:${entry.id}`) &&
            (!entry.coReadingSlug || !denied.has(readingKey(entry.coReadingSlug))),
        ),
      );
    });
    if (takenDown && port.clearShareCacheForBook) {
      const scope = currentSession.current?.accountScope;
      for (const id of aliases) {
        void port.clearShareCacheForBook(id, scope ?? undefined).catch(() => {
          // Older native builds do not expose the optional cache command.
        });
      }
    }
    if (takenDown && !clearEssayQuotes(aliases)) {
      // A temporarily unavailable storage area should not require the reader
      // to catch a toast. Never retry against a later authorization.
      const retry = () => {
        if (denials.current.get(ref) !== denial || clearEssayQuotes(aliases)) return;
        offerRetry(`draft-${ref}`, "下架书目的长评引文清理失败", retry);
      };
      window.setTimeout(retry, 500);
    }
    if (started.current && !changingSession.current) {
      void refreshShelf(true);
      void refreshMarks();
      void refreshLobby();
      void loadSalon();
    }
  });

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let disposed = false;
    const subscription = import("@tauri-apps/api/event")
      .then(async ({ listen }) => {
        const unlistenRevocation = await listen<RevocationEvent>("ps-revocation", ({ payload }) => {
          if (!disposed) handleRevocation(payload);
        });
        const unlistenOAuth = await listen<unknown>("ps-oauth-callback", ({ payload }) => {
          if (!disposed) {
            window.dispatchEvent(new CustomEvent("ps-oauth-callback", { detail: payload }));
          }
        });
        return () => {
          unlistenRevocation();
          unlistenOAuth();
        };
      })
      .catch(() => {
        if (!disposed)
          offerRetry("revocation", "共读下架提醒连接失败", () => setListenerVersion((v) => v + 1));
        return () => {};
      });
    return () => {
      disposed = true;
      void subscription.then((cleanup) => cleanup());
    };
  }, [listenerVersion, offerRetry]);

  const desktopChrome =
    isTauriRuntime() &&
    "__PS_DESKTOP_CHROME__" in window &&
    !activeBook &&
    !isAppLocked &&
    !backgroundMaskActive;
  async function windowAction(action: "minimize" | "toggleMaximize" | "close") {
    if (!desktopChrome) return;
    try {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      await getCurrentWindow()[action]();
    } catch {
      notify("窗口操作失败，请重试", "error");
    }
  }

  const queueTypographySave = useCallback(
    (next: ReaderTypographyPrefs) => {
      ++typographySaveRef.current.readGeneration;
      const sequence = ++typographySaveRef.current.sequence;
      typeSaver.schedule(() => {
        typographySaveRef.current.chain = typographySaveRef.current.chain
          .catch(() => {})
          .then(async () => {
            if (sequence !== typographySaveRef.current.sequence) return;
            try {
              const portable = pickSyncableTypographyOverride(next.typographyV2 ?? { version: 2 });
              await port.saveTypographyPrefs({
                ...next,
                ...localMirrors(DEFAULT_TYPOGRAPHY_PREFS),
                fontKey: /^[a-f0-9]{32}$/i.test(next.fontKey) ? "default" : next.fontKey,
                typographyV2: portable,
              });
              saveDeviceReading(next);
              savedTypography.current = next;
            } catch {
              if (sequence === typographySaveRef.current.sequence) {
                setTypography(savedTypography.current);
                notify("阅读设置保存失败，请重试", "error");
              }
            }
          });
      });
    },
    [notify, port, typeSaver],
  );

  const queueAppearanceSave = useCallback(
    (next: AppearancePrefs) => {
      ++appearanceSaveRef.current.readGeneration;
      const sequence = ++appearanceSaveRef.current.sequence;
      appearanceSaveRef.current.chain = appearanceSaveRef.current.chain
        .catch(() => {})
        .then(async () => {
          if (sequence !== appearanceSaveRef.current.sequence) return;
          try {
            await port.saveAppearancePrefs(next);
          } catch {
            if (sequence === appearanceSaveRef.current.sequence) {
              notify("外观设置保存失败，请重试", "error");
            }
          }
        });
    },
    [notify, port],
  );

  const updateReaderPrefs = (patch: Partial<ReaderTypographyPrefs>) => {
    // Drawers send a merged override for unrelated edits. Do not sync the local fallback.
    if (
      displayTypography !== typography &&
      patch.fontKey === undefined &&
      patch.typographyV2?.font?.family === displayTypography.fontKey
    ) {
      patch = {
        ...patch,
        typographyV2: {
          ...patch.typographyV2,
          font: {
            ...patch.typographyV2.font,
            family: typography.typographyV2?.font?.family ?? typography.fontKey,
          },
        },
      };
    }
    const next = storedTypography({ ...typography, ...patch });
    setTypography(next);
    queueTypographySave(next);
  };

  async function savePng(filename: string, base64Png: string, bookKey?: string, scopeKey?: string) {
    if (!sameView() || changingSession.current) throw new Error("暂时无法保存");
    const result = await port.savePng(filename, base64Png, bookKey, scopeKey);
    if (result.saved && sameView()) notify("图片已保存", "success");
    return result;
  }

  const sharePng = useCallback(
    (filename: string, base64Png: string, bookKey?: string, scopeKey?: string) =>
      port.sharePng(filename, base64Png, bookKey, scopeKey),
    [port],
  );
  const copyPng = useCallback(
    (filename: string, base64Png: string, bookKey?: string, scopeKey?: string) =>
      port.copyPng(filename, base64Png, bookKey, scopeKey),
    [port],
  );
  const setSelectionMenuSuppressed = useCallback(
    (...args: Parameters<typeof port.setSelectionMenuSuppressed>) =>
      port.setSelectionMenuSuppressed(...args),
    [port],
  );
  const commitByosConnection = useCallback(
    (next: ByosStatus, autoSyncOnLaunch = next.autoSyncOnLaunch ?? true) => {
      if (!next.connected) throw new Error("云盘连接未完成");
      invalidateByosConnection();
      setAutoSyncDraft(null);
      acceptCloudStatus({ ...next, autoSyncOnLaunch });
      try {
        localStorage.setItem(AUTO_SYNC_KEY, String(autoSyncOnLaunch));
      } catch {
        notify("云盘已连接，启动同步偏好未能保存", "error");
      }
    },
    [acceptCloudStatus, invalidateByosConnection, notify],
  );
  const onStartGoogleDriveAuth = useCallback(
    async (
      provider: DriveProvider = "gdrive",
      options?: DriveChoices & { customClientId?: string },
    ) => {
      if (accountVersion !== accountGeneration.current || changingSession.current)
        throw new Error("账号切换中，请稍后重试");
      invalidateByosConnection();
      const current = captureByosOwner();
      const { started, nonce, expiresAtMs } = await (provider === "onedrive"
        ? port.startOneDriveAuth(options?.customClientId, options)
        : port.startGoogleDriveAuth(options));
      if (
        !started ||
        !nonce ||
        !Number.isFinite(expiresAtMs) ||
        expiresAtMs <= Date.now() ||
        !current()
      ) {
        if (nonce)
          await (provider === "onedrive" ? port.cancelOneDriveAuth : port.byosGdriveCancelAuth)(
            nonce,
          );
        throw new Error("gdrive_invalid_state");
      }
      driveAttempt.current = { provider, nonce, expiresAtMs, finishing: false };
      return { started, nonce, expiresAtMs };
    },
    [accountVersion, captureByosOwner, invalidateByosConnection, port],
  );
  const onCancelGoogleDriveAuth = useCallback(
    async (nonce: string, provider: DriveProvider = "gdrive") => {
      if (driveAttempt.current?.nonce === nonce) {
        driveAttempt.current = null;
        setAutoSyncDraft(null);
        invalidateByosConnection();
      }
      await (provider === "onedrive" ? port.cancelOneDriveAuth : port.byosGdriveCancelAuth)(nonce);
    },
    [invalidateByosConnection, port],
  );
  const onFinishGoogleDriveAuth = useCallback(
    async (
      input: Parameters<typeof port.finishGoogleDriveAuth>[0],
      provider: DriveProvider = "gdrive",
    ) => {
      const attempt = driveAttempt.current;
      const current = captureByosOwner();
      if (
        !current() ||
        !attempt ||
        attempt.provider !== provider ||
        attempt.nonce !== input.nonce ||
        attempt.finishing
      )
        throw new Error("gdrive_invalid_state");
      if (attempt.expiresAtMs <= Date.now()) {
        await onCancelGoogleDriveAuth(attempt.nonce, provider);
        throw new Error("gdrive_invalid_state");
      }
      attempt.finishing = true;
      try {
        const next = await (provider === "onedrive"
          ? port.finishOneDriveAuth(input)
          : port.finishGoogleDriveAuth(input));
        if (
          !current() ||
          driveAttempt.current !== attempt ||
          attempt.expiresAtMs <= Date.now() ||
          next.provider !== provider
        )
          throw new Error("gdrive_invalid_state");
        driveAttempt.current = null;
        commitByosConnection(next, input.autoSyncOnLaunch);
        if (next.conflicts.length) return;
      } finally {
        if (driveAttempt.current === attempt) driveAttempt.current = null;
      }

      // Retry sync independently of authorization. Never replay the connection.
      if (input.autoSyncOnLaunch) await syncCloud("auto_launch").catch(() => {});
    },
    [captureByosOwner, commitByosConnection, onCancelGoogleDriveAuth, port, syncCloud],
  );
  const onTakePendingOAuthUrl = useCallback(
    async (provider: DriveProvider = "gdrive") => {
      const callback = await port.byosGdriveTakePendingCallback();
      return (callback.provider ?? "gdrive") === provider ? callback.url : null;
    },
    [port],
  );

  // After a mobile process restart there may be no mounted sheet to
  // receive the callback. Resume only the attempt restored by the native vault.
  useEffect(() => {
    const pending = byos.pendingAuth;
    if (!pending || driveAttempt.current || isAppLocked || appLockLoaded !== "ready") return;
    const provider = pending.provider ?? "gdrive";
    let disposed = false,
      reading = false;
    const current = captureByosOwner();
    async function resume() {
      if (!pending || disposed || reading || !current() || driveAttempt.current) return;
      reading = true;
      try {
        const callback = await port.byosGdriveTakePendingCallback();
        if (
          disposed ||
          !current() ||
          driveAttempt.current ||
          !callback.url ||
          (callback.provider ?? "gdrive") !== provider ||
          (callback.nonce && callback.nonce !== pending.nonce)
        )
          return;
        const { driveCallback } = await import("@/features/profile/cloudPresets");
        const result = driveCallback(callback.url, provider);
        if (!result || result.nonce !== pending.nonce) return;
        if (result.error || !result.code || pending.expiresAtMs <= Date.now()) {
          await onCancelGoogleDriveAuth(pending.nonce, provider);
          notify("云盘授权未完成，请重新授权", "error");
          return;
        }
        driveAttempt.current = {
          provider,
          nonce: pending.nonce,
          expiresAtMs: pending.expiresAtMs,
          finishing: false,
        };
        await onFinishGoogleDriveAuth(
          {
            code: result.code,
            nonce: pending.nonce,
            syncBookFiles: pending.syncBookFiles,
            autoSyncOnLaunch: pending.autoSyncOnLaunch,
          },
          provider,
        );
      } catch {
        if (!disposed && current()) notify("云盘授权未完成，请重新授权", "error");
      } finally {
        reading = false;
      }
    }
    void resume();
    window.addEventListener("focus", resume);
    window.addEventListener("ps-oauth-callback", resume);
    document.addEventListener("visibilitychange", resume);
    return () => {
      disposed = true;
      window.removeEventListener("focus", resume);
      window.removeEventListener("ps-oauth-callback", resume);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [
    byos.pendingAuth,
    appLockLoaded,
    isAppLocked,
    port,
    captureByosOwner,
    onCancelGoogleDriveAuth,
    onFinishGoogleDriveAuth,
    notify,
  ]);

  const apiOriginActions = useMemo(
    () => ({
      getApiOrigin: () => port.getApiOrigin(),
      setApiOrigin: (origin: string | null) => port.setApiOrigin(origin),
      probeApiOrigin: (origin?: string | null) => port.probeApiOrigin(origin),
    }),
    [port],
  );

  async function onCustomFontsChange(fonts?: readonly CustomReadingFont[]) {
    if (!fonts) {
      await refreshFonts();
      return;
    }
    publishFonts(fonts);
  }

  function writeFonts<T>(write: () => Promise<T>) {
    const result = fontWrites.current.then(write);
    fontWrites.current = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  async function applyFontImport(result: FontBatchImportResult) {
    if (!fontCatalog.current && (result.fonts.length || result.skippedDuplicates)) {
      await refreshFonts();
    } else if (result.fonts.length && fontCatalog.current) {
      const merged = new Map(fontCatalog.current.map((font) => [font.id, font]));
      for (const font of result.fonts) merged.set(font.id, font);
      publishFonts([...merged.values()]);
    }
    const notice = fontImportNotice(result);
    if (notice)
      notify(
        notice.split("\n")[0]!,
        result.failures.length ? "error" : result.fonts.length ? "success" : "neutral",
      );
    return result;
  }

  function importCustomFontFiles(files: readonly File[]) {
    return writeFonts(async () =>
      applyFontImport(
        port.importCustomFontFiles
          ? await port.importCustomFontFiles(files)
          : await importFontFiles(files, (file) => port.importCustomFontFile(file)),
      ),
    );
  }

  async function importCustomFontFile(file: File) {
    const result = await importCustomFontFiles([file]);
    if (result.failures.length) throw new Error(result.failures[0]!.reason);
  }

  async function pickBrowserFiles(accept = "") {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    input.accept = accept;
    input.hidden = true;
    document.body.append(input);
    try {
      return await new Promise<File[]>((resolve) => {
        input.onchange = () => resolve(Array.from(input.files ?? []));
        input.oncancel = () => resolve([]);
        input.click();
      });
    } finally {
      input.remove();
    }
  }

  async function importCustomFont() {
    if (isTauriRuntime() && port.importCustomFontsFromPicker) {
      const pick = port.importCustomFontsFromPicker;
      return writeFonts(async () => applyFontImport(await pick()));
    }
    const files = await pickBrowserFiles(
      ".ttf,.otf,.woff,.woff2,.ttc,font/*,application/octet-stream",
    );
    return importCustomFontFiles(files);
  }

  async function onRemoveCustomFonts(ids: readonly string[]) {
    const targets = [...new Set(ids)];
    if (!targets.length) return;
    await writeFonts(async () => {
      const before = fontCatalog.current ?? [];
      if (targets.some((id) => !before.some((file) => file.id === id)))
        throw new Error("字体列表已更新，请重新选择");
      const { removedIds, pendingCleanup } = await port
        .removeCustomFonts(targets)
        .catch(async (error: unknown) => {
          if (error instanceof Error && error.message === "无法确认字体移除结果，请刷新字体列表")
            await refreshFonts();
          throw error;
        });
      const removed = new Set(removedIds);
      if (removed.size !== targets.length || targets.some((id) => !removed.has(id))) {
        await refreshFonts();
        throw new Error("移除结果待确认，请检查字体列表");
      }
      const { recordFontRemovalFallbacks } = await import("@/lib/local-fonts");
      const saved = recordFontRemovalFallbacks(before, removedIds);
      publishFonts(before.filter((font) => !removed.has(font.id)));
      const message = pendingCleanup > 0 ? "字体已移除，剩余文件稍后清理" : "字体已移除";
      notify(saved ? message : message + "，替代字体未能保存", saved ? "success" : "neutral");
    });
  }

  async function importBooks(message: string, action: () => Promise<readonly ShelfBook[]>) {
    if (importBusy.current) return;
    importBusy.current = true;
    setImportNotice(null);
    setImportingNote(message);
    let reported = false;
    const stop = onImportFailures((report) => {
      if (!report.failures.length) return;
      reported = true;
      void import("@/features/bookshelf/bookshelf-import").then(({ importFailureNotice }) => {
        setImportNotice(importFailureNotice(report));
      });
    });
    try {
      const imported = await action();
      if (!imported.length) return;
      const successes = imported.map((book) => `${book.title} · 已导入`).join("\n");
      if (reported || imported.length > 1) {
        setImportNotice((notice) =>
          [notice ?? `已导入 ${imported.length} 本书`, successes].join("\n"),
        );
      } else {
        const toast: ToastItem = {
          id: "import:" + imported[0]!.id,
          message: `已导入《${imported[0]!.title}》`,
          tone: "success",
        };
        pushToast(toast);
      }
      void Promise.all([refreshPartition(true), refreshGroups(true)]).catch(() =>
        notify("书籍已导入，请刷新书架查看", "error"),
      );
    } catch (error) {
      // A dropped batch may have completed earlier files before the first error.
      void refreshShelf(true).catch(() => {});
      if (importErrorCode(error) === "import_cancelled") notify("已取消导入");
      else if (!reported) setImportNotice(importErrorMessage(error, "导入失败，请检查文件后重试"));
    } finally {
      stop();
      importBusy.current = false;
      setImportingNote(null);
    }
  }

  const importPicker = (mode: ShelfBook["storageMode"]) =>
    importBooks("正在导入书籍并提取封面…", async () =>
      isTauriRuntime()
        ? port.importFromNativePicker(mode)
        : port.importBrowserFiles(await pickBrowserFiles(), "copy"),
    );

  async function onImportNativeFolder() {
    if (importBusy.current || changingSession.current) return;
    if (!isTauriRuntime() || !port.scanNativeFolder) {
      return importBooks("正在扫描文件夹并提取书籍封面…", () => port.importFromNativeFolder());
    }
    const scan: FolderScanRun = {};
    activeFolderScan.current = scan;
    importBusy.current = true;
    setImportNotice(null);
    setImportingNote("正在扫描文件夹…");
    let cancelled = false;
    try {
      const preview = await port.scanNativeFolder();
      if (preview && activeFolderScan.current === scan) setFolderScanPreview(preview);
    } catch (error) {
      if (activeFolderScan.current !== scan) return;
      cancelled = importErrorCode(error) === "import_cancelled";
      if (!cancelled) setImportNotice(importErrorMessage(error, "扫描失败，请检查文件夹后重试"));
    } finally {
      finishFolderScan(scan, cancelled);
    }
  }

  function confirmFolderScan(options: FolderCommitOptions) {
    const current = folderScanPreview;
    if (!current || importBusy.current || !sameView() || changingSession.current) return;
    setFolderScanPreview(null);
    void importBooks("正在导入文件夹中的电子书…", () =>
      port.commitNativeFolderScan!(current.scanId, options),
    );
  }

  const profileReadingTools = {
    customFonts,
    onCustomFontsChange,
    onImportCustomFontFile: importCustomFontFile,
    onImportCustomFontFiles: importCustomFontFiles,
    onImportCustomFont: importCustomFont,
    onRemoveCustomFont: (id: string) => onRemoveCustomFonts([id]),
    onRemoveCustomFonts,
    onSavePng: savePng,
    onSharePng: sharePng,
    onCopyPng: copyPng,
  } satisfies Partial<ProfileDashboardViewProps>;
  const readingTools = {
    ...profileReadingTools,
    onSelectionMenuSuppressed: setSelectionMenuSuppressed,
  };

  const sameView = () => accountVersion === accountGeneration.current;
  const sameOverlay = () => sameView() && revocationGeneration === overlayGeneration.current;
  const currentAccount = (generation: number) =>
    generation === accountGeneration.current && !changingSession.current;
  async function commitCircle(action: () => Promise<unknown>, message?: string) {
    await action();
    if (!sameOverlay()) return;
    if (message) notify(message, "success");
    pendingReads.current.delete("circle");
    void refreshCircle();
  }

  async function onDownloadBook(bookId: string) {
    await downloadBook(bookId);
  }

  async function downloadBook(bookId: string) {
    const generation = accountGeneration.current;
    const current = () =>
      currentAccount(generation) && sameOverlay() && !deniedBooks.current.has(readingKey(bookId));
    if (!current()) return;
    const lobbyBook = lobbyBooks.find((book) => book.id === bookId || book.slug === bookId);
    const shelfBook = books.find(
      (book) =>
        book.id === bookId || book.coReadingBookId === bookId || book.coReadingSlug === bookId,
    );
    const slug = lobbyBook?.slug ?? shelfBook?.coReadingSlug ?? undefined;
    const existing =
      coReadingDownloadsRef.current[bookId] ??
      (slug ? coReadingDownloadsRef.current[slug] : undefined);
    if (existing && ["checking", "chapters", "media", "committing"].includes(existing.phase))
      return false;
    const optimistic: CoReadingDownloadProgress = {
      bookId,
      ...(slug ? { slug } : {}),
      phase: "checking",
      completedChapters: 0,
      totalChapters: lobbyBook?.totalChapters ?? shelfBook?.totalChapters ?? 0,
      completedMedia: 0,
      totalMedia: 0,
      textReady: false,
      errorCode: null,
    };
    applyCoReadingDownloadProgress(optimistic);
    try {
      const result = await port.downloadCoReadingOffline(bookId);
      // The native download can return while media is still being installed.
      // Only reopen a rebuilt book once its text is available.
      if (result?.status === "in_progress") {
        if (!current()) return;
        if ("progress" in result) {
          applyCoReadingDownloadProgress(result.progress);
          return result.progress.textReady;
        }
        return result.textReady;
      }
    } catch (error) {
      if (!currentAccount(generation)) return;
      const code = downloadErrorCode(error);
      if (
        ["taken_down", "forbidden", "unauthorized"].some(
          (blocked) => code === blocked || code.startsWith(`${blocked}:`),
        )
      ) {
        clearCoReadingDownloadEntries([bookId, slug]);
      } else if (current()) {
        const failed = { ...optimistic, phase: "error" as const, errorCode: code };
        applyCoReadingDownloadProgress(failed);
      }
      // The initiating sheet owns the retry action.
      if (current()) throw error;
      return;
    }
    if (!current()) return;
    const latest =
      coReadingDownloadsRef.current[bookId] ??
      (slug ? coReadingDownloadsRef.current[slug] : undefined);
    if (!downloadComplete(latest) || !latest?.textReady) {
      applyCoReadingDownloadProgress({
        ...(latest ?? optimistic),
        phase: "ready",
        completedChapters: Math.max(
          latest?.completedChapters ?? 0,
          latest?.totalChapters ?? optimistic.totalChapters,
        ),
        completedMedia: Math.max(latest?.completedMedia ?? 0, latest?.totalMedia ?? 0),
        textReady: true,
        errorCode: null,
      });
    }
    return true;
  }

  async function reparseBook() {
    const session = reader.current;
    if (!session || session.window !== openWindow || session.reparsing || pendingBook.current)
      return;
    const { book, window: source } = session;
    const live = () =>
      reader.current === session &&
      session.window === source &&
      currentAccount(accountVersion) &&
      !isWithdrawn(book, deniedBooks.current);
    if (!live()) return;
    session.reparsing = true;
    let message = "已重新解析";
    try {
      if (book.origin === "coreading") {
        notify("正在重新下载共读书");
        const downloaded = await downloadBook(book.coReadingBookId ?? book.id);
        if (downloaded === false && live()) notify("共读书正在下载，请稍后重试");
        if (!downloaded) return;
      } else {
        if (!port.upgradeEpub || (book.format !== "EPUB" && book.format !== "FIXED_EPUB")) {
          notify("暂时无法重新解析这本书");
          return;
        }
        notify("正在重新解析");
        const result = await port.upgradeEpub(book.id);
        if (!result.upgraded) message = "排版与注释已是最新";
      }
      // Both rebuilds invalidate every old resource window, including prefetched chapters.
      if (!live()) return;
      const replacement = new BookWindow(port, book.id);
      if (!(await replaceReaderWindow(session, replacement, live))) {
        if (live()) notify("重新解析后无法打开，请重试", "error");
        return;
      }
      if (reader.current !== session || session.window !== replacement) return;
      void refreshBookmarks(book.id);
      if (book.origin === "coreading") void refreshBubbles(book);
      else void refreshPartition(true);
      notify(message);
    } catch {
      if (live()) notify("重新解析失败，请重试", "error");
    } finally {
      session.reparsing = false;
    }
  }

  async function removeBooks(bookIds: readonly string[], plan?: BookRemoveConfirmPlan) {
    const generation = accountGeneration.current;
    if (!sameView() || changingSession.current) return;
    if (plan?.withdrawCoReadingBookId) {
      const withdrawn = await port.withdrawCoReadingBook(plan.withdrawCoReadingBookId);
      if (!currentAccount(generation)) return;
      clearCoReadingDownloadEntries([withdrawn.bookId, withdrawn.slug, ...bookIds]);
      setLobbyBooks((prev) =>
        prev.filter((book) => book.id !== withdrawn.bookId && book.slug !== withdrawn.slug),
      );
      if (plan.clearOfflineAfterWithdraw && bookIds.length > 0) {
        // Withdrawal has already succeeded. A local failure must not prompt a second withdrawal.
        try {
          const raw = await port.removeBooks(bookIds, { mode: "remove_entry" });
          if (!currentAccount(generation)) return;
          const result = normalizeRemoveResult(raw, bookIds, "remove_entry");
          const removed = new Set(result.removedBookIds);
          setBooks((prev) => prev.filter((book) => !removed.has(book.id)));
          if (result.partial) setImportNotice("部分离线副本未清除，请在书架中重试");
        } catch {
          if (!currentAccount(generation)) return;
          setImportNotice("离线副本未清除，请在书架中重试");
        }
        void refreshGroups(true);
        invalidateStats();
      }
      pendingReads.current.delete("lobby");
      void refreshLobby();
      void refreshShelf(true);
      notify("已撤下共读书目（已报名书友仍可继续阅读）", "success");
      return;
    }

    const options: BookRemoveOptions = {
      mode: plan?.mode ?? "remove_entry",
      deleteDiskFile: Boolean(plan?.deleteDiskFile),
      deleteCloudCopy: Boolean(plan?.deleteCloudCopy),
      purgeReadingData: Boolean(plan?.purgeReadingData),
    };
    const ownsCloud = captureByosOwner();
    let raw: BookRemoveResult | void;
    try {
      raw = await port.removeBooks(bookIds, options);
    } catch (error) {
      if (!currentAccount(generation)) return;
      if (bookIds.length > 1) {
        // An older host may have removed some rows before rejecting the batch.
        void refreshShelf(true);
        void refreshGroups(true);
        invalidateStats();
      } else notify("移除书籍失败，请重试", "error");
      throw error;
    }
    if (!currentAccount(generation)) return;
    const result = normalizeRemoveResult(raw, bookIds, options.mode);
    const selected = new Set(bookIds);
    const removed = new Set(result.removedBookIds.filter((id) => selected.has(id)));
    const released = new Set(result.releasedBookIds.filter((id) => selected.has(id)));
    setBooks((prev) =>
      prev
        .filter((book) => !removed.has(book.id))
        .map<ShelfBook>((book) =>
          released.has(book.id)
            ? { ...book, localFileReleased: true, offlineReady: false, bindingStatus: "missing" }
            : book,
        ),
    );

    const localIds: string[] = [];
    const linkedIds = new Set<string>();
    const linkedSlugs = new Set<string>();
    for (const book of books) {
      if (!removed.has(book.id) && !released.has(book.id)) continue;
      if (book.origin === "local" && removed.has(book.id)) localIds.push(book.id);
      if (book.origin === "coreading") linkedIds.add(book.id);
      if (book.coReadingBookId) linkedIds.add(book.coReadingBookId);
      if (book.coReadingSlug) linkedSlugs.add(book.coReadingSlug);
    }
    if (options.deleteCloudCopy && localIds.length && ownsCloud()) {
      const pending = result.cloudDeletePendingBookIds?.length;
      if (pending === undefined) notify("云端删除状态待确认，请在原书管理中查看", "neutral");
      else if (pending) notify(pending + " 本原书已排队删除，下次同步时确认", "neutral");
      else notify("云端原书已删除", "success");
    }
    if (linkedIds.size || linkedSlugs.size) {
      clearCoReadingDownloadEntries([...linkedIds, ...linkedSlugs]);
      setLobbyBooks((prev) =>
        prev.map((book) =>
          linkedIds.has(book.id) || linkedSlugs.has(book.slug)
            ? { ...book, offlineCached: false }
            : book,
        ),
      );
      pendingReads.current.delete("lobby");
      void refreshLobby();
    }
    void refreshShelf(true);
    void refreshGroups(true);
    invalidateStats();
    const { formatRemoveOutcomeNotice } = await import("@/features/bookshelf/bookshelf-import");
    const outcome = formatRemoveOutcomeNotice(result, options.mode);
    if (outcome.detail) setImportNotice(outcome.detail);
    notify(outcome.message, outcome.tone);
  }

  const clearExtraDim = useCallback(() => {
    if (!typography.extraDim) return;
    const next: ReaderTypographyPrefs = { ...typography, extraDim: 0 };
    setTypography(next);
    queueTypographySave(next);
  }, [typography, queueTypographySave]);

  const toggleDarkQuick = useCallback(() => {
    const target = isDark ? "light" : "dark";
    if (target === "light") clearExtraDim();
    const nextPref = target === systemTheme ? "system" : target;
    const next = {
      ...appearance,
      themePreference: nextPref as AppearancePrefs["themePreference"],
    };
    setAppearance(next);
    queueAppearanceSave(next);
  }, [appearance, isDark, queueAppearanceSave, systemTheme, clearExtraDim]);

  const importDroppedPaths = useEffectEvent((paths: readonly string[]) => {
    if (privateScreen || !paths.length || changingSession.current) return;
    void importBooks(`正在导入 ${paths.length} 个项目…`, () =>
      port.importFromNativePaths!(paths, "copy"),
    );
  });
  useEffect(() => {
    if (
      privateScreen ||
      !isTauriRuntime() ||
      nativePlatform() !== "desktop" ||
      !port.importFromNativePaths
    ) {
      return;
    }
    let disposed = false;
    const listen = import("@tauri-apps/api/webview")
      .then(({ getCurrentWebview }) =>
        getCurrentWebview().onDragDropEvent(({ payload }) => {
          if (disposed || changingSession.current || accountVersion !== accountGeneration.current)
            return;
          setNativeDragging(payload.type === "enter" || payload.type === "over");
          if (payload.type === "drop") importDroppedPaths(payload.paths);
        }),
      )
      .catch(() => undefined);
    return () => {
      disposed = true;
      setNativeDragging(false);
      void listen.then((unlisten) => unlisten?.());
    };
  }, [accountVersion, port, privateScreen]);

  const canOpenSearch = () =>
    sameView() &&
    !privateScreen &&
    !changingSession.current &&
    !globalSearchOpen &&
    !authModalOpen &&
    !notesOpen &&
    !wishes.open &&
    !wishes.source &&
    !volumeTurnBlockedRef.current &&
    !pendingBook.current;
  const openSearch = () => {
    if (!canOpenSearch()) return;
    ++searchRequest.current;
    searchHitBooks.current.clear();
    setGlobalSearchOpen(true);
  };
  const canOpenBook = (book: ShelfBook) =>
    sameView() &&
    !changingSession.current &&
    !privateScreen &&
    (book.origin === "local" ||
      (sameOverlay() &&
        !!currentSession.current?.authenticated &&
        !isWithdrawn(book, deniedBooks.current)));

  function leaveReader(next: () => void) {
    const allowed = () => sameView() && !changingSession.current && !privacy.current;
    if (!allowed()) return;
    const leaving = reader.current;
    if (!leaving) return next();
    const ask = leaveAction.current;
    if (!ask) return;
    let consumed = false;
    ask(
      () => {
        if (consumed || reader.current !== null || !allowed()) return;
        consumed = true;
        next();
      },
      () => !consumed && reader.current === leaving && allowed(),
    );
  }

  function openCloudSync(section: CloudSyncFocusTarget = "overview") {
    selectTab("profile", () => {
      const phase = cloudHead.current?.progress.phase;
      setCloudSyncSection(
        phase === "originalsUpload" || phase === "originalsDownload" || phase === "deleting"
          ? "books"
          : phase === "auditing" || phase === "pruning"
            ? "storage"
            : section,
      );
      setOpenCloudSyncNonce((n) => n + 1);
    });
  }

  function selectTab(tab: PrimaryTab, after?: () => void) {
    if (!sameView() || privateScreen || changingSession.current) return;
    if (pendingBook.current) cancelPendingOpen();
    leaveReader(() => {
      resetWishes();
      visitTab(tab);
      after?.();
    });
  }
  function showWishes() {
    selectTab("coreading", () => {
      if (currentSession.current?.authenticated) wishes.show();
      else setAuthModalOpen(true);
    });
  }
  const ownsCloud = () =>
    sameView() &&
    connectionVersion === byosConnectionGeneration.current &&
    !changingSession.current &&
    !privacy.current &&
    !readingNow();
  function tuckCloud() {
    const head = cloudHead.current;
    if (!head || head.tucked || head.id !== cloud?.id || !ownsCloud()) return;
    focusRequest.current = { id: head.id, target: "nav", from: document.activeElement };
    showCloud({ ...head, tucked: true });
    if (!reassured.current && !head.progress.queued && head.stop === "idle") {
      reassured.current = true;
      pushToast({ id: "sync-tucked", message: "已在后台继续同步", tone: "neutral" });
    }
  }
  function selectProfile() {
    selectTab("profile", () => {
      const head = cloudHead.current;
      if (!head?.tucked || head.id !== cloud?.id || !ownsCloud()) return;
      focusRequest.current = { id: head.id, target: "card", from: document.activeElement };
      setToasts((items) => withoutToasts(items, (item) => item.id === "sync-tucked"));
      showCloud({ ...head, tucked: false });
    });
  }
  const tuckedCloudHint =
    !cloud?.tucked || privateScreen || reading
      ? ""
      : cloud.stop !== "idle"
        ? "正在停止云盘同步，点击查看"
        : cloud.progress.queued
          ? "云盘同步正在排队，点击查看"
          : "正在后台同步云盘，点击查看";

  const takeFocus = useCallback(
    (target: "nav" | "card") => {
      const request = focusRequest.current;
      if (!request || request.target !== target) return false;
      focusRequest.current = null;
      return (
        cloudHead.current?.id === request.id &&
        !privacy.current &&
        !readingNow() &&
        noticeSurface() === "shell" &&
        (document.activeElement === request.from || document.activeElement === document.body)
      );
    },
    [readingNow],
  );
  useLayoutEffect(() => {
    if (cloud?.tucked && takeFocus("nav")) focusProfileRef.current?.();
  }, [cloud?.tucked, takeFocus]);
  const focusCloudCard = useCallback(
    (button: HTMLButtonElement | null) => {
      if (
        !button ||
        !takeFocus("card") ||
        !button.isConnected ||
        button.closest('[inert], [hidden], [aria-hidden="true"]') ||
        !button.getClientRects().length
      )
        return;
      button.focus({ preventScroll: true });
      const stack = button.closest(".ps-shell-bottom-stack");
      if (!stack) return;
      const bounds = stack.getBoundingClientRect();
      const box = button.getBoundingClientRect();
      if (box.bottom > bounds.bottom) stack.scrollTop += box.bottom - bounds.bottom;
      else if (box.top < bounds.top) stack.scrollTop -= bounds.top - box.top;
    },
    [takeFocus],
  );

  const viewIssue = useEffectEvent(() => {
    if (
      !cloudIssue ||
      delivered.current.has(cloudIssue) ||
      privacy.current ||
      readingNow() ||
      noticeSurface() !== "shell" ||
      !ownsCloud()
    )
      return;
    delivered.current.add(cloudIssue);
    pushToast({
      id: "sync-issue",
      message: cloudIssue.text,
      tone: cloudIssue.kind === "error" ? "error" : "neutral",
      actionLabel: "查看",
      onAction: () => {
        if (ownsCloud()) openCloudSync();
      },
    });
  });
  useEffect(() => {
    if (!cloudIssue) {
      setToasts((items) => withoutToasts(items, (item) => item.id === "sync-issue"));
      return;
    }
    if (!reading && !privateScreen && surface === "shell") viewIssue();
  }, [cloudIssue, reading, privateScreen, surface]);

  function showReaderDisplay() {
    if (!activeBook || !sameView() || privateScreen || reader.current?.book.id !== activeBook.id)
      return;
    flushSync(() => setGlobalSearchOpen(false));
    if (displayAction.current) displayAction.current();
    else notify("暂时无法打开阅读设置，请稍后重试");
  }

  const { palette, openAtLocation, jumpRequest } = useAppCommands({
    isDark,
    books,
    marks,
    chapters: openChapters,
    activeBook,
    readerKey: openTarget?.key,
    canOpenSearch,
    openSearch,
    canOpenBook,
    openBook,
    leaveReader,
    selectTab,
    toggleTheme: toggleDarkQuick,
    showPaper: showReaderDisplay,
    showComicDisplay: showReaderDisplay,
    showWishes,
    showNotes: () => {
      if (activeBook) setNotesOpen(true);
      else selectTab("profile", () => setNotesOpen(true));
    },
    showSettings: () => {
      selectTab("profile", () => setOpenSettingsNonce((n) => n + 1));
    },
  });
  useEffect(() => {
    const win = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    if (typeof win.requestIdleCallback === "function") {
      const id = win.requestIdleCallback(() => ensureOptionalReadingFontsLoaded(), {
        timeout: 1200,
      });
      return () => win.cancelIdleCallback?.(id);
    }
    const timer = window.setTimeout(() => ensureOptionalReadingFontsLoaded(), 120);
    return () => window.clearTimeout(timer);
  }, []);
  async function refreshAfterMarkWrite(partition: ReaderHighlightMark["partition"]) {
    if (!sameView() || changingSession.current) return;
    if (partition !== "account") scheduleSmartByosSync();
    invalidateStats();
    await Promise.all([refreshMarks(), refreshCloudStatus()]);
  }

  const noteActions: Pick<ProfileDashboardViewProps, "onUpdateMark" | "onDeleteMark"> = {
    onUpdateMark: async (mark, patch) => {
      if (!sameView() || changingSession.current) return;
      const saved = await port.upsertMark({ ...mark, ...patch });
      await refreshAfterMarkWrite(saved.partition ?? mark.partition);
    },
    onDeleteMark: async (markId, partition) => {
      if (!sameView() || changingSession.current) return;
      await port.deleteMark(markId, partition);
      await refreshAfterMarkWrite(partition ?? marks.find((mark) => mark.id === markId)?.partition);
    },
  };

  async function readCommunity<T>(load: () => Promise<T>): Promise<T> {
    if (!sameOverlay() || changingSession.current) throw new Error("暂时无法查看");
    const result = await load();
    if (!sameOverlay() || changingSession.current) throw new Error("暂时无法查看");
    return result;
  }

  const communityListIssues: CoReadingViewProps["listIssues"] = {
    ...(listIssues.room ? { room: listIssues.room } : {}),
    ...(listIssues.circle ? { circle: listIssues.circle } : {}),
  };
  const spaceListCache: NonNullable<PowlshawSpaceViewProps["listCache"]> = {
    ...(listCache.salon ? { salon: listCache.salon } : {}),
    ...(listCache.library ? { library: listCache.library } : {}),
    ...(listCache.bulletins ? { bulletins: listCache.bulletins } : {}),
  };
  const community: CoReadingViewProps & {
    revocationGeneration: number;
    onCircleQueryChange: (filter: CircleFilter, sort?: SalonSortOption) => Promise<void>;
    downloadStates: Record<string, CoReadingDownloadProgress>;
  } = {
    listIssues: communityListIssues,
    revocationGeneration,
    downloadStates: coReadingDownloads,
    onCircleQueryChange: (filter, sort) => requireRefresh(refreshCircle(false, filter, sort)),
    session,
    onCheckSession,
    ...readingTools,
    onOpenWishDrawer: showWishes,
    wishCount: wishes.items.length,
    onOpenSubmitBook: () => {
      if (!session?.authenticated) {
        setAuthModalOpen(true);
        return;
      }
      setSubmitCoReading({ open: true, book: null });
    },
    onWithdrawBook: async (bookId) => {
      await port.withdrawCoReadingBook(bookId);
      if (!sameOverlay()) return;
      notify("已撤下共读书目", "success");
      pendingReads.current.delete("lobby");
      void refreshLobby();
    },
    isLoggedIn: Boolean(session?.authenticated),
    isOffline,
    lobbyBooks,
    shelfBooks: books,
    circleFeed,
    circleHasMore,
    onLoadOlderCircle: () => requireRefresh(refreshCircle(true)),
    onRequireLogin: () => setAuthModalOpen(true),
    onRefreshLobby: () => requireRefresh(refreshOnlineFeeds(true)),
    onEnrollBook: async (bookId) => {
      await port.enrollCoReadingBook(bookId);
      if (!sameOverlay() || deniedBooks.current.has(readingKey(bookId))) return;
      notify("报名成功", "success");
      void refreshPartition(true);
      pendingReads.current.delete("lobby");
      void refreshLobby();
    },
    onOpenCoReadingBook: (coId, initialChapterIndex) => {
      const found = books.find(
        (b) => b.origin === "coreading" && (b.coReadingBookId === coId || b.id === coId),
      );
      if (!found) return notify("请先下载离线内容后打开");
      leaveReader(() => {
        if (!canOpenBook(found)) return;
        resetWishes();
        void openBook(
          found,
          initialChapterIndex === undefined ? undefined : { chapterIndex: initialChapterIndex },
        );
      });
    },
    onDownloadOffline: onDownloadBook,
    onLoadMatrix: (bookId) => readCommunity(() => port.listCoReadingMatrix(bookId)),
    onLoadEssays: (bookId) => readCommunity(() => port.listCoReadingEssays(bookId)),
    onLoadEssayDetail: (essayId) => readCommunity(() => port.getCoReadingEssayDetail(essayId)),
    onSaveEssay: (input) => readCommunity(() => port.saveCoReadingEssay(input)),
    onPublishExcerpt: (input) =>
      commitCircle(() => port.publishCircleExcerpt(input), "已发布至书友圈"),
    onPublishBookList: (input) =>
      commitCircle(() => port.publishCircleBookList(input), "书单已发布"),
    onToggleCircleLike: (entryId) => commitCircle(() => port.toggleCircleLike(entryId)),
    onReplyCircleEntry: (entryId, body) =>
      commitCircle(() => port.replyCircleEntry(entryId, body), "回应已发送"),
    initialComposerQuote: circleDraftQuote,
    onClearInitialComposerQuote: () => setCircleDraftQuote(null),
  };

  const selectSalon = (
    kind: SalonKind,
    month?: string,
    sort?: SalonSortOption,
    refreshSpace = false,
  ) => {
    const previous = salonQuery.current.query;
    const query = {
      kind,
      month: month ?? (previous.kind === kind ? previous.month : ""),
      sort: sort ?? previous.sort,
    };
    return requireRefresh(refreshSpace ? refreshOnlineFeeds(true, query) : loadSalon(query));
  };
  const space: PowlshawSpaceViewProps & Pick<UnifiedReaderViewProps, "readerSyncNotice"> = {
    listCache: spaceListCache,
    revocationGeneration,
    onRetryEdition: () => requireRefresh(refreshLibrary()),
    isDeniedWork: () => !sameView() || changingSession.current,
    isLoggedIn: Boolean(session?.authenticated),
    accountScope: session?.authenticated ? session.accountScope : null,
    isOffline,
    isDark,
    interfacePaper: appearance.interfacePaper,
    readerPrefs: displayTypography,
    bulletins,
    salonByKind,
    salonLoadingByKind,
    salonErrorByKind,
    onLoadSalonDetail: async (postId, cursor) => {
      if (!sameOverlay() || changingSession.current) return null;
      const post = await port.getSalonPostDetail(postId, cursor);
      if (!sameOverlay() || changingSession.current || !post || post.id !== postId) return null;
      const { kind, linkedWorks } = post;
      if ((kind === "folio" || kind === "thread") && linkedWorks) {
        setSalonByKind((prev) => ({
          ...prev,
          [kind]: prev[kind].map((entry) =>
            entry.id === post.id
              ? {
                  ...entry,
                  linkedWorks,
                  entryCount: linkedWorks.length,
                  replyCount: post.replyCount,
                  likeCount: post.likeCount,
                  viewerLiked: post.viewerLiked,
                }
              : entry,
          ),
        }));
      }
      return post;
    },
    onToggleSalonLike: (postId) => port.toggleSalonLike(postId),
    libraryEditions,
    libraryWorks,
    ...editionState,
    onRequireLogin: () => setAuthModalOpen(true),
    onSelectSalonKind: selectSalon,
    onSortChange: (kind, sort) => selectSalon(kind, undefined, sort),
    salonHasMore,
    onLoadOlderSalon: (kind, sort) => {
      const query = salonQuery.current.query;
      // A load-more callback from an earlier render must not reverse a newer selection.
      if (query.kind !== kind || (sort && sort !== query.sort)) return Promise.resolve();
      return requireRefresh(loadSalon(query, false, true));
    },
    onPublishSalonNote: async (input) => {
      const kind = input.kind ?? "note";
      const created = await port.publishSalonNote({ ...input, kind });
      if (!sameOverlay()) return false as const;
      if (created.pendingSync) {
        notify("尚未发布。请联网后在支持发布的客户端手动发布。");
        return false as const;
      }
      const activeQuery = salonQuery.current.query;
      if (activeQuery.kind === kind) {
        ++salonQuery.current.generation;
        pendingReads.current.delete("salon");
        if (activeQuery.month || activeQuery.sort === "reply") {
          void loadSalon();
          notify(kind === "thread" ? "讨论已发布" : "随笔已发布", "success");
          return;
        }
      }
      setSalonLoadingByKind((prev) => ({ ...prev, [kind]: false }));
      setSalonErrorByKind((prev) => ({ ...prev, [kind]: null }));
      setSalonByKind((prev) => ({
        ...prev,
        [kind]: [created, ...prev[kind].filter((post) => post.id !== created.id)],
      }));
      notify(kind === "thread" ? "讨论已发布" : "随笔已发布", "success");
    },
    onReplySalonPost: async (postId, body, parentReplyId) => {
      await port.replySalonPost(postId, body, parentReplyId);
      if (!sameView()) return;
      notify("回应已发送", "success");
    },
    onSelectEdition: async (slug) => {
      if (!sameView() || changingSession.current) return;
      await requireRefresh(refreshLibrary(slug));
    },
    onLoadLibraryWork: async (slug, chapterSlug) => {
      if (!sameView() || changingSession.current) throw new Error("暂时无法查看");
      const work = await port.loadLibraryWork(slug, chapterSlug);
      if (!sameView() || changingSession.current) throw new Error("暂时无法查看");
      return work;
    },
    onUpdateReaderPrefs: updateReaderPrefs,
    onToggleDark: toggleDarkQuick,
    chromeController,
    ...(supportsSystemLookup()
      ? { onOpenSystemLookup: (term: string) => port.openSystemDictionary(term) }
      : {}),
    ...readingTools,
    readerSyncNotice,
    onRefresh: (kind, month, sort) => selectSalon(kind, month, sort, true),
    onEnsureLibrary: async () => {
      await ensureLibrary();
    },
    initialNoteDraft: salonDraftText,
    onClearInitialNoteDraft: () => setSalonDraftText(null),
    onLoadAskboxPage: (query) => port.getAskboxPage(query),
    onLoadAskboxWorks: (scope, eventSlug) => port.listAskboxWorks(scope, eventSlug),
    onRunAskboxAction: (action) => port.runAskboxAction(action),
    onNotify: notify,
    initialAskboxFocus: askboxFocus,
    onClearInitialAskboxFocus: () => setAskboxFocus(null),
  };

  const readerProps: UnifiedReaderViewProps | null = activeBook
    ? {
        initialLocation: readerLocation(openTarget),
        jumpRequest: readerLocation(jumpRequest),
        globalPrefs: displayTypography,
        publisherStatus,
        publisherEdits: effectivePublisherEdits,
        onResetBookTypography: () => {
          const snapshot = bookType.bookTypographyOverride;
          if (!snapshot) return;
          void bookType.patchBookTypography(null, () => {
            const toast: ToastItem = {
              id: "undo-typography",
              message: "已恢复全局排版",
              actionLabel: "撤销",
              onAction: () => {
                if (reader.current?.book.id === activeBook.id)
                  void bookType.patchBookTypography(snapshot);
              },
            };
            pushToast(toast);
          });
        },
        bookTypographyOverride: displayBook,
        onUpdateBookTypography: (patch: Parameters<typeof bookType.patchBookTypography>[0]) => {
          setToasts((items) => withoutToasts(items, (item) => item.id === "undo-typography"));
          return bookType.patchBookTypography(patch);
        },
        bookTypographyError: bookType.bookTypographyError,
        retainChapterAnchor,
        onReselectOriginal: async () => {
          const current = reader.current;
          if (!current || current.window !== openWindow || activeBook.origin !== "local") return;
          const live = () =>
            current === reader.current &&
            current.window === openWindow &&
            !current.reparsing &&
            currentAccount(accountVersion);
          if (!live()) return;
          try {
            const bound = await port.relinkBookFile(activeBook.id);
            if (!bound || !live()) return;
            if (bound.id !== activeBook.id) throw new Error("Book identity changed");
            const replacement = new BookWindow(port, activeBook.id);
            await replaceReaderWindow(current, replacement, live, (view) => {
              const status =
                view.publisherStatus ??
                (view.chapters.some((ch) => ch.publisher) ? "restored" : "reselect_required");
              const failed = status === "parse_failed" || status === "reselect_required";
              setPublisherStatus(status);
              notify(publisherMessages[status], failed ? "error" : "neutral");
              return !failed;
            });
          } catch {
            if (live()) {
              setPublisherStatus("parse_failed");
              notify(publisherMessages.parse_failed, "error");
            }
          }
        },
        onActiveBookId: (id) => {
          if (reader.current?.target === openTarget && activeBook.id === id)
            mountedReaderId.current = id;
        },
        initialChapterIndex: openTarget?.chapterIndex ?? activeBook.currentChapterIndex,
        ...(openTarget?.paragraphIndex !== undefined
          ? { initialParagraphIndex: openTarget.paragraphIndex }
          : {}),
        onLoadAnnotationBody: loadAnnotationBody,
        onLoadChapterEndnotes: loadChapterEndnotes,
        onReparse: reparseBook,
        onLoadChapter: async (index) => {
          const current = reader.current;
          if (!current || current.window !== openWindow) return;
          const source = current.window;
          try {
            const chapter = await source.load(index);
            if (
              current !== reader.current ||
              source !== current.window ||
              chapter?.windowInvalidated?.aborted
            )
              return;
            return chapter;
          } finally {
            // A miss can also evict invalidated bodies.
            if (source === current.window) syncReaderWindow(current);
          }
        },
        onChapterChange: (index) => {
          const current = reader.current;
          if (!current || current.window !== openWindow) return;
          if (activeBook.origin === "local") current.chapterIndex = index;
          current.window.activate(index);
          void refreshBubbles(activeBook, index);
        },
        ...(activeBook.origin === "local" && activeBook.format === "TXT"
          ? { onReloadWithEncoding: reloadTxtEncoding }
          : {}),
        ...readingTools,
        readerSyncNotice,
        book: activeBook,
        chapters: openChapters,
        ...(openReader?.logicalToc && { logicalToc: openReader.logicalToc }),
        getPreviewWindow: (chapter) =>
          chapter.windowId && chapter.windowInvalidated
            ? {
                bookId: activeBook.id,
                chapterKey: chapter.key,
                chapterIndex: chapter.index,
                windowId: chapter.windowId,
                signal: chapter.windowInvalidated,
              }
            : undefined,
        marks: readerMarks,
        bookmarks: openBookmarks,
        coReadingBubbles: openBubbles,
        isDark,
        interfacePaper: appearance.interfacePaper,
        isLoggedIn: Boolean(session?.authenticated),
        prefs:
          activeBook.format === "CBZ" ||
          activeBook.format === "ZIP" ||
          activeBook.presentation === "comic"
            ? displayTypography
            : displayPrefs,
        onToggleDark: toggleDarkQuick,
        onUpdatePrefs: updateReaderPrefs,
        onToggleHideAnnotations: async (hide) => {
          const generation = accountGeneration.current;
          const current = () =>
            currentAccount(generation) && !isWithdrawn(activeBook, deniedBooks.current);
          if (!sameView() || !current()) return;
          try {
            await port.setBookHideAnnotations(activeBook.id, hide);
          } catch {
            if (current()) notify("批注显示设置保存失败，请重试", "error");
            return;
          }
          if (!current()) return;
          setBooks((prev) =>
            prev.map((b) => (b.id === activeBook.id ? { ...b, hideAnnotations: hide } : b)),
          );
        },
        onSaveProgress: (params) => {
          if (reader.current?.target !== openTarget) return;
          const id = activeBook.id;
          const messageId = "progress:" + id;
          const current = () => sameView() && !isWithdrawn(activeBook, deniedBooks.current);
          progressWrites.enqueue({
            progress: params,
            current,
            write: async (progress) => {
              const saved = await port.saveReadingProgress({ bookId: id, ...progress });
              if (!current()) return;
              invalidateStats();
              setToasts((items) => withoutToasts(items, (item) => item.id === messageId));
              if (!saved) {
                void refreshShelf(true);
                return;
              }
              setBooks((items) => {
                const index = items.findIndex(
                  (item) => item.id === id && item.origin === saved.origin,
                );
                if (index < 0 || items[index] === saved) return items;
                const next = items.slice();
                next[index] = saved;
                return next;
              });
            },
            failed: (retry) => offerRetry(messageId, "阅读进度保存失败", retry),
          });
        },
        onUpsertMark: async (mark) => {
          if (!sameView() || changingSession.current) throw new Error("暂时无法保存");
          const saved = await port.upsertMark(mark);
          await refreshAfterMarkWrite(
            saved.partition ?? (activeBook.origin === "local" ? "personal" : "account"),
          );
          return saved;
        },
        onDeleteMark: noteActions.onDeleteMark,
        onToggleBookmark: async (input) => {
          const current = reader.current;
          const added = await port.toggleBookmark({
            bookId: activeBook.id,
            ...input,
          });
          if (sameView() && activeBook.origin === "local") scheduleSmartByosSync();
          if (current && current === reader.current) await refreshBookmarks(activeBook.id);
          return added;
        },
        onSearchBook: (query) => port.searchFullText(query, activeBook.id),
        ...(supportsSystemLookup()
          ? { onOpenSystemLookup: (term: string) => port.openSystemDictionary(term) }
          : {}),
        onUpdateBookMemo: async (memo) => {
          await port.updateBookMetadata(activeBook.id, { bookMemo: memo });
          await refreshShelf(true);
        },
        onCreateCoReadingBubble: async (input) => {
          const current = reader.current;
          if (!current || current.book.id !== activeBook.id) return;
          await port.createCoReadingBubble({
            ...input,
            bookId: activeBook.coReadingBookId ?? activeBook.id,
            chapterIndex: current.chapterIndex,
          });
          await refreshBubbles(activeBook);
        },
        onReplyCoReadingBubble: async (bubbleId, body) => {
          await port.replyCoReadingBubble(bubbleId, body);
          await refreshBubbles(activeBook);
        },
        onToggleBubbleLike: async (bubbleId) => {
          await port.toggleBubbleLike(bubbleId);
          await refreshBubbles(activeBook);
        },
        onWithdrawBubble: async (bubbleId) => {
          await port.withdrawCoReadingBubble(bubbleId);
          await refreshBubbles(activeBook);
        },
        onShareExcerptToCircle: (quote) => {
          if (!sameView() || reader.current?.book.id !== activeBook.id) return;
          if (activeBook.origin === "coreading") {
            notify("共读原文不能作为普通摘句分享，请使用共读批注");
            return;
          }
          selectTab("coreading", () =>
            setCircleDraftQuote({
              quote,
              bookTitle: activeBook.title,
              bookAuthor: activeBook.author,
            }),
          );
        },
        onSendExcerptToSalon: (quote) => {
          if (!sameView() || reader.current?.book.id !== activeBook.id) return;
          if (activeBook.origin === "coreading") return;
          selectTab("powlshaw", () =>
            setSalonDraftText(`> ${quote}\n\n—— 摘自《${activeBook.title}》\n\n`),
          );
        },
        share: readerShare,
        onRequestShare: (request: ShareRequest) => {
          const slot = reader.current;
          if (currentSession.current === undefined) {
            notify("正在确认登录状态，请稍后重试");
            return false;
          }
          if (
            !sameView() ||
            changingSession.current ||
            privateScreen ||
            showAuthModal ||
            pendingBook.current ||
            !slot ||
            !openTarget ||
            slot.book.id !== activeBook.id ||
            slot.book.origin !== "local" ||
            slot.book.stableIdentity !== activeBook.stableIdentity ||
            mountedReaderId.current !== activeBook.id
          ) {
            return false;
          }
          const owner = slot.window;
          const original = owner.chapters.find((c) => c.index === request.chapterIndex);
          if (!original) return false;
          const signal = original.windowInvalidated;
          const revision = original.windowGeneration;
          const { id, coReadingBookId, coReadingSlug } = activeBook;
          const sourceLive = () => {
            if (
              privateScreen ||
              reader.current !== slot ||
              slot.window !== owner ||
              pendingBook.current ||
              slot.chapterIndex !== request.chapterIndex
            ) {
              return false;
            }
            const ch = owner.chapters.find((c) => c.index === request.chapterIndex);
            if (
              !ch ||
              ch.key !== request.chapterKey ||
              ch.deferred ||
              signal?.aborted ||
              ch.windowInvalidated?.aborted ||
              (revision && ch.windowGeneration !== revision) ||
              (signal && ch.windowInvalidated !== signal)
            ) {
              return false;
            }
            return ![id, coReadingBookId, coReadingSlug].some(
              (alias) =>
                !!alias &&
                (deniedLocalIds.current.has(alias) || deniedBooks.current.has(readingKey(alias))),
            );
          };
          return readerShares.begin(
            request,
            activeBook,
            !!currentSession.current?.authenticated,
            sourceLive,
          );
        },
        onDismissShare: (ticket: ShareTicket) => readerShares.close(ticket),
        onPublishShare: (ticket: ShareTicket, post: SharePost): Promise<ShareResult> =>
          readerShares.publish(
            ticket,
            async () => {
              if (post.destination === "circle") {
                await port.publishCircleExcerpt(post.input);
                return "published";
              }
              const created = await port.publishSalonNote({
                ...post.input,
                kind: "note",
              });
              if (created.pendingSync) return "pending";
              const activeQuery = salonQuery.current.query;
              if (activeQuery.kind === "note") {
                ++salonQuery.current.generation;
                pendingReads.current.delete("salon");
                if (activeQuery.month || activeQuery.sort === "reply") {
                  void loadSalon();
                  return "published";
                }
              }
              setSalonLoadingByKind((prev) => ({ ...prev, note: false }));
              setSalonErrorByKind((prev) => ({ ...prev, note: null }));
              setSalonByKind((prev) => ({
                ...prev,
                note: [created, ...prev.note.filter((item) => item.id !== created.id)],
              }));
              return "published";
            },
            () => {
              if (post.destination === "circle") {
                pendingReads.current.delete("circle");
                ++circleQuery.current.generation;
                void refreshCircle(false);
                notify("已发布至书友圈", "success");
              } else {
                notify("随笔已发布", "success");
              }
            },
          ),
        shareOffline: isOffline,
        chromeController,
        onDrawerBlockingChange: setReaderDrawerBlocking,
        onNotify: notify,
        onClose: () => {
          setReaderDrawerBlocking(false);
          closeReader();
        },
      }
    : null;
  if (appLockLoaded !== "ready") {
    return (
      <main className="fixed inset-0 grid place-content-center justify-items-center gap-4 bg-[var(--bg-page)] text-[var(--ink-primary)]">
        {appLockLoaded === "error" ? (
          <>
            <p role="alert">无法读取应用锁设置，请重试</p>
            <button
              type="button"
              className="ps-touch-btn ps-ui-label px-4"
              onClick={() => void loadAppLock()}
            >
              重试
            </button>
          </>
        ) : (
          <p role="status" className="relative text-center">
            正在读取应用锁设置…
            {appLockLoaded === "slow" && (
              <span className="absolute top-full left-1/2 mt-4 w-[min(20rem,85vw)] -translate-x-1/2 text-sm">
                首次升级书库可能需要一些时间，请保持应用开启。
              </span>
            )}
          </p>
        )}
      </main>
    );
  }

  return (
    <ReaderDisplayName value={publicReaderName(session)}>
      <WishProvider
        key={accountVersion}
        items={wishes.items}
        isLoggedIn={!!session?.authenticated}
        onToggleWish={(item, wished) => {
          if (!sameOverlay()) return;
          return wishes.onToggleWish(item, wished);
        }}
        onRequireLogin={() => setAuthModalOpen(true)}
      >
        <AppShell
          readerOpen={!!readerProps}
          toastSlotRef={toastSlotRef}
          shelfSlotRef={shelfSlotRef}
          focusProfileRef={focusProfileRef}
          onSelectProfile={selectProfile}
          tuckedCloudHint={tuckedCloudHint}
          backgroundJobs={
            !privateScreen &&
            surface !== "hidden" &&
            !reading &&
            hasBackgroundJobs && (
              <Suspense fallback={null}>
                <LazyBackgroundJobsPill
                  activeTab={activeTab}
                  readerOpen={!!readerProps}
                  libraryOp={libraryOp}
                  ftsPendingBooks={ftsPendingBooks}
                  ftsSuppressed={!!libraryOp || !!cloud || suppressIndex || shelfReport}
                  inStack
                  viewButtonRef={focusCloudCard}
                  cloudTucked={!!cloud?.tucked}
                  onTuckCloud={tuckCloud}
                  libraryTucked={!!libraryOp && hiddenLibraryId === libraryOp.opId}
                  onTuckLibrary={() => {
                    if (!libraryOp?.opId || libraryOp.opId !== libraryHead.current?.opId) return;
                    setHiddenLibraryId(libraryOp.opId);
                    if (libraryOp.kind === "import") setSuppressIndex(true);
                  }}
                  byosSyncing={byosBgSyncing}
                  byosProgress={byosBgProgress}
                  onGoShelf={() => selectTab("shelf")}
                  onOpenCloudSync={openCloudSync}
                  onCancelLibraryOp={cancelLibraryOp}
                  onCancelByosSync={async () => {
                    await cancelByosBackground().catch(() =>
                      notify("取消同步失败，请重试", "error"),
                    );
                  }}
                />
              </Suspense>
            )
          }
          activeTab={activeTab}
          onSelectTab={selectTab}
          isDark={isDark}
          onToggleDark={toggleDarkQuick}
          onQuickImport={() => selectTab("shelf", () => void importPicker("copy"))}
          onWindowMinimize={() => void windowAction("minimize")}
          onWindowMaximize={() => void windowAction("toggleMaximize")}
          onWindowClose={() => void windowAction("close")}
          onGlobalSearch={openSearch}
          unreadInboxCount={unreadCount}
          isDesktopTauri={desktopChrome}
        >
          {sessionIssue && (
            <div
              role="status"
              className="ps-ui-label flex items-center justify-center gap-2 bg-[var(--bg-sheet)] px-4 text-[13px]"
            >
              {sessionIssue === "logout" ? "本机登录信息未能清理完成" : "暂时无法确认登录状态"}
              <button
                type="button"
                className="min-h-[44px] min-w-[44px] cursor-pointer border-0 bg-transparent text-[var(--accent-vermilion-ink)] underline underline-offset-2"
                onClick={() =>
                  sessionIssue === "logout" ? void logout() : void verifySession(true)
                }
              >
                重试
              </button>
            </div>
          )}
          <Suspense fallback={<ClientSurfaceFallback />}>
            {visitedTabs.has("shelf") ? (
              <Activity mode={activeTab === "shelf" ? "visible" : "hidden"}>
                <TabScrollRestore tab="shelf" ticket={visitTicket} restore={restoreTabScroll} />
                <BookshelfView
                  {...{
                    downloadStates: coReadingDownloads,
                    dropReportHost:
                      activeTab === "shelf" && !reading && !privateScreen ? shelfSlot : null,
                    onDropReportVisibleChange: setShelfReport,
                    opProgress: libraryOp,
                    onCancelLibraryOp: cancelLibraryOp,
                    byosConnected: byos.connected,
                    withdrawableCoReadingIds,
                    folderScanPreview,
                    onCloseFolderScanPreview: () => setFolderScanPreview(null),
                    onConfirmFolderScan: confirmFolderScan,
                    nativeDragging,
                    onSavePng: savePng,
                    onSharePng: sharePng,
                    onCopyPng: copyPng,
                  }}
                  books={books}
                  shelfLoadState={shelfLoadState}
                  onRetryShelf={refreshShelf}
                  groups={groups}
                  isOffline={isOffline}
                  largeText={appearance.largeText}
                  importingNote={importingNote}
                  importNotice={importNotice}
                  onDismissImportNotice={() => setImportNotice(null)}
                  onOpenBook={(book) =>
                    leaveReader(() => {
                      if (canOpenBook(book)) void openBook(book);
                    })
                  }
                  onOpenBookAtLocation={openAtLocation}
                  onLoadBookJourney={async (bookId, cursor) => {
                    const book = books.find((item) => item.id === bookId);
                    if (!book || !canOpenBook(book)) throw new Error("暂时无法查看");
                    const journey = await port.getBookJourney(bookId, cursor);
                    if (!canOpenBook(book) || journey.bookId !== bookId)
                      throw new Error("暂时无法查看");
                    return journey;
                  }}
                  onImportFiles={(files, mode) => {
                    if (nativeDragging) return;
                    void importBooks(`正在导入 ${files.length} 个文件…`, () =>
                      port.importBrowserFiles(files, mode),
                    );
                  }}
                  onImportNativePicker={importPicker}
                  onImportNativeFolder={onImportNativeFolder}
                  onCreateGroup={async (name) => {
                    await port.createShelfGroup(name);
                    await refreshGroups(true);
                  }}
                  onDeleteGroup={async (id) => {
                    await port.deleteShelfGroup(id);
                    await Promise.all([refreshShelf(true), refreshGroups(true)]);
                  }}
                  onAssignGroup={async (bookIds, groupId) => {
                    await port.assignBooksToGroup(bookIds, groupId);
                    await Promise.all([refreshShelf(true), refreshGroups(true)]);
                    notify("已更新分组");
                  }}
                  onUpdateMetadata={async (bookId, patch) => {
                    try {
                      const saved = await port.updateBookMetadata(bookId, patch);
                      if (!saved) throw new Error("missing_book");
                      if (!sameView() || isWithdrawn(saved, deniedBooks.current)) return false;
                      setBooks((prev) => prev.map((book) => (book.id === bookId ? saved : book)));
                      notify("书籍信息已保存", "success");
                      return true;
                    } catch (error) {
                      notify(importErrorMessage(error, "书籍信息保存失败，请重试"), "error");
                      return false;
                    }
                  }}
                  onMarkFinished={async (bookIds, finished) => {
                    await port.markBooksFinished(bookIds, finished);
                    await refreshPartition(true);
                  }}
                  onResetProgress={async (bookId) => {
                    await port.resetBookProgress(bookId);
                    await refreshPartition(true);
                    notify("已重置阅读进度");
                  }}
                  onRemoveBooks={removeBooks}
                  onRelinkFile={async (bookId) => {
                    try {
                      if (await port.relinkBookFile(bookId)) {
                        await refreshPartition(true);
                        notify("书籍文件已重新关联", "success");
                      }
                    } catch (error) {
                      notify(importErrorMessage(error, "无法重新关联，请检查文件后重试"), "error");
                    }
                  }}
                  onDownloadCoReading={onDownloadBook}
                  onOpenSubmitCoReading={() => {
                    if (!session?.authenticated) {
                      setAuthModalOpen(true);
                      return;
                    }
                    setSubmitCoReading({ open: true, book: null });
                  }}
                  onSubmitToCoReading={(book) => {
                    if (!session?.authenticated) {
                      setAuthModalOpen(true);
                      return;
                    }
                    setSubmitCoReading({ open: true, book });
                  }}
                  onOpenGlobalSearch={openSearch}
                  onGoCoReading={() => selectTab("coreading")}
                  onGoByosRestore={() => openCloudSync("overview")}
                />
              </Activity>
            ) : null}
            {visitedTabs.has("coreading") ? (
              <Activity mode={activeTab === "coreading" ? "visible" : "hidden"}>
                <TabScrollRestore tab="coreading" ticket={visitTicket} restore={restoreTabScroll} />
                <>
                  <LazyCoReadingView {...community} downloadStates={coReadingDownloads} />
                  {(wishes.source?.kind === "coreading" || wishes.source?.kind === "booklist") && (
                    <CoReadingWishSource
                      source={wishes.source}
                      view={community}
                      onClose={resetWishes}
                    />
                  )}
                </>
              </Activity>
            ) : null}
            {visitedTabs.has("powlshaw") ? (
              <Activity mode={activeTab === "powlshaw" ? "visible" : "hidden"}>
                <TabScrollRestore tab="powlshaw" ticket={visitTicket} restore={restoreTabScroll} />
                <>
                  <LazyPowlshawSpaceView {...space} />
                  {(wishes.source?.kind === "salon_collection" ||
                    wishes.source?.kind === "salon_work") && (
                    <PowlshawWishSource source={wishes.source} view={space} onClose={resetWishes} />
                  )}
                </>
              </Activity>
            ) : null}
            {visitedTabs.has("profile") ? (
              <Activity mode={activeTab === "profile" ? "visible" : "hidden"}>
                <TabScrollRestore tab="profile" ticket={visitTicket} restore={restoreTabScroll} />
                <LazyProfileDashboardView
                  {...apiOriginActions}
                  externalByosSyncing={byosBgSyncing}
                  externalByosProgress={byosBgProgress}
                  onCancelByosSync={cancelByosBackground}
                  fontPrefs={displayTypography}
                  onChooseFont={(fontKey, weight) => {
                    const current = typography.typographyV2 ?? { version: 2 as const };
                    updateReaderPrefs({
                      fontKey,
                      usePublisherStyles: false,
                      typographyV2: {
                        ...current,
                        font: {
                          ...current.font,
                          family: fontKey,
                          weight: Math.max(300, Math.min(700, weight)),
                          publisherMode:
                            current.font?.publisherMode === "uniform" ? "uniform" : "smart",
                        },
                      },
                    });
                  }}
                  openSettingsNonce={openSettingsNonce}
                  onSettingsOpened={() => setOpenSettingsNonce(0)}
                  onOpenBook={(book) => {
                    void openBook(book);
                  }}
                  openCloudSyncNonce={openCloudSyncNonce}
                  cloudSyncSection={cloudSyncSection}
                  onCloudSyncOpened={() => setOpenCloudSyncNonce(0)}
                  onByosStatusSync={(next) => {
                    if (
                      sameView() &&
                      connectionVersion === byosConnectionGeneration.current &&
                      !changingSession.current
                    )
                      acceptCloudStatus(next);
                  }}
                  session={session}
                  isDark={isDark}
                  appearance={appearance}
                  stats={stats}
                  books={books}
                  marks={marks}
                  inbox={inbox}
                  byos={byos}
                  onStartGoogleDriveAuth={onStartGoogleDriveAuth}
                  onCancelGoogleDriveAuth={onCancelGoogleDriveAuth}
                  onFinishGoogleDriveAuth={onFinishGoogleDriveAuth}
                  onTakePendingOAuthUrl={onTakePendingOAuthUrl}
                  storage={storage}
                  onRefreshStorage={refreshStorage}
                  appLock={appLock}
                  watchRoots={watchRoots}
                  devices={devices}
                  onToggleDark={toggleDarkQuick}
                  onUpdateAppearance={(patch) => {
                    if (patch.themePreference === "light") clearExtraDim();
                    const next = { ...appearance, ...patch };
                    setAppearance(next);
                    queueAppearanceSave(next);
                  }}
                  onOpenLogin={() => setAuthModalOpen(true)}
                  onLogout={logout}
                  onUpdateProfile={async (patch) => {
                    const generation = accountGeneration.current;
                    const updated = await port.updateProfile(patch);
                    if (generation !== accountGeneration.current || changingSession.current) return;
                    ++sessionRequest.current;
                    if (applySession(updated)) refreshAccount();
                  }}
                  onChangePassword={(input) => port.changePassword(input)}
                  onRefreshDevices={() => requireRefresh(refreshDevices())}
                  onRevokeDevice={async (id) => {
                    const generation = accountGeneration.current;
                    await port.revokeDevice(id);
                    if (generation !== accountGeneration.current) return;
                    setDevices((prev) => prev.filter((device) => device.id !== id));
                    void refreshDevices();
                  }}
                  onMarkAllInboxRead={async () => {
                    const generation = accountGeneration.current;
                    await port.markAllInboxRead();
                    if (generation !== accountGeneration.current) return;
                    requests.current.delete("inbox");
                    setInbox((prev) =>
                      prev.some((item) => !item.read)
                        ? prev.map((item) => (item.read ? item : { ...item, read: true }))
                        : prev,
                    );
                  }}
                  onOpenAskbox={(targetUrl) => {
                    let focus: AskboxFocusTarget = { tab: "received", filter: "all" };
                    if (targetUrl) {
                      try {
                        const parsed = new URL(targetUrl, "https://powlshaw.com");
                        const tabParam = parsed.searchParams.get("tab");
                        const filterParam = parsed.searchParams.get("filter");
                        const itemParam = parsed.searchParams.get("item") ?? undefined;
                        const refParam = parsed.searchParams.get("ref") ?? undefined;
                        focus = {
                          tab:
                            tabParam === "sent" || tabParam === "public" || tabParam === "received"
                              ? tabParam
                              : "received",
                          filter:
                            filterParam === "pending" ||
                            filterParam === "answered" ||
                            filterParam === "archived" ||
                            filterParam === "all"
                              ? filterParam
                              : "all",
                          ...(itemParam ? { itemId: itemParam } : {}),
                          ...(refParam ? { ref: refParam } : {}),
                        };
                      } catch {
                        // Fall back to received inbox view.
                      }
                    }
                    selectTab("powlshaw", () => setAskboxFocus(focus));
                  }}
                  {...noteActions}
                  onOpenBookAtLocation={openAtLocation}
                  onConfigureByos={async (input) => {
                    if (!sameView() || changingSession.current) return;
                    invalidateByosConnection();
                    const current = captureByosOwner();
                    const autoSyncOnLaunch =
                      input.autoSyncOnLaunch ?? autoSyncDraft ?? byos.autoSyncOnLaunch ?? true;
                    const next = await port.configureByos({
                      ...input,
                      autoSyncOnLaunch,
                    });
                    if (current()) commitByosConnection(next, autoSyncOnLaunch);
                  }}
                  autoSyncOnLaunch={autoSyncDraft ?? byos.autoSyncOnLaunch ?? true}
                  onToggleAutoSync={async (enabled) => {
                    if (!sameView() || changingSession.current) return;
                    if (!byos.connected || driveAttempt.current) {
                      setAutoSyncDraft(enabled);
                      return;
                    }
                    const current = captureByosOwner();
                    try {
                      const next = await port.updateByosPolicy({ autoSyncOnLaunch: enabled });
                      if (!current()) return;
                      requests.current.delete("cloudStatus");
                      acceptCloudStatus(next);
                      setAutoSyncDraft(null);
                    } catch {
                      if (current()) notify("自动同步设置保存失败", "error");
                    }
                  }}
                  onTestByosConnection={(input) => port.testByosConnection(input)}
                  onTriggerByosSync={() => syncCloud()}
                  onUpdateByosPolicy={async (policy) => {
                    if (!sameView() || changingSession.current) return;
                    const current = captureByosOwner();
                    const next = await port.updateByosPolicy(policy);
                    if (!current()) return;
                    requests.current.delete("cloudStatus");
                    acceptCloudStatus(next);
                    return next;
                  }}
                  onListByosContent={port.listByosContent}
                  onDeleteByosCloudBook={(bookId) => port.deleteByosCloudBook(bookId)}
                  onResolveConflict={async (id, res) => {
                    if (!sameView() || changingSession.current) return;
                    const current = captureByosOwner();
                    const next = await port.resolveByosConflict(id, res);
                    if (!current()) return;
                    requests.current.delete("cloudStatus");
                    acceptCloudStatus(next);
                    notify("冲突已处理", "success");
                    void refreshPartition(true);
                  }}
                  onDisconnectByos={async () => {
                    if (!sameView() || changingSession.current) return;
                    invalidateByosConnection();
                    const current = captureByosOwner();
                    const next = await port.disconnectByos();
                    if (!current()) return;
                    invalidateByosConnection();
                    setAutoSyncDraft(null);
                    acceptCloudStatus(next);
                    notify("已断开云盘连接");
                  }}
                  onExportBackup={(inc) => port.exportLocalBackup(inc)}
                  {...(isTauriRuntime()
                    ? {
                        onImportBackup: async (request) => {
                          const generation = accountGeneration.current;
                          if (!sameView() || changingSession.current)
                            throw new Error("暂时无法恢复备份");
                          const result = await port.importLocalBackup(request);
                          if (
                            (result.restored || "undone" in result) &&
                            currentAccount(generation)
                          ) {
                            await refreshAllLocal();
                          }
                          return result;
                        },
                      }
                    : {})}
                  {...profileReadingTools}
                  {...updateControls}
                  updateInfo={updater.info}
                  updateIgnoredVersion={updater.prefs.ignoredVersion}
                  onCheckUpdate={(fresh) => updater.checkForUpdate(fresh)}
                  onOpenExternalUrl={(url) => port.openExternalUrl(url)}
                  onDownloadUpdate={async (url) => {
                    if (canDownloadUpdate) updater.setModalOpen(true);
                    else await port.openExternalUrl(url);
                  }}
                  onIgnoreUpdateVersion={(ver) => void updater.ignoreVersion(ver)}
                  onClearCache={async (clearIncompleteTransfers = false, categories) => {
                    const usage = await port.clearCache(clearIncompleteTransfers, categories);
                    if (sameView()) {
                      requests.current.delete("storage");
                      setStorage(usage);
                    }
                    return usage;
                  }}
                  onSaveAppLock={async (cfg, pin) => {
                    const state = appLockSaveRef.current;
                    ++state.readGeneration;
                    const save = state.chain.then(async () => {
                      setAppLock(await port.saveAppLockConfig(cfg, pin));
                    });
                    state.chain = save.catch(() => {});
                    await save;
                  }}
                  onAddWatchRoot={async () => {
                    const added = await port.addWatchRoot();
                    if (added) {
                      if (added.failedCount)
                        notify(`已添加文件夹，有 ${added.failedCount} 个文件未导入`, "neutral");
                      await refreshWatchRoots();
                      await Promise.all([refreshPartition(true), refreshGroups(true)]);
                    }
                  }}
                  onRemoveWatchRoot={async (id) => {
                    await port.removeWatchRoot(id);
                    await refreshWatchRoots();
                  }}
                  onNotify={notify}
                />
              </Activity>
            ) : null}
          </Suspense>
        </AppShell>
        {wishes.open && !privateScreen && (
          <Suspense fallback={null}>
            <ShellWishDrawer
              open
              onClose={resetWishes}
              sourceAvailability={wishes.sourceAvailability}
              onOpenSource={(item) => {
                leaveReader(() => {
                  if (!sameOverlay()) return;
                  const tab = wishes.openSource(item);
                  if (tab) {
                    if (pendingBook.current) cancelPendingOpen();
                    visitTab(tab);
                  }
                });
              }}
            />
          </Suspense>
        )}
      </WishProvider>

      {/* Unified Immersive Reader Overlay */}
      {readerProps ? (
        <Suspense fallback={<ReaderSurfaceFallback {...readerProps} />}>
          <ReaderSurfaceErrorBoundary key={openTarget?.key} onClose={closeReader}>
            <LazyUnifiedReaderView
              {...readerProps}
              displayAction={displayAction}
              leaveAction={leaveAction}
            />
          </ReaderSurfaceErrorBoundary>
        </Suspense>
      ) : null}

      <div
        className="contents"
        onKeyDown={(event) => {
          // Native dialogs handle Escape themselves. WarmDrawer handles it on
          // window, where the shelf reader also listens for unconsumed keys.
          if (!readerProps || event.key !== "Escape") return;
          if (event.target instanceof Element && event.target.closest("dialog"))
            event.stopPropagation();
          else event.preventDefault();
        }}
      >
        {submitCoReading.open && !privateScreen && (
          <Suspense fallback={null}>
            <CoReadingSubmitDrawer
              key={submitCoReading.book?.id ?? "picker"}
              open
              initialLocalBook={submitCoReading.book}
              shelfBooks={books}
              onClose={() => setSubmitCoReading({ open: false, book: null })}
              onPickFile={() => port.pickCoReadingSubmitFile()}
              onSubmit={(input) => port.submitCoReadingBook(input)}
              onSubmitted={async (result) => {
                notify(`已提交《${result.title}》到共读室`, "success");
                pendingReads.current.delete("lobby");
                await refreshLobby();
                selectTab("coreading");
              }}
            />
          </Suspense>
        )}
        {notesOpen && !privateScreen && (
          <Suspense fallback={null}>
            <AllNotesSheet
              {...noteActions}
              marks={marks}
              onOpenBookAtLocation={openAtLocation}
              isDark={isDark}
              onNotify={notify}
              savePng={savePng}
              onSharePng={sharePng}
              onCopyPng={copyPng}
              onClose={() => setNotesOpen(false)}
            />
          </Suspense>
        )}

        {showAuthModal && !privateScreen && (
          <Suspense fallback={null}>
            <NativeAuthModal
              onProbeConnection={apiOriginActions.probeApiOrigin}
              ref={authModalRef}
              open={showAuthModal}
              onClose={() => {
                setAuthModalOpen(false);
                if (shareLogin) readerShares.close(shareLogin);
              }}
              onLogin={(input) =>
                authenticate(
                  () => port.loginNative(input),
                  (user) => `欢迎回来，${user.displayName}`,
                )
              }
              onResetPassword={(input) =>
                authenticate(
                  () =>
                    port.resetPassword({
                      username: input.identifier,
                      resetToken: input.code,
                      newPassword: input.newPassword,
                    }),
                  () => "密码已重置",
                )
              }
              onRegister={(input) =>
                authenticate(
                  () => port.registerNative(input),
                  () => "注册成功，欢迎加入破晓",
                )
              }
            />
          </Suspense>
        )}

        {globalSearchOpen && !privateScreen && (
          <Suspense fallback={null}>
            <GlobalSearchDialog
              key={searchVersion}
              {...palette}
              open={globalSearchOpen}
              onClose={() => setGlobalSearchOpen(false)}
              onSearch={async (q) => {
                if (!sameOverlay() || changingSession.current) return [];
                const request = ++searchRequest.current;
                const hits = await port.searchFullText(q);
                if (!sameOverlay() || changingSession.current || request !== searchRequest.current)
                  return [];
                const visible = new Set(books.filter(canOpenBook).map((book) => book.id));
                const results = hits.filter((hit) => visible.has(hit.bookId));
                searchHitBooks.current = new Set(results.map((hit) => hit.bookId));
                return results;
              }}
            />
          </Suspense>
        )}
      </div>
      {updater.modalOpen && updater.info && !privateScreen && (
        <Suspense fallback={null}>
          <LazyAppUpdateModal updater={updater} />
        </Suspense>
      )}
      {privateScreen && (
        <Suspense
          fallback={
            <dialog
              ref={(node) => {
                if (node && !node.open) node.showModal();
              }}
              onCancel={(event) => event.preventDefault()}
              onKeyDown={(event) => event.stopPropagation()}
              aria-label="隐私保护"
              className="fixed inset-0 m-0 h-dvh max-h-none w-full max-w-none border-0 bg-[var(--bg-page)]"
            />
          }
        >
          <PrivacyLockCurtain
            key={backgroundMaskActive ? "veil" : "pin"}
            locked={isAppLocked && !backgroundMaskActive}
            privacyMaskOnly={backgroundMaskActive}
            onVerifyPin={async (pin) => {
              if (verifyingPin.current || document.visibilityState !== "visible") return false;
              const epoch = lockEpoch.current;
              verifyingPin.current = true;
              verifiedEpoch.current = null;
              try {
                await lockEvents.current;
                if (epoch !== lockEpoch.current) return false;
                const valid = await port.verifyAppLockPin(pin);
                if (epoch !== lockEpoch.current || !valid || document.visibilityState !== "visible")
                  return false;
                verifiedEpoch.current = epoch;
                return true;
              } catch {
                if (epoch === lockEpoch.current) setAppLockLoaded("error");
                return false;
              } finally {
                verifyingPin.current = false;
              }
            }}
            onUnlocked={() => {
              if (
                verifiedEpoch.current !== lockEpoch.current ||
                document.visibilityState !== "visible"
              )
                return;
              verifiedEpoch.current = null;
              setIsAppLocked(false);
              if (started.current) void verifySession(true);
            }}
          />
        </Suspense>
      )}

      <ToastViewport
        reading={reading}
        shellTarget={toastSlot}
        privateScreen={privateScreen}
        toasts={reading ? withoutToasts(toasts, isSyncToast) : toasts}
        onDismiss={(id) => {
          const shown = toasts.find((item) => item.id === id);
          if (shown) setToasts((items) => withoutToasts(items, (item) => item === shown));
        }}
      />
    </ReaderDisplayName>
  );
}

import { ReaderDisplayName, publicReaderName } from "./reader/ReaderDisplayName";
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
} from "react";
import {
  createReaderShare,
  type SharePost,
  type ShareRequest,
  type ShareResult,
  type ShareTicket,
} from "@/reader/readerShare";
import type { ReactNode } from "react";
import { flushSync } from "react-dom";
import {
  AppShell,
  CoReadingWishSource,
  PowlshawWishSource,
  ShellWishDrawer,
  type PrimaryTab,
} from "@/components/layout/AppShell";
import { ToastViewport, type ToastItem } from "@/components/primitives";
import { useOverlayViewport } from "@/components/primitives/useOverlayViewport";
import type { NativeAuthModalHandle } from "@/features/auth/AuthAndGlobalOverlays";

import type { BookRemoveConfirmPlan } from "@/features/bookshelf/BookRemoveDialog";
import {
  formatRemoveOutcomeNotice,
  importFailureNotice,
} from "@/features/bookshelf/bookshelf-import";
import type { CoReadingViewProps } from "@/features/coreading/CoReadingView";
import type { PowlshawSpaceViewProps } from "@/features/powlshaw/PowlshawSpaceView";
import type { AskboxFocusTarget } from "@/features/powlshaw/AskboxView";
import type { ProfileDashboardViewProps } from "@/features/profile/ProfileDashboardView";
import {
  mergeTypographyOverrides,
  pickDeviceLocalTypographyOverride,
  pickSyncableTypographyOverride,
} from "@powlshaw/contracts";
import type { CloudSyncFocusTarget } from "@/components/layout/BackgroundJobsPill";
import type { DriveProvider } from "@/ports/types";
import { driveCallback, autoSyncKey, readAutoSyncOnLaunch } from "@/features/profile/cloudPresets";
import { WishProvider } from "@/features/wishlist/WishProvider";
import { ProgressQueue } from "@/reader/reading-progress";
import { BookWindow } from "@/reader/book-window";
import { useAppCommands, type OpenTarget } from "@/lib/useAppCommands";
import {
  delayedSave,
  publisherEdits,
  storedTypography,
  loadDeviceTypographyOverride,
  saveDeviceTypographyOverride,
} from "@/lib/typography";
import { publisherMessages } from "./reader/publisherStyles";
import { useBookTypography } from "@/lib/useBookTypography";
import { useWishList } from "@/lib/useWishList";
import { useAppUpdater } from "@/features/update/useAppUpdater";
import type { UnifiedReaderViewProps } from "@/reader/UnifiedReaderView";

import {
  deriveEffectiveTheme,
  ensureOptionalReadingFontsLoaded,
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
const LazyUnifiedReaderView = lazy(() =>
  import("@/reader/UnifiedReaderView").then(({ UnifiedReaderView }) => ({
    default: UnifiedReaderView,
  })),
);

function ClientSurfaceFallback() {
  return <div className="min-h-[calc(100dvh-var(--ps-bottom-nav-h))] w-full" aria-hidden="true" />;
}

function ReaderSurfaceFallback() {
  return <div className="fixed inset-0 z-40 min-h-dvh bg-[var(--bg-page)]" aria-hidden="true" />;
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
type PendingRead = { key: string; result: Promise<boolean> };
function coalesce(
  reads: Map<string, PendingRead>,
  id: string,
  key: string,
  load: () => Promise<boolean>,
) {
  const pending = reads.get(id);
  if (pending?.key === key) return pending.result;
  const result = load().finally(() => {
    if (reads.get(id)?.result === result) reads.delete(id);
  });
  reads.set(id, { key, result });
  return result;
}

const SESSION_FOCUS_COOLDOWN_MS = 10 * 60 * 1000;
const FEED_FRESHNESS_MS = {
  coreading: 3 * 60 * 1000,
  powlshaw: 5 * 60 * 1000,
  profile: 3 * 60 * 1000,
};

function importErrorCode(error: unknown) {
  if (typeof error === "object" && error && "code" in error) return error.code;
  return error instanceof Error ? error.message : error;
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
const readingKey = (id: string) => `coreading:${id}`;

function indexDownloadProgress(
  current: Record<string, CoReadingDownloadProgress>,
  progress: CoReadingDownloadProgress,
) {
  return {
    ...current,
    [progress.bookId]: progress,
    ...(progress.slug ? { [progress.slug]: progress } : {}),
  };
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
      : readAutoSyncOnLaunch(status.autoSyncOnLaunch ?? true),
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
  const visitTab = useCallback((tab: PrimaryTab) => {
    const previous = activeTabRef.current;
    if (previous !== tab && typeof window !== "undefined") {
      tabScrollY.current[previous] = window.scrollY;
      activeTabRef.current = tab;
      window.requestAnimationFrame(() => {
        window.scrollTo({ top: tabScrollY.current[tab] ?? 0, behavior: "instant" });
      });
    }
    setActiveTab(tab);
    setVisitedTabs((previous) => {
      if (previous.has(tab)) return previous;
      return new Set(previous).add(tab);
    });
  }, []);
  const clearCoReadingDownloadEntries = useCallback(
    (ids: readonly (string | null | undefined)[]) => {
      const matches = new Set(ids.filter((id): id is string => !!id));
      if (!matches.size) return;
      const next = Object.fromEntries(
        Object.entries(coReadingDownloadsRef.current).filter(([key, progress]) => {
          return (
            !matches.has(key) && !matches.has(progress.bookId) && !matches.has(progress.slug ?? "")
          );
        }),
      );
      coReadingDownloadsRef.current = next;
      setCoReadingDownloads(next);
      for (const id of matches) downloadReadyNotified.current.delete(id);
    },
    [],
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
  const feedDataRef = useRef({ lobbyBooks, salonByKind, inbox });
  useEffect(() => {
    feedDataRef.current = { lobbyBooks, salonByKind, inbox };
  }, [lobbyBooks, salonByKind, inbox]);
  const [stats, setStats] = useState<ReadingStatsSummary>(emptyStats);
  const statsRead = useRef({ dirty: true, version: 0 });
  const byosConnectionGeneration = useRef(0);
  const lastAutoSyncAtRef = useRef(0);
  const byosDebounceRef = useRef<number | null>(null);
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
  const [appLockLoaded, setAppLockLoaded] = useState<"pending" | "ready" | "error">("pending");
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

  // Active reader state
  const [openBookId, setOpenBookId] = useState<string | null>(null);
  const [openTarget, setOpenTarget] = useState<(OpenTarget & { key: number }) | null>(null);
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
  const cancelPendingOpen = useCallback(() => {
    ++openGeneration.current;
    pendingBook.current = null;
  }, []);
  const reader = useRef<{ book: ShelfBook; chapterIndex: number; window: BookWindow } | null>(null);
  const [openChapters, setOpenChapters] = useState<readonly ReaderChapter[]>([]);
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
  const [notesOpen, setNotesOpen] = useState(false);
  const [submitCoReading, setSubmitCoReading] = useState<{
    readonly open: boolean;
    readonly book: ShelfBook | null;
  }>({ open: false, book: null });
  const [importingNote, setImportingNote] = useState<string | null>(null);
  const [folderScanPreview, setFolderScanPreview] = useState<FolderScanPreview | null>(null);
  const [nativeDragging, setNativeDragging] = useState(false);
  const [libraryOp, setLibraryOp] = useState<LibraryOpProgress | null>(null);
  const [ftsStatus, setFtsStatus] = useState<LibraryFtsStatus | null>(null);

  const [byosBgProgress, setByosBgProgress] = useState<ByosSyncProgress | null>(null);
  const byosBgSyncing = !!byosBgProgress;
  const hasBackgroundJobs = Boolean(
    libraryOp || byosBgSyncing || byosBgProgress || (ftsStatus?.pendingBooks ?? 0) > 0,
  );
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
      await lockEvents.current;
      await appLockSaveRef.current.chain;
      const config = await port.getAppLockConfig();
      if (generation !== appLockSaveRef.current.readGeneration) return;
      if (
        typeof config.enabled !== "boolean" ||
        typeof config.hasPin !== "boolean" ||
        (config.enabled && !config.hasPin)
      ) {
        throw new Error("应用锁设置不完整");
      }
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

  const isDark =
    deriveEffectiveTheme({
      themePreference: appearance.themePreference,
      systemTheme,
      extraDim: typography.extraDim,
    }) === "dark";

  const notify = useCallback((message: string, tone: ToastItem["tone"] = "neutral") => {
    const id = `t_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    setToasts((prev) => [...prev.slice(-2), { id, message, tone }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((item) => item.id !== id));
    }, 3200);
  }, []);

  const updater = useAppUpdater({
    port,
    onNotify: notify,
    onOpenExternalUrl: (url) => port.openExternalUrl(url),
    enabled: appLockLoaded === "ready" && !isAppLocked,
  });
  const updateControls = {
    updatePrefs: updater.prefs,
    onUpdateUpdatePrefs: updater.updatePrefs,
    onOpenUpdateModal: () => updater.setModalOpen(true),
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
  const effectivePublisherEdits = useMemo(
    () => publisherEdits(typography, bookType.bookTypographyOverride),
    [typography, bookType.bookTypographyOverride],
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

  const offerRetry = useCallback((id: string, message: string, retry: () => void) => {
    const toast: ToastItem = {
      id,
      message,
      tone: "error",
      actionLabel: "重试",
      onAction: retry,
    };
    setToasts((prev) => [...prev.filter((item) => item.id !== id).slice(-2), toast]);
    window.setTimeout(() => setToasts((prev) => prev.filter((item) => item !== toast)), 12000);
  }, []);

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
          setToasts((prev) =>
            prev.some((item) => item.id === id) ? prev.filter((item) => item.id !== id) : prev,
          );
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
  useBackHandler(activeTab !== "shelf", () => {
    if (pendingBook.current) cancelPendingOpen();
    visitTab("shelf");
  });
  useBackHandler(globalSearchOpen, () => setGlobalSearchOpen(false));
  useBackHandler(authModalOpen, () => authModalRef.current?.requestClose());
  useBackHandler(appLockLoaded !== "ready" || isAppLocked || backgroundMaskActive, () => {});

  // Reflect theme, paper & paper-mist onto DOM + <meta name="color-scheme"> per modern-web-guidance
  useEffect(() => {
    const root = document.documentElement;
    root.setAttribute("data-paper", appearance.interfacePaper);
    root.setAttribute("data-mist", appearance.paperMist ? "on" : "off");
    const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
    if (appearance.themePreference === "system") {
      root.removeAttribute("data-theme");
      if (meta) meta.content = "light dark";
    } else {
      root.setAttribute("data-theme", appearance.themePreference);
      if (meta) meta.content = appearance.themePreference;
    }
    chromeController.shell(resolveShellSurfaceHex(appearance.interfacePaper, isDark), !isDark);
  }, [appearance, isDark, chromeController]);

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
    };
    document.addEventListener("visibilitychange", onVis);

    return () => {
      mq.removeEventListener("change", onMq);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [appLock.privacyMaskOnBackground, appLock.enabled, appLock.hasPin, changeLockState]);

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

  const refreshShelf = useCallback(async () => {
    return read(
      "shelf",
      "书架刷新失败",
      () => port.listShelfBooks(),
      (items) => {
        const visible = items.filter(
          (book) =>
            book.origin === "local" ||
            (currentSession.current?.authenticated && !isWithdrawn(book, deniedBooks.current)),
        );
        setBooks(visible);
      },
      { onState: setShelfLoadState },
    );
  }, [port, read]);

  const refreshFonts = useCallback(
    () =>
      read("fonts", "本机字体读取失败", () => port.listCustomFonts(), setCustomFonts, {
        device: true,
      }),
    [port, read],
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
          void refreshShelf();
          void refreshWatchRoots();
        }),
      )
      .catch(() => undefined);
    return () => {
      disposed = true;
      void listen.then((unlisten) => unlisten?.());
    };
  }, [appLockLoaded, isAppLocked, refreshShelf, refreshWatchRoots]);

  const refreshGroups = useCallback(
    () =>
      read("groups", "书架分组刷新失败", () => port.listShelfGroups(), setGroups, { device: true }),
    [port, read],
  );

  const finishFolderScan = useCallback(
    (scan: FolderScanRun, cancelled = false) => {
      // The cancel response, progress event and scan promise can finish in any order.
      if (activeFolderScan.current !== scan) return;
      activeFolderScan.current = null;
      lastFinishedScan.current = scan;
      importBusy.current = false;
      setImportingNote(null);
      setLibraryOp((op) => (op?.phase === "scanning" ? null : op));
      if (cancelled) notify("已取消文件夹扫描");
    },
    [notify],
  );

  useEffect(() => {
    if (appLockLoaded !== "ready" || isAppLocked) {
      // A legacy host may finish while locked without a snapshot on unlock.
      setLibraryOp(null);
      setFtsStatus(null);
      return;
    }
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
        const scan = activeFolderScan.current;
        if (progress?.kind === "scan" && progress.opId) {
          // A cancelled scan can still send queued events after the next scan starts.
          if (
            progress.opId === lastFinishedScan.current?.opId &&
            (scan || progress.phase === "scanning")
          ) {
            return;
          }
          if (scan && progress.phase === "scanning") scan.opId = progress.opId;
        }
        if (progress?.phase === "done" || progress?.phase === "cancelled") {
          if (progress.phase === "cancelled" && progress.kind === "scan" && scan) {
            finishFolderScan(scan, true);
          }
          setLibraryOp(null);
          void refreshShelf();
          void refreshGroups();
        } else {
          setLibraryOp(progress);
        }
      },
    );
    const stopIndex = observeJob<LibraryFtsStatus>(
      (listener) => port.onLibraryFtsProgress?.(listener),
      () => port.getLibraryFtsStatus?.(),
      setFtsStatus,
    );
    return () => {
      stopLibrary();
      stopIndex();
    };
  }, [appLockLoaded, isAppLocked, port, refreshGroups, refreshShelf, finishFolderScan]);

  useEffect(() => {
    if (appLockLoaded !== "ready" || isAppLocked) {
      setByosBgProgress(null);
      return;
    }
    let disposed = false,
      revision = 0,
      reading = false,
      again = false;
    let head: ByosSyncProgress | null = null;
    const sequences = new Map<string, number>();
    let newestHeadSeq = -1;
    const current = () =>
      !disposed && accountVersion === accountGeneration.current && !changingSession.current;
    function show(progress: ByosSyncProgress | null) {
      head = progress;
      setByosBgProgress(progress);
    }
    function receive(progress: ByosSyncProgress, snapshot = false) {
      if (!current()) return;
      const { jobId, seq, phase } = progress;
      if (!jobId || !Number.isSafeInteger(seq) || seq <= (sequences.get(jobId) ?? -1)) return;
      const terminal = ["completed", "cancelled", "failed", "partial"].includes(phase);
      if (!terminal && !snapshot && seq <= newestHeadSeq) return;
      if (terminal) {
        sequences.set(jobId, Infinity);
        if (head?.jobId === jobId) {
          revision++;
          newestHeadSeq = Math.max(newestHeadSeq, seq);
          show(null);
        }
        if (!snapshot) void reconcile();
        return;
      }
      // A queued event never displaces the running job. Only the native
      // snapshot can promote a different job while the previous one is active.
      if (!snapshot && (progress.queued || (head && head.jobId !== jobId))) {
        void reconcile();
        return;
      }
      sequences.set(jobId, seq);
      newestHeadSeq = Math.max(newestHeadSeq, seq);
      revision++;
      show(progress);
    }
    async function reconcile() {
      if (!current() || !port.getByosSyncState) return;
      if (reading) {
        again = true;
        return;
      }
      reading = true;
      const before = revision;
      try {
        const state = await port.getByosSyncState();
        if (!current() || before !== revision) return;
        if (state?.progress) receive(state.progress, true);
        else {
          if (head) sequences.set(head.jobId, Infinity);
          show(null);
        }
      } catch {
        /* A failed read must not hide an active job. */
      } finally {
        reading = false;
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
      if (head && !document.hidden) void reconcile();
    }, 2500);
    const visible = () => {
      if (!document.hidden) void reconcile();
    };
    window.addEventListener("focus", visible);
    document.addEventListener("visibilitychange", visible);
    return () => {
      disposed = true;
      stop?.();
      window.clearInterval(poll);
      reconcileSync.current = () => {};
      window.removeEventListener("focus", visible);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [accountVersion, appLockLoaded, isAppLocked, port]);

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
    const id = byosBgProgress?.jobId;
    try {
      const { cancelled, state } = await port.cancelByosSync(id);
      if (accountVersion !== accountGeneration.current) return;
      if (state === "already_finished") {
        setByosBgProgress((previous) => (previous?.jobId === id ? null : previous));
      } else if (state === "committing") notify("正在完成最后提交…", "neutral");
      else if (cancelled)
        notify(state === "queued_cancelled" ? "已取消排队任务" : "正在停止同步…", "neutral");
      reconcileSync.current();
      return { cancelled, state };
    } catch {
      notify("取消同步失败，请重试", "error");
    }
  }, [accountVersion, byosBgProgress?.jobId, notify, port]);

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
    if (byosDebounceRef.current !== null) window.clearTimeout(byosDebounceRef.current);
    byosDebounceRef.current = null;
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

  const invalidateByosConnection = useCallback(() => {
    cancelSmartByosSync();
    ++byosConnectionGeneration.current;
    requests.current.delete("cloudStatus");
    const pending = driveAttempt.current;
    driveAttempt.current = null;
    setToasts((prev) => prev.filter((item) => !["sync", "cloud", "cloudStatus"].includes(item.id)));
    if (pending && !pending.finishing)
      void (pending.provider === "onedrive" ? port.cancelOneDriveAuth : port.byosGdriveCancelAuth)(
        pending.nonce,
      ).catch(() => {});
  }, [cancelSmartByosSync, port]);

  const refreshCloudStatus = useCallback(
    () =>
      read(
        "cloudStatus",
        "云盘状态读取失败",
        () => port.getByosStatus(),
        (value) => setByos(withSyncPreference(value)),
      ),
    [port, read],
  );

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
            setToasts((items) => items.filter((item) => item.id !== "stats"));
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
  useEffect(() => {
    profileVisible.current = activeTab === "profile" && !openBookId;
    if (profileVisible.current) void refreshStats();
  }, [activeTab, openBookId, refreshStats, accountVersion]);

  const refreshPartition = useCallback(async () => {
    if (changingSession.current) return;
    // Native aggregates include the active account as well as personal books.
    if (currentSession.current === undefined) {
      await refreshShelf();
      return;
    }
    invalidateStats();
    await Promise.all([
      refreshShelf(),
      refreshMarks(),
      refreshStats(),
      read("storage", "存储用量刷新失败", () => port.getStorageUsage(), setStorage),
    ]);
  }, [port, read, refreshMarks, refreshShelf, refreshStats, invalidateStats]);

  const refreshStorage = useCallback(() => {
    void read("storage", "存储用量刷新失败", () => port.getStorageUsage(), setStorage);
  }, [port, read]);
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
            savedTypography.current = restoreDeviceReading(value);
            setTypography(savedTypography.current);
          },
        ),
        Promise.all([
          refreshWatchRoots(),
          launch ? undefined : refreshPartition(),
          refreshGroups(),
        ]),
        launch
          ? undefined
          : readSetting(appLockSaveRef.current, () => port.getAppLockConfig(), setAppLock).catch(
              () => {
                setAppLockLoaded("error");
              },
            ),
        refreshFonts(),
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
      setToasts((prev) => prev.filter((item) => item.id !== "works"));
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
      const { lobbyBooks, salonByKind, inbox } = feedDataRef.current;
      const loaded =
        tab === "coreading"
          ? lobbyBooks.length > 0
          : tab === "powlshaw"
            ? salonByKind[salonQuery.current.query.kind].length > 0
            : inbox.length > 0;
      // Cache reads never block a refresh or overwrite a newer network result.
      let refreshed = false;
      const current = () => !changingSession.current && fetchedAt === feedFetchedAtRef.current;
      const canCommit = () => current() && !refreshed;
      if (tab === "coreading") void warmLobbyCache(canCommit);
      if (tab === "powlshaw") {
        void warmSalonCache(canCommit);
        void warmBulletinsCache(canCommit);
      }
      const lastFetch = fetchedAt[tab];
      if (!force && loaded && lastFetch !== undefined) {
        const age = Date.now() - lastFetch;
        if (age >= 0 && age < FEED_FRESHNESS_MS[tab]) return true;
      }

      if (tab === "coreading") refreshed = await refreshLobby();
      else if (tab === "powlshaw") {
        const pending = loadSalon(query, true);
        const selection = salonQuery.current;
        refreshed = await pending;
        if (selection !== salonQuery.current) return refreshed;
      } else if (currentSession.current?.authenticated)
        refreshed = await read("inbox", "消息刷新失败", () => port.listInbox(), setInbox);
      else return false;
      if (!current()) return false;
      if (refreshed) fetchedAt[tab] = Date.now();
      return refreshed;
    },
    [loadSalon, port, read, refreshLobby, warmBulletinsCache, warmLobbyCache, warmSalonCache],
  );

  useEffect(() => {
    void refreshOnlineFeeds();
  }, [activeTab, refreshOnlineFeeds]);

  const applyCoReadingDownloadProgress = useEffectEvent((progress: CoReadingDownloadProgress) => {
    if (changingSession.current) return;
    const previous = coReadingDownloadsRef.current;
    const prior =
      previous[progress.bookId] ?? (progress.slug ? previous[progress.slug] : undefined);
    const next = indexDownloadProgress(previous, progress);
    coReadingDownloadsRef.current = next;
    setCoReadingDownloads(next);

    const textReadyFlipped = progress.textReady && !prior?.textReady;
    const readyComplete =
      progress.phase === "ready" && progress.completedMedia >= progress.totalMedia;
    if (textReadyFlipped || progress.phase === "ready") {
      void refreshPartition();
      void refreshLobby();
    }
    const notificationKey = progress.bookId;
    if (
      !downloadReadyNotified.current.has(notificationKey) &&
      (textReadyFlipped || readyComplete)
    ) {
      downloadReadyNotified.current.add(notificationKey);
      const lobbyBook = lobbyBooks.find(
        (book) => book.id === progress.bookId || book.slug === progress.slug,
      );
      const shelfBook = books.find(
        (book) =>
          book.id === progress.bookId ||
          book.coReadingBookId === progress.bookId ||
          book.coReadingSlug === progress.slug,
      );
      const title = lobbyBook?.title ?? shelfBook?.title;
      notify(
        textReadyFlipped && title ? `《${title}》已可阅读` : "整本共读内容已离线就绪",
        "success",
      );
    }
  });

  useEffect(() => {
    let disposed = false;
    const generation = accountGeneration.current;
    const onProgress = port.onCoReadingDownloadProgress?.((progress) => {
      if (!disposed && generation === accountGeneration.current)
        applyCoReadingDownloadProgress(progress);
    });
    const statesPromise = port.getCoReadingDownloadStates?.();
    void statesPromise
      ?.then((states) => {
        if (disposed || generation !== accountGeneration.current || changingSession.current) return;
        const indexed = Object.values(states ?? {}).reduce(
          (current, progress) => indexDownloadProgress(current, progress),
          {} as Record<string, CoReadingDownloadProgress>,
        );
        coReadingDownloadsRef.current = indexed;
        setCoReadingDownloads((prev) =>
          Object.keys(prev).length === 0 && Object.keys(indexed).length === 0 ? prev : indexed,
        );
      })
      .catch(() => {});
    return () => {
      disposed = true;
      onProgress?.();
    };
  }, [accountVersion, port]);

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
      const result = port
        .triggerByosSync(trigger)
        .then((next) => {
          if (!current()) return;
          requests.current.delete("cloudStatus");
          setByos(withSyncPreference(next));
          void refreshAllLocal();
          if (trigger === "auto_debounced") return next;
          if (next.conflicts.length) {
            notify("云盘同步完成，有冲突待处理", "neutral");
          } else if (next.omittedBookFiles && next.omittedBookFiles > 0) {
            notify(`同步完成，有 ${next.omittedBookFiles} 份原书未同步`, "neutral");
          } else {
            notify("云盘同步完成", "success");
          }
          return next;
        })
        .catch((error: unknown) => {
          if (current()) throw error;
        })
        .finally(() => {
          if (syncInFlight.current?.result === result) syncInFlight.current = null;
        });
      syncInFlight.current = { account, connection, result };
      return result;
    },
    [captureByosOwner, notify, port, refreshAllLocal],
  );

  const scheduleSmartByosSync = useCallback(() => {
    const current = captureByosOwner();
    const eligible = () => current() && smartByosEnabled.current && navigator.onLine;
    if (!eligible()) return;
    cancelSmartByosSync();
    byosDebounceRef.current = window.setTimeout(() => {
      byosDebounceRef.current = null;
      if (!eligible() || syncInFlight.current) return;
      const now = Date.now();
      if (now - lastAutoSyncAtRef.current < 3 * 60 * 1000) return;
      lastAutoSyncAtRef.current = now;
      void syncCloud("auto_debounced").catch(() => {});
    }, 20_000);
  }, [cancelSmartByosSync, captureByosOwner, syncCloud]);

  const closeReader = useCallback(
    (keepPendingOpen = false) => {
      readerShares.close();
      if (!keepPendingOpen) cancelPendingOpen();
      ++txtReloadSequence.current;
      requests.current.delete("bubbles");
      requests.current.delete("bookmarks");
      setToasts((prev) => prev.filter((item) => item.id !== "bubbles" && item.id !== "bookmarks"));
      if (reader.current?.book.origin === "local") scheduleSmartByosSync();
      reader.current?.window.close();
      reader.current = null;
      mountedReaderId.current = null;
      clearBookTypography();
      setOpenBookId(null);
      setOpenTarget(null);
      setOpenChapters([]);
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
      setByosBgProgress(null);
      setNativeDragging(false);
      coReadingDownloadsRef.current = {};
      downloadReadyNotified.current.clear();
      setCoReadingDownloads({});
      setAutoSyncDraft(null);
      if (previous !== undefined || driveAttempt.current) invalidateByosConnection();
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
      lastAutoSyncAtRef.current = 0;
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
      setToasts((prev) =>
        prev.filter((item) =>
          ["cloud", "sync", "local", "revocation", "groups", "fonts", "watchRoots"].includes(
            item.id,
          ),
        ),
      );
      return true;
    },
    [
      cancelSmartByosSync,
      closeReader,
      finishFolderScan,
      invalidateByosConnection,
      resetOverlays,
      resetWishAccount,
    ],
  );

  const refreshAccount = useCallback(() => {
    void refreshPartition();
    void refreshOnlineFeeds(true);
  }, [refreshOnlineFeeds, refreshPartition]);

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
        setByos(cloud);
        if (cloud.pendingAuth || !cloud.connected || !cloud.autoSyncOnLaunch) return;
        if (!navigator.onLine) {
          offerRetry("sync", "当前离线，云盘尚未同步", retry);
          return;
        }
        try {
          await syncCloud("auto_launch");
          if (current()) lastAutoSyncAtRef.current = Date.now();
        } catch {
          if (current()) offerRetry("sync", "云盘自动同步失败", retry);
        }
      } catch {
        if (current()) offerRetry("cloud", "云盘状态读取失败", retry);
      }
    },
    [captureByosOwner, offerRetry, port, syncCloud],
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
      const key = ++openGeneration.current;
      const owner = accountGeneration.current;
      const current = () =>
        key === openGeneration.current &&
        owner === accountGeneration.current &&
        !changingSession.current &&
        !isWithdrawn(book, deniedBooks.current);
      ++txtReloadSequence.current;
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
        reader.current?.window.close();
        const chapters = view.chapters;
        const index =
          chapters.find((ch) => ch.key === target?.chapterKey)?.index ??
          chapters.find((ch) => ch.index === chapterIndex)?.index ??
          chapters[0]!.index;
        reader.current = { book, chapterIndex: index, window: view };
        requests.current.delete("bubbles");
        setPublisherStatus(view.publisherStatus);
        setToasts((prev) =>
          prev.filter((t) => t.id !== "import:" + book.id && t.id !== "undo-typography"),
        );
        setOpenChapters(chapters);
        setOpenBookmarks([]);
        setOpenBubbles([]);
        setOpenTarget({ ...target, chapterIndex: index, key });
        setOpenBookId(book.id);
        void refreshBookmarks(book.id);
        void refreshBubbles(book);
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
      refreshBubbles,
    ],
  );

  const activeBook = books.find((b) => b.id === openBookId) ?? null;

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
    if (!session || pendingBook.current || session.book.id !== openBookId) return;
    const id = session.book.id;
    const sequence = ++txtReloadSequence.current;
    const isCurrent = () =>
      sequence === txtReloadSequence.current &&
      !pendingBook.current &&
      reader.current === session &&
      session.book.id === id;
    try {
      const view = await port.reloadTxtEncoding(id, encoding);
      if (!isCurrent()) return;
      setBooks((prev) =>
        prev.map((book) =>
          book.id === id
            ? {
                ...book,
                txtEncoding: encoding,
                currentChapterTitle:
                  view.chapters[book.currentChapterIndex]?.title ?? book.currentChapterTitle,
              }
            : book,
        ),
      );
      setMarks((prev) => [...prev.filter((mark) => mark.bookId !== id), ...view.marks]);
      requests.current.delete("bookmarks");
      // Preserve the mounted reader's page, scroll position, history and time counter.
      session.window.close();
      setOpenChapters(view.chapters);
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
        void refreshPartition();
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
      void refreshShelf();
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
    const next = storedTypography({ ...typography, ...patch });
    setTypography(next);
    queueTypographySave(next);
  };

  async function savePng(filename: string, base64Png: string) {
    if (!sameView() || changingSession.current) throw new Error("暂时无法保存");
    const result = await port.savePng(filename, base64Png);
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
      setByos({ ...next, autoSyncOnLaunch });
      try {
        localStorage.setItem(autoSyncKey, String(autoSyncOnLaunch));
      } catch {
        notify("云盘已连接，启动同步偏好未能保存", "error");
      }
    },
    [invalidateByosConnection, notify],
  );
  const onStartGoogleDriveAuth = useCallback(
    async (provider: DriveProvider = "gdrive", options?: { customClientId?: string }) => {
      if (accountVersion !== accountGeneration.current || changingSession.current)
        throw new Error("账号切换中，请稍后重试");
      invalidateByosConnection();
      const current = captureByosOwner();
      const { started, nonce, expiresAtMs } = await (provider === "onedrive"
        ? port.startOneDriveAuth(options?.customClientId)
        : port.startGoogleDriveAuth());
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
      const name = provider === "onedrive" ? "OneDrive" : "Google Drive";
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
        if (next.conflicts.length) {
          notify(name + " 已连接，请先处理同步冲突");
          return;
        }
      } finally {
        if (driveAttempt.current === attempt) driveAttempt.current = null;
      }

      // The launch preference only affects future launches. A failed first sync
      // can be retried without repeating a successful authorization.
      const connected = captureByosOwner();
      const initialSync = async () => {
        if (!connected()) return;
        try {
          await syncCloud();
        } catch {
          if (connected())
            offerRetry("sync", name + " 已连接，首次同步失败", () => void initialSync());
        }
      };
      await initialSync();
    },
    [
      captureByosOwner,
      commitByosConnection,
      notify,
      offerRetry,
      onCancelGoogleDriveAuth,
      port,
      syncCloud,
    ],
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
    deviceRequests.current.delete("fonts");
    setCustomFonts(fonts);
  }

  function applyFontImport(result: FontBatchImportResult) {
    if (result.fonts.length) {
      deviceRequests.current.delete("fonts");
      setCustomFonts((prev) => {
        const merged = new Map(prev.map((font) => [font.id, font]));
        for (const font of result.fonts) merged.set(font.id, font);
        return [...merged.values()];
      });
    }
    const notice = fontImportNotice(result);
    // The open drawer keeps the full list of failures available after the toast expires.
    if (notice) notify(notice.split("\n")[0]!, result.failures.length ? "error" : "success");
    return result;
  }

  async function importCustomFontFiles(files: readonly File[]) {
    const result = port.importCustomFontFiles
      ? await port.importCustomFontFiles(files)
      : await importFontFiles(files, (file) => port.importCustomFontFile(file));
    return applyFontImport(result);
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
      return applyFontImport(await port.importCustomFontsFromPicker());
    }
    const files = await pickBrowserFiles(
      ".ttf,.otf,.woff,.woff2,.ttc,font/*,application/octet-stream",
    );
    return importCustomFontFiles(files);
  }

  async function removeCustomFont(id: string) {
    await port.removeCustomFont(id);
    deviceRequests.current.delete("fonts");
    setCustomFonts((prev) => prev.filter((font) => font.id !== id));
    // Keep the selected ID so restoring a missing face can recover the preference.
    notify("字体已移除", "success");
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
      setImportNotice(importFailureNotice(report));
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
        setToasts((prev) => [...prev.filter((item) => item.id !== toast.id).slice(-2), toast]);
      }
      void Promise.all([refreshPartition(), refreshGroups()]).catch(() =>
        notify("书籍已导入，请刷新书架查看", "error"),
      );
    } catch (error) {
      // A dropped batch may have completed earlier files before the first error.
      void refreshShelf().catch(() => {});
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
    onRemoveCustomFont: removeCustomFont,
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
    if (existing && ["chapters", "media", "committing"].includes(existing.phase)) return;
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
    const optimisticState = indexDownloadProgress(coReadingDownloadsRef.current, optimistic);
    coReadingDownloadsRef.current = optimisticState;
    setCoReadingDownloads(optimisticState);
    try {
      await port.downloadCoReadingOffline(bookId);
    } catch (error) {
      const code = downloadErrorCode(error);
      if (
        ["taken_down", "forbidden", "unauthorized"].some(
          (blocked) => code === blocked || code.startsWith(`${blocked}:`),
        )
      ) {
        clearCoReadingDownloadEntries([bookId, slug]);
      } else if (current()) {
        const failed = { ...optimistic, phase: "error" as const, errorCode: code };
        const failedState = indexDownloadProgress(coReadingDownloadsRef.current, failed);
        coReadingDownloadsRef.current = failedState;
        setCoReadingDownloads(failedState);
      }
      // The initiating sheet owns the retry action.
      if (current()) throw error;
      return;
    }
    if (!current()) return;
    const latest =
      coReadingDownloadsRef.current[bookId] ??
      (slug ? coReadingDownloadsRef.current[slug] : undefined);
    if (latest?.phase !== "ready") {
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
  }

  async function removeBooks(bookIds: readonly string[], plan?: BookRemoveConfirmPlan) {
    const generation = accountGeneration.current;
    if (!sameView() || changingSession.current) return;
    if (plan?.withdrawCoReadingBookId) {
      const withdrawn = await port.withdrawCoReadingBook(plan.withdrawCoReadingBookId);
      if (!currentAccount(generation)) return;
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
        void refreshGroups();
        invalidateStats();
      }
      pendingReads.current.delete("lobby");
      void refreshLobby();
      void refreshShelf();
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
        void refreshShelf();
        void refreshGroups();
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
    void refreshShelf();
    void refreshGroups();
    invalidateStats();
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

  const privateScreen = appLockLoaded !== "ready" || isAppLocked || backgroundMaskActive;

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

  function leaveReader() {
    readerShares.close();
    const leaving = reader.current;
    if (!leaving) return;
    // Release the top overlay's back handler before asking the reader to commit its
    // elapsed time and position. The HUD and pinned pane each consume one back.
    if (globalSearchOpen || notesOpen)
      flushSync(() => {
        setGlobalSearchOpen(false);
        setNotesOpen(false);
      });
    if (mountedReaderId.current === leaving.book.id) {
      for (let step = 0; step < 3 && reader.current === leaving; step++) {
        flushSync(() => window.dispatchEvent(new Event("ps-native-back")));
      }
    }
    if (reader.current === leaving) closeReader();
  }
  function openCloudSync(section: CloudSyncFocusTarget = "overview") {
    setCloudSyncSection(byosBgProgress?.phase === "deleting" ? "books" : section);
    setOpenCloudSyncNonce((n) => n + 1);
    selectTab("profile");
  }
  function selectTab(tab: PrimaryTab) {
    if (!sameView() || privateScreen) return;
    if (pendingBook.current) cancelPendingOpen();
    leaveReader();
    resetWishes();
    visitTab(tab);
  }
  function showWishes() {
    if (!sameView() || changingSession.current) return;
    selectTab("coreading");
    if (currentSession.current?.authenticated) wishes.show();
    else setAuthModalOpen(true);
  }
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
      if (!activeBook) selectTab("profile");
      setNotesOpen(true);
    },
    showSettings: () => {
      selectTab("profile");
      setOpenSettingsNonce((n) => n + 1);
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
      void refreshPartition();
      pendingReads.current.delete("lobby");
      void refreshLobby();
    },
    onOpenCoReadingBook: (coId, initialChapterIndex) => {
      const found = books.find(
        (b) => b.origin === "coreading" && (b.coReadingBookId === coId || b.id === coId),
      );
      resetWishes();
      if (found)
        void openBook(
          found,
          initialChapterIndex === undefined ? undefined : { chapterIndex: initialChapterIndex },
        );
      else notify("请先下载离线内容后打开");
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
  const space: PowlshawSpaceViewProps = {
    listCache: spaceListCache,
    revocationGeneration,
    onRetryEdition: () => requireRefresh(refreshLibrary()),
    isDeniedWork: () => !sameView() || changingSession.current,
    isLoggedIn: Boolean(session?.authenticated),
    accountScope: session?.authenticated ? session.accountScope : null,
    isOffline,
    isDark,
    interfacePaper: appearance.interfacePaper,
    readerPrefs: typography,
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
        globalPrefs: typography,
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
            setToasts((items) => [...items.filter((t) => t.id !== toast.id).slice(-2), toast]);
          });
        },
        bookTypographyOverride: bookType.bookTypographyOverride,
        onUpdateBookTypography: (patch: Parameters<typeof bookType.patchBookTypography>[0]) => {
          setToasts((items) => items.filter((t) => t.id !== "undo-typography"));
          return bookType.patchBookTypography(patch);
        },
        bookTypographyError: bookType.bookTypographyError,
        onReselectOriginal: async () => {
          const current = reader.current;
          if (!current || current.book.id !== activeBook.id || activeBook.origin !== "local")
            return;
          const replacement = new BookWindow(port, activeBook.id);
          try {
            const bound = await port.relinkBookFile(activeBook.id);
            if (!bound || current !== reader.current) return;
            if (bound.id !== activeBook.id) throw new Error("Book identity changed");
            const index = current.chapterIndex;
            if (
              !(await replacement.open({ mode: "open", chapterIndex: index })) ||
              current !== reader.current ||
              current.chapterIndex !== index
            )
              return;
            const status =
              replacement.publisherStatus ??
              (replacement.chapters.some((ch) => ch.publisher) ? "restored" : "reselect_required");
            setPublisherStatus(status);
            notify(
              publisherMessages[status],
              status === "parse_failed" || status === "reselect_required" ? "error" : "neutral",
            );
            if (status === "parse_failed" || status === "reselect_required") return;
            current.window.close();
            current.window = replacement;
            setOpenChapters(replacement.chapters);
          } catch {
            if (current === reader.current) {
              setPublisherStatus("parse_failed");
              notify(publisherMessages.parse_failed, "error");
            }
          } finally {
            if (current.window !== replacement) replacement.close();
          }
        },
        onActiveBookId: (id) => {
          if (reader.current?.book.id === id) mountedReaderId.current = id;
        },
        initialChapterIndex: openTarget?.chapterIndex ?? activeBook.currentChapterIndex,
        ...(openTarget?.paragraphIndex !== undefined
          ? { initialParagraphIndex: openTarget.paragraphIndex }
          : {}),
        onLoadChapter: async (index) => {
          const current = reader.current;
          if (!current || current.book.id !== activeBook.id) return;
          const source = current.window;
          const chapter = await source.load(index);
          if (
            !chapter ||
            current !== reader.current ||
            source !== current.window ||
            chapter.windowInvalidated?.aborted
          )
            return;
          setOpenChapters(current.window.chapters);
          return chapter;
        },
        onChapterChange: (index) => {
          if (activeBook.origin === "local" && reader.current?.book.id === activeBook.id)
            reader.current.chapterIndex = index;
          reader.current?.window.activate(index);
          void refreshBubbles(activeBook, index);
        },
        ...(activeBook.origin === "local" && activeBook.format === "TXT"
          ? { onReloadWithEncoding: reloadTxtEncoding }
          : {}),
        ...readingTools,
        book: activeBook,
        chapters: openChapters,
        marks: marks.filter((m) => m.bookId === activeBook.id),
        bookmarks: openBookmarks,
        coReadingBubbles: openBubbles,
        isDark,
        interfacePaper: appearance.interfacePaper,
        isLoggedIn: Boolean(session?.authenticated),
        prefs:
          activeBook.format === "CBZ" ||
          activeBook.format === "ZIP" ||
          activeBook.presentation === "comic"
            ? typography
            : bookType.prefs,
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
          if (reader.current?.book.id !== activeBook.id) return;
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
              setToasts((items) =>
                items.some((item) => item.id === messageId)
                  ? items.filter((item) => item.id !== messageId)
                  : items,
              );
              if (!saved) {
                void refreshShelf();
                return;
              }
              setBooks((items) =>
                items.map((item) =>
                  item.id === id && item.origin === saved.origin ? saved : item,
                ),
              );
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
          await refreshShelf();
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
          setCircleDraftQuote({
            quote,
            bookTitle: activeBook.title,
            bookAuthor: activeBook.author,
          });
          closeReader();
          visitTab("coreading");
        },
        onSendExcerptToSalon: (quote) => {
          if (!sameView() || reader.current?.book.id !== activeBook.id) return;
          if (activeBook.origin === "coreading") return;
          setSalonDraftText(`> ${quote}\n\n—— 摘自《${activeBook.title}》\n\n`);
          closeReader();
          visitTab("powlshaw");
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
          <p role="status">正在读取应用锁设置…</p>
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
          backgroundJobs={
            !privateScreen &&
            hasBackgroundJobs && (
              <Suspense fallback={null}>
                <LazyBackgroundJobsPill
                  activeTab={activeTab}
                  readerOpen={!!readerProps}
                  libraryOp={libraryOp}
                  ftsPendingBooks={ftsStatus?.pendingBooks ?? 0}
                  byosSyncing={byosBgSyncing}
                  byosProgress={byosBgProgress}
                  onGoShelf={() => selectTab("shelf")}
                  onOpenCloudSync={openCloudSync}
                  onCancelLibraryOp={cancelLibraryOp}
                  onCancelByosSync={async () => {
                    await cancelByosBackground();
                  }}
                />
              </Suspense>
            )
          }
          activeTab={activeTab}
          onSelectTab={selectTab}
          isDark={isDark}
          onToggleDark={toggleDarkQuick}
          onQuickImport={() => {
            selectTab("shelf");
            void importPicker("copy");
          }}
          onWindowMinimize={() => void windowAction("minimize")}
          onWindowMaximize={() => void windowAction("toggleMaximize")}
          onWindowClose={() => void windowAction("close")}
          onGlobalSearch={openSearch}
          unreadInboxCount={inbox.filter((m) => !m.read).length}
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
                <BookshelfView
                  {...{
                    downloadStates: coReadingDownloads,
                    opProgress: libraryOp,
                    onCancelLibraryOp: cancelLibraryOp,
                    byosConnected: byos.connected,
                    withdrawableCoReadingIds,
                    folderScanPreview,
                    onCloseFolderScanPreview: () => setFolderScanPreview(null),
                    onConfirmFolderScan: confirmFolderScan,
                    nativeDragging,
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
                  onOpenBook={(b) => void openBook(b)}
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
                    await refreshGroups();
                  }}
                  onDeleteGroup={async (id) => {
                    await port.deleteShelfGroup(id);
                    await Promise.all([refreshShelf(), refreshGroups()]);
                  }}
                  onAssignGroup={async (bookIds, groupId) => {
                    await port.assignBooksToGroup(bookIds, groupId);
                    await Promise.all([refreshShelf(), refreshGroups()]);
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
                    await refreshPartition();
                  }}
                  onResetProgress={async (bookId) => {
                    await port.resetBookProgress(bookId);
                    await refreshPartition();
                    notify("已重置阅读进度");
                  }}
                  onRemoveBooks={removeBooks}
                  onRelinkFile={async (bookId) => {
                    try {
                      if (await port.relinkBookFile(bookId)) {
                        await refreshPartition();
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
                <LazyProfileDashboardView
                  {...apiOriginActions}
                  externalByosSyncing={byosBgSyncing}
                  externalByosProgress={byosBgProgress}
                  onCancelByosSync={cancelByosBackground}
                  fontPrefs={typography}
                  onChooseFont={(fontKey, weight) => {
                    const current = typography.typographyV2 ?? { version: 2 as const };
                    updateReaderPrefs({
                      usePublisherStyles: false,
                      typographyV2: {
                        ...current,
                        font: {
                          ...current.font,
                          family: fontKey,
                          weight: Math.max(300, Math.min(700, weight)),
                          publisherMode:
                            current.font?.publisherMode === "uniform" ? "uniform" : "body",
                        },
                      },
                    });
                  }}
                  openSettingsNonce={openSettingsNonce}
                  openCloudSyncNonce={openCloudSyncNonce}
                  cloudSyncSection={cloudSyncSection}
                  onCloudSyncOpened={() => setOpenCloudSyncNonce(0)}
                  onByosStatusSync={(next) => {
                    if (sameView()) setByos(withSyncPreference(next));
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
                    setInbox((prev) => prev.map((m) => ({ ...m, read: true })));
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
                    setAskboxFocus(focus);
                    selectTab("powlshaw");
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
                  onToggleAutoSync={(enabled) => {
                    if (!sameView() || changingSession.current) return;
                    if (!byos.connected || driveAttempt.current) {
                      setAutoSyncDraft(enabled);
                      return;
                    }
                    localStorage.setItem(autoSyncKey, String(enabled));
                    setByos((prev) => ({ ...prev, autoSyncOnLaunch: enabled }));
                  }}
                  onTestByosConnection={(input) => port.testByosConnection(input)}
                  onTriggerByosSync={() => syncCloud()}
                  onUpdateByosPolicy={async (policy) => {
                    if (!sameView() || changingSession.current) return;
                    const current = captureByosOwner();
                    const next = await port.updateByosPolicy(policy);
                    if (!current()) return;
                    requests.current.delete("cloudStatus");
                    setByos(withSyncPreference(next));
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
                    setByos(withSyncPreference(next));
                    notify("冲突已处理", "success");
                    void refreshPartition();
                  }}
                  onDisconnectByos={async () => {
                    if (!sameView() || changingSession.current) return;
                    invalidateByosConnection();
                    const current = captureByosOwner();
                    const next = await port.disconnectByos();
                    if (!current()) return;
                    invalidateByosConnection();
                    setAutoSyncDraft(null);
                    setByos(withSyncPreference(next));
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
                  onDownloadUpdate={(url) => port.openExternalUrl(url)}
                  onIgnoreUpdateVersion={(ver) => void updater.ignoreVersion(ver)}
                  onClearCache={async (clearIncompleteTransfers = false) => {
                    const usage = await port.clearCache(clearIncompleteTransfers);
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
                      await Promise.all([refreshPartition(), refreshGroups()]);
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
                if (!sameOverlay()) return;
                const tab = wishes.openSource(item);
                if (tab) {
                  if (pendingBook.current) cancelPendingOpen();
                  visitTab(tab);
                }
              }}
            />
          </Suspense>
        )}
      </WishProvider>

      {/* Unified Immersive Reader Overlay */}
      {readerProps ? (
        <Suspense fallback={<ReaderSurfaceFallback />}>
          <ReaderSurfaceErrorBoundary key={openTarget?.key} onClose={closeReader}>
            <LazyUnifiedReaderView {...readerProps} displayAction={displayAction} />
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
        reading={!!activeBook}
        toasts={toasts}
        onDismiss={(id) => setToasts((prev) => prev.filter((t) => t.id !== id))}
      />
    </ReaderDisplayName>
  );
}

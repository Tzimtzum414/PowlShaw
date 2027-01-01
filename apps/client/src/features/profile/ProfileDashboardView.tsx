import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { Icon, PaperCard } from "@/components/primitives";
import { INTERFACE_PAPERS, type HighlightColor } from "@/lib/v3-tokens";
import { getClientPort, getCurrentAppVersion, isTauriRuntime } from "@/ports/client-port";
import type {
  ApiConnectionProbeResult,
  ApiOriginInfo,
  AppLockConfig,
  AppUpdatePrefs,
  LocalBackupExportResult,
  LocalBackupPreview,
  LocalBackupImportResult,
  LocalBackupRequest,
  AppearancePrefs,
  ByosConnectionTestResult,
  ByosContentInventory,
  ByosProviderKind,
  ByosRestoreResult,
  ByosStatus,
  ByosSyncPhase,
  ByosPolicyPatch,
  ByosCancelResult,
  DriveProvider,
  DriveChoices,
  ByosSyncProgress,
  CustomReadingFont,
  FontBatchImportResult,
  DeviceSessionInfo,
  InboxMessage,
  PngSaveResult,
  ReaderHighlightMark,
  ReadingStatsSummary,
  ShelfBook,
  StorageUsageBreakdown,
  UserSession,
  WatchRootItem,
} from "@/ports/types";
import type { DriveExchange } from "./ByosSyncSheet";
import { ProfileIdentityCard } from "./ProfileIdentityCard";
import { ReadingCalendarCard } from "./ReadingCalendarCard";
import { canSync, connectionStatus } from "./cloudPresets";
import {
  Choices,
  ProfileRow,
  ProfileSwitch,
  SectionHeading,
  useProfileAction,
} from "./ProfileShared";
import "./profile.css";

const AllNotesSheet = lazy(() =>
  import("./AllNotesSheet").then((m) => ({ default: m.AllNotesSheet })),
);
const ByosSyncSheet = lazy(() =>
  import("./ByosSyncSheet").then((m) => ({ default: m.ByosSyncSheet })),
);
const SettingsSheets = lazy(() =>
  import("./SettingsSheets").then((m) => ({ default: m.SettingsSheets })),
);

export interface ProfileUpdateInfo {
  readonly currentVersion: string;
  readonly latestVersion: string;
  readonly hasUpdate: boolean;
  readonly tagName?: string;
  readonly title?: string;
  readonly notesSummary?: readonly string[];
  readonly publishedAt?: string | null;
  readonly downloadUrl?: string | null;
  readonly releaseUrl?: string | null;
}

export interface CloudConnection {
  provider: ByosProviderKind;
  endpointUrl?: string;
  bucket?: string;
  region?: string;
  username?: string;
  secret?: string;
}

export interface ReaderNoteLocation {
  readonly paragraphIndex: number;
  readonly startUtf16: number;
  readonly endUtf16?: number;
  readonly exact?: string;
  readonly spans?: ReaderHighlightMark["spans"];
  readonly chapterKey: string;
  readonly status: ReaderHighlightMark["anchorState"];
}

export interface ProfileDashboardViewProps {
  readonly openSettingsNonce?: number;
  readonly onSettingsOpened?: () => void;
  readonly openSettingsTarget?: SettingsPage;
  readonly openCloudSyncNonce?: number;
  readonly onOpenBook?: (book: ShelfBook) => void;
  readonly cloudSyncSection?: import("@/components/layout/BackgroundJobsPill").CloudSyncFocusTarget;
  readonly onCloudSyncOpened?: () => void;
  readonly session: UserSession | null;
  readonly isDark: boolean;
  readonly appearance: AppearancePrefs;
  readonly stats: ReadingStatsSummary;
  readonly books: readonly ShelfBook[];
  readonly marks: readonly ReaderHighlightMark[];
  readonly inbox: readonly InboxMessage[];
  readonly byos: Omit<ByosStatus, "autoSyncOnLaunch"> & {
    readonly autoSyncOnLaunch?: boolean;
  };
  readonly byosSyncing?: boolean;
  readonly externalByosSyncing?: boolean;
  readonly externalByosProgress?: ByosSyncProgress | null;
  readonly onCancelByosSync?: () => Promise<ByosCancelResult | undefined>;
  readonly onByosStatusSync?: (next: ByosStatus) => void;
  readonly storage: StorageUsageBreakdown;
  readonly onRefreshStorage?: () => void;
  readonly appLock: AppLockConfig;
  readonly watchRoots: readonly WatchRootItem[];
  readonly devices: readonly DeviceSessionInfo[];
  readonly onToggleDark: () => void;
  readonly onUpdateAppearance: (patch: Partial<AppearancePrefs>) => void;
  readonly onOpenLogin: () => void;
  readonly onLogout: () => Promise<void>;
  readonly onUpdateProfile: (patch: {
    displayName?: string;
    bio?: string;
    avatarDataUrl?: string;
  }) => Promise<void>;
  readonly onChangePassword: (input: {
    currentPassword: string;
    newPassword: string;
  }) => Promise<void>;
  readonly onRefreshDevices: () => Promise<void>;
  readonly onRevokeDevice: (sessionId: string) => Promise<void>;
  readonly onMarkAllInboxRead: () => Promise<void>;
  readonly onOpenAskbox?: (targetUrl?: string) => void;
  readonly onUpdateMark: (
    mark: ReaderHighlightMark,
    patch: {
      note: string;
      color: HighlightColor;
      visibility: "private_self" | "public";
    },
  ) => Promise<void>;
  readonly onOpenBookAtLocation?: (
    bookId: string,
    chapterIndex: number,
    location?: ReaderNoteLocation,
  ) => void;
  readonly onNavigateLocation?: (
    location: ReaderNoteLocation & {
      readonly bookId: string;
      readonly chapterIndex: number;
    },
  ) => void;
  readonly onDeleteMark: (markId: string, partition?: "personal" | "account") => Promise<void>;
  readonly onConfigureByos: (
    input: CloudConnection & {
      syncBookFiles: boolean;
      autoSyncOnLaunch?: boolean;
    },
  ) => Promise<void>;
  readonly onTestByosConnection?: (input: CloudConnection) => Promise<ByosConnectionTestResult>;
  readonly onStartGoogleDriveAuth?: (
    provider?: DriveProvider,
    options?: DriveChoices & { customClientId?: string },
  ) => Promise<{
    readonly started: boolean;
    readonly nonce: string;
    readonly expiresAtMs: number;
  }>;
  readonly onCancelGoogleDriveAuth?: (nonce: string, provider?: DriveProvider) => Promise<void>;
  /** App owns the exchange and first sync, including retries. */
  readonly onFinishGoogleDriveAuth?: (
    input: {
      code: string;
      nonce: string;
      syncBookFiles?: boolean;
      autoSyncOnLaunch?: boolean;
    },
    provider?: DriveProvider,
  ) => Promise<void | ByosStatus>;
  readonly onTakePendingOAuthUrl?: (provider?: DriveProvider) => Promise<string | null>;
  readonly autoSyncOnLaunch?: boolean;
  readonly onToggleAutoSync?: (enabled: boolean) => void | Promise<void>;
  readonly onTriggerByosSync: () => Promise<ByosStatus | void>;
  readonly onUpdateByosPolicy?: (policy: ByosPolicyPatch) => Promise<ByosStatus | void>;
  readonly onListByosContent?: () => Promise<ByosContentInventory>;
  readonly onDeleteByosCloudBook?: (bookId: string) => Promise<ByosContentInventory>;
  readonly onResolveConflict: (
    conflictId: string,
    resolution: "keep_both" | "keep_local" | "keep_remote",
  ) => Promise<void>;
  readonly onDisconnectByos: () => Promise<void>;
  readonly onExportBackup: (includeOriginals: boolean) => Promise<LocalBackupExportResult>;
  readonly onImportBackup?: (request: LocalBackupRequest) => Promise<LocalBackupImportResult>;
  readonly backupPreviewLocal?: LocalBackupPreview | null;
  readonly restoreReviewed?: boolean;
  readonly onClearCache: (
    clearIncompleteTransfers?: boolean,
    categories?: readonly string[],
  ) => Promise<StorageUsageBreakdown>;
  readonly onSaveAppLock: (config: AppLockConfig, newPin?: string) => Promise<void>;
  readonly onAddWatchRoot: () => Promise<void>;
  readonly onRemoveWatchRoot: (id: string) => Promise<void>;
  readonly onNotify: (message: string, tone?: "neutral" | "success" | "error") => void;
  readonly onSavePng?: (filename: string, base64Png: string) => Promise<boolean | PngSaveResult>;
  readonly onSharePng?: (
    filename: string,
    base64Png: string,
  ) => Promise<{ readonly shared: boolean }>;
  readonly onCopyPng?: (
    filename: string,
    base64Png: string,
  ) => Promise<{ readonly copied: boolean }>;
  readonly fontPrefs?: import("@/ports/types").ReaderTypographyPrefs;
  readonly onChooseFont?: (key: string, weight: number) => void;
  readonly customFonts?: readonly CustomReadingFont[];
  readonly onImportCustomFont?: () => Promise<FontBatchImportResult | void>;
  readonly onImportCustomFontFiles?: (files: readonly File[]) => Promise<FontBatchImportResult>;
  readonly onImportCustomFontFile?: (file: File) => Promise<CustomReadingFont | void>;
  readonly onCustomFontsChange?: (fonts?: readonly CustomReadingFont[]) => void | Promise<void>;
  readonly onRemoveCustomFont?: (id: string) => Promise<void>;
  readonly onRemoveCustomFonts?: (ids: readonly string[]) => Promise<void>;
  readonly getApiOrigin?: () => Promise<ApiOriginInfo>;
  readonly setApiOrigin?: (origin: string | null) => Promise<ApiOriginInfo>;
  readonly probeApiOrigin?: (origin?: string | null) => Promise<ApiConnectionProbeResult>;
  readonly updateInfo?: ProfileUpdateInfo | null;
  readonly updateIgnoredVersion?: string | null;
  readonly updatePrefs?: AppUpdatePrefs;
  readonly onUpdateUpdatePrefs?: (patch: Partial<AppUpdatePrefs>) => Promise<void>;
  readonly onOpenUpdateModal?: () => void;
  readonly updateDownloadedVersion?: string | null;
  readonly onInstallDownloadedUpdate?: () => Promise<void>;
  readonly onCheckUpdate?: (fresh: boolean) => Promise<ProfileUpdateInfo | null>;
  readonly onOpenExternalUrl: (url: string) => Promise<void>;
  readonly onDownloadUpdate?: (url: string) => Promise<void>;
  readonly onIgnoreUpdateVersion?: (version: string) => void;
}

export function settingsTitles() {
  return {
    settings: "设置与系统",
    fonts: "本地阅读字体",
    translation: "沉浸式翻译接口",
    dictionaries: "离线词典管理",
    backup: "导出本地备份",
    restore: "从本地备份恢复",
    storage: "存储与缓存",
    privacy: "应用锁与隐私",
    about: "关于破晓",
    account: "账号与资料",
    inbox: "站内消息",
  };
}
export type SettingsPage = keyof ReturnType<typeof settingsTitles>;

type Page = SettingsPage | "notes" | "sync";

function AppearanceCard({
  appearance,
  isDark,
  onUpdateAppearance,
  onOpen,
  customFonts,
}: Pick<
  ProfileDashboardViewProps,
  "appearance" | "isDark" | "onUpdateAppearance" | "customFonts"
> & {
  onOpen: (page: SettingsPage) => void;
}) {
  return (
    <PaperCard className="profile-section profile-appearance-card">
      <SectionHeading
        title="外观与阅读"
        action={
          <Choices
            label="显示模式"
            value={appearance.themePreference}
            onChange={(themePreference) => onUpdateAppearance({ themePreference })}
            options={[
              ["system", "跟随系统"],
              ["light", "日间"],
              ["dark", "夜间"],
            ]}
          />
        }
      />
      <div className="profile-papers" role="group" aria-label="界面纸色">
        {INTERFACE_PAPERS.map((paper) => {
          const tone = isDark ? paper.night : paper.day;
          const selected = appearance.interfacePaper === paper.key;
          return (
            <button
              type="button"
              key={paper.key}
              className="profile-stationery box-border w-full rounded-[5px]"
              aria-pressed={selected}
              style={{
                backgroundColor: tone.page,
                color: tone.ink,
              }}
              onClick={() => onUpdateAppearance({ interfacePaper: paper.key })}
            >
              <span
                className="relative mx-auto mb-[8px] flex h-[54px] max-w-[92px] flex-col justify-between overflow-hidden rounded-[2px_4px_4px_2px] border py-2 pr-[13%] pl-[20%]"
                aria-hidden
                style={{
                  backgroundColor: tone.sheet,
                  borderColor: tone.whisper,
                }}
              >
                <span
                  className="pointer-events-none absolute inset-y-0 left-0 w-[4px]"
                  style={{ backgroundColor: tone.whisper }}
                />
                <span className="flex flex-col gap-[4.5px]">
                  <span className="h-[2px] w-[52%] bg-current opacity-[0.62]" />
                  <i className="block h-px w-full bg-current opacity-[0.34]" />
                  <i className="block h-px w-[78%] bg-current opacity-[0.34]" />
                </span>
                <span className="ml-auto h-px w-[18%] bg-current opacity-[0.28]" />
              </span>
              <span className="flex items-center justify-center gap-1">
                {isDark ? paper.nightLabel : paper.dayLabel}
                {selected && <Icon name="check" size={12} />}
              </span>
            </button>
          );
        })}
      </div>
      <ProfileSwitch
        label="半透明背景"
        hint={
          <>
            <span className="profile-mist-hint">底栏和面板可透出下方内容，正文保持纯色</span>
            <span className="profile-mist-fallback">当前系统设置或设备仅支持纯色背景</span>
            <span className="profile-mist-sample" aria-hidden="true">
              <span className="ps-nav-mist" />
            </span>
          </>
        }
        checked={appearance.paperMist}
        onChange={(paperMist) => onUpdateAppearance({ paperMist })}
      />
      <ProfileSwitch
        label="放大书架封面"
        hint="同时增大书籍之间的间距"
        checked={appearance.largeText}
        onChange={(largeText) => onUpdateAppearance({ largeText })}
      />
      <ProfileRow
        title={settingsTitles().fonts}
        hint={customFonts?.length ? `已导入 ${customFonts.length} 款字体` : "从本机导入字体"}
        onClick={() => onOpen("fonts")}
      />
      <ProfileRow
        title={settingsTitles().translation}
        hint="导入 OpenAI 兼容或 DeepL 翻译接口"
        onClick={() => onOpen("translation")}
      />
      <ProfileRow
        title={settingsTitles().dictionaries}
        hint="导入 StarDict、MDict 或词表用于离线查词"
        onClick={() => onOpen("dictionaries")}
      />
    </PaperCard>
  );
}

export function version(value: string) {
  return "v" + value.trim().replace(/^v/i, "");
}

export function currentVersion(info?: ProfileUpdateInfo | null) {
  return "PowlShaw · " + version(info?.currentVersion || getCurrentAppVersion());
}

export function newRelease(info?: ProfileUpdateInfo | null, ignored?: string | null) {
  return info?.hasUpdate && info.latestVersion !== ignored ? info : null;
}

const syncModeLabels = { smart: "智能同步", launch: "启动同步", off: "手动同步" };

const syncPhaseLabels: Partial<Record<ByosSyncPhase, string>> = {
  preparing: "正在准备同步",
  metadataUpload: "正在上传进度与笔记",
  metadataDownload: "正在拉取云端变化",
  originalsUpload: "正在上传原书文件",
  originalsDownload: "正在下载原书文件",
  auditing: "正在核查云端空间",
  pruning: "正在清理未完成版本",
};

function externalSyncLabel(progress?: ByosSyncProgress | null) {
  const total = progress?.totalBytes || progress?.totalItems || 0;
  const completed = progress?.totalBytes ? progress.completedBytes : progress?.completedItems || 0;
  const percent = total > 0 ? ` ${Math.floor((Math.min(completed, total) * 100) / total)}%` : "";
  const phase = progress ? ` · ${syncPhaseLabels[progress.phase] ?? "正在同步"}` : "";
  return `正在后台同步…${percent}${phase}`;
}

function SyncCard({
  byos,
  byosSyncing,
  externalByosSyncing,
  externalByosProgress,
  autoSyncOnLaunch,
  onOpen,
}: Pick<
  ProfileDashboardViewProps,
  "byos" | "byosSyncing" | "externalByosSyncing" | "externalByosProgress" | "autoSyncOnLaunch"
> & {
  onOpen: () => void;
}) {
  const available = isTauriRuntime() && byos.available !== false;
  const status = available ? connectionStatus(byos) : "请在 PowlShaw 客户端中连接和同步云盘";
  const launch = byos.autoSyncOnLaunch ?? autoSyncOnLaunch;
  const mode = byos.syncPolicy?.autoSyncMode ?? (launch ? "launch" : "off");
  return (
    <PaperCard className="profile-sync-card">
      <button type="button" aria-haspopup="dialog" onClick={onOpen}>
        <Icon
          name={available && canSync(byos) ? "cloud" : "cloud-off"}
          size={19}
          className="shrink-0"
        />
        <span className="min-w-0 flex-1">
          <span className="block">跨设备云同步</span>
          <span className="profile-hint mt-1 flex flex-wrap gap-x-2 gap-y-1" role="status">
            <span>{status}</span>
            {available && byos.connected && (
              <span className="profile-pill" data-tone="sync">
                {externalByosSyncing || externalByosProgress
                  ? externalSyncLabel(externalByosProgress)
                  : byosSyncing
                    ? "正在同步…"
                    : syncModeLabels[mode]}
              </span>
            )}
            {available && byos.connected && byos.pendingKnown === false ? (
              <span>待核查同步项</span>
            ) : (
              (byos.pendingOps ?? 0) > 0 && <span>待同步 {byos.pendingOps} 条</span>
            )}
            {byos.conflicts.length > 0 && (
              <span className="profile-sync-conflict">待处理冲突 {byos.conflicts.length} 处</span>
            )}
          </span>
        </span>
        <Icon name="chevron-right" size={17} className="shrink-0 text-[var(--ink-secondary)]" />
      </button>
    </PaperCard>
  );
}

const ignoredVersionKey = "powlshaw.profile.ignoredUpdateVersion";

// A manual check can return data before the host publishes new props.
function useUpdates(props: ProfileDashboardViewProps) {
  const [checked, setChecked] = useState<{
    source: ProfileDashboardViewProps["updateInfo"];
    result: ProfileUpdateInfo;
  } | null>(null);
  const {
    updateInfo,
    updateIgnoredVersion = props.updatePrefs?.ignoredVersion,
    onCheckUpdate,
    onIgnoreUpdateVersion,
  } = props;
  const [dismissed, setDismissed] = useState<string | null>(() => {
    if (onIgnoreUpdateVersion || updateIgnoredVersion !== undefined) return null;
    try {
      return localStorage.getItem(ignoredVersionKey);
    } catch {
      return null;
    }
  });
  return {
    updateInfo: checked && checked.source === updateInfo ? checked.result : (updateInfo ?? null),
    updateIgnoredVersion: dismissed ?? updateIgnoredVersion ?? null,
    ...(onCheckUpdate && {
      async onCheckUpdate(fresh: boolean) {
        const result = await onCheckUpdate(fresh);
        if (result && "status" in result && result.status === "unavailable") return null;
        if (result) setChecked({ source: updateInfo, result });
        return result;
      },
    }),
    onIgnoreUpdateVersion(version: string) {
      setDismissed(version);
      if (onIgnoreUpdateVersion) onIgnoreUpdateVersion(version);
      else {
        try {
          localStorage.setItem(ignoredVersionKey, version);
        } catch {
          // The banner stays dismissed for this session if storage is unavailable.
        }
      }
    },
  };
}

export function ProfileDashboardView(props: ProfileDashboardViewProps) {
  const { session } = props;
  // Remount the operation owners too. Late completions cannot publish into a new account.
  const scope = session?.authenticated
    ? JSON.stringify([session.accountScope, session.userId])
    : "personal";
  return <ProfileSession key={scope} {...props} />;
}

function ProfileSession(props: ProfileDashboardViewProps) {
  const [pageStack, setPageStack] = useState<Page[]>([]);
  const page = pageStack.at(-1);
  const setPage = (next: Page) =>
    setPageStack((stack) => (stack.at(-1) === next ? stack : [...stack, next]));
  const refreshStorage = props.onRefreshStorage;
  useEffect(() => {
    if (page === "storage") refreshStorage?.();
  }, [page, refreshStorage]);
  const handledSettingsNonce = useRef(0);
  useEffect(() => {
    const next = props.openSettingsNonce ?? 0;
    if (!next) handledSettingsNonce.current = 0;
    if (next > handledSettingsNonce.current) {
      handledSettingsNonce.current = next;
      setPageStack([props.openSettingsTarget ?? "settings"]);
      props.onSettingsOpened?.();
    }
  }, [props.openSettingsNonce, props.openSettingsTarget, props.onSettingsOpened]);
  const [cloudTarget, setCloudTarget] =
    useState<ProfileDashboardViewProps["cloudSyncSection"]>("overview");
  useEffect(() => {
    if (!props.openCloudSyncNonce) return;
    setCloudTarget(props.cloudSyncSection ?? "overview");
    setPageStack(["sync"]);
    props.onCloudSyncOpened?.();
  }, [props.openCloudSyncNonce, props.cloudSyncSection, props.onCloudSyncOpened]);
  // Each drawer reconnects to its own operation, including results settled while closed.
  const cloudAction = useProfileAction();
  const [driveExchange, setDriveExchange] = useState<DriveExchange | null>(null);
  const [syncing, setSyncing] = useState(false);
  const effectiveSyncing = syncing || Boolean(props.externalByosSyncing);
  const backupAction = useProfileAction();
  const restoreAction = useProfileAction();
  const [restoreResult, setRestoreResult] = useState<ByosRestoreResult | null>(null);
  const [originals, setOriginals] = useState(false);
  const updates = useUpdates(props);
  const close = () => setPageStack((stack) => stack.slice(0, -1));
  const savePng = props.onSavePng ?? (isTauriRuntime() ? getClientPort().savePng : undefined);
  const nativeBackup =
    !props.onImportBackup && isTauriRuntime()
      ? {
          onImportBackup: (request: LocalBackupRequest) =>
            getClientPort().importLocalBackup(request),
        }
      : {};
  const { books, stats, marks, isDark, onNotify, onUpdateMark, onDeleteMark } = props;

  return (
    <div className="profile-desk-container mx-auto flex w-full min-w-0 max-w-[1080px] flex-col gap-5 px-4 pt-3 pb-10 sm:px-7">
      <ProfileIdentityCard
        {...props}
        onAccount={() => setPage("account")}
        onInbox={() => setPage("inbox")}
        onSettings={() => setPage("settings")}
        hasUpdate={newRelease(updates.updateInfo, updates.updateIgnoredVersion) !== null}
      />
      <div className="profile-desk-grid">
        <div className="profile-desk-primary min-w-0">
          <ReadingCalendarCard
            {...{ books, stats, onNotify }}
            {...(props.onOpenBook ? { onOpenBook: props.onOpenBook } : {})}
            onNotes={() => setPage("notes")}
            savePng={savePng}
          />
        </div>
        <div className="profile-desk-secondary flex min-w-0 flex-col gap-5">
          <AppearanceCard {...props} onOpen={setPage} />
          <SyncCard
            {...props}
            byosSyncing={effectiveSyncing || props.byosSyncing === true}
            onOpen={() => {
              setCloudTarget("overview");
              setPage("sync");
            }}
          />
        </div>
      </div>
      {page === "notes" && (
        <Suspense fallback={null}>
          <AllNotesSheet
            {...{ books, marks, isDark, onUpdateMark, onDeleteMark, onNotify }}
            session={props.session}
            {...(props.onOpenBookAtLocation && {
              onOpenBookAtLocation: props.onOpenBookAtLocation,
            })}
            {...(props.onNavigateLocation && { onNavigateLocation: props.onNavigateLocation })}
            savePng={savePng}
            {...(props.onSharePng && { onSharePng: props.onSharePng })}
            {...(props.onCopyPng && { onCopyPng: props.onCopyPng })}
            onClose={close}
          />
        </Suspense>
      )}
      {page === "sync" && (
        <Suspense fallback={null}>
          <ByosSyncSheet
            {...props}
            cloudSyncSection={cloudTarget ?? "overview"}
            action={cloudAction}
            driveExchange={driveExchange}
            setDriveExchange={setDriveExchange}
            syncing={effectiveSyncing}
            setSyncing={setSyncing}
            onClose={close}
          />
        </Suspense>
      )}
      {page && page !== "sync" && page !== "notes" && (
        <Suspense fallback={null}>
          <SettingsSheets
            {...props}
            {...nativeBackup}
            {...updates}
            backup={{
              action: backupAction,
              restoreAction,
              restoreResult,
              setRestoreResult,
              originals,
              setOriginals,
            }}
            page={page}
            fromSettings={pageStack.at(-2) === "settings"}
            onOpen={setPage}
            onClose={close}
          />
        </Suspense>
      )}
    </div>
  );
}

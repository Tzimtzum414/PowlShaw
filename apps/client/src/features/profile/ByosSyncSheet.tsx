// 状态和进度优先，概览只强调「立即同步」。设置和记录次之，删除置于更多操作。
// 沿用 --bg-sheet、--ink-primary、--border-hair，分组留白 24px，控件至少 44px。
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Icon, WarmDrawer, WarmSwitch } from "@/components/primitives";
import { validProxyUrl, getClientPort, isTauriRuntime, useBackHandler } from "@/ports/client-port";
import type {
  ByosApiProxyMode,
  ByosBookSyncItem,
  ByosLocalProxyDetectionResult,
  ByosNetworkPrefs,
  ByosProxyMode,
  ByosPolicyPatch,
  ByosSystemNetworkSnapshot,
  DriveProvider,
  ByosDiagnosis,
  ByosNetworkSegment,
  ByosCloudAudit,
  ByosContentInventory,
  ByosExtensionPolicy,
  ByosTranslationKeySyncInput,
  ByosOmissionReason,
  ByosStatus,
  ByosSyncHistoryEntry,
  ByosSyncPolicy,
  SyncConflictItem,
} from "@/ports/types";
import type { ProfileDashboardViewProps } from "./ProfileDashboardView";
import {
  Choices,
  formatBytes,
  formatTime,
  ProfileRow,
  ProfileSwitch,
  ProgressLabel,
  useProfileAction,
} from "./ProfileShared";
import {
  presets,
  driveCallback,
  driveFailure,
  currentPreset,
  canSync,
  connectionName,
  connectionStatus,
  readConnection,
  readAutoSyncOnLaunch,
  autoSyncKey,
  defaultJianGuoYunUrl,
  classifyCloudNetworkError,
  cloudError,
  syncStageLabel,
  type ByosFailure,
  classifyGoogleDriveError,
  googleDriveTestingGuidance,
  type CloudPreset,
  type DirectPreset,
  type GoogleDriveFailure,
} from "./cloudPresets";
import { conflictPreview, normalizeSyncTime } from "./conflictPreview";
import { wordDiff, type TextRun } from "./wordDiff";
import { SyncProgressPanel } from "./SyncProgressPanel";
import { CloudStoragePanel } from "./CloudStoragePanel";
import { mergeSyncHistory, syncCount, SyncHistoryPanel } from "./SyncHistoryPanel";
import { BatchConflictBar } from "./BatchConflictBar";

type Props = Pick<
  ProfileDashboardViewProps,
  | "byos"
  | "books"
  | "cloudSyncSection"
  | "openCloudSyncNonce"
  | "onCancelByosSync"
  | "onByosStatusSync"
  | "externalByosProgress"
  | "onConfigureByos"
  | "onTestByosConnection"
  | "onStartGoogleDriveAuth"
  | "onCancelGoogleDriveAuth"
  | "onFinishGoogleDriveAuth"
  | "onTakePendingOAuthUrl"
  | "autoSyncOnLaunch"
  | "onToggleAutoSync"
  | "onTriggerByosSync"
  | "onResolveConflict"
  | "onDisconnectByos"
  | "onUpdateByosPolicy"
  | "onListByosContent"
  | "onDeleteByosCloudBook"
  | "isDark"
> & {
  onClose: () => void;
  action: ReturnType<typeof useProfileAction>;
  driveExchange: DriveExchange | null;
  setDriveExchange: (exchange: DriveExchange | null) => void;
  syncing: boolean;

  setSyncing: (value: boolean) => void;
};

// Keep extension capabilities optional until the host exposes the new BYOS contracts.
const extensionGroups = [
  {
    title: "翻译接口",
    options: [
      ["syncTranslationProfiles", "翻译接口配置（不含密钥）"],
      ["syncTranslationBookSettings", "每本书的翻译设置"],
    ],
  },
  {
    title: "离线词典",
    options: [["syncDictionaryCatalog", "词典目录、启用状态、顺序、来源与校验信息"]],
  },
  {
    title: "字体与阅读习惯",
    options: [
      ["syncFontPreferences", "字体、字重、视觉缩放、收藏、最近使用与分组"],
      ["syncReadingHabits", "阅读习惯"],
    ],
  },
] as const;
type ExtensionKey = (typeof extensionGroups)[number]["options"][number][0];
type ExtensionPatch = Partial<Record<ExtensionKey, boolean>>;
type SyncPolicy = ByosSyncPolicy &
  ExtensionPatch & { encryptedTranslationKeys?: boolean; translationKeysUnlocked?: boolean };
type EncryptionChange = ByosTranslationKeySyncInput;
type CloudPort = Omit<
  ReturnType<typeof getClientPort>,
  "listByosAttempts" | "updateByosExtensionPolicy" | "setByosTranslationKeySync"
> & {
  listByosAttempts?(): Promise<unknown>;
  listByosSyncAttempts?(): Promise<unknown>;
  repairByosSyncIndex?(): Promise<ByosStatus | void>;
  updateByosExtensionPolicy?(patch: ExtensionPatch): Promise<ByosStatus | void>;
  setByosTranslationKeySync?(input: EncryptionChange): Promise<ByosStatus | void>;
};

function extensionFlags(value: ByosExtensionPolicy | undefined): ExtensionPatch {
  if (!value) return {};
  const flags: Partial<Record<ExtensionKey, boolean>> = {};
  for (const { options } of extensionGroups) {
    for (const [key] of options) {
      const flag = value[key];
      if (typeof flag === "boolean") flags[key] = flag;
    }
  }
  return flags;
}

function isSyncCancelled(error: unknown) {
  const detail = error as { code?: unknown; message?: unknown } | null;
  return (
    (detail?.code ?? detail?.message ?? error) === "byos_sync_cancelled" ||
    cloudError(error, "").code === "sync_cancelled"
  );
}

function failureText(failure: ByosFailure) {
  const stage = syncStageLabel(failure.phase);
  if (!stage && failure.message.startsWith("同步失败")) return failure.message;
  return (stage ? "同步失败（" + stage + "）" : "同步失败") + "：" + failure.message;
}

type CloudFeedback = { state: "success" | "neutral" | "error"; message: string };

function runCloudAction<T>(
  action: Props["action"],
  pending: string,
  success: string | ((value: T) => CloudFeedback),
  fallback: string,
  execute: () => Promise<T>,
  onFailure?: (failure: ByosFailure) => void,
) {
  // The shared action lock accepts only a static failure message.
  return action.run(
    pending,
    (feedback: CloudFeedback) => feedback,
    fallback,
    async (): Promise<CloudFeedback> => {
      try {
        const result = await execute();
        return typeof success === "string"
          ? { state: "success", message: success }
          : success(result);
      } catch (error) {
        const failure = cloudError(error, fallback);
        onFailure?.(failure);
        return { state: "error", message: onFailure ? failureText(failure) : failure.message };
      }
    },
  );
}
type Resolution = Parameters<Props["onResolveConflict"]>[1];
const resultLabels: Record<Resolution, string> = {
  keep_both: "已选择保留两版，请核对本机记录。",
  keep_local: "已选择保留本机版本，请核对本机记录。",
  keep_remote: "已选择采用另一版本，请核对本机记录。",
};

function Version({
  local,
  updatedAt,
  runs,
  isDark,
}: {
  local: boolean;
  updatedAt: string;
  runs: TextRun[];
  isDark: boolean;
}) {
  const timestamp = normalizeSyncTime(updatedAt);
  return (
    <article className="profile-inset">
      <h3 className="ps-display-title text-[16px]">{local ? "本机版本" : "另一版本"}</h3>
      {timestamp && (
        <time className="profile-hint" dateTime={timestamp}>
          {formatTime(timestamp)}
        </time>
      )}
      <p className="profile-diff ps-prose mt-3 whitespace-pre-wrap" data-dark={isDark}>
        {runs.length
          ? runs.map((run, i) =>
              !run.changed ? (
                run.text
              ) : local ? (
                <del key={i}>{run.text}</del>
              ) : (
                <ins key={i}>{run.text}</ins>
              ),
            )
          : "（空白）"}
      </p>
    </article>
  );
}

const DEFAULT_SYNC_POLICY: ByosSyncPolicy = {
  syncReadingData: true,
  syncNotes: true,
  syncPreferences: true,
  syncBookFiles: true,
  excludedBookIds: [],
};

function omissionReasonLabel(reason?: ByosOmissionReason): string {
  switch (reason) {
    case "remote_missing":
      return "其他设备尚未上传该书原文件";
    case "permission_lost":
      return "缺少文件访问权限，请在书架重新关联";
    case "changed":
      return "原文件已被修改，请在书架重新关联";
    case "unreadable":
      return "原文件当前无法读取";
    case "invalid_identity":
      return "文件校验信息异常";
    case "cleanup_failed":
      return "云端原书清理未完成，可再次点击清除重试";
    case "missing":
      return "本机未找到原书文件";
    default:
      return "原文件暂未同步";
  }
}

function bookSyncStateLabel(item: ByosBookSyncItem, released: boolean): string {
  if (item.deletePending || item.reason === "cleanup_failed") return "云端删除未完成";
  if (item.cloudDeleted) return "云端原书已删除";
  if (released) return "本机副本已释放";
  switch (item.state) {
    case "synced":
      return item.cloudAvailable || item.remoteStored ? "已备份到云盘" : "等待上传";
    case "pending_upload":
      return "等待上传";
    case "pending_download":
      return "待从云端下载";
    case "excluded":
      return "已关闭原书同步";
    case "error":
      return `未同步 · ${omissionReasonLabel(item.reason)}`;
  }
}

const tabs = [
  ["overview", "同步概览"],
  ["books", "原书管理"],
  ["storage", "云端空间"],
  ["history", "同步记录"],
  ["settings", "同步设置"],
] as const;
type SyncTab = (typeof tabs)[number][0];
type PolicyPatch = ByosPolicyPatch & ExtensionPatch;
type BatchAction = "include" | "exclude" | "delete_cloud";

function SyncTabs({
  active,
  onChange,
  attentionCount,
  children,
}: {
  active: SyncTab;
  onChange: (tab: SyncTab) => void;
  attentionCount: number;
  children: ReactNode;
}) {
  const id = useId();
  const [horizontal, setHorizontal] = useState(
    () => window.matchMedia?.("(max-width: 639px)").matches ?? false,
  );
  useEffect(() => {
    const query = window.matchMedia?.("(max-width: 639px)");
    if (!query) return;
    const update = () => setHorizontal(query.matches);
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  return (
    <div className="ps-cloud-layout">
      <div
        role="tablist"
        aria-orientation={horizontal ? "horizontal" : "vertical"}
        aria-label="云同步管理"
        className="ps-cloud-nav"
      >
        {tabs.map(([key, label], index) => (
          <button
            type="button"
            key={key}
            role="tab"
            aria-label={
              key === "books" && attentionCount > 0
                ? label + "，有 " + attentionCount + " 本需处理"
                : undefined
            }
            id={`${id}-tab-${key}`}
            aria-controls={`${id}-panel-${key}`}
            aria-selected={active === key}
            data-local="true"
            tabIndex={active === key ? 0 : -1}
            className="ps-cloud-tab ps-ui-label flex min-h-[44px] min-w-[44px] flex-auto items-center justify-center gap-x-1.5 whitespace-nowrap text-[13px]"
            onClick={() => onChange(key)}
            onKeyDown={(event) => {
              const positions: Record<string, number> = {
                ArrowUp: (index + tabs.length - 1) % tabs.length,
                ArrowDown: (index + 1) % tabs.length,
                ArrowLeft: (index + tabs.length - 1) % tabs.length,
                ArrowRight: (index + 1) % tabs.length,
                Home: 0,
                End: tabs.length - 1,
              };
              const next = positions[event.key];
              if (next === undefined) return;
              const tab = tabs[next];
              if (!tab) return;
              event.preventDefault();
              onChange(tab[0]);
              document.getElementById(`${id}-tab-${tab[0]}`)?.focus();
            }}
          >
            <span className="min-w-0 whitespace-normal">{label}</span>
            {key === "books" && attentionCount > 0 && (
              <span className="ps-tabular text-[12px] text-[var(--accent-vermilion-ink)]">
                <span aria-hidden="true">{attentionCount > 99 ? "99+" : attentionCount}</span>
                <span className="sr-only">有 {attentionCount} 本需处理</span>
              </span>
            )}
          </button>
        ))}
      </div>
      {tabs.map(([key]) => (
        <div
          key={key}
          role="tabpanel"
          className="ps-cloud-content min-w-0 [overflow-wrap:anywhere]"
          id={`${id}-panel-${key}`}
          aria-labelledby={`${id}-tab-${key}`}
          hidden={key !== active}
        >
          {key === active && <div className="profile-stack">{children}</div>}
        </div>
      ))}
    </div>
  );
}

const categories = [
  ["syncBookFiles", "原书文件"],
  ["syncReadingData", "阅读进度与书架分组"],
  ["syncNotes", "划线、笔记与书签"],
  ["syncPreferences", "阅读排版偏好"],
] as const;
const modes = [
  ["off", "关闭"],
  ["launch", "仅启动时"],
  ["smart", "智能自动"],
] as const;
const lanes = [
  ["1", "1 路"],
  ["2", "2 路"],
  ["3", "3 路"],
  ["4", "4 路"],
] as const;

const proxyModes = [
  ["system", "跟随系统"],
  ["direct", "直连"],
  ["custom", "自定义代理"],
] as const;
const proxyHints: Record<ByosProxyMode, string> = {
  system: "自动读取设备当前系统代理（Clash / v2rayN / Surge / VPN）或直连网络",
  direct: "忽略系统代理直接连接云盘服务（适用于国内 WebDAV / 坚果云）",
  custom: "支持 HTTP、HTTPS、SOCKS5 和 SOCKS5h（自动启用远程 DNS），请勿填写账号密码。",
};
const defaultNetworkPrefs: ByosNetworkPrefs = {
  proxyMode: "system",
  mobileDataOriginals: false,
  apiProxyMode: "auto",
  apiProxyUrl: null,
  updaterProxyMode: "inherit",
  updaterProxyUrl: null,
  proxyUrl: null,
  weakNetworkMode: false,
};

function useNetworkPrefs(port: CloudPort) {
  const [prefs, setPrefs] = useState(defaultNetworkPrefs);
  // An unsubmitted address must never be included in a weak-network toggle.
  const [draft, setDraft] = useState<string | null>(null);
  const [loadState, setLoadState] = useState<"loading" | "ready" | "failed">(
    port.getByosNetworkPrefs ? "loading" : "ready",
  );
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<CloudFeedback | null>(null);
  const [invalid, setInvalid] = useState(false);
  const mode: ByosProxyMode = draft !== null ? "custom" : prefs.proxyMode;
  const address = draft ?? prefs.proxyUrl ?? "";

  useEffect(() => {
    let current = true;
    async function load() {
      try {
        const saved = await port.getByosNetworkPrefs?.();
        if (!current) return;
        if (saved) setPrefs({ ...defaultNetworkPrefs, ...saved });
        setLoadState("ready");
      } catch (error) {
        if (!current) return;
        setLoadState("failed");
        setFeedback({
          state: "error",
          message: cloudError(error, "未能读取网络设置，请重新打开云盘同步。").message,
        });
      }
    }
    void load();
    return () => {
      current = false;
    };
  }, [port]);

  async function save(next: ByosNetworkPrefs, proxy: boolean) {
    if (saving || loadState !== "ready" || !port.saveByosNetworkPrefs) return;
    setSaving(true);
    setFeedback(null);
    setPrefs(next);
    try {
      const saved = await port.saveByosNetworkPrefs(next);
      setPrefs(saved);
      void port.byosNetworkChanged().catch(() => {});
      setFeedback({ state: "success", message: proxy ? "代理设置已保存。" : "网络设置已保存。" });
    } catch (error) {
      setPrefs(prefs);
      setFeedback({
        state: "error",
        message: cloudError(error, "未能保存网络设置，已恢复原设置。").message,
      });
    } finally {
      if (proxy) setDraft(null);
      setSaving(false);
    }
  }

  function edit(value: string | null) {
    setDraft(value);
    setInvalid(false);
    setFeedback(null);
  }

  function changeMode(proxyMode: ByosProxyMode) {
    if (proxyMode === mode) return;
    if (proxyMode === "custom") {
      edit(prefs.proxyUrl ?? "");
      return;
    }
    edit(null);
    if (proxyMode !== prefs.proxyMode) void save({ ...prefs, proxyMode, proxyUrl: null }, true);
  }

  function saveProxy() {
    const proxyUrl = address.trim();
    if (!validProxyUrl(proxyUrl)) {
      setInvalid(true);
      setFeedback(null);
      return;
    }
    setInvalid(false);
    void save({ ...prefs, proxyMode: "custom", proxyUrl }, true);
  }

  function applyDetectedProxy(url: string) {
    const trimmed = url.trim();
    if (!validProxyUrl(trimmed)) return;
    setDraft(null);
    setInvalid(false);
    void save({ ...prefs, proxyMode: "custom", proxyUrl: trimmed }, true);
  }

  return {
    mode,
    address,
    invalid,
    edit,
    changeMode,
    saveProxy,
    applyDetectedProxy,
    feedback,
    saving,
    loadState,
    canSave: !!port.saveByosNetworkPrefs,
    prefs,
    saveRoute: (route: "site" | "updater", mode: ByosApiProxyMode, url: string | null) =>
      void save(
        route === "site"
          ? { ...prefs, apiProxyMode: mode, apiProxyUrl: url }
          : {
              ...prefs,
              updaterProxyMode: (mode === "auto" ? "inherit" : mode) as ByosProxyMode | "inherit",
              updaterProxyUrl: url,
            },
        false,
      ),
    toggleWifi: (wifi: boolean) => void save({ ...prefs, mobileDataOriginals: !wifi }, false),
    weakNetworkMode: prefs.weakNetworkMode,
    toggleWeak: (weakNetworkMode: boolean) => void save({ ...prefs, weakNetworkMode }, false),
  };
}

type NetworkSettings = ReturnType<typeof useNetworkPrefs>;

const proxyRoutes = ["site", "updater"] as const;
function ProxyRoute({
  route,
  network,
  locked,
}: {
  route: "site" | "updater";
  network: NetworkSettings;
  locked: boolean;
}) {
  const label = route === "site" ? "破晓主站与授权中继" : "应用更新服务";
  const [draft, setDraft] = useState<string | null>(null);
  const defaultRoute: ByosApiProxyMode = route === "site" ? "auto" : "inherit";
  const mode =
    draft !== null
      ? "custom"
      : (network.prefs[route === "site" ? "apiProxyMode" : "updaterProxyMode"] ?? defaultRoute);
  const saved = network.prefs[route === "site" ? "apiProxyUrl" : "updaterProxyUrl"] ?? "";
  const value = draft ?? saved;
  const valid = validProxyUrl(value.trim());
  return (
    <div className="profile-stack">
      <label className="profile-field">
        {label}
        <select
          className="ps-route-select"
          value={mode}
          disabled={locked}
          onChange={(e) => {
            const next = e.currentTarget.value as ByosApiProxyMode;
            if (next === "custom") {
              setDraft(saved);
              return;
            }
            setDraft(null);
            network.saveRoute(route, next, null);
          }}
        >
          {route === "site" && <option value="auto">智能分流（直连优先，失败自动走代理）</option>}
          <option value="inherit">跟随云盘设置</option>
          {proxyModes.map(([id, name]) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>
      </label>
      {mode === "custom" && (
        <div className="flex flex-wrap items-end gap-2">
          <label className="profile-field min-w-0 flex-1">
            {label}代理地址
            <input
              type="url"
              autoComplete="off"
              spellCheck={false}
              value={value}
              disabled={locked}
              aria-invalid={!valid}
              onChange={(event) => setDraft(event.currentTarget.value)}
            />
          </label>
          <button
            className="profile-button min-h-[44px]"
            disabled={locked || !valid}
            onClick={() => {
              network.saveRoute(route, "custom", value.trim());
              setDraft(null);
            }}
          >
            保存代理
          </button>
          {!valid && (
            <p className="profile-hint w-full">请输入有效的代理地址，地址中不能包含账号或密码。</p>
          )}
        </div>
      )}
    </div>
  );
}
function routeLabel(route?: ByosNetworkSegment["routeUsed"]) {
  if (route === "proxy") return "经代理";
  if (route === "vpn") return "经 VPN";
  if (route === "direct") return "直连";
  return "";
}
function systemNetworkSummary(
  snapshot?: ByosSystemNetworkSnapshot,
  effectiveProxy?: string | null,
) {
  if (!snapshot) return "";
  const net =
    snapshot.networkType === "wifi"
      ? "Wi-Fi"
      : snapshot.networkType === "ethernet"
        ? "有线 / 桌面网络"
        : snapshot.networkType === "cellular"
          ? "移动数据"
          : snapshot.networkType === "offline"
            ? "离线"
            : "已联网";
  const parts = [net];
  if (snapshot.vpnActive) parts.push("已检测到 VPN / 虚拟网卡");
  if (effectiveProxy) parts.push("系统代理 " + effectiveProxy);
  else if (snapshot.pacUrl) parts.push("系统自动代理（PAC）");
  else if (!snapshot.vpnActive) parts.push("未配置系统代理（直连）");
  return parts.join(" · ");
}
function segmentText(result: ByosNetworkSegment) {
  const reason = result.ok
    ? "可连接"
    : result.errorCode === "not_configured"
      ? "服务端未配置默认应用编号"
      : result.status === 401
        ? "授权失效"
        : classifyCloudNetworkError(result.errorCode) || "连接失败";
  const route = routeLabel(result.routeUsed);
  return [reason, route, `${result.latencyMs} 毫秒`, result.status ? `HTTP ${result.status}` : ""]
    .filter(Boolean)
    .join(" · ");
}
function NetworkDiagnosis({ disabled }: { disabled: boolean }) {
  const [result, setResult] = useState<ByosDiagnosis | null>(null);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const [checkWrite, setCheckWrite] = useState(false);
  async function diagnose(provider: DriveProvider) {
    setPending(true);
    setFailed(false);
    setResult(null);
    try {
      setResult(await getClientPort().diagnoseByosNetwork(provider, checkWrite));
    } catch {
      setFailed(true);
    } finally {
      setPending(false);
    }
  }
  return (
    <div className="flex flex-col gap-2">
      <h3 className="ps-display-title m-0 text-[14px]">三段式网络诊断</h3>
      <WarmSwitch
        label="同时测试写入权限"
        checked={checkWrite}
        disabled={pending || disabled}
        onCheckedChange={setCheckWrite}
        description="在已授权的云盘写入并删除一个临时测试文件。"
      />
      <div className="flex flex-wrap gap-x-4">
        {(["gdrive", "onedrive"] as const).map((provider) => (
          <button
            key={provider}
            type="button"
            disabled={pending || disabled}
            className="profile-link min-h-[44px]"
            onClick={() => void diagnose(provider)}
          >
            诊断 {provider === "gdrive" ? "Google Drive" : "OneDrive"}
          </button>
        ))}
      </div>
      <div role="status" className="profile-hint space-y-1">
        {pending ? (
          <p className="m-0">正在逐段检查本机代理、主站中继与云盘接口…</p>
        ) : failed ? (
          <p className="m-0">诊断未完成，请重试。</p>
        ) : (
          result && (
            <>
              {result.systemNetwork && (
                <p className="m-0">
                  1. 本机网络 ·{" "}
                  {systemNetworkSummary(result.systemNetwork, result.effectiveSystemProxy)}
                </p>
              )}
              {result.pacNotice && (
                <p>{result.pacNotice} 可在网络设置中手动指定 HTTP 或 SOCKS5 代理。</p>
              )}
              <p className="m-0">2. 破晓主站授权中继 · {segmentText(result.relay)}</p>
              <p className="m-0">
                3. {result.provider === "gdrive" ? "Google Drive" : "OneDrive"} 文件接口 ·{" "}
                {segmentText(result.cloud)}
              </p>
              <p>
                授权状态 ·{" "}
                {
                  {
                    authorized: "已授权",
                    expired: "授权过期",
                    forbidden: "没有权限",
                    unconfigured: "未授权",
                    unknown: "待核查",
                  }[result.authState ?? "unknown"]
                }
              </p>
              {(["vaultAccess", "journalReadable", "writeCapability"] as const).map((key) => {
                const label = {
                  vaultAccess: "根目录",
                  journalReadable: "日志读取",
                  writeCapability: "文件写入",
                }[key];
                const error = result.capabilityErrors?.[key];
                return (
                  <p key={key}>
                    {label} ·{" "}
                    {result[key] == null
                      ? "未检查"
                      : result[key]
                        ? "正常"
                        : cloudError(error, "检查失败").message}
                  </p>
                );
              })}
            </>
          )
        )}
      </div>
    </div>
  );
}
function NetworkSection({ network, disabled }: { network: NetworkSettings; disabled: boolean }) {
  const errorId = useId();
  const locked = disabled || network.saving || network.loadState !== "ready" || !network.canSave;
  const [detecting, setDetecting] = useState(false);
  const [detected, setDetected] = useState<ByosLocalProxyDetectionResult | null>(null);
  const [detectError, setDetectError] = useState("");
  const port = getClientPort();

  async function detectLocal() {
    if (detecting || !port.detectByosLocalProxies) return;
    setDetecting(true);
    setDetectError("");
    try {
      setDetected(await port.detectByosLocalProxies());
    } catch {
      setDetectError("本机代理探测未完成，请手动填写或稍后重试。");
    } finally {
      setDetecting(false);
    }
  }

  return (
    <section className="flex min-w-0 flex-col gap-3 border-t border-[var(--border-hair)] pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="ps-display-title m-0 text-[15px]">网络与代理</h3>
        {port.detectByosLocalProxies && (
          <button
            type="button"
            className="profile-link min-h-[44px] text-[13px]"
            disabled={locked || detecting}
            onClick={() => void detectLocal()}
          >
            {detecting ? "正在探测本机代理…" : "自动检测本机代理"}
          </button>
        )}
      </div>
      {detected && (
        <div
          role="status"
          className="flex flex-col gap-2 rounded-[var(--ps-radius-control)] border border-[var(--border-hair)] bg-[var(--bg-whisper)] p-3"
        >
          <p className="profile-hint m-0">
            当前环境：{systemNetworkSummary(detected.systemNetwork, detected.effectiveSystemProxy)}
          </p>
          {detected.proxies.length > 0 ? (
            <div className="flex flex-wrap gap-2">
              {detected.proxies.map((item) => (
                <button
                  key={`${item.protocol}-${item.port}`}
                  type="button"
                  disabled={locked}
                  className="profile-button min-h-[44px] px-3 text-[13px]"
                  onClick={() => network.applyDetectedProxy(item.url)}
                >
                  应用 {item.url}（{item.label}）
                </button>
              ))}
            </div>
          ) : (
            <p className="profile-hint m-0">
              未发现本机常见代理端口（7890 / 7897 / 10808 / 10809 等）。若已开启 TUN
              虚拟网卡，选择「跟随系统」即可。
            </p>
          )}
        </div>
      )}
      {detectError && (
        <p role="alert" className="profile-status m-0" data-state="error">
          {detectError}
        </p>
      )}
      <p className="m-0 text-[14px] text-[var(--ink-secondary)]">云盘代理策略</p>
      <Choices
        label="网络与代理"
        options={proxyModes}
        value={network.mode}
        disabled={locked}
        onChange={network.changeMode}
      />
      <p className="profile-hint m-0">{proxyHints[network.mode]}</p>
      {network.mode === "custom" && (
        <form
          className="flex min-w-0 flex-wrap items-end gap-2"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            if (!locked) network.saveProxy();
          }}
        >
          <label className="profile-field min-w-0 flex-[1_1_13rem]">
            代理地址
            <input
              className="box-border min-h-[44px] w-full text-[16px]"
              type="url"
              placeholder="例如 http://127.0.0.1:7890 或 socks5h://127.0.0.1:10808"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              disabled={locked}
              value={network.address}
              aria-invalid={network.invalid}
              aria-describedby={network.invalid ? errorId : undefined}
              onChange={(event) => network.edit(event.currentTarget.value)}
            />
          </label>
          <button
            type="submit"
            className="profile-button min-h-[44px] min-w-[44px]"
            disabled={locked}
          >
            保存代理
          </button>
          {network.invalid && (
            <p id={errorId} role="alert" className="profile-status m-0 w-full" data-state="error">
              请输入有效的代理地址
            </p>
          )}
        </form>
      )}
      <Disclosure label="高级分流设置（主站与更新）">
        <div className="profile-stack pt-2">
          <p className="profile-hint m-0">
            破晓主站默认启用智能分流：优先直连，若当前网络受阻则自动经代理转发。
          </p>
          {proxyRoutes.map((route) => (
            <ProxyRoute key={route} route={route} network={network} locked={locked} />
          ))}
        </div>
      </Disclosure>
      <ProfileSwitch
        label="仅 Wi-Fi 自动传原书"
        hint="使用移动网络或无法识别网络时，仍会自动同步进度与笔记。手动同步不受限制。"
        checked={!network.prefs.mobileDataOriginals}
        disabled={locked}
        onChange={network.toggleWifi}
      />
      <WarmSwitch
        className="min-h-[44px] py-1"
        label="弱网稳健模式"
        description="弱网或代理不稳定时，自动降低并行路数、延长等待时间并增强断线重试"
        checked={network.weakNetworkMode}
        disabled={locked}
        onCheckedChange={network.toggleWeak}
      />
      <NetworkDiagnosis disabled={locked} />
      {network.loadState === "loading" && <ProgressLabel>正在读取网络设置…</ProgressLabel>}
      {network.saving && <ProgressLabel>正在保存网络设置…</ProgressLabel>}
      {!network.canSave && <p className="profile-hint m-0">请更新客户端以更改网络设置。</p>}
      {network.feedback && (
        <p
          role={network.feedback.state === "error" ? "alert" : "status"}
          className="profile-status m-0"
          data-state={network.feedback.state}
        >
          {network.feedback.message}
        </p>
      )}
    </section>
  );
}

// Rotation keeps the two-field IPC. Only this explicit action sends a
// tagged pair. All other inputs are literal passphrases, including whitespace.
const rotateTag = ["\u001e", "by", "os", "-rotate-v1:"].join("");
type KeyAction = "enable" | "unlock" | "rotate" | "refresh";

function keySyncInput(
  action: KeyAction,
  old: string,
  value: string,
  repeated?: string,
): EncryptionChange | string {
  const changing = action === "rotate" || action === "enable";
  if (!value.trim() || value.startsWith(rotateTag) || (changing && value !== repeated)) {
    return changing ? "请两次输入相同的非空口令。" : "请输入有效口令。";
  }
  if (action === "rotate" && (!old.trim() || old === value || old.startsWith(rotateTag))) {
    return "请输入原口令，并设置不同的新口令。";
  }
  const passphrase = action === "rotate" ? rotateTag + JSON.stringify([old, value]) : value;
  return { enabled: true, passphrase };
}

function TranslationKeySync({
  enabled,
  unlocked,
  disabled,
  onChange,
}: {
  enabled: boolean | undefined;
  unlocked: boolean | undefined;
  disabled: boolean;
  onChange: ((change: EncryptionChange) => Promise<boolean>) | undefined;
}) {
  const [edit, setEdit] = useState<KeyAction | null>(null);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const submitting = useRef(false);
  const current = useRef<HTMLInputElement>(null);
  const first = useRef<HTMLInputElement>(null);
  const confirm = useRef<HTMLInputElement>(null);
  const active = enabled === true;
  const locked = active && unlocked !== true;
  const busy = disabled || pending || !onChange;
  const changing = edit === "rotate" || edit === "enable";
  const button = "profile-button min-h-[44px] min-w-[44px] motion-reduce:transition-none";
  const label = locked ? "输入口令解锁" : "同步本机密钥更改";

  function begin(action: KeyAction | null) {
    setError("");
    setEdit(action);
  }

  async function save(change: EncryptionChange) {
    if (busy || submitting.current || !onChange) return;
    submitting.current = true;
    setPending(true);
    setError("");
    try {
      if (await onChange(change)) {
        setEdit(null);
      } else {
        setError(change.enabled ? "操作失败，请检查口令与密钥链后重试。" : "关闭失败，请重试。");
      }
    } catch {
      setError("操作失败，请重试。");
    } finally {
      submitting.current = false;
      setPending(false);
    }
  }

  return (
    <div className="space-y-2 py-2">
      <p className="profile-hint m-0" role="status">
        {!active
          ? "未开启。翻译接口密钥默认仅存本机密钥链。更换云盘根目录后需重新授权。"
          : locked
            ? "已开启，待解锁。同步收到密钥后，请输入原口令解锁。"
            : "已开启，已解锁。翻译接口可使用本机密钥链中的密钥。"}
      </p>
      <WarmSwitch
        className="min-h-[44px] [overflow-wrap:anywhere]"
        label="端到端加密同步翻译接口密钥"
        checked={active}
        disabled={busy}
        onCheckedChange={(next) => {
          if (next) begin("enable");
          else {
            begin(null);
            void save({ enabled: false });
          }
        }}
      />
      {!onChange && <p className="profile-hint">请更新客户端后再设置加密同步。</p>}
      {active && !edit && onChange && (
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className={button}
            disabled={busy}
            onClick={() => begin(locked ? "unlock" : "refresh")}
          >
            {label}
          </button>
          {!locked && (
            <button
              type="button"
              className={button}
              disabled={busy}
              onClick={() => begin("rotate")}
            >
              更换口令
            </button>
          )}
        </div>
      )}
      {edit && onChange && (
        <form
          key={edit}
          className="grid gap-3"
          autoComplete="off"
          onSubmit={(event) => {
            event.preventDefault();
            const old = current.current?.value ?? "";
            const value = first.current?.value ?? "";
            const repeated = confirm.current?.value;
            event.currentTarget.reset();
            if (busy) return;
            const input = keySyncInput(edit, old, value, repeated);
            if (typeof input === "string") setError(input);
            else void save(input);
          }}
        >
          <p className="profile-hint">
            {edit === "unlock"
              ? "解锁后，将用收到的密钥更新本机对应接口。"
              : "口令不会保存。忘记口令将无法恢复云端密钥。"}
          </p>
          {edit === "rotate" && (
            <label className="profile-field">
              原口令
              <input
                ref={current}
                className="min-h-[44px]"
                type="password"
                autoComplete="off"
                disabled={busy}
              />
            </label>
          )}
          <label className="profile-field">
            {edit === "rotate" ? "新口令" : "加密口令"}
            <input
              ref={first}
              className="min-h-[44px]"
              type="password"
              autoComplete="new-password"
              disabled={busy}
            />
          </label>
          {changing && (
            <label className="profile-field">
              确认口令
              <input
                ref={confirm}
                className="min-h-[44px]"
                type="password"
                autoComplete="new-password"
                disabled={busy}
              />
            </label>
          )}
          <div className="flex flex-wrap gap-2">
            <button type="submit" className={button} disabled={busy}>
              {edit === "enable" ? "确认开启加密同步" : edit === "rotate" ? "确认更换口令" : label}
            </button>
            <button type="button" className={button} disabled={busy} onClick={() => begin(null)}>
              取消
            </button>
          </div>
        </form>
      )}
      {error && (
        <p className="profile-status" data-state="error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

function SyncPolicySettings({
  policy,
  extensionSupported,
  onEncryption,
  autoOnLaunch,
  disabled,
  onUpdate,
}: {
  policy: SyncPolicy;
  extensionSupported: boolean;
  onEncryption: ((change: EncryptionChange) => Promise<boolean>) | undefined;
  autoOnLaunch: boolean;
  disabled: boolean;
  onUpdate: (patch: PolicyPatch) => void;
}) {
  const mode = policy.autoSyncMode ?? (autoOnLaunch ? "launch" : "off");
  const concurrency = lanes.find(([key]) => Number(key) === policy.syncConcurrency)?.[0] ?? "3";
  return (
    <div className="flex min-w-0 flex-col gap-5 [&_.profile-choices]:flex [&_.profile-choices]:w-full [&_.profile-choices]:flex-wrap [&_.profile-choices_button]:flex-1 [&_.profile-choices_button]:whitespace-normal">
      <div className="divide-y divide-[var(--border-hair)]">
        <h3 className="ps-display-title">同步内容</h3>
        {categories.map(([key, label]) => (
          <WarmSwitch
            key={key}
            className="min-h-[44px] py-2"
            label={label}
            checked={policy[key]}
            disabled={disabled}
            onCheckedChange={(checked) => onUpdate({ [key]: checked })}
          />
        ))}
        <p className="profile-hint m-0 py-2">字号、边距、分栏与翻页保持单设备本地，不跨设备同步</p>
      </div>
      {extensionGroups.map(({ title, options }) => (
        <section key={title} className="min-w-0 divide-y divide-[var(--border-hair)]">
          <h3 className="ps-display-title m-0 text-[15px]">{title}</h3>
          {options.map(([key, label]) => {
            const supported = extensionSupported || typeof policy[key] === "boolean";
            return (
              <WarmSwitch
                key={key}
                className="min-h-[44px] py-2"
                label={label}
                checked={policy[key] ?? (key === "syncDictionaryCatalog" && supported)}
                disabled={disabled || !supported}
                description={!supported && <span className="profile-hint">需更新客户端</span>}
                onCheckedChange={(value) => onUpdate({ [key]: value })}
              />
            );
          })}
          {title === "翻译接口" && (
            <TranslationKeySync
              key={
                policy.translationKeysUnlocked
                  ? "unlocked"
                  : policy.encryptedTranslationKeys
                    ? "locked"
                    : "off"
              }
              enabled={policy.encryptedTranslationKeys}
              unlocked={policy.translationKeysUnlocked}
              disabled={disabled}
              onChange={onEncryption}
            />
          )}
          {title !== "翻译接口" && (
            <p className="profile-hint m-0 py-2">仅同步设置和目录，文件需在本机安装。</p>
          )}
        </section>
      ))}
      <div className="flex flex-col gap-2">
        <h3 className="ps-display-title m-0 text-[15px]">自动同步</h3>
        <Choices
          label="自动同步"
          options={modes}
          value={mode}
          disabled={disabled}
          onChange={(autoSyncMode) =>
            onUpdate({ autoSyncMode, autoSyncOnLaunch: autoSyncMode !== "off" })
          }
        />
        <p className="profile-hint m-0">智能自动会在启动应用及结束阅读后自动同步</p>
      </div>
      <div className="flex flex-col gap-2">
        <h3 className="ps-display-title m-0 text-[15px]">并行传输</h3>
        <Choices
          label="并行传输"
          options={lanes}
          value={concurrency}
          disabled={disabled}
          onChange={(value) => onUpdate({ syncConcurrency: Number(value) })}
        />
        <p className="profile-hint m-0">大文件分块并行传输，弱网可调低至 1–2 路</p>
      </div>
    </div>
  );
}

const filters = [
  ["all", "全部"],
  ["attention", "需处理"],
  ["synced", "已同步"],
  ["pending", "待处理"],
  ["excluded", "已排除"],
] as const;
type BookFilter = (typeof filters)[number][0];
type BookView = { query: string; filter: BookFilter };

function bookFilter(item: ByosBookSyncItem): BookFilter {
  if (item.state === "error") return "attention";
  if (item.state === "pending_upload" || item.state === "pending_download") return "pending";
  return item.state;
}

function filterBooks(books: readonly ByosBookSyncItem[], filter: BookFilter, search: string) {
  const query = search.trim().toLowerCase();
  return books.filter(
    (item) =>
      (filter === "all" || bookFilter(item) === filter) &&
      (!query ||
        item.title.toLowerCase().includes(query) ||
        item.author.toLowerCase().includes(query)),
  );
}

const linkClass = "profile-link min-h-[44px] min-w-[44px] text-[13px]";

function ClearOriginals({
  count,
  busy,
  confirming,
  onConfirm,
  onCancel,
  onClear,
}: {
  count: number;
  busy: boolean;
  confirming: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  onClear: () => void;
}) {
  return confirming ? (
    <div className="flex w-full flex-wrap items-center justify-end gap-x-3">
      <span role="status" className="profile-hint w-full">
        确认清除 {count} 本云端原书？仅删除云盘中的原书副本，不会删除本机书架中的书与笔记。
      </span>
      <button type="button" className={linkClass} disabled={busy} onClick={onCancel}>
        取消
      </button>
      <button
        type="button"
        className={`${linkClass} text-[var(--accent-vermilion-ink)]`}
        disabled={busy || !count}
        onClick={onClear}
      >
        确认清除
      </button>
    </div>
  ) : (
    <button type="button" className={linkClass} disabled={busy || !count} onClick={onConfirm}>
      清除云端原书
    </button>
  );
}

function BookManager({
  inventory,
  attentionCount,
  onRetry,
  view: { query, filter },
  onViewChange,
  busy,
  canBatch,
  canSyncBook,
  onRefresh,
  onToggle,
  shelf,
  onSync,
  onDelete,
  onBatch,
}: {
  inventory: ByosContentInventory;
  attentionCount: number;
  onRetry: () => void;
  view: BookView;
  onViewChange: (view: BookView) => void;
  busy: boolean;
  canBatch: boolean;
  canSyncBook: boolean;
  onRefresh: () => void;
  shelf: Props["books"];
  onToggle: (book: ByosBookSyncItem, include: boolean) => Promise<void>;
  onSync: (item: ByosBookSyncItem) => void;
  onDelete: (bookId: string) => Promise<boolean>;
  onBatch: (ids: string[], action: BatchAction) => Promise<boolean>;
}) {
  const { books, policy } = inventory;
  const [menu, setMenu] = useState<string | null>(null);
  const [rows, setRows] = useState<
    Record<string, "saving" | "deleting" | "failed" | "deleteFailed" | undefined>
  >({});
  const incompleteDeletes = useMemo(
    () =>
      new Set(
        inventory.results
          ?.filter((result) => result.state !== "confirmed")
          .map((result) => result.bookId),
      ),
    [inventory.results],
  );
  const released = useMemo(
    () => new Set(shelf.filter((b) => b.localFileReleased).map((b) => b.id)),
    [shelf],
  );
  const rowBusy = Object.values(rows).some((value) => value === "saving" || value === "deleting");
  async function rowAction(bookId: string, deleting: boolean, execute: () => Promise<unknown>) {
    if (rows[bookId] === "saving" || rows[bookId] === "deleting") return;
    setRows((old) => ({ ...old, [bookId]: deleting ? "deleting" : "saving" }));
    setConfirm(null);
    try {
      const ok = await execute();
      setRows((old) => ({ ...old, [bookId]: ok === false ? "deleteFailed" : undefined }));
    } catch {
      setRows((old) => ({ ...old, [bookId]: deleting ? "deleteFailed" : "failed" }));
    }
  }
  const [batch, setBatch] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [confirm, setConfirm] = useState<{
    inventory: ByosContentInventory;
    bookId: string | null;
  } | null>(null);
  const visible = useMemo(() => filterBooks(books, filter, query), [books, filter, query]);
  const chosen = visible.filter((book) => selected.has(book.bookId));
  const remote = chosen.filter(
    (book) =>
      !book.cloudDeleted && (book.remoteStored || book.cloudAvailable || book.deletePending),
  );
  const allSelected = visible.length > 0 && chosen.length === visible.length;

  function select(ids: string[]) {
    setConfirm(null);
    setSelected(new Set(ids));
  }

  async function applyBatch(action: BatchAction) {
    const targets = action === "delete_cloud" ? remote : chosen;
    if (busy || !targets.length || targets.length > 500) return;
    setConfirm(null);
    if (
      await onBatch(
        targets.map((book) => book.bookId),
        action,
      )
    )
      select([]);
  }

  function clearButton(bookId: string | null) {
    return (
      <ClearOriginals
        count={bookId === null ? remote.length : 1}
        busy={busy}
        confirming={confirm?.inventory === inventory && confirm.bookId === bookId}
        onConfirm={() => setConfirm({ inventory, bookId })}
        onCancel={() => setConfirm(null)}
        onClear={() => {
          setConfirm(null);
          if (bookId === null) void applyBatch("delete_cloud");
          else void rowAction(bookId, true, () => onDelete(bookId));
        }}
      />
    );
  }

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <input
        type="search"
        aria-label="按书名或作者筛选"
        placeholder="按书名或作者筛选"
        className="box-border min-h-[44px] w-full min-w-0 rounded-[var(--ps-radius-control)] border border-[var(--border-control)] bg-[var(--bg-sheet)] px-3 text-[16px] text-[var(--ink-primary)]"
        value={query}
        onChange={(event) => {
          onViewChange({ query: event.currentTarget.value, filter });
          select([]);
        }}
      />
      <div className="flex flex-wrap gap-1" role="group" aria-label="筛选原书状态">
        {filters.map(([key, label]) => (
          <button
            key={key}
            type="button"
            aria-pressed={filter === key}
            className="ps-ui-label min-h-[44px] min-w-[44px] flex-none rounded-[var(--ps-radius-control)] border-0 bg-transparent px-3 text-[13px] whitespace-nowrap text-[var(--ink-secondary)] aria-pressed:bg-[var(--bg-whisper)] aria-pressed:font-semibold aria-pressed:text-[var(--ink-primary)]"
            onClick={() => {
              if (key === filter) return;
              onViewChange({ query, filter: key });
              select([]);
            }}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-x-3">
        <span className="profile-hint mr-auto" role="status">
          {batch ? `已选 ${chosen.length} 本` : `共 ${visible.length} 本`}
        </span>
        <button type="button" className={linkClass} disabled={busy} onClick={onRefresh}>
          刷新清单
        </button>
        <button
          type="button"
          className={linkClass}
          disabled={busy || rowBusy || !canBatch || !books.length}
          aria-pressed={batch}
          onClick={() => {
            select([]);
            setBatch(!batch);
          }}
        >
          {batch ? "退出批量" : "批量管理"}
        </button>
      </div>
      {attentionCount > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-x-3 rounded-[var(--ps-radius-control)] bg-[var(--bg-whisper)] px-3 py-1">
          <span className="profile-hint">共 {attentionCount} 本需处理</span>
          <button
            type="button"
            className={linkClass}
            disabled={busy}
            onClick={() => {
              setConfirm(null);
              onRetry();
            }}
          >
            重试需处理项
          </button>
        </div>
      )}
      {!policy.syncBookFiles && (
        <p className="profile-hint m-0">在「同步设置」开启原书文件后，即可同步原书。</p>
      )}
      {batch && (
        <div
          role="group"
          aria-label="批量管理原书"
          className="flex flex-wrap items-center justify-between gap-x-3 rounded-[var(--ps-radius-control)] bg-[var(--bg-whisper)] px-3 py-1"
        >
          <button
            type="button"
            className={linkClass}
            disabled={busy || !visible.length}
            onClick={() => select(allSelected ? [] : visible.map((book) => book.bookId))}
          >
            {allSelected ? "取消全选" : "全选当前"}
          </button>
          <button
            type="button"
            className={linkClass}
            disabled={
              busy ||
              !chosen.length ||
              chosen.length > 500 ||
              !policy.syncBookFiles ||
              chosen.some((book) => book.cloudDeleted || book.deletePending)
            }
            onClick={() => void applyBatch("include")}
          >
            纳入同步
          </button>
          <button
            type="button"
            className={linkClass}
            disabled={busy || !chosen.length || chosen.length > 500 || !policy.syncBookFiles}
            onClick={() => void applyBatch("exclude")}
          >
            仅同步进度
          </button>
          {chosen.length > 500 ? <p>每次最多选择 500 本</p> : clearButton(null)}
          {chosen.some((book) => book.cloudDeleted) && (
            <p className="profile-hint">已删除的云端原书需逐本重新上传。</p>
          )}
        </div>
      )}
      {!visible.length && (
        <p className="profile-hint py-4 text-center">
          {books.length ? "没有符合条件的书籍。" : "导入本地书籍后，可在这里管理原书。"}
        </p>
      )}
      <div className="divide-y divide-[var(--border-hair)]">
        {visible.map((item) => {
          const included =
            policy.syncBookFiles &&
            item.includeOriginal &&
            !item.cloudDeleted &&
            !item.deletePending;
          const row =
            item.cloudDeleted && rows[item.bookId] === "deleteFailed"
              ? undefined
              : rows[item.bookId];
          const locked = busy || row === "saving" || row === "deleting";
          const toggle = (include: boolean) =>
            void rowAction(item.bookId, false, () => onToggle(item, include));
          const checked = selected.has(item.bookId);
          return (
            <article key={item.bookId} className="py-3">
              <div className="flex items-start gap-3">
                {batch && (
                  <button
                    type="button"
                    role="checkbox"
                    aria-label={`选择《${item.title}》`}
                    aria-checked={checked}
                    className="flex size-[44px] shrink-0 items-center justify-center border-0 bg-transparent"
                    disabled={busy}
                    onClick={() => {
                      const next = new Set(selected);
                      if (checked) next.delete(item.bookId);
                      else next.add(item.bookId);
                      select([...next]);
                    }}
                  >
                    <span className="flex size-5 items-center justify-center rounded border border-[var(--border-control)] text-[var(--ink-primary)]">
                      {checked && <Icon name="check" size={16} />}
                    </span>
                  </button>
                )}
                <div className="min-w-0 flex-1">
                  <h3 className="ps-display-title m-0 truncate text-[15px]">{item.title}</h3>
                  <p className="profile-hint mt-1 mb-0 break-words">
                    {[
                      item.author,
                      item.format,
                      item.fileSizeBytes > 0 && formatBytes(item.fileSizeBytes),
                      item.storageMode === "link" && "关联原文件",
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                  <p
                    className="profile-hint mt-1 mb-0"
                    style={
                      item.state === "error" ? { color: "var(--accent-vermilion-ink)" } : undefined
                    }
                  >
                    {row === "deleting"
                      ? "正在删除云端原书"
                      : row === "saving"
                        ? "正在更新…"
                        : row === "failed"
                          ? "更新失败，请重试"
                          : row === "deleteFailed" || incompleteDeletes.has(item.bookId)
                            ? "云端删除未完成"
                            : bookSyncStateLabel(item, released.has(item.bookId))}
                  </p>
                </div>
                {!batch && (
                  <>
                    <WarmSwitch
                      className="shrink-0 gap-0"
                      label={<span className="sr-only">同步《{item.title}》原书</span>}
                      checked={included}
                      disabled={
                        locked ||
                        item.deletePending ||
                        (!policy.syncBookFiles && !item.cloudDeleted)
                      }
                      onCheckedChange={toggle}
                    />
                    <button
                      type="button"
                      className={linkClass}
                      aria-label={"《" + item.title + "》更多操作"}
                      aria-expanded={menu === item.bookId}
                      onClick={() => {
                        setConfirm(null);
                        setMenu(menu === item.bookId ? null : item.bookId);
                      }}
                    >
                      <Icon name="more-horizontal" size={18} />
                    </button>
                  </>
                )}
              </div>
              {!batch && menu === item.bookId && (
                <div className="flex flex-wrap items-center justify-end gap-x-4">
                  {item.cloudDeleted ? (
                    <button className={linkClass} disabled={locked} onClick={() => toggle(true)}>
                      重新上传
                    </button>
                  ) : (
                    !item.deletePending && (
                      <button
                        type="button"
                        className={linkClass}
                        disabled={locked || !included || !canSyncBook}
                        onClick={() => {
                          setConfirm(null);
                          onSync(item);
                        }}
                      >
                        立即同步
                      </button>
                    )
                  )}
                  {!item.cloudDeleted &&
                    (item.remoteStored || item.cloudAvailable || item.deletePending) &&
                    clearButton(item.bookId)}
                </div>
              )}
            </article>
          );
        })}
      </div>
    </div>
  );
}

function ConflictDrawer({
  conflict,
  preview,
  isDark,
  action,
  resolve,
  onClose,
}: {
  conflict: SyncConflictItem;
  preview: ReturnType<typeof conflictPreview>;
  isDark: boolean;
  action: ReturnType<typeof useProfileAction>;
  resolve: (resolution: Resolution) => void;
  onClose: () => void;
}) {
  useBackHandler(true, onClose);
  const { title, label, local, remote, copyOnly } = preview;
  const diff = useMemo(() => wordDiff(local, remote), [local, remote]);
  return (
    <WarmDrawer
      open
      title={copyOnly ? "对照两个版本" : "选择要保留的版本"}
      onClose={onClose}
      maxHeightClass="max-h-[92dvh]"
    >
      <div className="profile-stack">
        <div>
          <h3 className="ps-display-title">{title}</h3>
          {title !== label && <p className="profile-hint">{label}</p>}
        </div>
        <Version local updatedAt={conflict.localUpdatedAt} runs={diff.local} isDark={isDark} />
        <Version
          local={false}
          updatedAt={conflict.remoteUpdatedAt}
          runs={diff.remote}
          isDark={isDark}
        />
        <p className="profile-hint">
          {local === remote ? "两版预览相同，其他内容可能有差异。" : "这里只显示部分内容。"}
          {copyOnly
            ? "这类记录不能直接覆盖，可将另一版摘要另存为笔记后再核对。"
            : "只选一版可能丢失另一版的笔记内容。"}
        </p>
        {action.status}
        <button
          type="button"
          className="profile-button ps-tap-44 min-h-12 w-full"
          disabled={action.busy}
          onClick={() => resolve("keep_both")}
        >
          {copyOnly ? "保留本机并另存另一版摘要" : "两版都保留"}
        </button>
        {!copyOnly && (
          <div className="grid grid-cols-2 gap-3">
            <button
              type="button"
              className="profile-button ps-tap-44 min-h-12 w-full"
              disabled={action.busy}
              onClick={() => resolve("keep_local")}
            >
              仅保留本机
            </button>
            <button
              type="button"
              className="profile-button ps-tap-44 min-h-12 w-full"
              disabled={action.busy}
              onClick={() => resolve("keep_remote")}
            >
              仅保留另一版
            </button>
          </div>
        )}
      </div>
    </WarmDrawer>
  );
}

function useAutoSync({ byos, autoSyncOnLaunch, onToggleAutoSync }: Props) {
  const preference = autoSyncOnLaunch ?? byos.autoSyncOnLaunch;
  const [local, setLocal] = useState(() => readAutoSyncOnLaunch(preference));
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  const checked = onToggleAutoSync ? (preference ?? local) : local;
  async function toggle(next: boolean) {
    setPending(true);
    setError(false);
    try {
      if (onToggleAutoSync) await onToggleAutoSync(next);
      if (!onToggleAutoSync || preference === undefined)
        localStorage.setItem(autoSyncKey, String(next));
      setLocal(next);
    } catch {
      setError(true);
    } finally {
      setPending(false);
    }
  }
  return { checked, pending, error, toggle };
}

function AutoSyncSetting({ auto }: { auto: ReturnType<typeof useAutoSync> }) {
  return (
    <>
      <ProfileSwitch
        label="打开应用自动同步"
        checked={auto.checked}
        disabled={auto.pending}
        onChange={(next) => void auto.toggle(next)}
      />
      {auto.error && (
        <p role="alert" className="profile-status" data-state="error">
          未能保存自动同步设置，请重试。
        </p>
      )}
    </>
  );
}

function Disclosure({ label, children }: { label: string; children: ReactNode }) {
  return (
    <details className="profile-disclosure group">
      <summary className="flex list-none items-center gap-2 [&::-webkit-details-marker]:hidden">
        <span className="inline-flex group-open:rotate-90 motion-safe:transition-transform">
          <Icon name="chevron-right" size={16} />
        </span>
        {label}
      </summary>
      {children}
    </details>
  );
}

type TestFeedback = { ok: boolean; message: string };

function CloudForm({
  preset,
  byos,
  onConfigureByos,
  onTestByosConnection,
  auto,
  action,
}: Pick<Props, "byos" | "onConfigureByos" | "onTestByosConnection"> & {
  preset: DirectPreset;
  auto: ReturnType<typeof useAutoSync>;
  action: ReturnType<typeof useProfileAction>;
}) {
  const [syncBooks, setSyncBooks] = useState(byos.connected ? byos.syncBookFiles : true);
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<TestFeedback | null>(null);
  const inFlight = useRef(false);
  const nut = preset === "jianguoyun";
  const s3 = preset === "s3";
  const busy = testing || action.busy;
  const fallback = s3
    ? "连接失败，请检查网络、服务地址、存储桶和访问权限"
    : "连接失败，请检查网络、服务器地址和账号信息";

  async function run(form: HTMLFormElement, mode: "save" | "test") {
    if (inFlight.current || !form.reportValidity()) return;
    action.clear();
    setResult(null);
    const input = readConnection(preset, new FormData(form));
    if (typeof input === "string") {
      setResult({ ok: false, message: input });
      return;
    }
    inFlight.current = true;
    const started = performance.now();
    try {
      if (mode === "test") {
        setTesting(true);
        const { ok, latencyMs, errorCode, message } = await (onTestByosConnection
          ? onTestByosConnection(input)
          : getClientPort().testByosConnection(input));
        const elapsed =
          typeof latencyMs === "number" && Number.isFinite(latencyMs) && latencyMs >= 0
            ? latencyMs
            : performance.now() - started;
        const advice =
          nut && errorCode === "auth_failed"
            ? "请使用坚果云应用密码，不能使用登录密码。"
            : nut && errorCode === "not_found"
              ? "请确认坚果云文件夹已创建，路径和大小写正确。"
              : cloudError({ errorCode, message }, fallback).message;
        setResult({ ok, message: `${ok ? "连接成功" : advice}（${Math.round(elapsed)} 毫秒）` });
      } else {
        const saved = await runCloudAction(
          action,
          "正在保存配置…",
          "云盘配置已保存",
          "保存失败，请核对连接信息后重试。",
          () =>
            onConfigureByos({
              ...input,
              syncBookFiles: syncBooks,
              ...(byos.autoSyncOnLaunch !== undefined && { autoSyncOnLaunch: auto.checked }),
            }),
        );
        if (saved) form.reset();
      }
    } catch (error) {
      const timing = mode === "test" ? `（${Math.round(performance.now() - started)} 毫秒）` : "";
      setResult({ ok: false, message: cloudError(error, fallback).message + timing });
    } finally {
      inFlight.current = false;
      setTesting(false);
    }
  }

  return (
    <form
      className="border-t border-[var(--border-hair)] pt-4"
      onSubmit={(event) => {
        event.preventDefault();
        void run(event.currentTarget, "save");
      }}
      onInput={() => {
        setResult(null);
        action.clear();
      }}
    >
      <fieldset className="profile-stack" disabled={busy}>
        {!nut && (
          <label className="profile-field">
            {s3 ? "服务地址" : "服务器地址"}
            <input
              type="url"
              name="endpoint"
              required
              placeholder={s3 ? "https://" : "OpenList、Nextcloud 或群晖地址"}
              autoComplete="off"
              spellCheck={false}
              autoCapitalize="none"
            />
          </label>
        )}
        {s3 && (
          <label className="profile-field">
            存储桶名称
            <input name="bucket" required autoCapitalize="none" spellCheck={false} />
          </label>
        )}
        <label className="profile-field">
          {nut ? "坚果云邮箱" : s3 ? "访问密钥编号" : "用户名"}
          <input
            name="account"
            type={nut ? "email" : "text"}
            required
            autoComplete="off"
            spellCheck={false}
            autoCapitalize="none"
          />
        </label>
        <label className="profile-field">
          {nut ? "应用密码" : s3 ? "访问密钥内容" : "密码"}
          <input
            name="secret"
            type="password"
            required
            autoComplete="off"
            aria-describedby={nut ? "profile-password-help" : undefined}
          />
        </label>
        {nut && (
          <p id="profile-password-help" className="profile-hint -mt-2">
            在坚果云网页版「账户信息 → 安全选项」生成应用密码
          </p>
        )}
        <Disclosure label="高级设置">
          <div className="profile-stack">
            {nut && (
              <label className="profile-field">
                坚果云文件夹路径
                <input
                  name="path"
                  defaultValue={new URL(defaultJianGuoYunUrl).pathname}
                  spellCheck={false}
                  autoCapitalize="none"
                />
              </label>
            )}
            {s3 && (
              <label className="profile-field">
                存储区域
                <input name="region" defaultValue="auto" spellCheck={false} autoCapitalize="none" />
              </label>
            )}
            <ProfileSwitch
              label="同步原书文件"
              hint="关闭后仍会同步阅读进度、笔记和书架分组"
              checked={syncBooks}
              onChange={setSyncBooks}
            />
            {(!byos.connected || canSync(byos)) && <AutoSyncSetting auto={auto} />}
          </div>
        </Disclosure>
        {result && (
          <p
            role={result.ok ? "status" : "alert"}
            className="profile-status"
            data-state={result.ok ? "success" : "error"}
          >
            {result.ok && <Icon name="check" size={14} />}
            {result.message}
          </p>
        )}
        {action.status}
        <div className="profile-form-actions">
          <button
            type="button"
            className="profile-button"
            disabled={busy}
            aria-busy={testing}
            onClick={(event) => {
              const form = event.currentTarget.form;
              if (form) void run(form, "test");
            }}
          >
            {testing ? <ProgressLabel>正在测试…</ProgressLabel> : "测试连接"}
          </button>
          <button
            type="submit"
            className="profile-button ps-tap-44 min-h-12 w-full"
            disabled={busy || auto.pending}
          >
            {action.busy ? "正在保存…" : "保存配置"}
          </button>
        </div>
      </fieldset>
    </form>
  );
}

type GoogleDriveOAuthDetail = {
  readonly url?: unknown;
  readonly provider?: unknown;
  readonly code?: unknown;
  readonly nonce?: unknown;
  readonly error?: unknown;
};

const expired = classifyGoogleDriveError("expired");
const initialSyncFailed = "已连接，但同步失败。请重试。";

// Only the browser wait belongs to this drawer. App owns the exchange and
// initial sync, so closing the drawer after handoff cannot cancel either.
export type DriveExchange = {
  phase: "exchanging" | "complete" | "failed";
  previous: ByosStatus;
  error?: string;
  failureKind?: GoogleDriveFailure["kind"];
  syncFailure?: ByosFailure;
};
type DriveAttempt = {
  phase: "starting" | "awaiting-browser";
  nonce?: string;
  cleanup?: () => void;
  submitManual?: (rawUrl: string) => boolean;
  cancel: (nonce: string) => void;
};

function useDriveAuth(props: Props, provider: DriveProvider, onExchange: () => void) {
  const {
    byos,
    driveExchange,
    setDriveExchange,
    onStartGoogleDriveAuth,
    onCancelGoogleDriveAuth,
    onFinishGoogleDriveAuth,
    onTakePendingOAuthUrl,
  } = props;
  const native = isTauriRuntime();
  const attemptId = useRef(0);
  const activeAttempt = useRef<DriveAttempt | null>(null);
  const [pending, setPending] = useState<DriveAttempt["phase"] | null>(null);
  const [error, setError] = useState<GoogleDriveFailure | null>(null);
  const connected =
    byos.connected && byos.provider === provider && byos !== driveExchange?.previous;
  const exchangeError = !connected ? driveExchange?.error : undefined;
  const effectiveError = error?.message ?? exchangeError;
  const failureKind =
    error?.kind ??
    (exchangeError
      ? (driveExchange?.failureKind ?? classifyGoogleDriveError(exchangeError).kind)
      : undefined);
  const exchanging = driveExchange?.phase === "exchanging";
  const initialSync = exchanging && connected && !byos.conflicts.length;
  const failedSync = connected && !byos.conflicts.length && driveExchange?.phase === "failed";
  const phase =
    pending ??
    (effectiveError || failedSync
      ? "failed"
      : initialSync
        ? "syncing-initial"
        : driveExchange?.phase);
  const enabled =
    native && !!onStartGoogleDriveAuth && !!onCancelGoogleDriveAuth && !!onFinishGoogleDriveAuth;

  // Invalidate synchronously, including when start has not returned a nonce yet.
  const retire = useCallback((cancel: boolean) => {
    attemptId.current++;
    const attempt = activeAttempt.current;
    activeAttempt.current = null;
    attempt?.cleanup?.();
    if (cancel && attempt?.nonce) attempt.cancel(attempt.nonce);
  }, []);
  useEffect(() => () => retire(true), [retire]);

  function cancel() {
    retire(true);
    setPending(null);
    setError(null);
  }

  async function startAuth(
    syncBookFiles: boolean,
    autoSyncOnLaunch: boolean,
    customClientId?: string,
  ) {
    if (!enabled || exchanging || props.action.busy) return;
    if (activeAttempt.current && activeAttempt.current.phase !== "awaiting-browser") return;
    cancel();
    setDriveExchange(null);
    props.action.clear();
    const id = attemptId.current;
    const attempt: DriveAttempt = {
      phase: "starting",
      cancel: (nonce) => void onCancelGoogleDriveAuth(nonce, provider).catch(() => {}),
    };
    activeAttempt.current = attempt;
    setPending("starting");
    function fail(failure: GoogleDriveFailure) {
      if (id !== attemptId.current) return;
      retire(true);
      setPending(null);
      setError(failure);
    }

    try {
      // The native start command launches the browser exactly once.
      const cleanClientId = customClientId?.trim() || undefined;
      const { started, nonce, expiresAtMs } = await onStartGoogleDriveAuth(
        provider,
        cleanClientId ? { customClientId: cleanClientId } : undefined,
      );
      if (id !== attemptId.current) {
        if (nonce) attempt.cancel(nonce);
        return;
      }
      if (nonce) attempt.nonce = nonce;
      if (!started || !nonce || !Number.isFinite(expiresAtMs)) {
        fail({ kind: "unknown", message: "未能开始云盘授权，请重试。" });
        return;
      }
      function hasExpired() {
        if (Date.now() < expiresAtMs) return false;
        fail(expired);
        return true;
      }
      if (hasExpired()) return;
      attempt.phase = "awaiting-browser";
      setPending("awaiting-browser");
      const consume = async (detail: GoogleDriveOAuthDetail | string | null) => {
        if (id !== attemptId.current || attempt.phase !== "awaiting-browser" || hasExpired())
          return;
        if (typeof detail === "object" && detail) {
          if (detail.provider != null && detail.provider !== provider) return;
          if (detail.nonce != null && detail.nonce !== nonce) return;
        }
        const url = typeof detail === "string" ? detail : detail?.url;
        const fields = typeof url === "string" ? driveCallback(url, provider) : null;
        if (fields?.nonce !== nonce) return;
        if (fields.error) {
          fail(driveFailure(fields.error, provider));
          return;
        }
        if (typeof fields.code !== "string" || !fields.code) return;
        // The live event and the pending callback may contain the same result.
        // Retire both callback sources before handing off. The native deadline
        // covers authorization only, not a potentially long-running first sync.
        retire(false);
        setPending(null);
        onExchange();
        setDriveExchange({ phase: "exchanging", previous: byos });
        try {
          await onFinishGoogleDriveAuth(
            {
              code: fields.code,
              nonce,
              syncBookFiles,
              autoSyncOnLaunch,
            },
            provider,
          );
          setDriveExchange({ phase: "complete", previous: byos });
        } catch (reason) {
          const failure = driveFailure(reason, provider);
          setDriveExchange({
            phase: "failed",
            previous: byos,
            error: failure.message,
            failureKind: failure.kind,
            syncFailure: cloudError(reason, initialSyncFailed),
          });
        }
      };
      let polling = false;
      const takePending = async () => {
        if (id !== attemptId.current || attempt.phase !== "awaiting-browser" || hasExpired())
          return;
        if (polling || !onTakePendingOAuthUrl) return;
        polling = true;
        try {
          await consume(await onTakePendingOAuthUrl(provider));
        } catch (reason) {
          if (attempt.phase === "awaiting-browser") fail(driveFailure(reason, provider));
        } finally {
          polling = false;
        }
      };
      const onCallback = (event: Event) => {
        void consume((event as CustomEvent<GoogleDriveOAuthDetail | string>).detail);
      };
      const onVisible = () => {
        if (document.visibilityState === "visible") void takePending();
      };
      const timeout = window.setTimeout(() => {
        if (attempt.phase === "awaiting-browser") fail(expired);
      }, expiresAtMs - Date.now());
      window.addEventListener("ps-oauth-callback", onCallback);
      window.addEventListener("focus", takePending);
      document.addEventListener("visibilitychange", onVisible);
      attempt.submitManual = (rawUrl: string) => {
        const parsed = driveCallback(rawUrl, provider);
        if (!parsed || parsed.nonce !== nonce) return false;
        void consume(rawUrl.trim());
        return true;
      };
      attempt.cleanup = () => {
        window.clearTimeout(timeout);
        window.removeEventListener("ps-oauth-callback", onCallback);
        window.removeEventListener("focus", takePending);
        document.removeEventListener("visibilitychange", onVisible);
      };
      void takePending();
    } catch (reason) {
      fail(driveFailure(reason, provider));
    }
  }

  function submitManualCallback(rawUrl: string): boolean {
    const attempt = activeAttempt.current;
    if (!attempt || attempt.phase !== "awaiting-browser" || !attempt.submitManual) return false;
    return attempt.submitManual(rawUrl);
  }

  return {
    phase,
    error: effectiveError,
    exchanging,
    pending: !!pending,
    failedSync,
    startAuth,
    submitManualCallback,
    cancel,
    enabled,
    unavailable: failureKind === "configuration",
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function DriveConnectPanel({
  provider,
  byos,
  auto,
  actionBusy,
  auth,
  onCancel,
}: Pick<Props, "byos"> & {
  auto: ReturnType<typeof useAutoSync>;
  actionBusy: boolean;
  provider: DriveProvider;
  auth: ReturnType<typeof useDriveAuth>;
  onCancel: () => void;
}) {
  const [syncBooks, setSyncBooks] = useState(byos.connected ? byos.syncBookFiles : true);
  const [manualUrl, setManualUrl] = useState("");
  const [manualError, setManualError] = useState("");
  const [customClientId, setCustomClientId] = useState("");
  const busy = actionBusy || auto.pending || auth.exchanging || auth.pending;
  const waiting = auth.phase === "awaiting-browser";
  const customValid = UUID_RE.test(customClientId.trim());

  function handleManualSubmit() {
    setManualError("");
    const trimmed = manualUrl.trim();
    if (!trimmed) {
      setManualError("请粘贴浏览器页面显示的完整返回链接。");
      return;
    }
    if (!auth.submitManualCallback(trimmed)) {
      setManualError("链接无效或与本次授权不匹配，请核对后重新粘贴。");
      return;
    }
    setManualUrl("");
  }

  return (
    <section className="profile-stack border-t border-[var(--border-hair)] pt-4">
      <p>
        连接后会立即同步进度、划线和笔记。
        {provider === "onedrive"
          ? "PowlShaw 仅访问 OneDrive 中的应用文件夹。"
          : "PowlShaw 只能访问它在 Google Drive 中创建的文件。"}
      </p>
      <div className="profile-stack">
        <ProfileSwitch
          label="同步原书文件"
          checked={syncBooks}
          disabled={busy}
          onChange={setSyncBooks}
        />
        <ProfileSwitch
          label="打开应用自动同步"
          checked={auto.checked}
          disabled={busy}
          onChange={(next) => void auto.toggle(next)}
        />
        {auto.error && (
          <p role="alert" className="profile-status" data-state="error">
            未能保存自动同步设置，请重试。
          </p>
        )}
        {waiting && (
          <>
            <p role="status">
              请在浏览器中选择{provider === "onedrive" ? " Microsoft " : " Google "}
              账号并确认授权，然后返回 PowlShaw。
            </p>
            {provider === "gdrive" && <p className="profile-hint">{googleDriveTestingGuidance}</p>}
            <Disclosure label="浏览器未自动返回？粘贴返回链接完成连接">
              <div className="profile-stack pt-2">
                <p className="profile-hint m-0">
                  如果在手机浏览器或桌面浏览器中未能自动跳回应用，可复制授权完成页上的返回链接粘贴到此处。
                </p>
                <div className="flex flex-wrap items-end gap-2">
                  <label className="profile-field min-w-0 flex-[1_1_13rem]">
                    授权返回链接
                    <input
                      type="url"
                      className="box-border min-h-[44px] w-full text-[16px]"
                      placeholder="粘贴授权完成页显示的完整返回链接"
                      autoComplete="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      value={manualUrl}
                      onChange={(e) => {
                        setManualUrl(e.currentTarget.value);
                        setManualError("");
                      }}
                    />
                  </label>
                  <button
                    type="button"
                    className="profile-button min-h-[44px] min-w-[44px]"
                    onClick={handleManualSubmit}
                  >
                    完成连接
                  </button>
                </div>
                {manualError && (
                  <p role="alert" className="profile-status m-0" data-state="error">
                    {manualError}
                  </p>
                )}
              </div>
            </Disclosure>
          </>
        )}
        {!auth.unavailable && (
          <button
            type="button"
            className="profile-button ps-tap-44 mt-2 min-h-12 w-full"
            data-tone="accent"
            disabled={busy && !waiting}
            onClick={() => void auth.startAuth(syncBooks, auto.checked)}
          >
            {auth.phase === "starting" ? (
              <ProgressLabel>正在打开浏览器…</ProgressLabel>
            ) : waiting || auth.error || byos.provider === provider ? (
              "重新授权"
            ) : provider === "onedrive" ? (
              "连接 OneDrive"
            ) : (
              "一键连接 Google Drive"
            )}
          </button>
        )}
        {provider === "onedrive" && (
          <Disclosure
            label={
              auth.unavailable
                ? "使用自定义 Microsoft 应用编号连接 OneDrive"
                : "使用自定义 Microsoft 应用编号（可选）"
            }
          >
            <div className="profile-stack pt-2">
              <p className="profile-hint m-0">
                支持填入你在 Microsoft Entra 注册的公开客户端应用编号（UUID），直连 Microsoft
                授权，无需依赖服务端默认配置。
              </p>
              <label className="profile-field">
                Microsoft 应用编号（Client ID）
                <input
                  type="text"
                  className="box-border min-h-[44px] w-full text-[16px]"
                  placeholder="例如 11111111-2222-3333-4444-555555555555"
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  disabled={busy && !waiting}
                  value={customClientId}
                  onChange={(e) => setCustomClientId(e.currentTarget.value)}
                />
              </label>
              <button
                type="button"
                className="profile-button ps-tap-44 min-h-12 w-full"
                disabled={(busy && !waiting) || !customValid}
                onClick={() => void auth.startAuth(syncBooks, auto.checked, customClientId.trim())}
              >
                使用此应用编号连接 OneDrive
              </button>
            </div>
          </Disclosure>
        )}
        {auth.pending && (
          <button type="button" className="profile-link min-h-[44px]" onClick={onCancel}>
            取消授权
          </button>
        )}
      </div>
    </section>
  );
}

function attemptRows(result: unknown): readonly unknown[] {
  if (Array.isArray(result)) return result;
  const page = result as { attempts?: unknown; entries?: unknown; records?: unknown } | null;
  const rows = page?.attempts ?? page?.entries ?? page?.records;
  if (!Array.isArray(rows)) throw new Error();
  return rows;
}

function useCloudRecords(port: CloudPort, tab: SyncTab, destination: string | null) {
  const [entries, setEntries] = useState<readonly ByosSyncHistoryEntry[] | null>(null);
  const [attempts, setAttempts] = useState<readonly unknown[]>([]);
  const [loading, setLoading] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const [attemptError, setAttemptError] = useState("");
  const [audit, setAudit] = useState<ByosCloudAudit | null>(null);
  const [operation, setOperation] = useState<"audit" | "prune" | null>(null);
  const [error, setError] = useState("");
  const request = useRef(0);
  const working = useRef(false);
  const active = useRef(destination);
  const listAttempts = port.listByosAttempts ?? port.listByosSyncAttempts;

  const refresh = useCallback(
    async (replaceAudit = false) => {
      if (!destination || active.current !== destination) return;
      const id = ++request.current;
      setLoading(true);
      setHistoryError("");
      setAttemptError("");
      async function readHistory() {
        try {
          const result = await port.listByosHistory?.();
          if (id !== request.current) return;
          if (!result && listAttempts && !port.listByosHistory) {
            setEntries([]);
            return;
          }
          if (!result || !Array.isArray(result.entries)) throw new Error();
          setEntries(result.entries);
          if (!listAttempts && "attempts" in result && Array.isArray(result.attempts)) {
            setAttempts(result.attempts);
          }
          // A history snapshot can predate an audit started while it was loading.
          setAudit((current) => {
            if (!current) return result.lastAudit;
            if (!replaceAudit || !result.lastAudit) return current;
            const latest = result.lastAudit;
            return current.auditedAt && latest.auditedAt && current.auditedAt > latest.auditedAt
              ? current
              : latest;
          });
        } catch (error) {
          if (id === request.current) {
            setHistoryError(cloudError(error, "未能读取同步记录，请刷新重试。").message);
          }
        }
      }
      async function readAttempts() {
        if (!listAttempts) return;
        try {
          const rows = attemptRows(await listAttempts.call(port));
          if (id === request.current) setAttempts(rows);
        } catch (error) {
          if (id === request.current) {
            setAttemptError(cloudError(error, "未能读取同步尝试，请刷新重试。").message);
          }
        }
      }
      await Promise.all([readHistory(), readAttempts()]);
      if (id === request.current) setLoading(false);
    },
    [destination, listAttempts, port],
  );

  useEffect(() => {
    active.current = destination;
    setEntries(null);
    setAttempts([]);
    setAudit(null);
    setError("");
    setHistoryError("");
    setAttemptError("");
    setLoading(false);
    return () => {
      active.current = null;
      request.current++;
    };
  }, [destination]);

  useEffect(() => {
    if (tab === "overview" || tab === "storage" || tab === "history") void refresh(true);
  }, [tab, refresh]);

  async function manageSpace(kind: "audit" | "prune") {
    if (working.current) return;
    working.current = true;
    setOperation(kind);
    setError("");
    try {
      const next =
        kind === "audit" ? await port.auditByosCloud?.() : (await port.pruneByosOrphans?.())?.audit;
      if (!next) throw new Error();
      setAudit(next);
    } catch (error) {
      setError(
        cloudError(
          error,
          kind === "audit" ? "未能检查云端空间，请重试。" : "清理未完成，请重新检查云端空间。",
        ).message,
      );
    } finally {
      working.current = false;
      setOperation(null);
      if (kind === "prune") void refresh();
    }
  }

  async function clear(clearAudit: boolean) {
    const id = ++request.current;
    setLoading(true);
    try {
      const result = await port.clearByosHistory({ clearHistory: !clearAudit, clearAudit });
      if (id !== request.current) return;
      setEntries(result.entries);
      setAudit(result.lastAudit);
      setHistoryError("");
      setAttemptError("");
      setError("");
      if (!clearAudit) {
        setAttempts([]);
        await refresh();
      }
    } finally {
      if (id === request.current) setLoading(false);
    }
  }
  return {
    entries,
    attempts,
    loading,
    historyError: [historyError, attemptError].filter(Boolean).join(" "),
    refresh,
    audit,
    operation,
    error,
    manageSpace,
    clear,
  };
}

function useSyncInventory(enabled: boolean, byos: Props["byos"], list: Props["onListByosContent"]) {
  const [inventory, setInventory] = useState<ByosContentInventory | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const request = useRef(0);

  const replace = useCallback((next: ByosContentInventory) => {
    request.current++;
    setInventory(next);
    setError("");
    setLoading(false);
  }, []);

  const refresh = useCallback(async () => {
    const id = ++request.current;
    setLoading(true);
    setError("");
    try {
      const next = await (list ? list() : getClientPort().listByosContent());
      if (id === request.current) replace(next);
    } catch (error) {
      if (id === request.current) {
        setInventory(null);
        setError(cloudError(error, "未能读取同步清单，请刷新重试。").message);
        setLoading(false);
      }
    }
  }, [list, replace]);

  useEffect(() => {
    if (enabled) void refresh();
    else setInventory(null);
    return () => {
      request.current++;
    };
  }, [enabled, byos.provider, byos.endpointLabel, byos.lastSyncAt, byos.syncBookFiles, refresh]);

  return { inventory, loading, error, refresh, replace };
}

function pendingForDestination(
  status: ByosStatus & {
    destinationPendingOps?: number;
    pendingOpsForDestination?: number;
    destination?: { pendingOps?: number };
    destinationId?: string;
    pendingOpsByDestination?: Record<string, number>;
  },
) {
  const byId = status.destinationId ? status.pendingOpsByDestination?.[status.destinationId] : null;
  return (
    syncCount(status.destinationPendingOps) ??
    syncCount(status.pendingOpsForDestination) ??
    syncCount(status.destination?.pendingOps) ??
    syncCount(byId) ??
    syncCount(status.pendingOps) ??
    0
  );
}

function recoveryFor(failure: ByosFailure) {
  const action = failure.action ?? "";
  const code = failure.code ?? "";
  if (/reconnect|reauthorize|re_auth|sign_in/.test(action)) return "reconnect";
  if (/check_folder|choose_root|select_folder|check_root/.test(action)) return "folder";
  if (/repair_index|repair_sync_index|rebuild_index/.test(action)) return "repair";
  if (/^auth_|refresh_unavailable|scope_insufficient/.test(code)) return "reconnect";
  if (/^root_/.test(code)) return "folder";
  if (/^journal_/.test(code)) return "repair";
  if (code === "quota_exceeded" || action === "free_space") return "storage";
  if (
    ["original_integrity_failure", "original_integrity", "original_manifest_invalid"].includes(
      code,
    ) ||
    action === "check_original"
  )
    return "books";
  if (code === "typography_invalid") return "settings";
  if (failure.httpStatus === 401 || failure.httpStatus === 403) return "reconnect";
  return failure.retryable === false || action === "view_details" ? "details" : "retry";
}

function SyncRecovery({
  failure,
  busy,
  retry,
  reconnect,
  repair,
  navigate,
}: {
  failure: ByosFailure;
  busy: boolean;
  retry: () => void;
  reconnect: () => void;
  repair: (() => void) | undefined;
  navigate: (tab: SyncTab) => void;
}) {
  const recovery = recoveryFor(failure);
  return (
    <div className="flex flex-wrap items-center gap-2">
      {(recovery === "reconnect" || recovery === "folder") && (
        <button type="button" className="profile-button" disabled={busy} onClick={reconnect}>
          {recovery === "folder" ? "检查文件夹" : "重新连接"}
        </button>
      )}
      {recovery === "repair" &&
        (repair ? (
          <button type="button" className="profile-button" disabled={busy} onClick={repair}>
            修复同步索引
          </button>
        ) : (
          <p className="profile-hint">
            当前客户端无法手动修复索引。请先导出本机备份，检查云盘目录和权限后重试。请勿删除本机数据。
          </p>
        ))}
      {(recovery === "storage" || recovery === "books" || recovery === "settings") && (
        <button type="button" className="profile-button" onClick={() => navigate(recovery)}>
          {recovery === "storage"
            ? "查看云端空间"
            : recovery === "books"
              ? "检查原书"
              : "查看同步设置"}
        </button>
      )}
      {(recovery === "retry" || failure.retryable === true) && (
        <button type="button" disabled={busy} className="profile-button" onClick={retry}>
          重试
        </button>
      )}
      <button type="button" className="profile-button" onClick={() => navigate("history")}>
        查看详情
      </button>
      {failure.httpStatus && <span className="profile-hint">HTTP {failure.httpStatus}</span>}
    </div>
  );
}

export function ByosSyncSheet(props: Props) {
  const {
    action,
    setSyncing,
    onConfigureByos,
    onTriggerByosSync,
    onDisconnectByos,
    onResolveConflict,
    onClose,
    isDark,
  } = props;
  const port: CloudPort = getClientPort();
  const network = useNetworkPrefs(port);
  // Some hosts publish the new status later, or only handle full syncs.
  const [updated, setUpdated] = useState<{ source: Props["byos"]; status: ByosStatus } | null>(
    null,
  );
  const byos = updated?.source === props.byos ? updated.status : props.byos;
  function publish(status: ByosStatus) {
    setUpdated({ source: props.byos, status });
    props.onByosStatusSync?.(status);
  }

  const [selectedPreset, setPreset] = useState<CloudPreset>(() => currentPreset(byos));
  const [selected, setSelected] = useState<string | null>(null);
  const [configuring, setConfiguring] = useState(false);
  const [checkingFolder, setCheckingFolder] = useState(false);
  const [disconnect, setDisconnect] = useState(false);
  const [tab, setTab] = useState<SyncTab>(props.cloudSyncSection ?? "overview");
  useEffect(() => {
    setTab(props.cloudSyncSection ?? "overview");
  }, [props.cloudSyncSection, props.openCloudSyncNonce]);
  const [bookView, setBookView] = useState<BookView>({ query: "", filter: "all" });
  const syncProgress = props.externalByosProgress ?? null;
  const syncing = props.syncing || !!syncProgress;
  const cancellation = useRef<{ cancelled: boolean } | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState("");
  const auto = useAutoSync({ ...props, byos });
  const conflicts = (Array.isArray(byos.conflicts) ? byos.conflicts : []).filter(
    (item): item is SyncConflictItem => Boolean(item && typeof item === "object"),
  );
  const conflict = conflicts.find((item) => item.id === selected);
  const preview = conflict && conflictPreview(conflict);
  const hasConflicts = conflicts.length > 0;
  const available = canSync(byos);
  const lastSyncAt = normalizeSyncTime(byos.lastSyncAt);
  const omittedBooks = byos.omittedBooks ?? [];
  const omitted = Math.max(syncCount(byos.omittedBookFiles) ?? 0, omittedBooks.length);
  const provider = selectedPreset === "onedrive" ? "onedrive" : "gdrive";
  const driveName = provider === "onedrive" ? "OneDrive" : "Google Drive";
  const auth = useDriveAuth(props, provider, () => {
    setConfiguring(false);
    setTab("overview");
  });
  const showForm =
    !auth.exchanging &&
    !hasConflicts &&
    (!byos.connected || configuring || auth.pending || !!auth.error);
  const connected = byos.connected && !showForm && !disconnect && !hasConflicts && !auth.exchanging;
  const ready = connected && available && byos.available !== false && isTauriRuntime();
  const content = useSyncInventory(ready, byos, props.onListByosContent);
  const destination =
    available &&
    byos.available !== false &&
    isTauriRuntime() &&
    !showForm &&
    !disconnect &&
    !auth.exchanging
      ? JSON.stringify([
          byos.provider,
          byos.endpointLabel,
          "destinationId" in byos ? byos.destinationId : null,
        ])
      : null;
  const records = useCloudRecords(port, tab, destination);
  const [localFailure, setLocalFailure] = useState<{
    failure: ByosFailure;
    startedAt: string;
    finishedAt: string;
    book?: ByosBookSyncItem;
  } | null>(null);
  useEffect(() => setLocalFailure(null), [destination]);
  const history = useMemo(
    () => mergeSyncHistory(records.entries ?? [], records.attempts),
    [records.entries, records.attempts],
  );
  const latest = history[0];
  const lastFailed = history.find((entry) => entry.failure);
  // Native timestamps can be a few milliseconds later than the button press.
  // Keep the book-specific retry target until a subsequent attempt supersedes it.
  const live =
    localFailure && (!latest?.time || latest.time <= localFailure.finishedAt) ? localFailure : null;
  const recorded =
    live &&
    latest?.failure &&
    ((live.failure.attemptId && live.failure.attemptId === latest.failure.attemptId) ||
      (latest.time && latest.time >= live.startedAt));
  const attemptTime = live?.startedAt ?? latest?.time;
  const attempts =
    live && !recorded
      ? [
          ...records.attempts,
          {
            ...live.failure,
            startedAt: live.startedAt,
            outcome: "error",
            trigger: live.book ? "book" : "manual",
          },
        ]
      : records.attempts;
  const outdated = latest?.ended && lastSyncAt && latest.ended < lastSyncAt;
  const failure =
    live?.failure ??
    (auth.failedSync ? props.driveExchange?.syncFailure : null) ??
    (outdated ? null : latest?.failure);
  const lastStage = syncStageLabel(failure?.phase) || lastFailed?.phase;
  const pending = pendingForDestination(byos);
  const { inventory } = content;
  const [extensionRead, setExtensionRead] = useState<{
    target: string | null;
    view: ByosExtensionPolicy | null;
  } | null>(null);
  const extensionView = extensionRead?.target === destination ? extensionRead?.view : null;
  const extensionRequest = useRef(0);
  useEffect(() => {
    const request = ++extensionRequest.current;
    if (!ready || tab !== "settings") {
      setExtensionRead(null);
      return;
    }
    if (!syncing && port.getByosExtensionPolicy) {
      void port.getByosExtensionPolicy().then(
        (view) => {
          if (request === extensionRequest.current) setExtensionRead({ target: destination, view });
        },
        () => {
          if (request === extensionRequest.current) setExtensionRead(null);
        },
      );
    }
    return () => {
      extensionRequest.current++;
    };
  }, [destination, inventory, port, ready, syncing, tab]);
  const keyPolicy = extensionView ?? inventory?.policy?.extensions ?? byos.syncPolicy?.extensions;
  const policy: SyncPolicy = {
    ...DEFAULT_SYNC_POLICY,
    syncBookFiles: byos.syncBookFiles,
    ...byos.syncPolicy,
    ...extensionFlags(byos.syncPolicy?.extensions),
    ...inventory?.policy,
    ...extensionFlags(inventory?.policy?.extensions),
    ...extensionFlags(extensionView ?? undefined),
    ...(typeof keyPolicy?.encryptedTranslationKeys === "boolean"
      ? { encryptedTranslationKeys: keyPolicy.encryptedTranslationKeys }
      : {}),
    ...(typeof keyPolicy?.translationKeysUnlocked === "boolean"
      ? { translationKeysUnlocked: keyPolicy.translationKeysUnlocked }
      : {}),
  };
  const attentionCount = useMemo(
    () => inventory?.books.filter((item) => bookFilter(item) === "attention").length ?? 0,
    [inventory],
  );

  const busy = action.busy || syncing || records.operation !== null || network.saving;
  const bookBusy = busy || content.loading || !!content.error;

  // The original drawer's completion handlers cannot update this drawer's lists.
  const wasRunning = useRef(syncing);
  const { refresh: refreshInventory } = content;
  const { refresh: refreshHistory } = records;
  useEffect(() => {
    if (wasRunning.current && !syncing) {
      setLocalFailure(null);
      if (ready) void refreshInventory();
      void refreshHistory(true);
    }
    wasRunning.current = syncing;
  }, [syncing, ready, refreshInventory, refreshHistory]);

  function finishLocalWork() {
    // Work started here already updates its own inventory or audit.
    wasRunning.current = false;
  }

  async function manageSpace(kind: "audit" | "prune") {
    if (busy) return;
    try {
      await records.manageSpace(kind);
    } finally {
      finishLocalWork();
    }
  }

  async function cancelSync() {
    if (!syncProgress?.cancellable || cancellation.current) return;
    const attempt = { cancelled: false };
    cancellation.current = attempt;
    setCancelling(true);
    setCancelError("");
    try {
      const result = props.onCancelByosSync
        ? await props.onCancelByosSync()
        : await port.cancelByosSync(syncProgress.jobId);
      if (attempt !== cancellation.current) return;
      // App returns no reply when the job has already left the progress card.
      attempt.cancelled = result?.cancelled ?? false;
      if (!attempt.cancelled) {
        cancellation.current = null;
        setCancelling(false);
        if (result?.state === "committing") setCancelError("正在完成最后提交…");
      }
    } catch (error) {
      if (attempt !== cancellation.current) return;
      cancellation.current = null;
      setCancelling(false);
      if (!isSyncCancelled(error)) setCancelError("未能取消同步，请重试。");
    }
  }

  useEffect(() => {
    if (syncProgress?.jobId || !props.syncing) cancellation.current = null;
    setCancelling(false);
    setCancelError("");
  }, [syncProgress?.jobId, props.syncing]);

  const preset = selectedPreset;
  const targetName = presets.find(([key]) => key === preset)?.[1];
  const presetOptions = presets;
  const renderPresetButton = ([key, label, hint]: (typeof presets)[number]) => (
    <button
      key={key}
      type="button"
      aria-pressed={preset === key}
      style={preset === key ? undefined : { borderColor: "var(--border-control)" }}
      disabled={action.busy || auth.exchanging}
      onClick={() => {
        if (key === selectedPreset) return;
        props.setDriveExchange(null);
        guardedClose();
        action.clear();
        if (byos.connected) setConfiguring(true);
        setPreset(key);
      }}
    >
      <span>{label}</span>
      <span className="profile-hint">
        {hint}
        {byos.connected && key === currentPreset(byos) && " · 已连接"}
        {preset === key && <Icon name="check" size={14} />}
      </span>
    </button>
  );

  function guardedClose(next?: () => void) {
    if (!auth.exchanging) auth.cancel();
    next?.();
  }
  useBackHandler(!conflict, () => guardedClose(onClose));

  function repairIndex() {
    if (!ready || busy || !port.repairByosSyncIndex) return;
    void runCloudAction(
      action,
      "正在修复同步索引…",
      "已修复同步索引，请重新同步。",
      "未能修复同步索引，请稍后重试。",
      async () => {
        const status = await port.repairByosSyncIndex?.();
        if (status) publish(status);
        setLocalFailure(null);
        void records.refresh(true);
        void content.refresh();
      },
    );
  }

  async function sync(item?: ByosBookSyncItem) {
    if (!ready || busy || (item && (!port.syncByosBook || bookBusy))) return;
    let wasCancelled = false;
    const time = new Date().toISOString();
    setLocalFailure(null);
    props.setDriveExchange(null);
    await runCloudAction(
      action,
      "正在同步…",
      (latest: ByosStatus | void) => {
        if (wasCancelled) return { state: "neutral", message: "已取消同步。" };
        if (!latest) return { state: "neutral", message: "请在同步记录中确认本次结果。" };
        if (latest.conflicts.length) {
          return { state: "neutral", message: "请核对两个版本，再继续同步。" };
        }
        if (latest.omittedBookFiles) {
          return {
            state: "neutral",
            message: `有 ${latest.omittedBookFiles} 份原书文件未同步，请在「原书管理」查看。`,
          };
        }
        return { state: "success", message: item ? "这本书已同步。" : "已与云盘同步。" };
      },
      "同步失败，请检查网络和云盘配置后重试。",
      async () => {
        setSyncing(true);
        try {
          if (item) {
            const result = await port.syncByosBook?.(item.bookId);
            if (!result) throw new Error();
            content.replace(result.inventory);
            publish(result.status);
            return result.status;
          }
          const status = await onTriggerByosSync();
          if (status) publish(status);
          return status;
        } catch (error) {
          wasCancelled = isSyncCancelled(error);
          if (!wasCancelled && !cancellation.current?.cancelled) throw error;
        } finally {
          wasCancelled ||= cancellation.current?.cancelled ?? false;
          cancellation.current = null;
          setCancelling(false);
          setCancelError("");
          setSyncing(false);
          finishLocalWork();
          if (!item || wasCancelled) void content.refresh();
          void records.refresh(true);
        }
      },
      (failure) =>
        setLocalFailure({
          failure,
          startedAt: time,
          finishedAt: new Date().toISOString(),
          ...(item && { book: item }),
        }),
    );
  }

  function updatePolicy(patch: PolicyPatch) {
    if (!ready || bookBusy || !inventory) return;
    // Only send the changed key. An old core never receives an extension default.
    const extension = extensionGroups.some(({ options }) =>
      options.some(([key]) => Object.hasOwn(patch, key)),
    );
    void runCloudAction(
      action,
      "正在保存…",
      "已保存同步设置。",
      "未能保存同步设置，请重试。",
      async () => {
        try {
          const status =
            extension && port.updateByosExtensionPolicy
              ? await port.updateByosExtensionPolicy(patch)
              : props.onUpdateByosPolicy
                ? await props.onUpdateByosPolicy(patch)
                : await port.updateByosPolicy(patch);
          if (status) publish(status);
        } finally {
          await content.refresh();
        }
      },
    );
  }

  function changeEncryption(change: EncryptionChange) {
    // This is the only route for a passphrase. Never forward an IPC rejection
    // from this operation into the shared feedback or history.
    return action.run(
      "正在保存加密设置…",
      change.enabled ? "已更新加密设置。" : "已停止密钥加密同步。",
      "未能保存加密设置，请检查口令或更新客户端后重试。",
      async () => {
        if (!ready || bookBusy || !port.setByosTranslationKeySync) throw new Error();
        const request = extensionRequest.current;
        let status: ByosStatus | void;
        try {
          status = await port.setByosTranslationKeySync(change);
        } catch {
          throw new Error("translation_key_sync_failed");
        }
        if (request !== extensionRequest.current) return;
        // Invalidate any pre-mutation read. Do not refetch inventory or retry
        // a credential operation. Older hosts cannot attest to unlock status.
        extensionRequest.current++;
        const view = (status ? status.translationKeyPolicy : undefined) ?? {
          ...extensionView,
          encryptedTranslationKeys: change.enabled,
          translationKeysUnlocked: false,
        };
        setExtensionRead({ target: destination, view });
        if (status) publish(status);
      },
    );
  }

  // Serialize row writes so a late inventory cannot undo a later row's change.
  const rowWrites = useRef(Promise.resolve());
  function toggleBook(item: ByosBookSyncItem, include: boolean) {
    const task = rowWrites.current.then(async () => {
      if (item.cloudDeleted && include) {
        const patch = { restoreBookId: item.bookId, syncBookFiles: true };
        const status = props.onUpdateByosPolicy
          ? await props.onUpdateByosPolicy(patch)
          : await port.updateByosPolicy(patch);
        if (!status) throw new Error();
        publish(status);
        try {
          const result = await port.syncByosBook?.(item.bookId);
          if (!result) throw new Error();
          content.replace(result.inventory);
          publish(result.status);
        } catch (error) {
          // The restore intent may already have been committed before upload failed.
          await content.refresh();
          throw error;
        } finally {
          void records.refresh(true);
        }
      } else {
        const next = await port.batchUpdateByosBooks?.(
          [item.bookId],
          include ? "include" : "exclude",
        );
        if (!next) throw new Error();
        content.replace(next);
      }
    });
    rowWrites.current = task.catch(() => {});
    return task;
  }
  async function changeBooks(
    kind: BatchAction,
    ids: string[],
    apply: () => Promise<ByosContentInventory> | undefined,
  ) {
    if (!ready || bookBusy) return false;
    const deleting = kind === "delete_cloud";
    return runCloudAction(
      action,
      deleting ? "正在清除云端原书…" : "正在更新原书设置…",
      (next: ByosContentInventory): CloudFeedback => {
        if (!deleting) return { state: "success", message: "已更新原书设置。" };
        const states = ids.map((id) => next.results?.find((r) => r.bookId === id)?.state);
        const confirmed = states.filter((state) => state === "confirmed").length;
        const pending = states.filter((state) => state === "pending").length;
        const failed = ids.length - confirmed - pending;
        if (confirmed === ids.length)
          return {
            state: "success",
            message: "已删除 " + confirmed + " 本云端原书，本机书籍已保留。",
          };
        return {
          state: failed ? "error" : "neutral",
          message: [
            confirmed && "已删除 " + confirmed + " 本",
            pending && pending + " 本待确认，下次同步时重试",
            failed && failed + " 本删除未完成，请检查后重试",
          ]
            .filter(Boolean)
            .join("。"),
        };
      },
      deleting ? "清除未完成，请刷新清单后重试。" : "未能更新原书设置，请重试。",
      async () => {
        try {
          const next = await apply();
          if (!next) throw new Error();
          content.replace(next);
          return next;
        } catch (error) {
          void content.refresh();
          throw error;
        } finally {
          if (deleting) finishLocalWork();
        }
      },
    );
  }

  async function resolveAll(resolution: Resolution) {
    if (!hasConflicts || busy || auth.exchanging || !port.resolveAllByosConflicts) return;
    const copyOnly =
      resolution !== "keep_both" && conflicts.some((item) => conflictPreview(item).copyOnly);
    await action.run(
      "正在处理所有版本…",
      (status: ByosStatus) =>
        status.conflicts.length
          ? { state: "neutral", message: "还有版本需要逐项核对。" }
          : { state: "success", message: "已处理所有版本。" },
      copyOnly ? "部分记录只能保留两版，请逐项核对或选择保留两版。" : "未能处理所有版本，请重试。",
      async () => {
        if (copyOnly) throw new Error();
        const status = await port.resolveAllByosConflicts?.(resolution);
        if (!status) throw new Error();
        publish(status);
        setSelected(null);
        return status;
      },
    );
  }

  async function resolve(resolution: Resolution) {
    if (!conflict || !preview || (preview.copyOnly && resolution !== "keep_both")) return;
    const ok = await action.run(
      "正在处理两个版本…",
      preview.copyOnly ? "已保留本机版本，请在笔记中核对另一版摘要。" : resultLabels[resolution],
      "未能确认处理结果，请核对两个版本后重试。",
      () => onResolveConflict(conflict.id, resolution),
    );
    if (ok) setSelected(null);
  }
  function clearRecords(audit: boolean) {
    void action.run(
      "正在清除…",
      audit ? "上次检查缓存已清除。" : "本机同步记录已清除。",
      "清除失败，请重试。",
      async () => {
        await records.clear(audit);
        if (!audit) setLocalFailure(null);
      },
    );
  }
  if (!isTauriRuntime() || byos.available === false)
    return (
      <WarmDrawer open title="跨设备云同步" onClose={onClose} maxHeightClass="max-h-[92dvh]">
        <div className="profile-stack">
          <p>
            {isTauriRuntime()
              ? "云同步不可用，请更新 PowlShaw 客户端。"
              : "请在 PowlShaw 客户端中设置云同步。"}
          </p>
        </div>
      </WarmDrawer>
    );
  if (conflict && preview)
    return (
      <ConflictDrawer
        conflict={conflict}
        preview={preview}
        isDark={isDark}
        resolve={(resolution) => void resolve(resolution)}
        action={action}
        onClose={() => {
          setSelected(null);
          action.clear();
        }}
      />
    );

  return (
    <WarmDrawer
      open
      presentation="reading"
      title="跨设备云同步"
      onClose={() => guardedClose(onClose)}
      maxHeightClass="ps-cloud-page"
    >
      <SyncTabs
        active={tab}
        onChange={(next) => {
          setTab(next);
          action.clear();
        }}
        attentionCount={attentionCount}
      >
        {(syncing || syncProgress) && (
          <SyncProgressPanel
            progress={syncProgress}
            syncing={syncing && syncProgress?.phase !== "cancelled"}
            cancelling={cancelling && syncProgress?.phase !== "cancelled"}
            {...(syncProgress?.cancellable && { onCancel: () => void cancelSync() })}
          />
        )}
        {cancelError && (
          <p role="alert" className="profile-status" data-state="error">
            {cancelError}
          </p>
        )}

        {action.status}
        {failure && !syncing && (tab === "overview" || (tab === "books" && live)) && (
          <div className="space-y-2">
            {(!live || !action.status) && (
              <p role="status" className="profile-status" data-state="error">
                {failureText(failure)}
              </p>
            )}
            {ready && (
              <SyncRecovery
                failure={failure}
                busy={busy || (!!live?.book && bookBusy)}
                retry={() => void sync(live?.book)}
                reconnect={() => {
                  action.clear();
                  props.setDriveExchange(null);
                  setPreset(currentPreset(byos));
                  setCheckingFolder(recoveryFor(failure) === "folder");
                  setConfiguring(true);
                  setTab("settings");
                }}
                repair={port.repairByosSyncIndex ? repairIndex : undefined}
                navigate={(next) => {
                  action.clear();
                  setTab(next);
                }}
              />
            )}
          </div>
        )}
        {tab === "overview" && (
          <>
            <section className="flex flex-col gap-2">
              {available ? (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                    <span
                      className="profile-pill min-w-0 max-w-full whitespace-normal"
                      data-tone="success"
                    >
                      <Icon name="check" size={14} />
                      <span className="min-w-0 [overflow-wrap:anywhere]">
                        {connectionStatus(byos)}
                      </span>
                    </span>
                    <span className="profile-hint ps-tabular">
                      {byos.pendingKnown === false ? "待同步数量待核查" : `待同步 ${pending} 条`}
                    </span>
                  </div>
                  <div className="profile-hint ps-tabular space-y-1">
                    <p>上次成功同步 · {lastSyncAt ? formatTime(lastSyncAt) : "尚未成功同步"}</p>
                    <p>
                      最近一次尝试 ·{" "}
                      {live || latest
                        ? (attemptTime ? formatTime(attemptTime) : "时间未知") +
                          " · " +
                          (live ? "失败" : latest?.label)
                        : records.loading
                          ? "正在读取…"
                          : records.historyError
                            ? "暂时无法读取"
                            : "暂无尝试"}
                    </p>
                    {lastStage && <p>上次失败发生在“{lastStage}”阶段</p>}
                    <p>
                      冲突 {conflicts.length} 处 · 跳过{" "}
                      {byos.omittedBookFiles == null && !omittedBooks.length
                        ? (latest?.omitted ?? 0)
                        : omitted}{" "}
                      项
                    </p>
                  </div>
                  {records.historyError && (
                    <div role="status">
                      {records.historyError}
                      <button
                        type="button"
                        className={linkClass}
                        disabled={records.loading}
                        onClick={() => void records.refresh(true)}
                      >
                        刷新记录
                      </button>
                    </div>
                  )}
                  {omitted > 0 && (
                    <div role="status" className="profile-status">
                      有 {omitted} 份原书文件未同步，可在「原书管理」查看原因。
                    </div>
                  )}
                  {ready && !syncing && (
                    <button
                      type="button"
                      className="profile-button ps-tap-44 mt-2 min-h-12 w-full"
                      data-tone="accent"
                      disabled={busy}
                      onClick={() => void sync()}
                    >
                      立即同步
                    </button>
                  )}
                </>
              ) : byos.connected ? (
                <div>
                  <p>{connectionStatus(byos)}</p>
                  <p className="profile-hint">如需同步，请更改配置并选择可用的云盘。</p>
                </div>
              ) : (
                <div className="flex items-center gap-3">
                  <Icon
                    name="cloud"
                    size={24}
                    className="shrink-0 text-[var(--accent-vermilion-ink)]"
                  />
                  <p>选择你的个人云盘，在多台设备间同步进度、划线与笔记</p>
                </div>
              )}

              {auth.phase === "syncing-initial" && (
                <ProgressLabel>
                  已连接 {driveName}，正在首次同步。关闭此页不会中断同步。
                </ProgressLabel>
              )}
              {auth.phase === "exchanging" && !hasConflicts && (
                <ProgressLabel>正在确认 {driveName} 授权…</ProgressLabel>
              )}
              {auth.failedSync && !failure && (
                <p role="alert" className="profile-status" data-state="error">
                  {initialSyncFailed}
                </p>
              )}
              {auth.phase === "complete" &&
                byos.connected &&
                byos.provider === provider &&
                lastSyncAt &&
                !hasConflicts && <p role="status">首次同步已完成。</p>}

              {!available && (
                <button
                  className="profile-button"
                  data-tone="accent"
                  onClick={() => setTab("settings")}
                >
                  连接云盘
                </button>
              )}
              {auth.error && <p role="alert">{auth.error}</p>}
            </section>
            {hasConflicts && (
              <section>
                <h3 className="ps-display-title">待处理的版本（{conflicts.length}）</h3>
                <p className="profile-hint my-2">可一起处理，也可逐项对照两个版本。</p>
                <BatchConflictBar
                  count={conflicts.length}
                  busy={busy || auth.exchanging || !port.resolveAllByosConflicts}
                  onResolveAll={(resolution) => void resolveAll(resolution)}
                />
                {conflicts.map((item) => {
                  const { title, label, local, remote } = conflictPreview(item);
                  const summary =
                    local === remote ? local : `${local.slice(0, 28)} · ${remote.slice(0, 28)}`;
                  return (
                    <ProfileRow
                      key={item.id}
                      title={title}
                      hint={[title !== label && label, summary.slice(0, 60)]
                        .filter(Boolean)
                        .join(" · ")}
                      disabled={busy || auth.exchanging}
                      onClick={() => {
                        action.clear();
                        setSelected(item.id);
                      }}
                    />
                  );
                })}
              </section>
            )}
          </>
        )}
        {!ready && tab !== "overview" && tab !== "settings" && (
          <ProfileRow
            title={hasConflicts ? "处理同步冲突" : "连接云盘"}
            hint={hasConflicts ? "处理后即可继续管理云盘。" : "请先在同步设置中连接个人云盘。"}
            onClick={() => setTab(hasConflicts ? "overview" : "settings")}
          />
        )}
        {ready && (
          <>
            {(tab === "settings" || tab === "books") && content.error && (
              <div className="flex flex-wrap items-center justify-between gap-2" role="alert">
                <span className="profile-hint">{content.error}</span>
                <button
                  type="button"
                  className={linkClass}
                  disabled={busy || content.loading}
                  onClick={() => void content.refresh()}
                >
                  刷新清单
                </button>
              </div>
            )}
            {tab === "settings" && (
              <SyncPolicySettings
                key={destination ?? "unconfigured"}
                policy={policy}
                extensionSupported={!!port.updateByosExtensionPolicy}
                onEncryption={port.setByosTranslationKeySync ? changeEncryption : undefined}
                autoOnLaunch={props.autoSyncOnLaunch ?? byos.autoSyncOnLaunch ?? auto.checked}
                disabled={bookBusy || !inventory || auto.pending}
                onUpdate={updatePolicy}
              />
            )}
            {tab === "books" &&
              (inventory ? (
                <BookManager
                  inventory={inventory}
                  attentionCount={attentionCount}
                  onRetry={() => void sync()}
                  view={bookView}
                  onViewChange={setBookView}
                  busy={bookBusy}
                  canBatch={!!port.batchUpdateByosBooks}
                  canSyncBook={!!port.syncByosBook}
                  onRefresh={() => void content.refresh()}
                  onToggle={toggleBook}
                  shelf={props.books}
                  onSync={(item) => void sync(item)}
                  onDelete={(id) =>
                    changeBooks("delete_cloud", [id], () =>
                      props.onDeleteByosCloudBook
                        ? props.onDeleteByosCloudBook(id)
                        : port.deleteByosCloudBook(id),
                    )
                  }
                  onBatch={(ids, kind) =>
                    changeBooks(kind, ids, () => port.batchUpdateByosBooks?.(ids, kind))
                  }
                />
              ) : (
                !content.error && <ProgressLabel>正在读取原书清单…</ProgressLabel>
              ))}
            {tab === "storage" && (
              <div className="flex min-w-0 flex-col gap-5">
                <CloudStoragePanel
                  audit={records.audit}
                  onClear={() => clearRecords(true)}
                  auditing={records.operation === "audit" || syncProgress?.phase === "auditing"}
                  pruning={records.operation === "prune" || syncProgress?.phase === "pruning"}
                  busy={busy}
                  error={records.error}
                  onAudit={() => void manageSpace("audit")}
                  onPrune={() => void manageSpace("prune")}
                />
              </div>
            )}
            {tab === "history" && (
              <SyncHistoryPanel
                entries={records.entries ?? []}
                attempts={attempts}
                readError={!!records.historyError}
                loading={records.loading || (!records.entries && !records.historyError)}
                busy={busy}
                onRefresh={() => void records.refresh()}
                onClear={() => clearRecords(false)}
              />
            )}
            {(tab === "storage" || tab === "history") && records.historyError && (
              <p role="alert" className="profile-status">
                {records.historyError}
              </p>
            )}
          </>
        )}
        {tab === "settings" && (
          <>
            <NetworkSection network={network} disabled={busy} />
            <h3 className="ps-display-title">云盘账号</h3>
            {hasConflicts && (
              <button className="profile-link" onClick={() => setTab("overview")}>
                先处理同步冲突
              </button>
            )}
            {connected && (
              <>
                <p>{connectionStatus(byos)}</p>
                <div className="flex justify-between border-t border-[var(--border-hair)] pt-3">
                  <button
                    className="profile-link"
                    disabled={busy}
                    onClick={() => {
                      action.clear();
                      props.setDriveExchange(null);
                      setPreset(currentPreset(byos));
                      setCheckingFolder(false);
                      setConfiguring(true);
                    }}
                  >
                    更改云盘
                  </button>
                  <button
                    className="profile-link"
                    disabled={busy}
                    onClick={() => {
                      action.clear();
                      props.setDriveExchange(null);
                      setDisconnect(true);
                    }}
                  >
                    断开连接
                  </button>
                </div>
              </>
            )}
            {disconnect && byos.connected && !hasConflicts && (
              <>
                <p>
                  {available
                    ? "断开连接后，这台设备将停止同步。"
                    : "要解除这台设备与云盘的关联吗？"}
                </p>
                <div className="flex justify-between">
                  <button
                    className="profile-button"
                    disabled={action.busy || auth.exchanging}
                    onClick={() => setDisconnect(false)}
                  >
                    取消
                  </button>
                  <button
                    className="profile-link"
                    disabled={action.busy || auth.exchanging}
                    onClick={() =>
                      void action.run(
                        "正在断开…",
                        "已断开云盘连接",
                        "断开失败，请重试。",
                        async () => {
                          await onDisconnectByos();
                          setDisconnect(false);
                          setPreset("gdrive");
                        },
                      )
                    }
                  >
                    确认断开
                  </button>
                </div>
              </>
            )}
            {showForm && (
              <>
                {auth.error && (
                  <p role="alert" className="profile-status" data-state="error">
                    {auth.error}
                    <br />
                    在国内可直接连接坚果云、自建 WebDAV 或 Cloudflare R2 / S3，无需代理。
                  </p>
                )}
                {(byos.connected || auth.pending) && (
                  <p className="profile-hint" role="status">
                    当前使用：{byos.connected ? connectionName(byos) : "未连接"} / 正在连接：
                    {targetName}
                  </p>
                )}
                {checkingFolder && configuring && (
                  <p className="profile-hint" role="status">
                    请在云盘中核对同步文件夹的位置、同名目录和读写权限，再确认下方云盘配置。
                  </p>
                )}
                <div className="profile-presets" role="group" aria-label="选择个人云盘">
                  {presetOptions.map(renderPresetButton)}
                </div>
                {preset === "gdrive" || preset === "onedrive" ? (
                  <DriveConnectPanel
                    provider={preset}
                    key={preset}
                    byos={byos}
                    auto={auto}
                    actionBusy={action.busy}
                    auth={auth}
                    onCancel={() => guardedClose()}
                  />
                ) : (
                  <CloudForm
                    key={preset}
                    {...props}
                    preset={preset}
                    action={action}
                    auto={auto}
                    onConfigureByos={async (input) => {
                      await onConfigureByos(input);
                      props.setDriveExchange(null);
                      auth.cancel();
                      setPreset(preset);
                      setConfiguring(false);
                      setTab("overview");
                    }}
                  />
                )}
                {byos.connected && (
                  <button
                    disabled={action.busy || auth.exchanging}
                    className="profile-link"
                    onClick={() => {
                      guardedClose();
                      action.clear();
                      props.setDriveExchange(null);
                      setConfiguring(false);
                    }}
                  >
                    取消更改
                  </button>
                )}
              </>
            )}
          </>
        )}
      </SyncTabs>
    </WarmDrawer>
  );
}

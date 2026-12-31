import { useEffect, useRef, useState } from "react";
import type { ClientPort } from "@/ports/client-port";
import type { AppUpdateDownloadProgress, AppUpdateInfo, AppUpdatePrefs } from "@/ports/types";

export const DEFAULT_UPDATE_PREFS: AppUpdatePrefs = {
  autoCheckOnLaunch: true,
  autoUpdateEnabled: false,
  checkIntervalHours: 6,
  lastCheckedAtMs: 0,
  lastAttemptAtMs: 0,
  lastSuccessAtMs: 0,
  consecutiveFailures: 0,
  lastErrorCode: null,
  nextRetryAtMs: 0,
  ignoredVersion: null,
  lastDownloadedVersion: null,
  lastDownloadedFileName: null,
  lastDownloadedPath: null,
  lastDownloadedSha256: null,
};

const STORAGE_KEY = "ps_v3_app_update_prefs";
// Backoff ladder after network/origin failures: 5 min -> 30 min -> 2 hours.
const RETRY_BACKOFF_MS = [5 * 60_000, 30 * 60_000, 2 * 3_600_000] as const;

interface Transfer {
  version: string;
  cancellation?: Promise<boolean>;
}

export interface AppUpdaterOptions {
  port: ClientPort;
  onNotify: (message: string) => void;
  onOpenExternalUrl: (url: string) => void | Promise<void>;
  enabled?: boolean;
  /** True while the user is actively reading a book so automatic updates defer full modals. */
  readingActive?: boolean;
}

function nextBackoffMs(failures: number): number {
  const index = Math.min(Math.max(0, failures - 1), RETRY_BACKOFF_MS.length - 1);
  return RETRY_BACKOFF_MS[index]!;
}

export function updateFailureMessage(code: string): string {
  if (code === "timeout") return "检查超时，请检查网络后重试";
  if (code === "update_proxy" || code === "update_http_407") return "请检查代理设置后重试";
  if (code === "update_redirect" || code === "tls") return "无法确认更新地址，请检查服务器设置";
  if (code === "update_format" || code === "version_unavailable")
    return "版本信息不完整，请稍后重试";
  if (/^update_http_\d{3}$/.test(code))
    return `服务器暂时无法提供更新（${code.slice(-3)}），请稍后重试`;
  return "无法连接更新服务器，请检查网络后重试";
}

type LoadedPrefs = AppUpdatePrefs & { readonly versionChanged?: boolean };

export function isAutoCheckDue(prefs: LoadedPrefs, now = Date.now(), launch = false): boolean {
  if (!prefs.autoCheckOnLaunch) return false;
  const retryAt = prefs.nextRetryAtMs ?? 0;
  if (retryAt > 0) return now >= retryAt || retryAt - now > 3 * 3_600_000;
  if (launch && prefs.versionChanged) return true;
  const lastSuccess =
    (prefs.lastSuccessAtMs ?? 0) > 0 ? prefs.lastSuccessAtMs! : (prefs.lastCheckedAtMs ?? 0);
  if (lastSuccess <= 0) return true;
  const hours =
    prefs.checkIntervalHours > 0
      ? prefs.checkIntervalHours
      : DEFAULT_UPDATE_PREFS.checkIntervalHours;
  const elapsed = now - lastSuccess;
  const interval = launch && hours === DEFAULT_UPDATE_PREFS.checkIntervalHours ? 1 : hours;
  return elapsed < 0 || elapsed >= interval * 3_600_000;
}

async function loadPrefs(port: ClientPort): Promise<AppUpdatePrefs> {
  try {
    if (port.getAppUpdatePrefs) {
      const loaded = await port.getAppUpdatePrefs();
      return { ...DEFAULT_UPDATE_PREFS, ...loaded };
    }
  } catch {
    // The browser can still remember the reader's choices.
  }
  try {
    const saved: Partial<AppUpdatePrefs> = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}");
    return {
      ...DEFAULT_UPDATE_PREFS,
      autoCheckOnLaunch: saved.autoCheckOnLaunch !== false,
      autoUpdateEnabled: saved.autoUpdateEnabled === true,
      checkIntervalHours:
        typeof saved.checkIntervalHours === "number" && saved.checkIntervalHours > 0
          ? saved.checkIntervalHours
          : DEFAULT_UPDATE_PREFS.checkIntervalHours,
      lastCheckedAtMs: Number(saved.lastCheckedAtMs) || 0,
      lastAttemptAtMs: Number(saved.lastAttemptAtMs) || 0,
      lastSuccessAtMs: Number(saved.lastSuccessAtMs) || 0,
      consecutiveFailures: Number(saved.consecutiveFailures) || 0,
      lastErrorCode: typeof saved.lastErrorCode === "string" ? saved.lastErrorCode : null,
      nextRetryAtMs: Number(saved.nextRetryAtMs) || 0,
      ignoredVersion: typeof saved.ignoredVersion === "string" ? saved.ignoredVersion : null,
    };
  } catch {
    return DEFAULT_UPDATE_PREFS;
  }
}

function downloadInput(target: AppUpdateInfo) {
  const { platform, downloadUrl, fileName } = target;
  if (!target.canInAppDownload || !downloadUrl || !fileName) return null;
  if (platform?.toLowerCase() === "ios" || fileName.toLowerCase().endsWith(".ipa")) return null;
  return {
    version: target.latestVersion,
    downloadUrl,
    fileName,
    sha256: target.sha256 ?? null,
    byteSize: target.byteSize ?? null,
  };
}

function matchesDownload(prefs: AppUpdatePrefs, target: AppUpdateInfo) {
  return Boolean(
    prefs.lastDownloadedPath &&
    prefs.lastDownloadedVersion === target.latestVersion &&
    prefs.lastDownloadedSha256 &&
    (!target.sha256 || target.sha256.toLowerCase() === prefs.lastDownloadedSha256.toLowerCase()),
  );
}

export function useAppUpdater({
  port,
  onNotify,
  onOpenExternalUrl,
  enabled = true,
  readingActive = false,
}: AppUpdaterOptions) {
  const [info, setInfo] = useState<AppUpdateInfo | null>(null);
  const [prefs, setPrefs] = useState(DEFAULT_UPDATE_PREFS);
  const [modalOpen, setModalOpen] = useState(false);
  const [deferredModal, setDeferredModal] = useState(false);
  const [checking, setChecking] = useState(false);
  const [downloadProgress, setDownloadProgress] = useState<AppUpdateDownloadProgress | null>(null);
  const [installNeedsPermission, setInstallNeedsPermission] = useState(false);
  const [downloadFallback, setDownloadFallback] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const currentPrefs = useRef<LoadedPrefs>(prefs);
  const readingActiveRef = useRef(readingActive);
  const loading = useRef<Promise<void> | null>(null);
  const saving = useRef(Promise.resolve());
  const checkActive = useRef(false);
  const installActive = useRef(false);
  const transfer = useRef<Transfer | null>(null);
  const remindedVersion = useRef<string | null>(null);

  useEffect(() => {
    readingActiveRef.current = readingActive;
    // Once the reader exits the book, surface a deferred update prompt gently.
    if (!readingActive && deferredModal && info?.hasUpdate) {
      setDeferredModal(false);
      setModalOpen(true);
    }
  }, [deferredModal, info?.hasUpdate, readingActive]);

  useEffect(() => {
    const pending = loadPrefs(port).then((value) => {
      if (loading.current !== pending) return;
      currentPrefs.current = value;
      setPrefs(value);
    });
    loading.current = pending;
    const unsubscribe = port.onAppUpdateProgress?.((progress) => {
      if (progress.version !== transfer.current?.version) return;
      if (progress.phase === "cancelled") {
        transfer.current = null;
        setDownloadProgress(null);
      } else if (progress.phase === "downloading" || progress.phase === "verifying") {
        setDownloadProgress(progress);
      }
    });
    return () => {
      unsubscribe?.();
      loading.current = null;
      transfer.current = null;
      checkActive.current = false;
    };
  }, [port]);

  async function updatePrefs(patch: Partial<AppUpdatePrefs>): Promise<void> {
    await loading.current;
    const next = {
      ...currentPrefs.current,
      ...patch,
      ...(patch.lastSuccessAtMs ? { versionChanged: false } : {}),
    };
    currentPrefs.current = next;
    setPrefs(next);
    saving.current = saving.current.then(async () => {
      try {
        if (port.saveAppUpdatePrefs) {
          await port.saveAppUpdatePrefs(patch);
          return;
        }
      } catch {
        // Fall through to browser persistence.
      }
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      } catch {
        onNotify("设置未能保存，退出破晓后将恢复原设置");
      }
    });
    await saving.current;
  }

  function report(message: string) {
    setErrorMessage(message);
    onNotify(message);
  }

  async function openLink(url: string | null | undefined) {
    if (!url) return report("未找到可用的更新链接");
    try {
      await onOpenExternalUrl(url);
    } catch {
      report("链接未能打开，请稍后重试");
    }
  }

  async function startDownload(target?: AppUpdateInfo): Promise<void> {
    const release = target ?? info;
    if (!release || transfer.current) return;
    setErrorMessage(null);
    const input = downloadInput(release);
    if (!input || !port.downloadAppUpdate || (!target && downloadFallback)) {
      return openLink(release.downloadUrl ?? release.releaseUrl);
    }
    if (matchesDownload(currentPrefs.current, release)) return;

    const job: Transfer = { version: input.version };
    transfer.current = job;
    setInfo(release);
    setDownloadFallback(false);
    setInstallNeedsPermission(false);
    setDownloadProgress({
      phase: "downloading",
      version: job.version,
      downloadedBytes: 0,
      totalBytes: release.byteSize ?? 0,
      bytesPerSec: 0,
    });
    try {
      const result = await port.downloadAppUpdate(input);
      if (job.cancellation && (await job.cancellation)) return;
      if (transfer.current !== job) return;
      if (
        !result.downloaded ||
        !result.sha256Verified ||
        !result.savedPath ||
        result.version !== job.version ||
        !result.sha256 ||
        (release.sha256 && result.sha256.toLowerCase() !== release.sha256.toLowerCase())
      ) {
        setDownloadFallback(true);
        report("安装包未通过完整性校验，请重新下载");
        return;
      }
      transfer.current = null;
      setErrorMessage(null);
      setDownloadProgress({
        phase: "ready",
        version: job.version,
        downloadedBytes: result.byteSize,
        totalBytes: result.byteSize,
        bytesPerSec: 0,
        sha256Verified: true,
        savedPath: result.savedPath,
      });
      await updatePrefs({
        lastDownloadedVersion: result.version,
        lastDownloadedPath: result.savedPath,
        lastDownloadedFileName: result.fileName,
        lastDownloadedSha256: result.sha256,
      });
      if (
        remindedVersion.current === result.version &&
        currentPrefs.current.ignoredVersion !== result.version
      ) {
        onNotify("更新已下载，可安装新版本");
      }
    } catch {
      if (job.cancellation && (await job.cancellation)) return;
      if (transfer.current !== job) return;
      setDownloadFallback(true);
      report("下载未完成，请通过下载链接获取安装包");
    } finally {
      if (transfer.current === job) {
        transfer.current = null;
        setDownloadProgress(null);
      }
    }
  }

  async function cancelDownload(): Promise<void> {
    const job = transfer.current;
    if (!job || job.cancellation) return;
    job.cancellation = Promise.resolve()
      .then(() => port.cancelAppUpdateDownload?.())
      .then(
        (result) => result?.cancelled === true,
        () => false,
      );
    const cancelled = await job.cancellation;
    if (transfer.current !== job) return;
    if (!cancelled) {
      delete job.cancellation;
      return report("未能取消下载，请稍后重试");
    }
    transfer.current = null;
    setErrorMessage(null);
    setDownloadProgress(null);
  }

  const ready = info && matchesDownload(prefs, info);
  const downloadedPath = ready ? prefs.lastDownloadedPath : null;
  const downloadedVersion = ready ? prefs.lastDownloadedVersion : null;

  async function installDownloaded(): Promise<void> {
    if (!info || !downloadedPath || installActive.current) return;
    installActive.current = true;
    setErrorMessage(null);
    setInstallNeedsPermission(false);
    try {
      const result = await port.installAppUpdate?.(downloadedPath);
      if (result?.needsPermission) {
        setModalOpen(true);
        setInstallNeedsPermission(true);
        return;
      }
      if (result?.launched) {
        setModalOpen(false);
        return;
      }
    } catch {
      // A missing or failed system installer leaves the direct link available.
    } finally {
      installActive.current = false;
    }
    setDownloadFallback(true);
    await openLink(info.downloadUrl ?? info.releaseUrl);
  }

  async function recordFailure(now: number, code: string) {
    const failures = (currentPrefs.current.consecutiveFailures ?? 0) + 1;
    await updatePrefs({
      lastAttemptAtMs: now,
      consecutiveFailures: failures,
      lastErrorCode: code,
      nextRetryAtMs: now + nextBackoffMs(failures),
    });
  }

  async function checkForUpdate(manual: boolean, launch = false): Promise<AppUpdateInfo | null> {
    const pending = loading.current;
    await pending;
    if (!pending || pending !== loading.current || checkActive.current || installActive.current) {
      return null;
    }
    const options = currentPrefs.current;
    const now = Date.now();
    if (!manual) {
      if (!enabled || !isAutoCheckDue(options, now, launch)) return null;
    }
    if (transfer.current) {
      if (manual) setModalOpen(true);
      return info;
    }
    checkActive.current = true;
    setChecking(true);
    setErrorMessage(null);
    // Never advance lastCheckedAtMs before a confirmed response so failed checks use backoff instead of 6h cooldown.
    try {
      const release = await port.checkForAppUpdate(manual);
      if (pending !== loading.current) return null;
      if (release.status === "unavailable") {
        await recordFailure(now, release.errorCode ?? "version_unavailable");
        if (manual) report(updateFailureMessage(release.errorCode ?? "version_unavailable"));
        return release;
      }
      await updatePrefs({
        lastCheckedAtMs: now,
        lastAttemptAtMs: now,
        lastSuccessAtMs: now,
        consecutiveFailures: 0,
        lastErrorCode: null,
        nextRetryAtMs: 0,
      });
      if (pending !== loading.current) return null;
      setInfo(release);
      setDownloadProgress(null);
      setInstallNeedsPermission(false);
      setDownloadFallback(false);
      if (!release.hasUpdate) {
        setModalOpen(false);
        setDeferredModal(false);
        if (manual) onNotify("已是最新版本");
        return release;
      }
      const latest = currentPrefs.current;
      const dismissed =
        release.latestVersion === latest.ignoredVersion ||
        release.latestVersion === remindedVersion.current;
      if (manual || !dismissed) {
        remindedVersion.current = null;
        if (!manual && readingActiveRef.current) {
          setDeferredModal(true);
          onNotify(`发现新版本 v${release.latestVersion}，退出阅读后可查看更新`);
        } else {
          setDeferredModal(false);
          setModalOpen(true);
        }
        if (latest.autoUpdateEnabled && port.downloadAppUpdate && downloadInput(release)) {
          void startDownload(release);
        }
      }
      return release;
    } catch {
      if (pending === loading.current) {
        await recordFailure(now, "network_error");
        if (manual) report("检查更新失败，请检查网络连接后重试");
      }
      return null;
    } finally {
      if (pending === loading.current) {
        checkActive.current = false;
        setChecking(false);
      }
    }
  }

  const check = useRef(checkForUpdate);
  useEffect(() => {
    check.current = checkForUpdate;
  });

  // Schedule exact retry timer when exponential backoff (5m -> 30m -> 2h) is active.
  useEffect(() => {
    if (!enabled || !prefs.autoCheckOnLaunch) return;
    const retryAt = prefs.nextRetryAtMs ?? 0;
    if (retryAt <= 0) return;
    const delay = Math.max(2500, retryAt - Date.now());
    if (delay > 3 * 3_600_000) return;
    const retryTimer = window.setTimeout(() => {
      if (typeof document === "undefined" || !document.hidden) void check.current(false);
    }, delay);
    return () => window.clearTimeout(retryTimer);
  }, [enabled, prefs.autoCheckOnLaunch, prefs.nextRetryAtMs]);

  useEffect(() => {
    if (!enabled) return;
    const initial = window.setTimeout(() => void check.current(false, true), 2500);
    const periodic =
      typeof window.setInterval === "function"
        ? window.setInterval(() => {
            if (typeof document === "undefined" || !document.hidden) void check.current(false);
          }, 30 * 60_000)
        : null;
    const onResume = () => {
      if (typeof document === "undefined" || !document.hidden) void check.current(false);
    };
    const onOnline = () => {
      if (typeof document === "undefined" || !document.hidden) void check.current(false);
    };
    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      document.addEventListener("visibilitychange", onResume);
    }
    if (typeof window.addEventListener === "function") {
      window.addEventListener("focus", onResume);
      window.addEventListener("online", onOnline);
    }
    return () => {
      window.clearTimeout(initial);
      if (periodic !== null && typeof window.clearInterval === "function") {
        window.clearInterval(periodic);
      }
      if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
        document.removeEventListener("visibilitychange", onResume);
      }
      if (typeof window.removeEventListener === "function") {
        window.removeEventListener("focus", onResume);
        window.removeEventListener("online", onOnline);
      }
    };
  }, [enabled, port]);

  async function ignoreVersion(version: string): Promise<void> {
    setModalOpen(false);
    setDeferredModal(false);
    await updatePrefs({ ignoredVersion: version });
  }

  function remindLater() {
    remindedVersion.current = info?.latestVersion ?? null;
    setModalOpen(false);
    setDeferredModal(false);
  }

  return {
    info,
    prefs,
    modalOpen,
    deferredModal,
    setModalOpen,
    checking,
    downloadProgress,
    downloadedPath,
    downloadedVersion,
    installNeedsPermission,
    errorMessage,
    hasPendingUpdate: Boolean(info?.hasUpdate && info.latestVersion !== prefs.ignoredVersion),
    downloadFallback:
      downloadFallback ||
      !info?.canInAppDownload ||
      (!ready && (!port.downloadAppUpdate || !downloadInput(info))),
    openReleasePage: () => openLink(info?.releaseUrl),
    checkForUpdate,
    updatePrefs,
    startDownload,
    cancelDownload,
    installDownloaded,
    ignoreVersion,
    remindLater,
  };
}

export type AppUpdater = ReturnType<typeof useAppUpdater>;

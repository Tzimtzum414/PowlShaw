import { useEffect, useRef, useState } from "react";
import type { ClientPort } from "@/ports/client-port";
import type { AppUpdateDownloadProgress, AppUpdateInfo, AppUpdatePrefs } from "@/ports/types";

export const DEFAULT_UPDATE_PREFS: AppUpdatePrefs = {
  autoCheckOnLaunch: true,
  autoUpdateEnabled: false,
  checkIntervalHours: 6,
  lastCheckedAtMs: 0,
  ignoredVersion: null,
  lastDownloadedVersion: null,
  lastDownloadedFileName: null,
  lastDownloadedPath: null,
  lastDownloadedSha256: null,
};

const STORAGE_KEY = "ps_v3_app_update_prefs";

interface Transfer {
  version: string;
  cancellation?: Promise<boolean>;
}

export interface AppUpdaterOptions {
  port: ClientPort;
  onNotify: (message: string) => void;
  onOpenExternalUrl: (url: string) => void | Promise<void>;
  enabled?: boolean;
}

async function loadPrefs(port: ClientPort): Promise<AppUpdatePrefs> {
  try {
    if (port.getAppUpdatePrefs) return await port.getAppUpdatePrefs();
  } catch {
    // The browser can still remember the reader's choices.
  }
  try {
    const saved: Partial<AppUpdatePrefs> = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}");
    // Browser storage cannot establish that a local package was verified.
    return {
      ...DEFAULT_UPDATE_PREFS,
      autoCheckOnLaunch: saved.autoCheckOnLaunch !== false,
      autoUpdateEnabled: saved.autoUpdateEnabled === true,
      checkIntervalHours:
        typeof saved.checkIntervalHours === "number" && saved.checkIntervalHours > 0
          ? saved.checkIntervalHours
          : DEFAULT_UPDATE_PREFS.checkIntervalHours,
      lastCheckedAtMs: Number(saved.lastCheckedAtMs) || 0,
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
}: AppUpdaterOptions) {
  const [info, setInfo] = useState<AppUpdateInfo | null>(null);
  const [prefs, setPrefs] = useState(DEFAULT_UPDATE_PREFS);
  const [modalOpen, setModalOpen] = useState(false);
  const [checking, setChecking] = useState(false);
  const [downloadProgress, setDownloadProgress] = useState<AppUpdateDownloadProgress | null>(null);
  const [installNeedsPermission, setInstallNeedsPermission] = useState(false);
  const [downloadFallback, setDownloadFallback] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const currentPrefs = useRef(prefs);
  const loading = useRef<Promise<void> | null>(null);
  const saving = useRef(Promise.resolve());
  const checkActive = useRef(false);
  const installActive = useRef(false);
  const transfer = useRef<Transfer | null>(null);
  const remindedVersion = useRef<string | null>(null);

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
      // Only the completed download command can confirm the file and its digest.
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
    const next = { ...currentPrefs.current, ...patch };
    currentPrefs.current = next;
    setPrefs(next);
    // Serialize writes so rapid switches and a completed download cannot undo each other.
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
      // The native command may reject before the cancellation response arrives.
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

  async function checkForUpdate(manual: boolean): Promise<AppUpdateInfo | null> {
    const pending = loading.current;
    await pending;
    if (!pending || pending !== loading.current || checkActive.current || installActive.current) {
      return null;
    }
    const options = currentPrefs.current;
    const now = Date.now();
    if (!manual) {
      if (!enabled || !options.autoCheckOnLaunch) return null;
      const elapsed = now - options.lastCheckedAtMs;
      const hours =
        options.checkIntervalHours > 0
          ? options.checkIntervalHours
          : DEFAULT_UPDATE_PREFS.checkIntervalHours;
      if (options.lastCheckedAtMs > 0 && elapsed >= 0 && elapsed < hours * 3_600_000) return null;
    }
    if (transfer.current) {
      if (manual) setModalOpen(true);
      return info;
    }
    checkActive.current = true;
    setChecking(true);
    setErrorMessage(null);
    void updatePrefs({ lastCheckedAtMs: now });
    try {
      const release = await port.checkForAppUpdate(manual);
      if (pending !== loading.current) return null;
      if (release.status === "unavailable") {
        if (manual) report("未能获取版本信息，请稍后重试");
        return release;
      }
      setInfo(release);
      setDownloadProgress(null);
      setInstallNeedsPermission(false);
      setDownloadFallback(false);
      if (!release.hasUpdate) {
        setModalOpen(false);
        if (manual) onNotify("已是最新版本");
        return release;
      }
      const latest = currentPrefs.current;
      const dismissed =
        release.latestVersion === latest.ignoredVersion ||
        release.latestVersion === remindedVersion.current;
      if (manual || !dismissed) {
        remindedVersion.current = null;
        setModalOpen(true);
        if (latest.autoUpdateEnabled && port.downloadAppUpdate && downloadInput(release)) {
          void startDownload(release);
        }
      }
      return release;
    } catch {
      if (manual && pending === loading.current) report("检查更新失败，请稍后重试");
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
  useEffect(() => {
    if (!enabled) return;
    const timer = window.setTimeout(() => void check.current(false), 2500);
    return () => window.clearTimeout(timer);
  }, [enabled, port]);

  async function ignoreVersion(version: string): Promise<void> {
    setModalOpen(false);
    await updatePrefs({ ignoredVersion: version });
  }

  function remindLater() {
    remindedVersion.current = info?.latestVersion ?? null;
    setModalOpen(false);
  }

  return {
    info,
    prefs,
    modalOpen,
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

import { useState } from "react";
import { Icon, WarmDialog, WarmSwitch } from "@/components/primitives";
import { useBackHandler } from "@/ports/client-port";
import type { AppUpdateDownloadProgress, AppUpdateInfo } from "@/ports/types";
import { formatBytes, readerCopy } from "../profile/ProfileShared";
import type { AppUpdater } from "./useAppUpdater";
import "./update.css";

function platformFor(info: AppUpdateInfo) {
  const platform = info.platform?.toLowerCase();
  const file = info.fileName?.toLowerCase();
  if (platform === "ios" || file?.endsWith(".ipa")) return "ios";
  if (platform === "android" || file?.endsWith(".apk")) return "android";
  if (platform === "macos" || file?.endsWith(".zip")) return "macos";
  if (platform === "linux" || file?.endsWith(".deb")) return "linux";
  if (platform === "windows" || file?.endsWith(".exe")) return "windows";
  return "desktop";
}

const guidance = {
  windows: "打开安装程序后，请先退出破晓，再按提示完成更新。",
  android: "下载完成后，按安卓系统的提示安装更新。",
  macos: "在访达中打开下载的压缩包，将破晓拖入「应用程序」并替换旧版本。",
  linux: "打开下载的 .deb 安装包，按系统提示完成更新。",
  ios: "请在浏览器中下载安装包，再用原来的侧载工具安装新版本。",
  desktop: "下载完成后，打开安装包并按系统提示完成更新。",
};

function isHighlight(line: string) {
  return (
    line.length > 0 &&
    readerCopy(line) &&
    !/\b(?:API|IPC|SDK|DTO|JWT|SQL|Turso|libSQL|Capacitor|Vite|SHA-?256)\b/i.test(line) &&
    !/\b(?:Outbox|policy_mask|FOLIOS|THREADS|DevTools|debug)\b/i.test(line) &&
    !/\b(?:TODO|FIXME|WIP|mock|stub|demo)\b|\uFFFD|\?{3,}/i.test(line) &&
    !/零网页|零演示|100%\s*原生|实色净纸|官方精选|让第一本书|离线写下的随笔|精选书单/i.test(line) &&
    !/调试|联调|占位|待接入|开发(?:模式|专用|中)|演示数据|模拟数据|假数据/.test(line)
  );
}

function version(value: string) {
  return `v${value.replace(/^v/i, "")}`;
}

function megabytes(bytes: number) {
  return `${(Math.max(0, bytes) / 1024 ** 2).toFixed(1)} MB`;
}

function DownloadStatus({ progress }: { progress: AppUpdateDownloadProgress }) {
  const verifying = progress.phase === "verifying";
  const total = progress.totalBytes;
  const percent =
    !verifying && total > 0
      ? Math.max(0, Math.min(100, Math.floor((progress.downloadedBytes / total) * 100)))
      : undefined;
  const label = verifying ? "正在校验安装包完整性…" : "正在下载更新";

  return (
    <div className="update-status">
      <div role="status" aria-live="polite" aria-atomic="true">
        {label}
        {percent !== undefined && (
          <span className="sr-only">，已下载 {Math.floor(percent / 10) * 10}%</span>
        )}
      </div>
      <progress className="update-progress" max={100} value={percent} aria-label={label} />
      {!verifying && (
        <div className="update-metrics">
          <span>
            {megabytes(progress.downloadedBytes)}
            {total > 0 && ` / ${megabytes(total)}`}
          </span>
          <span>{formatBytes(Math.max(0, progress.bytesPerSec))}/s</span>
          {percent !== undefined && <strong>{percent}%</strong>}
        </div>
      )}
    </div>
  );
}

function DownloadLink({ url }: { url: string }) {
  const [feedback, setFeedback] = useState("");
  async function copy() {
    try {
      await navigator.clipboard.writeText(url);
      setFeedback("下载链接已复制");
    } catch {
      setFeedback("请选中上方链接，手动复制");
    }
  }
  return (
    <div className="update-link">
      <span className="select-all break-all font-[family-name:var(--font-mono)]">{url}</span>
      <button type="button" className="ps-cta ps-cta--quiet" onClick={copy}>
        复制下载链接
      </button>
      <span role="status">{feedback}</span>
    </div>
  );
}

export interface AppUpdateModalProps {
  updater: AppUpdater;
}

export function AppUpdateModal({ updater }: AppUpdateModalProps) {
  const {
    info,
    modalOpen,
    prefs,
    downloadProgress,
    downloadedPath,
    downloadedVersion,
    downloadFallback,
    installNeedsPermission,
    errorMessage,
    updatePrefs,
    remindLater,
  } = updater;
  useBackHandler(modalOpen && info?.hasUpdate === true, remindLater);
  if (!info?.hasUpdate) return null;

  const platform = platformFor(info);
  const external = platform === "ios" || downloadFallback;
  const ready = !external && downloadedPath && downloadedVersion === info.latestVersion;
  const active =
    downloadProgress?.phase === "downloading" || downloadProgress?.phase === "verifying";
  const size = info.byteSize && info.byteSize > 0 ? formatBytes(info.byteSize) : null;
  const date = info.publishedAt?.match(/^\d{4}-\d{2}-\d{2}/)?.[0];
  const highlights = info.notesSummary
    .map((line) =>
      line
        .trim()
        .replace(/\bAPI\b/gi, "接口")
        .replace(/\bSQL\b/gi, "数据库"),
    )
    .filter(isHighlight);
  const reveal = platform === "macos" || platform === "linux";
  const installLabel = installNeedsPermission
    ? "重新尝试安装"
    : reveal
      ? "打开安装包"
      : "立即安装更新";
  const downloadLabel = size ? `立即更新（${size}）` : "立即下载更新";

  return (
    <WarmDialog
      open={modalOpen}
      onClose={remindLater}
      title="发现新版本"
      widthClass="w-[min(452px,calc(100vw-24px))]"
      hideHeader
    >
      <div className="app-update">
        <header className="update-ledger">
          <div className="update-heading">
            <h2 className="ps-display-title m-0 text-[20px] leading-snug">发现新版本</h2>
            <span className="update-version">
              {info.currentVersion && `${version(info.currentVersion)} → `}
              {version(info.latestVersion)}
            </span>
          </div>
          {(date || size) && (
            <div className="update-metrics">
              {date && <time dateTime={date}>{date}</time>}
              {size && <span>{size}</span>}
            </div>
          )}
          <button
            type="button"
            className="update-close ps-touch-btn"
            aria-label="关闭更新提示"
            onClick={remindLater}
          >
            <Icon name="x" />
          </button>
        </header>

        {highlights.length > 0 && (
          <ul
            className="update-highlights max-h-[26vh] font-[family-name:var(--font-body-serif)]"
            aria-label="更新内容"
            tabIndex={0}
          >
            {highlights.map((line, index) => (
              <li key={index}>{line}</li>
            ))}
          </ul>
        )}

        <p className="update-guidance">
          {installNeedsPermission
            ? "请在系统设置中允许安装来自破晓的应用，返回后再次点击「立即安装更新」"
            : guidance[platform]}
        </p>

        <div className="update-actions">
          {active ? (
            <>
              <DownloadStatus progress={downloadProgress} />
              {downloadProgress.phase === "downloading" && (
                <button
                  type="button"
                  className="ps-cta ps-cta--quiet"
                  onClick={updater.cancelDownload}
                >
                  取消下载
                </button>
              )}
            </>
          ) : ready ? (
            <>
              <div className="update-seal" role="status">
                <Icon name="check" size={14} />
                已完成完整性校验
              </div>
              <button
                type="button"
                className="ps-cta update-primary"
                onClick={updater.installDownloaded}
              >
                {installLabel}
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="ps-cta update-primary"
                disabled={!info.downloadUrl && !info.releaseUrl}
                onClick={() => void updater.startDownload()}
              >
                {external ? "打开下载链接" : downloadLabel}
              </button>
              {external && info.downloadUrl && (
                <DownloadLink key={info.downloadUrl} url={info.downloadUrl} />
              )}
            </>
          )}
          {errorMessage && (
            <p className="update-error" role="alert">
              {errorMessage}
            </p>
          )}
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              className="ps-cta ps-cta--quiet"
              disabled={!info.releaseUrl}
              onClick={updater.openReleasePage}
            >
              前往发布页
            </button>
            <button type="button" className="ps-cta ps-cta--quiet" onClick={remindLater}>
              稍后提醒
            </button>
          </div>
          <button
            type="button"
            className="update-ignore"
            onClick={() => void updater.ignoreVersion(info.latestVersion)}
          >
            忽略此版本
          </button>
        </div>

        <footer className="update-preferences">
          <WarmSwitch
            label="启动时自动检查更新"
            checked={prefs.autoCheckOnLaunch}
            onCheckedChange={(autoCheckOnLaunch) => void updatePrefs({ autoCheckOnLaunch })}
          />
          {platform !== "ios" && (
            <WarmSwitch
              label="发现新版本自动下载更新"
              description="在后台下载并校验安装包，就绪后提醒安装"
              checked={prefs.autoUpdateEnabled}
              onCheckedChange={(autoUpdateEnabled) => void updatePrefs({ autoUpdateEnabled })}
            />
          )}
        </footer>
      </div>
    </WarmDialog>
  );
}

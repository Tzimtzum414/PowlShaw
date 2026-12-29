"use client";

import { useEffect, useId, useRef, useState } from "react";
import { ArictiaButton, Icon, PaperButton, PaperDialog } from "@/components/primitives";
import { formatSiteCopy } from "@/config/site-copy";
import { useExtraCopy } from "@/lib/ui/site-copy-context";
import type { EffectiveTheme, PaperKey } from "@/lib/ui/appearance";
import {
  CHECK_APP_UPDATE_EVENT,
  getNativePlatform,
  isCapacitorNative,
  openExternalUrlNatively,
} from "@/lib/ui/native-bridge";
import type { AppVersionPayload } from "@/app/api/app/version/route";

import {
  compareSemver,
  createAppUpdateCheck,
  IGNORED_VERSION_KEY,
} from "@/lib/ui/app-update-check";
import {
  copyTextWithFallback,
  formatDownloadByteSize,
  isDifferentOrigin,
  isDirectDownloadApiPath,
  resolveCanonicalDownloadUrl,
  resolveDirectDownloadTarget,
  triggerAnchorDownload,
} from "@/lib/ui/app-download";

interface DownloadOption {
  readonly platform: keyof NonNullable<AppVersionPayload["platformAssets"]>;
  readonly url: string | null;
  readonly label: string;
  readonly sizeLabel: string | null;
}

function SecondaryDownloadButton({
  option,
  onDownload,
}: Readonly<{
  option: DownloadOption;
  onDownload: (option: DownloadOption) => void;
}>) {
  if (!option.url) return null;
  return (
    <PaperButton type="button" variant="secondary" onClick={() => onDownload(option)}>
      <Icon name="download" size={13} />
      <span>
        {option.label}
        {option.sizeLabel ? `（${option.sizeLabel}）` : ""}
      </span>
    </PaperButton>
  );
}

const DESKTOP_BUILDS = [
  { platform: "windows", label: "Windows x64" },
  { platform: "macos-arm64", label: "macOS Apple 芯片" },
  { platform: "macos-x64", label: "macOS Intel" },
  { platform: "linux", label: "Linux amd64 DEB" },
] as const;

function preferredDesktopBuild(
  userAgent: string,
  assets: NonNullable<AppVersionPayload["platformAssets"]>,
): DownloadOption["platform"] | null {
  if (/Windows/i.test(userAgent)) return "windows";
  if (/Macintosh|Mac OS X/i.test(userAgent)) {
    // Browsers can report Intel on Apple Silicon, so keep both builds within reach.
    const preferIntel = /Intel|x86_64|x64/i.test(userAgent) && !/arm64|aarch64/i.test(userAgent);
    if (preferIntel && assets["macos-x64"]?.directUrl) return "macos-x64";
    return assets["macos-arm64"]?.directUrl ? "macos-arm64" : "macos-x64";
  }
  if (/Linux/i.test(userAgent)) return "linux";
  return null;
}

export interface AppUpdateDialogProps {
  readonly paper: PaperKey;
  readonly effectiveTheme: EffectiveTheme;
  readonly onNotify: (message: string) => void;
}

/**
 * Quiet V6 Paper App Update Dialog:
 * - Auto-checks `/api/app/version` 2.5s after native app launch (throttled to 24h).
 * - Responds immediately to manual `CHECK_APP_UPDATE_EVENT` triggers from the drawer.
 * - Android native resolves an R2 presigned URL and hands off via `Intent.ACTION_VIEW` to the
 *   full system browser (bypassing Chrome Custom Tab `DownloadInterstitial` hangs); web triggers
 *   direct `<a download>` without spawning blank tabs; includes a direct-link copy fallback.
 */
export function AppUpdateDialog({
  paper,
  effectiveTheme,
  onNotify,
}: Readonly<AppUpdateDialogProps>) {
  const mobileAppCopy = useExtraCopy("mobileApp");
  const mobileAppCopyRef = useRef(mobileAppCopy);
  useEffect(() => {
    mobileAppCopyRef.current = mobileAppCopy;
  }, [mobileAppCopy]);
  const [release, setRelease] = useState<AppVersionPayload | null>(null);
  const [currentVersion, setCurrentVersion] = useState<string | null>(null);
  const [preparing, setPreparing] = useState(false);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const [copyStatusText, setCopyStatusText] = useState("");
  const copyTargetId = useId();
  const copyTimerRef = useRef<number | null>(null);
  const lastCopyAnnouncementRef = useRef("");
  const downloadAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const checkUpdate = createAppUpdateCheck(
      (status) => onNotify(mobileAppCopyRef.current[status]),
      (payload, installed) => {
        setCurrentVersion(installed);
        setRelease(payload);
      },
      controller.signal,
    );

    const timer = window.setTimeout(() => {
      void checkUpdate(false);
    }, 2500);

    const onManualCheck = () => {
      void checkUpdate(true);
    };
    window.addEventListener(CHECK_APP_UPDATE_EVENT, onManualCheck);

    return () => {
      controller.abort();
      downloadAbortRef.current?.abort();
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      window.clearTimeout(timer);
      window.removeEventListener(CHECK_APP_UPDATE_EVENT, onManualCheck);
    };
  }, [onNotify]);

  const closeDialog = () => {
    downloadAbortRef.current?.abort();
    downloadAbortRef.current = null;
    setPreparing(false);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopyState("idle");
    setCopyStatusText("");
    setRelease(null);
  };

  const platform = getNativePlatform();
  const userAgent = typeof navigator === "undefined" ? "" : navigator.userAgent;
  const isAndroid = platform === "android" || (platform === "web" && /Android/i.test(userAgent));
  const isIos =
    platform === "ios" ||
    (platform === "web" &&
      (/iPhone|iPad|iPod/i.test(userAgent) ||
        (/Macintosh/i.test(userAgent) && navigator.maxTouchPoints > 1)));
  const isNative = isCapacitorNative();
  const isDesktop = !isAndroid && !isIos;
  const assets = isDesktop ? release?.platformAssets : undefined;
  const android: DownloadOption = {
    platform: "android",
    url:
      release?.directAndroidApkUrl ?? assets?.android?.directUrl ?? release?.androidApkUrl ?? null,
    label: mobileAppCopy.updateDialogDownloadAndroid,
    sizeLabel: formatDownloadByteSize(release?.androidApkSizeBytes ?? assets?.android?.byteSize),
  };
  const ios: DownloadOption = {
    platform: "ios",
    url: release?.directIosIpaUrl ?? assets?.ios?.directUrl ?? release?.iosIpaUrl ?? null,
    label: mobileAppCopy.updateDialogDownloadIos,
    sizeLabel: formatDownloadByteSize(release?.iosIpaSizeBytes ?? assets?.ios?.byteSize),
  };
  const desktopDownloads: DownloadOption[] = [];
  if (assets) {
    for (const build of DESKTOP_BUILDS) {
      const asset = assets[build.platform];
      if (!asset?.directUrl) continue;
      desktopDownloads.push({
        platform: build.platform,
        url: asset.directUrl,
        label: `国内直连下载 ${build.label}`,
        sizeLabel: formatDownloadByteSize(asset.byteSize),
      });
    }
  }
  const preferred = assets ? preferredDesktopBuild(userAgent, assets) : null;
  const desktop = desktopDownloads.find((option) => option.platform === preferred);
  const otherBuilds = desktopDownloads.filter((option) => option !== desktop);
  const primary = desktop ?? (isIos ? ios : android);
  const canonicalPrimaryUrl = primary.url ? resolveCanonicalDownloadUrl(primary.url) : null;

  const openWebPage = (url: string) => {
    const absoluteUrl = resolveCanonicalDownloadUrl(url);
    if (isNative) {
      void openExternalUrlNatively(absoluteUrl, paper, effectiveTheme).then((opened) => {
        if (!opened) window.open(absoluteUrl, "_blank", "noopener,noreferrer");
      });
    } else {
      window.open(absoluteUrl, "_blank", "noopener,noreferrer");
    }
  };

  const startDirectDownload = async (option: DownloadOption) => {
    const { platform: targetPlatform, url: targetUrl } = option;
    if (!targetUrl || !release) return;
    const canonicalUrl = resolveCanonicalDownloadUrl(targetUrl);
    let defaultFileName = assets?.[targetPlatform]?.fileName;
    if (!defaultFileName && targetPlatform === "android") {
      defaultFileName = `PowlShaw-v${release.latestVersion}-android-release.apk`;
    } else if (!defaultFileName && targetPlatform === "ios") {
      defaultFileName = `PowlShaw-v${release.latestVersion}-ios-unsigned.ipa`;
    }

    if (!isDirectDownloadApiPath(targetUrl)) {
      openWebPage(canonicalUrl);
      return;
    }

    if (!isNative) {
      triggerAnchorDownload(canonicalUrl, defaultFileName);
      onNotify(mobileAppCopy.updateDialogDownloadStartedNotice);
      return;
    }

    // Android native: resolve R2 presigned URL (same-origin API call) and hand off via
    // external-origin navigation so Capacitor `Bridge.launchIntent` opens the full system
    // browser (`Intent.ACTION_VIEW`), completely bypassing Chrome Custom Tab DownloadInterstitial.
    if (isAndroid && targetPlatform === "android") {
      if (preparing) return;
      downloadAbortRef.current?.abort();
      const controller = new AbortController();
      downloadAbortRef.current = controller;
      setPreparing(true);
      try {
        const resolved = await resolveDirectDownloadTarget(targetUrl, controller.signal);
        if (controller.signal.aborted) return;
        const handoffUrl = resolved?.delivery === "r2" ? resolved.url : canonicalUrl;
        if (isDifferentOrigin(handoffUrl)) {
          onNotify(mobileAppCopy.updateDialogHandoffNotice);
          window.location.assign(handoffUrl);
          return;
        }
        // Same-origin relay fallback (e.g. R2 unavailable): open externally instead of trapping WebView.
        const opened = await openExternalUrlNatively(handoffUrl, paper, effectiveTheme);
        if (!opened) {
          window.open(handoffUrl, "_blank", "noopener,noreferrer");
        }
        onNotify(mobileAppCopy.updateDialogHandoffNotice);
      } finally {
        if (downloadAbortRef.current === controller) {
          downloadAbortRef.current = null;
        }
        setPreparing(false);
      }
      return;
    }

    // iOS native: open canonical direct URL in SFSafariViewController (redirects to R2 with Content-Length).
    const opened = await openExternalUrlNatively(canonicalUrl, paper, effectiveTheme);
    if (!opened) {
      window.open(canonicalUrl, "_blank", "noopener,noreferrer");
    }
  };

  const handleCopyDirectLink = async () => {
    if (!canonicalPrimaryUrl) return;
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    const ok = await copyTextWithFallback(canonicalPrimaryUrl);
    let message: string = ok
      ? mobileAppCopy.updateDialogCopiedStatus
      : mobileAppCopy.updateDialogCopyFailedStatus;
    // Append NBSP when repeating the same announcement so VoiceOver re-announces the live region.
    if (message === lastCopyAnnouncementRef.current) {
      message = `${message}\u00A0`;
    }
    lastCopyAnnouncementRef.current = message;
    setCopyState(ok ? "copied" : "failed");
    setCopyStatusText(message);
    copyTimerRef.current = window.setTimeout(() => {
      setCopyState("idle");
      setCopyStatusText("");
      copyTimerRef.current = null;
    }, 2400);
  };

  const primaryActionText = preparing
    ? mobileAppCopy.updateDialogPreparingAction
    : primary.url
      ? primary.label
      : mobileAppCopy.updateDialogOpenReleaseIos;

  return (
    <PaperDialog
      open={release !== null}
      onClose={closeDialog}
      eyebrow={mobileAppCopy.updateDialogEyebrow}
      title={
        release
          ? isNative && currentVersion && compareSemver(release.latestVersion, currentVersion) <= 0
            ? `${release.title}（${mobileAppCopy.updateLatestStatus.replace(/[。.]$/, "")}）`
            : formatSiteCopy(mobileAppCopy.updateDialogTitleTemplate, {
                version: release.latestVersion,
              })
          : ""
      }
      closedBy="any"
      maxWidthClass="max-w-[440px]"
    >
      {release ? (
        <div className="flex flex-col gap-4 font-[family-name:var(--font-ui)] text-[12.5px] font-medium">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hair)] pb-2.5 text-[var(--ink-muted)]">
            <div className="flex flex-col gap-0.5">
              <span>{release.title}</span>
              {release.publishedAt ? (
                <span className="font-[family-name:var(--font-mono)] text-[12px] text-[var(--ink-muted)] tabular-nums">
                  {release.publishedAt.slice(0, 10)}
                </span>
              ) : null}
            </div>
            <span className="border border-[var(--border-control)] px-2 py-0.5 font-[family-name:var(--font-mono)] text-[12px] text-[var(--ink-primary)] tabular-nums">
              {isNative &&
              currentVersion &&
              compareSemver(release.latestVersion, currentVersion) > 0
                ? formatSiteCopy(mobileAppCopy.updateVersionPairTemplate, {
                    current: currentVersion,
                    latest: release.latestVersion,
                  })
                : `v${release.latestVersion}`}
            </span>
          </div>

          {release.notesSummary.length > 0 ? (
            <ul className="m-0 max-h-[24vh] list-disc space-y-1.5 overflow-y-auto pr-1.5 pl-5 font-[family-name:var(--font-body-serif)] text-[0.9rem] font-normal leading-[1.65] text-[var(--ink-primary)]">
              {release.notesSummary.map((line, idx) => (
                <li key={idx}>{line}</li>
              ))}
            </ul>
          ) : null}

          <p className="m-0 border border-dashed border-[var(--border-control)] bg-[var(--bg-whisper)] p-3 leading-[1.65] text-[var(--ink-secondary)]">
            {isAndroid
              ? mobileAppCopy.updateDialogAndroidHint
              : isIos
                ? mobileAppCopy.updateDialogIosHint
                : mobileAppCopy.updateDialogDesktopHint}
          </p>

          <div className="flex flex-col gap-2.5 pt-1">
            <ArictiaButton
              type="button"
              tone="zone"
              disabled={preparing}
              onClick={() => {
                if (primary.url) {
                  void startDirectDownload(primary);
                } else {
                  openWebPage(release.releaseUrl);
                }
              }}
            >
              <span className="inline-flex items-center gap-1.5">
                <Icon name={primary.url ? "download" : "arrow-up-right"} size={14} />
                <span>
                  {primaryActionText}
                  {!preparing && primary.url && primary.sizeLabel ? `（${primary.sizeLabel}）` : ""}
                </span>
              </span>
            </ArictiaButton>

            {desktop ? (
              <SecondaryDownloadButton
                option={android}
                onDownload={(opt) => void startDirectDownload(opt)}
              />
            ) : null}
            {isDesktop ? (
              <SecondaryDownloadButton
                option={ios}
                onDownload={(opt) => void startDirectDownload(opt)}
              />
            ) : null}
            {otherBuilds.length > 0 ? (
              <details>
                <summary className="min-h-11 min-w-11 cursor-pointer py-3">其他桌面版本</summary>
                <div className="flex flex-col gap-2.5">
                  {otherBuilds.map((option) => (
                    <SecondaryDownloadButton
                      key={option.platform}
                      option={option}
                      onDownload={(opt) => void startDirectDownload(opt)}
                    />
                  ))}
                </div>
              </details>
            ) : null}

            {canonicalPrimaryUrl ? (
              <div className="flex flex-col gap-2 border border-[var(--border-hair)] bg-[var(--bg-whisper)] px-3 py-2.5">
                <span className="font-[family-name:var(--font-ui)] text-[12px] leading-[1.5] font-medium text-[var(--ink-muted)]">
                  {mobileAppCopy.updateDialogFallbackHint}
                </span>
                <code
                  id={copyTargetId}
                  className="block select-all break-all font-[family-name:var(--font-mono)] text-[11.5px] leading-[1.45] text-[var(--ink-primary)]"
                >
                  {canonicalPrimaryUrl}
                </code>
                <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                  <PaperButton
                    type="button"
                    variant="secondary"
                    data-copied={copyState === "copied" ? "" : undefined}
                    data-failed={copyState === "failed" ? "" : undefined}
                    onClick={() => void handleCopyDirectLink()}
                  >
                    <Icon name={copyState === "copied" ? "check" : "copy"} size={13} />
                    <span>{mobileAppCopy.updateDialogCopyLinkAction}</span>
                  </PaperButton>
                  {isDirectDownloadApiPath(primary.url) &&
                  (release.platformAssets?.[primary.platform]?.byteSize ?? 0) <=
                    96 * 1024 * 1024 ? (
                    <PaperButton
                      type="button"
                      variant="secondary"
                      onClick={() => openWebPage(canonicalPrimaryUrl + "?relay=1")}
                    >
                      {mobileAppCopy.updateDialogRelayAction}
                    </PaperButton>
                  ) : null}
                  <span
                    role="status"
                    aria-live="polite"
                    className={`font-[family-name:var(--font-ui)] text-[12px] font-medium transition-opacity duration-150 motion-reduce:transition-none ${
                      copyStatusText ? "opacity-100" : "opacity-0"
                    } ${
                      copyState === "failed"
                        ? "text-[var(--accent-vermilion-ink)]"
                        : "text-[var(--ink-secondary)]"
                    }`}
                  >
                    {copyStatusText}
                  </span>
                </div>
              </div>
            ) : null}

            <div className="grid grid-cols-2 gap-2">
              <PaperButton
                type="button"
                variant="secondary"
                onClick={() => openWebPage(release.releaseUrl)}
              >
                <Icon name="arrow-up-right" size={13} />
                <span>{mobileAppCopy.updateOpenGithubAction}</span>
              </PaperButton>
              <PaperButton
                type="button"
                variant="secondary"
                onClick={() => {
                  if (isNative) {
                    try {
                      window.localStorage.setItem(IGNORED_VERSION_KEY, release.latestVersion);
                    } catch {
                      // Ignore
                    }
                  }
                  closeDialog();
                }}
              >
                {isNative
                  ? mobileAppCopy.updateDialogIgnoreAction
                  : mobileAppCopy.updateDialogLaterAction}
              </PaperButton>
            </div>
          </div>
        </div>
      ) : null}
    </PaperDialog>
  );
}

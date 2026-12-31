import { readFileSync } from "node:fs";
import { relative } from "node:path";
import { runInNewContext } from "node:vm";
import * as ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_UPDATE_PREFS,
  useAppUpdater,
} from "../apps/client/src/features/update/useAppUpdater";
import { getClientPort, type ClientPort } from "../apps/client/src/ports/client-port";
import type {
  AppUpdateDownloadProgress,
  AppUpdateInfo,
  AppUpdatePrefs,
} from "../apps/client/src/ports/types";

const updateDir = new URL("../apps/client/src/features/update/", import.meta.url);
const modal = readFileSync(new URL("AppUpdateModal.tsx", updateDir), "utf8");
const hook = readFileSync(new URL("useAppUpdater.ts", updateDir), "utf8");
const css = readFileSync(new URL("update.css", updateDir), "utf8");

const release = {
  status: "available",
  currentVersion: "3.3.0",
  latestVersion: "3.3.1",
  hasUpdate: true,
  tagName: "app-v3.3.1",
  title: "更新",
  notesSummary: [],
  publishedAt: null,
  downloadUrl: "/update.apk",
  releaseUrl: "/release",
  platform: "android",
  fileName: "update.apk",
  canInAppDownload: true,
} satisfies AppUpdateInfo;

// The Node suite needs only a mount and explicit re-renders with the same port.
const slots: unknown[] = [];
let cursor = 0;
let mounting = false;

vi.mock("react", () => ({
  useRef(current: unknown) {
    const index = cursor++;
    if (mounting) slots[index] = { current };
    return slots[index];
  },
  useState(initial: unknown) {
    const index = cursor++;
    if (mounting) slots[index] = initial;
    const set = (value: unknown) => {
      slots[index] = value;
    };
    return [slots[index], set];
  },
  useEffect(effect: () => void) {
    if (mounting) effect();
  },
}));

const downloaded = {
  downloaded: true,
  version: release.latestVersion,
  fileName: release.fileName,
  savedPath: "/saved/update.apk",
  byteSize: 100,
  sha256: "abc",
  sha256Verified: true,
};

const hour = 3_600_000;
const startupDelay = 2500;
const now = 48 * hour;

function mountUpdater(prefs: Partial<AppUpdatePrefs>, target: AppUpdateInfo = release) {
  vi.useFakeTimers({ now: now - startupDelay });
  vi.stubGlobal("window", { setTimeout, clearTimeout });
  const port = {
    ...getClientPort(),
    getAppUpdatePrefs: async () => ({ ...DEFAULT_UPDATE_PREFS, ...prefs }),
    saveAppUpdatePrefs: vi.fn(async (patch: Partial<AppUpdatePrefs>) => ({
      ...DEFAULT_UPDATE_PREFS,
      ...prefs,
      ...patch,
    })),
    checkForAppUpdate: vi.fn<ClientPort["checkForAppUpdate"]>(async () => target),
    downloadAppUpdate: vi.fn<NonNullable<ClientPort["downloadAppUpdate"]>>(),
    installAppUpdate: vi.fn<NonNullable<ClientPort["installAppUpdate"]>>(),
  } satisfies ClientPort;
  const onOpenExternalUrl = vi.fn();
  const options = { port, onNotify: vi.fn(), onOpenExternalUrl };

  function Updater() {
    cursor = 0;
    return useAppUpdater(options);
  }

  mounting = true;
  Updater();
  mounting = false;
  return { port, render: Updater, onOpenExternalUrl };
}

afterEach(() => {
  slots.length = 0;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("useAppUpdater", () => {
  it("checks every six hours by default and requires opt-in for downloads", () => {
    expect(DEFAULT_UPDATE_PREFS).toMatchObject({
      autoCheckOnLaunch: true,
      autoUpdateEnabled: false,
      checkIntervalHours: 6,
      lastCheckedAtMs: 0,
      ignoredVersion: null,
    });
  });

  it.each([
    { label: "one millisecond early", elapsed: 2 * hour - 1, runs: false },
    { label: "exactly due", elapsed: 2 * hour, runs: true },
    { label: "overdue", elapsed: 2 * hour + 1, runs: true },
    { label: "clock moved backwards", elapsed: -1, runs: true },
  ])("honors the configured startup interval when $label", async ({ elapsed, runs }) => {
    const { port, render } = mountUpdater({
      checkIntervalHours: 2,
      lastCheckedAtMs: now - elapsed,
    });
    await vi.advanceTimersByTimeAsync(startupDelay);
    expect(port.checkForAppUpdate.mock.calls).toEqual(runs ? [[false]] : []);
    const success = {
      lastCheckedAtMs: now,
      lastAttemptAtMs: now,
      lastSuccessAtMs: now,
      consecutiveFailures: 0,
      lastErrorCode: null,
      nextRetryAtMs: 0,
    };
    expect(port.saveAppUpdatePrefs.mock.calls).toEqual(runs ? [[success]] : []);
    expect(render().modalOpen).toBe(runs);
    expect(port.downloadAppUpdate).not.toHaveBeenCalled();
  });

  it("skips a disabled launch even on first run, but allows a manual check", async () => {
    const { port, render } = mountUpdater({ autoCheckOnLaunch: false });
    await vi.advanceTimersByTimeAsync(startupDelay);
    expect(port.checkForAppUpdate).not.toHaveBeenCalled();
    await render().checkForUpdate(true);
    expect(port.checkForAppUpdate).toHaveBeenCalledWith(true);
    expect(render().modalOpen).toBe(true);
  });

  it("shows an ignored release on immediate manual recheck only", async () => {
    const { port, render } = mountUpdater({ ignoredVersion: release.latestVersion });
    await vi.advanceTimersByTimeAsync(startupDelay);
    expect(port.checkForAppUpdate.mock.calls).toEqual([[false]]);
    expect(render().modalOpen).toBe(false);

    await render().checkForUpdate(true);
    expect(port.checkForAppUpdate.mock.calls).toEqual([[false], [true]]);
    expect(render().modalOpen).toBe(true);
    expect(render().prefs.ignoredVersion).toBe(release.latestVersion);
  });

  it.each([{ platform: "iOS" }, { fileName: "update.IPA" }])(
    "keeps %o external even with automatic downloads enabled",
    async (overrides) => {
      const { port, render, onOpenExternalUrl } = mountUpdater(
        { autoUpdateEnabled: true },
        { ...release, ...overrides },
      );
      await vi.advanceTimersByTimeAsync(startupDelay);
      expect(render().downloadFallback).toBe(true);
      expect(onOpenExternalUrl).not.toHaveBeenCalled();
      await render().startDownload();
      expect(onOpenExternalUrl).toHaveBeenCalledWith(release.downloadUrl);
      expect(port.downloadAppUpdate).not.toHaveBeenCalled();
    },
  );

  it("falls back to the direct link when verification fails", async () => {
    const { port, render, onOpenExternalUrl } = mountUpdater({});
    port.downloadAppUpdate.mockResolvedValue({ ...downloaded, sha256Verified: false });
    await vi.advanceTimersByTimeAsync(startupDelay);
    await render().startDownload();
    expect(render().downloadFallback).toBe(true);
    expect(render().downloadedPath).toBeNull();
    await render().installDownloaded();
    expect(port.installAppUpdate).not.toHaveBeenCalled();
    await render().startDownload();
    expect(onOpenExternalUrl).toHaveBeenCalledWith(release.downloadUrl);
    expect(port.downloadAppUpdate).toHaveBeenCalledOnce();
  });

  it("offers a permission retry after a verified automatic download", async () => {
    const { port, render } = mountUpdater({ autoUpdateEnabled: true });
    port.downloadAppUpdate.mockResolvedValue(downloaded);
    await vi.advanceTimersByTimeAsync(startupDelay);
    expect(port.downloadAppUpdate).toHaveBeenCalledOnce();
    expect(render().downloadProgress?.phase).toBe("ready");
    expect(render().downloadedVersion).toBe(release.latestVersion);
    port.installAppUpdate
      .mockResolvedValueOnce({ launched: false, needsPermission: true })
      .mockResolvedValueOnce({ launched: true });
    await render().installDownloaded();
    expect(port.installAppUpdate).toHaveBeenCalledWith("/saved/update.apk");
    expect(render().installNeedsPermission).toBe(true);
    expect(render().modalOpen).toBe(true);
    await render().installDownloaded();
    expect(render().installNeedsPermission).toBe(false);
    expect(render().modalOpen).toBe(false);
  });
});

describe("AppUpdateModal", () => {
  // Ignore comments and formatting while keeping each assertion scoped to its own element.
  const tree = ts.createSourceFile("AppUpdateModal.tsx", modal, ts.ScriptTarget.Latest, true);
  const printer = ts.createPrinter({ removeComments: true });
  const compact = (text: string) => text.replace(/\s+/g, "").replace(/,(?=[)}])/g, "");
  const code = compact(printer.printFile(tree));
  const elements: (ts.JsxElement | ts.JsxSelfClosingElement)[] = [];

  function visit(node: ts.Node) {
    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) elements.push(node);
    ts.forEachChild(node, visit);
  }
  visit(tree);

  function propsOf(tag: string, text?: string) {
    const element = elements.find((node) => {
      const opening = ts.isJsxElement(node) ? node.openingElement : node;
      if (opening.tagName.getText() !== tag) return false;
      if (!text || opening.getText().includes(text)) return true;
      return (
        ts.isJsxElement(node) &&
        node.children.some((child) => ts.isJsxText(child) && child.text.trim() === text)
      );
    });
    if (!element) throw new Error(`Missing ${tag} ${text ?? ""}`);
    const opening = ts.isJsxElement(element) ? element.openingElement : element;
    const props: Record<string, string> = {};
    for (const attr of opening.attributes.properties) {
      if (!ts.isJsxAttribute(attr) || !attr.initializer) continue;
      const value = attr.initializer;
      const key = attr.name.getText();
      props[key] = ts.isStringLiteral(value) ? value.text : compact(value.getText());
    }
    return props;
  }

  it("uses the shared dialog, filters highlights and treats Back as a reminder", () => {
    expect(propsOf("WarmDialog")).toMatchObject({
      open: "{modalOpen}",
      onClose: "{remindLater}",
    });
    expect(code).toContain("useBackHandler(modalOpen&&info?.hasUpdate===true,remindLater)");
    expect(code).toContain("readerCopy(line)");
    expect(code).toContain(".filter(isHighlight)");
    expect(propsOf("button", "稍后提醒")["onClick"]).toBe("{remindLater}");
    const ignore = propsOf("button", "忽略此版本");
    expect(ignore["onClick"]).toContain("ignoreVersion(info.latestVersion)");
  });

  it.each([
    ["启动时自动检查更新", "autoCheckOnLaunch"],
    ["发现新版本自动下载更新", "autoUpdateEnabled"],
  ])("connects the %s switch to its own preference", (label, key) => {
    const props = propsOf("WarmSwitch", label);
    expect(props["label"]).toBe(label);
    expect(props["checked"]).toBe(`{prefs.${key}}`);
    expect(props["onCheckedChange"]).toContain(`updatePrefs({${key}})`);
  });

  it("shows native progress for downloads and makes verification indeterminate", () => {
    expect(propsOf("progress")).toMatchObject({
      max: "{100}",
      value: "{percent}",
      "aria-label": "{label}",
    });
    expect(propsOf("div", "aria-live")).toMatchObject({ role: "status", "aria-live": "polite" });
    expect(propsOf("DownloadStatus")["progress"]).toBe("{downloadProgress}");
    expect(code).toContain('progress.phase==="verifying"');
    expect(code).toContain('downloadProgress?.phase==="downloading"');
    expect(code).toContain('downloadProgress?.phase==="verifying"');
    expect(code).toMatch(/!verifying&&total>0\?[^:]+:undefined/);
    expect(code).toMatch(/downloadProgress\.phase==="downloading"&&\(?<button/);
    expect(propsOf("button", "取消下载")["onClick"]).toBe("{updater.cancelDownload}");
    expect(code).toContain("正在校验安装包完整性");
  });

  it("limits installation to a matching package and explains permission recovery", () => {
    expect(code).toContain("!external&&downloadedPath&&downloadedVersion===info.latestVersion");
    expect(code).toMatch(/ready\?\(?<>.*?已完成完整性校验/);
    expect(code).toMatch(/onClick=\{updater\.installDownloaded\}[^>]*>\{installLabel\}/);
    expect(code).toContain('installNeedsPermission?"重新尝试安装"');
    expect(code).toContain("请在系统设置中允许安装");
  });

  it("offers a copyable direct link for sideloads and failed downloads", () => {
    expect(code).toContain('platform==="ios"||downloadFallback');
    expect(code).toContain("侧载工具");
    expect(code).toMatch(/platform!=="ios"&&\(?<WarmSwitch/);
    expect(code).toMatch(/external&&info\.downloadUrl&&\(?<DownloadLink/);
    expect(propsOf("DownloadLink")["url"]).toBe("{info.downloadUrl}");
    expect(propsOf("button", "复制下载链接")["onClick"]).toBe("{copy}");
    expect(code).toContain("navigator.clipboard.writeText(url)");
    expect(code).toContain("请选中上方链接，手动复制");
  });
});

describe("update copy", () => {
  // Reuse the verifier's JSX and CSS scanners without running its repository-wide CLI.
  // Imports and the release-note rejection regexes are not reader-facing strings.
  const script = new URL("../scripts/verify-client-copy.mjs", import.meta.url);
  const verifier = readFileSync(script, "utf8");
  const rules = verifier.slice(
    verifier.search(/\bconst\s+corruption\s*=/),
    verifier.search(/\bfunction\s+scan\s*\(/),
  );

  it.each([
    ["AppUpdateModal.tsx", modal],
    ["useAppUpdater.ts", hook],
    ["update.css", css],
  ])("has no forbidden reader copy in %s", (file, source) => {
    const errors: string[] = [];
    const scan = file.endsWith(".css") ? "scanCss" : "scanSource";
    runInNewContext(`${rules}\n${scan}(file, source);`, {
      ts,
      TextDecoder,
      relative,
      root: ".",
      console: { error: (message: string) => errors.push(message) },
      file,
      source,
    });
    expect(errors).toEqual([]);
  });
});

describe("update.css", () => {
  const styles = css.replace(/\/\*[\s\S]*?\*\//g, "");

  it("uses theme colors and avoids forbidden overrides and breakpoints", () => {
    expect(styles).not.toMatch(/#[0-9a-f]{3,8}/i);
    expect(styles).not.toMatch(/!\s*important\b/i);
    expect(styles).not.toMatch(/font-weight\s*:\s*800\b/i);
    expect(styles).not.toMatch(/\bmd\\?:/);
    expect(styles).not.toMatch(/color-mix\s*\((?!\s*in\s+oklab\s*,)/i);
  });

  it("keeps WebKit and Firefox progress pseudo-elements in independent rules", () => {
    const selectors = styles.toLowerCase().match(/[^{}]+(?=\{)/g) ?? [];
    const webkit = "::-webkit-progress-value";
    const firefox = "::-moz-progress-bar";
    expect(selectors.some((selector) => selector.includes(webkit))).toBe(true);
    expect(selectors.some((selector) => selector.includes(firefox))).toBe(true);
    for (const selector of selectors) {
      if (selector.includes(webkit)) expect(selector).not.toContain(firefox);
    }
  });

  it("adjusts the indeterminate progress animation for reduced motion", () => {
    const reduced = styles.match(
      /@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)\s*\{((?:[^{}]|\{[^{}]*\})*)\}/i,
    );
    expect(reduced?.[1]).toMatch(
      /\.update-progress:indeterminate\s*\{[^}]*animation(?:-duration)?\s*:/i,
    );
  });
});

// The browser and native adapters share a cached port. Resolve it afresh for each runtime.
vi.mock("../apps/client/src/lib/browserFonts", () => ({ browserFonts: () => ({}) }));
vi.mock("../apps/client/src/lib/bookTypography", () => ({}));
vi.mock("@powlshaw/contracts", () => ({}));
vi.mock("@/reader/mark-ranges", () => ({}));

type Receive = (event: { payload: AppUpdateDownloadProgress }) => void;
const invoke = vi.fn();
const listen = vi.fn<(event: string, receive: Receive) => Promise<() => void>>();
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen }));

describe("ClientPort app updates", () => {
  const input = {
    version: release.latestVersion,
    fileName: release.fileName,
    downloadUrl: release.downloadUrl,
  };

  it("persists browser choices without claiming to download or install a package", async () => {
    vi.resetModules();
    const storage = new Map<string, string>();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
      },
    });
    const client = await import("../apps/client/src/ports/client-port");
    const port = client.getClientPort();
    await port.saveAppUpdatePrefs!({ autoCheckOnLaunch: false, checkIntervalHours: 2 });
    await port.saveAppUpdatePrefs!({ ignoredVersion: input.version });
    expect(await port.getAppUpdatePrefs!()).toMatchObject({
      autoCheckOnLaunch: false,
      checkIntervalHours: 2,
      ignoredVersion: input.version,
    });
    expect(await port.downloadAppUpdate!(input)).toMatchObject({
      version: input.version,
      fileName: input.fileName,
      downloaded: false,
      sha256Verified: false,
      savedPath: "",
    });
    expect(await port.cancelAppUpdateDownload!()).toEqual({ cancelled: false });
    expect(await port.installAppUpdate!()).toEqual({ launched: false });
    const listener = vi.fn();
    const unsubscribe = port.onAppUpdateProgress!(listener);
    unsubscribe();
    expect(listener).not.toHaveBeenCalled();
  });

  it("routes each native operation to the corresponding Tauri command or event", async () => {
    vi.resetModules();
    vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
    const client = await import("../apps/client/src/ports/client-port");
    const port = client.getClientPort();
    const prefs = { autoUpdateEnabled: true };
    await port.getAppUpdatePrefs!();
    await port.saveAppUpdatePrefs!(prefs);
    await port.downloadAppUpdate!(input);
    await port.cancelAppUpdateDownload!();
    await port.installAppUpdate!("/saved/update.apk");
    expect(invoke.mock.calls).toEqual([
      ["app_get_update_prefs", undefined],
      ["app_save_update_prefs", { prefs }],
      ["app_download_update", { input }],
      ["app_cancel_update_download", undefined],
      ["app_install_update", { savedPath: "/saved/update.apk" }],
    ]);

    const unlisten = vi.fn();
    listen.mockResolvedValueOnce(unlisten);
    const listener = vi.fn();
    const unsubscribe = port.onAppUpdateProgress!(listener);
    await vi.waitFor(() =>
      expect(listen).toHaveBeenCalledWith("ps-app-update-progress", expect.any(Function)),
    );
    const receive = listen.mock.calls[0]![1];
    const payload = {
      version: input.version,
      phase: "verifying",
      downloadedBytes: 100,
      totalBytes: 100,
      bytesPerSec: 0,
    } satisfies AppUpdateDownloadProgress;
    receive({ payload });
    unsubscribe();
    receive({ payload });
    expect(listener.mock.calls).toEqual([[payload]]);
    await vi.waitFor(() => expect(unlisten).toHaveBeenCalledOnce());
  });
});

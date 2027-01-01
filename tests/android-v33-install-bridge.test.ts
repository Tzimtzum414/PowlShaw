import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ClientPort } from "../apps/client/src/ports/client-port";
import type {
  AppUpdateDownloadProgress,
  AppUpdateInstallResult,
  AppUpdatePrefs,
  ByosSyncPolicy,
  ByosSyncProgress,
} from "../apps/client/src/ports/types";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const android = "apps/client/src-tauri/gen/android/app/src/main";

function source(path: string) {
  return readFileSync(resolve(root, path), "utf8");
}

function xml(path: string) {
  return source(`${android}/${path}`).replace(/<!--[\s\S]*?-->/g, "");
}

// Keep attributes on their own element, even when multiple filters/providers exist.
function elements(text: string, tag: string) {
  const pattern = new RegExp(
    String.raw`<${tag}(?=[\s/>])([^>]*?)(?:/>|>([\s\S]*?)</${tag}\s*>)`,
    "g",
  );
  const attribute = /\sandroid:([\w.-]+)\s*=\s*(["'])(.*?)\2/g;
  return Array.from(text.matchAll(pattern), ([, attrs = "", body = ""]) => ({
    body,
    attrs: Object.fromEntries(
      Array.from(attrs.matchAll(attribute), (match) => [match[1]!, match[3]!] as const),
    ),
  }));
}

describe("Android installer manifest", () => {
  const manifest = xml("AndroidManifest.xml");
  const [application] = elements(manifest, "application");

  it("requests network and package installation without broad storage access", () => {
    const permissions = elements(manifest, "uses-permission").map(({ attrs }) => attrs.name);
    expect(permissions).toContain("android.permission.INTERNET");
    expect(permissions).toContain("android.permission.REQUEST_INSTALL_PACKAGES");
    expect(manifest).not.toMatch(
      /android\.permission\.(?:(?:MANAGE|READ|WRITE)_EXTERNAL_STORAGE|READ_MEDIA_\w+)/,
    );
  });

  it("retains app safeguards and the MainActivity OAuth callback", () => {
    expect(application?.attrs).toMatchObject({
      allowBackup: "false",
      enableOnBackInvokedCallback: "true",
    });
    const main = elements(application!.body, "activity").find(
      ({ attrs }) => attrs.name === ".MainActivity",
    );
    expect(main?.attrs.exported).toBe("true");
    const callback = elements(main!.body, "intent-filter").find(({ body }) =>
      elements(body, "data").some(
        ({ attrs }) =>
          attrs.scheme === "com.powlshaw.app" && attrs.host === "oauth" && attrs.path === "/gdrive",
      ),
    );
    expect(callback).toBeDefined();
    expect(elements(callback!.body, "action").map(({ attrs }) => attrs.name)).toContain(
      "android.intent.action.VIEW",
    );
    const categories = elements(callback!.body, "category").map(({ attrs }) => attrs.name);
    expect(categories).toContain("android.intent.category.DEFAULT");
    expect(categories).toContain("android.intent.category.BROWSABLE");
  });

  it("grants individual URIs from the private FileProvider and its own paths resource", () => {
    const providers = elements(application!.body, "provider").filter(
      ({ attrs }) => attrs.name === "androidx.core.content.FileProvider",
    );
    expect(providers).toHaveLength(1);
    expect(providers[0]!.attrs).toMatchObject({
      authorities: "${applicationId}.fileprovider",
      exported: "false",
      grantUriPermissions: "true",
    });
    const metadata = elements(providers[0]!.body, "meta-data").find(
      ({ attrs }) => attrs.name === "android.support.FILE_PROVIDER_PATHS",
    );
    expect(metadata?.attrs.resource).toBe("@xml/file_paths");
  });

  it("exposes exactly the two cache subdirectories", () => {
    const paths = xml("res/xml/file_paths.xml");
    const tags = paths.matchAll(/<([^/?!\s>]+)([^>]*)>/g);
    expect(tags.next().value?.[1]).toBe("paths");
    const entries = Array.from(tags, ([, tag, attrs = ""]) => {
      const path = /\spath\s*=\s*(["'])(.*?)\1/.exec(attrs)?.[2];
      return `${tag}:${path}`;
    });
    expect(entries.sort()).toEqual(["cache-path:share/", "cache-path:updates/"]);
  });
});

function withoutComments(text: string) {
  return text.replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, "$1");
}

describe("SystemChromePlugin.installApk", () => {
  const pluginPath = `${android}/java/com/powlshaw/app/SystemChromePlugin.kt`;
  const plugin = withoutComments(source(pluginPath));
  const verifier = withoutComments(source("scripts/verify-android-release-apk.mjs"));
  // Stop at the command's closing brace so exportBackup cannot satisfy an installer check.
  const command = /^([ \t]*)@Command\s+fun installApk\(invoke: Invoke\)\s*\{([\s\S]*?)^\1\}/m;
  const install = command.exec(plugin)?.[2]?.replace(/\s+/g, " ") ?? "";

  it("reuses BackupArgs and checks every @InvokeArg against the DEX gate", () => {
    expect(install).toContain("val args = invoke.parseArgs(BackupArgs::class.java)");
    const classes = plugin.matchAll(/@InvokeArg\s+(?:\w+\s+)*class\s+(\w+)/g);
    const args = Array.from(classes, (match) => match[1]);
    expect(args).toHaveLength(plugin.match(/@InvokeArg\b/g)?.length ?? 0);
    expect(args).toContain("BackupArgs");
    const list = /const required\s*=\s*\[([\s\S]*?)\]\.map\(/.exec(verifier)?.[1] ?? "";
    const required = Array.from(list.matchAll(/"([\w$]+)"/g), (m) => m[1]);
    expect(required).toContain("SystemChromePlugin");
    expect(required).toContain("BackupArgs");
    expect(args.filter((name) => !required.includes(name))).toEqual([]);
    expect(verifier).toContain('"Lcom/powlshaw/app/" + name + ";"');
    expect(verifier).toContain("required.filter((c) => !classes.has(c))");
    expect(verifier).toMatch(/if \(missing\.length\) errors\.push\(/);
  });

  it("requires a regular APK directly in the canonical updates directory", () => {
    const [checks] = install.split("val needsPermission");
    expect(checks).toContain("val apk = File(args.path).canonicalFile");
    expect(checks).toContain('val updatesDir = File(appContext.cacheDir, "updates").canonicalFile');
    expect(checks).toContain(
      'require(updatesDir == File(appContext.cacheDir.canonicalFile, "updates"))',
    );
    expect(checks).toContain(
      "require(apk.parentFile == updatesDir && apk.isFile && " +
        'apk.extension.equals("apk", ignoreCase = true) && apk.length() >= 1024L)',
    );
  });

  it("routes denied installs on Android O and later to this app's settings", () => {
    const normalized = install.replace("Build.VERSION_CODES.O ", "26 ");
    expect(normalized).toContain(
      "val needsPermission = Build.VERSION.SDK_INT >= 26 && " +
        "!appContext.packageManager.canRequestPackageInstalls()",
    );
    expect(install).toContain(
      "val intent = if (needsPermission) { " +
        "Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, " +
        'Uri.parse("package:${appContext.packageName}"))',
    );
  });

  it("opens the verified APK using a read-only content URI in the allowed branch", () => {
    const [, allowed] = install.split("} else {");
    expect(allowed).toContain(
      "val uri = FileProvider.getUriForFile(appContext, " +
        '"${appContext.packageName}.fileprovider", apk)',
    );
    expect(allowed).toContain("Intent(Intent.ACTION_VIEW)");
    expect(allowed).toContain('setDataAndType(uri, "application/vnd.android.package-archive")');
    expect(allowed).toContain(
      "addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)",
    );
    expect(install).not.toContain("FLAG_GRANT_WRITE_URI_PERMISSION");
    expect(install).not.toContain("Uri.fromFile");
  });

  it("rejects installer failures but reports denied permission if settings cannot open", () => {
    const launch = "mainHandler.post { try { appContext.startActivity(intent) }";
    const [beforeResolve, result] = install.split("invoke.resolve(JSObject().apply {");
    expect(beforeResolve).toContain(launch);
    const handler = beforeResolve?.split(launch)[1]?.trim();
    expect(handler).toMatch(/^catch \(\w+: Exception\) \{ if \(!needsPermission\) \{/);
    expect(handler).toMatch(/\{ invoke\.reject\("[^"]+"\) return@post \} \}$/);
    expect(result).toContain('put("launched", !needsPermission)');
    expect(result).toContain('put("needsPermission", needsPermission)');
  });
});

type Receive = (event: { payload: unknown }) => void;
const { invoke, listen } = vi.hoisted(() => ({
  invoke: vi.fn<(command: string, args?: Record<string, unknown>) => Promise<unknown>>(),
  listen: vi.fn<(channel: string, receive: Receive) => Promise<() => void>>(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen }));
vi.mock("../apps/client/src/lib/browserFonts", () => ({ browserFonts: () => ({}) }));
vi.mock("../apps/client/src/lib/bookTypography", () => ({ applyBookTypographyPatch: vi.fn() }));
vi.mock("@/reader/mark-ranges", () => ({ verifiedSpans: vi.fn() }));

// These methods are optional for legacy ports, but both v3.3 adapters must provide them.
const methods = [
  "getAppUpdatePrefs",
  "saveAppUpdatePrefs",
  "downloadAppUpdate",
  "cancelAppUpdateDownload",
  "installAppUpdate",
  "onAppUpdateProgress",
  "setAppForegroundState",
  "cancelByosSync",
  "syncByosBook",
  "batchUpdateByosBooks",
  "auditByosCloud",
  "pruneByosOrphans",
  "listByosHistory",
  "resolveAllByosConflicts",
  "onByosSyncProgress",
] as const satisfies readonly (keyof ClientPort)[];

type V33Port = ClientPort & Required<Pick<ClientPort, (typeof methods)[number]>>;

function assertV33Port(port: ClientPort): asserts port is V33Port {
  for (const name of methods) {
    if (typeof port[name] !== "function") throw new Error(`Missing ClientPort.${name}`);
  }
}

// getClientPort caches the first adapter, so select the runtime before each fresh import.
async function client(
  runtime: "native" | "browser",
  storage = new Map<string, string>(),
): Promise<V33Port> {
  vi.resetModules();
  vi.stubGlobal("window", {
    ...(runtime === "native" ? { __TAURI_INTERNALS__: {} } : {}),
    location: { hostname: "localhost" },
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    },
  });
  const { getClientPort } = await import("../apps/client/src/ports/client-port");
  const port = getClientPort();
  assertV33Port(port);
  return port;
}

afterEach(() => {
  vi.unstubAllGlobals();
  invoke.mockReset();
  listen.mockReset();
});

const download = {
  downloadUrl: "https://example.invalid/update.apk",
  version: "3.3.1",
  fileName: "update.apk",
  byteSize: 2048,
  sha256: null,
};

describe("native ClientPort IPC", () => {
  it("forwards update options and uses a null path for the last download", async () => {
    const port = await client("native");
    const prefs = { autoUpdateEnabled: true, checkIntervalHours: 6 };
    const savedPath = "updates/update.apk";
    invoke.mockResolvedValueOnce({ currentVersion: "3.3.0", latestVersion: download.version });
    await expect(port.checkForAppUpdate(true)).resolves.toMatchObject({
      status: "available",
      hasUpdate: true,
    });
    await port.getAppUpdatePrefs();
    await port.saveAppUpdatePrefs(prefs);
    await port.downloadAppUpdate(download);
    await port.cancelAppUpdateDownload();
    const denied: AppUpdateInstallResult = { launched: false, needsPermission: true };
    invoke.mockResolvedValueOnce(denied);
    await expect(port.installAppUpdate(savedPath)).resolves.toEqual(denied);
    await port.installAppUpdate();
    await port.setAppForegroundState(false);
    await port.openExternalUrl(download.downloadUrl);
    expect(invoke.mock.calls).toStrictEqual([
      ["app_check_update", { fresh: true }],
      ["app_get_update_prefs", undefined],
      ["app_save_update_prefs", { prefs }],
      ["app_download_update", { input: download }],
      ["app_cancel_update_download", undefined],
      ["app_install_update", { savedPath }],
      ["app_install_update", { savedPath: null }],
      ["app_set_foreground_state", { active: false }],
      ["app_open_external_url", { url: download.downloadUrl }],
    ]);
  });

  it("passes manual and automatic triggers with conservative network detection", async () => {
    const port = await client("native");
    await port.triggerByosSync();
    await port.triggerByosSync("manual");
    await port.triggerByosSync("auto_launch");
    await port.triggerByosSync("auto_debounced");
    expect(invoke.mock.calls).toHaveLength(4);
    for (const call of invoke.mock.calls) {
      expect(call[0]).toBe("byos_trigger_sync");
    }
    expect(invoke.mock.calls.map((call) => call[1])).toStrictEqual(
      ["manual", "manual", "auto_launch", "auto_debounced"].map((trigger) => ({
        trigger,
        automatic: trigger !== "manual",
        networkType: "unknown",
      })),
    );
  });

  it("maps sync policy, book management, audit, history and conflict commands", async () => {
    const port = await client("native");
    const policy: ByosSyncPolicy = {
      syncReadingData: true,
      syncNotes: true,
      syncPreferences: false,
      syncBookFiles: true,
      excludedBookIds: [],
      autoSyncMode: "smart",
      syncConcurrency: 2,
    };
    const bookIds = ["a", "b"];
    const input = { provider: "webdav" } as const;
    await port.testByosConnection(input);
    await port.configureByos(input);
    await port.getByosStatus();
    await port.updateByosPolicy(policy);
    await port.listByosContent();
    await port.deleteByosCloudBook("a");
    await port.cancelByosSync();
    await port.syncByosBook("b");
    await port.batchUpdateByosBooks(bookIds, "delete_cloud");
    await port.auditByosCloud();
    await port.pruneByosOrphans();
    await port.listByosHistory();
    await port.resolveAllByosConflicts("keep_both");
    await port.resolveByosConflict("c", "keep_local");
    await port.disconnectByos();
    expect(invoke.mock.calls).toStrictEqual([
      ["byos_test_connection", { input }],
      ["byos_configure", { input }],
      ["byos_get_status", undefined],
      ["byos_update_policy", { policy }],
      ["byos_list_content", undefined],
      ["byos_delete_cloud_book", { bookId: "a" }],
      ["byos_cancel_sync", undefined],
      ["byos_sync_book", { bookId: "b" }],
      ["byos_batch_update_books", { bookIds, action: "delete_cloud" }],
      ["byos_audit_cloud", undefined],
      ["byos_prune_orphans", undefined],
      ["byos_list_history", undefined],
      ["byos_resolve_all_conflicts", { resolution: "keep_both" }],
      ["byos_resolve_conflict", { conflictId: "c", resolution: "keep_local" }],
      ["byos_disconnect", undefined],
    ]);
  });

  it("maps the Drive authorization aliases and pending callback", async () => {
    const port = await client("native");
    const nonce = "<REDACTED>";
    const input = { code: "<REDACTED>", nonce, syncBookFiles: false };
    await port.byosGdriveStartAuth();
    await port.startGoogleDriveAuth();
    const choices = { syncBookFiles: false, autoSyncOnLaunch: false };
    await port.startGoogleDriveAuth(choices);
    await port.startOneDriveAuth("custom", choices);
    await port.byosGdriveCancelAuth(nonce);
    await port.byosGdriveTakePendingCallback();
    invoke.mockResolvedValueOnce({ url: null });
    await expect(port.takePendingOAuthUrl()).resolves.toBe(null);
    await port.finishGoogleDriveAuth(input);
    expect(invoke.mock.calls).toStrictEqual([
      ["byos_gdrive_start_auth", undefined],
      ["byos_gdrive_start_auth", undefined],
      ["byos_gdrive_start_auth", choices],
      ["byos_onedrive_auth_start", { customClientId: "custom", ...choices }],
      ["byos_gdrive_cancel_auth", { nonce }],
      ["byos_gdrive_take_pending_callback", undefined],
      ["byos_gdrive_take_pending_callback", undefined],
      ["byos_gdrive_finish_auth", { ...input, autoSyncOnLaunch: true }],
    ]);
  });

  it("subscribes to distinct progress channels and releases both listeners", async () => {
    const port = await client("native");
    const unlisten = vi.fn();
    listen.mockResolvedValue(unlisten);
    const update = vi.fn<(event: AppUpdateDownloadProgress) => void>();
    const sync = vi.fn<(event: ByosSyncProgress) => void>();
    const stopUpdate = port.onAppUpdateProgress(update);
    const stopSync = port.onByosSyncProgress(sync);
    await vi.waitFor(() => expect(listen).toHaveBeenCalledTimes(2));
    const receivers = new Map(listen.mock.calls);
    const downloadEvent: AppUpdateDownloadProgress = {
      phase: "downloading",
      version: download.version,
      downloadedBytes: 0,
      totalBytes: download.byteSize,
      bytesPerSec: 0,
    };
    const syncEvent: ByosSyncProgress = {
      jobId: "sync",
      seq: 1,
      cancellable: true,
      lastProgressAt: 1,
      queued: false,
      phase: "auditing",
      completedItems: 0,
      totalItems: 1,
      completedBytes: 0,
      totalBytes: 0,
      bytesPerSec: 0,
      message: "",
    };
    receivers.get("ps-app-update-progress")!({ payload: downloadEvent });
    receivers.get("ps-byos-sync-progress")!({ payload: syncEvent });
    expect(update).toHaveBeenCalledWith(downloadEvent);
    expect(sync).toHaveBeenCalledWith(syncEvent);
    stopUpdate();
    stopSync();
    receivers.get("ps-app-update-progress")!({ payload: downloadEvent });
    receivers.get("ps-byos-sync-progress")!({ payload: syncEvent });
    expect(update).toHaveBeenCalledTimes(1);
    expect(sync).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(unlisten).toHaveBeenCalledTimes(2));
  });
});

const defaults: AppUpdatePrefs = {
  autoCheckOnLaunch: true,
  autoUpdateEnabled: false,
  checkIntervalHours: 24,
  lastCheckedAtMs: 0,
  ignoredVersion: null,
  lastDownloadedVersion: null,
  lastDownloadedFileName: null,
  lastDownloadedPath: null,
  lastDownloadedSha256: null,
};

describe("browser ClientPort fallback", () => {
  it("merges partial update preferences and reloads the saved values", async () => {
    const storage = new Map<string, string>();
    const port = await client("browser", storage);
    await expect(port.getAppUpdatePrefs()).resolves.toEqual(defaults);
    const patch = { autoCheckOnLaunch: false, checkIntervalHours: 8, ignoredVersion: "3.3.1" };
    await port.saveAppUpdatePrefs(patch);
    const expected = { ...defaults, ...patch, autoUpdateEnabled: true };
    const saved = await port.saveAppUpdatePrefs({ autoUpdateEnabled: true });
    expect(saved).toEqual(expected);
    const reloaded = await client("browser", storage);
    await expect(reloaded.getAppUpdatePrefs()).resolves.toEqual(expected);
  });

  it("recovers from corrupt storage and invalid preference fields", async () => {
    const key = "ps_v3_app_update_prefs";
    const storage = new Map([[key, "{"]]);
    const port = await client("browser", storage);
    await expect(port.getAppUpdatePrefs()).resolves.toEqual(defaults);
    storage.set(
      key,
      JSON.stringify({
        autoCheckOnLaunch: 0,
        autoUpdateEnabled: "true",
        checkIntervalHours: -1,
        ignoredVersion: 42,
        lastCheckedAtMs: "invalid",
        lastDownloadedPath: false,
      }),
    );
    await expect(port.getAppUpdatePrefs()).resolves.toEqual(defaults);
    const saved = await port.saveAppUpdatePrefs({ checkIntervalHours: 0 });
    expect(saved).toEqual(defaults);
  });

  it("returns usable preferences when storage writes fail", async () => {
    const storage = new Map<string, string>();
    storage.set = () => {
      throw new Error("quota exceeded");
    };
    const port = await client("browser", storage);
    await expect(port.saveAppUpdatePrefs({ autoUpdateEnabled: true })).resolves.toEqual({
      ...defaults,
      autoUpdateEnabled: true,
    });
    await expect(port.getAppUpdatePrefs()).resolves.toEqual(defaults);
  });

  it("does not download, install or start native work on a loopback preview", async () => {
    const request = vi.fn();
    vi.stubGlobal("fetch", request);
    const port = await client("browser");
    await expect(port.checkForAppUpdate(true)).resolves.toMatchObject({
      status: "unavailable",
      hasUpdate: false,
      downloadUrl: null,
    });
    await expect(port.downloadAppUpdate(download)).resolves.toEqual({
      downloaded: false,
      version: download.version,
      fileName: download.fileName,
      savedPath: "",
      byteSize: 0,
      sha256: "",
      sha256Verified: false,
    });
    await expect(port.cancelAppUpdateDownload()).resolves.toEqual({ cancelled: false });
    await expect(port.installAppUpdate("updates/update.apk")).resolves.toEqual({ launched: false });
    await expect(port.setAppForegroundState(true)).resolves.toBeUndefined();
    const progress = vi.fn();
    port.onAppUpdateProgress(progress)();
    expect(progress).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("keeps cloud management safe and empty while disconnected", async () => {
    const port = await client("browser");
    await expect(port.testByosConnection({ provider: "webdav" })).resolves.toMatchObject({
      ok: false,
    });
    const status = await port.triggerByosSync("auto_launch");
    expect(status).toMatchObject({ available: false, connected: false, pendingOps: 0 });
    await expect(port.cancelByosSync()).resolves.toEqual({
      cancelled: false,
      state: "already_finished",
    });
    const inventory = await port.listByosContent();
    expect(inventory.books).toEqual([]);
    await expect(port.syncByosBook("missing")).resolves.toEqual({ status, inventory });
    const batch = await port.batchUpdateByosBooks(["missing"], "delete_cloud");
    expect(batch).toEqual(inventory);
    const audit = await port.auditByosCloud();
    expect(audit).toMatchObject({ books: [], bookCount: 0, orphanChunkCount: 0 });
    await expect(port.pruneByosOrphans()).resolves.toEqual({
      report: { removedChunks: 0, removedMarkers: 0, freedEstimatedBytes: 0, skippedActive: 0 },
      audit,
    });
    await expect(port.listByosHistory()).resolves.toEqual({ entries: [], lastAudit: null });
    await expect(port.resolveAllByosConflicts("keep_remote")).resolves.toEqual(status);
    const progress = vi.fn();
    port.onByosSyncProgress(progress)();
    expect(progress).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  });
});

// @vitest-environment node
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  autoSyncKey,
  canSync,
  classifyCloudNetworkError,
  classifyGoogleDriveError,
  connectionStatus,
  readAutoSyncOnLaunch,
} from "../apps/client/src/features/profile/cloudPresets";
import { getClientPort } from "../apps/client/src/ports/client-port";
import type { ByosNetworkPrefs } from "../apps/client/src/ports/types";

// The web adapter initializes fonts eagerly. None of these integrations handles sync preferences.
vi.mock("../apps/client/src/lib/browserFonts", () => ({ browserFonts: () => ({}) }));
vi.mock("../apps/client/src/lib/bookTypography", () => ({ applyBookTypographyPatch: vi.fn() }));
vi.mock("@/reader/mark-ranges", () => ({ verifiedSpans: vi.fn() }));
vi.mock("@powlshaw/contracts", () => ({
  isTypographyField: vi.fn(),
  normalizeCustomMarkColor: vi.fn(),
  typographyOverrideSchema: {},
}));
vi.mock("react", () => ({ useEffect: vi.fn(), useRef: vi.fn() }));

const diagnostic = "https://example.invalid/raw?token=<REDACTED>";

describe("cloud network guidance", () => {
  const cases = [
    [["407", "PROXY", "代理"], /代理连接失败.*网络与代理.*直连.*自定义代理/],
    [["certificate", "TLS", "证书", "SSL"], /安全连接失败.*设备时间.*证书.*重新连接/],
    [["DNS", "ENOTFOUND", "域名", "EAI_AGAIN"], /无法解析.*域名.*核对服务地址.*切换网络/],
    [["timeout", "超时", "ETIMEDOUT", "timed out"], /连接超时.*检查网络.*弱网稳健模式/],
    [["429", "频繁", "Too Many Requests", "rate-limit"], /频繁.*稍后重试.*弱网稳健模式.*减少并行/],
  ] as const;

  for (const [signals, guidance] of cases) {
    it.each([...signals])("gives safe Chinese guidance for %s", (signal) => {
      const message = classifyCloudNetworkError(signal + " " + diagnostic);
      expect(message).toMatch(guidance);
      expect(message).toBe(classifyCloudNetworkError(signal));
      expect(message).not.toMatch(/https?:|example\.invalid|token|REDACTED/i);
    });
  }

  it.each(["", "1407", "4290", "unrelated " + diagnostic])(
    "leaves unknown errors to the caller (%#)",
    (detail) => {
      expect(classifyCloudNetworkError(detail)).toBe("");
    },
  );

  it("prioritizes the actionable cause over a secondary timeout", () => {
    expect(classifyCloudNetworkError("407 timeout")).toBe(classifyCloudNetworkError("407"));
    expect(classifyCloudNetworkError("429 timeout")).toBe(classifyCloudNetworkError("429"));
  });
});

describe("Google Drive and connection regressions", () => {
  it.each([407, 429])("uses the same safe advice for numeric status %i", (status) => {
    expect(classifyGoogleDriveError({ status, message: diagnostic })).toEqual({
      kind: "temporary",
      message: classifyCloudNetworkError(String(status)),
    });
  });

  it.each([
    [{ code: "gdrive_not_configured" }, "configuration", /配置缺失/],
    [{ code: "invalid_grant", message: "timeout" }, "expired", /过期.*重新授权/],
    [{ status: 403 }, "denied", /未授予访问权限.*测试账号/],
    [{ code: "network_error" }, "temporary", /检查网络后重试/],
    [new Error(diagnostic), "unknown", /重新授权/],
  ] as const)("preserves the Drive failure category %#", (error, kind, advice) => {
    const failure = classifyGoogleDriveError(error);
    expect(failure.kind).toBe(kind);
    expect(failure.message).toMatch(advice);
    expect(failure.message).not.toContain("example.invalid");
  });

  it.each([
    [false, "gdrive", "", false, "未连接"],
    [true, "gdrive", "Google Drive", true, "已连接 · Google Drive"],
    [true, "gdrive", "测试", true, "已连接 · Google Drive（测试）"],
    [true, "webdav", "https://example.invalid", true, "已配置 · WebDAV"],
    [true, "s3", "https://example.invalid", true, "已配置 · S3"],
    [true, "onedrive", "", false, "需更换云盘 · OneDrive"],
    [true, null, "", false, "需更换云盘 · 个人云盘"],
  ] as const)(
    "reports eligibility and status for %s / %s / %s",
    (connected, provider, endpointLabel, eligible, status) => {
      const identity = { connected, provider, endpointLabel };
      expect(canSync(identity)).toBe(eligible);
      expect(connectionStatus(identity)).toBe(status);
    },
  );
});

describe("browser storage and background state", () => {
  const key = "ps_v3_byos_network_prefs";
  const defaults: ByosNetworkPrefs = {
    proxyMode: "system",
    proxyUrl: null,
    weakNetworkMode: false,
  };
  const custom: ByosNetworkPrefs = {
    proxyMode: "custom",
    proxyUrl: "https://example.invalid:8080",
    weakNetworkMode: true,
  };
  const read = () => getClientPort().getByosNetworkPrefs!();
  const save = (prefs: ByosNetworkPrefs) => getClientPort().saveByosNetworkPrefs!(prefs);

  beforeEach(() => {
    const values = new Map<string, string>();
    const localStorage = {
      getItem: (name: string) => values.get(name) ?? null,
      setItem: (name: string, value: string) => values.set(name, value),
    };
    vi.stubGlobal("localStorage", localStorage);
    vi.stubGlobal("window", { localStorage });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("uses the launch default only until a preference is stored", () => {
    expect(readAutoSyncOnLaunch()).toBe(false);
    expect(readAutoSyncOnLaunch(true)).toBe(true);
    localStorage.setItem(autoSyncKey, "true");
    expect(readAutoSyncOnLaunch(false)).toBe(true);
    localStorage.setItem(autoSyncKey, "false");
    expect(readAutoSyncOnLaunch(true)).toBe(false);
    localStorage.setItem(autoSyncKey, "1");
    expect(readAutoSyncOnLaunch(true)).toBe(false);
  });

  it("falls back safely when storage reads are blocked", async () => {
    vi.spyOn(localStorage, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    expect(readAutoSyncOnLaunch(true)).toBe(true);
    await expect(read()).resolves.toStrictEqual(defaults);
  });

  it("returns clean idle snapshots for both background operations", async () => {
    const port = getClientPort();
    await expect(port.getByosSyncState!()).resolves.toStrictEqual({
      syncing: false,
      progress: null,
    });
    await expect(port.getLibraryOpState!()).resolves.toBeNull();
  });

  it("uses defaults for absent or corrupt storage and reads an existing selection", async () => {
    await expect(read()).resolves.toStrictEqual(defaults);
    localStorage.setItem(key, "{");
    await expect(read()).resolves.toStrictEqual(defaults);
    localStorage.setItem(key, JSON.stringify(custom));
    await expect(read()).resolves.toStrictEqual(custom);
  });

  it.each(["http", "https"])("trims and persists a custom %s proxy", async (scheme) => {
    const proxyUrl = scheme + "://example.invalid:8080";
    const expected = { ...custom, proxyUrl };
    const saved = await save({ ...custom, proxyUrl: "  " + proxyUrl + "  " });
    expect(saved).toStrictEqual(expected);
    expect(JSON.parse(localStorage.getItem(key)!)).toStrictEqual(expected);
    await expect(read()).resolves.toStrictEqual(expected);
  });

  it("toggles weak-network mode without changing the saved proxy", async () => {
    await save(custom);
    for (const weakNetworkMode of [false, true]) {
      const next = { ...custom, weakNetworkMode };
      await save(next);
      await expect(read()).resolves.toStrictEqual(next);
    }
  });

  it.each(["direct", "system"] as const)("clears the URL in %s mode", async (proxyMode) => {
    await save(custom);
    await save({ ...custom, proxyMode });
    await expect(read()).resolves.toStrictEqual({ ...custom, proxyMode, proxyUrl: null });
  });

  it.each([
    "socks5://example.invalid:1080",
    "not-a-url",
    "https://",
    "http:///missing-host",
    "http://example.invalid:99999",
    "http://example.invalid/a b",
    "http://example.invalid\\path",
    null,
  ])("rejects invalid custom address %# without overwriting preferences", async (proxyUrl) => {
    await save(custom);
    await expect(save({ ...custom, proxyUrl })).rejects.toThrow("请输入有效的代理地址");
    await expect(read()).resolves.toStrictEqual(custom);
  });

  it("only enables weak-network mode for a literal boolean true", async () => {
    // @ts-expect-error Simulate a caller outside the typed client.
    await save({ ...defaults, weakNetworkMode: "true" });
    await expect(read()).resolves.toStrictEqual(defaults);
  });

  it("rejects unrecognized modes at the adapter boundary", async () => {
    // @ts-expect-error Unknown modes must also be rejected at runtime.
    const invalid = save({ ...defaults, proxyMode: "other" });
    await expect(invalid).rejects.toThrow(/有效的代理模式/);
    expect(localStorage.getItem(key)).toBeNull();
  });

  it("propagates a failed write and keeps the last saved settings", async () => {
    await save(custom);
    vi.spyOn(localStorage, "setItem").mockImplementationOnce(() => {
      throw new Error("storage full");
    });
    await expect(save(defaults)).rejects.toThrow("storage full");
    await expect(read()).resolves.toStrictEqual(custom);
  });

  it("restores weak-network mode in a fresh web adapter after switching to direct", async () => {
    const original = getClientPort();
    await save(custom);
    await save({ ...custom, proxyMode: "direct" });

    // Keep the same storage, but discard the module's cached port.
    vi.resetModules();
    const client = await import("../apps/client/src/ports/client-port");
    const reopened = client.getClientPort();
    expect(reopened).not.toBe(original);
    await expect(reopened.getByosNetworkPrefs!()).resolves.toStrictEqual({
      proxyMode: "direct",
      proxyUrl: null,
      weakNetworkMode: true,
    });
  });
});

const panels = [
  "ByosSyncSheet",
  "CloudStoragePanel",
  "SyncProgressPanel",
  "ProfileDashboardView",
  "SettingsSheets",
] as const;
type Panel = (typeof panels)[number];

function source(panel: Panel) {
  const file = "../apps/client/src/features/profile/" + panel + ".tsx";
  return readFileSync(new URL(file, import.meta.url), "utf8");
}

// Report just the missing contract, never the full TSX source.
function check(panel: Panel, ...contracts: (string | RegExp)[]) {
  const ui = source(panel).replace(/\s+/g, " ");
  for (const contract of contracts) {
    const found = typeof contract === "string" ? ui.includes(contract) : contract.test(ui);
    expect(found, panel + " missing " + contract).toBe(true);
  }
}

describe("profile source contracts", () => {
  it.each(panels)("%s avoids desktop breakpoints, CSS overrides and bare icon imports", (panel) => {
    const ui = source(panel);
    expect(/\bmd:/.test(ui)).toBe(false);
    expect(/!\s*important\b/i.test(ui)).toBe(false);
    expect(/["']lucide-react["']/.test(ui)).toBe(false);
  });

  it("passes all five panels through the client copy checker", async () => {
    // Scope the real checker to these files. Its AST walk distinguishes copy from imports,
    // type names and event identifiers, which may legitimately contain banned words.
    const files = panels.map((panel) => ({
      name: "features/profile/" + panel + ".tsx",
      isDirectory: () => false,
      isFile: () => true,
    }));
    const previousExitCode = process.exitCode;
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.doMock("node:fs", () => ({ readFileSync, readdirSync: () => files }));
    try {
      const checker = "../scripts/verify-client-copy.mjs";
      await import(/* @vite-ignore */ checker);
      expect(errors.mock.calls).toEqual([]);
      expect(log).toHaveBeenCalledWith(`[verify-client-copy] ${panels.length} files, 0 violations`);
    } finally {
      vi.doUnmock("node:fs");
      process.exitCode = previousExitCode;
      log.mockRestore();
      errors.mockRestore();
    }
  });

  it("rehydrates active progress and gives newer events priority", () => {
    check(
      "ByosSyncSheet",
      /const receive = useCallback\(\(progress:[^)]*\) => \{ revision\.current\+\+/,
      "const id = revision.current;",
      "const snapshot = await port.getByosSyncState?.()",
      "if (id === revision.current && snapshot) { setActivity({ syncing: snapshot.syncing,",
      "progress: snapshot.syncing ? snapshot.progress : null",
      "void readState(); const unsubscribe = port.onByosSyncProgress?.(receive)",
      "revision.current++; unsubscribe?.()",
      "syncProgress: activity.progress",
      '<SyncProgressPanel progress={syncProgress} syncing={syncing && syncProgress?.phase !== "cancelled"}',
    );
  });

  it("clears stale progress when a reopened sheet misses the final event", () => {
    check(
      "ByosSyncSheet",
      "const ownerFinished = previousOwner.current && !ownerSyncing",
      "const externalFinished = previousProgress.current && !externalProgress",
      "if (ownerFinished || externalFinished) { receive(null); }",
    );
  });

  it("avoids overlapping background state reads and stops polling on cleanup", () => {
    check(
      "ByosSyncSheet",
      "if (!connected || ownerSyncing) return;",
      "if (activity.syncing && port.getByosSyncState)",
      "if (checking) return; checking = true; await readState(); checking = false;",
      "return () => window.clearInterval(timer)",
    );
  });

  it("connects all proxy modes and accessible URL validation to saved settings", () => {
    check(
      "ByosSyncSheet",
      /await port\.getByosNetworkPrefs\?\.\(\)/,
      /await port\.saveByosNetworkPrefs\(next\)/,
      /const proxyModes = \[ \["system", "跟随系统"\], \["direct", "直连"\], \["custom", "自定义代理"\]/,
      /<NetworkSection network=\{network\}/,
      '<Choices label="网络与代理" options={proxyModes} value={network.mode}',
      "onChange={network.changeMode}",
      /network\.mode === "custom" && \( <form .*?network\.saveProxy\(\)/,
      /代理地址 <input [^>]*type="url"[^>]*aria-invalid=\{network\.invalid\}/,
      "aria-describedby={network.invalid ? errorId : undefined}",
      /network\.invalid && \( <p id=\{errorId\} role="alert"/,
    );
  });

  it("explains that direct mode bypasses the system proxy", () => {
    check(
      "ByosSyncSheet",
      /direct: "[^"]*忽略系统代理[^"]*直接连接云盘服务/,
      "{proxyHints[network.mode]}",
    );
  });

  it("blocks an invalid custom proxy before saving and explains the error inline", () => {
    check(
      "ByosSyncSheet",
      "const proxyUrl = address.trim();",
      "if (!validProxyUrl(proxyUrl)) { setInvalid(true); setFeedback(null); return; }",
      /role="alert"[^>]*> 请输入有效的(?: http:\/\/ 或 https:\/\/ )?代理地址/,
    );
  });

  it("exposes the weak-network switch and saves its checked value", () => {
    check(
      "ByosSyncSheet",
      /<WarmSwitch [^>]*label="弱网稳健模式"[^>]*checked=\{network\.weakNetworkMode\}/,
      "onCheckedChange={network.toggleWeak}",
      "toggleWeak: (weakNetworkMode: boolean) => void save({ ...prefs, weakNetworkMode }, false)",
    );
  });

  it("counts failed books and wires their retry button to sync", () => {
    check(
      "ByosSyncSheet",
      /item\.state === "error"\) return "attention"/,
      /books\.filter\(\(item\) => bookFilter\(item\) === "attention"\)\.length/,
      /attentionCount > 0 && \( <div [^>]*> <span [^>]*>共 \{attentionCount\} 本需处理/,
      "disabled={busy} onClick={() => { setConfirm(null); onRetry(); }} > 重试需处理项",
      /attentionCount=\{attentionCount\} onRetry=\{\(\) => void sync\(\)\}/,
    );
  });

  it("labels sync progress and explains that reading will not interrupt a running transfer", () => {
    check(
      "SyncProgressPanel",
      /if \(!syncing && !progress\) return null/,
      /role="status"/,
      /<progress [^>]*aria-label=\{phase\}/,
      /syncing && \(?\s*<p [^>]*>\s*可关闭此窗口在后台继续同步.*?阅读不会中断传输/,
    );
  });

  it("disables repeat cancellation while the background sync is stopping", () => {
    check(
      "SyncProgressPanel",
      "syncing && onCancel && ( <ActionButton",
      "disabled={cancelling} onClick={onCancel}",
      '{cancelling ? "正在取消同步" : "取消同步"}',
    );
  });

  it("announces that both cloud audits and cleanup continue in the background", () => {
    check(
      "CloudStoragePanel",
      /\(auditing \|\| pruning\) && \( <p [^>]*role="status"> 核查与清理会在后台继续进行，可随时切回阅读/,
    );
    check(
      "ByosSyncSheet",
      /auditing=\{records\.operation === "audit" \|\| syncProgress\?\.phase === "auditing"\}/,
      /pruning=\{records\.operation === "prune" \|\| syncProgress\?\.phase === "pruning"\}/,
    );
  });

  it("reflects external sync activity, percentage and phase on the dashboard", () => {
    check(
      "ProfileDashboardView",
      /externalByosSyncing \|\| externalByosProgress \? externalSyncLabel\(externalByosProgress\)/,
      /正在后台同步…\$\{percent\}\$\{phase\}/,
      /const effectiveSyncing = syncing \|\| Boolean\(props\.externalByosSyncing\)/,
      /syncing=\{effectiveSyncing\}/,
    );
  });

  it("explains recursive scanning and preserves books and files when a watch ends", () => {
    check(
      "SettingsSheets",
      /递归扫描全部子文件夹.*?跳过隐藏文件和非书籍文件/,
      /停止监听只会停止自动扫描，不会删除已导入的书籍或磁盘文件/,
      /aria-label=\{"停止监听 " \+ root\.path\}.*?onRemoveWatchRoot\(root\.id\).*?> 停止监听 <\/button>/,
    );
  });
});

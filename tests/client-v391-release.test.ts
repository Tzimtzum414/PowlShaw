import { deepStrictEqual, equal, match, notEqual, rejects, throws } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, describe, it, vi } from "vitest";
import type { TranslationKeyEnvelope } from "../apps/client/src/ports/types";
import { getClientPort, getCurrentAppVersion } from "../apps/client/src/ports/client-port";
import {
  APP_DOWNLOAD_PLATFORMS,
  canonicalAssetFileName,
  SAFE_ASSET_FILENAME_RE,
} from "../apps/web/src/lib/server/app-release";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@/reader/mark-ranges", () => import("../apps/client/src/reader/mark-ranges"));

const version = "3.10.1";
const frozenWebFallback = "3.10.0";
// Client release manifests advance to 3.10.1 while the Web source and static fallback stay frozen.
const portVersion = "3.10.1";
const read = (file: string) => readFileSync(file, "utf8");
const tauri = "apps/client/src-tauri";
const releases = "apps/web/src/config/mobile-releases";
const server = read("apps/web/src/lib/server/app-release.ts");
const sources = {
  client: read("apps/client/package.json"),
  config: read(`${tauri}/tauri.conf.json`),
  cargo: read(`${tauri}/Cargo.toml`),
  lock: read(`${tauri}/Cargo.lock`),
  gradle: read(`${tauri}/gen/android/app/build.gradle.kts`),
  port: read("apps/client/src/ports/client-port.ts"),
};

function verifyVersions(files: typeof sources) {
  for (const json of [files.client, files.config]) {
    equal(json.match(/"version"\s*:/g)?.length, 1);
    equal(JSON.parse(json).version, version);
  }

  const packages = files.cargo.split(/^\[package\]\s*$/m);
  equal(packages.length, 2);
  const manifest = packages[1]!.split(/^\[/m)[0]!;
  const clients = files.lock
    .split(/^\[\[package\]\]\s*$/m)
    .filter((block) => /^name\s*=\s*"powlshaw-client"\s*$/m.test(block));
  equal(clients.length, 1);
  for (const block of [manifest, clients[0]!]) {
    match(block, /^name\s*=\s*"powlshaw-client"\s*$/m);
    deepStrictEqual(block.match(/^version\s*=.*$/gm), [`version = "${version}"`]);
  }
  const [major, minor, patch] = version.split(".").map(Number);
  const code = major! * 10000 + minor! * 100 + patch!;
  equal(code, 31001);
  const gradle = files.gradle.split(/\r?\n/).map((line) => line.trim());
  deepStrictEqual(
    gradle.filter((line) => /^versionCode\s*=/.test(line)),
    [`versionCode = ${code}`],
  );
  deepStrictEqual(
    gradle.filter((line) => /^versionName\s*=/.test(line)),
    [`versionName = "${version}"`],
  );
  deepStrictEqual(files.port.match(/^const CURRENT_APP_VERSION\s*=.*$/gm), [
    `const CURRENT_APP_VERSION = "${portVersion}";`,
  ]);
}

describe("3.10.1 candidate preflight", () => {
  it("matches every client version source and the one client lock package", () => {
    verifyVersions(sources);
    equal(getCurrentAppVersion(), portVersion);
  });

  it("rejects a stale version in each source independently", () => {
    for (const [key, text] of Object.entries(sources)) {
      const stale =
        key === "lock" || key === "cargo"
          ? text.replace(/name = "powlshaw-client"\r?\nversion = "3\.10\.1"/, (block) =>
              block.replace("3.10.1", "3.9.1"),
            )
          : text.replace(key === "port" ? portVersion : version, "3.9.1");
      notEqual(stale, text);
      throws(() => verifyVersions({ ...sources, [key]: stale }), key);
    }
  });

  it("rejects a stale Android code and duplicate declarations", () => {
    const { client, cargo, gradle, port } = sources;
    throws(() => verifyVersions({ ...sources, gradle: gradle.replace("31001", "30901") }));
    throws(() => verifyVersions({ ...sources, gradle: gradle + "\nversionCode = 31001" }));
    const duplicateJson = client.replace("{", '{"version":"3.10.1",');
    throws(() => verifyVersions({ ...sources, client: duplicateJson }));
    const duplicateCargo = cargo.replace("[package]", '[package]\nversion = "3.10.1"');
    throws(() => verifyVersions({ ...sources, cargo: duplicateCargo }));
    const duplicatePort = port + `\nconst CURRENT_APP_VERSION = "${portVersion}";`;
    throws(() => verifyVersions({ ...sources, port: duplicatePort }));
    const duplicateConfig = sources.config.replace("{", '{"version":"3.10.1",');
    throws(() => verifyVersions({ ...sources, config: duplicateConfig }));
    const duplicateName = gradle + '\nversionName = "3.10.1"';
    throws(() => verifyVersions({ ...sources, gradle: duplicateName }));
  });

  it("rejects missing, duplicate and stale lock packages", () => {
    const block = '[[package]]\nname = "powlshaw-client"\nversion = "3.10.1"\n';
    for (const lock of ["", block + block, block.replace("3.10.1", "3.9.1")]) {
      throws(() => verifyVersions({ ...sources, lock }));
    }
  });

  it("keeps the Chinese v3.10.1 release notes while preserving frozen v3.10.0 Web fallback and history", () => {
    const candidate = JSON.parse(read(`${releases}/3.10.1.json`));
    const previous = JSON.parse(read(`${releases}/3.9.1.json`));
    const frozen = JSON.parse(read(`${releases}/${frozenWebFallback}.json`));
    deepStrictEqual(Object.keys(candidate).sort(), ["highlights", "version"]);
    equal(candidate.version, version);
    equal(Array.isArray(candidate.highlights) && candidate.highlights.length > 0, true);
    for (const line of candidate.highlights) {
      match(line, /[\u4e00-\u9fff]/);
      equal(/已发布|已上线|开放下载|已签名/.test(line), false);
    }
    const changelog = read("CHANGELOG.md").split(/^## /m)[1]!;
    const bulletin = read("apps/web/scripts/sync-changelog-bulletin.ts").split("<h3>")[1]!;
    const heading = "v" + version + "（2027-01-02）";
    equal(changelog.split(/\r?\n/)[0], heading);
    equal(bulletin.split("</h3>")[0], `v${frozenWebFallback}（2027-01-01）`);
    for (const topic of ["目录", "章末", "悬浮窗", "未命名章节", "保留"]) {
      equal(
        candidate.highlights.join("").includes(topic) && changelog.includes(topic),
        true,
        topic,
      );
    }
    match(previous.highlights.join(""), /同步记录.*书摘图/);
    for (const line of previous.highlights.slice(0, 2)) {
      equal(read("CHANGELOG.md").includes(line), true);
      equal(read("apps/web/scripts/sync-changelog-bulletin.ts").includes(line), true);
    }
    equal(frozen.version, frozenWebFallback);
    match(read("CHANGELOG.md"), new RegExp(`^## v${frozenWebFallback}（2027-01-01）$`, "m"));
    for (const workflow of ["client-v3-release", "client-v3-publish-from-run"]) {
      const yaml = read(`.github/workflows/${workflow}.yml`);
      const input = yaml.match(/^      version:\r?\n(?:^        .*\r?\n)+/gm);
      equal(input?.length, 1, workflow);
      deepStrictEqual(input![0]!.match(/^        default: .*$/gm), [
        `        default: "${version}"`,
      ]);
    }
    equal(previous.version, "3.9.1");
    match(server, /import release from ".*\/mobile-releases\/3\.10\.0\.json"/);
    match(server, /const FALLBACK_PAYLOAD:[^}]*latestVersion: release\.version,/);
    match(server, /notesSummary: release\.highlights,/);
  });

  const suffixes = {
    android: "-android-release.apk",
    ios: "-ios-unsigned.ipa",
    windows: "-windows-x64-setup.exe",
    "macos-arm64": "-macos-arm64.zip",
    "macos-x64": "-macos-x64.zip",
    linux: "-linux-amd64.deb",
  } as const;

  it("covers all five platforms, both macOS builds and the Android arm64 variant", () => {
    deepStrictEqual([...APP_DOWNLOAD_PLATFORMS].sort(), Object.keys(suffixes).sort());
    match(server, /const ANDROID_ARM64_SUFFIX = "-android-arm64-release\.apk"/);
  });

  it("distinguishes the two Android APKs from the release-only AAB and checksums", () => {
    const prefix = `PowlShaw-v${version}-`;
    equal(SAFE_ASSET_FILENAME_RE.test(prefix + "android-arm64-release.apk"), true);
    equal(SAFE_ASSET_FILENAME_RE.test(prefix + "android-release.apk"), true);
    equal(SAFE_ASSET_FILENAME_RE.test(prefix + "android-release.aab"), false);
    equal(SAFE_ASSET_FILENAME_RE.test("SHA256SUMS.txt"), false);
    match(server, /const CHECKSUM_FILE = "SHA256SUMS\.txt"/);
  });

  for (const platform of APP_DOWNLOAD_PLATFORMS) {
    it(`checks the ${platform} candidate filename`, () => {
      const actual = canonicalAssetFileName(`app-v${version}`, platform);
      equal(actual, `PowlShaw-v${version}${suffixes[platform]}`);
    });
  }
});

function nativePort() {
  vi.stubGlobal("window", { __TAURI_INTERNALS__: {}, location: { hostname: "localhost" } });
  return getClientPort();
}

describe("BYOS client port", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    invoke.mockReset();
  });

  const running = {
    attemptId: "a-1",
    triggerKind: "manual",
    outcome: "running",
    startedAt: 0,
    finishedAt: null,
  };

  it("maps milliseconds, unfinished attempts and safe failure details", async () => {
    invoke.mockResolvedValueOnce([
      running,
      {
        ...running,
        attemptId: "a-2",
        startedAt: 1000,
        finishedAt: 1234,
        outcome: "error",
        phase: "metadataUpload",
        errorCode: "quota_exceeded",
        httpStatus: 429,
        retryable: false,
        message: "<REDACTED>",
        destinationId: "<REDACTED>",
      },
    ]);
    const result = await nativePort().listByosAttempts!();
    deepStrictEqual(invoke.mock.calls, [["byos_list_attempts", undefined]]);
    deepStrictEqual(result.entries, [
      {
        id: "a-1",
        trigger: "manual",
        outcome: "running",
        startedAt: "1970-01-01T00:00:00.000Z",
        finishedAt: null,
        failure: null,
      },
      {
        id: "a-2",
        trigger: "manual",
        outcome: "error",
        startedAt: "1970-01-01T00:00:01.000Z",
        finishedAt: "1970-01-01T00:00:01.234Z",
        errorCode: "quota_exceeded",
        phase: "metadataUpload",
        retryable: false,
        failure: { code: "quota_exceeded", stage: "metadataUpload", status: 429, retryable: false },
      },
    ]);
  });

  it("maps partial and interrupted attempts to public failure fields", async () => {
    invoke.mockResolvedValueOnce([
      {
        ...running,
        outcome: "partial",
        phase: "journal",
        errorCode: "rate_limited",
        httpStatus: 429,
        retryable: true,
        finishedAt: 100,
        message: "<REDACTED>",
      },
      {
        ...running,
        attemptId: "a-2",
        outcome: "interrupted",
        errorCode: "interrupted",
        retryable: true,
        finishedAt: 200,
      },
    ]);
    const { entries } = await nativePort().listByosAttempts!();
    deepStrictEqual(
      entries.map((row) => row.failure),
      [
        { code: "rate_limited", stage: "journal", status: 429, retryable: true },
        { code: "interrupted", stage: "unknown", retryable: true },
      ],
    );
    equal(JSON.stringify(entries).includes("<REDACTED>"), false);
  });

  it("keeps legacy entries and drops raw messages and extra properties", async () => {
    const row = {
      id: "old",
      trigger: "launch",
      outcome: "failed",
      startedAt: "2026-12-31T23:59:00Z",
      finishedAt: "2027-01-01T00:00:00Z",
      failure: { code: "network", stage: "preparing", status: 503, retryable: true },
    };
    invoke.mockResolvedValueOnce({
      entries: [
        { ...row, extra: "<REDACTED>", failure: { ...row.failure, message: "<REDACTED>" } },
      ],
    });
    deepStrictEqual(await nativePort().listByosAttempts!(), {
      entries: [{ ...row, errorCode: "network", phase: "preparing", retryable: true }],
    });
  });

  it("skips invalid starts without losing valid rows or inventing end times", async () => {
    invoke.mockResolvedValueOnce([
      null,
      ...[NaN, -1, Infinity, 8640000000000001, "bad"].map((startedAt) => ({
        ...running,
        startedAt,
      })),
      {
        ...running,
        outcome: "failed",
        finishedAt: 8640000000000001,
        phase: "<REDACTED>",
        errorCode: "<REDACTED>",
        httpStatus: 600,
      },
    ]);
    const { entries } = await nativePort().listByosAttempts!();
    equal(entries.length, 1);
    equal(entries[0]!.finishedAt, null);
    deepStrictEqual(entries[0]!.failure, { code: "byos_failed", stage: "unknown" });
  });

  it("only falls back for a missing command and surfaces storage and protocol errors", async () => {
    const list = nativePort().listByosAttempts!;
    invoke.mockRejectedValueOnce("Command byos_list_attempts not found");
    deepStrictEqual(await list(), { entries: [] });
    invoke.mockRejectedValueOnce({ code: "storage_failed" });
    await rejects(list(), /storage_failed/);
    invoke.mockRejectedValueOnce({ code: "unknown_command", status: 503 });
    await rejects(list(), /unknown_command/);
    invoke.mockResolvedValueOnce({ entries: null });
    await rejects(list(), /invalid_byos_attempts/);
  });

  it("keeps the local unlock status out of policy updates and exports", async () => {
    const port = nativePort();
    const policy = { syncReadingHabits: false, encryptedTranslationKeys: true };
    const view = Object.freeze({ ...policy, translationKeysUnlocked: true });
    invoke.mockResolvedValueOnce(view);
    equal(await port.getByosExtensionPolicy!(), view);
    await port.updateByosExtensionPolicy!(view);
    await port.exportByosExtensions!(view);
    deepStrictEqual(invoke.mock.calls, [
      ["byos_get_extension_policy", undefined],
      ["byos_update_extension_policy", { policy }],
      ["byos_export_extensions", { policy }],
    ]);
  });

  it("passes policy patches and opaque envelopes through the registered arguments", async () => {
    const port = nativePort();
    const policy = { syncReadingHabits: false };
    const binding = { vaultId: "v", profileId: "p", endpointOrigin: "https://example.invalid" };
    const passphrase = "<REDACTED>";
    const sealed = {
      version: 1,
      mCost: 65536,
      tCost: 3,
      pCost: 1,
      salt: Array<number>(16).fill(1),
      nonce: Array<number>(24).fill(2),
      ciphertext: Array<number>(32).fill(3),
    } satisfies TranslationKeyEnvelope;
    invoke.mockResolvedValueOnce(policy);
    deepStrictEqual(await port.getByosExtensionPolicy!(), policy);
    await port.updateByosExtensionPolicy!(policy);
    invoke.mockResolvedValueOnce(sealed);
    const seal = { ...binding, apiKey: "<REDACTED>", passphrase };
    const envelope = await port.sealTranslationKey!(seal);
    equal(envelope, sealed);
    const open = { ...binding, envelope, passphrase };
    await port.openTranslationKey!(open);
    const rewrap = { ...binding, envelope, oldPassphrase: passphrase, newPassphrase: passphrase };
    invoke.mockResolvedValueOnce(sealed);
    equal(await port.rewrapTranslationKey!(rewrap), sealed);
    deepStrictEqual(invoke.mock.calls, [
      ["byos_get_extension_policy", undefined],
      ["byos_update_extension_policy", { policy }],
      ["byos_seal_translation_key", seal],
      ["byos_open_translation_key", open],
      ["byos_rewrap_translation_key", rewrap],
    ]);
  });

  it("sends one registered command per toggle and omits the passphrase on disable", async () => {
    const toggle = nativePort().setByosTranslationKeySync!;
    const command = "byos_set_translation_key_sync";
    equal(sources.port.split(`"${command}"`).length, 2);
    match(sources.port, /tauriInvoke<ByosStatus>\("byos_set_translation_key_sync", \{/);
    match(read(`${tauri}/src/ipc.rs`), /byos_set_translation_key_sync\("enabled", "passphrase"\)/);
    const capability = JSON.parse(read(`${tauri}/capabilities/default.json`));
    equal(capability.permissions.includes("allow-byos-set-translation-key-sync"), true);
    const on = { enabled: true, passphrase: "<REDACTED>" } as const;
    // A legacy caller can retain extra fields even when the typed input omits them.
    const stale = { enabled: false, passphrase: "<REDACTED>" } as const;
    const off: { readonly enabled: false } = stale;
    await toggle(on);
    await toggle(off);
    deepStrictEqual(invoke.mock.calls, [
      [command, on],
      [command, { enabled: false }],
    ]);
  });

  it("does not retry or expose a native error on disable", async () => {
    invoke.mockRejectedValueOnce(new Error("<REDACTED>"));
    await rejects(nativePort().setByosTranslationKeySync!({ enabled: false }), (error: Error) => {
      equal(error.message, "byos_translation_key_sync_failed");
      equal(JSON.stringify(error).includes("<REDACTED>"), false);
      return true;
    });
    deepStrictEqual(invoke.mock.calls, [["byos_set_translation_key_sync", { enabled: false }]]);
  });

  it("rejects without retrying or echoing sensitive native errors", async () => {
    const toggle = nativePort().setByosTranslationKeySync!;
    const placeholder = "<REDACTED>";
    invoke.mockRejectedValueOnce({ message: placeholder, failure: { message: placeholder } });
    await rejects(toggle({ enabled: true, passphrase: placeholder }), (error: Error) => {
      equal(error.message, "byos_translation_key_sync_failed");
      equal(JSON.stringify(error).includes(placeholder), false);
      return true;
    });
    equal(invoke.mock.calls.length, 1);
  });
});

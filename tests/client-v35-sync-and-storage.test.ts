import { afterEach, expect, it, vi } from "vitest";
import {
  driveCallback,
  driveFailure,
  currentPreset,
} from "../apps/client/src/features/profile/cloudPresets";
import { getClientPort, validProxyUrl } from "../apps/client/src/ports/client-port";

vi.mock("@/reader/mark-ranges", () => import("../apps/client/src/reader/mark-ranges"));
const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
function native() {
  vi.stubGlobal("window", { __TAURI_INTERNALS__: {}, location: { hostname: "localhost" } });
  return getClientPort();
}
afterEach(() => {
  vi.unstubAllGlobals();
  invoke.mockReset();
});

it("separates cloud deletion intents from confirmed results and preserves item IDs", async () => {
  const port = native();
  const options = {
    mode: "remove_entry",
    deleteDiskFile: false,
    deleteCloudCopy: true,
    purgeReadingData: false,
  } as const;
  invoke.mockResolvedValueOnce({
    removedBookIds: ["first", "second"],
    cloudDeletePendingBookIds: ["second", "second"],
    partial: false,
  });
  const response = await port.removeBooks(["first", "second"], options);
  expect(response?.cloudDeletePendingBookIds).toEqual(["second"]);
  expect(invoke.mock.calls).toEqual([
    ["library_remove_books", { bookIds: ["first", "second"], options }],
  ]);
  const books = [
    {
      bookId: "first",
      cloudAvailable: true,
      cloudDeleted: false,
      deletePending: true,
      remoteStored: true,
      state: "error",
    },
  ];
  const results = ["pending", "confirmed", "failed", "skipped", "missing"].map((state, i) => ({
    bookId: String(i),
    state,
    status: state,
    errorSummary: null,
  }));
  invoke.mockResolvedValue({ books, results });
  expect((await port.listByosContent()).books).toEqual(books);
  expect(
    (
      await port.batchUpdateByosBooks!(
        results.map((r) => r.bookId),
        "delete_cloud",
      )
    ).results,
  ).toEqual(results);
  expect((await port.deleteByosCloudBook("first")).results).toEqual(results);
  await port.updateByosPolicy({ restoreBookId: "first", syncBookFiles: true });
  expect(invoke).toHaveBeenLastCalledWith("byos_update_policy", {
    policy: { restoreBookId: "first", syncBookFiles: true },
  });
});

it("retains the measured disk breakdown and requires an explicit transfer cleanup", async () => {
  const port = native();
  const usage = {
    localBooksBytes: 1,
    coReadingCacheBytes: 2,
    notesAndDbBytes: 3,
    importedFontsBytes: 4,
    coverThumbnailsBytes: 5,
    netCacheBytes: 6,
    tempFilesBytes: 7,
    oldInstallersBytes: 8,
    incompleteTransfersBytes: 9,
    ftsIndexBytes: 10,
    safeCleanableBytes: 26,
    totalDiskBytes: 55,
    freedBytes: 0,
  };
  invoke.mockResolvedValueOnce(usage).mockResolvedValue({ ...usage, freedBytes: 14 });
  expect(await port.getStorageUsage()).toEqual(usage);
  expect((await port.clearCache()).freedBytes).toBe(14);
  await port.clearCache(true);
  expect(invoke.mock.calls.slice(1)).toEqual([
    ["storage_clear_cache", { clearIncompleteTransfers: false }],
    ["storage_clear_cache", { clearIncompleteTransfers: true }],
  ]);
});

it("sends scoped references without note content to the native snapshot validator", async () => {
  const port = native();
  const input = {
    records: [
      { id: "a", scopeKey: "device", kind: "mark" },
      { id: "b", partition: "account", scopeKey: "acct:current", kind: "bookmark" },
    ],
    format: "json",
    fields: ["note", "updatedAt"],
    public: false,
  } as const;
  invoke.mockResolvedValueOnce({ status: "cancelled", cancelled: true });
  expect(await port.exportNotesSnapshot!(input)).toEqual({ status: "cancelled", cancelled: true });
  expect(invoke.mock.calls).toEqual([["export_notes_snapshot", input]]);
});

it("limits callback consumption to a matching provider and one nonce", () => {
  const nonce = "expected01234567";
  const url = `com.powlshaw.app://oauth/onedrive?nonce=${nonce}&code=c`;
  expect(driveCallback(url, "onedrive")).toMatchObject({ nonce, code: "c" });
  expect(driveCallback(url, "gdrive")).toBeNull();
  expect(driveCallback(url + "&nonce=n", "onedrive")).toBeNull();
  expect(
    driveCallback(`http://127.0.0.1:31415/oauth/gdrive?nonce=${nonce}&error=denied`, "gdrive"),
  ).toMatchObject({ error: "denied", code: null });
  expect(
    driveCallback("https://example.invalid/oauth/onedrive?nonce=x&code=y", "onedrive"),
  ).toBeNull();
  expect(driveFailure("onedrive_not_configured", "onedrive").kind).toBe("configuration");
  expect(currentPreset({ provider: "onedrive", connected: true, endpointLabel: "" })).toBe(
    "onedrive",
  );
});

it.each([
  ["com.powlshaw.app://oauth/onedrive", "mobile"],
  ["http://127.0.0.1:49152/oauth/onedrive", "49152"],
])("binds pasted OneDrive callbacks to the correct attempt at %s", (target, destination) => {
  const state = "expected01234567";
  const direct = `direct_pkce:${destination}:${state}`;
  const parse = (query: string) => driveCallback(`  ${target}?${query}  `, "onedrive");
  expect(parse(`state=${state}&code=a%2Fb%2Bc&session_state=s`)).toEqual({
    nonce: direct,
    code: "a/b+c",
    error: null,
  });
  expect(parse(`error=access_denied&error_description=no+consent&state=${state}`)).toEqual({
    nonce: direct,
    code: null,
    error: "access_denied",
  });
  expect(parse(`nonce=${state}&code=c`)).toEqual({ nonce: state, code: "c", error: null });
  expect(parse(`nonce=${state}&error=access_denied`)).toEqual({
    nonce: state,
    code: null,
    error: "access_denied",
  });
  expect(parse("state=previous01234567&code=c")?.nonce).not.toBe(direct);
  expect(parse("state=previous01234567&error=denied")?.nonce).not.toBe(direct);
  expect(driveCallback(`${target}?state=${state}&code=c`, "gdrive")).toBeNull();
  for (const invalid of [
    `nonce=${state}&code=c&session_state=s`,
    `nonce=${state}&error=e&error_description=bad`,
    `state=${state}&nonce=${state}&code=c`,
    `state=${state}&state=${state}&code=c`,
    `state=${state}&code=c&code=d`,
    `state=${state}&code=c&error=e`,
    `state=${state}&error=e&error=e`,
    `state=${state}&code=c&error_description=bad`,
    `state=${state}&code=c&extra=x`,
    `state=${state}&code=%xz`,
    `state=${state}&code=c#`,
    `nonce=${state}&code=%00`,
    `nonce=${direct}&code=c`,
    "state=short&code=c",
    "code=c",
  ]) {
    expect(parse(invalid)).toBeNull();
  }
});

it("sends OneDrive grants through the shared callback slot", async () => {
  const port = native();
  const input = { code: "code", nonce: "nonce", syncBookFiles: true, autoSyncOnLaunch: false };
  await port.startOneDriveAuth();
  invoke.mockResolvedValueOnce({ provider: "onedrive", url: null });
  expect((await port.byosGdriveTakePendingCallback()).provider).toBe("onedrive");
  await port.finishOneDriveAuth(input);
  await port.cancelOneDriveAuth("another");
  expect(invoke.mock.calls).toEqual([
    ["byos_onedrive_auth_start", {}],
    ["byos_gdrive_take_pending_callback", undefined],
    ["byos_onedrive_auth_finish", input],
    ["byos_onedrive_auth_cancel", { nonce: "another" }],
  ]);
});

it("preserves independent proxy routes, automatic data limits and diagnostic segments", async () => {
  const port = native();
  vi.stubGlobal("navigator", { connection: { type: "cellular" } });
  const prefs = {
    proxyMode: "custom",
    proxyUrl: "socks5h://localhost:1080",
    weakNetworkMode: true,
    mobileDataOriginals: false,
    apiProxyMode: "direct",
    apiProxyUrl: null,
    updaterProxyMode: "custom",
    updaterProxyUrl: "socks5://localhost:1081",
  } as const;
  invoke.mockResolvedValueOnce(prefs);
  expect(await port.saveByosNetworkPrefs!(prefs)).toEqual(prefs);
  await port.byosNetworkChanged();
  await port.triggerByosSync("auto_launch");
  await port.diagnoseByosNetwork("onedrive");
  expect(invoke.mock.calls).toEqual([
    ["byos_save_network_prefs", { prefs }],
    ["byos_network_changed", { networkType: "cellular" }],
    ["byos_trigger_sync", { automatic: true, trigger: "auto_launch", networkType: "cellular" }],
    ["byos_diagnose_network", { provider: "onedrive", checkWrite: false }],
  ]);
  for (const url of [
    "socks5h://user@localhost",
    "http://localhost:0",
    "https://localhost/path",
    "socks5://host?x",
  ])
    expect(validProxyUrl(url)).toBe(false);
});

it("targets cancellations and clears only the requested local record type", async () => {
  const port = native();
  for (const state of ["accepted", "queued_cancelled", "already_finished", "committing"]) {
    const result = { cancelled: state === "accepted" || state === "queued_cancelled", state };
    invoke.mockResolvedValueOnce(result);
    expect(await port.cancelByosSync("job")).toEqual(result);
    expect(invoke).toHaveBeenLastCalledWith("byos_cancel_sync", { jobId: "job" });
  }
  for (const clearAudit of [true, false]) {
    const flags = { clearHistory: !clearAudit, clearAudit };
    await port.clearByosHistory(flags);
    expect(invoke).toHaveBeenLastCalledWith("byos_clear_history", flags);
  }
  await port.getByosCloudQuota();
  expect(invoke).toHaveBeenLastCalledWith("byos_cloud_quota", {});
});

it("passes public coauthors and OpenType metadata through without dropping face information", async () => {
  const port = native();
  const authors = [
    { name: "甲", profileSlug: "author", avatarUrl: null },
    { name: "乙", avatarUrl: null },
  ];
  const font = {
    family: "试读",
    weight: 500,
    weightMin: 300,
    weightMax: 720,
    isVariable: true,
    stretch: 90,
    familyGroup: "group",
  };
  invoke
    .mockResolvedValueOnce({ authors })
    .mockResolvedValueOnce([font])
    .mockResolvedValueOnce([font]);
  expect((await port.getSalonPostDetail("work")).authors).toEqual(authors);
  expect(await port.listSystemFonts!()).toEqual([{ ...font, stretch: "90%" }]);
  expect(await port.listCustomFonts()).toEqual([font]);
});

it("refreshes the SQLite timer after successful sync even if the progress event is lost", async () => {
  const port = native();
  const { loadReadingIdleMinutes } = await import("../apps/client/src/reader/readingTracker");
  invoke
    .mockResolvedValueOnce({ connected: true })
    .mockResolvedValueOnce({ readingHabits: { idlePauseMinutes: 0 } });
  await port.triggerByosSync("manual");
  expect(loadReadingIdleMinutes()).toBe(0);
  expect(invoke.mock.calls.map(([command]) => command)).toEqual([
    "byos_trigger_sync",
    "prefs_get_typography",
  ]);
  invoke
    .mockResolvedValueOnce({ connected: true })
    .mockResolvedValueOnce({ readingHabits: { idlePauseMinutes: null } });
  await port.triggerByosSync("manual");
  expect(loadReadingIdleMinutes()).toBe(5);
});

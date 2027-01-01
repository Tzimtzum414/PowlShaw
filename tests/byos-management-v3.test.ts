import { readdirSync, readFileSync } from "node:fs";
import { Script } from "node:vm";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  canSync,
  classifyGoogleDriveError,
  connectionName,
  connectionStatus,
  defaultJianGuoYunUrl,
  googleDriveTestingGuidance,
  readConnection,
} from "../apps/client/src/features/profile/cloudPresets";
import type { ClientPort } from "../apps/client/src/ports/client-port";
import type { ByosProviderKind } from "../apps/client/src/ports/types";

const client = new URL("../apps/client/src/", import.meta.url);
const read = (file: string) => readFileSync(new URL(file, client), "utf8");
const panels = [
  "SyncProgressPanel",
  "CloudStoragePanel",
  "SyncHistoryPanel",
  "BatchConflictBar",
] as const;

// Compare the adapter's wire calls independently of wrapping, quote style and trailing commas.
function compact(source: string) {
  // Preserve whitespace inside command and event names.
  const tokens = /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\/\*[\s\S]*?\*\/|\/\/[^\n]*|\s+/g;
  const code = source.replace(tokens, (part) => {
    if (part.startsWith('"')) return part;
    if (part.startsWith("'")) return '"' + part.slice(1, -1) + '"';
    return "";
  });
  return code.replace(/,(?=[)}])/g, "");
}

describe("BYOS management port", () => {
  const port = compact(read("ports/client-port.ts"));
  const types = compact(read("ports/types.ts"));
  const commands = [
    ["syncByosBook", "byos_sync_book", "bookId"],
    ["batchUpdateByosBooks", "byos_batch_update_books", "bookIds,action"],
    ["auditByosCloud", "byos_audit_cloud", ""],
    ["pruneByosOrphans", "byos_prune_orphans", ""],
    ["listByosHistory", "byos_list_history", ""],
    ["resolveAllByosConflicts", "byos_resolve_all_conflicts", "resolution"],
  ] satisfies [keyof ClientPort, string, string][];

  it.each(commands)("maps %s to %s with its exact payload", (method, command, params) => {
    const payload = params ? `,{${params}}` : "";
    const call = `${method}:(${params})=>tauriInvoke("${command}"${payload})`;
    expect(port.includes(call), method).toBe(true);
  });

  it("maps triggerByosSync and cancelByosSync with v3.5.0 trigger/jobId payloads", () => {
    expect(port).toContain(
      compact(
        'tauriInvoke<ByosStatus>("byos_trigger_sync",{trigger,automatic:trigger!=="manual",networkType:networkType()})',
      ),
    );
    expect(port).toContain(
      compact('cancelByosSync:(jobId)=>tauriInvoke("byos_cancel_sync",jobId?{jobId}:undefined)'),
    );
  });

  it("routes progress through the listener with cleanup", () => {
    const subscription = compact(`
      onByosSyncProgress: (listener) =>
        subscribeProgress<ByosSyncProgress>(
          (progress) => {
            if (["completed", "partial", "failed", "cancelled"].includes(progress.phase)) {
              void refreshTimer();
            }
            listener(progress);
          },
          (listen, receive) => listen<ByosSyncProgress>("ps-byos-sync-progress", receive),
        )
    `);
    expect(port.includes(subscription)).toBe(true);
  });

  it.each([
    'triggerByosSync(trigger?: "manual" | "auto_launch" | "auto_debounced"): Promise<ByosStatus>',
    "cancelByosSync(jobId?: string): Promise<ByosCancelResult>",
    `syncByosBook?(bookId: string): Promise<{
      readonly status: ByosStatus;
      readonly inventory: ByosContentInventory;
    }>`,
    `batchUpdateByosBooks?(
      bookIds: readonly string[], action: "include" | "exclude" | "delete_cloud"
    ): Promise<ByosContentInventory>`,
    "auditByosCloud?(): Promise<ByosCloudAudit>",
    `pruneByosOrphans?(): Promise<{
      readonly report: ByosOrphanPruneReport;
      readonly audit: ByosCloudAudit;
    }>`,
    "listByosHistory?(): Promise<ByosHistoryResult>",
    `resolveAllByosConflicts?(
      resolution: "keep_both" | "keep_local" | "keep_remote"
    ): Promise<ByosStatus>`,
    "onByosSyncProgress?(listener: (progress: ByosSyncProgress) => void): () => void",
  ])("keeps the public signature %s", (signature) => {
    expect(port.includes(compact(signature))).toBe(true);
  });

  it("retains the progress phases, including cancellation and cloud maintenance", () => {
    const union = types.match(/exporttypeByosSyncPhase=([^;]+);/)?.[1];
    const phases = union?.split("|").filter(Boolean) ?? [];
    for (const phase of [
      "preparing",
      "metadataUpload",
      "metadataDownload",
      "originalsUpload",
      "originalsDownload",
      "auditing",
      "pruning",
      "completed",
      "cancelled",
    ]) {
      expect(phases).toContain(`"${phase}"`);
    }
  });

  const contracts = {
    ByosSyncProgress: [
      "phase: ByosSyncPhase",
      "completedItems: number",
      "totalItems: number",
      "completedBytes: number",
      "totalBytes: number",
      "bytesPerSec: number",
      "bookId?: string | null",
      "bookTitle?: string | null",
      "message: string",
    ],
    ByosCloudBookEntry: ["isOrphan: boolean", "chunkCount: number", "estimatedBytes: number"],
    ByosCloudAudit: [
      "orphanBookCount: number",
      "estimatedOrphanBytes: number",
      "books: readonly ByosCloudBookEntry[]",
    ],
    ByosOrphanPruneReport: [
      "removedChunks: number",
      "removedMarkers: number",
      "freedEstimatedBytes: number",
      "skippedActive: number",
    ],
    ByosSyncHistoryEntry: [
      "durationMs: number",
      "bytesTransferred: number",
      "conflictsCount: number",
      "omittedCount: number",
      'outcome: "success" | "partial" | "cancelled" | "error"',
    ],
    ByosHistoryResult: [
      "entries: readonly ByosSyncHistoryEntry[]",
      "lastAudit: ByosCloudAudit | null",
    ],
  };
  it.each(Object.entries(contracts))("exports the %s data contract", (name, fields) => {
    const start = types.indexOf(`exportinterface${name}{`);
    expect(start).toBeGreaterThan(-1);
    const body = types.slice(start, types.indexOf("}", start));
    for (const field of fields) {
      expect(body).toContain(compact(`readonly ${field};`));
    }
  });
});

describe("cloud connection identity", () => {
  const cases = [
    ["gdrive", "", "Google Drive", "已连接 · Google Drive"],
    ["gdrive", "Google Drive", "Google Drive", "已连接 · Google Drive"],
    ["gdrive", "<REDACTED>", "Google Drive", "已连接 · Google Drive（<REDACTED>）"],
    ["webdav", defaultJianGuoYunUrl, "坚果云", "已配置 · 坚果云"],
    ["webdav", "DAV.JIANGUOYUN.COM/dav", "坚果云", "已配置 · 坚果云"],
    ["webdav", "dav.jianguoyun.com.invalid", "WebDAV", "已配置 · WebDAV"],
    ["webdav", "http://nas.invalid:8080/books", "WebDAV", "已配置 · WebDAV"],
    ["webdav", "bad url", "WebDAV", "已配置 · WebDAV"],
    ["s3", "r2.cloudflarestorage.com", "Cloudflare R2", "已配置 · Cloudflare R2"],
    ["s3", "https://x.r2.cloudflarestorage.com/", "Cloudflare R2", "已配置 · Cloudflare R2"],
    ["s3", "notr2.cloudflarestorage.com", "S3", "已配置 · S3"],
    ["s3", "r2.cloudflarestorage.com.invalid", "S3", "已配置 · S3"],
    ["s3", "https://objects.invalid", "S3", "已配置 · S3"],
    ["onedrive", "", "OneDrive", "已连接 · OneDrive"],
    [null, "", "个人云盘", "需更换云盘 · 个人云盘"],
  ] satisfies [ByosProviderKind | null, string, string, string][];

  it.each(cases)("identifies %s at %s", (provider, endpointLabel, name, status) => {
    const connected = { provider, endpointLabel, connected: true };
    expect(connectionName(connected)).toBe(name);
    expect(canSync(connected)).toBe(provider !== null);
    expect(connectionStatus(connected)).toBe(status);

    const disconnected = { ...connected, connected: false };
    expect(canSync(disconnected)).toBe(false);
    expect(connectionStatus(disconnected)).toBe("未连接");
  });
});

describe("Google Drive authorization failures", () => {
  it.each([
    ["GDRIVE_CLIENT_MISMATCH", "configuration"],
    ["gdrive_secret_invalid", "configuration"],
    ["gdrive_not_configured", "configuration"],
    ["gdrive_invalid_state", "expired"],
    ["invalid_grant", "expired"],
    ["EXPIRED", "expired"],
    ["network_error", "temporary"],
    ["timeout", "temporary"],
    ["gdrive_unavailable", "temporary"],
    ["access_denied", "denied"],
    ["1403", "unknown"],
    ["native_required", "unknown"],
  ])("classifies %s without echoing provider detail", (code, kind) => {
    const result = classifyGoogleDriveError({ code, message: "<REDACTED>" });
    expect(result.kind).toBe(kind);
    expect(result.message).not.toContain("<REDACTED>");
    expect(result.message.length).toBeGreaterThan(0);
  });

  it("recognizes legacy display text, numeric denials and more specific failures", () => {
    const missing = classifyGoogleDriveError("gdrive_not_configured");
    expect(classifyGoogleDriveError(missing.message)).toEqual(missing);
    const denial = classifyGoogleDriveError({ status: 403 });
    expect(denial.kind).toBe("denied");
    expect(denial.message).toContain(googleDriveTestingGuidance);
    const expired = classifyGoogleDriveError({ status: 403, message: "INVALID_GRANT" });
    expect(expired.kind).toBe("expired");
    expect(classifyGoogleDriveError(null).kind).toBe("unknown");
  });
});

function form(overrides: Record<string, string> = {}) {
  const data = new FormData();
  const fields = { account: " <REDACTED> ", secret: " <REDACTED> ", ...overrides };
  for (const [key, value] of Object.entries(fields)) data.set(key, value);
  return data;
}

describe("cloud connection forms", () => {
  const identity = { username: "<REDACTED>", secret: " <REDACTED> " };

  it("keeps JianGuoYun on its own origin and encodes folder paths", () => {
    const base = "https://dav.jianguoyun.com/dav/PowlShaw/";
    expect(defaultJianGuoYunUrl).toBe(base);
    const ignored = form({ endpoint: "https://ignored.invalid" });
    expect(readConnection("jianguoyun", ignored)).toEqual({
      ...identity,
      provider: "webdav",
      endpointUrl: base,
    });
    expect(readConnection("jianguoyun", form({ path: " /dav/a b#1 " }))).toEqual({
      ...identity,
      provider: "webdav",
      endpointUrl: "https://dav.jianguoyun.com/dav/a%20b%231",
    });
  });

  it.each(["https://other.invalid", "//other.invalid", "\\\\other.invalid", "file:/books"])(
    "rejects a non-folder path %s",
    (path) => {
      const result = readConnection("jianguoyun", form({ path }));
      expect(result).toBe("请在高级设置里只填文件夹路径。");
    },
  );

  it("trims WebDAV fields but preserves significant whitespace in the opaque value", () => {
    const endpointUrl = "http://nas.invalid:8080/dav/";
    expect(readConnection("webdav", form({ endpoint: ` ${endpointUrl} ` }))).toEqual({
      ...identity,
      provider: "webdav",
      endpointUrl,
    });
  });

  it.each([
    ["https://test.r2.cloudflarestorage.com", " ", "auto"],
    ["https://objects.invalid", " west ", "west"],
  ])("normalizes the bucket and region for %s", (endpoint, region, expected) => {
    expect(readConnection("s3", form({ endpoint, bucket: " books ", region }))).toEqual({
      ...identity,
      provider: "s3",
      endpointUrl: endpoint,
      bucket: "books",
      region: expected,
    });
  });

  it("rejects missing fields and unsafe or incomplete endpoints before saving", () => {
    const endpoint = "https://objects.invalid";
    const noBucket = form({ endpoint, bucket: " " });
    expect(readConnection("s3", noBucket)).toBe("请填写存储桶名称。");
    const incomplete = "请填写完整的账号和密码。";
    for (const preset of ["jianguoyun", "webdav", "s3"] as const) {
      expect(readConnection(preset, form({ account: " " }))).toBe(incomplete);
      expect(readConnection(preset, form({ secret: "" }))).toBe(incomplete);
    }
    const embedded = new URL("https://nas.invalid/");
    embedded.username = "<REDACTED>";
    for (const preset of ["webdav", "s3"] as const) {
      const relative = form({ endpoint: "relative" });
      expect(readConnection(preset, relative)).toBe("请填写完整的服务地址。");
      for (const invalid of ["ftp://nas.invalid", embedded.href]) {
        const result = readConnection(preset, form({ endpoint: invalid }));
        expect(result).toBe("请填写不含账号和密码的服务地址。");
      }
    }
  });
});

describe("sync panels", () => {
  it.each(panels)("%s has a named component export", (name) => {
    const file = `features/profile/${name}.tsx`;
    const tree = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest);
    const exported = tree.statements.some((node) => {
      if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.exportClause) {
        return (
          ts.isNamedExports(node.exportClause) &&
          node.exportClause.elements.some((item) => !item.isTypeOnly && item.name.text === name)
        );
      }
      if (!ts.isFunctionDeclaration(node) && !ts.isVariableStatement(node)) return false;
      if (!node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) return false;
      if (ts.isFunctionDeclaration(node)) return node.name?.text === name && !!node.body;
      return node.declarationList.declarations.some(
        (item) => ts.isIdentifier(item.name) && item.name.text === name && !!item.initializer,
      );
    });
    expect(exported).toBe(true);
  });

  // Use the real JSX/text/CSS scanners, including their handling of split copy and non-UI
  // literals. The CLI has no exports. Leave its directory walk and process exit code out.
  const checker = read("../../../scripts/verify-client-copy.mjs");
  const rules = checker.match(/const corruption\b[\s\S]*?(?=function scan\s*\()/)?.[0];
  if (!rules) throw new Error("Cannot locate the client copy scanner");
  const scan = new Script(
    `${rules}\n(file.endsWith(".css") ? scanCss : scanSource)(file, decoder.decode(bytes));`,
    { filename: "verify-client-copy.mjs" },
  );
  const files = [
    ...panels.map((name) => `profile/${name}.tsx`),
    "profile/ByosSyncSheet.tsx",
    "profile/SettingsSheets.tsx",
    "profile/ProfileDashboardView.tsx",
    "profile/profile.css",
    ...readdirSync(new URL("features/update/", client), { withFileTypes: true })
      .filter((item) => item.isFile() && !item.name.startsWith("."))
      .filter((item) => /\.(?:[cm]?[jt]s|[jt]sx|json|css)$/i.test(item.name))
      .map((item) => `update/${item.name}`),
  ];

  it.each(files)("%s passes the client copy policy", (file) => {
    const problems: string[] = [];
    const bytes = readFileSync(new URL(`features/${file}`, client));
    scan.runInNewContext({
      ts,
      TextDecoder,
      file,
      bytes,
      root: ".",
      relative: () => file,
      console: { error: (problem: string) => problems.push(problem) },
    });
    expect(problems).toEqual([]);
  });
});

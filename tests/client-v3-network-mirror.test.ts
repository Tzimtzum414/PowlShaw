import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatClientAuthError } from "../apps/client/src/features/auth/AuthAndGlobalOverlays";
import {
  isDownloadAuthError,
  readingDownloadFailure,
} from "../apps/client/src/features/coreading/readingDownloadFailure";
import {
  classifyGoogleDriveError,
  connectionStatus,
} from "../apps/client/src/features/profile/cloudPresets";
import { getClientPort } from "../apps/client/src/ports/client-port";

vi.mock("@/reader/mark-ranges", () => import("../apps/client/src/reader/mark-ranges"));
vi.mock("@/components/primitives", () => ({}));
vi.mock("../apps/client/src/features/auth/CommandPalette", () => ({}));

const src = "apps/client/src";
const source = (file: string) => readFileSync(join(src, file), "utf8");

describe("browser preview connections", () => {
  const port = getClientPort();
  const origin = "https://powlshaw.com";
  const defaults = { origin, defaultOrigin: origin, isCustom: false };
  const mirror = "https://mirror.example.invalid:8443";
  const request = vi.fn(() => {
    throw new Error("Unexpected network request in browser preview");
  });

  beforeEach(() => {
    vi.stubGlobal("fetch", request.mockClear());
  });

  afterEach(async () => {
    try {
      await port.setApiOrigin(null);
      expect(request).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("normalizes the selected HTTPS origin and restores the default on reset", async () => {
    expect(await port.getApiOrigin()).toEqual(defaults);
    const custom = { origin: mirror, defaultOrigin: origin, isCustom: true };
    expect(await port.setApiOrigin("  https://MIRROR.example.invalid:8443/  ")).toEqual(custom);
    expect(await port.getApiOrigin()).toEqual(custom);
    expect(await port.setApiOrigin(null)).toEqual(defaults);
    await port.setApiOrigin(mirror);
    expect(await port.setApiOrigin("  ")).toEqual(defaults);
    expect(await port.getApiOrigin()).toEqual(defaults);
  });

  it.each([
    "http://mirror.invalid",
    "https://mirror.invalid/path",
    "https://mirror.invalid?query",
    "https://mirror.invalid#fragment",
    "https://name@mirror.invalid",
  ])("rejects %s without losing the selected mirror", async (invalid) => {
    const selected = await port.setApiOrigin(mirror);
    await expect(port.setApiOrigin(invalid)).rejects.toThrow(/HTTPS/);
    await expect(port.probeApiOrigin(invalid)).rejects.toThrow(/HTTPS/);
    expect(await port.getApiOrigin()).toEqual(selected);
  });

  it("previews the current or proposed server without committing a probe", async () => {
    await port.setApiOrigin(mirror);
    const preview = {
      ok: false,
      baseUrl: mirror,
      latencyMs: 0,
      errorCode: "browser_preview",
      message: "请在客户端中测试服务器连接",
    };
    expect(await port.probeApiOrigin()).toEqual(preview);
    expect(await port.probeApiOrigin(null)).toEqual(preview);
    expect(await port.probeApiOrigin(origin + "/")).toEqual({ ...preview, baseUrl: origin });
    expect((await port.getApiOrigin()).origin).toBe(mirror);
  });

  it("directs cloud connection tests to the installed client", async () => {
    expect(await port.testByosConnection({ provider: "webdav" })).toEqual({
      ok: false,
      latencyMs: 0,
      message: "请在客户端中测试云盘连接",
    });
  });
});

describe("login recovery", () => {
  it.each([
    [{ status: 503, code: "invalid_credentials" }, "破晓服务器正在维护"],
    [{ status: 401 }, "用户名或密码不正确"],
    [{ code: "invalid_credentials" }, "用户名或密码不正确"],
    [{ status: 429, retryAfterSec: 17 }, "17 秒后重试"],
    ["rate_limited:0", "30 秒后重试"],
    [new Error("ENOTFOUND"), "无法找到破晓服务器"],
    ["TLS certificate", "无法建立安全连接"],
    ["ETIMEDOUT", "连接超时"],
    ["offline", "当前设备未联网"],
    ["ENETUNREACH", "无法连接破晓主站"],
  ] as const)("classifies %j", (failure, expected) => {
    expect(formatClientAuthError(failure)).toContain(expected);
  });

  it("keeps unrecognized details out of the fallback message", () => {
    for (const failure of [null, "", new Error("内部诊断".repeat(500))]) {
      expect(formatClientAuthError(failure)).toBe("操作未能完成，请稍后重试。");
    }
  });

  it("lets only user edits update the controlled username across failures and retries", () => {
    const modal = source("features/auth/AuthAndGlobalOverlays.tsx");
    expect(modal.includes("value={identifier}")).toBe(true);
    expect(modal.match(/\bsetIdentifier\([^)]*\)/g)).toEqual(["setIdentifier(e.target.value)"]);
    expect(modal.includes("cleanUsername = identifier.trim()")).toBe(true);
    expect(/onLogin\(\{\s*identifier: cleanUsername\b/.test(modal)).toBe(true);
  });
});

describe("co-reading download failures", () => {
  it.each([
    {
      codes: ["unauthorized", "session_expired", "session_revoked", "http_401"],
      message: "登录已过期，请重新登录",
      auth: true,
    },
    { codes: ["timeout", "http_408"], message: "下载超时，请重试" },
    { codes: ["network_error"], message: "无法连接主站，请检查网络后重试" },
    { codes: ["not_enrolled"], message: "尚未加入共读，请先报名" },
    { codes: ["taken_down"], message: "该书已因版权原因下架" },
    {
      codes: ["unavailable", "internal_error", "http_500", "http_503", "http_599"],
      message: "服务暂时不可用，请稍后重试",
    },
    { codes: ["rate_limited", "rate_limited:60", "http_429"], message: "请求过于频繁，请稍后重试" },
    { codes: ["revision_conflict"], message: "书籍内容已更新，请重新下载" },
    { codes: ["forbidden", "http_403"], message: "暂无阅读权限，请检查报名状态" },
    { codes: ["not_found", "http_404"], message: "暂时无法获取该书，请刷新书目" },
  ])("maps $codes to $message without exposing diagnostics", ({ codes, message, auth }) => {
    for (const code of codes) {
      const failures: unknown[] = [
        code,
        { code, message: "internal diagnostics" },
        { errorCode: code },
        new Error(code),
      ];
      if (code.startsWith("http_")) failures.push({ status: Number(code.slice(5)) });
      for (const failure of failures) {
        expect(readingDownloadFailure(failure)).toBe(message);
        expect(isDownloadAuthError(failure)).toBe(auth ?? false);
      }
    }
  });

  it("prefers the book-specific reason to the transport status", () => {
    expect(readingDownloadFailure({ code: "taken_down", status: 404 })).toBe(
      "该书已因版权原因下架",
    );
    expect(readingDownloadFailure({ errorCode: "not_enrolled", status: 403 })).toBe(
      "尚未加入共读，请先报名",
    );
  });

  it("uses the download classifier in the book action and only prompts for login on auth failures", () => {
    const book = source("features/coreading/CoReadingBook.tsx");
    expect(book).toContain("if (isDownloadAuthError(cause))");
    expect(book).toContain("requiresLogin: true");
    expect(book).toMatch(/\breadingDownloadFailure,\s*\);/);
    expect(book).not.toContain("下载失败，重试");
  });

  it("rejects unknown, malformed and inherited names without leaking exception details", () => {
    for (const failure of [
      null,
      undefined,
      401,
      "constructor",
      "__proto__",
      "http_600",
      "http_503: internal diagnostics",
      "rate_limited:later",
      "rate_limited:12345678901",
      { code: "session_expired: internal diagnostics", status: "401" },
      new Error("unauthorized: internal diagnostics"),
      { code: "unknown", message: "internal diagnostics", status: 418 },
      {
        get code(): never {
          throw new Error("internal diagnostics");
        },
      },
    ]) {
      expect(readingDownloadFailure(failure)).toBe("下载未完成，请重试");
      expect(isDownloadAuthError(failure)).toBe(false);
    }
  });
});

describe("cached list notices", () => {
  it("uses the selected salon or library snapshot and falls back to stale bulletins without flashing during online SWR", () => {
    const space = source("features/powlshaw/PowlshawSpaceView.tsx");
    expect(space.includes("view.listCache?.salon ?? view.listCache?.[kind]")).toBe(true);
    expect(
      space.includes('channel === "askbox" ? undefined : salonView.listCache?.[channel]'),
    ).toBe(true);
    expect(
      space.includes(
        "staleListNotice?.stale && (view.isOffline || Boolean(staleListNotice.reason))",
      ),
    ).toBe(true);
    expect(space.includes('staleList ? channelName : staleBulletins ? "公告" : ""')).toBe(true);
    expect(space.includes("showCacheBanner")).toBe(true);
    expect(space.includes("正在显示${cachedContent}缓存")).toBe(true);
    expect(space.includes("onClick={reload}")).toBe(true);
  });

  it("only claims to show saved content when the affected co-reading section has rows", () => {
    const room = source("features/coreading/CoReadingView.tsx");
    expect(room.includes('isOffline ? "offline" : props.listIssues?.[section]')).toBe(true);
    expect(room.includes('stale: "内容未更新"')).toBe(true);
    expect(room.includes("listReasons[issue]")).toBe(true);
    expect(
      /section === "room"\s*\? props\.lobbyBooks\.length > 0\s*: props\.circleFeed\.length > 0/.test(
        room,
      ),
    ).toBe(true);
    expect(room.includes('hasContent ? reason + "，显示上次内容" : reason')).toBe(true);
    expect(room.includes("onRetry={refresh.reload}")).toBe(true);
  });

  it("keeps retired copy out of the active client views", () => {
    const views = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((file) =>
      file.endsWith(".tsx"),
    );
    expect(views.length).toBeGreaterThan(0);
    expect(views.filter((file) => /暂不支持|DAWN SUN-BIRD/.test(source(file)))).toEqual([]);
  });
});

describe("cloud connection status", () => {
  it.each([
    ["gdrive_client_mismatch", "Google Drive 授权配置不匹配，请联系管理员或改用其他云盘。"],
    ["gdrive_secret_invalid", "Google Drive 服务端凭据缺失或无效，请联系管理员或改用其他云盘。"],
  ])("shows a safe configuration message for %s even on a 503", (code, message) => {
    for (const error of [
      code,
      new Error(code),
      { code, status: 503, message: "internal diagnostics" },
    ]) {
      expect(classifyGoogleDriveError(error)).toEqual({ kind: "configuration", message });
    }
  });

  it("carries Drive configuration failures into the sheet and drops stale errors after reconnect", () => {
    const sheet = source("features/profile/ByosSyncSheet.tsx");
    expect(sheet).toContain("const failure = classifyGoogleDriveError(reason)");
    expect(sheet).toContain("error: failure.message");
    expect(sheet).toContain("failureKind: failure.kind");
    expect(sheet).toContain("!connected ? driveExchange?.error : undefined");
    expect(sheet).toContain("error?.message ?? exchangeError");
    expect(sheet).toContain("driveExchange?.failureKind");
    expect(sheet).toContain("error: effectiveError");
    expect(sheet).toContain('unavailable: failureKind === "configuration"');
  });

  it.each([
    [false, null, "", "未连接"],
    [false, "gdrive", "旧账号", "未连接"],
    [true, "gdrive", "", "已连接 · Google Drive"],
    [true, "gdrive", "Google Drive", "已连接 · Google Drive"],
    [true, "gdrive", "个人空间", "已连接 · Google Drive（个人空间）"],
    [true, "webdav", "dav.jianguoyun.com", "已配置 · 坚果云"],
    [true, "webdav", "dav.example.invalid", "已配置 · WebDAV"],
    [true, "s3", "store.r2.cloudflarestorage.com", "已配置 · Cloudflare R2"],
    [true, "s3", "store.example.invalid", "已配置 · S3"],
    [true, "onedrive", "", "需更换云盘 · OneDrive"],
    [true, null, "", "需更换云盘 · 个人云盘"],
  ] as const)("formats %s / %s / %s", (connected, provider, endpointLabel, expected) => {
    expect(connectionStatus({ connected, provider, endpointLabel })).toBe(expected);
  });
});

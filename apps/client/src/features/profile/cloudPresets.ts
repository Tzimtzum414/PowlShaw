import type { DriveProvider, ByosStatus } from "@/ports/types";
import type { CloudConnection } from "./ProfileDashboardView";

export const presets = [
  ["gdrive", "Google Drive", "授权后立即同步"],
  ["onedrive", "OneDrive", "授权访问应用文件夹"],
  ["jianguoyun", "坚果云", "邮箱与应用密码"],
  ["s3", "Cloudflare R2 / S3", "对象存储"],
  ["webdav", "自建 WebDAV / NAS", "个人服务器"],
] as const;

export type CloudPreset = (typeof presets)[number][0];
export type DirectPreset = Exclude<CloudPreset, DriveProvider>;

export type GoogleDriveFailure = {
  kind: "configuration" | "expired" | "denied" | "temporary" | "unknown";
  message: string;
};

const missingConfiguration = "Google Drive 授权配置缺失，请改用其他云盘。";
export const googleDriveTestingGuidance =
  "如果 Google 提示 403 或应用正在测试，请换用已获邀请的测试账号，或联系破晓管理员将你的 Google 账号加入测试名单。";

export type ByosFailure = {
  retryAfterSeconds?: number;
  code?: string;
  phase?: string;
  action?: string;
  retryable?: boolean;
  httpStatus?: number;
  attemptId?: string;
  message: string;
};

const failureAdvice: Record<string, string> = {
  auth_expired: "云盘授权已过期，请重新连接云盘。",
  refresh_unavailable: "无法续期云盘授权，请重新连接云盘。",
  scope_insufficient: "云盘授权范围不足，请重新连接并允许访问同步文件夹。",
  root_ambiguous: "找到多个同步文件夹，请检查文件夹并确认使用原来的目录。",
  root_missing: "找不到同步文件夹，请检查目录是否已被移动或删除。",
  root_invalid: "同步文件夹不可用，请检查目录和访问权限。",
  root_inaccessible: "无法访问同步文件夹，请检查文件夹的读写权限。",
  quota_exceeded: "云盘空间不足，请释放空间后重试。",
  journal_gap: "同步日志缺少记录，请检查云盘目录和文件是否完整。",
  journal_corrupt: "同步日志校验失败，请检查云盘中的日志副本。",
  journal_invalid: "同步日志格式无效，请检查云盘中的日志副本。",
  journal_collision: "同步日志存在冲突，请检查云盘中的文件版本。",
  extension_listing_incomplete: "扩展目录未完整列出，请检查云盘目录后重试。",
  invalid_translation_key_envelope: "翻译密钥同步文件无效，请检查云盘中的副本。",
  original_manifest_invalid: "云端原书清单无效，请在「原书管理」中重新同步。",
  original_integrity: "原书校验失败，请检查本机文件后重新同步。",
  cloud_object_missing: "云端文件缺失，请检查云盘目录。",
  database_schema: "本机数据库结构不兼容，请更新应用。",
  service_unavailable: "云盘服务暂时不可用，请稍后重试。",
  unauthorized: "云盘认证失败，请重新连接云盘。",
  forbidden: "云盘权限不足，请检查访问权限。",
  interrupted: "上次同步意外中断，请重试。",
  typography_invalid: "阅读排版设置无效，请检查字体与排版偏好后重试。",
  database_busy: "本机数据库正忙，请稍后重试。",
  database_error: "无法读写本机数据库，请检查本机存储空间后重试。",
  original_integrity_failure: "原书文件校验失败，请在「原书管理」检查原文件后重试。",
  network_error: "无法连接云盘，请检查网络后重试。",
  network_timeout: "连接超时，请检查网络后重试。",
  network_unreachable: "当前设备似乎处于离线状态，请检查网络连接后重试。",
  rate_limited: "请求过于频繁，请稍后重试，或开启「弱网稳健模式」减少并行传输。",
  server_unavailable: "云盘服务暂时不可用，请稍后重试。",
  sync_cancelled: "已取消同步。",
};

const stages: Record<string, string> = {
  preparing: "准备同步",
  auth: "验证云盘授权",
  authenticate: "验证云盘授权",
  refresh_auth: "续期云盘授权",
  resolve_root: "定位同步文件夹",
  root: "定位同步文件夹",
  read_local: "读取本机数据",
  read_local_data: "读取本机数据",
  load_local: "读取本机数据",
  local_snapshot: "读取本机数据",
  read_remote: "读取云端数据",
  remote_read: "读取云端数据",
  read_manifest: "读取同步索引",
  write_manifest: "写入同步索引",
  download_journal: "下载同步日志",
  upload_journal: "上传同步日志",
  apply_journal: "应用同步日志",
  upload_originals: "上传原书文件",
  download_originals: "下载原书文件",
  sync_extensions: "同步扩展数据",
  local_read: "读取本机数据",
  read_journal: "读取同步日志",
  write_journal: "写入同步日志",
  journal: "同步日志",
  metadata_upload: "上传进度与笔记",
  metadata_download: "拉取云端变动",
  upload: "上传数据",
  download: "下载数据",
  apply_remote: "应用云端变动",
  originals_upload: "上传原书文件",
  originals_download: "下载原书文件",
  extensions: "同步扩展数据",
  typography: "同步阅读排版",
  commit: "提交同步结果",
  committing: "提交同步结果",
  auditing: "核查云端空间",
  pruning: "清理云端碎片",
  deleting: "删除云端原书",
  deletion: "删除云端原书",
  deletions: "处理云端删除记录",
  reconcile: "核对云端记录",
  credentials: "读取云盘授权",
  refresh: "续期云盘授权",
  vault: "访问云盘目录",
  metadata: "同步进度与笔记",
  database: "保存同步结果",
  originals: "同步原书文件",
  write: "测试写入权限",
  diagnose: "网络诊断",
};

function identifier(value: unknown) {
  if (typeof value !== "string" || !/^[\w-]{1,80}$/.test(value)) return undefined;
  return value
    .replace(/([a-z])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/-/g, "_");
}

export function syncStageLabel(phase?: string) {
  const key = identifier(phase);
  if (key && Object.hasOwn(stages, key)) return stages[key];
  return phase && /^[\p{Script=Han}]{2,16}$/u.test(phase) ? phase : "";
}

// The native DTO is sanitized. Still restrict display to short reader-facing
// summaries, including when reading history produced by older clients.
export function safeCloudSummary(value: unknown) {
  if (typeof value !== "string") return "";
  const summary = value.trim();
  if (
    !summary ||
    summary.length > 160 ||
    /密钥|口令|密码|凭据|令牌|调试|联调|开发(?:模式|专用|中)|占位|(?:模拟|演示|假)数据|待接入/.test(
      summary,
    ) ||
    /零网页|零演示|实色净纸|官方精选|让第一本书|离线写下的随笔|精选书单/.test(summary) ||
    !/^(?:[\p{Script=Han}，。！？、：；（）「」《》“”·—\- ]|Google Drive|OneDrive|WebDAV|SOCKS5h?|HTTPS?|DNS|TLS|SSL|VPN|Wi-Fi|Client ID|PAC|S3|R2|\d{1,4}(?= ?[本份项次秒条处毫秒]))+$/u.test(
      summary,
    )
  )
    return "";
  return summary;
}

function failureCode(value: string) {
  const normalized = identifier(value)?.replace(/^byos_/, "");
  if (normalized && Object.hasOwn(failureAdvice, normalized)) return normalized;
  const text = value.toLowerCase();
  const code = Object.keys(failureAdvice).find((key) => text.includes(key));
  if (code) return code;
  if (/sqlite_busy|sqlite_locked|database is locked|数据库正忙/.test(text)) return "database_busy";
  if (/sqlite|database_error/.test(text)) return "database_error";
  if (/journal|同步日志/.test(text)) return "journal_gap";
  if (/typography/.test(text)) return "typography_invalid";
  if (/insufficient.scope|scope_denied/.test(text)) return "scope_insufficient";
  if (/root_not_found|root_missing/.test(text)) return "root_missing";
  if (/root_(?:invalid|denied|unavailable)|folder_not_found/.test(text)) return "root_inaccessible";
  return undefined;
}

// Never display the original diagnostic. It can contain private connection details.
export function classifyCloudNetworkError(message: string): string {
  const code = failureCode(message);
  if (code && !code.startsWith("network_") && code !== "rate_limited") {
    return failureAdvice[code] ?? "";
  }
  if (/offline|network_unreachable|enetunreach|没有网络|离线/i.test(message))
    return "当前设备似乎处于离线状态，请检查网络连接后重试。";
  if (/\b407\b|proxy_auth|proxy_error|proxy|socks|代理/i.test(message))
    return "代理连接失败，请在「网络与代理」点击「自动检测本机代理」、尝试「直连」或检查「自定义代理」地址。";
  if (/connection_reset|econnreset|reset by peer|10054|连接被重置/i.test(message))
    return "连接被网络重置，请确认代理客户端已启用规则或全局模式，或开启「弱网稳健模式」后重试。";
  if (/tls|ssl|certificat|证书|安全连接/i.test(message))
    return "安全连接失败，请检查设备时间和云盘证书，再重新连接。";
  if (/dns|enotfound|eai_again|resolve host|name resolution|域名/i.test(message))
    return "无法解析云盘域名，请核对服务地址、开启本机代理或切换网络后重试。";
  if (/\b429\b|rate.?limit|too many requests|频繁|限流/i.test(message))
    return "请求过于频繁，请稍后重试，或开启「弱网稳健模式」减少并行传输。";
  if (/timed?\s*out|etimedout|超时/i.test(message))
    return "连接超时，请检查网络或代理链路，或开启「弱网稳健模式」后重试。";
  if (/\b401\b|invalid_grant/i.test(message)) return failureAdvice.auth_expired ?? "";
  return code ? (failureAdvice[code] ?? "") : "";
}

function unpackFailure(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "string" && value.length <= 8192 && value.trimStart().startsWith("{")) {
    try {
      value = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

export function cloudError(error: unknown, fallback: string): ByosFailure {
  let data = unpackFailure(error);
  // Native rejections can be plain objects, wrapped payloads or Error instances
  // with non-enumerable message/cause. Bound the walk for cyclic causes.
  for (let depth = 0; data && depth < 4; depth++) {
    const inner: Record<string, unknown> | undefined =
      unpackFailure(data.failure) ??
      unpackFailure(data.payload) ??
      unpackFailure(data.error) ??
      unpackFailure(data.cause) ??
      unpackFailure(data.message);
    if (!inner) break;
    data = {
      ...data,
      failure: null,
      payload: null,
      error: null,
      cause: null,
      ...inner,
      message: inner.message ?? inner.errorSummary ?? data.message,
    };
  }
  const raw = data?.message ?? data?.errorSummary ?? data?.error ?? data?.payload ?? error;
  const message = typeof raw === "string" ? raw : "";
  const status = data?.httpStatus ?? data?.http_status ?? data?.status;
  const httpStatus =
    typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599
      ? status
      : undefined;
  const rawCode = data?.code ?? data?.errorCode;
  const code = identifier(rawCode)?.replace(/^byos_/, "") ?? failureCode(message);
  const action = identifier(data?.action);
  const phase = data?.phase ?? data?.stage;
  const attemptId = data?.attemptId ?? data?.attempt_id;
  const retryAfterRaw = data?.retryAfterSeconds ?? data?.retry_after_seconds;
  const retryAfterSeconds =
    typeof retryAfterRaw === "number" &&
    Number.isInteger(retryAfterRaw) &&
    retryAfterRaw >= 0 &&
    retryAfterRaw <= 86400
      ? retryAfterRaw
      : undefined;
  const knownCode = (code && failureCode(code)) || failureCode(message);
  const advice = knownCode ? failureAdvice[knownCode] : undefined;
  const legacy =
    !data?.phase &&
    !data?.stage &&
    !data?.action &&
    typeof data?.retryable !== "boolean" &&
    (!rawCode || !advice);
  const diagnostic = [typeof rawCode === "string" ? rawCode : "", message, httpStatus].join(" ");
  const summary = data && (safeCloudSummary(message) || safeCloudSummary(data.errorSummary));
  const reason =
    (summary && !/^同步失败(?:，请检查网络和云盘配置后重试)?[。！]?$/.test(summary) && summary) ||
    ((legacy ||
      (code &&
        /^(?:timeout|offline|dns_error|proxy_error|tls_error|connection_reset)$/.test(code))) &&
      classifyCloudNetworkError(diagnostic)) ||
    advice ||
    (httpStatus === 401 && failureAdvice.auth_expired) ||
    (httpStatus === 403 && failureAdvice.scope_insufficient) ||
    (httpStatus === 429 && "请求过于频繁，请稍后重试。") ||
    (httpStatus && "云盘请求失败（HTTP " + httpStatus + "）。") ||
    fallback;
  return {
    message: reason,
    ...(code && { code }),
    ...(typeof phase === "string" && phase.length <= 80 && { phase }),
    ...(typeof data?.retryable === "boolean" && { retryable: data.retryable }),
    ...(retryAfterSeconds !== undefined && { retryAfterSeconds }),
    ...(action && { action }),
    ...(httpStatus && { httpStatus }),
    ...(typeof attemptId === "string" && /^[\w.-]{1,128}$/.test(attemptId) && { attemptId }),
  };
}

// In-source Vitest cases share the exact production parser without a runtime import.
const cloudTests = (import.meta as ImportMeta & { vitest?: typeof import("vitest") }).vitest;
if (cloudTests) {
  const { it, expect } = cloudTests;

  it("keeps a nested native failure and its stage ahead of transport diagnostics", () => {
    const failure = {
      code: "database_busy",
      phase: "read_local",
      retryable: true,
      action: "retry",
      httpStatus: 503,
      attemptId: "attempt-a",
      message: "本机数据库正忙，请稍后重试。",
    };
    const error = Object.assign(new Error("timeout"), { payload: { failure } });
    expect(cloudError(error, "未完成")).toEqual(failure);
    expect(syncStageLabel(failure.phase)).toBe("读取本机数据");
  });

  it("does not display raw diagnostics or replace journal repair with a proxy tip", () => {
    const failure = cloudError(
      { code: "journal_gap", message: "<REDACTED> proxy", retryable: false },
      "未完成",
    );
    expect(failure.message).toContain("检查云盘目录");
    expect(failure.retryable).toBe(false);
    expect(cloudError(new Error("<REDACTED>"), "未完成").message).toBe("未完成");
  });

  it("classifies legacy database failures separately from offline and quota failures", () => {
    expect(classifyCloudNetworkError("SQLITE_BUSY")).toContain("数据库");
    expect(classifyCloudNetworkError("offline")).toContain("离线");
    expect(classifyCloudNetworkError("quota_exceeded")).toContain("空间不足");
    expect(classifyCloudNetworkError("unknown")).toBe("");
    expect(cloudError({ code: "proxy_error" }, "未完成").message).toContain("代理");
  });
}

export function classifyGoogleDriveError(error: unknown): GoogleDriveFailure {
  const detail = error as { code?: unknown; message?: unknown; status?: unknown } | null;
  const value = (
    typeof error === "object" ? [detail?.code, detail?.message, detail?.status] : [error]
  )
    .filter((part) => typeof part === "string" || typeof part === "number")
    .join(" ")
    .toLowerCase();

  if (value.includes("native_required"))
    return { kind: "unknown", message: "请在 PowlShaw 客户端中连接 Google Drive。" };
  if (value.includes("gdrive_client_mismatch"))
    return {
      kind: "configuration",
      message: "Google Drive 授权配置不匹配，请联系管理员或改用其他云盘。",
    };
  if (value.includes("gdrive_secret_invalid"))
    return {
      kind: "configuration",
      message: "Google Drive 服务端凭据缺失或无效，请联系管理员或改用其他云盘。",
    };
  // Older exchanges retained only the safe display message.
  if (value.includes("gdrive_not_configured") || error === missingConfiguration)
    return { kind: "configuration", message: missingConfiguration };
  if (
    value.includes("gdrive_invalid_state") ||
    value.includes("invalid_grant") ||
    value.includes("expired")
  )
    return { kind: "expired", message: "授权已过期，请重新授权。" };
  const advice = classifyCloudNetworkError(value);
  if (advice) return { kind: "temporary", message: advice };
  if (value.includes("network_error"))
    return {
      kind: "temporary",
      message: "无法连接 Google Drive，请检查网络后重试，或选择其他云盘。",
    };
  if (value.includes("gdrive_unavailable"))
    return {
      kind: "temporary",
      message: "Google Drive 服务暂时不可用，请稍后重试或选择其他云盘。",
    };
  if (value.includes("access_denied") || /\b403\b/.test(value))
    return {
      kind: "denied",
      message: "Google 未授予访问权限。你可以重新授权或选择其他云盘。" + googleDriveTestingGuidance,
    };
  return { kind: "unknown", message: "Google 授权未完成，请重新授权。" };
}

export const defaultJianGuoYunUrl = "https://dav.jianguoyun.com/dav/PowlShaw/";
const nutCloud = new URL(defaultJianGuoYunUrl);

function hostName(label: string) {
  try {
    return new URL(label.includes("://") ? label : "https://" + label).hostname;
  } catch {
    return "";
  }
}

type CloudIdentity = Pick<ByosStatus, "connected" | "provider" | "endpointLabel">;

export function syncFeedback(
  latest: Pick<ByosStatus, "conflicts" | "omittedBookFiles" | "latestAttempt"> | void,
  wasCancelled: boolean,
  item: boolean,
): { state: "neutral" | "success"; message: string } {
  if (wasCancelled) return { state: "neutral", message: "已取消同步。" };
  if (!latest) return { state: "neutral", message: "请在同步记录中确认本次结果。" };
  if (latest.conflicts.length) {
    return { state: "neutral", message: "请核对两个版本，再继续同步。" };
  }
  if (latest.omittedBookFiles) {
    return {
      state: "neutral",
      message: `有 ${latest.omittedBookFiles} 份原书文件未同步，请在「原书管理」查看。`,
    };
  }
  if (latest.latestAttempt?.outcome === "partial")
    return { state: "neutral", message: "部分项目未同步，请检查同步记录。" };
  return { state: "success", message: item ? "这本书已同步。" : "已与云盘同步。" };
}

export function canSync(byos: CloudIdentity) {
  return (
    byos.connected &&
    (byos.provider === "onedrive" ||
      byos.provider === "gdrive" ||
      byos.provider === "webdav" ||
      byos.provider === "s3")
  );
}

export function connectionStatus(byos: CloudIdentity) {
  if (!byos.connected) return "未连接";
  if (byos.provider === "onedrive")
    return byos.endpointLabel && byos.endpointLabel !== "OneDrive"
      ? "已连接 · OneDrive（" + byos.endpointLabel + "）"
      : "已连接 · OneDrive";
  if (byos.provider === "gdrive") {
    return byos.endpointLabel && byos.endpointLabel !== "Google Drive"
      ? `已连接 · Google Drive（${byos.endpointLabel}）`
      : "已连接 · Google Drive";
  }
  const name = connectionName(byos);
  return canSync(byos) ? `已配置 · ${name}` : `需更换云盘 · ${name}`;
}

export function connectionName({ provider, endpointLabel }: CloudIdentity) {
  const host = hostName(endpointLabel);
  switch (provider) {
    case "gdrive":
      return "Google Drive";
    case "onedrive":
      return "OneDrive";
    case "s3":
      return /(^|\.)r2\.cloudflarestorage\.com$/.test(host) ? "Cloudflare R2" : "S3";
    case "webdav":
      return host === nutCloud.hostname ? "坚果云" : "WebDAV";
    default:
      return "个人云盘";
  }
}

export function currentPreset(byos: CloudIdentity): CloudPreset {
  if (!byos.connected || byos.provider === "gdrive") return "gdrive";
  if (byos.provider === "s3") return "s3";
  if (byos.provider === "onedrive") return "onedrive";
  return hostName(byos.endpointLabel) === nutCloud.hostname ? "jianguoyun" : "webdav";
}

// Read the current form only at the point of testing or saving. Neither the
// test result nor the local preferences ever store the connection fields.
export function readConnection(preset: DirectPreset, data: FormData): CloudConnection | string {
  const value = (name: string) => String(data.get(name) ?? "").trim();
  const username = value("account");
  const secret = String(data.get("secret") ?? "");
  if (!username || !secret) return "请填写完整的账号和密码。";
  let endpointUrl = value("endpoint");
  if (preset === "jianguoyun") {
    const path = value("path");
    if (!path) endpointUrl = defaultJianGuoYunUrl;
    else {
      if (/^[a-z]+:|^[/\\]{2}/i.test(path)) return "请在高级设置里只填文件夹路径。";
      const url = new URL(defaultJianGuoYunUrl);
      url.pathname = path;
      endpointUrl = url.href;
    }
  } else {
    try {
      const url = new URL(endpointUrl);
      if (!["https:", "http:"].includes(url.protocol) || url.username || url.password)
        return "请填写不含账号和密码的服务地址。";
    } catch {
      return "请填写完整的服务地址。";
    }
  }
  if (preset === "s3") {
    const bucket = value("bucket");
    if (!bucket) return "请填写存储桶名称。";
    return {
      provider: "s3",
      endpointUrl,
      username,
      secret,
      bucket,
      region: value("region") || "auto",
    };
  }
  return { provider: "webdav", endpointUrl, username, secret };
}

export const autoSyncKey = "powlshaw.profile.autoSyncOnLaunch";
export function readAutoSyncOnLaunch(initial = false) {
  try {
    const stored = localStorage.getItem(autoSyncKey);
    return stored === null ? initial : stored === "true";
  } catch {
    return initial;
  }
}

const callbackEncoder = new TextEncoder();

function validCallbackValue(value: string) {
  return (
    value.length > 0 &&
    callbackEncoder.encode(value).length <= 2048 &&
    !/[\p{Cc}\p{White_Space}\uFFFD]/u.test(value)
  );
}

export function driveCallback(url: string, provider: DriveProvider) {
  try {
    const raw = url.trim();
    if (raw.includes("#") || /\p{Cc}|%(?![\da-f]{2})/iu.test(raw)) return null;
    const parsed = new URL(raw);
    const target = raw.slice(0, raw.indexOf("?"));
    const mobile = target === `com.powlshaw.app://oauth/${provider}`;
    const desktop =
      Number(parsed.port) >= 1024 && target === `http://127.0.0.1:${parsed.port}/oauth/${provider}`;
    if (!mobile && !desktop) return null;

    const params = parsed.searchParams;
    const direct = params.has("state");
    if (direct && provider !== "onedrive") return null;
    const key = direct ? "state" : "nonce";
    const value = params.get(key);
    if (!value || !/^[A-Za-z0-9_-]{16,128}$/.test(value)) return null;
    const code = params.get("code");
    const error = params.get("error");
    if ((code === null) === (error === null)) return null;
    for (const [name, field] of params) {
      if (params.getAll(name).length !== 1) return null;
      if (name === key) continue;
      if (name === "code" || name === "error" || (direct && name === "session_state")) {
        if (!validCallbackValue(field)) return null;
      } else if (direct && error && name === "error_description") {
        if (!field || callbackEncoder.encode(field).length > 4096) return null;
      } else return null;
    }
    // Match sync.rs direct_nonce. Existing live, paste and restart consumers
    // compare this opaque value with the one returned by the pending attempt.
    const nonce = direct ? `direct_pkce:${mobile ? "mobile" : parsed.port}:${value}` : value;
    return { nonce, code, error };
  } catch {
    return null;
  }
}

export function driveFailure(error: unknown, provider: DriveProvider): GoogleDriveFailure {
  if (provider === "gdrive") return classifyGoogleDriveError(error);
  const reason = error as { code?: unknown; message?: unknown; status?: unknown } | null;
  const value = (
    typeof error === "object" ? [reason?.code, reason?.message, reason?.status] : [error]
  )
    .filter((part) => typeof part === "string" || typeof part === "number")
    .join(" ")
    .toLowerCase();
  if (value.includes("invalid_custom_client_id"))
    return {
      kind: "unknown",
      message: "自定义 Microsoft 应用编号格式不正确，请检查标准 UUID 后重试。",
    };
  if (value.includes("onedrive_not_configured") || value.includes("not_configured"))
    return {
      kind: "configuration",
      message:
        "服务端尚未配置默认 OneDrive 应用编号。你可以在下方展开「自定义 Microsoft 应用编号」直接连接，或改用其他云盘。",
    };
  if (value.includes("onedrive_client_mismatch"))
    return {
      kind: "configuration",
      message: "OneDrive 应用编号配置不匹配，请核对后重试或改用其他云盘。",
    };
  if (value.includes("onedrive_secret_invalid"))
    return {
      kind: "configuration",
      message: "OneDrive 服务端凭据无效，请联系管理员或在下方使用自定义应用编号。",
    };
  if (value.includes("onedrive_unavailable"))
    return {
      kind: "temporary",
      message: "OneDrive 授权服务暂时不可用，请检查代理链路后稍后重试。",
    };
  if (/access_denied|\b403\b/.test(value))
    return { kind: "denied", message: "OneDrive 未授予访问权限，请重新授权。" };
  if (/expired|invalid_state|invalid_grant/.test(value)) return classifyGoogleDriveError("expired");
  return {
    kind: "temporary",
    message: classifyCloudNetworkError(value) || "OneDrive 授权未完成，请重新授权。",
  };
}

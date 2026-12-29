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

// Never display the original error. It can contain private connection details.
export function classifyCloudNetworkError(message: string): string {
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
  return "";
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

export function driveCallback(url: string, provider: DriveProvider) {
  try {
    const parsed = new URL(url.trim());
    const mobile =
      parsed.protocol === "com.powlshaw.app:" &&
      parsed.host === "oauth" &&
      parsed.pathname === "/" + provider;
    const desktop =
      parsed.protocol === "http:" &&
      parsed.hostname === "127.0.0.1" &&
      !!parsed.port &&
      parsed.pathname === "/oauth/" + provider;
    const params = parsed.searchParams;
    if (
      (!mobile && !desktop) ||
      parsed.username ||
      parsed.password ||
      params.getAll("nonce").length !== 1 ||
      params.getAll("code").length > 1
    )
      return null;
    return {
      nonce: params.get("nonce"),
      code: params.get("code"),
      error: params.has("error") ? params.get("error") || "access_denied" : null,
    };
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

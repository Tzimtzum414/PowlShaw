import type { ByosStatus } from "@/ports/types";
import type { CloudConnection } from "./ProfileDashboardView";

export const presets = [
  ["gdrive", "Google Drive", "授权后立即同步"],
  ["jianguoyun", "坚果云", "邮箱与应用密码"],
  ["s3", "Cloudflare R2 / S3", "对象存储"],
  ["webdav", "自建 WebDAV / NAS", "个人服务器"],
] as const;

export type CloudPreset = (typeof presets)[number][0];
export type DirectPreset = Exclude<CloudPreset, "gdrive">;

export type GoogleDriveFailure = {
  kind: "configuration" | "expired" | "denied" | "temporary" | "unknown";
  message: string;
};

const missingConfiguration = "Google Drive 授权配置缺失，请改用其他云盘。";
export const googleDriveTestingGuidance =
  "如果 Google 提示 403 或应用正在测试，请换用已获邀请的测试账号，或联系破晓管理员将你的 Google 账号加入测试名单。";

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
  if (value.includes("timeout") || value.includes("network_error"))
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
    (byos.provider === "gdrive" || byos.provider === "webdav" || byos.provider === "s3")
  );
}

export function connectionStatus(byos: CloudIdentity) {
  if (!byos.connected) return "未连接";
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
  if (byos.provider === "onedrive") return "gdrive";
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

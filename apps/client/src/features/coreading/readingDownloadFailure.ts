const messages = {
  unauthorized: "登录已过期，请重新登录",
  timeout: "下载超时，请重试",
  network_error: "无法连接主站，请检查网络后重试",
  not_enrolled: "尚未加入共读，请先报名",
  taken_down: "该书已因版权原因下架",
  unavailable: "服务暂时不可用，请稍后重试",
  rate_limited: "请求过于频繁，请稍后重试",
  revision_conflict: "书籍内容已更新，请重新下载",
  forbidden: "暂无阅读权限，请检查报名状态",
  not_found: "暂时无法获取该书，请刷新书目",
  source_missing: "缺少共读源文件，暂时无法下载或重新解析，请联系发起人补充源文件",
};

function knownCode(value: unknown): keyof typeof messages | undefined {
  if (typeof value !== "string") return;
  switch (value) {
    case "session_expired":
    case "session_revoked":
    case "http_401":
      return "unauthorized";
    case "http_408":
      return "timeout";
    case "http_403":
      return "forbidden";
    case "http_404":
      return "not_found";
    case "http_429":
      return "rate_limited";
    case "missing_source":
    case "no_source":
    case "source_unavailable":
      return "source_missing";
    case "internal_error":
      return "unavailable";
  }
  if (/^http_5\d{2}$/.test(value)) return "unavailable";
  if (/^rate_limited:\d{1,10}$/.test(value)) return "rate_limited";
  if (Object.hasOwn(messages, value)) return value as keyof typeof messages;
}

// IPC can reject with a code or an error object. Never search arbitrary text for codes.
export function downloadCode(error: unknown) {
  if (!error || typeof error !== "object") return knownCode(error);
  try {
    const { code, errorCode, status, message } = error as Record<string, unknown>;
    return (
      knownCode(code) ??
      knownCode(errorCode) ??
      knownCode(message) ??
      (typeof status === "number" ? knownCode(`http_${status}`) : undefined)
    );
  } catch {
    // A malformed rejection may have throwing accessors.
    return undefined;
  }
}

export function readingDownloadFailure(error: unknown): string {
  const code = downloadCode(error);
  return code ? messages[code] : "下载未完成，请重试";
}

export function isDownloadAuthError(error: unknown): boolean {
  return downloadCode(error) === "unauthorized";
}

const nonResumableCodes = new Set([
  "taken_down",
  "forbidden",
  "revision_conflict",
  "unauthorized",
  "not_enrolled",
  "not_found",
  "source_missing",
]);

export function isResumableDownloadError(error: unknown): boolean {
  const code = downloadCode(error);
  return !nonResumableCodes.has(code ?? "");
}

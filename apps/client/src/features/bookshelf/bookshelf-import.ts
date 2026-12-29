import type { ImportFailureReport } from "@/ports/client-port";
import type { BookRemoveDiskResult, BookRemoveMode, BookRemoveResult } from "@/ports/types";

// Count attempts, including failed files. The caller clears importingNote in finally.
export async function* filesWithImportProgress(
  files: readonly File[],
  setImportingNote: (note: string) => void,
) {
  for (const [index, file] of files.entries()) {
    setImportingNote(
      files.length === 1 ? "正在导入书籍…" : `正在导入第 ${index + 1} / ${files.length} 本…`,
    );
    // Give the UI a turn before file decoding, even after a synchronous validation failure.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    yield file;
  }
}

const archiveMessage = "压缩包已损坏或格式异常，请重新下载";
const failureMessages: Readonly<Record<string, string>> = {
  import_drm_protected: "文件已加密（DRM），无法导入",
  import_permission_denied: "没有读取权限，请授权后重试",
  import_empty_file: "文件没有可读内容",
  import_no_book: "文件没有可读内容",
  import_file_too_large: "文件过大，单个文件不能超过 512 MiB",
  import_unsupported_format: "不支持此文件格式",
  import_directory_unsupported: "无法导入文件夹，请选择书籍文件",
  import_corrupt_archive: archiveMessage,
  import_corrupted_archive: archiveMessage,
  import_archive_corrupt: archiveMessage,
  import_corrupt_zip: archiveMessage,
  import_invalid_archive: archiveMessage,
  import_invalid_zip: archiveMessage,
  import_storage_full: "设备剩余空间不足，请清理后重试",
  import_db_busy: "书库正在处理其他任务，请稍后重试",
  import_cancelled: "已取消导入",
  import_file_changed: "导入过程中原文件被修改，请重试",
  import_no_readable_content: "未解析出可读章节或页面",
  import_duplicate: "书架中已有这本书",
  import_file_not_found: "找不到文件，请重新选择",
  native_required: "请在 PowlShaw 客户端导入",
};

function importFailureCode(reason: string) {
  // A generic wrapper may precede a more specific code or system error.
  for (const [token] of reason.matchAll(/\b(?:import_[a-z0-9_]+|native_required)\b/gi)) {
    const code = token.toLowerCase();
    if (Object.hasOwn(failureMessages, code)) return code;
  }
  if (/\b(?:ENOSPC|no space)\b/i.test(reason)) return "import_storage_full";
  if (/\b(?:SQLITE_BUSY|database is locked)\b/i.test(reason)) return "import_db_busy";
  if (/\b(?:no chapters|no readable pages)\b/i.test(reason)) return "import_no_readable_content";
  if (/\b(?:NotAllowedError|EACCES|EPERM|permission denied|access denied)\b/i.test(reason))
    return "import_permission_denied";
  if (/\b(?:invalid zip|corrupt(?:ed)? (?:zip|archive)|crc(?:32)? mismatch)\b/i.test(reason))
    return "import_corrupt_archive";
  return "unknown";
}

export function importFailureMessage(reason: string) {
  return failureMessages[importFailureCode(reason)] ?? "导入失败，请检查文件和剩余空间";
}

// A title or filename must not add extra rows to a multi-line report.
function reportName(name: string) {
  return name.replace(/[\r\n\u2028\u2029]+/g, " ").trim();
}

export function importFailureNotice({ importedCount, failures }: ImportFailureReport) {
  if (!failures.length) return importedCount ? `已导入 ${importedCount} 本书` : "";
  const summary = importedCount
    ? `已导入 ${importedCount} 本书，另有 ${failures.length} 个文件未导入`
    : `${failures.length} 个文件未导入`;
  return [
    summary,
    ...failures.map(({ name, reason }) => `${reportName(name)} · ${importFailureMessage(reason)}`),
  ].join("\n");
}

const diskWarnings = {
  permission_denied: "没有删除权限，磁盘原文件未删除",
  unsupported: "设备不支持删除原文件，磁盘原文件未删除",
  not_found: "找不到磁盘原文件",
  skipped: "已跳过删除磁盘原文件",
} as const satisfies Record<Exclude<BookRemoveDiskResult["status"], "deleted" | "trashed">, string>;

export function formatRemoveOutcomeNotice(
  result: BookRemoveResult,
  mode: BookRemoveMode,
): { message: string; detail?: string; tone: "success" | "neutral" | "error" } {
  const removed = result.removedBookIds.length;
  const released = result.releasedBookIds.length;
  const failures = new Set(result.failedBookIds);
  for (const failure of result.failedDetails ?? []) failures.add(failure.bookId);
  const failed = failures.size;
  const summary: string[] = [];
  const details: string[] = [];
  if (removed) summary.push(`已从书架移除 ${removed} 本书`);
  if (released) summary.push(`已释放 ${released} 本书的本机副本`);
  if (failed) summary.push(`${failed} 本书处理失败`);

  // Reasons can contain native diagnostics and paths. Only expose known outcomes.
  const failedAction = mode === "release_copy" ? "未能释放本机副本" : "未能从书架移除";
  for (const failure of result.failedDetails ?? []) {
    const title = reportName(failure.title ?? "");
    if (title) details.push(`《${title}》· ${failedAction}`);
  }

  let deleted = 0;
  let trashed = 0;
  let diskIssues = 0;
  for (const file of result.diskFileResults ?? []) {
    if (file.status === "deleted") deleted++;
    else if (file.status === "trashed") trashed++;
    else {
      diskIssues++;
      const title = reportName(file.title);
      const warning = diskWarnings[file.status];
      details.push(title ? `《${title}》· ${warning}` : warning);
    }
  }
  if (trashed) summary.push(`${trashed} 个原文件已移入回收站`);
  if (deleted) summary.push(`已删除 ${deleted} 个原文件`);
  if (diskIssues) summary.push(`${diskIssues} 个原文件未删除`);
  const unconfirmed = mode === "delete_with_file" && removed > 0 && !result.diskFileResults?.length;
  if (unconfirmed) summary.push("未收到磁盘原文件的删除结果，请检查原文件");
  if (result.partial && !failed && !diskIssues && !unconfirmed) summary.push("部分操作未完成");

  const changed = removed + released + deleted + trashed > 0;
  const incomplete = result.partial || failed > 0 || diskIssues > 0 || unconfirmed;
  const tone = changed ? (incomplete ? "neutral" : "success") : incomplete ? "error" : "neutral";
  return {
    message: summary.join("，") || "书架没有变化",
    ...(details.length > 0 && { detail: details.join("\n") }),
    tone,
  };
}

// 层次：总占用与可回收空间优先，数据位置与分类占比次之，按书明细与监听文件夹收于下方。
// 沿用 --bg-sheet、--ink-primary、--border-hair，所有文案清晰直白。
import { useDeferredValue, useEffect, useMemo, useState } from "react";
import { ConfirmDialog, useConfirmIntent } from "@/components/ConfirmDialog";
import { Icon } from "@/components/primitives";
import { getClientPort, isTauriRuntime, nativePlatform } from "@/ports/client-port";
import type {
  BookStorageUsage,
  JobSnapshot,
  ShelfBook,
  StorageLocationItem,
  StorageUsageBreakdown,
  WatchRootItem,
} from "@/ports/types";
import { formatBytes, formatTime, SettingsGroup, useProfileAction } from "./ProfileShared";

export interface StorageManagerPanelProps {
  readonly storage: StorageUsageBreakdown;
  readonly books: readonly ShelfBook[];
  readonly watchRoots: readonly WatchRootItem[];
  readonly onAddWatchRoot: () => Promise<void>;
  readonly onRemoveWatchRoot: (id: string) => Promise<void>;
  readonly onClearCache: (
    clearIncompleteTransfers?: boolean,
    categories?: readonly string[],
  ) => Promise<StorageUsageBreakdown>;
  readonly onRefreshStorage?: () => void;
  readonly onNotify: (message: string, tone?: "neutral" | "success" | "error") => void;
}

function totalUsage(storage: StorageUsageBreakdown) {
  return (
    storage.totalDiskBytes ??
    storage.localBooksBytes +
      (storage.localParsedTextBytes ?? 0) +
      storage.coReadingCacheBytes +
      storage.coverThumbnailsBytes +
      storage.ftsIndexBytes +
      (storage.notesAndDbBytes ?? 0)
  );
}

const CLEANABLE_OPTIONS = [
  { id: "covers", label: "多余封面缩略图" },
  { id: "network", label: "社区与共读列表缓存" },
  { id: "temp", label: "临时与分享缓存" },
  { id: "installers", label: "旧版本安装包" },
  { id: "translation", label: "译文缓存" },
] as const;

export function StorageManagerPanel({
  storage,
  books,
  watchRoots,
  onAddWatchRoot,
  onRemoveWatchRoot,
  onClearCache,
  onRefreshStorage,
  onNotify,
}: StorageManagerPanelProps) {
  const port = getClientPort();
  const { run, status, busy } = useProfileAction();
  const confirm = useConfirmIntent<
    | {
        kind: "migrate";
        locationKind: "data_root" | "books_dir";
        ticketId: string;
        displayName: string;
      }
    | { kind: "release_book"; book: ShelfBook }
  >();
  const platform = nativePlatform();
  const isNative = isTauriRuntime();

  const [jobProgress, setJobProgress] = useState<JobSnapshot | null>(null);
  const [locations, setLocations] = useState<readonly StorageLocationItem[]>([]);
  const [selectedCategories, setSelectedCategories] = useState<readonly string[]>(() =>
    CLEANABLE_OPTIONS.map((c) => c.id),
  );
  const [showBooks, setShowBooks] = useState(false);
  const [bookQuery, setBookQuery] = useState("");
  const deferredBookQuery = useDeferredValue(bookQuery);
  const [bookUsages, setBookUsages] = useState<Record<string, BookStorageUsage>>({});
  const [loadingBookId, setLoadingBookId] = useState<string | null>(null);

  useEffect(() => {
    if (!isNative || !port.getStorageLocations) return;
    let active = true;
    void port
      .getStorageLocations()
      .then((list) => {
        if (active) setLocations(list);
      })
      .catch(() => {
        if (active) onNotify("暂时无法读取数据位置，请重新打开存储管理。", "error");
      });
    return () => {
      active = false;
    };
  }, [isNative, port, onNotify]);

  const total = Math.max(1, totalUsage(storage));
  const summaryBars = useMemo(() => {
    const items = [
      { key: "originals", label: "本地电子书", bytes: storage.localBooksBytes, tone: "ink" },
      {
        key: "parsed",
        label: "解析正文与共读离线",
        bytes: (storage.localParsedTextBytes ?? 0) + storage.coReadingCacheBytes,
        tone: "vermilion",
      },
      { key: "fts", label: "全文索引", bytes: storage.ftsIndexBytes, tone: "secondary" },
      {
        key: "notes",
        label: "笔记与元数据",
        bytes: storage.notesAndDbBytes ?? 0,
        tone: "muted",
      },
      {
        key: "assets",
        label: "字体与词典",
        bytes: (storage.importedFontsBytes ?? 0) + (storage.dictionariesBytes ?? 0),
        tone: "soft",
      },
      {
        key: "cache",
        label: "缓存与数据库日志",
        bytes:
          storage.coverThumbnailsBytes +
          (storage.netCacheBytes ?? 0) +
          (storage.tempFilesBytes ?? 0) +
          (storage.oldInstallersBytes ?? 0) +
          (storage.translationCacheBytes ?? 0) +
          (storage.dbOverheadBytes ?? 0),
        tone: "hair",
      },
    ];
    return items.filter((item) => item.bytes > 0);
  }, [storage]);

  const groups = [
    [
      "书籍与个人数据（不会自动删除）",
      [
        ["本地电子书原件", storage.localBooksBytes],
        ["本地解析正文", storage.localParsedTextBytes],
        ["共读离线正文与插图", storage.coReadingCacheBytes],
        ["笔记与元数据", storage.notesAndDbBytes],
        ["导入字体", storage.importedFontsBytes],
        ["导入词典", storage.dictionariesBytes],
        ["待安装新版本", storage.pendingInstallerBytes],
        ["未完成下载", storage.incompleteTransfersBytes],
        ["其他文件", storage.unclassifiedBytes],
      ],
    ],
    [
      "数据库空间与索引",
      [
        ["全文检索索引", storage.ftsIndexBytes],
        ["数据库空闲页与日志", storage.dbOverheadBytes],
        ["其中可复用空闲页", storage.reclaimableDbBytes],
      ],
    ],
    [
      "可清理缓存",
      [
        ["封面缩略图", storage.coverThumbnailsBytes],
        ["社区与共读列表", storage.netCacheBytes],
        ["临时与分享缓存", storage.tempFilesBytes],
        ["译文缓存", storage.translationCacheBytes],
        ["旧安装包", storage.oldInstallersBytes],
      ],
    ],
  ] as const;

  const sortedReadableBooks = useMemo(() => {
    if (!showBooks) return [] as readonly ShelfBook[];
    return books
      .filter((b) => !b.coReadingTakenDown)
      .sort((a, b) => b.fileSizeBytes - a.fileSizeBytes);
  }, [books, showBooks]);

  const filteredBooks = useMemo(() => {
    if (!showBooks) return [] as readonly ShelfBook[];
    const q = deferredBookQuery.trim().toLowerCase();
    if (!q) return sortedReadableBooks.slice(0, 40);
    const matched: ShelfBook[] = [];
    for (const b of sortedReadableBooks) {
      if (b.title.toLowerCase().includes(q) || b.author.toLowerCase().includes(q)) {
        matched.push(b);
        if (matched.length >= 40) break;
      }
    }
    return matched;
  }, [deferredBookQuery, showBooks, sortedReadableBooks]);

  function toggleCategory(id: string) {
    setSelectedCategories((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  }

  function clean(transfers: boolean) {
    void run(
      "正在清理缓存…",
      (usage) => ({
        state: "success",
        message:
          usage.freedBytes == null
            ? "清理完成，书籍与笔记均已保留。"
            : `已释放 ${formatBytes(usage.freedBytes)}，书籍与笔记均已保留。`,
      }),
      "清理失败，请重试。",
      async () => {
        const result = await onClearCache(transfers, selectedCategories);
        setBookUsages({});
        return result;
      },
    );
  }

  function compactDatabase() {
    if (!port.compactStorage) return;
    void run(
      "正在整理并压缩数据库空间…",
      (result) => {
        onRefreshStorage?.();
        const freed = typeof result?.freedBytes === "number" ? result.freedBytes : 0;
        return {
          state: "success",
          message:
            freed > 0
              ? `整理完成，已回收 ${formatBytes(freed)} 磁盘空间。`
              : "整理完成，暂未释放磁盘空间。",
        };
      },
      "整理失败，请关闭正在进行的同步或导入后重试。",
      async () => {
        const result = await port.compactStorage!("all");
        const terminal = result.jobId ? await awaitJobTerminal(result.jobId) : null;
        setBookUsages({});
        return { freedBytes: terminal?.result?.freedBytes ?? result.freedBytes };
      },
    );
  }

  async function changeLocation(kind: "data_root" | "books_dir") {
    if (!port.pickStorageLocation || !port.migrateStorageLocation) return;
    try {
      const ticket = await port.pickStorageLocation(kind);
      if (!ticket) return;
      confirm.request({
        kind: "migrate",
        locationKind: kind,
        ticketId: ticket.ticketId,
        displayName: ticket.displayName,
      });
    } catch {
      onNotify("无法选择目标目录，请检查系统权限。", "error");
    }
  }

  async function awaitJobTerminal(jobId: string) {
    if (!port.getJobStatus) throw new Error("job_unavailable");
    let latest: JobSnapshot | undefined;
    function receive(snapshot: JobSnapshot) {
      if (snapshot.jobId !== jobId) return;
      latest = snapshot;
      setJobProgress(snapshot);
    }
    const unsubscribe = port.onJobProgress?.(receive);
    try {
      // Large libraries may take several minutes. Only a terminal snapshot confirms completion.
      for (;;) {
        const previous = latest;
        const snapshot = await port.getJobStatus(jobId);
        if (snapshot && previous === latest) receive(snapshot);
        const current: JobSnapshot | undefined = latest;
        if (!current || (!snapshot && previous === latest)) throw new Error("job_unavailable");
        if (current.state === "done") return current;
        if (current.state === "failed" || current.state === "cancelled")
          throw new Error(current.errorCode ?? current.state);
        await new Promise((resolve) => window.setTimeout(resolve, unsubscribe ? 1000 : 500));
      }
    } finally {
      unsubscribe?.();
      setJobProgress(null);
    }
  }

  function executeMigration(
    locationKind: "data_root" | "books_dir",
    ticketId: string,
    displayName: string,
  ) {
    if (!port.migrateStorageLocation) return;
    const isRootMove = locationKind === "data_root";
    void run(
      isRootMove ? "正在迁移并校验数据…" : "正在保存目录授权…",
      () => {
        void port
          .getStorageLocations?.()
          .then(setLocations)
          .catch(() => onNotify("请重新打开存储管理以查看新位置。"));
        onRefreshStorage?.();
        return {
          state: "success",
          message: isRootMove
            ? `数据位置已切换至 ${displayName}。`
            : `已保存个人书库目录授权：${displayName}。`,
        };
      },
      isRootMove
        ? "未能确认迁移结果。请检查当前数据位置、磁盘空间与写入权限。"
        : "保存目录授权失败，请重新选择目录。",
      async () => {
        const ref = await port.migrateStorageLocation!(ticketId, "move");
        if (!ref?.jobId) throw new Error("job_unavailable");
        await awaitJobTerminal(ref.jobId);
      },
    );
  }

  async function inspectBook(book: ShelfBook) {
    if (!port.getBookStorageUsage) return;
    setLoadingBookId(book.id);
    try {
      const usage = await port.getBookStorageUsage(book.id);
      setBookUsages((prev) => ({ ...prev, [book.id]: usage }));
    } catch {
      onNotify("暂时无法分析该书占用。", "error");
    } finally {
      setLoadingBookId(null);
    }
  }

  function releaseBookCache(book: ShelfBook) {
    if (!port.releaseBookCache) return;
    confirm.request({ kind: "release_book", book });
  }

  function executeReleaseBookCache(book: ShelfBook) {
    if (!port.releaseBookCache) return;
    void run(
      "正在清理本书占用…",
      () => {
        onRefreshStorage?.();
        void inspectBook(book);
        return { state: "success", message: `已清理《${book.title}》缓存。` };
      },
      "清理失败，请稍后重试。",
      async () => {
        const ref = await port.releaseBookCache!(
          book.id,
          book.origin === "coreading" ? ["coReadingCache"] : ["cache", "index"],
        );
        if (!ref?.jobId) throw new Error("job_unavailable");
        await awaitJobTerminal(ref.jobId);
      },
    );
  }

  return (
    <div className="profile-stack">
      <div className="ps-storage-summary">
        <div>
          <p className="profile-hint">总磁盘占用</p>
          <strong className="ps-tabular">{formatBytes(totalUsage(storage))}</strong>
        </div>
        <div>
          <p className="profile-hint">可安全清理</p>
          <strong className="ps-tabular">
            {storage.safeCleanableBytes == null
              ? "未统计"
              : formatBytes(storage.safeCleanableBytes)}
          </strong>
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className="profile-button"
            data-tone="accent"
            disabled={busy || selectedCategories.length === 0}
            onClick={() => clean(false)}
          >
            清理缓存
          </button>
          {isNative && port.compactStorage && (
            <button
              type="button"
              className="profile-button"
              disabled={busy}
              onClick={compactDatabase}
            >
              整理数据库空间
            </button>
          )}
        </div>
      </div>

      {/* 分段比例条 */}
      {summaryBars.length > 0 && (
        <div className="flex flex-col gap-2">
          <div className="ps-storage-bar" role="img" aria-label="存储占用分布">
            {summaryBars.map((seg) => (
              <span
                key={seg.key}
                data-tone={seg.tone}
                style={{ flexGrow: Math.max(seg.bytes, total * 0.015) }}
                title={`${seg.label}：${formatBytes(seg.bytes)}`}
              />
            ))}
          </div>
          <div className="flex flex-wrap gap-x-3 gap-y-1">
            {summaryBars.map((seg) => (
              <span
                key={seg.key}
                className="profile-hint ps-tabular inline-flex items-center gap-1.5 text-[11.5px]"
              >
                <i className="ps-storage-dot" data-tone={seg.tone} aria-hidden />
                {seg.label} {formatBytes(seg.bytes)}
              </span>
            ))}
          </div>
        </div>
      )}

      {jobProgress && busy ? (
        <p role="status" className="profile-status ps-tabular">
          {jobProgress.phase === "copy"
            ? "正在复制数据"
            : jobProgress.phase === "verify"
              ? "正在校验数据"
              : jobProgress.phase === "release"
                ? "正在释放缓存"
                : "正在整理数据"}
          {jobProgress.total
            ? ` · ${Math.min(100, Math.floor((100 * jobProgress.completed) / jobProgress.total))}%`
            : "…"}
        </p>
      ) : (
        status
      )}

      {/* 数据位置管理（参考 Readest） */}
      {isNative && (
        <SettingsGroup title="数据位置">
          {locations.length > 0 ? (
            <div className="flex flex-col divide-y divide-[var(--border-hair)]">
              {locations.map((loc) => (
                <div key={loc.id} className="flex flex-col gap-2 py-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[13.5px] font-medium text-[var(--ink-primary)]">
                      {loc.kind === "data_root"
                        ? "数据根目录"
                        : loc.kind === "books_dir"
                          ? "个人书库目录"
                          : "备份目录"}
                    </span>
                    <span className="profile-hint">
                      {loc.state === "ready"
                        ? "正常"
                        : loc.state === "permission_lost"
                          ? "需重新授权"
                          : "未就绪"}
                    </span>
                  </div>
                  <p className="profile-hint m-0 break-all font-[family-name:var(--font-mono)] text-[12px]">
                    {loc.locator}
                  </p>
                  <div className="flex flex-wrap gap-2">
                    {platform === "desktop" && port.openStorageLocation && (
                      <button
                        type="button"
                        className="profile-button"
                        disabled={busy}
                        onClick={() =>
                          void port.openStorageLocation!(loc.id).catch(() =>
                            onNotify("无法打开文件夹，请检查目录是否存在。", "error"),
                          )
                        }
                      >
                        打开所在文件夹
                      </button>
                    )}
                    {platform === "desktop" && loc.kind === "data_root" && (
                      <button
                        type="button"
                        className="profile-button"
                        disabled={busy}
                        onClick={() => void changeLocation("data_root")}
                      >
                        更改数据位置
                      </button>
                    )}
                    {platform === "android" &&
                      port.pickStorageLocation &&
                      (loc.kind === "books_dir" ||
                        !locations.some((item) => item.kind === "books_dir")) && (
                        <button
                          type="button"
                          className="profile-button"
                          disabled={busy}
                          onClick={() => void changeLocation("books_dir")}
                        >
                          {loc.kind === "data_root"
                            ? "选择个人书库目录"
                            : loc.state === "permission_lost"
                              ? "重新授权目录"
                              : "更改书库目录"}
                        </button>
                      )}
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="flex flex-col gap-2 py-1">
              <p className="profile-hint m-0">
                {platform === "desktop"
                  ? "当前使用默认应用数据目录。你可以将整个书库、笔记与索引迁至其他磁盘。"
                  : platform === "android"
                    ? "数据库保存在应用安全区，你可指定外部文件夹存放个人电子书原件。"
                    : "数据保存在应用安全目录中，支持通过系统「文件」应用导出与分享电子书。"}
              </p>
              <div className="flex flex-wrap gap-2">
                {platform === "desktop" && port.pickStorageLocation && (
                  <button
                    type="button"
                    className="profile-button"
                    disabled={busy}
                    onClick={() => void changeLocation("data_root")}
                  >
                    更改数据位置
                  </button>
                )}
                {platform === "android" && port.pickStorageLocation && (
                  <button
                    type="button"
                    className="profile-button"
                    disabled={busy}
                    onClick={() => void changeLocation("books_dir")}
                  >
                    选择个人书库目录
                  </button>
                )}
              </div>
            </div>
          )}
        </SettingsGroup>
      )}

      {/* 勾选清理范围 */}
      <SettingsGroup title="清理范围">
        <div className="flex flex-wrap gap-2 pb-1">
          {CLEANABLE_OPTIONS.map((item) => {
            const checked = selectedCategories.includes(item.id);
            return (
              <button
                key={item.id}
                type="button"
                className="ps-choice"
                data-local="true"
                aria-pressed={checked}
                disabled={busy}
                onClick={() => toggleCategory(item.id)}
              >
                {checked && <Icon name="check" size={13} />}
                <span>{item.label}</span>
              </button>
            );
          })}
        </div>
      </SettingsGroup>

      {/* 分类明细 */}
      {groups.map(([title, items]) => (
        <SettingsGroup key={title} title={title}>
          <dl>
            {items
              .filter(([, bytes]) => bytes != null)
              .map(([label, bytes]) => (
                <div
                  className="flex min-h-11 items-center justify-between gap-2 border-t border-[var(--border-hair)] py-1.5 first:border-t-0"
                  key={label}
                >
                  <dt className="text-[13.5px]">{label}</dt>
                  <dd className="ps-tabular text-[13.5px]">{formatBytes(bytes ?? 0)}</dd>
                </div>
              ))}
          </dl>
          {title === "可清理缓存" && (
            <div className="pt-1">
              <p className="profile-hint m-0">
                清理缓存会自动截断数据库日志；「整理数据库空间」会压缩存量正文并回收空闲磁盘页。
              </p>
              {Boolean(storage.incompleteTransfersBytes) && (
                <button
                  type="button"
                  className="profile-link min-h-[44px]"
                  disabled={busy}
                  onClick={() => clean(true)}
                >
                  同时清理超过 7 天的未完成下载
                </button>
              )}
            </div>
          )}
        </SettingsGroup>
      ))}

      {/* 按书存储分析（支持本地书与共读书） */}
      {books.length > 0 && (
        <SettingsGroup
          title="按书查看占用"
          action={
            <button
              type="button"
              className="profile-link ps-tap-44"
              aria-expanded={showBooks}
              onClick={() => setShowBooks(!showBooks)}
            >
              {showBooks ? "收起" : `展开（${books.length} 本）`}
            </button>
          }
        >
          {showBooks && (
            <div className="flex flex-col gap-3">
              <label className="profile-field">
                <span className="sr-only">筛选书名或作者</span>
                <input
                  type="search"
                  placeholder="搜索书名或作者…"
                  value={bookQuery}
                  onChange={(e) => setBookQuery(e.currentTarget.value)}
                />
              </label>
              <div className="divide-y divide-[var(--border-hair)] border-y border-[var(--border-hair)]">
                {filteredBooks.map((book) => {
                  const detail = bookUsages[book.id];
                  const inspecting = loadingBookId === book.id;
                  return (
                    <div key={book.id} className="flex flex-col gap-1.5 py-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-[13.5px] font-medium text-[var(--ink-primary)]">
                            {book.title}
                          </div>
                          <div className="profile-hint ps-tabular text-[12px]">
                            {book.origin === "coreading" ? "共读" : book.format}
                            {book.fileSizeBytes > 0 ? ` · ${formatBytes(book.fileSizeBytes)}` : ""}
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          {isNative && port.getBookStorageUsage && !detail && (
                            <button
                              type="button"
                              className="profile-link ps-tap-44"
                              disabled={loadingBookId !== null || busy}
                              onClick={() => void inspectBook(book)}
                            >
                              {inspecting ? "分析中…" : "分析占用"}
                            </button>
                          )}
                          {isNative && port.releaseBookCache && (
                            <button
                              type="button"
                              className="profile-link ps-tap-44"
                              disabled={busy || loadingBookId !== null}
                              onClick={() => void releaseBookCache(book)}
                            >
                              清理缓存
                            </button>
                          )}
                        </div>
                      </div>
                      {detail && (
                        <div className="profile-hint ps-tabular flex flex-wrap gap-x-3 gap-y-0.5 text-[12px]">
                          {detail.originalBytes > 0 && (
                            <span>原件 {formatBytes(detail.originalBytes)}</span>
                          )}
                          <span>正文 {formatBytes(detail.textBytes)}</span>
                          {detail.imageBytes > 0 && (
                            <span>插图 {formatBytes(detail.imageBytes)}</span>
                          )}
                          <span>
                            索引 {detail.indexEstimated ? "约 " : ""}
                            {formatBytes(detail.indexBytes)}
                          </span>
                          <span>可清理约 {formatBytes(detail.reclaimableBytes)}</span>
                          {detail.cacheBytes > 0 && (
                            <span>缓存 {formatBytes(detail.cacheBytes)}</span>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </SettingsGroup>
      )}

      {/* 桌面端监听文件夹 */}
      {platform === "desktop" && (
        <SettingsGroup
          title="监听文件夹"
          action={
            <button
              type="button"
              className="profile-link ps-tap-44"
              disabled={busy}
              aria-busy={busy}
              onClick={() =>
                void run("正在选择文件夹…", "", "无法添加文件夹，请检查访问权限。", onAddWatchRoot)
              }
            >
              添加文件夹
            </button>
          }
        >
          <p className="profile-hint m-0">
            递归扫描全部子文件夹内支持的电子书格式，自动跳过隐藏文件和非书籍文件。停止监听只会停止自动扫描，不会删除已导入的书籍或磁盘文件。
          </p>
          {watchRoots.length === 0 ? (
            <p className="profile-hint mt-2">尚未添加监听文件夹。</p>
          ) : (
            <div className="mt-2 border-y border-[var(--border-hair)]">
              {watchRoots.map((root) => (
                <div
                  key={root.id}
                  className="border-t border-[var(--border-hair)] py-3 first:border-t-0"
                >
                  <p className="m-0 break-all text-[13px]">{root.path}</p>
                  <div className="flex items-center justify-between gap-2">
                    <span className="profile-hint ps-tabular">
                      {root.bookCount} 本
                      {root.lastScannedAt && " · " + formatTime(root.lastScannedAt)}
                    </span>
                    <button
                      type="button"
                      className="profile-link ps-tap-44"
                      disabled={busy}
                      aria-label={"停止监听 " + root.path}
                      onClick={() =>
                        void run("正在移除…", "已停止监听文件夹", "移除失败，请重试。", () =>
                          onRemoveWatchRoot(root.id),
                        )
                      }
                    >
                      停止监听
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </SettingsGroup>
      )}

      {confirm.pending && (
        <ConfirmDialog<"confirm">
          key={confirm.pending.id}
          cancelLabel="取消"
          title={
            confirm.pending.value.kind === "migrate"
              ? confirm.pending.value.locationKind === "data_root"
                ? "更改数据位置"
                : "设置个人书库目录"
              : confirm.pending.value.book.origin === "coreading"
                ? "清理共读离线缓存"
                : "清理本书缓存"
          }
          message={
            confirm.pending.value.kind === "migrate"
              ? confirm.pending.value.locationKind === "data_root"
                ? `将个人数据目录迁移至「${confirm.pending.value.displayName}」？迁移期间会校验完整性，若中断原数据保持完好。`
                : `将个人电子书目录设为「${confirm.pending.value.displayName}」？数据库与笔记仍保留在应用安全目录中。`
              : `将清理《${confirm.pending.value.book.title}》的缓存与索引${confirm.pending.value.book.origin === "coreading" ? "，再次阅读需重新下载" : ""}，个人划线、笔记和阅读进度都会保留。`
          }
          actions={[
            {
              value: "confirm",
              label:
                confirm.pending.value.kind === "migrate"
                  ? confirm.pending.value.locationKind === "data_root"
                    ? "开始迁移"
                    : "保存授权"
                  : "清理",
              tone: "default",
            },
          ]}
          onChoose={() => {
            const picked = confirm.take(confirm.pending!.id);
            if (!picked) return;
            if (picked.kind === "migrate") {
              executeMigration(picked.locationKind, picked.ticketId, picked.displayName);
            } else {
              executeReleaseBookCache(picked.book);
            }
          }}
          onDismiss={() => confirm.dismiss(confirm.pending?.id)}
        />
      )}
    </div>
  );
}

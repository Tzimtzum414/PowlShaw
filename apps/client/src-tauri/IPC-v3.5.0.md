# PowlShaw v3.5.0 原生 IPC 对接表

参数均为主窗口 invoke 的顶层 JSON 对象。无参传 `{}`。`?` 表示可省略，`null` 表示显式空值。时间戳为 Unix 毫秒，历史时间及 `checkedAt`、`auditedAt` 为 ISO 字符串。返回类型名沿用 `apps/client/src/ports/types.ts`，下表列出原生扩展。命令拒绝未知顶层字段。校验、权限、密钥库和底层 I/O 错误可使 Promise 拒绝。

## 任务与删除

| 命令 | 入参 | 成功返回 |
| --- | --- | --- |
| `byos_trigger_sync` | `{trigger?: "manual" \| "auto_launch" \| "auto_debounced", automatic?: boolean, networkType?: string}` | `ByosStatus` |
| `byos_sync_book` | `{bookId: string}` | `{status: ByosStatus, inventory: Inventory}` |
| `byos_get_sync_state` | `{}` | 空闲 `{syncing:false,progress:null}`，有任务时 `Progress & {syncing:boolean,progress:Progress,queue:Progress[]}` |
| `byos_cancel_sync` | `{jobId?: string}` | `{cancelled:boolean,state:"accepted" \| "queued_cancelled" \| "committing" \| "already_finished"}` |
| `byos_list_content` | `{}` | `Inventory` |
| `byos_delete_cloud_book` | `{bookId:string}` | `Inventory & {results:DeleteResult[]}` |
| `byos_batch_update_books` | `{bookIds:string[], action:"include" \| "exclude" \| "delete_cloud"}`，1–500 个互不重复的非空 ID | 包含、排除返回 `Inventory`，删除返回 `Inventory & {results:DeleteResult[]}` |
| `byos_update_policy` | `{policy: Partial<ByosSyncPolicy> & {autoSyncOnLaunch?:boolean,restoreBookId?:string}}` | `ByosStatus` |
| `byos_audit_cloud` | `{}` | `ByosCloudAudit` |
| `byos_prune_orphans` | `{}` | `{report:ByosOrphanPruneReport,audit:ByosCloudAudit}` |
| `byos_list_history` | `{}` | `{entries:ByosSyncHistoryEntry[],lastAudit:ByosCloudAudit \| null}` |
| `byos_clear_history` | `{clearHistory?:boolean,clearAudit?:boolean}` | 同 `byos_list_history`。默认 true、false，单清审计传 false、true |

在发起请求前监听 `ps-byos-sync-progress`。按 `jobId` 分组，只接受较大的 `seq`，重挂载时先读快照。任务注册包括准备阶段和排队阶段，队列不重复包含队首。取消省略 ID 时指向队首。前两种取消状态的 `cancelled` 为 true，等终态再结束进度展示。取消会保留已完成的写入和可重试的意图。

```ts
type Progress = Omit<ByosSyncProgress, "phase"> & {
  jobId: string
  seq: number
  lastProgressAt: number
  queued: boolean
  cancellable: boolean
  phase: "preparing" | "metadataUpload" | "metadataDownload"
    | "originalsUpload" | "originalsDownload" | "auditing" | "pruning"
    | "completed" | "cancelled" | "failed" | "partial"
  errorSummary?: string
}
type Inventory = Omit<ByosContentInventory, "books"> & {
  books: Array<ByosContentInventory["books"][number] & {
    cloudAvailable: boolean
    cloudDeleted: boolean
    deletePending: boolean
  }>
}
type DeleteState = "confirmed" | "pending" | "failed" | "skipped" | "missing"
type DeleteResult = {
  bookId: string
  state: DeleteState
  status: DeleteState
  errorSummary: string | null
}
```

逐书结果按请求顺序排列，`state` 和 `status` 同值。仅 `confirmed` 代表已确认删除。`pending` 会在后续同步中重试。恢复已删原书时传 `{policy:{restoreBookId:bookId,syncBookFiles:true}}`，随后可调用 `byos_sync_book`。恢复只承认当前目标已知的删除代次。

兼容旧版的 `cloudAvailable`、`remoteStored` 在删除待确认时可能仍为 true。展示「云端可恢复」或建议释放本机副本前，先排除 `deletePending`、`cloudDeleted` 和 `state === "error"`。任务终态不会直接携带逐书结果，结果从命令的 Promise 读取。

记录和审计按目标隔离。历史最多保留最近 30 条。旧版没有目标标识的记录不自动归属当前账号。清除操作不修改增量检查点、删除意图和云盘文件。

## 网络、授权和容量

| 命令 | 入参 | 成功返回 |
| --- | --- | --- |
| `byos_get_network_prefs` | `{}` | `Prefs` |
| `byos_save_network_prefs` | `{prefs:PrefsInput}` | 规范化的 `Prefs` |
| `byos_network_changed` | `{networkType:string}` | `{rebuilt:true}` |
| `byos_diagnose_network` | `{provider:"gdrive" \| "onedrive"}` | `{provider:"gdrive" \| "onedrive",relay:Segment,cloud:Segment}` |
| `byos_cloud_quota` | `{}` | `Quota` |
| `byos_onedrive_auth_start` | `{}` | `{started:true,nonce:string,expiresAtMs:number}` |
| `byos_onedrive_auth_finish` | `{code:string,nonce:string,syncBookFiles?:boolean,autoSyncOnLaunch?:boolean}` | `ByosStatus` |
| `byos_onedrive_auth_cancel` | `{nonce:string}` | `null` |
| `byos_gdrive_take_pending_callback` | `{}` | `{url:string \| null,provider?:"gdrive" \| "onedrive",nonce?:string,expiresAtMs?:number,syncBookFiles?:boolean,autoSyncOnLaunch?:boolean}` |
| `byos_get_status` | `{}` | `ByosStatus`，进行中 `pendingAuth` 可含 `provider` |
| `byos_configure` | `{input:ByosSyncConfigInput}`，新增支持已授权的 `provider:"onedrive"` | `ByosStatus` |
| `byos_test_connection` | 同 `byos_configure` | `ByosConnectionTestResult` |

```ts
type Mode = "system" | "direct" | "custom"
type PendingAuth = {
  provider?: "gdrive" | "onedrive"
  nonce: string
  expiresAtMs: number
  syncBookFiles: boolean
  autoSyncOnLaunch: boolean
}
type StatusWithAuth = ByosStatus & {pendingAuth?: PendingAuth}
type OneDriveInput = {
  provider: "onedrive"
  syncBookFiles?: boolean
  autoSyncOnLaunch?: boolean
}
type Prefs = {
  proxyMode: Mode
  proxyUrl: string | null
  weakNetworkMode: boolean
  mobileDataOriginals: boolean
  apiProxyMode: Mode | "inherit"
  apiProxyUrl: string | null
  updaterProxyMode: Mode | "inherit"
  updaterProxyUrl: string | null
}
type PrefsInput = Pick<Prefs, "proxyMode" | "weakNetworkMode"> & Partial<Prefs>
type Segment = {ok:boolean, status:number|null, errorCode:string, latencyMs:number}
type Quota = {
  provider: "gdrive" | "onedrive" | "webdav" | "s3"
  checkedAt: string
  usedBytes: number | null
  totalBytes: number | null
  remainingBytes: number | null
  localBytes?: number
  lastAudit?: ByosCloudAudit | null
}
```

- 旧版无参同步按手动处理。自动入口必须传 `trigger:"auto_launch"` 或 `"auto_debounced"`，也兼容 `automatic:true`。默认仅 `wifi`、`ethernet` 自动传原书，`cellular` 和 `unknown` 只同步元数据。允许移动数据需开启 `mobileDataOriginals`。单书同步为手动操作。
- 主站和更新默认 `inherit`，继承云盘策略。`custom` 需对应 URL，支持 HTTP、HTTPS、SOCKS5、SOCKS5h，不接受内嵌凭据。网络变化会重建主站请求池，云盘和更新按任务新建客户端。WebView 提供网络类型时会自动通知，原生调用方也可显式传入。
- 诊断分段独立计时。授权中继空参数返回 400 表示可达。无令牌探测云盘返回 401 时 `ok:true`、`errorCode:"unauthorized"`。已带令牌的 401 是授权失败。WebDAV、S3 返回 `localBytes` 和上次审计，三个配额字段为 null。
- 桌面监听 Tauri 事件 `ps-oauth-callback`，移动端也可通过待处理回调接口恢复。事件载荷 `{url:string}`。按路径选择提供方，校验 nonce 后交换 code。移动回调 `com.powlshaw.app://oauth/onedrive`，桌面回调 `http://127.0.0.1:<port>/oauth/onedrive`。授权启动、重试、取消共用单个 PKCE 槽。原生保存凭据，前端不传令牌。
- OneDrive 的 `byos_configure`、`byos_test_connection` 使用 `{input:OneDriveInput}`。首次连接直接调用授权三命令。取消和完成二选一。服务端未配置时处理 `onedrive_not_configured`。回调带 `error` 时不要调用 finish。旧版待授权数据缺少 provider 时按 gdrive 处理。

## 书架、存储与导出

| 命令 | 入参 | 成功返回 |
| --- | --- | --- |
| `library_remove_books` | `{bookIds:string[],options?:{mode?:"remove_entry" \| "release_copy" \| "delete_with_file", deleteDiskFile?:boolean, deleteCloudCopy?:boolean, purgeReadingData?:boolean}}` | 原结果加 `cloudDeletePendingBookIds:string[]`，保留 `removedBookIds, releasedBookIds, failedBookIds, failedDetails, diskFileResults, partial` |
| `storage_get_usage` | `{}` | `Usage` |
| `storage_clear_cache` | `{clearIncompleteTransfers?:boolean}` | 清理后 `Usage` |
| `export_notes_snapshot` | `{records:SnapshotRecord[],format:"markdown" \| "md" \| "txt" \| "json",fields?:SnapshotField[],public?:boolean}` | `{status:"saved",cancelled:false,filename:string,count:number}` 或 `{status:"cancelled",cancelled:true}` |

```ts
type Usage = {
  localBooksBytes:number
  coReadingCacheBytes:number
  notesAndDbBytes:number
  importedFontsBytes:number
  coverThumbnailsBytes:number
  netCacheBytes:number
  tempFilesBytes:number
  oldInstallersBytes:number
  incompleteTransfersBytes:number
  ftsIndexBytes:number
  safeCleanableBytes:number
  totalDiskBytes:number
  freedBytes:number
}
type SnapshotRecord = {id:string,kind?:"mark"|"bookmark"} & (
  {scopeKey:string, partition?:"personal"|"account"} |
  {partition:"personal",scopeKey?:"device"}
)
type SnapshotField = "id" | "bookId" | "kind" | "visibility"
  | "title" | "quote" | "note" | "updatedAt"
```

- 默认 `remove_entry` 保留阅读数据，同指纹重导时重挂。`purgeReadingData:true` 显式清除个人书阅读数据。`release_copy` 只释放托管副本。`deleteCloudCopy:true` 和移出书架同事务排队，返回待确认 ID。没有已同步的目标身份时移出失败，避免误删。后续同步处理删除。
- 统计覆盖个人分区、当前账号和应用专属缓存。按普通文件长度计算，库内 FTS 与章节内容按有效载荷归类。`freedBytes` 只计成功移除的文件。默认保留断点。显式清理时只处理整组至少 7 天未更新且无活动同步的断点。
- 快照限 1–5000 条，默认 `kind:"mark"`、`public:false`、全部字段。个人传 `scopeKey:"device"`，账号传当前分区标识，支持省略 `acct:` 前缀。按 ID 重新查库，不接受调用方提供的正文。公开导出只接受公开记录，公开引文合计不超过 1000 字。

## 字体与头像

| 命令 | 入参 | 成功返回 |
| --- | --- | --- |
| `fonts_list_system` | `{}` | `Face[]`，移动系统返回空数组 |
| `fonts_list_custom` | `{}` | `CustomFont[]` |
| `fonts_import_picker` | `{}` | `{fonts:CustomFont[],failures:{name:string,reason:string}[]}` |
| `fonts_import_custom` | `{filename:string,base64Font:string}` | `CustomFont` |
| `fonts_import_from_path` | `{path:string}` | `CustomFont` |
| `fonts_import_chunk` | `{filename:string,transferId:string,offset:number,total:number,base64:string}` | 非末块 `null`，末块 `CustomFont` |

```ts
type Face = {
  family:string
  fullName:string
  postscriptName:string
  style:string
  weight:number
  subfamily?:string
  width?:number
  stretch?:number
  italic?:boolean
  isVariable?:boolean
  weightMin?:number
  weightMax?:number
  faceIndex?:number
}
type CustomFont = Partial<Face> & {
  id:string
  name:string
  family:string
  cssFamily:string
  fileName:string
  bytes:number
  url:string
  faces:Face[]
}
```

Windows 和支持解析的导入字体提供扩展字段。`width` 为 OS/2 等级 1–9，`stretch` 为百分数，`cssFamily` 用于自定义字体注册。无可读字体表时 `faces` 为空。

`powlshaw_load_library_work({workSlug,chapterSlug})`、`askbox_get_page({query})`、`askbox_list_works({scope,eventSlug})`、`askbox_run_action({action})` 等原有 DTO 的头像字段继续为 `string | null`。直接使用返回值，不再拼接站点。镜像站受控头像由 `psreader://localhost/v3/avatar/api/...` 提供，Windows、Android 使用 `http://psreader.localhost/v3/avatar/api/...`。仅允许当前 API 源的两类头像路径。

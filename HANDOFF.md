# PowlShaw v3.10.0 发布交接

**阶段二发布已执行（2027-01-02），自动终验通过；真实设备与浏览器实点验收待执行，整版尚未人工签收。** 最终发版提交为 `main@0a35c830df8848076f2191c196565ff0241bc355`（`origin/main` 一致；历史复核基线依次为 `9f1126c8`、`68e95a95`）。Web 线上部署、五端 CI 签名构建与发布、连续性 Worker 更新及线上公告同步均已完成并通过自动回读终验；六端真机新装/覆盖、渠道签名核验与 R1–R7 人工实点回归仍待执行。

[发行说明](docs/handoff/v3.10.0-release-notes.md) · [公告草稿](docs/handoff/v3.10.0-bulletins.md) · [五端与 Web 发布矩阵](docs/handoff/v3.10.0-platforms.md) · [更新日志](CHANGELOG.md)

## 2027-01-02 阶段二发布记录与自动终验

### 仓库与 CI

- 发版提交：`0a35c830df8848076f2191c196565ff0241bc355`（`fix(reader): complete v3.10.0 phase 1 pirten audit fixes`），`main` 与 `origin/main` 一致。
- GitHub CI run `53263044690`（`verify` + `windows-utf8`）全部成功。

### Web 共读部署与双源状态

- **部署路径**：Vercel Hobby 账户额度受限（最新生产部署返回 402 `DEPLOYMENT_DISABLED`，恢复时间约 2027-01-30）；线上由 Cloudflare Worker `powlshaw-continuity` 回源至 Netlify 站点 `powlshaw-origin-8bfa39d`（site ID `970d92c5-b6ca-4106-adf3-17079ef1e1dd`）。
- **生产部署**：首次 CLI 构建缺少 `NETLIFY=true`，导致 middleware 未转译 `@libsql/client`、`/reading/<slug>` 返回 503（部署 `6b38a5b9070abe2dd68d4e55`）；修复后通过临时 GitHub Actions 工作流 run `53267307700` 注入 `NETLIFY=true` 重新部署，生产发布 **`6b38a9c7801676e596319870`**（ready / production，title `PowlShaw 0a35c830 web`，published `2027-01-02T07:41:10.325Z`，构建日志 `middleware libsql files: 0`）。上一稳定回退部署为 `6b3643a5803b553709be7c23`（`PowlShaw b32d5e1 web`）。临时部署分支 `ops/netlify-deploy-temp` 与临时 secret `NETLIFY_AUTH_TOKEN` 已清理删除。
- **只读回读**：实测源站与 `powlshaw.com` 的 `/reading/9787532746606`、`/reading/flender`、`/reading`、`/bulletins`、`/home`、静态 `/_next/static` 及 `/api/mobile/powlshaw/bulletins` 均返回 200。
- **额度提示**：本月 Netlify 生产部署额度（2/2）已用尽，后续禁止重复触发 Netlify 部署。

### 五端构建与 Release 分发（`app-v3.10.0`）

- 工作流：`client-v3-release.yml`，run **`53264663492`**（attempt 1，`version=3.10.0`、`platform=all`、`publish_release=true`、`source_ref=0a35c830`），全部任务成功。
- Release **`app-v3.10.0`** 已创建并提升为 Latest（非 draft、非 prerelease，`targetCommitish=0a35c830df8848076f2191c196565ff0241bc355`），共 9 份公开资产，8 份安装包摘要与 `SHA256SUMS.txt` 逐项匹配：

| 文件名                                       | 字节数      | SHA-256                                                            |
| -------------------------------------------- | ----------- | ------------------------------------------------------------------ |
| `PowlShaw-v3.10.0-android-arm64-release.apk` | 40,496,322  | `77089c2e11d78ffc92384fb713e5817d0027a77a315431ca3a1eebf76377b613` |
| `PowlShaw-v3.10.0-android-release.apk`       | 152,893,602 | `6b1cf9d3f7795212244dd63e0cdfe583ce916b96ce687e1edef304ba61b2ff01` |
| `PowlShaw-v3.10.0-android-release.aab`       | 100,482,638 | `0bebb6e022198b7ff408fbc9e0a0c4b6b18ce1c3ee820fb7ca76b00c8effd9a9` |
| `PowlShaw-v3.10.0-ios-unsigned.ipa`          | 25,190,781  | `d751c9426b992480ca29c576c7dbcf328feb850c7d32de048fae2a76a3c020eb` |
| `PowlShaw-v3.10.0-windows-x64-setup.exe`     | 22,367,106  | `d83d09fe07d500dfb4318959df554f2a9c3e43d7a7474d3f7190d6fa0ffb5bd3` |
| `PowlShaw-v3.10.0-macos-arm64.zip`           | 24,938,047  | `1f97bc13e61eea5e7f6c8860317ce043bdd9fcfd119dbc2e540c015e98551233` |
| `PowlShaw-v3.10.0-macos-x64.zip`             | 25,131,638  | `f4a7514a4aa25a334f8b437a7215ac4db4f4ac850cd8dab38a67da8a1056f209` |
| `PowlShaw-v3.10.0-linux-amd64.deb`           | 24,971,402  | `4fa0f90ca870f6d8bbf4e512843400d476491c2b34cedf858037cba199470931` |
| `SHA256SUMS.txt`                             | 815         | 含上述 8 条安装包校验摘要                                          |

- 说明：以上仅证明 CI 已完成五端打包与发布，**不代表**原生渠道签名信任（Authenticode / Android keystore 谱系 / iOS 侧载重签 / codesign / Gatekeeper / Linux 渠道）与真机安装已通过人工核验。

### Cloudflare 连续性 Worker

- Worker `powlshaw-continuity` 使用 `apps/continuity/build.mjs` 生成最新构建（manifest `tagName=app-v3.10.0`、`latestVersion=3.10.0`，`CACHE_VERSION=0a35c830`，`SECONDARY_HOST=powlshaw-origin-8bfa39d.netlify.app`，R2 `RELEASES -> powlshaw-release-mirror`）。
- `wrangler versions upload --no-bundle` 上传版本 `35b8e02a-7671-4f82-a351-8ff08b5a4e9c`（59.66 KiB / gzip 17.99 KiB），`wrangler versions deploy ...@100%` 已切至 100% 流量；上一回滚版本为 `bc61e8da-bb1a-47ce-aeb9-4d948edaa4b6`。

### 线上公告同步与缓存刷新

- 置顶站点更新日志 `bulletin-site-changelog`：更新为 `破晓站点与客户端近期更新日志（截至 v3.10.0）`，保留全部 30 个版本、127 条更新，HTML 共 18,981 字符（历史 28 版 114 条归一化比对 0 差异），`published_at=2027-01-02T08:24:42.490Z`，`is_pinned=1`。
- 正式站务公告 `bulletin-v3-10-0-release`：标题 `破晓 v3.10.0 阅读器功能升级版`（`detailMarkdown` 792 字符 / `detailHtml` 924 字符，`is_pinned=0`，`isChangelog=false`，发布于 `2027-01-02T08:24:45.683Z`）。
- 源站与 `powlshaw.com` 调用 `POST /api/internal/revalidate`（`{"tags":["home"]}`）均返回 200，`failed: []`。

### 自动终验结果

- 终验脚本确认：`app-v3.10.0` 非草稿/非预发布且 `targetCommitish=0a35c830`；9 份资产大小与 sha256 digest 匹配；`SHA256SUMS.txt` 8 条逐项一致；源站与主域 6 平台 `/api/app/version?platform=...&fresh=1` 均返回 `latestVersion=3.10.0`、`tagName=app-v3.10.0` 及对应资产文件名与 sha256；公告 API、`/bulletins` 与 `/home` 返回 200 且包含新日志标题与正式公告，无旧 `截至 v3.9.0` 残留。
- **仍待人工执行（不可计作已签收）**：桌面与触屏浏览器实点 R1–R7（含 Web 新导入与重建索引、重复页码与缺源提示、旧客户端兼容）；六端真机新装与覆盖升级、原生签名/渠道核验及真实下载入口验证；线上下架/撤书同步到物理设备的端到端验收。

## 68e95a95 主仓复核与未提交修复

- 原提交的 Rust 工作区通过 997 项，默认忽略 1 项。单独执行 15,000 条笔记同步测试通过，耗时 35.68 秒。
- 共读分批重建时，旧章若缺少新快照，清理逻辑会误删没有正文链接的章末注。已在 `apps/client/src-tauri/src/remote/reading_semantics.rs` 修复并增加回归。原注只在所属章节的版本与内容摘要一致且沿用旧快照时保留，正文改变后旧注清除。
- 修复后 Rust 格式、离线 Clippy、工作区测试均退出 0。工作区 998 项通过，0 失败，默认忽略的 1 项同步测试另跑通过，耗时 34.31 秒。
- 全仓检查期间主仓另有 Web、契约及测试的并行修改。格式、Lint、类型检查通过，默认 Vitest 在 Windows 沙箱启动进程时发生 `spawn EPERM`，270 个运行器错误，未执行用例，`pnpm verify` 退出 1。线程模式复测曾报告 230 项通过后进程异常退出。未改动进程池配置。须在可正常启动子进程的环境对最终集成版本复验。

## 2027-01-02 主仓复核（历史记录）

当时的工作区基于 `main@9f1126c8`。下方独立目录、旧包及测试记录保留作历史参考，请勿用旧包覆盖本轮修复。

- 运行时、Web 回退和两个工作流的默认版本均已核对为 `3.10.0`。旧版 `3.9.1` 配置保留。
- 缩短书目后，两种下载路径均只返回当前章节，历史批注仍保留。每批重建更新全书代际。客户端接受同一书中暂缺快照的旧章，遇到不同的明确代际仍拒收。
- 章末列表常驻展示已提取的原注，索引保留独立预览。只有坐标和正文都匹配才去重。合章时分别迁移范围两端与图片位置。
- 离线浏览器脚本 `node tests/e2e/reader-v310-room.mjs` 已通过桌面日间和触屏深色两组。覆盖居中、双向键盘循环、候选条目键盘选择及复制入口、关闭后焦点恢复、长注滚动、图标标题、批注显隐、章末编号和「查看原文」往返、插图宽高比、单击、双击、双指缩放及横滑。线上与物理设备仍待验收。

- 旧 EPUB 只有脚注或尾注起点时，按原位置核对完整段落后去重，保留不匹配的正文。段中插图沿用原有 UTF-16 位置。同一资源的多次出现分别处理。
- 客户端发布预检 114 项、六套阅读专项 127 项、通用回归 45 项、权限及 SQL 回归 69 项、EPUB 和契约扩展回归 91 项均通过。各组有交集，不累加。Rust 离线全工作区通过 997 项，忽略 1 项大型基准测试。公告详情在本地清洗前后均为 18,981 字符。
- 主仓 `pnpm verify` 使用默认 `forks`，通过 `VITEST_MAX_WORKERS=6` 限制并发。4,732 项通过，32 项按配置跳过，0 失败，外键检查通过。不限并发的复跑曾发生 Windows 子进程启动失败。未修改进程池。Rust 格式、离线 Clippy 和测试均退出 0，三个 Tauri 模块定向通过 132 项，包含在工作区统计内。
- 本地 `pnpm build` 与构建产物检查通过。一次 Windows 构建在预渲染后退出 3221225477，已单独复跑完整构建。更新元数据采用 3.10.0，正式部署前需核准回退版本和可下载资产的发布时间。
- 测试使用合成章节与本地数据库，未以截图所涉原书或用户书库实测。下架即时拒读和清理范围已测，联网撤书到物理设备的延时仍待验收。

## 【历史离线验证】

**五处版本一致。** `apps/client/package.json` 的版本、`apps/client/src-tauri/` 下 `Cargo.toml` 与 `Cargo.lock` 的 `powlshaw-client` 包版本、`tauri.conf.json` 的版本，以及 `gen/android/app/build.gradle.kts` 的 `versionName` 均为 `3.10.0`。Android `versionCode = 31000`。本次未核验构建产物中的版本。

### 最终离线集成

- 本次沙箱只读挂载主仓 `.git`，暂存时无法创建 `.git/index.lock`。离线提交以 `9f1126c8c7284608f52e9455fe4fb7cce3516143` 为父提交，使用独立本地 Git 目录。交接文件为主仓忽略的 `output/v3.10.0-offline/powlshaw-v3.10.0.bundle`。接入前先核对主仓分支、父提交、暂存区与交接文件中的树，勿覆盖本地工作区。此记录仅描述旧沙箱交付方式，后续发布以主仓核验后的提交为准。
- Rust 离线锁定测试通过 311/311，含 `ps_importer` 239、`ps_reader_host` 10、`ps_db` 62。Cargo 只接受一个位置过滤参数，改用 `-p powlshaw-client -- reader:: remote:: publisher::` 将三个过滤条件传给测试程序，定向通过 127/127，另有 315 项不在范围内。
- Client 和 Web 类型检查、Client 构建、`git diff --check` 均通过。对比度 9,008 项，0 违规。
- 定向 Vitest 共 10 个文件，两次完整 JSON 文件报告均为 184/184，0 失败、0 跳过、退出码 0。参数为 `--pool=threads --maxWorkers=1 --no-isolate --configLoader native --reporter=json --outputFile=<本地报告路径>`。客户端五套 85 项，阅读对比度 12 项，契约 36 项，入库 25 项，移动端一致性 9 项，共读室 17 项。与下方历史轮次不累加。
- Windows 沙箱的默认 `forks` 遇到 `spawn EPERM`，未执行用例。单线程普通输出合跑在 184 项通过后出现 `-1073741819`，入库文件单跑也可在 25 项通过后异常退出。未将这些异常轮次计为通过。推送前在支持默认进程池的环境复验，保留进程退出码。

### Pool 2 客户端与 Rust

Rust `ps_importer` 通过 239/239、`ps_reader_host` 通过 10/10、`ps_db` 通过 62/62，Tauri 定向测试通过 127/127。Client Vitest 通过 85/85，Client TypeScript 检查为 0 错误。

### Pool 1 共享包与 Web

Contracts、Foliate、Web TypeScript 检查均为 0 错误，对比度 9,008 项、0 违规。印刷索引相关改动的 TypeScript、ESLint 和 Prettier 检查均通过。

| 门禁                                               | 实测结果                                                                                                                       | 退出码            |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ----------------- |
| `packages/contracts`                               | 68 个 TypeScript 根文件，0 诊断                                                                                                | 0                 |
| `packages/reader-foliate`                          | 6 个 TypeScript 根文件，0 诊断                                                                                                 | 0                 |
| `pnpm --filter @powlshaw/web typecheck`            | 首次被 pnpm 的 `enableGlobalVirtualStore` 配置差异拦截。加 `--config.verify-deps-before-run=false` 后，`tsc --noEmit` 两次通过 | 首次 1，重试 0、0 |
| `node apps/web/scripts/verify-tokens-contrast.mjs` | 三次均为 `contrastChecks = 8978`、`paletteChecks = 30`、`totalAssertions = 9008`，0 违规                                       | 0、0、0           |

Node 24.21.0，pnpm 11.19.0。两个共享包均无独立 typecheck 脚本或 tsconfig，使用仓库 TypeScript 编译器 API，继承根 `tsconfig.json`，分别将 `include` 限定到包内 `**/*.ts`，不生成文件。两轮均为零诊断。未安装依赖，未更改仓库配置。

### Pool 1 Vitest 4.1.12

六套主 Vitest 通过 112/112。印刷索引修复后，专项测试通过 42/42，含 EPUB 与契约的扩展回归通过 98/98。各轮分列，不累加。下表保留六套主测试原始分项。

| 测试文件                                | 通过 / 总数   |
| --------------------------------------- | ------------- |
| `tests/reader-v310-contrast.test.ts`    | 12 / 12       |
| `tests/reader-v310-contract.test.ts`    | 36 / 36       |
| `tests/reading-v310-ingest.test.ts`     | 19 / 19       |
| `tests/mobile-v310-book-parity.test.ts` | 9 / 9         |
| `tests/reading-v310-room.test.ts`       | 16 / 16       |
| `tests/client-v310-reader.test.ts`      | 20 / 20       |
| 合计                                    | **112 / 112** |

- 默认 `forks` 启动遇到 `spawn EPERM`，退出 1，未执行用例。改用 `--pool=threads --maxWorkers=1 --no-isolate --configLoader native --reporter=json`。文件列表见[矩阵第 1 节](docs/handoff/v3.10.0-platforms.md)。
- 三次合跑的 JSON 均为 112 通过、0 失败、0 跳过，退出码依次为 `0`、`-1073741819`、`0`。第二次在客户端回调接入后复测，进程异常仍须追踪。未定位到单个测试文件或具体原因。
- `reading-v310-ingest` 单跑两次均 19/19、退出 0。其余五套另合跑 93/93、退出 0。最新客户端改动后单独复核 `client-v310-reader`，20/20、退出 0。以上复测不重复计入总数。请在最终提交上保留原始退出码并复核默认进程池。

## 复核发现

1. **Web EPUB 印刷索引已修复。** Web 导入 EPUB 时结构化提取 `index-term`、`index-locator`、`pagebreak` 和嵌套子条目，解析同章与跨章片段引用。章节快照投影保留完整释义、印刷页码标签和 UTF-16 来源范围，不截断长词条。重复页码无法唯一定位时保留候选，缺失目标时保留原文，不自动跳章。离线回归覆盖 `splitEpub` → `epubSnapshotBuilder` → `buildReadingChapterSnapshot` → `projectReadingChapter`。核对了 `indexEntries` 的父子层级、`inlineRefs` 的来源位置和卡片中的释义末字。新书导入、旧书重建与客户端下载后逐项点击仍待[矩阵 R3](docs/handoff/v3.10.0-platforms.md)验收。
2. **重建入口有不同作用。** 客户端阅读页已接入 `App.tsx` 的 `reparseBook`。个人 EPUB 在本地升级，共读书重新下载。Web `POST /api/reading/[slug]/rebuild` 由已报名读者请求，按书核对版本，每批至多四章更新派生快照，缺源保留旧内容。测试覆盖无源、并发换版、事务中断重试及下架停止。离线浏览器已验证阅读页焦点与图片手势，离线重连与跨设备同步仍待真机验证。
3. **工作区已筛选。** 四个未跟踪的根目录残留为两个空文件、命令输出和语法错误记录，均已删除。保留章节快照存储与升级说明及 `tmp_probe_v39.rs` 的版本和幂等回归。未见 Web `/works`、`WorkReadingClient.tsx` 或 `apps/mobile` 改动。
4. **公告详情超限已解决。** 精简历史排版后，置顶日志原始 HTML 共 18,981 字符，距后台 20,000 字符上限还余 1,019 字符。全部 30 个版本、127 条更新均保留，含 v3.10.0 的 6 条更新。已通过离线 TypeScript 检查。发布前仍须核对线上历史和合并后的实际长度。未运行公告脚本或预演，未同步公告。

## 【待联网、真机与浏览器实点验收】五端推送清单

以下均由相应执行人在最终提交上完成。把 UTC 时间、经手人和脱敏证据编号记入受控发布记录，保持发版提交不变。

| 顺序 | 执行人                     | 完成条件                                                                                                       | 当前证据           |
| ---- | -------------------------- | -------------------------------------------------------------------------------------------------------------- | ------------------ |
| 1    | 最终集成者                 | 复核 Windows 进程异常，按矩阵第 1 节完成扩展回归、`pnpm verify:client-release`、全仓与 Rust 门禁，锁定唯一提交 | 离线分项见上文     |
| 2    | 联网中转器                 | 推送已验 `main` 至 GitHub，复核远端提交，登记上一稳定部署、资产与公告修订                                      | 待推送核验         |
| 3    | Web 发布人                 | 核对 Vercel 部署，在桌面与触屏浏览器实点新导入和重建后的索引，验证重复页码与缺失目标，复测旧版兼容             | 部署编号与验收待填 |
| 4    | CI、签名持有人、设备验收人 | 查已有运行，锁定 `source_ref`，构建或复用，核签，并按矩阵第 3、4 节逐项验收                                    | 六行均待验         |
| 5    | 联网发布人                 | 核对 `app-v3.10.0`、`SHA256SUMS.txt`、镜像与版本接口，实测下载和覆盖更新                                       | 分发核对待填       |
| 6    | 公告管理员                 | 核对历史与总长度，按发布范围同步置顶 `bulletin-site-changelog` 和站务公告，回读 `/home` 与 `/bulletins`        | 修订与回读待填     |

## 签收表

每行独立登记。产物栏附源码提交、run ID、attempt、artifact ID、最终文件名、字节数及 SHA-256。回归栏附系统、架构、升级起点、R1–R7 结果及报告编号。Web 改记部署编号和浏览器。签名列写实际渠道与核验结论，缺证据保留待核。分发记录须来自用户实际入口。

| 对象                    | 生产部署或产物                                                                                                                                                                                                                      | 签名                     | 真实入口                                    | 新装与覆盖       | 回归与签收                 |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ | ------------------------------------------- | ---------------- | -------------------------- |
| Web 共读                | 生产部署 `6b38a9c7801676e596319870`（Netlify 主源 + `powlshaw-continuity@35b8e02a`；源码 `0a35c830`；CI `53263044690`；源站与 `powlshaw.com` 返回 200）                                                                             | 不适用                   | 源站与主域 HTTP 200 已验；桌面/触屏实点待验 | 旧客户端兼容待验 | 待验（R1–R5、R7 人工待验） |
| Android `android` APK   | `PowlShaw-v3.10.0-android-release.apk`（152,893,602，`6b1cf9d3...`）+ `android-arm64-release.apk`（40,496,322，`77089c2e...`）+ `android-release.aab`（100,482,638，`0bebb6e0...`）；`0a35c830` / run `53264663492` / `app-v3.10.0` | 渠道/真机核签待验        | 待验                                        | 待验             | 待验                       |
| iOS `ios` IPA           | `PowlShaw-v3.10.0-ios-unsigned.ipa`（25,190,781，`d751c942...`）；`0a35c830` / run `53264663492` / `app-v3.10.0`                                                                                                                    | 分发与侧载待核           | 待验                                        | 待验             | 待验                       |
| Windows `windows` EXE   | `PowlShaw-v3.10.0-windows-x64-setup.exe`（22,367,106，`d83d09fe...`）；`0a35c830` / run `53264663492` / `app-v3.10.0`                                                                                                               | Authenticode/时间戳待核  | 待验                                        | 待验             | 待验                       |
| macOS `macos-arm64` ZIP | `PowlShaw-v3.10.0-macos-arm64.zip`（24,938,047，`1f97bc13...`）；`0a35c830` / run `53264663492` / `app-v3.10.0`                                                                                                                     | 签名/Gatekeeper/公证待核 | 待验                                        | 待验             | 待验                       |
| macOS `macos-x64` ZIP   | `PowlShaw-v3.10.0-macos-x64.zip`（25,131,638，`f4a7514a...`）；`0a35c830` / run `53264663492` / `app-v3.10.0`                                                                                                                       | 签名/Gatekeeper/公证待核 | 待验                                        | 待验             | 待验                       |
| Linux `linux` DEB       | `PowlShaw-v3.10.0-linux-amd64.deb`（24,971,402，`4fa0f90c...`）；`0a35c830` / run `53264663492` / `app-v3.10.0`                                                                                                                     | 渠道待核                 | 待验                                        | 待验             | 待验                       |

## 异常处理

- **Post Cache 超时但包已上传**。先列该 run 的全部未过期 artifact。`expired: false` 禁止重编。核验有效后用 `client-v3-publish-from-run.yml`，传 `source_run_id` 与目标 `platform`。枚举失败或包来源存疑时先停。
- **只缺一端或一个架构**。核实确无可复用包才能对原提交补建失败端，禁止 `platform=all`。请 CI 复核平台选项能否独立补建 Intel 包、合并时是否保留另五份摘要、上传是否自动公开。
- **清单通过但缺包，或包可下载却未签收**。逐一对照六行，任何一行缺证据都保留待验。请签名持有人核实 iOS 侧载身份延续、桌面实际信任状态。浏览器请求 `macos` 无法证明两种 Mac 实机均已取得正确架构的包。
- **升级中断或下架内容复现**。暂停推广，按矩阵第 7 节止损。请数据与共读负责人交付有源、无源、中断重试和下架后重连的脱敏对比记录，验证用户数据保留及已撤内容不回流。
- **公告先于客户端**。只允许如实描述已上线范围。请发布负责人确认版本接口切换时点和公告最终文案。只有 Web、六份包、回归及公告各自留证后才能签收整版。

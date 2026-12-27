# 阅读器 Phase 2A 交接

## WP-00 兼容边界

- `@powlshaw/contracts` 导出完整的 `ReaderTypographyV2` 和稀疏的 `TypographyOverride`。数字刻度表按最小值、最大值、步进、默认值排列。表单先经过 schema 归一化，Rust 只接收已规范化的数值。原书样式只接收结构化字段与书内资源 ID，WP-03 在导入时验证资源内容及归属。
- `migrateReaderTypographyV1` 供 WP-04 展开完整初始值。现有界面继续读写 v1 字段。新安装的栏数使用自动，已有全局开关按开、关映射到双栏、单栏，已有本书 `spreadColumns` 优先于全局设置。Phase 2A 只将 v2 的栏数、栏距接入排版计算，其余精准排版控件留给 WP-04。
- 端口的 `typographyV2` 对应独立的 `preferences` 记录，键为 `typography.v2`。全局目标是 `global/reader`，本书目标是 `book/<bookId>`。v1 全局仍由 `client_settings.typography` 投影成旧同步记录。旧端写回 v1 不替换 v2。升级结构时使用新版本键，避免旧版本白名单破坏新设置。
- 全局保存时传完整设置，用 `mergeTypographyOverrides` 合并已有扩展。本书只传变更的叶子字段。例如 `{ typographyV2: { version: 2, layout: { columns: "double" } }, spreadColumns: 2 }`。自动模式向旧端写入双栏开关。传 `{ resetField: "columns" }` 同时清除两个版本的本书栏数，恢复继承。传 `{}` 开启按书设置，传 `null` 关闭。BYOS 用 JSON null 和仅含版本号的 v2 值传播关闭状态。
- 标注保留必填标准色。可选 `customColor` 通过 `normalizeCustomMarkColor` 转为大写六位十六进制，保存在标注定位数据中。WP-05 负责选色、标准色匹配和实际配色审计。

## WP-01 手势与分页

- 主阅读器和文库共用 `useReaderInputs`。插图按钮用 `data-reader-image="illustration"`，漫画分页图片用 `comic`，长卷和缩略图保持独立。使用舞台矩形划分左右各 28% 的翻页区。图片单击等待 220ms 识别双击，明确的横拖超过 12px 锁定翻页。WP-02 和 WP-07 需保留选区、脚注、嵌套滚动与灯箱的优先权。
- `measureReaderSpread` 接收已扣除安全区、侧栏、页边距的宽度，再考虑栏距、实际字号和行内批注占位。文库先用未受单栏最大行宽限制的空间判断，再校验最终栏宽。仅一屏的双栏内容均衡分配。独立图片可占整页，混排章节保留文字锚点，漫画仍按原有跨页算法分组。
- 本地构建客户端后运行 `node tests/e2e/client-v3/reader-pages-playwright.mjs`。脚本使用独立 Chromium 上下文和浏览器端口的测试书，检查连续图片翻页、缩放、键盘、固定侧栏和宽度恢复。移动设备的系统手势、原生弹层及真实 EPUB 导入需另做真机验收。

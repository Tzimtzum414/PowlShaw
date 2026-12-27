# 阅读器 Phase 2C 交接

## WP-03 原书字体和版式

- 在 EPUB 的「排版与纸色」中选择「保留原书样式」「只替换正文字体」「统一排版」。模式写入 `typography.v2.font.publisherMode`，按书设置沿用稀疏覆盖。旧端默认的 `usePublisherStyles=false` 无法证明读者明确要求统一，新端缺少模式时默认保留，已选非默认字体且旧开关为关时只替换正文。主动选字体切到只替换正文，已统一的保持统一。WP-04 合并其他排版项时请保留这项选择。
- Rust 从 OPF、书内 CSS、内联声明和元素语义提取受限样式。只解析简单标签、类、ID、后代和子元素组合。复杂选择器、导入规则、脚本、外部资源、强制优先级和任意定位不透传。字体由包内路径和摘要绑定，限定 TTF / OTF / WOFF / WOFF2。压缩字体先校验容器、表目录和解码预算，再由 WebView 解码。单字体上限 24 MiB，展开上限 32 MiB，每书最多 64 个引用、4096 种样式。无法使用时回退到字体类别。
- `ps_db/src/v3.sql` 在原有迁移事务中幂等创建 `publisher_books`、`publisher_chapters`、`publisher_fonts`。只为设备上的本地 EPUB 建索引，原字体留在 ZIP 内。首次打开无版本 1 数据的旧书时核对 SHA-256、大小、书脊顺序、章节键、净化内容与段落。失败保留原缓存，排版面板提供「重新选择原书文件」。遇到人工改文、章节映射不一致不要自动重定位。未改线上库、BYOS 数据格式或 EPUB 沙箱权限。
- 章节窗口只发送当前引用的样式及授权资源 URL。字体由 `PublisherFontFaces` 管理，解码后通知 `useReaderLayout` 捕获锚点并重新测量。WP-05 标注切片应继续通过 `inlineGroups` 和原始 UTF-16 范围，保留 Ruby、诗行和手动黑幕。WP-07 切章时保持窗口所有权和释放时序，保留 `data-reader-image`、选区及内部滚动优先级。
- 固定版式以声明的 viewport 为逻辑画布，支持受限像素框和整页插图。未覆盖任意 CSS 变换、复杂 SVG 图层或 DRM。无语义标识时按章节中普通段落的文本长度估计主字体，保留其他字形。字体类别回退、绝对定位和极端纵横比仍需不同设备实测。

## 验证入口

1. `node tests/fixtures/publisher-epub.mjs` 在 `.scratch/wp-03/publisher.epub` 生成本机样书。用 `epubcheck .scratch/wp-03/publisher.epub` 校验。安全反例由 `ps_importer/tests/publisher.rs` 单独生成。
2. 运行 `cargo test -p ps_importer` 与 `cargo test --workspace`，包括缺源、拒绝重绑、事务回滚和撤销测试。Windows 如遇临时目录拒绝访问，可在当前 PowerShell 进程将 `TEMP` 和 `TMP` 指向 Rust 的 `target/debug`。
3. 构建客户端后分别运行 `node tests/e2e/client-v3/reader-publisher-playwright.mjs` 和 `node tests/e2e/client-v3/reader-pages-playwright.mjs`。浏览器端口测试与 Rust 会话测试分开，待五端真机复核导入、系统文件权限、迟到字体换页和选区浮层。

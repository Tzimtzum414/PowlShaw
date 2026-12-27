# 阅读器 Phase 2B 交接

## WP-02 接入点

- 主阅读器和文库共用 `apps/client/src/reader/useReaderChrome.ts`。外壳、阅读会话和抽屉通过同一个控制器提交。桌面和浏览器全屏偏好保存在本机 `ps_v3_reader_fullscreen`，未单独设置时沿用旧开关。移动端继续读写 `immersiveHideStatusBar`。页眉页脚独立。浏览器重进后可在「更多阅读选项」或排版设置中手动重试全屏。
- `apps/client/src-tauri/src/native.rs` 管理桌面窗口快照和 WebView2 选区菜单。移动端实际状态查询见两端 `SystemChromePlugin`。后续改造请保留 `chrome_status` 权限和 `chrome_apply` 的会话序号。
- 选区操作复用 `ReaderOverlayHost.tsx`、`selectionGeometry.ts`。WP-03+ 变更正文结构时同步核对 `.reader-track`、`.ps-work-leaf`、舞台边界和 Range。WP-05 调整标注时保留紧凑单排、键盘操作和选区优先权。
- 回归入口为 `tests/client-reader-chrome.test.ts`、`tests/client-selection-geometry.test.ts`、`tests/e2e/client-v3/reader-pages-playwright.mjs` 及 `qa-journey-playwright.mjs --library-only`（另传本地服务 `--url` 和 `--out-dir`）。

## 待真机签收

- Windows、macOS、Linux 连续进退 10 次，覆盖最大化、原全屏、普通窗口、跨屏和合盖。确认 125%、150%、200% 缩放下的鼠标、笔、触控手柄、原生复制浮条、普通右键及编辑框快捷键。部分系统浮条独立于 WebView 菜单事件，需要在截图原机确认避让间距。
- Android 实机检查旋转、前后台、WebView 重新挂载、临时滑出系统栏及笔记框复制粘贴。iOS 还需 Xcode 编译，核对多场景恢复、旋转、状态栏和 WKWebView 选区浮条。浏览器模拟和控制器测试不覆盖这些系统行为。

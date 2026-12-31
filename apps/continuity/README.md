# 主站中断时的离线阅读与下载

这是部署在现有代理域名上的 Cloudflare Worker。Next.js 仍是唯一动态源站。不要将它用作授权网关、撤书状态源或动态页面缓存。

- 主域原样传递请求和响应。仅当源站返回 HTTP 402 且带有 Vercel 的 DEPLOYMENT_DISABLED 或 DEPLOYMENT_PAUSED 标记时，为普通网页返回带重试提示的 503 页面。API、带凭证的授权请求、RSC 和写入在暂停时返回 503，不接受离线提交。原站恢复后自动透传正常响应。
- 例外为公开的 /service-status 入口和快照中精确匹配发行版及平台的安装包。www 以及 HTTP 入口只对无 Authorization 的 GET 和 HEAD 重定向到 HTTPS 主域。登录入口和 API 客户端应使用 HTTPS 主域。
- 只有暂停时才用快照响应 /api/app/version、latest 和离线书架。书架使用当前浏览器原有的本地数据库，无法读取其他设备上的内容。恢复后由主站决定最新版本。
- 安装包按 SHA-256 存储，R2 写入整包时校验，读取时比对元数据和长度，支持单段 Range。镜像失效时尝试从固定 GitHub 发行资源中转，客户端仍应验证 SHA-256。不要把用户数据或密钥放入快照。

## 发布与回退

1. 使用 Node 24 和已能查看公开发行版的 GitHub CLI，在仓库根目录运行 `node apps/continuity/build.mjs`。标准输出是 UTF-8 的单一 ES 模块。发布新的稳定版后需重新构建并部署，核对标签、各端文件、摘要和版本说明。构建失败时保留现网版本。
2. 在 Cloudflare 账户中建立专用的私有 Standard 桶 `powlshaw-release-mirror`，禁止公共域名，设置 `installers/` 到期 60 天、未完成分片 7 天。不要绑定生产内容桶。Worker 名为 `powlshaw-continuity`，兼容日期 2026-06-01，上传模块为 worker.js，唯一绑定为 R2 的 `RELEASES`。禁用 workers.dev 和预览链接。
3. 在已有代理 DNS 上设置 `powlshaw.com/*` 和 `www.powlshaw.com/*` 两条路由，均开启请求配额耗尽时绕过 Worker 回源。保留独立的 push 子域。Worker 免费请求额度在账户内共享，检查日请求、CPU、错误和 R2 操作量。额外的全站路由会消耗额度，源站恢复并稳定后可缩窄至下载与应急入口，保留主域 TLS 和 www 规范化。
4. 先运行 `vitest run apps/continuity/worker.test.mjs`。部署后检查主站、www、/service-status、/offline、版本接口、权限错误和六端下载。对各固定版本链接请求 `Range: bytes=128-255`，核对 206、Content-Range 和 X-PowlShaw-Delivery，首个 GET 会预热镜像。
5. 回退时优先恢复上一版 Worker。若需完全移除，在确认原站正常后仅解除这两条路由。解除前先确认 www 和主域直接回源表现，暂停期间移除会重新暴露 402。不要删除备份、内容或推送资源。

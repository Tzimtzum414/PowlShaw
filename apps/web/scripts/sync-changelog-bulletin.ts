/**
 * Idempotent script to upsert the pinned sitewide changelog accordion bulletin (`bulletin-site-changelog`)
 * on `/home` (`bulletins` table). Keeps every other existing bulletin untouched.
 *
 * Usage:
 *   node --import ./scripts/ts-run.mjs apps/web/scripts/sync-changelog-bulletin.ts --dry-run
 *   node --import ./scripts/ts-run.mjs apps/web/scripts/sync-changelog-bulletin.ts --apply
 */
import { createLibsqlClient } from "../../../packages/db/src/client.ts";
import sanitizeHtml from "sanitize-html";

export const CHANGELOG_BULLETIN_ID = "bulletin-site-changelog";

const BULLETIN_ALLOWED_TAGS: readonly string[] = [
  "a",
  "blockquote",
  "br",
  "code",
  "del",
  "em",
  "h3",
  "h4",
  "hr",
  "ins",
  "li",
  "mark",
  "ol",
  "p",
  "pre",
  "strong",
  "ul",
];

const SANITIZE_OPTIONS: sanitizeHtml.IOptions = {
  allowedTags: [...BULLETIN_ALLOWED_TAGS],
  allowedAttributes: { a: ["href", "rel"] },
  allowedSchemes: ["http", "https", "mailto"],
  allowedSchemesAppliedToAttributes: ["href"],
  allowProtocolRelative: false,
  enforceHtmlBoundary: true,
  disallowedTagsMode: "discard",
  transformTags: {
    a: (tagName, attribs) => {
      const href = typeof attribs["href"] === "string" ? attribs["href"].trim() : "";
      const safeHref = /^https?:\/\//i.test(href) || /^mailto:/i.test(href) || href.startsWith("#");
      const out: sanitizeHtml.Attributes = {};
      if (safeHref) out["href"] = href;
      out["rel"] = "noopener noreferrer nofollow";
      return { tagName, attribs: out };
    },
  },
};

const SUMMARY_MD = "破晓站点与客户端近期更新日志（截至 v3.9.1）";

const DETAIL_HTML = `<h3>v3.9.1（2027-01-01）</h3>
<ul>
<li><strong>补齐内嵌字体、首行缩进与统一图文尺寸</strong>：修复「保留原书样式」模式下内嵌出版社字体的安全投影与加载，支持数字、范围、可变字重与 normal/italic/oblique 描述，无效描述符局部降级不再整书失效；恢复正文用户首行缩进（0/2/4em），统一生僻字、脚注图标、公式与插图在分页、绘制、蒙版与恢复占位中的尺寸和基线，保留六级标题、Ruby、引文分组与固定画布适配。</li>
<li><strong>图片分类落库、旧书升级幂等与弹窗预览</strong>：新书导入与旧书修复按出现顺序记录图片槽位与引用关系，重复图片互不干扰，缺尺寸或坏图保留安全退路；升级改为按槽位版本幂等并回收旧代索引，失败回滚保留进度、书签、笔记与搜索；索引范围、交叉引用与黑幕在截断前完整保护，索引/脚注/页码/图片预览均留在当前窗口，仅真实目录与章节链接导航。</li>
<li><strong>同步记录、扩展流真实设置与密钥同步修复</strong>：修复同步记录与历史按账号归属、传输进度按账号与根目录分离，失败与取消统一收尾；翻译、词典、字体与阅读习惯扩展流接通真实设置与删除清理，修复代理映射与出站敏感内容过滤；翻译密钥支持显式授权启用、口令解锁与轮换及旧信封兼容读取，同步页面隐藏未实现的二进制文件下载开关（大体积词典与自定义字体二进制继续由各端本地安装）。</li>
<li><strong>书摘图排版五端升级</strong>：核心 Canvas 书摘图按篇幅自适应字号（52/48/44/40/37/34）与行距，长文支持自动/手动均衡双栏并优先在段落边界分栏；优化批注区字号行高与底栏间距。客户端五端与 Web/PWA 新增「自动 / 单栏 / 双栏」列数选择并持久化，旧移动壳（560px 逻辑宽）同步适配。</li>
<li><strong>云同步恢复与网络诊断</strong>：修复 OneDrive 自定义应用直连授权，改进四种云盘的目录清空恢复、原书分块校验及设置同步。待同步数量按目录统计，阅读后自动同步支持联网补跑。删除与清理纳入最近 30 条同步记录，网络诊断可选择测试写入权限。更换云盘根目录需重新授权翻译密钥同步，词典和字体文件需本机安装。</li>
<li><strong>五端 3.9.1 发布准备</strong>：Android（30901）与 iOS、Windows、macOS、Linux 版本号、候选说明与线上 fallback 统一至 3.9.1；修正粗指针热力图 44px 触控热区并通过对比度、全量测试与真实浏览器截图门禁。</li>
</ul>
<h3>v3.9.0（2027-01-01）</h3>
<ul>
<li><strong>全谱系注释识别与书内目录彻底分治</strong>：建立注释弹窗与书内目录/章节跳转双通道解析引擎，彻底修复目录数字被误标为红色虚线脚注的问题（点击目录直跳对应章节并弹出返回芯片，混合章节区域外的正文注释不被误吞）；全面支持 Unicode 上标数字、全半角各类括号、带圈数字、中繁前缀、星号符号、同章多套注释体系（如作者注与译注并行）、跨章集中尾注与紧邻多标（如 <code>[5]⁴</code>）独立点选，消除触控关闭后的红色焦点方框残留与长段跳转滚屏，并保护含手动黑幕的注释正文。</li>
<li><strong>根治特定字号左右晃动、左侧裁切与首尾切行</strong>：锁死横排滚动横轴并移除撑宽页面的 44×44px 溢出伪元素，升级为零溢出几何近邻命中仲裁；分离分页外层墨迹绘制窗口与内层多栏高度，修复上下标撑高行盒、主阅读器与文库阅读器浮点列原点校准（含直属文本分页修复）、滚动按屏对齐完整视觉行、锚点跳过残行、翻页拖拽拒绝回滚与触控板滚轮惯性锁，同步完善流式翻译与全书页数缓存代次失效。</li>
<li><strong>出版级重构智能 / 原书 / 强制统一三大排版模式与标题治理</strong>：首句截断不再重复插成正文大标题并全出口防护黑幕泄露；解除正文段落卡片圆角彻底消除左竖线弯钩；智能排版合并连续长引文为平直克制中性细竖线并防止署名孤立跨栏，保留题词、落款、署名、日期、目录与图注的真实对齐并去除错缩进，按中西文脚本区分斜体且修复六级标题阶梯、标题字号连乘与 Ruby 基字误缩；保留原书样式补齐左右留白、内边距、边框、简写顺序与常见选择器且不再私自叠加红竖线；强制统一排版彻底清除杂乱字体与花框并保留基本结构与固定版式免疫。</li>
<li><strong>跨容器选区与旧书自动/手动无感升级</strong>：重构选区索引支持跨引文、列表与表格连续划线并严格保持 UTF-16 偏移；递增解析版本至 v3（<code>inline3</code>），统一后台按章静默升级与书籍菜单现有「重新解析排版与注释」入口，老书无需重导即可清零旧误判、无损迁移历史图片脚注并同步刷新书架续读位置。</li>
</ul>
<h3>v3.8.1（2027-01-01）</h3>
<ul>
<li><strong>根治冷启动卡死与开书阅读阻塞</strong>：将数据库 v4 全文索引与旧版 EPUB 排版升级改为非阻塞后台按章分批执行，应用锁读取不再等待账号恢复，秒级进入书架与阅读页，升级完成后静默原地刷新不丢页码与划线。</li>
<li><strong>全面升级自有接口沉浸式翻译与阅读页内抽屉</strong>：支持多套独立配置增删切换（OpenAI 兼容、Anthropic、Gemini、DeepL 与本地服务），新增一键拉取模型列表并复用代理；修通顶栏翻译入口，新增划词直译，并在阅读页内直接弹出翻译与词典管理抽屉不再跳离阅读。</li>
<li><strong>增强离线词典兼容、设置返回栈与阅读档案</strong>：全面兼容 StarDict（含压缩索引与子目录压缩包）、MDict 及词表导入；收口「我的」与「设置」重复入口并修复返回栈；修正阅读时长聚合、压缩书籍导出与自动更新下载安装路由。</li>
</ul>
<h3>v3.8.0（2026-12-31）</h3>
<ul>
<li><strong>存储治理、数据位置迁移与书籍分享</strong>：升级 SQLite v4 无副本全文索引与正文压缩存储，支持按书释放缓存与一键整理空间，桌面端支持个人数据目录完整性校验迁移，支持个人书与离线共读书分享与另存副本。</li>
<li><strong>生僻字内联遮罩、离线词典与自有接口沉浸式翻译</strong>：支持行内生僻字自适应 10 套阅读纸与纯黑 <code>DK2</code> 墨色，新增纯 Rust 离线词典引擎与自有接口双语/仅译文阅读，升级秒级精确阅读档案、364 天热力图与智能作者归并。</li>
</ul>
<h3>v3.7.0（2026-12-30）</h3>
<ul>
<li><strong>藏书票以书封为核心全新重构</strong>。竖版 3:4「展陈藏票」以原书封面为主视觉并保留精装书脊折痕与柔和落影，可自由切换原书封面或排版封面，方图自动托裱不裁字。自动读取累计阅读时长与真实完读日期，读后感默认留空并支持一键「从本书备注导入」；已读完的书在「书籍详情」页也能直接生成藏书票。</li>
<li><strong>书摘图重新精排，强化手机可读性与来源标注</strong>。正文排版视野更宽阔，四套纸色（素白、暖纸、墨黑、浅青）统一结构与对比度。共读书目右下角醒目标注朱砂色「POWLSHAW · 共读」，文库、展厅与个人书按来源清晰区分；默认纯文字页脚并支持手动开启迷你书封，自动过滤 Unknown、未知作者与佚名等占位署名，他人批注与本人补充想法以细线分隔各自署名，日期统一为 <code>YYYY-MM-DD</code>。</li>
<li><strong>修复分享页局部无法滑动，升级统一编辑工作台</strong>。客户端与网页主站同步取消嵌套滚动，改为固定顶底栏与整页唯一滚动区，点按预览图可全屏查看。手机端支持四纸色与「样式 / 内容 / 想法或读后感」三标签快捷切换，长字体名完整展示不再截断；桌面端提供左右分栏实时编辑。</li>
<li><strong>全端排查并修复方框与胶囊按钮拥挤</strong>。彻底解决「仅本书」等方框边框紧贴文字的问题，并同步调宽破晓与共读顶栏、排版抽屉、笔记库筛选、云同步标签、发起共读抽屉及网页端多处控件的内边距与 44px 触控热区。</li>
</ul>
<h3>v3.6.0（2026-12-30）</h3>
<ul>
<li><strong>选中的设置更醒目</strong>。切换日夜模式、翻页方式或书摘样式时，选中的一项会轻轻浮起，底部的红线也去掉了。</li>
<li><strong>重复的字体只留一份</strong>。再次导入同一份字体时，即使改过文件名，也会跳过并提示数量。以前重复导入的字体会自动整理，正在用的字体和单本书的设置都会保留。</li>
<li><strong>移除字体时可以选范围</strong>。可以只移除当前用的粗细，也可以移除整组字体。只有一种时，确认一次就好。移除字体、书籍等操作都在应用里确认，修复了安卓手机上确认时容易卡住的问题。</li>
<li><strong>同一种字体放在一起</strong>。华康宋体等字体的细体、中等和粗体现在排在同一组。粗细相同的不同版本也能分开选。</li>
<li><strong>白天和夜间的底色更柔和</strong>。白天的页面少了些黄，阅读时的浅棕和冷白也更柔和。几种相近的纸色更容易分清，夜间仍可选纯黑。</li>
<li><strong>云盘同步不打断阅读</strong>。点「收起至后台」后，同步会继续，进度窗口不会反复弹出。点「我的」旁的小点就能再看进度。读书时，同步完成不再弹窗，只有出错或需要你选择时才在页顶提醒。</li>
<li><strong>「发起共读」更简洁</strong>。去掉了文字旁的书本图标，保留了红色角标，按钮仍然方便点按。</li>
<li><strong>切换页面更顺畅</strong>。在「书架」「共读」「破晓」「我的」之间切换、滑动列表或打开侧栏时，减少了卡顿和页面晃动。</li>
<li><strong>打开书和换章时画面更稳</strong>。减少了打开书时先闪到第一页、切换章节时文字跳动的问题，连续翻页也更顺畅。</li>
<li><strong>一眼找到上次读到的那一行</strong>。页面停稳后，页边会出现一道短红线，上次读到的句子会轻轻亮起。已有底色的句子改用下划线提醒。点一下、滑动或翻页，提示就会消失。</li>
</ul>
<h3>v3.5.1（2026-12-30）</h3>
<ul>
<li><strong>中国大陆代理与 VPN 环境下云同步全面修复</strong>：开启 <code>reqwest</code> 系统代理与 HTTP/2 能力，五端（Windows WinINET 注册表解析、macOS <code>scutil</code>、Linux 环境变量 / GNOME、Android <code>ConnectivityManager</code> 实时回调、iOS <code>CFNetwork</code> / <code>NWPathMonitor</code>）原生读取系统代理、VPN 与计费状态；SOCKS5 自动升级为 <code>socks5h</code> 远程 DNS 解析防域名污染；破晓主站默认启用智能分流（直连优先，连接或 DNS 受阻时仅对发包前/幂等请求自动经代理回退）；恢复合理连接与传输超时，并修复应用更新器在代理下被 <code>PublicDns</code> 拒绝本机代理的问题。</li>
<li><strong>Google Drive / OneDrive 全链路可用与三段式诊断</strong>：OneDrive 补齐现代个人版 <code>*.microsoftpersonalcontent.com</code> 与 <code>*.svc.ms</code> 签名下载域名白名单及目录列表缓存；云同步设置新增「自动检测本机代理」（一键探测 Clash / v2rayN / sing-box / Surge 等本机回环端口）与「三段式网络诊断」（本机代理/VPN、破晓主站中继、云盘文件接口）；Google Drive 与 OneDrive 授权回调页支持自动跳回、显式按钮与复制链接手动粘贴兜底，OneDrive 额外支持在服务端未配置默认应用时直接填写自定义 Microsoft 应用编号（PKCE 直连）。</li>
<li><strong>字体选择器重构与同族 R / M / B 聚合</strong>：修正 OpenType 中文语言表优先级（简中 &gt; 繁中 &gt; 英文）与方正、苍耳、思源等 <code>R / M / B / W1-W9</code> 及中文后缀同族聚合，修复非法 CSS <code>font-style</code> 并确保同 OS/2 字重文件独立可选；移除冗余「对比字体」与重复分组，改为单顶部实时样句（自动过滤版权/ISBN/编目行）、去重单行家族列表（直接以字体名称自身字形与真实字重变化呈现，禁用伪粗体并预注册本机字体）与行内字重下拉框，超过 10 个家族时自动出现搜索框。</li>
<li><strong>阅读器浮层极简化与书摘分享不离页回流</strong>：「排版」精简为 4 个核心区块（字体+字号、纸色+日/夜、翻页方式、行距+边距）与仅 2 个下钻入口（移动端高度控制在半屏以内）；顶部「···」移除重复显示设置并改为实色净纸底板消除透字；从阅读器选文或顶部菜单「分享书摘到书友圈 / 发到展厅随笔」改为在阅读器上方原位打开编辑浮层（含未登录原位登录回流与下架同步清理），发布或取消均留在原章节原位置。</li>
</ul>
<h3>v3.5.0（2026-12-29）</h3>
<ul>
<li><strong>全端头像系统补齐与容错升级</strong>：在客户端与网页端统一补齐提问箱（问答列表、详情与收件人选择）、展厅正式作品与多作者、共读书友圈回复抽屉、阅读器共读批注与回复、文库评论、首页最近评论、共读长评详情、失锚批注、批注检索与进度矩阵的月窗头像（匿名、未认领笔名与临时评议保持纯文字）；网页头像新增加载失败首字降级与紧凑双环，客户端自定义镜像源头像经受控代理稳定加载。</li>
<li><strong>云同步架构与界面全面重构，新增 OneDrive 原生同步</strong>：云同步升级为「移动端全屏二级页 / 桌面端双栏设置页」，拆清同步概览、原书管理、云端空间、同步记录与同步设置；完整接入 OneDrive（Microsoft Graph AppFolder + PKCE 授权）；代理支持 HTTP / HTTPS / SOCKS5(h) 且云盘、破晓主站与更新服务可独立分流，新增两段网络诊断与「进度笔记允许流量、原书默认仅 Wi-Fi 传输」保护；重划弱网超时与抖动退避，拆分共读下载与批注写锁，并演进兼容旧版 256 KiB 的大分片传输协议。</li>
<li><strong>根治后台悬浮卡、取消同步、核查 0% 卡死与原书开关问题</strong>：任务入队即注册取消控制器并确保所有退出路径发送终态，生产删除路径接入可取消并发实现并严格区分已确认/待确认/失败状态；悬浮任务条升级为展开 / 收起迷你胶囊 / 隐藏静默后台运行三态，点击「查看」直达对应云同步分区，「取消」立即反馈并清理已结束任务；云端空间改为本地秒显 + 1–3 秒查真实云盘配额 + 手动深度校验，新增「清除本机同步记录」；修复「原书管理」中已删除或已排除云端原书无法重新开启同步的问题。</li>
<li><strong>移出书架重构与本机存储缓存治理</strong>：个人书移出书架默认完整保留纯划线、笔记、书签与阅读进度（重新导入同书自动恢复，另设折叠选项可彻底清除），修复同时删云盘原书的执行顺序问题，有云端副本时默认首推「仅删除本机文件」，并将「撤下我发起的共读书目」独立移至共读书目管理页；修复跨任务断点续传路径与已释放副本容量重复计入问题，升级「存储与缓存」中心准确统计并一键清理可再生缓存（绝不误删书籍、笔记与字体）。</li>
<li><strong>字体家族库、真实字重、视觉字号校准与智能排版</strong>：客户端补齐与网页端一致的 8 款内置阅读字体，全阅读面统一应用字体视觉倍率并支持导入/本机字体自动字面高度校准与手动微调；升级 Windows 字体元数据解析并将全端系统/导入字体按家族聚合，持久化「收藏 / 最近使用」本机字体库，字重控件仅展示该字体真实拥有的字重或可变轴；新书默认「智能排版」（正文与引文统一为用户字体与字号，保留清晰标题/诗歌/注音/固定版式层级），并拆分设备本地排版（字号、边距、分栏、翻页）与云同步习惯项，切到「仅本书」首次改参立即生效。</li>
<li><strong>立足破晓素纸美学升级笔记系统与全书真实页数进度条</strong>：将笔记库升级为「桌面端三栏工作区 / 移动端全屏浏览」，支持扁平标签、收藏、按自选色/划线样式/章节/未定位组合筛选、文库本地划线并入、精确到文本位置的书签、本地笔记草稿暂存、可选「快速划线模式」，以及经原生重新校验的 Markdown / TXT / JSON / 书摘图多格式导出（同步修复网页全书批注同名读者误合并）；阅读器顶部进度细线、底部滑块与页码统一按真实全书页数计算一位小数百分比并支持双栏页码与前缀和精准跳转。</li>
<li><strong>苹果端发布流水线优化</strong>：调整 macOS（Apple Silicon / Intel）与 iOS 构建节点回退顺序，优先命中高可用且保留编译缓存的运行环境，降低排队超时概率。</li>
</ul>
<h3>v3.4.0（2026-12-29）</h3>
<ul>
<li><strong>导入 EPUB 更快</strong>，桌面端拖入的书籍也能直接从原文件读取。新书上架后即可阅读，也能立即在书内搜索。全局搜索还没收录全书时，会显示处理进度。</li>
<li><strong>按文件夹导入时也能找到子文件夹里的书</strong>。电脑和安卓设备最多扫描 16 层，单次最多 5,000 本。预览会列出找到的书籍总数、跳过的已有书籍数和一级子文件夹清单。默认关联原文件，不自动分组。可勾选「按一级子文件夹自动分组」，也可选择「复制到本机书库」或「持续关注文件夹」。个别文件打不开时，扫描仍会继续。遇到压缩包损坏、空间不足、文件变动或权限受限时，会提示具体原因。</li>
<li><strong>修复了单本或批量移除时卡在「移除中…」的问题</strong>。从书架移除本地书后，书架立即更新，个人划线和书摘笔记会转为独立笔记。复制导入的书还可选择「仅释放本机副本」，保留书架条目、进度和笔记。已连接云盘时，可单独选择是否清除云端副本。关联的原文件默认保留，勾选「同时删除设备上的原文件」后还需再次确认。</li>
<li><strong>清除共读书目的本机离线内容</strong>无需联网，报名和笔记都会保留。只有发起人可以联网撤下自己发起的共读书目，已报名的书友不受影响。批量移除时，确认窗口会按本地副本、关联原文件和共读书目分组说明各自的处理方式。</li>
<li><strong>切换页面或打开书阅读时，后台任务继续运行</strong>。关掉进度窗口也不会中断批量导入、文件夹扫描、清理、建立索引或云盘同步。点按页面上的状态提示即可查看进度或取消任务。扫描和导入时会显示当前阶段、数量和书名，书籍分批上架，取消后保留已导入的书。</li>
<li><strong>云同步新增「网络与代理」设置</strong>，可选跟随系统、直连或自定义 HTTP 代理。网络不稳时可开启「弱网稳健模式」，减少同时传输的文件数，断线后可接着传。核查 S3 和 Google Drive 空间时，减少了重复请求。批量删除云端副本时可同时处理多本书。遇到代理、证书或域名问题会显示排查提示，失败项可一键重试。</li>
<li><strong>制作 Mac 和 iOS 安装包时</strong>，如果排队超时，系统会自动换用其他机器重试。</li>
</ul>
<h3>v3.3.0（2026-12-29）</h3>
<ul>
<li><strong>跨设备云同步支持并发断点续传</strong>，默认 3 路并发（可调 1–4 路），大书续传跳过已传分块，实时显示进度与速率，可一键安全取消。「同步与策略」可关闭自动同步、仅在启动时同步或在启动与阅读后同步，遇到冲突可一键批量保留两版。「原书管理」可单本同步、批量纳入或排除原书、清除云端副本。「空间与记录」可核查用量、查看近 30 次脱敏同步记录，清理未完成的传输碎片时保留完整原书与同步日志。</li>
<li><strong>启动时自动检查更新</strong>，每 6 小时最多一次。破晓素纸弹窗展示版本变更、发布日期、更新摘要、安装包大小与安装指引，自动检查和自动下载开关与「设置 → 关于破晓」联动。五端版本清单附官方校验摘要，Windows、Android、macOS（Apple Silicon / Intel）与 Linux 可在应用内查看下载进度、取消下载，完成后强制校验完整性。Windows 与 Android 校验通过后可直接唤起系统安装程序，iOS 提供侧载下载指引。</li>
<li><strong>主网与客户端减少重复请求</strong>，切窗会话核验增加 10 分钟冷却，切回页面复用 3–5 分钟内的本地快照，手动刷新仍即时生效，阅读进度合批提交。无推送时撤书轮询间隔逐步延长至 5 分钟，后台暂停，回到前台或开书仍秒级核验。延长版本清单与访客公告、文库的缓存时间，登录后只读列表按账号隔离复用，大型桌面安装包改走发行直链。按 100 人、31 天的客户端模型估算，活跃 CPU 约占免费额度的 32.46%，另需计算网页、管理与备份开销。</li>
<li>网站按设备查找已有的安装包，新增备用下载。弱网或额度不足时减少预加载和重复刷新，保留手动操作。</li>
<li><strong>五端发布与苹果端构建更稳定</strong>，macOS 双架构与 iOS 构建复用编译缓存，更多类型的构建节点申请失败可自动回退。发布前核对版本号与架构，检查正式包是否混入演示内容，并完善多平台并发发布时的校验清单合并。</li>
</ul>
<h3>v3.2.0（2026-12-29）</h3>
<ul>
<li><strong>共读室 8 格式全量对等与国内弱网直连加速</strong>：共读提交扩展至与阅读器完全一致的全部 8 种格式（EPUB / 固定版式 EPUB / TXT / MD / CBZ / ZIP / MOBI / AZW3，不含 PDF），单书上限提升至 100 MB；App 与 Web 管理台全面统一为同源 2 MiB 并发断点分片上传 + 防超时分批解析，客户端内置漫画大图瘦身预压缩，下载侧新增 3.5 MiB 同源二进制批量媒体打包，并支持 App 原生漫画共读与 Web 全宽漫画单页批注。</li>
<li><strong>阅读器默认全书页码与三段式快捷切换</strong>：阅读界面默认按动态排版校准展示全书页码（翻页稳步 +1，兼容双栏单页计数），并在共享「阅读显示」（同时位于「排版 → 阅读显示与操作」与「顶栏 ⋯ → 阅读显示」）将原页码开关升级为单行「页码：全书 | 本章 | 关」三段式入口，底部页码静谧防误触。</li>
<li><strong>五端阅读界面上下留白精算重构</strong>：移除 60px 顶部与 44px 全页章末硬下限，为 iOS、Android、Windows、macOS、Linux 五端分别精定书卷留白幅度（移动净释放 66–68px / 约 +2 行正文，桌面释放 46–52px），紧凑化页眉/页码/章末按钮并保留 44×44px 触控热区，同步覆盖统一阅读器与破晓文库阅读器并让用户自定义上下边距生效。</li>
<li><strong>设置主站直达与「我的」页精简</strong>：在「设置 → 关于破晓」新增「前往破晓主站（powlshaw.com）」直达入口，并移除「我的」界面用户 ID 后的「破晓成员」标识。</li>
</ul>
<h3>v3.1.1（2026-12-28）</h3>
<ul>
<li><strong>共读室页头排布修复与破晓角标发起入口</strong>：移除移动端共读顶栏中与「书友圈 / 想读」发生重叠的入口，回归清朗对称顶栏；在「当期共读」节眉右侧启用破晓专属内置朱砂裁切角标纸框与书签图标，与卡片阅读主按钮及工具项形成三层清晰视觉区分（四套素纸昼夜含 OLED 纯黑均高对比度通过）。</li>
<li><strong>书架「发起共读」全链路露出与提交抽屉打磨</strong>：统一全端称谓为「发起共读」；单书 ⋯ 菜单置顶独立角标纸框行（非 EPUB/TXT/MD 本地书底部静默说明），书籍详情在「继续阅读」下方前置发起按钮并去重；书架「共读」筛选视图补齐单行桥接条与专用空态，同步优化提交抽屉窄屏三栏比例。</li>
<li><strong>Windows 端云盘授权修复（热更新）</strong>：改用 Win32 ShellExecuteExW 拉起系统默认浏览器，彻底修复 Windows 端点击 Google Drive 授权时误弹文件资源管理器文件夹、无法完成授权的问题。</li>
</ul>
<h3>v3.1.0（2026-12-28）</h3>
<ul>
<li><strong>全维度阅读器重塑与轻柔晕染纸色</strong>：重新精调 8 套清透护眼日间纸色与近透明排版抽屉遮罩；新增桌面系统字体读取、14 项精细排版与无损「仅本书」开关、EPUB 原书字体与安全版式还原、默认平移翻页与大字号宽屏双栏；精简沉浸顶栏与单层章末右下角，修复标题与页码遮挡，统一纯净搜索与柔和自选色标注。</li>
<li><strong>电子书注释浮窗、共读批注与返回浮标</strong>：扩展 EPUB 注释/引用/词条与 Markdown 脚注支持，点击弹出多段阅读浮窗并可复制或跳到原文；「返回原位置」浮标改为 7 秒轻显自动淡出并在 HUD/目录保留入口；客户端共读批注重构为「读优先、写吸底」书卷卡片流并柔化正文段尾微标。</li>
<li><strong>破晓书摘图升级与任意选文支持</strong>：书摘页回归素净首屏，折叠收纳「版式与内容」支持自选 ID、时间、章节、出处、附带批注/想法与跟随阅读字体；彻底修复选文报错并放通任意合法正文、跨段与离线书出图。</li>
<li><strong>社员发起共读与 Web 端优化</strong>：已登录社员可在客户端直接将本地 EPUB / TXT / MD 经国内免代理同源分片直传提交到共读室供大家一起阅读，支持大厅轻署名与发起人随时撤下；同步优化 Web 端单行行距排版弹窗、长画廊翻页、圆形标注与每日灾备自动重试。</li>
</ul>
<h3>v3.0.6（2026-12-28）</h3>
<ul>
<li><strong>书架与阅读</strong>：空书架保留中央导入入口，支持一次选择多本书或多款字体。阅读纸色新增浅棕，调整冷白，统一各页按钮样式。</li>
<li><strong>共读与破晓</strong>：共读卡片底部可查看进度与长评。文库改用双栏目录，隐藏缺失的作者名。破晓页新增提问箱，首次回答默认私密。</li>
<li><strong>同步与离线</strong>：修复云盘同步时已删除内容重新出现的问题，完善共读书目下架后的本机清理。</li>
</ul>
<h3>v3.0.5（2026-12-27）</h3>
<ul>
<li><strong>共读国内无代理极速下载与后台断点续传</strong>：扩展 <code>POST /api/mobile/reading/book</code> <code>bundle</code> 打包与 Gzip 压缩、合并单 SQL 设备鉴权并复用 Rust 全局连接池；重构两阶段下载引擎——2–4 秒文字优先原子落盘解锁秒开读，后台 4 路并发拉取插图与本机 <code>image</code> 封面缩图（0 次服务端缩放），新增 <code>.ps-resume</code> 断点续传（严守 D94 撤书与登出清零）与跨 Tab 全局实时进度条。</li>
<li><strong>破晓页（展厅 / 文库 / 公告）国内无代理极速秒开</strong>：展厅列表瘦身 96%（314 KB → ~12 KB）并启用 Gzip 同时保持 <code>private, no-store</code> 严守 D94 零秒下架；文库目录单次 <code>compact=1</code> 全量拉取并复用期次缓存；纯公开游客公告与文库路由启用安全 CDN 缓存与 Weak ETag / 304；客户端落地真 SWR 0ms 本地快照、按需加载与切 Tab/分类保活。</li>
<li><strong>阅读器满屏视口与段尾无挤窄共读气泡</strong>：大幅压缩滚动、翻页、竖排及文库阅读上下留白，有效阅读区提至 90%+，新增「全屏沉浸阅读」开关；彻底取消共读气泡对正文两侧的宽度挤压，改用不破坏选词与锚点的段尾静谧微徽章，无论显示或隐藏批注正文栏宽始终一致。</li>
<li><strong>文库去圆点分层与共读大厅封面补齐</strong>：取消文库科幻组/奇幻组等彩色圆点改用无圆点细线微标签，拉开正赛/常规活动与个人发布作品视觉层次并在顶部增设「个人发布」筛选；APP 共读大厅与详情抽屉接入本机已下载封面回退与铺满展示，并同步补齐线上空缺共读封面。</li>
</ul>
<h3>v3.0.4（2026-12-27）</h3>
<ul>
<li><strong>共读国内无代理直连下载与云盘同步修复</strong>：<code>POST /api/mobile/reading/status</code> 在未配置撤书推送或国内网络受阻时不再返回 503 阻断共读下载，改为权威数据库权限校验 + 客户端同源 HTTP 定时轮询兜底，并细化下载错误提示与弱网重试；Google Drive 授权细化区分配置/凭据错误、修复自定义镜像令牌刷新，并在失败时清晰保留提示且顺滑切换坚果云、WebDAV 或 R2 / S3。</li>
<li><strong>展厅紧凑活页卡、讨论文章单恢复与文库两栏编目</strong>：展厅升级为带 2px 青瓷左脊的紧凑微阶纸笺卡（一屏稳览 3–4 条）并修复「讨论 · 文章单」清单与推荐语显示；文库重构为左朱砂序号标题、右对齐作者与字数的分组活页目录；文库文章末页上一篇左对齐、下一篇右对齐。</li>
<li><strong>OKLCH 精确色表、章末极简右下角与输入法键盘避让</strong>：通过 OKLCH 精确重算客户端日夜四案底色（暖白/浅米/冷白/纯白 与 暖灰/深灰/冷灰/纯黑）及 10 套清透阅读纸色（3,852 项对比度 0 违规）；阅读器章末改用极简纯排印双阶指示固定右下角；底部抽屉引入双轨最小高度与全端键盘实时抬升，书内搜索框置顶固定不再被输入法遮挡。</li>
<li><strong>空书架墨黑主钮与「我的」藏书案头档案</strong>：书架空态中央按钮换回与全端对齐的墨黑实心主钮；「我的」页升级为独立微抬身份笺、朱砂顶脊阅读档案（等宽大号指标 + 双列笔记/报告入口）、外观与云同步主卡，以及收纳低频系统设置的右上角齿轮抽屉。</li>
</ul>
<h3>v3.0.3（2026-12-27）</h3>
<ul>
<li><strong>应用更名为 PowlShaw</strong>，导出落款同步更新，第三栏和社区仍叫「破晓」。空书架沿用素纸底，点右上角朱砂折角即可导入。夜间可选深墨灰或 OLED 纯黑，10 套阅读纸色也已调整。共读和文库减少了嵌套边框，文库 718 篇作品的首屏筛选从 7 层减至 2 层。</li>
<li><strong>读完藏书票换上飞鸟与新月纹章</strong>，可选素白、暖纸、墨黑和浅青。无图书籍新增五种精装封面，长书名自动换行。半高排版抽屉支持实时预览，目录按层级缩进，选中文字后可用圆点菜单操作。首次阅读时的手势提示不会打断翻页。</li>
<li><strong>本地字体在三处阅读场景即时生效</strong>，支持 TTF、OTF、WOFF、WOFF2、TTC，单个文件最高 96 MiB。弱网时先显示 14 天内的列表缓存，再后台刷新。登录和设置页可测试主站连接，高级设置可切换 HTTPS 镜像。新增 WebDAV 和 S3 连接测试、手动检查更新及 Google Drive 原生授权中继。</li>
<li><strong>客户端首包降至 1 MiB 以下</strong>，3,852 项对比度检查全部通过。展厅按最近回复排序，共读封面独立加载并复核访问权限。Android 16 双 64 位正式包通过 16 KiB 内存页和权限检查，实测冷启动约 0.6 秒，测试期间未发生崩溃。</li>
</ul>
<h3>v3.0.2（2026-12-26）</h3>
<ul>
<li><strong>全平台阅读器深度升级</strong>：新增 EPUB 行内脚注气泡、宽屏右侧固定目录/笔记栏、逐段专注模式与护眼阅读计时、按书独立排版记忆、光学字体并排试排对比、目录搜章/书签/已读标记、漫画单双页与适合宽度及旋转 36% 读线保位、文库多跳一键回到查阅起点与连续回翻接上上一章末尾。</li>
<li><strong>个人书架、笔记与共读全面进化</strong>：新增全局 <code>Ctrl/⌘K</code> 搜索与 <code>?</code> 快捷键面板、书架偏好记忆与内联作者/格式筛选、书籍详情阅读历程与 <code>2:3</code> 交互封面裁切、「想读」书单抽屉、日历单日可辨认书目、隐私优先 7 日阅读节律长图报告、全部笔记三态筛选与按书章层级 Markdown 导出，以及共读长评同源校读预览。</li>
<li><strong>主站现态美学、无障碍与性能/隐私治理</strong>：精修展厅/实验室顶对齐、390px 首页标题折行、DK2 零重影、作品页 <code>纸色·A</code> 完整展示、同名去重、评议空轮次降权、装订页 <code>&lt;main&gt;</code> 与 A5 打印暗色/链接色隔离、外刊跳到正文、390px 读本恢复键避让订书机与搜索防陈旧结果；同步加固访客章节可见性、下架 OG 隔离、时光机单章拉取与有界回帖预览。</li>
<li><strong>全端分包、Rust 底层与 Android 16 原生加固</strong>：客户端主 JS 瘦身 79%（全包 <code>&lt; 500 kB</code>），精修实色弹窗、抽屉还焦与开关比例；Rust 核心加固迁移原子替换、导入器安全恢复、MOBI 流式 UTF-8、BYOS 谱系与 D94 撤书锁序；Android API 36 (16 KiB) 补齐 Keystore 容错隔离与 <code>fontScale</code> Activity 生命周期重绑。</li>
</ul>
<h3>v3.0.1（2026-12-25）</h3>
<ul>
<li><strong>根治 Android 正式包冷启动闪退与发版 DEX 门禁加固</strong>：修复 <code>v3.0.0</code> Android Release 混淆构建漏引标准 <code>proguard-android-optimize.txt</code> 导致 R8 裁除 Jackson 枚举反射方法引发的启动闪退；补齐 <code>proguard-rules.pro</code> 反射保留规则，并新增发版前 DEX 枚举/类/16 KiB 对齐自动化门禁脚本。</li>
<li><strong>五端安装包大幅瘦身与按架构分包</strong>：为 Rust Release 启用 <code>opt-level="s"</code>、Thin LTO 与符号剥离；Android 新增精简 <code>arm64-v8a</code> 正式签名安装包（由 156 MB 降至约 25 MB，网页下载默认优先匹配），同时保留瘦身后的四架构通用 APK 与 AAB；macOS 拆分为 Apple Silicon（arm64）与 Intel（x64）独立包。</li>
<li><strong>移动端阅读器真分页、手势与 Android 16 预测性返回</strong>：重构阅读器真多栏横向分页与 1:1 跟手滑动翻页，修复单点跨章问题；补齐 Android WebView 长按划词 <code>selectionchange</code> 稳态监听、横屏安全区避让、抽屉 1:1 下拉关闭手势与 Android 16 预测性返回单一状态机。</li>
<li><strong>全页面视觉与稳定性精修</strong>：恢复客户端 V3 温润圆角令牌（修复空白书架图标盒等直角退化），补齐移动端原生触控反馈与底导 12px 中文无障碍规范，清理共读空编号/假零统计、展厅空虚线印章、文库空序号与双文件选择器冲突，并加固客户端启动容错水合。</li>
</ul>
<h3>v3.0.0（2026-12-25）</h3>
<ul>
<li><strong>全平台阅读器 V3（Tauri v2 五端统一架构）正式发布</strong>：一套代码覆盖 Android / iOS / Windows / macOS / Linux，彻底移除旧版副 WebView 与网页登录回跳，直连 45 路径全原生 <code>/api/mobile/*</code> 接口与迁移 <code>0016</code>（65 表）。</li>
<li><strong>四栏分治架构与纯净零演示书架</strong>：<code>书架 / 共读 / 破晓 / 我的</code> 全原生重构，采用「破晓素纸 × 现代温润器物感」设计令牌（全仓对比度门禁 2,924 项 0 违规）；书架仅收纳导入精装电子书与已报名共读书，破晓文库仅在站内独立阅读器阅览绝不入架。</li>
<li><strong>满屏沉浸阅读器与 84px 极简悬浮划线胶囊</strong>：支持 8 格式流式导入与真封面提取、FTS5 真实全文检索与查词、扫描线重叠划线、正文共读点线气泡、WebDAV/S3 免跳转云盘同步、阅读仪表盘长图报告、应用锁与 <code>v0.3.0</code> 同包名无损覆盖升级。</li>
</ul>
<h3>v0.3.0（2026-12-25）</h3>
<ul>
<li><strong>本地优先移动阅读器 V2（App V2）上线</strong>：全新四栏直白导航（书架 / 共读 / 社区 / 我的）、单版素纸案头大笺与 <code>@container</code> 三档微腰封文库书封、夹页划词坞原位撤销、<code>&lt;=56dvh</code> 零滚动两级排版盘、角色感知极暗夜读、当月七列双编码阅读月历、三变体虚拟季刊扉页与 <code>3:4</code> 竖幅纯净活版藏书票，随包 6 族 46 枚开源字体离线可用（全仓对比度门禁扩至 2,900 项 0 违规）。</li>
<li><strong>无脚本隔离阅读核、全格式支持与原生双分区存储</strong>：采用补丁版 <code>foliate-js</code> 隔离沙箱（禁 <code>allow-scripts</code>、支持会话自动续期）与标准原生 SQLite 双物理分区 20 表（个人书架与站内账号隔离、无 SQLCipher、16 KiB 页对齐、FTS5 <code>secure-delete=1</code>）；支持 EPUB、固定版式图文 EPUB、CBZ/ZIP 漫画 0px 无白裂双页、Markdown 与 TXT 原始字节重解重绑，完整支持 Android 16 预测性返回与系统文件导出。</li>
<li><strong>全站去自动剧透锁（D93）、共读三态解耦（D94）与数据库迁移 0015（63 表）</strong>：全站移除自动章节剧透锁与长评强制折遮框，共读新章默认直接显示他人批注并提供按书记忆（切章不重置）的「隐藏批注 / 显示批注」手动开关；共读书目严分版权下架（联网即清本机正文仅留脱锚笔记）、普通软删（老成员照读）与已结营开放补报名；服务端落地迁移 <code>0015</code>（53 → 63 表）、换章修订联动、同昵称读者独立筛选、有界变更清理与 63 表加密灾备修复。</li>
<li><strong>跨模块融合与个人云盘 BYOS 同步</strong>：原生 <code>PowlShawCommunity/2</code> 限制型副容器配 100% 实色 58px 融合顶栏、两阶段合订卷离线入架、展厅随笔离线可编辑重试队列、空房间按修订精确恢复引文及共读时长/进度双向同步；个人书架支持本地 <code>.json/.md/.zip</code> 备份、可选 Google Drive / OneDrive <code>.ndjson</code> 增量同步与「两版都保留」安全冲突合并，并升级 <code>fflate</code> 至 <code>0.8.4</code>。</li>
</ul>
<h3>v0.2.12（2026-12-23）</h3>
<ul>
<li><strong>扉页双入口重构（K1-C）</strong>：主入口更名为「Fly Me To The Dawn」，次入口由「空房间」改为「共读室」（直达 <code>/reading</code>），精密对齐中英字体高度与字重（Newsreader 480 / 16px × 思源宋体 600 / 16px），修复菱标垂直居中并新增悬停/聚焦时文字与菱标同步变红效果。</li>
<li><strong>纯黑深色模式全面修复（DK2）与日间对比度微调（L1）</strong>：大幅改善纯黑底色下的模块辨识度——拉升纸面/面板/悬停层次、中性化边框、修复弹窗遮罩泛白、增强暗色阴影与浮层外轮廓、补齐阅读器纯黑纸边线与评议丝线/共读矩阵/批注虚线/暗色黑幕/全局占位字对比度；同步更新离线壳（<code>sw.js v5</code>）与移动端原生底色（1,118 项对比度校验 0 违规）。日间浅色模式仅微微拉高纯白书页与页底对比。</li>
<li><strong>管理后台崩溃与全仓隐患修复</strong>：根治 <code>/desk/admin</code> 与 <code>/search</code> 的 Turso SQL <code>ORDER BY</code> 解析错误及登录限流参数错配（新增严格 SQL 回归守卫）；同步修复后台归属笔名串号、禁止自动分配独立笔名、策展台表格导入校对、代收稿畸形 JSON、邀请码日期溢出、切书竞态、文案保存失败回滚与共读时长时钟偏移阻断翻章等问题。</li>
<li><strong>首页「最近评论」齐边对齐与展厅同款悬浮（RC1）</strong>：左右板块题头锁定同高实现上沿像素级齐平，摘录改用正文宋体，悬停对齐展厅 2px 竖脊与篇名左起朱砂扫线效果（兼容减弱动效设置）。</li>
<li><strong>错误文案更新、公告双区重构（BL1）与极简公告后台</strong>：错误页文案更新为「此门不能从这一侧打开」/「当前入口未加载，请重试或返回首页。」；独立 <code>/bulletins</code> 页常驻「站务公告」与「更新日志」双区（置顶事务同阶高亮、按北京时间年份分组）；公告后台精简为双栏发布台，支持 2 字段快速发布、防并发覆盖一键置顶、加粗/列表/链接实时渲染与预览、定时选项折叠及更新日志独立收纳。</li>
</ul>
<h3>v0.2.11（2026-12-23）</h3>
<ul>
<li><strong>Turso 数据库读/写行深度治理</strong>：文学时钟接入小时级目录缓存并暂停后台页签轮询；修复全仓 4 处 <code>json_each</code> 连接顺序、策展台活动票数相关子查询、作者主页评议双扫与随机推荐全表扫描；搜索联想调优为 380ms / ≥2 字防抖（按回车仍完整支持单字检索）；新增迁移 0014 精准部分索引并将共读进度同步合批，大幅降低日常数据库消耗。</li>
<li><strong>共读进度表新增阅读时长统计</strong>：仅计入阅读室前台活跃停留时长并多页签去重，搭车合批同步零额外查询；进度矩阵新增独立等宽「阅读时长」列与顶栏「我的阅读」胶囊，严守已报名成员私有可见边界。</li>
<li><strong>全站宣纸微光板面（S3-A）与夜间温润墨砚（N1）</strong>：保留四套高明度轻盈页底，将卡片柔化为同温宣白/素瓷/玉白并配顶部微光与两段轻纸影；夜间四套墨砚去浊提纯并同步至离线壳与移动端原生启动底色（840 项对比度校验 0 违规）。</li>
<li><strong>首页「最近评论」配色与移动端齐边优化</strong>：移除冷靛青色块，改为与左侧目录同亮同温的纸页卡片与清晰的静/动朱砂对比；移动端移除粗左竖边，与上方板块严格齐边并默认展示 3 条可展开。</li>
<li><strong>公告板块重构与独立全部公告页</strong>：首页置顶公告（更新日志与置顶站务公告享同阶视觉层级）采用素纸单行齐整首卡与版本时间轴清晰差分；新增独立 <code>/bulletins</code> 居中单栏全部公告页（首页与页脚双入口，全部文案支持后台文案管理台编辑）。</li>
<li><strong>时光机「穿越未来」展开修复</strong>：修复旧站右上角「时间机器」绝对定位宽度塌陷，恢复悬停/轻触原位向左平滑浮展「· 穿越未来 →」（零抖动）。</li>
</ul>
<h3>v0.2.10（2026-12-22）</h3>
<ul>
<li><strong>书摘分享实时预览</strong>：重构绘制管线，切换版式与排版选项当帧同步重绘样图，手机端固定预览区便于边调边看，并在字体开关旁标示当前生效阅读字体。</li>
<li><strong>Android 复制图片与选文浮条重构</strong>：Android 10+ 改用单槽 MediaStore 公共图片 URI（自动替换旧槽位不占相册）配合显式包授权与 FileProvider 降级，解决 QQ / 微信确认发送剪贴板图片失效问题；选文浮条重构为底部双层纤窄刊笺条，单行等分不折行。</li>
<li><strong>时光机展开与安全区修复</strong>：/past 右上角「时间机器」锁定占位原位向左浮展（零抖动），补齐顶部状态栏安全区。</li>
<li><strong>首页「最近评论」板块</strong>：桌面端倒悬塔尖下方右侧吸顶呈现靛青眉批卡片，移动端置于「近期新作」与「历年破晓」之间，聚合公开作品评论、展厅回复与评议附言（严格隔离 D85 评议临时别名、黑幕剧透与非公开内容）。</li>
<li><strong>全面移除盲审规则并精简热路径</strong>：移除全仓已无存量数据的盲审封存、未揭面拦截、利益冲突锁定、SHA-256 邻篇乱序、双步揭面与匿名评论入口，保留 draft / pending_review / members_only、永久地址、已认领笔名保护、共读防剧透锁、黑幕剧透与评议隐私隔离。</li>
<li><strong>统一置顶更新日志</strong>：后续每次版本发版均在本条置顶公告中持续修订记录。</li>
</ul>
<h3>v0.2.9（2026-12-22）</h3>
<ul>
<li>顶栏「共读」下拉与目录抽屉实时展示当期共读中/招募中书目直达阅读页。</li>
<li>全站阅读字体切换（6 款开源按需分片 + 系统黑/宋体）与纯本地 IndexedDB 字体导入（零上传）。</li>
<li>书摘图重构为素纸刊页、朱砂批笺、墨砚夜读、青瓷清笺 4 套横排版式，新增避头尾推落、跟随阅读字体与首行缩进两字开关。</li>
<li>合入 PR #1 Android WebView 崩溃恢复、离线阅读器净化与外观双向同步，并瘦身 Vercel 函数包。</li>
</ul>
<h3>v0.2.8（2026-12-22）</h3>
<ul>
<li>目录抽屉折叠实验室子项；阅读顶栏三档响应式去重并外置独立隐藏钮（^ / v）。</li>
<li>重构跨段/诗歌/注音选区提取，书摘上限放宽至共读 900 字 / 作品与文章 1500 字，覆盖全站多阅读面并新增双端原生剪贴板插件。</li>
</ul>
<h3>v0.2.7（2026-12-21）</h3>
<ul>
<li>展厅重构（迁移 0013）：FOLIOS 专管个人合集并落地三阶摘要，THREADS 合并统一「清单」，支持全板块原位一键置顶。</li>
<li>提问箱拆分账号昵称与公开笔名双选择器、两级联动问作品与一键问整场活动创作谈；共读室升级双轨进度记忆。</li>
</ul>
<h3>v0.2.6（2026-12-20）</h3>
<ul>
<li>安装包下载接入 R2 指纹镜像 307 直连保留真实 Content-Length 与断点续传；Android 端交接系统完整浏览器下载根治 Custom Tab 卡死。</li>
</ul>
<h3>v0.2.5（2026-12-20）</h3>
<ul>
<li>国内直连与弱网专项优化（同源下载、/api/ping、SW v4）；完成迁移 0012 热路径索引与数据库深度治理、全站检索重构、提问箱选人及跨账号离线隔离。</li>
</ul>`;

function sanitize(html: string): string {
  return sanitizeHtml(html, SANITIZE_OPTIONS).trim();
}

async function main() {
  const apply = process.argv.includes("--apply");
  const dryRun = process.argv.includes("--dry-run") || !apply;
  const url = process.env["TURSO_DATABASE_URL"] || process.env["DATABASE_URL"];
  const authToken = process.env["TURSO_AUTH_TOKEN"] || process.env["DATABASE_AUTH_TOKEN"];
  if (!url) {
    throw new Error("Missing TURSO_DATABASE_URL / DATABASE_URL");
  }
  const client = createLibsqlClient(authToken ? { url, authToken } : { url });
  const bodyHtml = sanitize(`<p>${SUMMARY_MD}</p>`);
  const detailHtml = sanitize(DETAIL_HTML);
  const publishedAt = new Date().toISOString();

  const adminRes = await client.execute({
    sql: "SELECT id FROM users WHERE role = 'admin' AND status = 'active' AND is_active = 1 ORDER BY created_at ASC LIMIT 1",
    args: [],
  });
  const adminId = adminRes.rows[0]?.["id"];
  if (typeof adminId !== "string" || !adminId) {
    throw new Error("No active admin user found to attribute changelog bulletin");
  }

  const existing = await client.execute({
    sql: "SELECT id, is_pinned, published_at, body_md FROM bulletins WHERE id = ? LIMIT 1",
    args: [CHANGELOG_BULLETIN_ID],
  });

  if (dryRun) {
    console.log(
      JSON.stringify(
        {
          mode: "dry-run",
          id: CHANGELOG_BULLETIN_ID,
          exists: existing.rows.length > 0,
          adminId,
          bodyHtmlLength: bodyHtml.length,
          detailHtmlLength: detailHtml.length,
          publishedAt,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (existing.rows.length > 0) {
    await client.execute({
      sql: `UPDATE bulletins
               SET body_md = ?, body_html = ?, detail_markdown = ?, detail_html = ?,
                   author_user_id = ?, is_pinned = 1, published_at = ?
             WHERE id = ?`,
      args: [
        SUMMARY_MD,
        bodyHtml,
        DETAIL_HTML,
        detailHtml,
        adminId,
        publishedAt,
        CHANGELOG_BULLETIN_ID,
      ],
    });
  } else {
    await client.execute({
      sql: `INSERT INTO bulletins
              (id, body_md, body_html, detail_markdown, detail_html, author_user_id,
               is_pinned, published_at, created_at)
            VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      args: [
        CHANGELOG_BULLETIN_ID,
        SUMMARY_MD,
        bodyHtml,
        DETAIL_HTML,
        detailHtml,
        adminId,
        publishedAt,
        publishedAt,
      ],
    });
  }

  const after = await client.execute({
    sql: "SELECT id, is_pinned, published_at, body_md FROM bulletins ORDER BY is_pinned DESC, published_at DESC LIMIT 8",
    args: [],
  });
  console.log(
    JSON.stringify(
      { mode: "applied", totalTopBulletins: after.rows.length, rows: after.rows },
      null,
      2,
    ),
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

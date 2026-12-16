# 墨匣 XNote

**本地优先、无登录、零构建的 Markdown 编辑器**：浏览器里是 PWA，装进 **XShell** 后是能读写本地目录、
无边框、离线秒开的 Windows 桌面应用——同一份静态代码。

> 在线地址：**https://markdown-editor.xiaochengxu.dev/**（已上线；push 到 `main` 由
> [webhook.xiaochengxu.dev](https://webhook.xiaochengxu.dev/) 自动发布，流程见 [docs/发布与运维.md](docs/发布与运维.md)）
> （`markdown.xiaochengxu.dev` 301 到正式入口；旧域 `markdown.xiaozhai.dev` 已下线）
>
> 实现状态：**已上线**（2026-12-01 首次发布，2026-12-02 起发布到香港静态前端；每次 push 自动换 build，
> 当前版本看 <https://markdown-editor.xiaochengxu.dev/build.json>）。发布门禁是 `npm test`（语法 + 静态站门禁），
> 运营验收以 [docs/验收清单.md](docs/验收清单.md) 为准，真壳实测见 [docs/验收记录.md](docs/验收记录.md) §10。

- 设计真源：[docs/产品与架构.md](docs/产品与架构.md)（实现偏离必须回写它的「实现偏差登记」）
- 壳接入细节：[docs/XShell接入.md](docs/XShell接入.md)
- 发布与运维：[docs/发布与运维.md](docs/发布与运维.md)
- 用户故事与覆盖矩阵：[docs/用户故事.md](docs/用户故事.md)
- 验收：[docs/验收清单.md](docs/验收清单.md)
- 参考与取舍：[docs/参考与取舍.md](docs/参考与取舍.md)
- 性能与云同步评估：[docs/性能与云同步评估.md](docs/性能与云同步评估.md)（实测基线 / 首屏解耦 / 换版不丢字 / Vue 取舍 / 云同步方案）

---

## 功能

| 分类 | 内容 |
|---|---|
| 编辑 | 即时渲染（IR，默认）/ 分屏源码 / 纯预览三档；CommonMark + GFM；表格、任务列表、脚注；代码高亮 + 复制按钮；KaTeX；Mermaid |
| 文档库 | 新建/重命名/删除（10 秒撤销）/复制/置顶；标题 + 摘要搜索；自动保存（输入停止 800ms，失焦/切后台/关页面前强制落盘）；标题从首个 `# 标题` 派生 |
| 导入导出 | 导入文件夹（递归 `.md`，只读复制进库）；导出 `.md` / 独立 `.html` / 打印为 PDF；复制 Markdown/HTML |
| 辅助 | 查找替换、大纲、字数/字符/行/阅读时长、命令面板（`Ctrl+K`）、拖拽 `.md` 进窗口 |
| 外观 | XUI 四轴：明暗 × 6 皮肤 × 3 密度 × 3 动效；编辑器字号/行宽/字体/打字机模式 |
| PWA | 可安装、断网可写、离线打开深链、发布后 build-id 自动换版 |
| 宿主 | XShell 能力探测与降级、私有目录持久化、外部文件夹只读导入、无边框标题栏、系统通知、`host-check.html` 自检 |
| 云同步（可选） | 远端二选一：自建 **WebDAV** / **腾讯云 COS**；手动同步 + 保存后自动同步（30s 节流）；两端都改同一篇时**保留你的版本**、另一版存成「（冲突 …）」文档（文档库与设置里都能看到、可一键打开）；删除以墓碑传播；可选**端到端加密**（远端只存密文） |
| 图片 | 配了 COS 就把粘贴/拖入的图片传到自己桶里并写外链（3MB 图不会再让 `.md` 变成 4MB base64）；没配则退回内嵌，行为不变 |

快捷键（部分）：`Ctrl+S` 保存 · `Ctrl+N` 新建 · `Ctrl+K` 命令面板 · `Ctrl+F`/`Ctrl+H` 查找/替换 ·
`Ctrl+Shift+E` 导出 · `Ctrl+Shift+O` 大纲 · `Ctrl+\` 侧栏 · `Ctrl+Shift+L` 明暗。

---

## 界面

| 暗色（默认） | 亮色 |
|---|---|
| ![暗色编辑器](docs/screenshots/editor-dark.png) | ![亮色编辑器](docs/screenshots/editor-light.png) |

![公式、Mermaid 与表格在同一篇文档里](docs/screenshots/editor-rich.png)

| 真 XShell（无边框窗口 + 私有目录） | 能力自检 |
|---|---|
| ![真壳](docs/screenshots/xshell-real.png) | ![host-check](docs/screenshots/host-check.png) |

> 真壳截图是 XShell 0.2.0 release 安装线上地址后的实际窗口：标题栏 `XShell · 无边框`、状态栏
> `XShell 0.2.0 · 桥 0.2`、文档落在 `apps/<app_id>/data/docs/<id>.md`，关窗重开内容仍在。
> 模拟壳截图见 [docs/验收记录.md](docs/验收记录.md) §5。

> 截图都是本机实测（Chrome 158 / headless，见 [docs/验收记录.md](docs/验收记录.md)）。模拟壳是 `?mock=xshell&perms=all`
> 的浏览器降级环境，用来在没有 Windows 壳的机器上验证同一条代码路径。

---

## 三种运行形态（同一份代码）

| 形态 | 判定 | 存储 | 文件能力 | 窗口 |
|---|---|---|---|---|
| 浏览器 / PWA | 无 `window.__XSHELL__`，http(s) | IndexedDB | File System Access / `input webkitdirectory` / 下载导出 | 标签页或独立 PWA 窗口 |
| XShell 宿主 | 有 `window.__XSHELL__` | 壳的 `fs.own`（`apps/<app_id>/data`） | `fs.dir.pick` 只读导入外部目录；写入只在私有目录 | 无边框（`window.frameless` 获批后） |
| 本地文件 | `file://` | IndexedDB（不可用时 localStorage） | 无 File System Access，仅下载；PWA / SW 不可用 | 标签页 |

UI 完全一致，只在「状态栏 · 存储」与导入/导出的可用性上降级，并且**失败要响**：
给出 code 与替代路径，不假装成功。

---

## 快速开始

需要 **Node 18+**（只为本地静态服务与门禁；应用本身零依赖、零构建）。

```powershell
node tools/serve.mjs            # http://127.0.0.1:8790/
node tools/serve.mjs 8800       # 换端口
node tools/serve.mjs 8790 .     # 换根目录
```

打开 <http://127.0.0.1:8790/>。本地服务与线上同口径：全部 `no-cache`、`.webmanifest` 用
`application/manifest+json`；Service Worker 只在 localhost / https 下可用，`file://` 打开会走
localStorage 兜底（预期降级）。

提交前自己先跑门禁（与 CI、与发布流水线是同一条命令）：

```powershell
npm test        # = node scripts/check.mjs && node scripts/verify.mjs
```

| 命令 | 作用 |
|---|---|
| `npm run serve` | 本地静态服务（`tools/serve.mjs`） |
| `npm run check` | `node --check` 语法门禁（`web/js/**`、`web/sw.js`、`tools/serve.mjs`、`scripts/*.mjs`） |
| `npm run verify` | 静态站门禁（必需文件 / manifest / 图标像素 / SW 预缓存 / 无外链 / 无登录痕迹 / 相对资源） |
| `npm test` | 上面两条串联 |
| `npm run test:store` | XShell 配置落盘单测（零依赖）：`settings.json` 迁移、`config.json` / `secrets.json` 拆分与未知字段保留 |
| `npm run test:sync` | 同步引擎 + 传输层测试（零依赖、离线：自带 mock WebDAV） |
| `npm run test:e2e` | 浏览器端到端验收（42 条断言，含冲突副本、同步状态面板、离线首访样式；需本机 Chrome + `npm i --no-save puppeteer-core`） |
| `npm run test:stories` | 用户故事端到端验收（可选；需本地 serve + `npm i --no-save puppeteer-core`，见 [docs/用户故事.md](docs/用户故事.md) §7） |
| `npm run vendor:sync` | 从参考仓库同步 XUI / Vditor 到 `web/vendor/`（Windows PowerShell 5.1+ / PowerShell 7 均可） |
| `npm run icons` | 由 `web/icons/icon.svg` 生成全部栅格图标（System.Drawing，脚本兼容 5.1 与 7） |

> 两个 PowerShell 脚本刻意只用 Windows 自带的 5.1 语法：发布/开发机不装 PowerShell 7 也能跑。

`node scripts/inject-build-id.mjs --dry-run` 可以预演发布时的 build-id 注入（只打印，不写盘）；
真实注入由发布流水线执行。

---

## 装进 XShell

1. 起本地服务或用线上地址；XShell 托盘 → 面板 → **安装应用** → 填 `http://127.0.0.1:8790/`
   （壳会请求页面并自动发现 `<link rel="manifest">`）。
2. 审批页会列 5 项权限：

   | 权限 | 用途 | 不批的后果 |
   |---|---|---|
   | `fs.dir.external` | 选本地文件夹，只读导入 `.md` | 导入只能用浏览器文件选择器；编辑保存不受影响 |
   | `window.frameless` | 无边框 + 自绘标题栏（拖动/最小化/最大化/关闭） | 保留系统标题栏 |
   | `clipboard` | 复制 Markdown / HTML | 退回 `navigator.clipboard`，失败时提示手动复制 |
   | `notify` | 导入/导出完成通知 | 只有应用内 Toast |
   | `net.fetch` | 壳内代发 WebDAV/COS 同步请求（主机仍需另行批准） | 远端同步留在旧 `secrets.json` + 页面 `fetch` 路径 |

3. 打开应用 → 左侧活动栏「能力自检」进 `host-check.html`，逐项确认壳版本、能力清单、私有目录读写。
4. 验证持久化：写一段 → 状态栏「已保存」→ **关闭窗口** → 重开，内容仍在；
   退出整个壳再启动，内容仍在（数据在壳的 Data Root，不在 WebView2 缓存）。

**不申请的权限**：`win.overlay`（编辑器不需要透明置顶浮层）、`hotkey.global`（全局快捷键会抢别的应用的按键）、
`fs.dir.request`（只需要用户亲自选一个已有目录，不需要壳创建共享目录）。`fs.own` 是基线权限，
免声明、安装即得——文档持久化只依赖它。

没有壳也能自检：`http://127.0.0.1:8790/host-check.html?mock=xshell`（可加 `&perms=all`）会装一个
与壳同形状的模拟 `window.__XSHELL__`，数据落 localStorage，用于开发与截图。细节见
[docs/XShell接入.md](docs/XShell接入.md) §5。

---

## 目录结构

```text
web/                        站点本体（线上就是它，原样 rsync）
  index.html               编辑主界面
  host-check.html          XShell 能力自检
  offline.html             离线兜底页
  manifest.webmanifest     PWA 清单 + x_shell 权限声明
  sw.js                    Service Worker（应用壳预缓存 + 导航/静态资源策略）
  css/                     app.css / editor.css（Vditor 外观覆盖）/ print.css
  js/                      host.js（宿主适配）· shell-mock.js（模拟壳）· store.js（三适配存储）
                           remote.js（WebDAV/COS 传输 + v5 签名 + 加密）· sync.js（同步引擎）
                           editor.js · library.js · app.js · pwa.js · host-check.js
  icons/                   icon.svg（唯一视觉源）+ 生成的 192/512/maskable/apple-touch/favicon
  vendor/                  xui/（XUI 设计系统）· vditor/（编辑器内核），均为本地 vendored
docs/                      产品与架构 · XShell 接入 · 发布与运维 · 验收清单 · 参考与取舍
deploy/
  xiaozhai/90-markdown-editor.conf   nginx vhost（唯一真源）
  xiaozhai/brotli.conf               容器编了 ngx_brotli 时由流水线插进 vhost 的片段
  webhook/markdown-editor.sh         发布流水线（安装到 webhook 仓库 projects/）
  webhook/README.md                  注册/安装/回滚步骤
scripts/                   check.mjs · verify.mjs · inject-build-id.mjs（零依赖 Node）
tools/                     serve.mjs（本地服务）· mock-webdav.mjs（测试用 WebDAV）·
                           test-sync.mjs / test-remote.mjs / e2e-sync.mjs（本轮新增测试）·
                           cos-probe.mjs（真机 COS 签名探针，只打印状态码）·
                           sync-vendor.ps1 · gen-icons.ps1
.github/workflows/ci.yml   静态门禁（node 20，跑 npm test）
```

---

## 技术选型

| 层 | 选型 | 理由 |
|---|---|---|
| 应用形态 | 零构建静态多页（原生 ES2019，经典脚本） | 与组织其它站点一致；`file://` 可开；发布 = rsync；壳直接装线上地址 |
| UI | **XUI**（`web/vendor/xui/`） | 四轴外观、组件（Toast/Dialog/CommandPalette/VirtualList）、令牌纪律；本地 vendored 保证离线 |
| 编辑器内核 | **Vditor 3.11.x**（`web/vendor/vditor/`） | 唯一成熟的免构建 IR 内核：GFM、表格、KaTeX、Mermaid、代码高亮齐全 |
| Markdown 解析 | Vditor 内置 Lute | 与编辑器同源，避免双解析器渲染不一致 |
| 存储 | 壳 `fs.own` / IndexedDB / localStorage 三适配 | 三种形态都能工作；壳里正文就是普通 `.md` 文件 |
| 同步（可选） | WebDAV / COS + 三方比对（本地指纹 / 上次同步指纹 / 远端） | 不需要服务端与账号；冲突用「保留你的 + 另存冲突副本」，不做 CRDT 那套半成品合并 |
| 同步加密（可选） | WebCrypto AES-GCM + PBKDF2 | 密钥只在本机；远端只存密文，口令我方不可恢复 |
| 图片外链（可选） | COS 预签名 PUT（浏览器直接签） | 零后端；默认关闭，不配就退回 base64 内嵌 |
| 图标 | 一个 SVG 视觉源 + 脚本生成栅格 | 二进制不进手改流程 |
| 发布 | GitHub push → webhook.xiaochengxu.dev → mf01 rsync + nginx | 复用组织既有 CI/CD，不为一个静态站引入新基础设施 |

**为什么不用 muya（MarkText 的编辑器内核）**：muya 0.2 只提供 ESM 源码，要跑起来必须引入打包器
（Next/Vite），于是发布不再是 rsync，也不再能在 `file://` 打开自检页。本项目要的是「push → rsync → nginx」
和「克隆下来就能开」，所以选免构建内核；产品模型（文档库、本地优先、PWA、build-id）继续向 MarkText 看齐。

---

## 数据与隐私

- **无登录、无账号、无云端**：没有服务端数据库，没有遥测，没有第三方脚本，`web/` 里不允许出现外链
  （发布门禁会扫）。
- **本地优先**：文档默认只存在你自己的设备上——浏览器里是 IndexedDB，XShell 里是
  `<DataRoot>/apps/<app_id>/data/`：

  ```text
  data/
  ├── library.json      文档索引（标题/时间/置顶/字数，不含正文）
  ├── config.json       XShell 固定配置：theme + app（editor/ui/非敏感 remote）
  ├── secrets.json      页面级敏感字段（旧壳回退：WebDAV 口令、COS SecretId/SecretKey、加密口令）
  ├── docs/<id>.md      正文：纯 Markdown，别的编辑器也能直接打开
  └── exports/          导出兜底（WebView2 拦截下载时内容不丢）
  ```

- **可迁移**：导出 `.md`，或整目录复制 `docs/`；损坏时能用 `docs/*.md` 重建索引。
- **配置分开落盘**：XShell 模式下非敏感设置与主题在 `config.json`（壳只备份这一份）；新壳（bridge 0.7）把 WebDAV/COS/加密口令存入 XShell 凭据管理，页面只保留 credential id 与 shell 标记，`secrets.json` 仅在旧壳回退时保留敏感字段（壳不读、不备份、不同步、不注入）。旧的 `settings.json` 首次启动时一次性迁移，原文件归档为 `settings.migrated.json` 后移除；浏览器模式仍是原来的 IndexedDB / localStorage。
- **远端是纯可选、默认零外发**：不配置「远端与同步」时，页面不会发出任何跨域请求；配置后也只在「测试连接 / 立即同步 / 开了自动同步且刚保存过」时才联网。远端地址与敏感字段只存本机（新壳里进壳凭据管理；可关闭保存，关掉后仅本次会话内存里有效），**不会进导出文件、索引、日志或错误信息**。
- **端到端加密可选**：开启后远端只存密文，口令丢了远端内容无法恢复——这句提示在配置页里也有。
- **写库顺序**：先写正文再写索引——索引坏了可以重建，正文丢了没法重建。
- **删除是显式的**：删除有 10 秒撤销；XShell 卸载会删私有目录，壳会明确提示。

---

## 发布链路

```text
git push origin main
  → GitHub webhook（https://webhook.xiaochengxu.dev/hooks/github，HMAC）
  → mf01 worker 认领 → projects/markdown-editor.sh
      同步仓库 → 门禁（node scripts/check.mjs && node scripts/verify.mjs）
      → 合并同源 CSS（9 份 → bundle/）并注入 build-id（页面 meta / sw.js VERSION / 资源 ?v=）
      → 预压缩文本资源（lib/precompress.py，产出 .gz + .br）
      → rsync 到香港 /srv/sites/xiaochengxu/markdown-editor/releases/<build-id>
      → 切 current 软链 → 线上 curl 自校验（抖动自动重试）
```

- 缓存口径：`build.json` 是 `no-store`，`sw.js` 是 `no-cache` + `Service-Worker-Allowed: /`；
  页面引用在发布时补 `?v=<build-id>`（一年 `immutable`），HTML 走 `stale-while-revalidate`，
  漏加版本号的同源资源有 7 天兜底缓存。
- 压缩口径：发布时预压缩 + 前端 `br`/`gzip` 直出（省掉每请求的实时压缩）；当前两种编码都已上线。
- 发布门禁与本地 `npm test` 是同一条命令；门禁不过就不发布，线上保持上一次成功版本。
- 回滚 = 把 `current` 软链指回上一个 release，或用上一个 commit 重发一次。
- 注册、密钥、回滚、排障：[deploy/webhook/README.md](deploy/webhook/README.md) 与
  [docs/发布与运维.md](docs/发布与运维.md)。

---

## 已知边界

- **已上线，也没有 CDN**：版本切换靠 `build-id`（页面、SW、build.json 三处同源），不靠文件名哈希；
  站点托管在香港静态前端（`xiaochengxu-static` 容器，TLS 1.3 + HTTP/2 + HSTS；入口回 `Alt-Svc: h3`
  广告 HTTP/3，细节由前端维护，没有边缘缓存）。协议细节见 [docs/发布与运维.md](docs/发布与运维.md) §11。
- **换域 = 换 origin**：浏览器按 origin 隔离 IndexedDB / SW / localStorage。旧域 `markdown.xiaozhai.dev`
  **已下线**，`markdown.xiaochengxu.dev` 301 到正式入口 `markdown-editor.xiaochengxu.dev`；
  域名换了不会带走本地库，搬家用「导出 → 导入」或给两边配同一个远端同步；XShell 里的应用同样按 origin 归属。
- **无账号/云同步**：v1 不做账号体系；跨设备靠**可选的远端同步**（WebDAV / COS，自己配自己的桶或服务）。
  同步语义是「同一篇只保留一个版本」：两端都改同一篇时，你的版本保留，另一版另存成「（冲突 …）」文档——不做逐行合并。
- **远端在浏览器里需要能跨域**：同步/图床是站点页面直接发请求，所以 WebDAV 端点必须回 `Access-Control-Allow-*`（自建 Nextcloud 可配、坚果云等多数公开 WebDAV 不行）；COS 需要配桶 CORS。新壳（bridge 0.7）可以走 `credential.request` 由壳代发 PUT/DELETE 与二进制，不再受页面 CORS 限制；主机需在壳里单独批准，首次同步/测试连接时会弹确认框。
- **无协作**：同一浏览器多标签用 `BroadcastChannel` 提示并发，最后写入为准；不做合并。
- **离线取决于 SW**：壳不落地资源；清掉 WebView2 分区或换设备后需要联网重新预缓存。
- **大文件**：`fs.read` 上限 32MB，超过走 `fs.readRange` 分段；仍失败会明确提示，而不是截断。
- **图片**：配了 COS 走外链（单张上限 20MB）；没配则内嵌 base64（单张上限 3MB）。删正文不会删桶里的图，建议给图床前缀配生命周期规则。
- **PDF**：走系统打印「另存为 PDF」，不引入 PDF 库。
- **移动端**：只保证窄屏可用（<900px 折叠侧栏），不提供移动端专属布局。
- **vendor 不参与语法门禁**：`web/vendor/` 是上游原样代码，升级走 `npm run vendor:sync`。
- **无手工发布脚本**：webhook 不可用时可在 mf01 上手工跑 `deploy_hk_static web markdown-editor <build-id>`
  （webhook 仓库 `projects/lib/deploy-hk.sh`），或把产物 rsync 进新 release 再切 `current`；
  手工发布后仍要按自校验口径验一遍。

---

## 许可

MIT，见 [LICENSE](LICENSE)。XUI / Vditor 的许可见各自 vendor 目录下的 `LICENSE`。

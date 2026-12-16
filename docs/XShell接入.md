# XShell 接入

本文说明「墨匣 XNote」如何作为应用装进 **XShell v0.2+**（Windows 宿主：Rust + WebView2），
以及在没有壳时（浏览器 / PWA / file://）每一处能力如何降级。

- 基础契约以 `D:\xiaochengxu-dev\xshell\docs\xshell-v0.2-能力契约.md` 为准；页面密钥/网络代发使用
  bridge 0.7 的可选能力（旧壳自动回退，见 §2）；
  本文只写**本应用用到的部分**与自己的口径。
- 应用侧的桥接层是 `web/js/host.js`（全局单例 `window.XMarkHost`），模拟壳是 `web/js/shell-mock.js`。
- 设计取舍见 `docs/产品与架构.md` §7；验收步骤见 `docs/验收清单.md` 的「XShell」一节。

---

## 1. manifest 契约

`web/manifest.webmanifest` 同时是 PWA 清单和 XShell 的应用描述：壳只在安装时读同一份文件，
不认第二个打包格式。

```json
{
  "id": "./",
  "start_url": "./",
  "scope": "./",
  "x_shell": {
    "min_shell_version": "0.2",
    "permissions": ["fs.dir.external", "window.frameless", "clipboard", "notify", "net.fetch"]
  }
}
```

| 字段 | 值 | 为什么 |
|---|---|---|
| `start_url` / `scope` / `id` | `./` 相对路径 | 既能装在站点根，也能装进任意子路径；壳会校验 start_url 与 manifest 同源 |
| `min_shell_version` | `"0.2"` | 用到 v0.2 的 `fs.dir.pick` / `fs.readRange` / `win.chrome`；v0.1 壳应在安装前拒绝，而不是装完再逐项报错 |
| `permissions` | 5 项（见 §2） | 声明是**权限上限**，用户批准后才进授权表；未声明的能力即使壳支持也调不到 |
| `display` | `standalone` + `display_override` | 独立窗口；壳里同样生效 |
| `theme_color` / `background_color` | `#0B0C0E` | 与 XUI 暗色底一致，启动不白闪 |

**权限是硬上限**：`permissions` 列表之外的能力一律 `EPERM`。改这个列表 = 新版本，
已安装用户需要走「检查更新 → 重新审批」，不能静默扩权。

### 1.1 申请这 5 项的理由

| 权限 | 用途 | 不批会怎样 |
|---|---|---|
| `fs.dir.external` | 选择本地文件夹，**只读**导入 `.md`（`fs.dir.pick` 的外部 grant） | 导入按钮只剩浏览器 File 选择器；编辑与保存不受影响（私有目录是基线权限） |
| `window.frameless` | 去掉系统标题栏，用应用内 32px 标题栏（拖动/最小化/最大化/关闭走 `win.chrome`） | 保留系统标题栏；页面隐藏窗口按钮，其余功能不变 |
| `clipboard` | 复制 Markdown / HTML（浏览器 `navigator.clipboard` 在 WebView2 里不可靠） | 退回 `navigator.clipboard`，失败时提示手动选中复制 |
| `notify` | 导入完成 / 导出完成 / 长任务结束的系统通知 | 只剩应用内 Toast；后台窗口时收不到提醒 |
| `net.fetch` | 壳内代发 WebDAV/COS 同步请求（`credential.request` 能力映射到该权限；主机需另行批准） | 远端同步留给旧 `secrets.json` + 页面 `fetch` 路径；不迁移远端密钥到壳 |

### 1.2 明确不申请的能力

| 不申请 | 原因 |
|---|---|
| `fs.own` | **基线权限**，免声明、安装即得；文档持久化只依赖它，声明了反而让人以为可以拒绝 |
| `win.overlay` | 编辑器的所有界面都在主窗口内；浮层（透明置顶穿透）对写作工具是干扰，还要额外的逃生舱设计 |
| `hotkey.global` | 全局快捷键会抢别的应用的按键；写作工具的快捷键只在窗口内生效更符合预期 |
| `fs.dir.request` | 那是「壳创建共享目录」的申请模型；本应用只需要用户亲自选一个已有目录（`fs.dir.pick`） |
| `win.create` / `media.*` / `ev.publish` | 单窗口 Markdown 编辑器用不到多窗口与媒体流；不申请就少一份审计面 |
| `net.proxy` / `sys.*` | 壳的占位权限，未实现；也不符合「本地优先、无远端」的定位 |

---

## 2. 能力 → 用途 → 权限 → 降级

能力判定**只看 `sys.info.caps`**（`caps.some(c => c.name === X)`），不比较版本号。
`host.js` 暴露 `has(name)` / `hasPerm(name)` / `capabilities()`，UI 用它们决定按钮的可用性。

| 能力 | 用途 | 所需权限 | 缺失 / 失败时的行为 |
|---|---|---|---|
| `sys.info` | 判定宿主、壳版本、桥版本、已批权限、私有目录 grant、`window.__XSHELL__.chrome` | 会话内（基线） | 视为浏览器；存储走 IndexedDB，状态栏标「浏览器」 |
| `fs.dirs` | 找到 `source === "own"` 的 grant（`apps/<app_id>/data`） | 基线 `fs.own` | 视为壳异常：**降级 IndexedDB 并在状态栏标明**，不静默丢数据 |
| `fs.list` | 列文档目录、扫描 `docs/` 重建索引、列出 `exports/` | `fs.own` | 库初始化失败：显示错误码 + 重试，不进入「空库」假象 |
| `fs.read` | 读 `library.json` / `docs/<id>.md` / `config.json` / `secrets.json`（≤32MB/次） | `fs.own` | 单篇读失败：该文档标记「读取失败」，其它文档照常 |
| `fs.write` | 写正文 → 再写 `library.json`（先正文后索引）；设置写入 `config.json` / `secrets.json` | `fs.own` | 状态栏「保存失败（重试）」+ Toast 说明 code；不阻塞继续编辑 |
| `fs.stat` | 判断文件/目录是否存在、重建索引时取大小 | `fs.own` | 不存在按「首次运行」处理；其它错误按失败上报 |
| `fs.mkdir` | 首次运行时建 `docs/`、`exports/` | `fs.own` | 建目录失败：该功能降级（例如导出只下载、不写 `exports/`），并提示 code |
| `fs.remove` | 删除文档、清理 `exports/`、撤销窗口后的补偿清理 | `fs.own` | 删除失败：文档保留 + Toast；不假装已删 |
| `fs.dir.pick` | 选一个本地文件夹，递归扫描 `.md` **只读导入** | `fs.dir.external` | 未获批 `EPERM`；浏览器下降级 File System Access / `input webkitdirectory` |
| `fs.readRange` | 超过 `fs.read` 上限的大文件分段读（4MB/次） | `fs.own` | 一律先 `read`，`ETOOLARGE` 才切 `readRange`；两者都失败则提示「文件过大」 |
| `win.chrome` | 无边框标题栏：`start_drag` / `minimize` / `toggle_maximize` / `close` / `state`（只读查最大化）（另有 `start_resize`） | `window.frameless` | 隐藏自绘窗口按钮，保留系统标题栏；`toggle_maximize` / `state` 返回 `{ ok, maximized }`，状态变化时壳推 `win.state { maximized }`（壳 0.5.7+），旧壳静默保持静态图标 |
| `credential.save/list/patch/delete`（bridge 0.7+） | 把 WebDAV/COS/端到端加密密钥存入壳的 Windows 密钥管理器；页面只保留 credential id | 会话内（基线） | 旧壳没有该能力时继续走 `secrets.json`，不丢密钥 |
| `credential.encrypt/decrypt`（bridge 0.7+） | 壳用托管口令做 PBKDF2 + AES-GCM；页面传 credential id / salt / 密文 | 会话内（基线） | 旧壳没有该能力时用 WebCrypto 派生密钥；有壳托管标记但能力缺失时同步报错，不把口令降级写回页面 |
| `credential.request`（bridge 0.7+，需 `net.fetch`） | 壳用托管密钥代发 WebDAV/COS 的 GET/PUT/DELETE；支持二进制与 S3 SigV4 | 无 `net.fetch` 或主机未批准时返回 `EPERM`/`ECONFIG`；旧壳走 `secrets.json` 与页面 `fetch` | 目标主机首次使用会弹壳的确认框；不自动跟随重定向 |
| `clipboard`（权限） | 壳放行 `navigator.clipboard` 写剪贴板 | `clipboard` | 退回 `document.execCommand("copy")`；再失败给「手动复制」提示 |
| `notify`（权限） | 系统通知（导入完成 / 导出完成） | `notify` | 只有 Toast；不申请浏览器通知权限也能用 |

### 2.1 三个必须记住的不变量

1. **页面永远拿不到绝对路径**：所有文件操作都是 `grant_id` + 相对路径；`display_path` 只用于显示，
   不允许拿来拼路径。
2. **外部目录只读**：导入 = 把内容**复制进库**，原目录一个字节都不改。壳 v0.2 不支持写外部目录，
   我们也不假装支持（不提供「另存到原目录」）。
3. **失败要响**：任何桥调用失败都归一化成 `{code, message}`，UI 显示 code；不允许「静默成功」
   或把失败吞成空结果。

---

## 3. `fs.own` 数据布局

壳为每个应用创建私有目录，grant 的 `source === "own"`：

```text
<DataRoot>/apps/<app_id>/data/          # fs.own 的授权根（grant_id）
├── library.json                         # 文档索引（DocMeta[]，不含正文）
├── config.json                          # XShell 固定配置：schemaVersion/theme/plugins/app（非敏感设置）
├── config.json.bak                      # 上一份可解析 config.json 的备份（每次覆盖前刷新）
├── secrets.json                         # 旧壳回退用；新壳的 WebDAV/COS/加密密钥在壳凭据管理
├── docs/
│   ├── d-<时间戳36><随机>.md            # 纯 Markdown 正文，可直接被别的编辑器打开
│   └── ...
└── exports/
    ├── <标题>-<时间戳>.md               # 导出兜底（WebView2 下载被拦时内容不丢）
    └── <标题>-<时间戳>.html
```

| 文件 | 内容 | 写入时机 |
|---|---|---|
| `library.json` | `{ version: 1, docs: DocMeta[], lastOpenId }`；`DocMeta` 只有 id/title/时间戳/pinned/words | 新建、重命名、删除、置顶、每次保存后（在正文之后写） |
| `docs/<id>.md` | 纯 Markdown，UTF-8，无 BOM | 输入停止 800ms 的自动保存、`Ctrl+S`、失焦、`visibilitychange`、关窗前 |
| `config.json` | `{ schemaVersion: 1, theme, plugins, app }`；`app` 放 `editor` / `ui` / 非敏感 `remote`，`theme` 对齐 XUI 四轴；未知字段原样保留 | 设置项或主题变化时 |
| `secrets.json` | 旧壳回退用页面级敏感字段：`webdav.pass`、`cos.secretId` / `cos.secretKey`、`enc.passphrase`（含未知敏感字段）；**不进 config、壳不读、不备份、不同步、不注入** | 旧壳下敏感字段变化时；新壳迁移成功后不再写这些字段 |
| `config.json.bak` | 上一次可解析的 config.json；写入前刷新，损坏时用于恢复 | 覆盖 config.json 前 |
| `settings.migrated.json` | 旧 `settings.json` 的一次性迁移归档（存在过旧文件时才会出现） | 迁移完成后 |
| `exports/<name>` | 导出副本 | 每次导出（成功后再写，失败不影响下载） |

**写库顺序：先正文，后索引。** 正文写失败时索引不变（旧内容仍在）；索引写失败时正文已落盘，
下次启动扫描 `docs/` 可以按文件名重建标题。反过来（先索引后正文）会留下「列表里有、正文是空」的坏状态。

**设置落盘（2026-12-16 起）**：

- 读盘时把 `config.json` 的 `app` 与 `secrets.json` 重新合成 `normalizeSettings` 需要的对象，UI 与
  `remote.js` 的调用方不感知拆分；`secrets.json` 缺失或损坏时按空 / 未配置处理。
- 写盘时非敏感字段进 `config.app`，敏感字段进 `secrets.json`。写入只覆盖自己认识的字段，**保留未知字段**
  （顶层、`app`、`theme`、`remote`、`secrets` 都不整份重写）；如果 `config` 里意外出现敏感字段，
  读盘时会搬进 `secrets.json` 并从 `config` 移除。
- 主题：`config.theme` 是 XShell 模式的事实源。`index.html` 头部脚本在文档开始时直接读注入的
  `window.__XSHELL__.config.theme` 落到 DOM 并镜像到 XUI 的 `xui.prefs.v1`，避免闪屏；之后 XUI
  引擎照旧读自己的键，用户切换主题后由应用写回 `config.theme`。浏览器模式仍只走 localStorage。
- 迁移：`config.json` 缺失时读旧 `settings.json`（主题还读旧 `xui.prefs.v1`），拆分写入
  `config.json` + `secrets.json`；旧文件先原样归档为 `settings.migrated.json` 再移除，不留两份来源。
`config.json` 已存在时仍会从旧文件补齐缺失字段（深合并，只补空缺、不覆盖已有值）和缺失凭据，
然后把旧文件归档；损坏的旧文件也会归档。
  未知顶层字段归入 `app`，未知敏感字段归入 `secrets.json`。
- 损坏恢复：`config.json` 不是合法 JSON 时，先归档为 `config.corrupt-<时间戳>.json`，再尝试用
  `config.json.bak` 恢复；`secrets.json` 损坏时先归档为 `secrets.corrupt-<时间戳>.json` 再按空处理。
  不会静默用默认值覆盖用户数据。
- **原子性限制**：XShell 桥（0.2）没有 `fs.rename`，无法做「临时文件 + rename」。当前实现按
  `secrets.json` → `config.json` 顺序写，失败时尽力回滚并保留 `config.json.bak`；这是尽力而为，
  不是强原子保证。
- **页面密钥迁壳（bridge 0.7）**：壳提供 `credential.*` 且已批 `net.fetch` 时，首次读盘/保存时把
  `secrets.webdav.pass`、`secrets.cos.secretId/secretKey`、`secrets.enc.passphrase` 迁到壳凭据
  （credential id `xnote-webdav` / `xnote-cos` / `xnote-enc`），`config.app.remote.*.shell` 置 true，
  页面只保留标签；保存单字段时用 `credential.patch` 保留另一字段。迁移失败时保留 `secrets.json`
  原样并在控制台告警，不丢数据。旧壳（无 `credential.*` 或无 `net.fetch`）继续走原 `secrets.json`
  路径。关闭「保存到本机」/清空远端会删除壳里对应凭据，需要重新输入。
- **壳代发的网络主机**：WebDAV 的 baseUrl 主机与 COS 的 `<桶>.cos.<地域>.myqcloud.com` 首次使用时
  通过 `net.hosts.request` 请用户批准（壳的同一套网络白名单/审计）。拒绝或撤销后同步会失败并提示，
  不会静默降级到页面直连。
- 主题映射限制：config 的 `motion` 允许 `none`，而本轮不改的 XUI 引擎只认 `full` / `subtle` / `reduced`，
  启动时 `none` 按 `reduced` 应用；若此后改了别的主题轴再写回，`motion` 会落成 `reduced`。
- 因为 `config.theme.motion` 被当作 XShell 模式的显式偏好，XUI 不再用系统 `prefers-reduced-motion`
  覆盖它；需要跟随减弱动效时把 `motion` 设为 `reduced`。

**重建索引**：`library.json` 缺失/损坏但 `docs/*.md` 存在时，按文件名派生标题重建，
并在状态栏提示「已从 docs/ 重建索引（N 篇）」。重建只做一次，不覆盖用户后来的改名。

浏览器 / PWA 下的对应物：

| 形态 | 索引 | 正文 | 设置 |
|---|---|---|---|
| 浏览器 / PWA | IndexedDB `xnote` v1 `kv(library)` | IndexedDB `bodies` | `kv(settings)` |
| `file://` | localStorage | localStorage | localStorage |
| XShell | `library.json` | `docs/<id>.md` | `config.json`（非敏感 + 主题）+ 壳凭据（bridge 0.7+）；旧壳回退 `secrets.json` |

---

## 4. 错误码与展示口径

壳的桥调用失败统一 `reject({code, message})`，`host.js` 会转成带 `code` 的 `Error`。
**判断逻辑只认 code，message 只用于展示**（message 可能带壳版本差异的措辞）。

| code | 触发场景 | UI 展示 | 用户可做什么 |
|---|---|---|---|
| `EAUTH` | token 失效 / 窗口与 token 不匹配 | 状态栏「会话已失效」 | 重开应用（壳会重新注入会话） |
| `EPERM` | 能力未获批、grant 不存在、外部目录未授权、浮层/热键配额 | 「没有权限（EPERM）」+ 具体能力名 | 壳面板 → 应用 → 权限详情里批准/重新审批 |
| `EROFS` | 对 `mode=ro` 的目录写入 | 「该目录是只读的（EROFS）」 | 只能导入，不能另存回原目录 |
| `EINVAL` | 相对路径含 `..` / 盘符 / UNC / 保留名 / ADS；参数非法 | 「参数不合法（EINVAL）」 | 换文件名 / 重新选择文件夹 |
| `ENOENT` | 文件或目录不存在；外部目录被移动（带 `data.grant_stale`） | 「文件不存在（ENOENT）」，stale 时加「目录已移动，请重新选择」 | 重新选目录 / 重建索引 |
| `ETOOLARGE` | `fs.read`/`fs.write` >32MB；`fs.readRange` >4MB；`ev.publish` >64KB | 「文件过大（ETOOLARGE）」 | 大文件先拆；或换更小的文件 |
| `EUNSUPPORTED` | 壳不认识的能力 / 命令（v0.1 壳遇到 v0.2 能力） | 「当前壳版本不支持（EUNSUPPORTED）」+ 需要 v0.2 | 升级 XShell |
| `EIO` | 底层 IO / DB 异常 | 「读写失败（EIO）」，可重试 | 重试；仍失败看 `%USERPROFILE%\XShellData\audit\` |
| `EBUSY` | 同一应用已有进行中的 `fs.dir.pick` | 「目录选择框已经打开了」 | 先处理已打开的对话框 |
| `ECONFLICT` | 全局快捷键被占用 | 「快捷键被其它程序占用」 | 本应用不使用全局快捷键，正常不会出现 |

两个容易写错的契约细节（v1 实现时踩过，已修）：

1. **取消不是错误**：`fs.dir.pick` 的用户取消是 `resolve({ cancelled: true })`，不是 reject。
   `host.js` 只把 `EUSER_CANCEL`（以及上面的 cancelled 回包）当取消；`ENOENT`（尤其是带
   `data.grant_stale` 的外部目录被移动）是**真实失败**，必须让用户看到「目录已移动，请重新选择」，
   否则会被静默吞成「用户取消了」。
2. **能力（capability）≠ 权限（permission）**：`sys.info.caps` 只列能力；`clipboard` / `notify`
   在 `granted_perms` 里。判断能不能用只能 `hasPerm(name)`，`has(name)` 对这两个永远是 false；
   `capabilities()` 里用 `kind: "permission"` 标出来，自检页按这一列判断。

展示纪律：

- 状态栏显示「动作 + code」，例如 `保存失败 · EPERM`；Toast 给一句人话 + 下一步；
- 不把 `message` 里的绝对路径透传到界面（壳的 message 本身已规避，但我们也不拼）；
- `host-check.html` 的调用日志保留最近 N 条（时间戳 / 能力 / code / 耗时），排障时直接截图给壳侧。

---

## 5. 自检：`host-check.html` 与模拟壳

### 5.1 页面做什么

`host-check.html` 是独立页面（不加载编辑器），逐项探测并显示：

| 区块 | 内容 | 通过标准 |
|---|---|---|
| 运行环境 | 宿主类型（XShell / 浏览器 / file://）、壳版本、桥版本、是否模拟壳、SW 是否接管 | 与预期一致；壳里显示 `XShell 0.2.x · 桥 0.2` |
| 能力清单 | `sys.info.caps` 逐项「可用 / 缺失」 | 编辑器关心的 13 项在壳 v0.2 里全「可用」（壳还会多列几项本应用不用的新能力，标为「未知能力」）；浏览器里全「缺失」且不报错 |
| 私有目录 | `fs.dirs` → own grant → 写一个探针文件 → 读回 → 删除 | 读写一致；失败显示 code |
| 外部目录 | `fs.dir.pick` → `fs.list` → 读一个 `.md` | 只读业务；未获批时 `EPERM` 且不弹框 |
| 窗口 | `win.chrome` 四项动作（点按钮才执行，最小化/关闭有确认） | 动作真实生效；缺失时按钮禁用并显示原因 |
| 剪贴板 / 通知 | 写一段测试文本 / 发一条测试通知 | 成功或明确的 code |
| 调用日志 | 每次调用的时间、能力、结果 | 可复制（排障用） |

**自检页不修改真实文档库**：私有目录探针写在 `host-check/probe.txt` 这类临时路径，结束后删除。

### 5.2 模拟壳（没有 XShell 时）

在 URL 上加参数即可让页面以为自己在壳里（`web/js/shell-mock.js` 实现）：

```text
http://127.0.0.1:8790/host-check.html?mock=xshell
http://127.0.0.1:8790/host-check.html?mock=xshell&perms=all
```

| 参数 | 作用 |
|---|---|
| `mock=xshell`（也可 `mock=1`） | 注入与真壳同形状的 `window.__XSHELL__`；`sys.info` 带 `caps` / `granted_perms` / `dirs` |
| `perms=all` | 额外批准 `window.frameless`（默认批准 `fs.own` / `fs.dir.external` / `clipboard` / `notify`） |

模拟壳的口径：

- **真壳优先**：页面里已有 `window.__XSHELL__` 时直接返回，不覆盖；
- **私有目录**：`localStorage`（键前缀 `xnote-mock-fs:`），刷新不丢、换浏览器丢；
- **外部目录**：返回一个只读 grant（`mock-ext`），里面预置 3 篇示例 Markdown，用来验证「导入 → 复制进库」；
- **窗口控制**：`win.chrome` 是空实现（不会真的动窗口），无边框开关由 `perms` 控制；
- **只用于开发与自检**：正式页面不会自动开启；上线后普通用户看不到模拟壳的痕迹。

### 5.3 在壳里安装 / 卸载 / 验证持久化

安装：

1. 起本地服务（`node tools/serve.mjs` → `http://127.0.0.1:8790/`）或直接用线上地址；
2. XShell 托盘 → 面板 → **安装应用** → 填 URL。壳会请求页面并自动发现 `<link rel="manifest">`；
3. 审批页批准 `fs.dir.external` / `window.frameless` / `clipboard` / `notify`
   （看到不认识的权限会被列入「本版壳不识别」且不阻断安装，这是壳的前向兼容）；
4. 打开应用：窗口无系统标题栏（若批了 `window.frameless`），左上角显示品牌与「本地优先 · 无需登录」。

验证持久化（这是本项目最关键的壳内验收）：

1. 新建一篇文档，写一段话，等状态栏显示「已保存」；
2. 记录标题，然后**关闭应用窗口**（不是最小化）；
3. 从面板重新打开 → 文档仍在、内容一致、`lastOpenId` 回到上次那篇；
4. 打开「能力自检」→ 私有目录区块显示 `apps/<app_id>/data` 的 grant 可读，探针读写一致；
5. 关掉整个壳（托盘退出）再启动 → 内容仍在新窗口里（数据在壳的 Data Root，不在 WebView2 缓存里）。

卸载：

1. XShell 面板 → 应用右键 → 卸载；
2. 壳吊销会话 → 清 WebView2 分区 → 删 `apps/<app_id>/` → 删注册记录（零残留）；
3. 卸载**会删除文档库**。需要保留就先导出：文档库 → 导出 `.md`，或先复制
   `<DataRoot>\apps\<app_id>\data\docs\` 整个目录（正文就是普通 Markdown）。

升级 manifest（新增权限 / 改 min_shell_version）：

- 壳面板 → 该应用 → **检查更新** → 重新审批新增权限 → 重开窗口；
- 不重新审批的话，新能力会一直 `EPERM`，这是壳的实时授权语义，不是 bug。

---

## 6. 兼容与已知边界

| 场景 | 行为 |
|---|---|
| v0.1 壳装本应用 | `min_shell_version: "0.2"` 在安装前拒绝；若强行装（改 manifest）会失去外部导入/无边框/大文件读，UI 会逐项降级并提示升级 |
| v0.2 壳 + 旧版应用 | 旧 `sys.info` 解析不受影响（只多了字段）；本应用不依赖旧字段被移除 |
| 壳不落地资源 | 离线能力完全靠站内 `sw.js`；壳删除 WebView2 分区后需联网重新预缓存 |
| WebView2 下载 | 可能被策略拦；导出同时写 `exports/` 就是为了兜住这种情况（WebView2 导出失败时提示去 `exports/` 取） |
| 多实例 | 壳保证单实例；应用不处理跨实例并发（同一浏览器多标签用 `BroadcastChannel("xnote-sync")`，最后写入为准并提示另一处已更新） |
| 大文件 | `fs.read` 上限 32MB；超过时先试 `fs.readRange` 分段读；仍失败就明确提示「文件过大，暂不支持整体编辑」 |

排障顺序：先看 `host-check.html` 的能力清单与调用日志 → 再看状态栏/Toast 的 code →
最后看 `<DataRoot>\audit\shell-YYYYMMDD.jsonl`（只记元数据，不含文档内容）。

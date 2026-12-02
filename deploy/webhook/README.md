# 墨匣 XNote 发布流水线（webhook.xiaochengxu.dev）

本目录是**流水线源码**：`markdown-editor.sh` 会被安装到 `xiaochengxu-dev/webhook` 仓库的
`projects/markdown-editor.sh`，由 mf01 上的 webhook worker 串行执行。

> 为什么源文件放在应用仓库而不是直接改 webhook 仓库：
> 流水线里的门禁命令（`node scripts/check.mjs` / `node scripts/verify.mjs` / `scripts/inject-build-id.mjs`）
> 与本地开发**用的是同一份脚本**。放在应用仓库，改门禁和改应用在同一次 commit 里，
> 不会出现「门禁放宽了但没人知道」；webhook 仓库那侧只是安装一份副本（两处必须逐字一致）。

## 1. 一次发布发生了什么

```text
git push origin main
  → GitHub webhook：https://webhook.xiaochengxu.dev/hooks/github（HMAC-SHA256）
  → 香港 nginx → frps → mf01 webhookd（只校验+入队）→ worker 串行认领
  → projects/markdown-editor.sh
      1 同步仓库               git fetch + checkout 本次 sha + clean
      2 门禁                   node scripts/check.mjs && node scripts/verify.mjs
      3 注入 build-id          node scripts/inject-build-id.mjs
      4 预压缩文本             python3 lib/precompress.py（产出 .gz）
      5 发布到香港             rsync → /srv/sites/xiaochengxu/markdown-editor/releases/<build-id>
                              → 切 current 软链（原子生效，失败不影响线上）
      6 线上自校验             build.json / sw.js VERSION / 首页 meta / manifest / host-check / gzip
```

任何一步失败 → 作业标红，**线上保持上一次成功版本**（第 5 步之后失败除外：release 已切，按 §5 处理）。

> 第 6 步是「强制 HTTP/1.1 + 4 次重试」：mf01↔香港的隧道会周期重连，重连窗口里 curl 可能拿到
> `(92) HTTP/2 stream INTERNAL_ERROR` 或 502。这类抖动重试即可，**不要**据此回滚；
> 真挂了的话 4 次都拿不到 200。

## 2. 注册新项目（约 5 分钟，只需做一次）

### 2.1 注册表

编辑 mf01 上 `~/webhook/config/projects.json`（仓库里改也行，push 后自更新），
在 `projects` 里加：

```json
"markdown-editor": {
  "repo": "xiaochengxu-dev/markdown-editor",
  "repo_url": "https://github.com/xiaochengxu-dev/markdown-editor.git",
  "branch": "main",
  "pipeline": "markdown-editor",
  "description": "墨匣 XNote（纯静态 Markdown 编辑器 PWA）→ https://markdown-editor.xiaochengxu.dev",
  "env": {
    "SITE_HOST": "markdown-editor.xiaochengxu.dev"
  }
}
```

- receiver 10 秒热加载注册表（排队中的作业按新配置读），worker 每个作业重新读；
- `repo` 必须与 GitHub 事件里的 `repository.full_name` **完全一致**，否则投递被当「未注册仓库」忽略（202）；
- 组织/仓库改名后 payload 里的 `full_name` 会变；`aliases` 可保留旧名（`find_project` 两者都认），
  但**主字段必须指向新名**，否则发布静默停更（2026-12-02 踩过一次）；
- `env.SITE_HOST` 会注入流水线，脚本里用 `${SITE_HOST:-markdown-editor.xiaochengxu.dev}` 兜底。

### 2.2 独立密钥

```bash
ssh mf01-frp
NEW=$(python3 -c 'import secrets;print(secrets.token_hex(32))')
grep -q '^HOOK_SECRET_MARKDOWN_EDITOR=' ~/webhook/.env \
  && sed -i "s|^HOOK_SECRET_MARKDOWN_EDITOR=.*|HOOK_SECRET_MARKDOWN_EDITOR=$NEW|" ~/webhook/.env \
  || echo "HOOK_SECRET_MARKDOWN_EDITOR=$NEW" >> ~/webhook/.env
chmod 600 ~/webhook/.env
sudo systemctl restart webhookd
echo "$NEW"    # 下一步填到 GitHub
```

密钥**按项目独立**：一把泄露不能冒充别的仓库；secret 名是 `HOOK_SECRET_<项目名大写、连字符换下划线>`。
`.env` 只在 receiver 启动时读，改完必须 `restart webhookd`。

### 2.3 安装流水线与发布钥

```bash
# 在应用仓库根目录执行；把本目录的文件放进 webhook 仓库
scp deploy/webhook/markdown-editor.sh mf01-frp:~/webhook/projects/markdown-editor.sh
```

- 也可以在 webhook 仓库里提交同一份内容（两处必须逐字一致；**应用仓库是唯一真源**）；
- worker 按**作业开始时的快照**执行：改完流水线要到下一次作业才生效；
- 发布到香港用的密钥是 mf01 上的 `~/.ssh/autional_hk`（`root@190.92.241.251`），
  验证：`ssh -i ~/.ssh/autional_hk root@190.92.241.251 true`。

### 2.4 注册 GitHub webhook

```bash
# 在能访问 GitHub API 的机器上（token 需要 repo admin:repo_hook 权限）
tools/register-github-hook.sh xiaochengxu-dev/markdown-editor <HOOK_SECRET_MARKDOWN_EDITOR 的值>
```

或在 GitHub 仓库 Settings → Webhooks → Add webhook：

| 字段 | 值 |
|---|---|
| Payload URL | `https://webhook.xiaochengxu.dev/hooks/github`（2026-12-02 从 `webhook.xiaozhai.dev` 切过来） |
| Content type | `application/json` |
| Secret | `HOOK_SECRET_MARKDOWN_EDITOR` 的值 |
| Events | Just the push event |

> **改已有 hook 时，PATCH 必须把 `content_type` 和 `secret` 一起给**：GitHub 对 `config` 是整体覆盖，
> 只发 `{"config":{"url":"..."}}` 会把 `content_type` 重置成 `form`、secret 清空。症状很好认——
> 投递 400 `bad json`（form 编码）或 403 `bad signature`（secret 没了），而 GitHub 侧只显示「投递失败」，
> 站点静默停更。正确写法（secret 从 mf01 `~/webhook/.env` 取，别写进仓库）：
>
> ```bash
> gh api -X PATCH repos/<owner>/<repo>/hooks/<id> \
>   -f 'config[url]=https://webhook.xiaochengxu.dev/hooks/github' \
>   -f 'config[content_type]=json' \
>   -f "config[secret]=$HOOK_SECRET_MARKDOWN_EDITOR"
> ```

### 2.5 首次发布

```bash
git push origin main
bash ~/webhook/bin/ctl.sh status            # 看队列与最近作业
bash ~/webhook/bin/ctl.sh logs markdown-editor
curl -s https://markdown-editor.xiaochengxu.dev/build.json
```

首次发布前确认香港侧就位：

```bash
ssh -i ~/.ssh/autional_hk root@190.92.241.251 'ls /srv/sites/xiaochengxu/'
# 期望看到 markdown-editor/（含 releases/ 与 current）、nginx.conf、docker-compose.yml
```

前端 vhost 在 webhook 仓库 `deploy/hk/xiaochengxu-static.conf`（`server_name markdown-editor.xiaochengxu.dev`），
`markdown.xiaochengxu.dev` 走 301。改前端配置后要重建/重启容器 `xiaochengxu-static`。

## 3. 手工预演（不发布）

在 mf01 上，用已有工作区的 HEAD 跑一遍门禁 + 注入，只打印产物：

```bash
cd ~/webhook
WH_DRY_RUN=1 WH_HOME=$HOME/webhook WH_PROJECT=markdown-editor \
WH_REPO=xiaochengxu-dev/markdown-editor WH_REF=refs/heads/main \
WH_SHA=$(git -C workspaces/markdown-editor rev-parse HEAD) \
WH_BUILD_ID=manual-$(date -u +%Y%m%dT%H%M%SZ) \
bash projects/markdown-editor.sh
```

本地（Windows）等价预演：

```powershell
npm test          # 门禁，必须全绿
node scripts/inject-build-id.mjs --dry-run   # 看会改哪些文件，不写盘
```

## 4. 重跑 / 排障

```bash
bash ~/webhook/bin/ctl.sh status                 # 队列 + 最近作业 + 健康
bash ~/webhook/bin/ctl.sh logs markdown-editor   # 最近一次作业日志
bash ~/webhook/bin/ctl.sh requeue ~/webhook/queue/failed/<job>.json  # 单条重跑
```

| 现象 | 判断 | 处理 |
|---|---|---|
| GitHub 投递 403 | secret 与 `~/webhook/.env` 不一致 | 重新对一遍；`sudo systemctl restart webhookd` |
| 投递 400 `bad json` | hook 的 `content_type` 被改成了 `form` | 按 §2.4 的 PATCH 写法改回 `json`（连带 secret） |
| 投递 202 `ignored: unknown repo` | 项目没注册 / `repo` 与 payload 不一致 | 检查 `config/projects.json`；组织改名后尤其要注意 |
| 投递 202 `ignored: duplicate` | 同 sha 30 分钟内重投 | 正常；要强制重跑用 `ctl.sh requeue` |
| 作业在第 5 步失败 | 发布钥 / 网络 / 目标目录权限 | 从 mf01 手工 `ssh -i ~/.ssh/autional_hk root@190.92.241.251 true` 验证 |
| 作业在第 6 步失败（92/502） | 隧道重连抖动 | `requeue` 单条重跑；不要回滚 |
| 作业在门禁失败 | 本地 `npm test` 能复现 | 修完再推；**不要**注释掉门禁来「先发上去」 |
| 线上 build.json 不是本次 | `current` 没切 / 前端缓存 | 看 `current` 软链；`curl -I` 看 `no-store` |
| 页面还是旧的 | 浏览器 SW 缓存 | 等 build.json 探针自动刷新，或强刷；`/sw.js` 应为 `no-cache` |

## 5. 回滚

发布是「先传新目录，再切 `current`」，所以回滚只换软链：

```bash
ssh mf01-frp
ssh -i ~/.ssh/autional_hk root@190.92.241.251 '
  ls -1t /srv/sites/xiaochengxu/markdown-editor/releases/
  ln -sfn /srv/sites/xiaochengxu/markdown-editor/releases/<build-id> \
          /srv/sites/xiaochengxu/markdown-editor/current
'
```

- 默认只留最近 1 份 release（`KEEP_RELEASES=1`）：产物可由 git 重建，更常见的回滚是**用上一个 commit 再发一次**；
- 想多留几版：`KEEP_RELEASES=N` 发一次，`deploy-hk.sh` 会按保留数清理；
- 回滚后线上 build-id 变回旧值，浏览器按正常更新提示回退；不需要动 SW。

## 6. 安全口径与已知边界

- 每个项目**一把独立 secret**，HMAC-SHA256 校验；receiver 只绑 `127.0.0.1`，只写队列不执行命令。
- 只接受配置分支的 `push`；同 repo+sha 30 分钟内去重（GitHub 重投不会重复部署）。
- 作业串行：同一台机器上并行 rsync / 发布容易互相踩，队列积压时不会丢作业。
- 前端给静态资源 7 天 max-age：换版本靠 SW 预缓存的条件请求重验证（应用侧 `web/sw.js` 保证）。
- 门禁里的 `scripts/verify.mjs` 是**发布硬闸**：不要为了赶发布在服务器上改门禁，
  要放宽就改应用仓库、走一次正常发布。

# 墨匣 XNote 发布流水线（webhook.xiaochengxu.dev）

本目录是**流水线源码**：`markdown-editor.sh` 会被安装到 `xiaochengxu-dev/webhook` 仓库的
`projects/markdown-editor.sh`，由 mf01 上的 webhook worker 串行执行。

> 为什么源文件放在应用仓库而不是直接改 webhook 仓库：
> 流水线里的门禁命令（`node scripts/check.mjs` / `node scripts/verify.mjs` / `scripts/inject-build-id.mjs`）
> 与本地开发**用的是同一份脚本**。放在应用仓库，改门禁和改应用在同一次 commit 里，
> 不会出现「门禁放宽了但没人知道」；webhook 仓库那侧只是安装一份副本。

## 1. 一次发布发生了什么

```
git push origin main
  → GitHub webhook：https://webhook.xiaochengxu.dev/hooks/github（HMAC-SHA256）
  → 香港 nginx → frps → mf01 webhookd（只校验+入队）→ worker 串行认领
  → projects/markdown-editor.sh
      1 同步仓库               git fetch + checkout 本次 sha + clean
      2 门禁                   node scripts/check.mjs && node scripts/verify.mjs
      3 注入 build-id          node scripts/inject-build-id.mjs
      4 备份线上版本           ~/webhook/state/backups/markdown-editor-<时间>.tar.gz（留 10 份）
      5 原子 rsync             web/ → ~/zhai-demo/nginx/html/markdown-editor/（--delete）
      6 预压缩文本             .gz（有 brotli CLI 时再加 .br），随 rsync 每轮重建
      7 同步 vhost             生成到临时文件 → cmp 不同才 install；nginx -t 不过就回滚
      8 线上自校验             build.json / sw.js VERSION / 首页 meta / manifest / host-check / gzip 生效
```

> 注意第 6、7 步是**流水线这一侧**的能力：只 push 应用仓库不会让 `~/webhook/projects/markdown-editor.sh`
> 发生变化。要让「预压缩 + 按容器能力追加 brotli + nginx -t 回滚」生效，必须按 §2.3 把本目录的脚本
> 重新 `scp` 到 mf01（没有它时，vhost 里的 `gzip_static` 找不到 `.gz` 会自动回落到实时 gzip，不会坏）。

任何一步失败 → 作业标红，**线上保持上一次成功发布的状态**（第 5 步之后的失败除外：
静态文件已换，但自校验会把问题报出来，回滚方式见 §5）。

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
  "description": "墨匣 XNote（纯静态 Markdown 编辑器 PWA）→ https://markdown.xiaochengxu.dev",
  "env": {
    "SITE_HOST": "markdown.xiaochengxu.dev"
  }
}
```

- receiver 10 秒热加载注册表（排队中的作业按新配置读），worker 每个作业重新读；
- `env.SITE_HOST` 会注入流水线，脚本里用 `${SITE_HOST:-markdown.xiaochengxu.dev}` 兜底。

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

### 2.3 安装流水线

```bash
# 在应用仓库根目录执行；把本目录的文件放进 webhook 仓库
scp deploy/webhook/markdown-editor.sh mf01-frp:~/webhook/projects/markdown-editor.sh
```

> 也可以在 webhook 仓库里提交同一份内容（两处必须逐字一致，推荐用前者：应用仓库是唯一真源）。
> 注意 worker 按**作业开始时的快照**执行：改完流水线要到下一次作业才生效，不是没部署成功。

### 2.4 注册 GitHub webhook

```bash
# 在能访问 GitHub API 的机器上（token 需要 repo admin:repo_hook 权限）
tools/register-github-hook.sh xiaochengxu-dev/markdown-editor <HOOK_SECRET_MARKDOWN_EDITOR 的值>
```

或在 GitHub 仓库 Settings → Webhooks → Add webhook：

| 字段 | 值 |
|---|---|
| Payload URL | `https://webhook.xiaochengxu.dev/hooks/github`（2026-12-02 从 `webhook.xiaozhai.dev` 切过来，旧域仍在线可回切） |
| Content type | `application/json` |
| Secret | `HOOK_SECRET_MARKDOWN_EDITOR` 的值 |
| Events | Just the push event |

> **改已有 hook 时，PATCH 必须把 `content_type` 和 `secret` 一起给**：GitHub 对 `config` 是整体覆盖，
> 只发 `{"config":{"url":"..."}}` 会把 `content_type` 重置成 `form`、secret 清空。症状很好认——
> 投递 400 `bad json`（form 编码）或 403 `bad signature`（secret 没了），而 GitHub 侧只显示"投递失败"，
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
```

首次发布前确认 mf01 上站点目录与 vhost 目录存在：

```bash
mkdir -p ~/zhai-demo/nginx/html/markdown-editor
ls ~/zhai-demo/nginx/conf.d/                 # 90-markdown-editor.conf 首次由流水线写入
```

香港入口 / frp 隧道 / DNS 都复用已有子域泛域方案，**新增本子域不需要改 DNS、香港或 frpc**。
如果 8088 的 Host 分发没配 `markdown.xiaochengxu.dev`，公网会 404 —— 那是 router 层的事，
不是流水线失败，看 `docker logs --tail 50 zhai-demo-router`。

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

本地（Windows）不等价预演：

```powershell
npm test          # 门禁，必须全绿
node scripts/inject-build-id.mjs --dry-run   # 看会改哪些文件，不写盘
```

## 4. 重跑 / 排障

```bash
bash ~/webhook/bin/ctl.sh status                 # 队列 + 最近作业 + 健康
bash ~/webhook/bin/ctl.sh logs markdown-editor   # 最近一次作业日志
bash ~/webhook/bin/ctl.sh retry-failed           # 重跑所有失败作业
```

| 现象 | 判断 | 处理 |
|---|---|---|
| GitHub 投递 403 | secret 与 `~/webhook/.env` 不一致 | 重新对一遍；`sudo systemctl restart webhookd` |
| 投递 404 | 项目没注册 | 检查 `config/projects.json` 的 `repo` 是否完全一致（组织/仓库改名后 payload 里的 `full_name` 会变，必须同步） |
| 投递 202 ignored: ref | 推的不是 main | 正常；要换分支改 `branch` |
| 投递 202 但线上没变 | 队列积压 / worker 挂了 | `ctl.sh status`；`journalctl -u webhook-worker` |
| 作业在门禁失败 | 本地 `npm test` 能复现 | 修完再推；**不要**注释掉门禁来「先发上去」 |
| 作业在线上自校验失败 | 线上 build.json / sw.js 没更新 | 看第 5、6 步日志；检查 rsync 目标目录与 vhost root 是否指向同一个 |
| 静态文件换了但页面还是旧的 | 浏览器/服务商缓存，或 SW 没换版本 | 先 `curl -I https://markdown.xiaochengxu.dev/build.json` 看 `Cache-Control: no-store` |

## 5. 回滚

回滚是「发布上一份备份」，不是改代码：

```bash
# 1) 找最近两份备份（当前版 + 上一版）
ls -1t ~/webhook/state/backups/markdown-editor-*.tar.gz | head -2

# 2) 解到临时目录并原子替换
STAMP=$(ls -1t ~/webhook/state/backups/markdown-editor-*.tar.gz | sed -n 2p | xargs basename | sed 's/^markdown-editor-//;s/\.tar\.gz$//')
rm -rf /tmp/xnote-rollback && mkdir -p /tmp/xnote-rollback
tar -xzf ~/webhook/state/backups/markdown-editor-$STAMP.tar.gz -C /tmp/xnote-rollback
rsync -a --delete --chmod=D755,F644 /tmp/xnote-rollback/ ~/zhai-demo/nginx/html/markdown-editor/
```

回滚后线上 build-id 也会回到旧值，浏览器按正常更新提示回退；不需要动 SW。
vhost 若也改坏了：`cp -a ~/zhai-demo/nginx/conf.d/90-markdown-editor.conf.bak-<STAMP> ~/zhai-demo/nginx/conf.d/90-markdown-editor.conf`
然后 `docker exec zhai-demo-router nginx -t && docker exec zhai-demo-router nginx -s reload`。

## 6. 安全口径与已知边界

- 每个项目**一把独立 secret**，HMAC-SHA256 校验；receiver 只绑 `127.0.0.1`，只写队列不执行命令。
- 只接受配置分支的 `push`；同 repo+sha 30 分钟内去重（GitHub 重投不会重复部署）。
- 作业串行：同一台机器上并行 rsync / nginx reload 会互相踩，队列积压时不会丢作业。
- 流水线按作业开始时的快照执行，改流水线要到下一次作业生效。
- 门禁里的 `scripts/verify.mjs` 是**发布硬闸**：不要为了赶发布在服务器上改门禁，
  要放宽就改应用仓库、走一次正常发布。

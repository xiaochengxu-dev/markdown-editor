#!/usr/bin/env bash
# markdown-editor.sh — 墨匣 XNote（纯静态 PWA）发布流水线
#
# 唯一真源：应用仓库 deploy/webhook/markdown-editor.sh
# 安装位置：xiaochengxu-dev/webhook 仓库 projects/markdown-editor.sh（内容保持一致，别两边各改一份）
#
# 触发：push 到 xiaochengxu-dev/markdown-editor 的 main（webhookd 校验 HMAC 后入队，worker 串行执行）
# 产物：https://markdown.xiaochengxu.dev
# 落地：mf01 ~/zhai-demo/nginx/html/markdown-editor（容器 zhai-demo-router 的 www 目录）
#
# 步骤（与 docs/发布与运维.md 一一对应）：
#   1 同步仓库
#   2 门禁：node scripts/check.mjs && node scripts/verify.mjs
#   3 注入 build-id（scripts/inject-build-id.mjs，幂等）
#   4 备份线上当前版本
#   5 原子 rsync（--delete，发布后线上 == 本次 commit 的 web/）
#   6 预压缩文本资源（.gz；有 brotli CLI 时再加 .br）——gzip_static / brotli_static 直出用
#   7 同步 vhost（按容器能力追加 brotli 指令；nginx -t 不过就回滚，绝不把坏配置留在线上）
#   8 线上自校验：build.json / sw.js VERSION / 首页 meta / manifest / host-check / 压缩生效
#
# 为什么门禁用仓库自带的 scripts/*.mjs，而不是 lib/verify-static.sh：
#   本地开发跑的是同一条命令（npm test），线上就没有「另一套判断」；
#   注入同理用 scripts/inject-build-id.mjs —— 它幂等，作业被重跑也不会叠出脏数据。
#
# 可用覆盖（排障 / 预发用）：LIVE_DIR CONF_DIR CONF_NAME CONTAINER SITE_HOST WORKSPACE
# 手工 dry-run（只构建不发布，在 mf01 上）：
#   WH_DRY_RUN=1 WH_HOME=$HOME/webhook WH_PROJECT=markdown-editor \
#   WH_REPO=xiaochengxu-dev/markdown-editor WH_REF=refs/heads/main \
#   WH_SHA=$(git -C ~/webhook/workspaces/markdown-editor rev-parse HEAD) \
#   WH_BUILD_ID=manual-$(date -u +%Y%m%dT%H%M%SZ) bash projects/markdown-editor.sh
set -euo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=lib/common.sh
. "$HERE/lib/common.sh"

LIVE_DIR="${LIVE_DIR:-$HOME/zhai-demo/nginx/html/markdown-editor}"
CONF_DIR="${CONF_DIR:-$HOME/zhai-demo/nginx/conf.d}"
CONF_NAME="${CONF_NAME:-90-markdown-editor.conf}"
CONTAINER="${CONTAINER:-zhai-demo-router}"
SITE_HOST="${SITE_HOST:-markdown.xiaochengxu.dev}"
WS="${WORKSPACE:-$WH_HOME/workspaces/markdown-editor}"
BACKUP_DIR="$WH_HOME/state/backups"
STAMP=$(date -u +%Y%m%dT%H%M%SZ)

wh_step "1/8 同步仓库（$WH_REPO @ ${WH_SHA:0:7}）"
sync_repo "$WS" "$WH_REPO_URL" "$WH_REF" "$WH_SHA" 1

wh_step "2/8 门禁：语法 + 静态站契约"
command -v node >/dev/null 2>&1 || wh_die "PATH 里没有 node（systemd 单元应指向 ~/opt/node22/bin）"
( cd "$WS" && node scripts/check.mjs && node scripts/verify.mjs )

wh_step "3/8 注入 build-id（$WH_BUILD_ID）"
( cd "$WS" && node scripts/inject-build-id.mjs --root web --build-id "$WH_BUILD_ID" --commit "$WH_SHA" )

if [ "$WH_DRY_RUN" = "1" ]; then
  wh_step "dry-run：跳过发布，产物留在 $WS/web"
  cat "$WS/web/build.json"
  grep -m1 '^const VERSION' "$WS/web/sw.js" || true
  grep -m1 'name="build-id"' "$WS/web/index.html" || true
  exit 0
fi

wh_step "4/8 备份线上当前版本"
mkdir -p "$BACKUP_DIR"
if [ -d "$LIVE_DIR" ] && [ -n "$(ls -A "$LIVE_DIR" 2>/dev/null)" ]; then
  tar -czf "$BACKUP_DIR/markdown-editor-$STAMP.tar.gz" -C "$LIVE_DIR" .
  # 只留最近 10 份：回滚窗口够用，磁盘不会被历史版本吃满
  ls -1t "$BACKUP_DIR"/markdown-editor-*.tar.gz 2>/dev/null | tail -n +11 | xargs -r rm -f
  wh_log "备份：$BACKUP_DIR/markdown-editor-$STAMP.tar.gz"
else
  wh_log "线上目录为空或不存在，跳过备份（首次发布）"
fi

wh_step "5/8 发布到 $LIVE_DIR"
mkdir -p "$LIVE_DIR"
rsync -a --delete --chmod=D755,F644 "$WS/web/" "$LIVE_DIR/"
wh_log "已写入 $(find "$LIVE_DIR" -type f | wc -l) 个文件"

wh_step "6/8 预压缩文本资源"
# 为什么在发布时压、而不是让 nginx 运行时压：
#   lute.min.js 有 3.5MB，gzip -5 现压一次约 50–60ms CPU（小机器更慢），几个并发下载就能
#   把 worker 占满；预压缩把这个成本挪到发布时，且线上响应带 Content-Length（不再 chunked）。
#   rsync --delete 每次都会清掉这些派生文件，所以必须每轮重新生成（放 git 里会被删）。
BROTLI_CLI=0
command -v brotli >/dev/null 2>&1 && BROTLI_CLI=1
PRECOMP=0
while IFS= read -r -d '' f; do
  gzip -9 -k -f "$f"
  # .br 只是「锦上添花」：容器没编 ngx_brotli 时它会被忽略，有 CLI 就顺手生成
  if [ "$BROTLI_CLI" = "1" ]; then
    brotli -q 11 -k -f "$f" 2>/dev/null || true
  fi
  PRECOMP=$((PRECOMP + 1))
done < <(find "$LIVE_DIR" -type f \
  \( -name '*.js' -o -name '*.css' -o -name '*.html' -o -name '*.json' \
     -o -name '*.webmanifest' -o -name '*.svg' -o -name '*.txt' -o -name '*.md' \) \
  -size +1023c -print0)
wh_log "预压缩：$PRECOMP 个文本资源（brotli CLI：$BROTLI_CLI；小于 1KB 的不压，与 gzip_min_length 同口径）"

wh_step "7/8 同步 vhost"
CONF_SRC="$WS/deploy/xiaozhai/$CONF_NAME"
BROTLI_SNIPPET="$WS/deploy/xiaozhai/brotli.conf"

# 容器里 nginx -t；拿不到 docker / 容器时返回 0（判不了就不拦，交给 nginx_reload 决定）
conf_ok() {
  command -v docker >/dev/null 2>&1 || return 0
  docker exec "$CONTAINER" nginx -t >/dev/null 2>&1
}
# brotli 是第三方模块：没编就写这些指令会让 nginx -t 失败，所以先问容器
brotli_supported() {
  command -v docker >/dev/null 2>&1 || return 1
  docker exec "$CONTAINER" nginx -V 2>&1 | grep -qi brotli
}

if [ -f "$CONF_SRC" ] && [ -d "$CONF_DIR" ]; then
  CONF_NEXT=$(mktemp)
  cp "$CONF_SRC" "$CONF_NEXT"
  if [ -f "$BROTLI_SNIPPET" ] && brotli_supported; then
    # 插到 server 块的最后一个 } 之前：vhost 只有一个 server 块，brotli 指令必须留在块内，
    # 否则会变成 http 级默认值，连带影响 zhai-demo-router 里的 music-player / ui 两个站点。
    node -e '
      const fs = require("fs");
      const [conf, snip] = process.argv.slice(1);
      const text = fs.readFileSync(conf, "utf8");
      const cut = text.lastIndexOf("}");
      if (cut < 0) { console.error("[vhost] 找不到 server 块的结束花括号"); process.exit(1); }
      fs.writeFileSync(conf, text.slice(0, cut) + "\n" + fs.readFileSync(snip, "utf8") + text.slice(cut));
    ' "$CONF_NEXT" "$BROTLI_SNIPPET" || wh_die "brotli 片段插入失败，vhost 未改动"
    wh_log "容器支持 ngx_brotli：已追加 brotli.conf"
  else
    wh_log "容器没有 ngx_brotli：只用 gzip_static（文本仍然走预压缩，只是没有 brotli）"
  fi

  if cmp -s "$CONF_NEXT" "$CONF_DIR/$CONF_NAME"; then
    rm -f "$CONF_NEXT"
    wh_log "vhost 无变化：静态文件发布不需要 reload nginx"
  else
    [ -f "$CONF_DIR/$CONF_NAME" ] && cp -a "$CONF_DIR/$CONF_NAME" "$CONF_DIR/$CONF_NAME.bak-$STAMP" || true
    install -m 644 "$CONF_NEXT" "$CONF_DIR/$CONF_NAME"
    rm -f "$CONF_NEXT"
    # 先 -t 再 reload：坏配置不能留在线上（否则容器下次重启会直接起不来）
    if ! conf_ok; then
      if [ -f "$CONF_DIR/$CONF_NAME.bak-$STAMP" ]; then
        cp -a "$CONF_DIR/$CONF_NAME.bak-$STAMP" "$CONF_DIR/$CONF_NAME"
      else
        rm -f "$CONF_DIR/$CONF_NAME"
      fi
      wh_die "nginx -t 不通过：已回滚 vhost（线上仍用旧配置），请修 deploy/xiaozhai 下的配置再发"
    fi
    nginx_reload "$CONTAINER"
    wh_log "vhost 已更新（旧版备份 .bak-$STAMP）"
  fi
else
  wh_log "WARN: 仓库里没有 deploy/xiaozhai/$CONF_NAME，本轮只更新静态文件"
fi

wh_step "8/8 线上自校验"
# 先落盘再 grep，不要把 curl 直接接 grep -q：
# pipefail + grep -q 命中即退会让 curl 报 "Failure writing output to destination"（exit 23），
# 整条 if 被判失败——线上明明已经发布成功，却把作业标红。
#
# 同理，**入口的短时抖动也不该判死发布**：2026-12-02 两次作业（本仓 12:40、ui 12:42）
# 分别撞上 frp 隧道重连窗口，一次是 `curl: (92) HTTP/2 stream ... INTERNAL_ERROR`，
# 一次是 502；重新入队后同一个 sha 一次通过。真挂了的话四次也拿不到 200，所以
# 自校验统一走「强制 HTTP/1.1 + 有限次重试」，重试完仍失败才算真失败。
VERIFY_TMP=$(mktemp -d)
trap 'rm -rf "$VERIFY_TMP"' EXIT

# --http1.1：入口的 HTTP/2 在重连窗口会直接 INTERNAL_ERROR（curl exit 92），换 1.1 绕开；
# --retry-all-errors：连 502/5xx 一起重试（默认只重试连接层错误），共 5 次尝试。
verify_curl() {
  curl -fsS --http1.1 --retry 4 --retry-delay 2 --retry-all-errors --max-time 25 "$@"
}

# http_status 失败时输出 000（见 lib/common.sh）；这里按「4 次内拿到 200」重试，
# 其它状态码不掩盖——重试完原样交给下面的断言，404 该红还是红。
verify_status() {
  local code="" i
  for i in 1 2 3 4; do
    code=$(http_status "$1")
    [ "$code" = "200" ] && break
    sleep 2
  done
  printf '%s' "$code"
}

verify_curl "https://$SITE_HOST/build.json?nocache=$STAMP" -o "$VERIFY_TMP/build.json"
remote_build=$(node -e 'const fs=require("fs");try{process.stdout.write(String(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).buildId||""))}catch{process.stdout.write("")}' "$VERIFY_TMP/build.json")
if [ "$remote_build" != "$WH_BUILD_ID" ]; then
  wh_die "线上 build.json 不是本次构建（期望 $WH_BUILD_ID，实际 ${remote_build:-空}）"
fi

verify_curl "https://$SITE_HOST/sw.js?nocache=$STAMP" -o "$VERIFY_TMP/sw.js"
if ! grep -q "const VERSION = \"$WH_BUILD_ID\";" "$VERIFY_TMP/sw.js"; then
  wh_die "线上 sw.js 的 VERSION 不是本次 build-id"
fi

verify_curl "https://$SITE_HOST/?nocache=$STAMP" -o "$VERIFY_TMP/index.html"
if ! grep -q "name=\"build-id\" content=\"$WH_BUILD_ID\"" "$VERIFY_TMP/index.html"; then
  wh_die "线上首页的 build-id meta 不是本次构建"
fi
code=$(verify_status "https://$SITE_HOST/")
[ "$code" = "200" ] || wh_die "线上首页 HTTP $code"
mcode=$(verify_status "https://$SITE_HOST/manifest.webmanifest")
[ "$mcode" = "200" ] || wh_die "线上 manifest HTTP $mcode"
ccode=$(verify_status "https://$SITE_HOST/host-check.html")
[ "$ccode" = "200" ] || wh_die "线上 host-check.html HTTP $ccode"

# 压缩自校验：gzip_static 生效时响应是「有 Content-Length 的 gzip」，不是 chunked 的实时压缩。
# 这里只对 gzip 断言（brotli 取决于容器模块，存在与否都不该让发布失败），
# Content-Length 缺失只告警——文件已发出去了，回滚比留个警告更贵。
COMP_HEAD=$(verify_curl -o /dev/null -D - -H 'Accept-Encoding: gzip' \
  "https://$SITE_HOST/css/app.css?nocache=$STAMP" | tr -d '\r')
if ! printf '%s\n' "$COMP_HEAD" | grep -qi '^content-encoding: *gzip'; then
  wh_die "线上文本资源没有 gzip（检查 deploy/xiaozhai 的 gzip / gzip_static 与第 6 步预压缩产物）"
fi
if ! printf '%s\n' "$COMP_HEAD" | grep -qi '^content-length:'; then
  wh_log "WARN: gzip 响应没有 Content-Length——.gz 可能没生成，线上走的是实时压缩（能用但费 CPU）"
fi

mkdir -p "$WH_HOME/state"
WH_OUT="$WH_HOME/state/$WH_PROJECT.last-deploy.json" node -e 'const fs=require("fs"),path=require("path"),o=process.env.WH_OUT;fs.mkdirSync(path.dirname(o),{recursive:true});fs.writeFileSync(o,JSON.stringify({buildId:process.env.WH_BUILD_ID,commit:process.env.WH_SHA,host:process.env.SITE_HOST,at:new Date().toISOString()},null,2)+"\n")'

wh_step "发布完成：https://$SITE_HOST/ → build $WH_BUILD_ID"

#!/usr/bin/env bash
# markdown-editor.sh — 墨匣 XNote（纯静态 PWA）发布流水线
#
# 唯一真源：应用仓库 deploy/webhook/markdown-editor.sh
# 安装位置：xiaozhai-dev-webhook 仓库 projects/markdown-editor.sh（内容保持一致，别两边各改一份）
#
# 触发：push 到 xiaozhai-dev/markdown-editor 的 main（webhookd 校验 HMAC 后入队，worker 串行执行）
# 产物：https://markdown.xiaozhai.dev
# 落地：mf01 ~/zhai-demo/nginx/html/markdown-editor（容器 zhai-demo-router 的 www 目录）
#
# 步骤（与 docs/发布与运维.md 一一对应）：
#   1 同步仓库
#   2 门禁：node scripts/check.mjs && node scripts/verify.mjs
#   3 注入 build-id（scripts/inject-build-id.mjs，幂等）
#   4 备份线上当前版本
#   5 原子 rsync（--delete，发布后线上 == 本次 commit 的 web/）
#   6 同步 vhost（只在内容变化时 reload）
#   7 线上自校验：build.json / sw.js VERSION / 首页 meta / manifest / host-check
#
# 为什么门禁用仓库自带的 scripts/*.mjs，而不是 lib/verify-static.sh：
#   本地开发跑的是同一条命令（npm test），线上就没有「另一套判断」；
#   注入同理用 scripts/inject-build-id.mjs —— 它幂等，作业被重跑也不会叠出脏数据。
#
# 可用覆盖（排障 / 预发用）：LIVE_DIR CONF_DIR CONF_NAME CONTAINER SITE_HOST WORKSPACE
# 手工 dry-run（只构建不发布，在 mf01 上）：
#   WH_DRY_RUN=1 WH_HOME=$HOME/webhook WH_PROJECT=markdown-editor \
#   WH_REPO=xiaozhai-dev/markdown-editor WH_REF=refs/heads/main \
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
SITE_HOST="${SITE_HOST:-markdown.xiaozhai.dev}"
WS="${WORKSPACE:-$WH_HOME/workspaces/markdown-editor}"
BACKUP_DIR="$WH_HOME/state/backups"
STAMP=$(date -u +%Y%m%dT%H%M%SZ)

wh_step "1/7 同步仓库（$WH_REPO @ ${WH_SHA:0:7}）"
sync_repo "$WS" "$WH_REPO_URL" "$WH_REF" "$WH_SHA" 1

wh_step "2/7 门禁：语法 + 静态站契约"
command -v node >/dev/null 2>&1 || wh_die "PATH 里没有 node（systemd 单元应指向 ~/opt/node22/bin）"
( cd "$WS" && node scripts/check.mjs && node scripts/verify.mjs )

wh_step "3/7 注入 build-id（$WH_BUILD_ID）"
( cd "$WS" && node scripts/inject-build-id.mjs --root web --build-id "$WH_BUILD_ID" --commit "$WH_SHA" )

if [ "$WH_DRY_RUN" = "1" ]; then
  wh_step "dry-run：跳过发布，产物留在 $WS/web"
  cat "$WS/web/build.json"
  grep -m1 '^const VERSION' "$WS/web/sw.js" || true
  grep -m1 'name="build-id"' "$WS/web/index.html" || true
  exit 0
fi

wh_step "4/7 备份线上当前版本"
mkdir -p "$BACKUP_DIR"
if [ -d "$LIVE_DIR" ] && [ -n "$(ls -A "$LIVE_DIR" 2>/dev/null)" ]; then
  tar -czf "$BACKUP_DIR/markdown-editor-$STAMP.tar.gz" -C "$LIVE_DIR" .
  # 只留最近 10 份：回滚窗口够用，磁盘不会被历史版本吃满
  ls -1t "$BACKUP_DIR"/markdown-editor-*.tar.gz 2>/dev/null | tail -n +11 | xargs -r rm -f
  wh_log "备份：$BACKUP_DIR/markdown-editor-$STAMP.tar.gz"
else
  wh_log "线上目录为空或不存在，跳过备份（首次发布）"
fi

wh_step "5/7 发布到 $LIVE_DIR"
mkdir -p "$LIVE_DIR"
rsync -a --delete --chmod=D755,F644 "$WS/web/" "$LIVE_DIR/"
wh_log "已写入 $(find "$LIVE_DIR" -type f | wc -l) 个文件"

wh_step "6/7 同步 vhost"
CONF_SRC="$WS/deploy/xiaozhai/$CONF_NAME"
if [ -f "$CONF_SRC" ] && [ -d "$CONF_DIR" ]; then
  if cmp -s "$CONF_SRC" "$CONF_DIR/$CONF_NAME"; then
    wh_log "vhost 无变化：静态文件发布不需要 reload nginx"
  else
    [ -f "$CONF_DIR/$CONF_NAME" ] && cp -a "$CONF_DIR/$CONF_NAME" "$CONF_DIR/$CONF_NAME.bak-$STAMP" || true
    install -m 644 "$CONF_SRC" "$CONF_DIR/$CONF_NAME"
    nginx_reload "$CONTAINER"
    wh_log "vhost 已更新（旧版备份 .bak-$STAMP）"
  fi
else
  wh_log "WARN: 仓库里没有 deploy/xiaozhai/$CONF_NAME，本轮只更新静态文件"
fi

wh_step "7/7 线上自校验"
# 先落盘再 grep，不要把 curl 直接接 grep -q：
# pipefail + grep -q 命中即退会让 curl 报 "Failure writing output to destination"（exit 23），
# 整条 if 被判失败——线上明明已经发布成功，却把作业标红。
VERIFY_TMP=$(mktemp -d)
trap 'rm -rf "$VERIFY_TMP"' EXIT

curl -fsS --max-time 25 "https://$SITE_HOST/build.json?nocache=$STAMP" -o "$VERIFY_TMP/build.json"
remote_build=$(node -e 'const fs=require("fs");try{process.stdout.write(String(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).buildId||""))}catch{process.stdout.write("")}' "$VERIFY_TMP/build.json")
if [ "$remote_build" != "$WH_BUILD_ID" ]; then
  wh_die "线上 build.json 不是本次构建（期望 $WH_BUILD_ID，实际 ${remote_build:-空}）"
fi

curl -fsS --max-time 25 "https://$SITE_HOST/sw.js?nocache=$STAMP" -o "$VERIFY_TMP/sw.js"
if ! grep -q "const VERSION = \"$WH_BUILD_ID\";" "$VERIFY_TMP/sw.js"; then
  wh_die "线上 sw.js 的 VERSION 不是本次 build-id"
fi

curl -fsS --max-time 25 "https://$SITE_HOST/?nocache=$STAMP" -o "$VERIFY_TMP/index.html"
if ! grep -q "name=\"build-id\" content=\"$WH_BUILD_ID\"" "$VERIFY_TMP/index.html"; then
  wh_die "线上首页的 build-id meta 不是本次构建"
fi
code=$(http_status "https://$SITE_HOST/")
[ "$code" = "200" ] || wh_die "线上首页 HTTP $code"
mcode=$(http_status "https://$SITE_HOST/manifest.webmanifest")
[ "$mcode" = "200" ] || wh_die "线上 manifest HTTP $mcode"
ccode=$(http_status "https://$SITE_HOST/host-check.html")
[ "$ccode" = "200" ] || wh_die "线上 host-check.html HTTP $ccode"

mkdir -p "$WH_HOME/state"
WH_OUT="$WH_HOME/state/$WH_PROJECT.last-deploy.json" node -e 'const fs=require("fs"),path=require("path"),o=process.env.WH_OUT;fs.mkdirSync(path.dirname(o),{recursive:true});fs.writeFileSync(o,JSON.stringify({buildId:process.env.WH_BUILD_ID,commit:process.env.WH_SHA,host:process.env.SITE_HOST,at:new Date().toISOString()},null,2)+"\n")'

wh_step "发布完成：https://$SITE_HOST/ → build $WH_BUILD_ID"

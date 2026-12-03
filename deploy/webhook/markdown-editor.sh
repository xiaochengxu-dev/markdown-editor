#!/usr/bin/env bash
# markdown-editor.sh — 墨匣 XNote（纯静态 PWA）发布流水线
#
# 触发：push 到 xiaochengxu-dev/markdown-editor 的 main
# 产物：https://markdown-editor.xiaochengxu.dev
# 落地：香港 /srv/sites/xiaochengxu/markdown-editor/releases/<build-id> + current
#
# 步骤：同步 → 门禁 → 注入 build-id → 预压缩 → rsync 香港 → 线上自校验
set -euo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=lib/common.sh
. "$HERE/lib/common.sh"
# shellcheck source=lib/deploy-hk.sh
. "$HERE/lib/deploy-hk.sh"

export PATH="$HOME/opt/node22/bin:$PATH"

SITE_HOST="${SITE_HOST:-markdown-editor.xiaochengxu.dev}"
WS="${WORKSPACE:-$WH_HOME/workspaces/markdown-editor}"
STAMP=$(date -u +%Y%m%dT%H%M%SZ)

wh_step "1/6 同步仓库（$WH_REPO @ ${WH_SHA:0:7}）"
sync_repo "$WS" "$WH_REPO_URL" "$WH_REF" "$WH_SHA" 1

wh_step "2/6 门禁：语法 + 静态站契约"
command -v node >/dev/null 2>&1 || wh_die "PATH 里没有 node（应在 ~/opt/node22/bin）"
( cd "$WS" && node scripts/check.mjs && node scripts/verify.mjs )

wh_step "3/6 合并同源 CSS + 注入 build-id（$WH_BUILD_ID）"
bundle_same_origin_css "$WS/web"
# 用本仓自带注入器：它同时写 build.json / sw.js VERSION / 页面 meta / 资源 ?v=<build-id>，
# 并且本地 `--dry-run` 跑的就是这条路径（口径一致，见 docs/参考与取舍.md）。
( cd "$WS" && node scripts/inject-build-id.mjs --root web --build-id "$WH_BUILD_ID" --commit "$WH_SHA" )

if [ "$WH_DRY_RUN" = "1" ]; then
  wh_step "dry-run：跳过发布，产物留在 $WS/web"
  cat "$WS/web/build.json"
  exit 0
fi

wh_step "4/6 预压缩文本资源"
python3 "$HERE/lib/precompress.py" "$WS/web"

wh_step "5/6 发布到香港"
deploy_hk_static "$WS/web" "markdown-editor" "$WH_BUILD_ID"

wh_step "6/6 线上自校验"
VERIFY_TMP=$(mktemp -d)
trap 'rm -rf "$VERIFY_TMP"' EXIT

verify_curl() {
  curl -fsS --http1.1 --retry 4 --retry-delay 2 --retry-all-errors --max-time 25 "$@"
}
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
[ "$remote_build" = "$WH_BUILD_ID" ] || wh_die "线上 build.json 不是本次构建（期望 $WH_BUILD_ID，实际 ${remote_build:-空}）"

verify_curl "https://$SITE_HOST/sw.js?nocache=$STAMP" -o "$VERIFY_TMP/sw.js"
grep -q "const VERSION = \"$WH_BUILD_ID\";" "$VERIFY_TMP/sw.js" || wh_die "线上 sw.js 的 VERSION 不是本次 build-id"

verify_curl "https://$SITE_HOST/?nocache=$STAMP" -o "$VERIFY_TMP/index.html"
grep -q "name=\"build-id\" content=\"$WH_BUILD_ID\"" "$VERIFY_TMP/index.html" || wh_die "线上首页 build-id meta 不是本次构建"

for p in / /manifest.webmanifest /host-check.html; do
  code=$(verify_status "https://$SITE_HOST$p")
  [ "$code" = "200" ] || wh_die "https://$SITE_HOST$p -> HTTP $code"
done

# 缓存四层 + gzip/br 双命中（探针自动挑，见 lib/common.sh 的 pick_probe）
assert_static_delivery "$SITE_HOST" "$WH_BUILD_ID" /css/app.css "$WS/web" /

mkdir -p "$WH_HOME/state"
python3 - "$WH_HOME/state/$WH_PROJECT.last-deploy.json" "$WH_BUILD_ID" "$WH_SHA" "$SITE_HOST" <<'PY'
import json, sys, time
path, bid, sha, host = sys.argv[1:5]
with open(path, "w", encoding="utf-8") as f:
    json.dump({"buildId": bid, "commit": sha, "host": host,
               "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}, f, indent=2)
    f.write("\n")
PY
wh_step "发布完成：https://$SITE_HOST/ → build $WH_BUILD_ID"

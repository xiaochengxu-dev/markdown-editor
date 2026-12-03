#!/usr/bin/env node
/**
 * scripts/inject-build-id.mjs — 发布时给静态站注入「这一次构建」的身份（零依赖，Node 18+）
 *
 * 为什么需要它：
 *   本站文件名不带内容哈希，发布时间又由 rsync 覆盖，浏览器（以及 SW 的缓存优先导航）
 *   完全可能继续跑上一版。页面必须能自己回答「我是哪一次构建」，
 *   前端才能拿 /build.json 与 <meta name="build-id"> 比对，决定是否提示/自动刷新。
 *
 * 注入三处（与 docs/发布与运维.md、deploy/webhook/markdown-editor.sh 的口径一致）：
 *   1. web/build.json    {buildId, commit, commitShort, builtAt}（服务端 no-store，SW 不拦截）
 *   2. web/sw.js         const VERSION = "<buildId>"  → 缓存名随发布变，旧缓存 activate 时清掉
 *   3. web/*.html        <meta name="build-id" content="<buildId>">
 *                        以及页面里本地 css/js/图片引用补上 ?v=<buildId>
 *
 * 为什么第 3 条多了 ?v=：站内资源没有内容哈希，不带版本号就只能吃 nginx 的 7 天缓存，
 * 发布后表现为「新页面 + 旧样式/旧脚本」，而且 build-id 换版也救不回来。
 * 带上 ?v= 才命中一年 immutable，换 build 就是换 URL。补不全直接失败，不静默上线。
 *（其它站点由 webhook 的共享注入器做同一件事；本仓按 docs/参考与取舍.md 的取舍
 * 保留这份 Node 实现，好处是本地 `--dry-run` 看到的就是线上会得到的东西。）
 *
 * 幂等：同一个 buildId 重复执行，内容不变、退出码仍是 0。发布流水线偶尔会被重跑
 *（GitHub 重投 / 手工 requeue），幂等是它敢重试的前提。
 *
 * 用法（本地预演时务必加 --dry-run，不要改工作区里的 web/）：
 *   node scripts/inject-build-id.mjs                     # 默认 root=web，自动取 UTC 时间 + git 短 sha
 *   node scripts/inject-build-id.mjs --dry-run           # 只打印将要改什么
 *   node scripts/inject-build-id.mjs --build-id 20261201T031858Z-16d9e0c
 *   node scripts/inject-build-id.mjs --root D:\\tmp\\web --build-id manual-20261201T031858Z
 */
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(fileURLToPath(new URL("..", import.meta.url)));

function arg(name, fallback = "") {
  const argv = process.argv.slice(2);
  const i = argv.indexOf("--" + name);
  if (i === -1) return fallback;
  const value = argv[i + 1];
  return value && !value.startsWith("--") ? value : fallback;
}

const DRY_RUN = process.argv.includes("--dry-run");
const ROOT = resolve(arg("root", join(REPO, "web")));
const EXPLICIT_ID = arg("build-id");
const EXPLICIT_COMMIT = arg("commit");

/** 取 git 短 sha：优先 --commit / GITHUB_SHA（CI 里 git 可能不可用），最后才问 git。 */
function resolveCommit() {
  if (EXPLICIT_COMMIT) return EXPLICIT_COMMIT;
  if (process.env.GITHUB_SHA) return process.env.GITHUB_SHA;
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    console.warn("[inject] 拿不到 git commit（不在仓库内或没有 git），commit 记为空串。");
    return "";
  }
}

/** buildId 形状：20261201T031858Z-16d9e0c（UTC 秒级时间 + 7 位短 sha）。 */
function makeBuildId(commit) {
  if (EXPLICIT_ID) return EXPLICIT_ID;
  const iso = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const stamp = iso.replace(/[-:]/g, "");
  return stamp + "-" + (commit.slice(0, 7) || "nogit");
}

const commit = resolveCommit();
const buildId = makeBuildId(commit);
if (!/^[0-9A-Za-z._-]+$/.test(buildId)) {
  console.error("[inject] buildId 含不安全字符（只允许 A-Z a-z 0-9 . _ -）：" + buildId);
  process.exit(1);
}

const builtAt = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
// 五个字段是全站统一 schema（.github/docs/webapp-spec.md WEB-44）：
// repo 少了，跨站比对/排障时就得靠猜「这个 build 是哪来的」。
const buildJson = {
  buildId,
  commit,
  commitShort: commit.slice(0, 7),
  builtAt,
  repo: "xiaochengxu-dev/markdown-editor",
};

async function readText(file) {
  return fs.readFile(file, "utf8");
}

async function writeIfChanged(file, next, label) {
  const before = await readText(file).catch(() => null);
  if (before === next) {
    console.log("  = " + label + "（无变化）");
    return false;
  }
  if (!DRY_RUN) await fs.writeFile(file, next, "utf8");
  console.log("  ~ " + label + (DRY_RUN ? "（dry-run 未写入）" : ""));
  return true;
}

console.log("[inject] build-id  " + buildId);
console.log("[inject] root      " + ROOT + (DRY_RUN ? "（dry-run）" : ""));

try {
  await fs.access(ROOT);
} catch {
  console.error("[inject] 站点目录不存在：" + ROOT);
  process.exit(1);
}

let changes = 0;

// 1) build.json —— 每次发布都重写，保证 commit/builtAt 与 buildId 同源
const buildPath = join(ROOT, "build.json");
const buildText = JSON.stringify(buildJson, null, 2) + "\n";
if (await writeIfChanged(buildPath, buildText, "web/build.json")) changes += 1;

// 2) sw.js —— 只改那一整行，避免正则跨行误伤；找不到就报错（静默跳过会让缓存永不更新）
const swPath = join(ROOT, "sw.js");
let swText;
try {
  // 去掉 BOM：Windows 编辑器偶尔会写 UTF-8 BOM，而 VERSION 行用 ^ 锚定，
  // BOM 会让「找不到 VERSION」变成发布失败（其实文件是对的）。
  swText = (await readText(swPath)).replace(/^\uFEFF/, "");
} catch {
  console.error("[inject] 缺少 web/sw.js：Service Worker 是离线与版本切换的前提，不能跳过注入。");
  process.exit(1);
}
const versionRe = /^const VERSION = "[^"]*";$/m;
if (!versionRe.test(swText)) {
  console.error('[inject] web/sw.js 里没有形如 const VERSION = "..."; 的独立一行，拒绝猜测。');
  process.exit(1);
}
const nextSw = swText.replace(versionRe, 'const VERSION = "' + buildId + '";');
if (await writeIfChanged(swPath, nextSw, "web/sw.js VERSION")) changes += 1;

// 3) 页面 meta —— 已有就换值；没有就补在 <head> 后（host-check / offline 也要能自证版本）
const metaRe = /<meta\s+name=["']build-id["']\s+content=["'][^"']*["']\s*\/?>/i;
const htmlNames = (await fs.readdir(ROOT)).filter((name) => name.endsWith(".html")).sort();
if (htmlNames.length === 0) {
  console.error("[inject] web/ 下没有任何 .html，站点不完整。");
  process.exit(1);
}
for (const name of htmlNames) {
  const file = join(ROOT, name);
  const text = await readText(file);
  let next;
  if (metaRe.test(text)) {
    next = text.replace(metaRe, '<meta name="build-id" content="' + buildId + '" />');
  } else {
    const head = text.match(/<head[^>]*>/i);
    if (!head) {
      console.warn("  ! " + name + " 没有 <head>，跳过 build-id 注入");
      continue;
    }
    next = text.replace(head[0], head[0] + '\n<meta name="build-id" content="' + buildId + '" />');
  }
  if (await writeIfChanged(file, next, "web/" + name + " meta")) changes += 1;
}

// 3.5) 页面资源版本化：本地 css/js/图片引用补 ?v=<buildId>
//      外链 / data: / 锚点不动；已经带查询串的（含占位符）不动。
const assetRe = /(\b(?:src|href)=)(["'])([^"']+)\2/gi;
const ASSET_EXT = /\.(?:css|js|png|jpe?g|svg|ico|webp|woff2?)$/i;
const EXTERNAL_RE = /^(?:https?:|\/\/|data:|mailto:|tel:|#)/i;
for (const name of htmlNames) {
  const file = join(ROOT, name);
  const text = await readText(file);
  const next = text.replace(assetRe, (all, pre, quote, url) => {
    if (EXTERNAL_RE.test(url) || url.includes("?") || url.includes("#")) return all;
    if (!ASSET_EXT.test(url)) return all;
    return pre + quote + url + "?v=" + buildId + quote;
  });
  if (await writeIfChanged(file, next, "web/" + name + " 资源 ?v=")) changes += 1;
}

// 3.6) manifest 里的图标/截图也带 ?v=<buildId>
//      HTML 的 <link rel=icon> 版本化了，但安装器读的是 manifest 里那几个 src；
//      不版本化的话改图标后「已装到桌面」的图标最多旧 7 天（规范 WEB-50）。
for (const name of await fs.readdir(ROOT)) {
  if (!name.endsWith(".webmanifest")) continue;
  const file = join(ROOT, name);
  let data;
  try {
    data = JSON.parse(await readText(file));
  } catch {
    continue;
  }
  let touched = false;
  for (const key of ["icons", "screenshots"]) {
    for (const item of data[key] || []) {
      if (!item || typeof item.src !== "string" || !item.src) continue;
      const base = item.src.replace(/[?&]v=[^&]*/, "").replace(/\?$/, "");
      const next = base + (base.includes("?") ? "&" : "?") + "v=" + buildId;
      if (next !== item.src) {
        item.src = next;
        touched = true;
      }
    }
  }
  if (touched && (await writeIfChanged(file, JSON.stringify(data, null, 2) + "\n", "web/" + name + " 图标 ?v="))) {
    changes += 1;
  }
}

// 4) 写回后自证：发布脚本会紧接着 rsync，注入错了必须在这里就失败
if (!DRY_RUN) {
  const finalSw = await readText(swPath);
  if (!finalSw.includes('const VERSION = "' + buildId + '";')) {
    console.error("[inject] 自检失败：sw.js 的 VERSION 没有变成 " + buildId);
    process.exit(1);
  }
  const finalBuild = JSON.parse(await readText(buildPath));
  if (finalBuild.buildId !== buildId) {
    console.error("[inject] 自检失败：build.json 的 buildId 不是 " + buildId);
    process.exit(1);
  }
  const index = await readText(join(ROOT, "index.html"));
  if (!index.includes('name="build-id" content="' + buildId + '"')) {
    console.error("[inject] 自检失败：index.html 没有本次 build-id（前端将无法发现新版本）");
    process.exit(1);
  }
  // 资源版本化自检：漏一个就等于那一个资源继续吃 7 天缓存
  const missing = [];
  for (const name of htmlNames) {
    const text = await readText(join(ROOT, name));
    for (const m of text.matchAll(/(?:src|href)=["']([^"']+)["']/gi)) {
      const url = m[1];
      if (EXTERNAL_RE.test(url) || !ASSET_EXT.test(url.split("?")[0])) continue;
      if (!url.includes("?v=")) missing.push(name + ": " + url);
    }
  }
  if (missing.length > 0) {
    console.error("[inject] 自检失败：这些本地资源没带 ?v=（会吃 7 天缓存）：");
    for (const item of missing.slice(0, 10)) console.error("  " + item);
    process.exit(1);
  }
}

console.log("[inject] 完成：" + changes + " 个文件有变化" + (DRY_RUN ? "（dry-run，磁盘未动）" : "") + "。");

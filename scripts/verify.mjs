#!/usr/bin/env node
/**
 * scripts/verify.mjs — 静态站发布门禁（零依赖，Node 18+）
 *
 * 为什么要有它：本仓库没有构建步骤，线上就是 git 里的 web/ 原样 rsync 过去。
 * 没有编译期兜底，一个拼错的资源路径、一个写了外链的 CSS、一个尺寸对不上的图标，
 * 要等到用户打开页面才发现。这些错误都能在发布前用文件系统 + 正则查出来，
 * 所以把它们做成门禁：任何一条不过，deploy/webhook/markdown-editor.sh 直接拒绝发布。
 *
 * 检查项（与 docs/发布与运维.md、.github/workflows/ci.yml 一一对应）：
 *   1. 必需文件存在（页面、脚本、样式、图标、manifest、SW、vendored 资源）
 *   2. manifest 合法、x_shell 契约与文档一致、icon 声明尺寸与 PNG 实际像素一致
 *   3. sw.js 的预缓存清单（CORE）里的文件全部存在
 *   4. web/ 不引用外网资源（src/href/@import/url()/fetch/importScripts…）
 *   5. index.html 带 build-id meta 与全部预期脚本/样式
 *   6. 没有登录/账号/密码/令牌等登录态痕迹（本项目明确不做账号体系）
 *   7. HTML 里引用的相对资源必须真实存在
 *   8. build.json 若存在必须合法（发布时才生成，本地缺失只警告）
 *
 * 产物口径：失败 → 退出码 1；只有警告 → 退出码 0。
 * 用法：node scripts/verify.mjs
 */
import { promises as fs } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(fileURLToPath(new URL("..", import.meta.url)));
const WEB = join(REPO, "web");
const DOC_PERMS = join(REPO, "docs", "XShell接入.md");

/** manifest 里允许声明的 x_shell 权限：与 docs/XShell接入.md、README「装进 XShell」逐字一致。 */
const EXPECTED_PERMS = ["clipboard", "fs.dir.external", "notify", "window.frameless", "net.fetch"];

/** 站点必需文件。少一个页面就少一条能力，所以宁可发布失败也不静默。 */
const REQUIRED = [
  "web/index.html",
  "web/host-check.html",
  "web/offline.html",
  "web/manifest.webmanifest",
  "web/sw.js",
  "web/css/app.css",
  "web/css/editor.css",
  "web/css/print.css",
  "web/js/host.js",
  "web/js/shell-mock.js",
  "web/js/store.js",
  "web/js/remote.js",
  "web/js/sync.js",
  "web/js/editor.js",
  "web/js/library.js",
  "web/js/app.js",
  "web/js/pwa.js",
  "web/js/host-check.js",
  "web/icons/icon.svg",
  "web/icons/favicon.ico",
  "web/icons/icon-192.png",
  "web/icons/icon-512.png",
  "web/icons/icon-maskable-512.png",
  "web/icons/apple-touch-icon.png",
  "web/vendor/xui/css/xui.css",
  "web/vendor/xui/js/xui.js",
  "web/vendor/vditor/dist/index.min.js",
  "web/vendor/vditor/dist/index.css",
  "web/vendor/vditor/dist/method.min.js",
  "web/vendor/vditor/dist/js/lute/lute.min.js",
  "web/vendor/vditor/dist/js/i18n/zh_CN.js",
  "web/vendor/vditor/dist/js/icons/ant.js",
];

/**
 * index.html 必须引用的样式与脚本（顺序不校验，只校验「有没有引」）。
 *
 * XUI 是平铺引用的（tokens → reset → motion → layout → components → responsive），
 * 刻意不再走 vendor/xui/css/xui.css 的 @import：那会多一个串行往返。
 * 门禁因此盯着这 6 个文件，而不是那个只含 @import 的入口文件。
 */
const EXPECTED_STYLES = [
  "./vendor/xui/css/tokens.css",
  "./vendor/xui/css/reset.css",
  "./vendor/xui/css/motion.css",
  "./vendor/xui/css/layout.css",
  "./vendor/xui/css/components.css",
  "./vendor/xui/css/responsive.css",
  "./vendor/vditor/dist/index.css",
  "./css/app.css",
  "./css/editor.css",
  "./css/print.css",
];
const EXPECTED_SCRIPTS = [
  "./vendor/xui/js/theme.js",
  "./vendor/xui/js/i18n.js",
  "./vendor/xui/js/icons.js",
  "./vendor/xui/js/components.js",
  "./vendor/xui/js/xui.js",
  "./vendor/vditor/dist/index.min.js",
  "./js/host.js",
  "./js/shell-mock.js",
  "./js/store.js",
  "./js/remote.js",
  "./js/sync.js",
  "./js/editor.js",
  "./js/library.js",
  "./js/app.js",
  "./js/pwa.js",
];

const failures = [];
const warnings = [];
const fail = (where, message) => failures.push({ where, message });
const warn = (where, message) => warnings.push({ where, message });
const rel = (p) => relative(REPO, p).split(sep).join("/");

async function readText(p) {
  return fs.readFile(p, "utf8");
}
async function exists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}
async function isFile(p) {
  try {
    return (await fs.stat(p)).isFile();
  } catch {
    return false;
  }
}
async function walk(dir, out = []) {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      await walk(abs, out);
    } else {
      out.push(abs);
    }
  }
  return out;
}

let sectionNo = 0;
function section(title) {
  sectionNo += 1;
  console.log("");
  console.log("[verify] " + sectionNo + ". " + title);
}
function okLine(message) {
  console.log("  ok   " + message);
}

/* ───────────────────────── 1. 必需文件 ───────────────────────── */
async function checkRequired() {
  section("必需文件");
  let missing = 0;
  for (const item of REQUIRED) {
    if (await isFile(join(REPO, item))) continue;
    missing += 1;
    fail(item, "缺少文件");
  }
  if (missing === 0) okLine(REQUIRED.length + " 个必需文件齐全");
  else console.log("  缺少 " + missing + " / " + REQUIRED.length + " 个文件");
}

/* ───────────────────────── 2. manifest + 图标 ───────────────────────── */
function pngSize(buf) {
  // PNG 前 8 字节是签名，IHDR 从第 12 字节开始：宽/高各 4 字节大端。
  // 自己读而不是装 pngjs：门禁必须零依赖，才能在 CI 与 mf01 上原地跑。
  if (buf.length < 33) return null;
  if (buf.toString("ascii", 1, 4) !== "PNG") return null;
  if (buf.toString("ascii", 12, 16) !== "IHDR") return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

async function checkManifest() {
  section("manifest 与 x_shell 契约");
  const manifestPath = join(WEB, "manifest.webmanifest");
  if (!(await isFile(manifestPath))) {
    fail("web/manifest.webmanifest", "文件不存在，无法校验（XShell 安装时读的就是它）");
    return;
  }
  let manifest;
  try {
    manifest = JSON.parse((await readText(manifestPath)).replace(/^\uFEFF/, ""));
  } catch (err) {
    fail("web/manifest.webmanifest", "不是合法 JSON：" + err.message);
    return;
  }

  for (const key of ["name", "short_name", "lang", "start_url", "scope", "display", "theme_color", "background_color"]) {
    if (!manifest[key]) fail("web/manifest.webmanifest", "缺少字段 " + key);
  }
  if (manifest.start_url !== "./") fail("web/manifest.webmanifest", 'start_url 必须是 "./"（相对部署，子路径也能装）');
  if (manifest.scope !== "./") fail("web/manifest.webmanifest", 'scope 必须是 "./"');

  const shell = manifest.x_shell;
  if (!shell || typeof shell !== "object") {
    fail("web/manifest.webmanifest", "缺少 x_shell 块（XShell 靠它做权限上限）");
  } else {
    if (shell.min_shell_version !== "0.2") {
      fail("web/manifest.webmanifest", 'x_shell.min_shell_version 必须是 "0.2"，实际 ' + JSON.stringify(shell.min_shell_version));
    }
    const perms = Array.isArray(shell.permissions) ? shell.permissions : [];
    const actual = [...new Set(perms)].sort();
    const expected = [...EXPECTED_PERMS].sort();
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      fail("web/manifest.webmanifest", "x_shell.permissions 与约定不一致。期望 " + JSON.stringify(expected) + "，实际 " + JSON.stringify(actual));
    }
    // 文档与代码同源：文档里没写的权限，用户审批页就解释不清。
    const doc = (await readText(DOC_PERMS).catch(() => null)) || "";
    for (const perm of EXPECTED_PERMS) {
      if (!doc.includes(perm)) fail("docs/XShell接入.md", "没有解释权限 " + perm + "（manifest 与文档必须一致）");
    }
    if (doc) okLine("权限声明与 docs/XShell接入.md 一致：" + EXPECTED_PERMS.join(" / "));
  }

  const icons = Array.isArray(manifest.icons) ? manifest.icons : [];
  if (icons.length === 0) fail("web/manifest.webmanifest", "icons 为空");
  const declared = new Set();
  for (const icon of icons) {
    if (!icon || typeof icon.src !== "string") {
      fail("web/manifest.webmanifest", "icons 里有一项缺少 src");
      continue;
    }
    const file = resolve(WEB, icon.src.replace(/^\.\//, ""));
    if (!(await isFile(file))) {
      fail("web/manifest.webmanifest", "图标文件不存在：" + icon.src);
      continue;
    }
    declared.add(icon.sizes || "");
    if (icon.type !== "image/png") continue;
    const match = /^(\d+)x(\d+)$/.exec(String(icon.sizes || ""));
    if (!match) {
      fail(icon.src, '声明 sizes 必须是 "宽x高"（PNG 才能核对像素）');
      continue;
    }
    const size = pngSize(await fs.readFile(file));
    if (!size) {
      fail(icon.src, "不是合法 PNG（读不到 IHDR）");
      continue;
    }
    if (size.width !== Number(match[1]) || size.height !== Number(match[2])) {
      fail(icon.src, "声明 " + icon.sizes + "，实际 " + size.width + "x" + size.height + "（manifest 与像素不一致）");
    } else {
      okLine(icon.src + " = " + size.width + "x" + size.height);
    }
  }
  if (!declared.has("192x192")) fail("web/manifest.webmanifest", "缺少 192x192 图标（桌面/开始菜单）");
  if (!declared.has("512x512")) fail("web/manifest.webmanifest", "缺少 512x512 图标（安装与启动画面）");
  if (!icons.some((icon) => String(icon.purpose || "").includes("maskable"))) {
    fail("web/manifest.webmanifest", "缺少 purpose=maskable 的图标（Android/Windows 磁贴会裁切）");
  }
}

/* ───────────────────────── 3. SW 预缓存清单 ───────────────────────── */
async function checkSwPrecache() {
  section("Service Worker 预缓存清单");
  const swPath = join(WEB, "sw.js");
  if (!(await isFile(swPath))) {
    fail("web/sw.js", "文件不存在，无法校验预缓存清单");
    return;
  }
  const sw = await readText(swPath);
  if (!/^const VERSION = "[^"]*";$/m.test(sw)) {
    fail("web/sw.js", '没有独立的 const VERSION = "..."; 行（发布流水线要按整行替换）');
  }
  const core = /(?:const|let|var)\s+CORE\s*=\s*\[([\s\S]*?)\]/.exec(sw);
  if (!core) {
    fail("web/sw.js", "找不到 CORE 预缓存数组");
    return;
  }
  const entries = [...core[1].matchAll(/["'](\.[^"']*)["']/g)].map((m) => m[1]);
  if (entries.length === 0) {
    fail("web/sw.js", "CORE 里没有以 ./ 开头的资源项");
    return;
  }
  let missing = 0;
  for (const entry of entries) {
    const clean = entry.split("#")[0].split("?")[0];
    const target = clean === "./" || clean === "." ? join(WEB, "index.html") : resolve(WEB, clean.replace(/^\.\//, ""));
    if (!(await isFile(target))) {
      missing += 1;
      fail("web/sw.js", "CORE 指向的文件不存在：" + entry);
    }
  }
  for (const need of ["./index.html", "./offline.html", "./manifest.webmanifest"]) {
    if (!entries.includes(need)) fail("web/sw.js", "CORE 缺少 " + need + "（断网时打不开）");
  }
  if (missing === 0) okLine(entries.length + " 个预缓存资源全部存在");
}

/* ───────────────────────── 4. 外网资源 ───────────────────────── */
/** 标记/样式里的资源引用：命中就是「页面加载时会去外网拿东西」。 */
const EXTERNAL_REFERENCE = [
  /\b(?:src|href|poster|data-src)\s*=\s*["']https?:\/\//i,
  /@import\s+(?:url\(\s*)?["']?https?:\/\//i,
  /url\(\s*["']?https?:\/\//i,
];

/** 代码里的主动网络请求：比资源引用更硬，无论在哪都算。 */
const EXTERNAL_REQUEST = [
  /\bfetch\s*\(\s*["'\`]https?:\/\//i,
  /\bimportScripts\s*\(\s*["'\`]https?:\/\//i,
  /\bimport\s*\(\s*["'\`]https?:\/\//i,
  /\bXMLHttpRequest[\s\S]{0,120}?\.open\s*\(\s*["'][A-Z]+["']\s*,\s*["']https?:\/\//i,
  /\bnew\s+WebSocket\s*\(\s*["']wss?:\/\//i,
];

/**
 * 注释里的 URL 不算引用：Vditor 的 CSS 头带 "@author <a href=...>" 这类许可证/署名文本，
 * 它们不会被浏览器请求。只剥注释，不剥字符串（字符串里的 URL 需要被检查）。
 */
function stripComments(text, kind) {
  if (kind === "html") return text.replace(/<!--[\s\S]*?-->/g, "");
  if (kind === "css") return text.replace(/\/\*[\s\S]*?\*\//g, "");
  if (kind === "js") return text.replace(/\/\*[\s\S]*?\*\//g, "");
  return text;
}

/** 可解释白名单：这些是本机地址或 XML 命名空间，不是「外网资源」。 */
const URL_ALLOWLIST = [
  "http://www.w3.org/",
  "https://www.w3.org/",
  "http://127.0.0.1",
  "http://localhost",
  "http://[::1]",
];

function commentOnly(line) {
  const t = line.trim();
  return t.startsWith("//") || t.startsWith("/*") || t.startsWith("*") || t.startsWith("<!--") || t.startsWith("--") || t.startsWith(";");
}

async function checkExternal() {
  section("不引用外网资源（离线可用）");
  const files = (await walk(WEB)).filter((file) => /\.(?:html|css|js|mjs|json|webmanifest|svg|md|txt)$/i.test(file));
  if (files.length === 0) {
    fail("web/", "站点目录为空");
    return;
  }
  let hits = 0;
  const record = (where, message) => {
    hits += 1;
    fail(where, message);
  };
  const scan = (text, patterns, where) => {
    for (const pattern of patterns) {
      const re = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : pattern.flags + "g");
      let m;
      while ((m = re.exec(text))) {
        record(where, "外链引用：" + m[0].replace(/\s+/g, " ").slice(0, 90));
        if (hits > 20) return true;
      }
    }
    return false;
  };

  for (const file of files) {
    const text = await readText(file).catch(() => "");
    if (!text) continue;
    const name = rel(file);
    const vendor = name.startsWith("web/vendor/");
    const kind = /\.html$/.test(file) ? "html" : /\.css$/.test(file) ? "css" : /\.(?:js|mjs)$/.test(file) ? "js" : "other";
    const code = stripComments(text, kind);

    if (vendor) {
      // vendored 三方代码（Vditor/XUI）按上游原样 pin：
      //   - CSS/HTML 只查资源引用（注释已剥离，作者/许可证链接不算）；
      //   - JS 只查「主动网络请求」（fetch/importScripts/XHR/WebSocket）。
      //   - 不上「src/href 模板串」这道闸：Vditor 内置的链接卡片/视频嵌入会把用户粘贴的
      //     视频 URL 拼成 iframe（腾讯/YouTube 等），那是用户内容，不是页面启动时的外链。
      const patterns = kind === "js" ? EXTERNAL_REQUEST : EXTERNAL_REFERENCE;
      if (scan(code, patterns, name)) return;
      continue;
    }

    if (kind !== "js") {
      if (scan(code, EXTERNAL_REFERENCE, name)) return;
    }
    if (scan(code, EXTERNAL_REQUEST, name)) return;

    // 其余文本（含 JS 字符串）再按行扫一遍，注释行与命名空间白名单放行。
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (commentOnly(line)) continue;
      const matches = [...line.matchAll(/https?:\/\/[^\s"'<>)]+/g)];
      for (const m of matches) {
        const url = m[0];
        if (URL_ALLOWLIST.some((prefix) => url.startsWith(prefix))) continue;
        if (/xmlns(?::[\w-]+)?\s*=\s*["']?$/.test(line.slice(Math.max(0, m.index - 40), m.index))) continue;
        record(name + ":" + (i + 1), "出现外网地址：" + url + "（注释与命名空间除外）");
        if (hits > 20) return;
      }
    }
  }
  if (hits === 0) okLine(files.length + " 个文件无外网引用");
}

/* ───────────────────────── 5. index.html ───────────────────────── */
function htmlRefs(html) {
  return [...html.matchAll(/\b(?:src|href)\s*=\s*["']([^"']+)["']/gi)].map((m) => m[1].trim());
}

async function checkIndex() {
  section("index.html 的 build-id 与资源引用");
  const indexPath = join(WEB, "index.html");
  if (!(await isFile(indexPath))) {
    fail("web/index.html", "文件不存在");
    return;
  }
  const html = await readText(indexPath);
  if (!/<meta\s+name=["']build-id["']\s+content=["'][^"']*["']/i.test(html)) {
    fail("web/index.html", '缺少 <meta name="build-id">（前端无法判断是否为新版本）');
  }
  if (!/<link\b[^>]*rel=["']manifest["']/i.test(html)) {
    fail("web/index.html", "缺少 manifest 链接（浏览器与 XShell 都靠它发现应用清单）");
  }
  const refs = htmlRefs(html);
  for (const expected of [...EXPECTED_STYLES, ...EXPECTED_SCRIPTS]) {
    if (!refs.includes(expected)) fail("web/index.html", "没有引用 " + expected);
  }
  // shell-mock.js 必须先于 host.js：mock 要在 host 探测 window.__XSHELL__ 之前挂好，
  // 否则 ?mock=xshell 对 host.js 不生效，而且这种顺序错误在浏览器里是静默降级，必须在门禁里挡。
  const bootOrder = refs.filter((ref) => ref === "./js/shell-mock.js" || ref === "./js/host.js");
  if (bootOrder.length === 2 && bootOrder[0] !== "./js/shell-mock.js") {
    fail("web/index.html", "脚本顺序错误：shell-mock.js 必须排在 host.js 之前（?mock=xshell 才能生效）");
  }
  if (/<script\b[^>]*type=["']module["']/i.test(html)) {
    fail("web/index.html", "出现了 type=module 的脚本：本站是零构建经典脚本，file:// 下 module 会被 CORS 拦");
  }
  if (refs.includes("./js/host-check.js")) {
    warn("web/index.html", "首页引了 host-check.js：自检逻辑应只在 host-check.html 加载");
  }
  okLine("检查了 " + refs.length + " 个引用");
}

/* ───────────────────────── 6. 登录态痕迹 ───────────────────────── */
const AUTH_ALLOWED = [
  /无需登录/g,
  /不需要登录/g,
  /免登录/g,
  /不登录/g,
  /无登录/g,
  /无账号/g,
  /没有账号/g,
  /不建账号/g,
  /账号体系/g,
  /不需要账号/g,
  // 远端存储的密钥输入框需要 HTML 的掩码类型；只放行「输入框类型」这一种写法：
  //   type: "password"  /  type="password"  /  type === "password"
  // 别的语境（例如一个真的登录表单）仍然会被拦：AUTH_PATTERNS 里还有 login / 账号 / 令牌 等词。
  /type\s*(?::|===|==|=)\s*["']password["']/g,
];
const AUTH_PATTERNS = [
  /登录|登入|账号|帐号|密码|令牌|凭据|鉴权/g,
  /\b(?:password|passwd|login|log-in|signin|sign-in|signout|log-out|logout|oauth|jwt|bearer)\b/gi,
  /\b(?:auth|access|session|refresh)[_-]?token\b/gi,
];

async function checkNoAuth() {
  section("无登录态痕迹");
  const files = (await walk(WEB)).filter(
    (file) => !rel(file).startsWith("web/vendor/") && /\.(?:html|js|mjs|css|json|webmanifest)$/i.test(file),
  );
  let hits = 0;
  for (const file of files) {
    const lines = (await readText(file).catch(() => "")).split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      if (commentOnly(lines[i])) continue;
      let line = lines[i];
      for (const allowed of AUTH_ALLOWED) line = line.replace(allowed, "");
      for (const pattern of AUTH_PATTERNS) {
        const re = new RegExp(pattern.source, pattern.flags);
        if (re.test(line)) {
          hits += 1;
          fail(rel(file) + ":" + (i + 1), "出现登录态相关字样：" + lines[i].trim().slice(0, 100));
          break;
        }
      }
      if (hits > 20) return;
    }
  }
  if (hits === 0) okLine(files.length + " 个文件无登录/账号/密码/令牌痕迹");
}

/* ───────────────────────── 7. HTML 相对资源 ───────────────────────── */
async function checkHtmlRefs() {
  section("HTML 引用的相对资源");
  const files = (await walk(WEB)).filter((file) => file.endsWith(".html"));
  if (files.length === 0) {
    fail("web/", "没有任何 HTML 页面");
    return;
  }
  let missing = 0;
  for (const file of files) {
    const html = await readText(file);
    for (const raw of htmlRefs(html)) {
      if (!raw || raw.startsWith("#") || raw.startsWith("?")) continue;
      if (/^(?:https?|data|mailto|tel|javascript|blob):/i.test(raw)) continue;
      const clean = raw.split("#")[0].split("?")[0];
      if (!clean) continue;
      const base = clean.startsWith("/") ? join(WEB, clean.replace(/^\/+/, "")) : resolve(file, "..", clean);
      let target = base;
      if (clean.endsWith("/")) target = join(base, "index.html");
      if (!(await exists(target))) {
        missing += 1;
        fail(rel(file), "引用了不存在的资源：" + raw);
        continue;
      }
      const stat = await fs.stat(target);
      if (stat.isDirectory() && !(await isFile(join(target, "index.html")))) {
        missing += 1;
        fail(rel(file), "引用的是目录且没有 index.html：" + raw);
      }
    }
  }
  if (missing === 0) okLine(files.length + " 个页面的引用全部可达");
}

/* ───────────────────────── 8. build.json ───────────────────────── */
async function checkBuildJson() {
  section("build.json（发布产物）");
  const buildPath = join(WEB, "build.json");
  if (!(await isFile(buildPath))) {
    warn("web/build.json", "本地不存在：发布时由 scripts/inject-build-id.mjs 生成，属于预期");
    return;
  }
  let build;
  try {
    build = JSON.parse(await readText(buildPath));
  } catch (err) {
    fail("web/build.json", "不是合法 JSON：" + err.message);
    return;
  }
  if (!/^[0-9A-Za-z._-]+$/.test(String(build.buildId || ""))) {
    fail("web/build.json", "buildId 缺失或含非法字符");
  }
  if (!build.commit) warn("web/build.json", "没有 commit 字段（前端不依赖，但排障时需要）");
  if (!build.builtAt) warn("web/build.json", "没有 builtAt 字段");
  if (build.buildId && build.buildId !== "__BUILD_ID__") {
    warn("web/build.json", "本地已有注入过的 buildId（" + build.buildId + "）；提交前确认这不是发布产物");
  }
  okLine("build.json 合法：" + build.buildId);
}

/* ───────────────────────── 汇总 ───────────────────────── */
const checks = [checkRequired, checkManifest, checkSwPrecache, checkExternal, checkIndex, checkNoAuth, checkHtmlRefs, checkBuildJson];
for (const check of checks) {
  try {
    await check();
  } catch (err) {
    fail(check.name, "检查本身抛错：" + (err && err.message ? err.message : String(err)));
  }
}

console.log("");
if (warnings.length > 0) {
  console.log("[verify] 警告 " + warnings.length + " 项：");
  for (const item of warnings) console.log("  ! " + item.where + " — " + item.message);
}
if (failures.length > 0) {
  console.log("[verify] 失败 " + failures.length + " 项：");
  for (const item of failures) console.log("  ✗ " + item.where + " — " + item.message);
  console.log("");
  console.log("[verify] 门禁未通过：先修上面的失败项，再发布。");
  process.exit(1);
}
console.log("[verify] 门禁通过" + (warnings.length ? "（有 " + warnings.length + " 项警告）" : "") + "。");

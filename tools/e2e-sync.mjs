#!/usr/bin/env node
/**
 * tools/e2e-sync.mjs — 浏览器端到端验收（puppeteer-core + 本机 Chrome，不进仓库依赖）
 *
 * 覆盖本轮四类改动：
 *   A. 首屏解耦：故意把 lute 拖慢 1.5s，断言「外壳已可交互、编辑器还没就绪」同时成立
 *   B. 换版不丢字：输入过程中把 build.json 换成新 id，断言「不打断输入」，停手后刷新且内容还在
 *   C. 配置页 + 云同步：在设置里配 WebDAV → 测试连接 → 立即同步 → 换一个浏览器档案当第二台设备拉取
 *   D. 图床：用假 COS 配置 + 拦截 fetch，断言粘贴图片会生成「已签名上传 → 公开 URL」而不是 base64
 *
 * 前置：npm i --no-save puppeteer-core（本机已有则跳过）+ 本机 Chrome。
 * 用法：node tools/e2e-sync.mjs
 *
 * 为什么在临时目录跑：换版测试要改写 build.json / sw.js VERSION / 页面 meta，
 * 直接在仓库里改会把 dev build-id 留在工作区。这里先复制 web/ 到 %TEMP%，只动副本。
 */
import { promises as fs } from "node:fs";
import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import net from "node:net";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..");
const TMP = join(tmpdir(), "xnote-e2e-" + Date.now());
const WEB = join(TMP, "web");

/**
 * 端口不能写死：本机可能已有别的项目的本地服务（实测 8787/8788/8790 被其它仓库占用），
 * 撞上就会「测试打到别人的站点上」，症状是页面根本找不到 #app。
 */
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

const PORT = await freePort();
const DAV_PORT = await freePort();
const BASE = "http://127.0.0.1:" + PORT + "/";

let puppeteer;
try {
  puppeteer = (await import("puppeteer-core")).default;
} catch (err) {
  console.error("缺少 puppeteer-core：先运行 npm i --no-save puppeteer-core");
  process.exit(1);
}

const CHROME = [
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"
].find((p) => existsSync(p));

if (!CHROME) {
  console.error("找不到本机 Chrome / Edge");
  process.exit(1);
}

let passed = 0;
let failed = 0;
const failures = [];
function check(name, cond, detail) {
  if (cond) {
    passed += 1;
    console.log("  ok   " + name);
  } else {
    failed += 1;
    failures.push(name + (detail ? " — " + detail : ""));
    console.log("  FAIL " + name + (detail ? " — " + detail : ""));
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function copyDir(src, dest) {
  await fs.mkdir(dest, { recursive: true });
  const entries = await fs.readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    const from = join(src, entry.name);
    const to = join(dest, entry.name);
    if (entry.isDirectory()) await copyDir(from, to);
    else await fs.copyFile(from, to);
  }
}

function run(cmd, args, opts) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, Object.assign({ cwd: REPO, stdio: "ignore" }, opts || {}));
    child.on("error", reject);
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(cmd + " 退出码 " + code))));
  });
}

function start(cmd, args) {
  const child = spawn(cmd, args, { cwd: REPO, stdio: "ignore" });
  child.unref();
  return child;
}

async function waitHttp(url, tries = 80) {
  for (let i = 0; i < tries; i += 1) {
    try {
      const res = await fetch(url);
      // 必须把响应体读完：Node 的 undici 在「body 没消费 + 连接被关」时会撞断言
      await res.arrayBuffer().catch(() => null);
      if (res) return true;
    } catch (err) {
      await sleep(100);
    }
  }
  return false;
}

async function waitForText(page, text, timeout) {
  const deadline = Date.now() + (timeout || 10000);
  while (Date.now() < deadline) {
    const body = await page.evaluate(() => document.body.innerText || "");
    if (body.indexOf(text) >= 0) return true;
    await sleep(150);
  }
  return false;
}

async function openApp(browser, label) {
  const page = await browser.newPage();
  const logs = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") logs.push(msg.text());
  });
  page.on("pageerror", (err) => logs.push("pageerror:" + err.message));
  await page.setViewport({ width: 1280, height: 820 });
  await page.goto(BASE, { waitUntil: "domcontentloaded", timeout: 20000 });
  // 等外壳可交互：bindEvents 是在 boot 里绑的，早于它的按键会丢
  await page.waitForFunction(() => document.getElementById("app") && document.getElementById("app").getAttribute("data-ready") === "1", { timeout: 20000 });
  page.__label = label;
  page.__logs = logs;
  return page;
}

/**
 * 往 Vditor 里插入文本：先真点一下编辑区拿到窗口焦点（execCommand 要求 document 有焦点），
 * 再把光标移到正文末尾并用 insertText 写入——比模拟逐键可靠，因为 Vditor 对逐键有合并窗口。
 */
async function typeIntoEditor(page, text) {
  const box = await page.evaluate(() => {
    const root = document.querySelector(".vditor-ir .vditor-reset");
    if (!root) return null;
    root.scrollIntoView({ block: "center" });
    const r = root.getBoundingClientRect();
    return { x: Math.round(r.left + 24), y: Math.round(r.top + 24) };
  });
  if (!box) return false;
  await page.mouse.click(box.x, box.y);
  await sleep(100);
  // 光标移到正文末尾（Vditor 的 IR 会同步自己的选区模型）
  await page.keyboard.down("Control");
  await page.keyboard.press("End");
  await page.keyboard.up("Control");
  await sleep(60);
  try {
    // 逐键输入：Vditor 依赖真实的 keydown/input 事件更新模型，
    // 直接改 DOM（execCommand / textContent）会被它的下一次渲染覆盖掉。
    await page.keyboard.type(text, { delay: 15 });
    return true;
  } catch (err) {
    return false;
  }
}

/**
 * 反复尝试写入直到正文里真的出现探针文本。
 * 为什么需要重试：编辑器刚挂载的那一下，第一次点击 + 键入可能落在 Vditor 初始化完成之前被丢掉。
 */
async function typeUntil(page, text, probe) {
  for (let i = 0; i < 3; i += 1) {
    await typeIntoEditor(page, text);
    const ok = await page
      .waitForFunction((p) => (XMarkApp.state.content || "").indexOf(p) >= 0, { timeout: 5000 }, probe)
      .then(() => true)
      .catch(() => false);
    if (ok) return true;
    await sleep(300);
  }
  return false;
}
async function toasts(page) {
  return page.evaluate(() => {
    const stack = document.querySelector(".xui-toast-stack");
    return stack ? stack.innerText : "";
  });
}

async function waitForToast(page, text, timeout) {
  const deadline = Date.now() + (timeout || 15000);
  while (Date.now() < deadline) {
    const text2 = await toasts(page);
    if (text2.indexOf(text) >= 0) return true;
    await sleep(150);
  }
  return false;
}

async function configureWebdav(page, host) {
  // 打开设置：Ctrl+,
  await page.keyboard.down("Control");
  await page.keyboard.press(",");
  await page.keyboard.up("Control");
  await page.waitForSelector(".xui-dialog-body #setRemoteKind", { timeout: 10000 });
  await page.select("#setRemoteKind", "webdav");
  await page.waitForSelector('.xui-dialog-body [data-remote-panel="webdav"]:not([hidden])', { timeout: 5000 });
  // 先清空再输入：page.type 是「追加」，第二次配置会把旧地址拼在后面（实测拼出过 host 重复）
  await page.evaluate(() => {
    const el = document.getElementById("setDavBase");
    if (el) el.value = "";
  });
  await page.click("#setDavBase");
  await page.type("#setDavBase", host, { delay: 5 });
  await page.select("#setDavScheme", "http");
  await page.evaluate(() => document.getElementById("setDavBase").blur());
  await sleep(300);
  const saved = await page.evaluate(() => {
    const s = XMarkStore.settings.remote;
    return { kind: s.kind, baseUrl: s.webdav.baseUrl, scheme: s.webdav.scheme };
  });
  return saved;
}

async function closeDialog(page) {
  await page.evaluate(() => {
    const foot = document.querySelector(".xui-dialog-foot");
    const btn = foot && [...foot.querySelectorAll("button")].find((n) => (n.textContent || "").trim() === "完成");
    if (btn) btn.click();
  });
  await sleep(200);
}

/* ---------------- 主流程 ---------------- */

const servers = [];
let browserA = null;
let browserB = null;

try {
  console.log("[e2e] 准备临时站点：" + WEB);
  await copyDir(join(REPO, "web"), WEB);
  await fs.writeFile(join(WEB, "build.json"), JSON.stringify({ buildId: "e2e-build-A" }, null, 2) + "\n", "utf8");
  await run(process.execPath, ["scripts/inject-build-id.mjs", "--root", WEB, "--build-id", "e2e-build-A", "--commit", "e2e"]);

  servers.push(start(process.execPath, ["tools/mock-webdav.mjs", String(DAV_PORT), "--quiet"]));
  servers.push(start(process.execPath, ["tools/serve.mjs", String(PORT), WEB]));

  const up = (await waitHttp("http://127.0.0.1:" + DAV_PORT + "/__ping__")) && (await waitHttp(BASE));
  check("本地站点与 mock WebDAV 已就绪", up);
  if (!up) throw new Error("服务没起来");

  // 自证「打到的是我们自己的站点」：端口撞车时这里会立刻暴露，而不是等 #app 找不到
  const ownHtml = await (await fetch(BASE + "index.html")).text();
  if (ownHtml.indexOf("editorSkeleton") < 0) {
    throw new Error("服务到的不是本项目站点（端口 " + PORT + " 可能被其它服务占用）");
  }

  /* ---------- A. 首屏解耦 ---------- */
  console.log("\n[A] 首屏解耦：外壳先可交互，编辑器内核后到");
  browserA = await puppeteer.launch({
    executablePath: CHROME,
    headless: "new",
    userDataDir: join(TMP, "profile-a"),
    args: ["--no-first-run", "--no-default-browser-check"]
  });
  const page = await openApp(browserA, "A");

  // 把 lute 拖慢，制造「外壳已就绪、内核未就绪」的窗口
  await page.setRequestInterception(true);
  page.on("request", async (req) => {
    try {
      if (req.url().includes("lute.min.js")) await sleep(1500);
      await req.continue();
    } catch (err) { /* 页面可能已经关掉 */ }
  });
  await page.goto(BASE, { waitUntil: "domcontentloaded", timeout: 20000 });

  const shellReady = await page
    .waitForFunction(() => document.getElementById("app") && document.getElementById("app").getAttribute("data-ready") === "1", { timeout: 10000 })
    .then(() => true)
    .catch(() => false);
  check("data-ready=1（外壳可交互）", shellReady);

  const midway = await page.evaluate(() => ({
    editorReady: document.getElementById("app").getAttribute("data-editor-ready"),
    skeletonHidden: document.getElementById("editorSkeleton").hidden,
    docCount: document.getElementById("docCount").textContent,
    title: document.getElementById("docTitle").value
  }));
  check("此前 data-editor-ready 仍是 0（内核未就绪）", midway.editorReady === "0", JSON.stringify(midway));
  check("编辑区显示内核占位（不是整屏 boot）", midway.skeletonHidden === false);
  check("侧栏文档数已经画出来", Number(midway.docCount) >= 1, String(midway.docCount));
  check("标题已填（文档其实已经打开了）", !!midway.title, midway.title);

  const editorReady = await page
    .waitForFunction(() => document.getElementById("app").getAttribute("data-editor-ready") === "1", { timeout: 20000 })
    .then(() => true)
    .catch(() => false);
  check("内核到齐后 data-editor-ready=1", editorReady);
  const after = await page.evaluate(() => ({
    skeletonHidden: document.getElementById("editorSkeleton").hidden,
    hasIr: !!document.querySelector(".vditor-ir")
  }));
  check("占位消失且 Vditor 已挂载", after.skeletonHidden === true && after.hasIr === true, JSON.stringify(after));
  await page.setRequestInterception(false);

  /* ---------- B. 换版不丢字 ---------- */
  console.log("\n[B] 换版刷新：输入中不打断，停手后刷新且内容不丢");
  const marker = "E2EMARK" + Date.now();
  const gotText = await typeUntil(page, "第一段 " + marker, marker);
  check("能往编辑器里写入文本（正文包含标记）", gotText);

  // 再敲一下，确保「此刻」是未保存状态（自动保存是 800ms 防抖）
  await typeIntoEditor(page, " 继续");
  const gotDirty = await page
    .waitForFunction(() => XMarkApp.state.dirty === true, { timeout: 5000 })
    .then(() => true)
    .catch(() => false);
  check("输入后进入未保存状态", gotDirty);

  // 远端出现新 build（等价于「刚发布了一版」）
  await fs.writeFile(join(WEB, "build.json"), JSON.stringify({ buildId: "e2e-build-B" }, null, 2) + "\n", "utf8");
  await page.evaluate(() => XMarkPWA.checkBuild({ manual: true }));
  await sleep(400);

  const duringInput = await page.evaluate(() => ({
    banner: (document.getElementById("pwaBanner") || {}).textContent || "",
    bannerHidden: (document.getElementById("pwaBanner") || {}).hidden,
    meta: (document.querySelector('meta[name="build-id"]') || {}).content,
    dirty: XMarkApp.state.dirty
  }));
  check("发现新版本但横幅说明「正在输入」", duringInput.bannerHidden === false && /正在输入/.test(duringInput.banner), duringInput.banner);
  check("输入期间没有刷新（meta 仍是旧 build）", duringInput.meta === "e2e-build-A", duringInput.meta);

  // 持续输入 2s：每 400ms 敲一下，倒计时必须一直被按住
  for (let i = 0; i < 5; i += 1) {
    await typeIntoEditor(page, ".");
    await sleep(400);
  }
  const stillOld = await page.evaluate(() => (document.querySelector('meta[name="build-id"]') || {}).content);
  check("持续输入 2s 后仍未刷新", stillOld === "e2e-build-A", stillOld);

  // 停手 → 自动保存 → 倒计时 → 刷新
  // 判定「真的刷新了」用页面级标记：导航是 SW 缓存优先，刷新后拿到的 HTML 可能还是上一版
  // （这正是设计里的「先画旧页面、后台换新」），所以不能拿 meta 当刷新信号。
  await page.evaluate(() => { window.__e2eBeforeReload = true; });
  const reloaded = await page
    .waitForFunction(() => typeof window.__e2eBeforeReload === "undefined", { timeout: 30000 })
    .then(() => true)
    .catch(() => false);
  check("停手后自动刷新了页面", reloaded);
  if (reloaded) {
    await page.waitForFunction(() => document.getElementById("app").getAttribute("data-editor-ready") === "1", { timeout: 25000 }).catch(() => {});
    await sleep(600);
    const content = await page.evaluate(() => (window.XMarkApp && XMarkApp.state.content) || "");
    check("刷新后正文包含刷新前输入的内容", content.indexOf(marker) >= 0, content.slice(-60));
    const dirty = await page.evaluate(() => (window.XMarkApp && XMarkApp.state.dirty));
    check("刷新后没有残留未保存状态", dirty === false);
  }
  // 收尾：把「已发布的 build」与页面 meta 对齐（真实发布也是这样三处同源）。
  // 不对齐的话，后面新建的页面会一直检测到「有新版本」并自动刷新，把 evaluate 的上下文刷掉。
  await run(process.execPath, ["scripts/inject-build-id.mjs", "--root", WEB, "--build-id", "e2e-build-B", "--commit", "e2e"]);
  await sleep(1500);
  for (let i = 0; i < 3; i += 1) {
    const meta = await page.evaluate(() => (document.querySelector('meta[name="build-id"]') || {}).content).catch(() => null);
    if (meta === "e2e-build-B") break;
    await page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
    await page.waitForFunction(() => document.getElementById("app") && document.getElementById("app").getAttribute("data-ready") === "1", { timeout: 20000 }).catch(() => {});
    await page.waitForFunction(() => document.getElementById("app") && document.getElementById("app").getAttribute("data-editor-ready") === "1", { timeout: 25000 }).catch(() => {});
    await sleep(800);
  }
  const alignedMeta = await page.evaluate(() => (document.querySelector('meta[name="build-id"]') || {}).content).catch(() => null);
  check("页面 build 与 build.json 对齐（后续步骤不会再被换版打断）", alignedMeta === "e2e-build-B", String(alignedMeta));

  /* ---------- C. 配置页 + 云同步 ---------- */
  console.log("\n[C] 设置页配置 WebDAV：测试连接 → 立即同步");
  const savedCfg = await configureWebdav(page, "127.0.0.1:" + DAV_PORT);
  check("配置被正确保存（kind/baseUrl/scheme）", savedCfg.kind === "webdav" && savedCfg.baseUrl === "127.0.0.1:" + DAV_PORT && savedCfg.scheme === "http", JSON.stringify(savedCfg));

  const testClicked = await page.evaluate(() => {
    const btn = document.getElementById("btnRemoteTest");
    if (!btn) return false;
    btn.click();
    return true;
  });
  check("点到了「测试连接」", testClicked);
  const connectOk = await waitForToast(page, "连接正常", 15000);
  check("测试连接返回成功提示", connectOk, await toasts(page));

  await page.evaluate(() => {
    const btn = document.getElementById("btnSyncNow");
    if (btn) btn.click();
  });
  const syncOk = await waitForToast(page, "同步完成", 20000);
  check("立即同步给出结果提示", syncOk, await toasts(page));
  await sleep(500);

  const remoteIndex = await (await fetch("http://127.0.0.1:" + DAV_PORT + "/xnote/index.json")).text().catch(() => "");
  const remoteDocCount = (() => {
    try { return Object.keys(JSON.parse(remoteIndex || "{}").docs || {}).length; } catch (err) { return 0; }
  })();
  check("远端出现 index.json 且包含文档", remoteDocCount > 0, remoteIndex.slice(0, 160));

  // 设置面板要能回答「上次什么时候同步的、是哪台设备、有没有冲突」
  const panelReady = await page
    .waitForFunction(() => {
      const el = document.getElementById("syncStateText");
      return !!el && /上次同步/.test(el.textContent || "");
    }, { timeout: 8000 })
    .then(() => true)
    .catch(() => false);
  check("设置里显示上次同步时间", panelReady);
  const panel = await page.evaluate(() => {
    const el = document.getElementById("syncStateText");
    const list = document.getElementById("conflictList");
    return { state: el ? el.textContent : "", conflicts: list ? list.innerText : null };
  });
  check("状态行带设备号", /设备 /.test(panel.state), panel.state);
  check("冲突副本区已渲染（空态文案）", panel.conflicts !== null && /没有冲突副本/.test(panel.conflicts || ""), String(panel.conflicts));

  await closeDialog(page).catch(() => {});

  /* ---------- D. 图床：假 COS + 拦截 fetch ---------- */
  console.log("\n[D] 图床：COS 配置就绪后，粘贴图片应生成外链而不是 base64");
  const page2 = await browserA.newPage();
  await page2.evaluateOnNewDocument(() => {
    const realFetch = window.fetch.bind(window);
    window.__cosCalls = [];
    window.fetch = function (input, init) {
      const url = typeof input === "string" ? input : (input && input.url) || "";
      if (url.indexOf(".cos.") >= 0 && url.indexOf("myqcloud.com") >= 0) {
        window.__cosCalls.push({ url: url, method: (init && init.method) || "GET" });
        return Promise.resolve(new Response("", { status: 200, headers: { etag: '"e2e-etag"' } }));
      }
      return realFetch(input, init);
    };
  });
  await page2.goto(BASE, { waitUntil: "domcontentloaded", timeout: 20000 });
  await page2.waitForFunction(() => window.XMarkApp && window.XMarkStore, { timeout: 15000 });
  await page2.evaluate(async () => {
    await XMarkStore.saveSettings({
      remote: {
        kind: "cos",
        cos: {
          bucket: "e2e-bucket-1250000000",
          region: "ap-guangzhou",
          prefix: "xnote",
          imagePrefix: "md-img",
          secretId: "AKIDFAKE",
          secretKey: "FAKESECRET"
        }
      }
    });
    XMarkApp.state.settings = XMarkStore.settings;
  });
  const upload = await page2.evaluate(async () => {
    const file = new File([new Uint8Array([137, 80, 78, 71])], "截图 shot.png", { type: "image/png" });
    try {
      const url = await XMarkApp.uploadImage(file);
      return { url: url, calls: window.__cosCalls.slice() };
    } catch (err) {
      return { error: String((err && err.message) || err), calls: window.__cosCalls.slice() };
    }
  });
  check("上传没有报错", !upload.error, upload.error);
  check("发出了 1 次带签名的 PUT", (upload.calls || []).length === 1 && upload.calls[0].method === "PUT", JSON.stringify(upload.calls));
  const signedUrl = (upload.calls && upload.calls[0] && upload.calls[0].url) || "";
  check("上传 URL 带 COS v5 签名参数", /q-sign-algorithm=sha1/.test(signedUrl) && /q-signature=[0-9a-f]{40}/.test(signedUrl), signedUrl.slice(0, 120));
  check("图片落点在图床前缀下", /\/md-img\/\d{4}\/\d{2}\/\d{2}\//.test(signedUrl), signedUrl.replace(/\?.*$/, ""));
  check("生成的是公开外链（不含 base64、不含签名）", /^https:\/\/e2e-bucket-1250000000\.cos\.ap-guangzhou\.myqcloud\.com\/md-img\//.test(upload.url) && upload.url.indexOf("data:") < 0, upload.url);
  await page2.close();

  /* ---------- E. 第二台设备 ---------- */
  console.log("\n[E] 第二台设备（全新浏览器档案）：配同一个 WebDAV → 同步 → 拉回文档");
  browserB = await puppeteer.launch({
    executablePath: CHROME,
    headless: "new",
    userDataDir: join(TMP, "profile-b"),
    args: ["--no-first-run", "--no-default-browser-check"]
  });
  const pageB = await openApp(browserB, "B");
  await pageB.waitForFunction(() => window.XMarkApp && window.XMarkStore, { timeout: 15000 });
  const beforeCount = await pageB.evaluate(() => XMarkStore.listDocs().length);
  await configureWebdav(pageB, "127.0.0.1:" + DAV_PORT);
  await pageB.evaluate(() => {
    const btn = document.getElementById("btnSyncNow");
    if (btn) btn.click();
  });
  const pulledText = await waitForText(pageB, "同步完成", 20000);
  check("第二台设备同步返回结果", pulledText);
  await sleep(600);
  const after2 = await pageB.evaluate(() => ({
    count: XMarkStore.listDocs().length,
    titles: XMarkStore.listDocs().map((d) => d.title),
    contents: XMarkStore.listDocs().map((d) => d.id)
  }));
  check("文档数比同步前增加", after2.count > beforeCount, beforeCount + " → " + after2.count);
  const fetched = [];
  for (const id of after2.contents) {
    fetched.push(await pageB.evaluate((docId) => XMarkStore.readDoc(docId), id));
  }
  check("拉回来的正文里有第一台设备写的标记", fetched.some((text) => (text || "").indexOf(marker) >= 0), JSON.stringify(after2.titles));
  await closeDialog(pageB).catch(() => {});

  /* ---------- F. 冲突副本：两台设备改同一篇 → 保留本地 + 另存冲突副本 ---------- */
  console.log("\n[F] 两台设备改同一篇：冲突副本出现在文档库与设置里");
  const docIdA = await page.evaluate(async (m) => {
    const docs = XMarkStore.listDocs();
    for (const d of docs) {
      const text = await XMarkStore.readDoc(d.id);
      if ((text || "").indexOf(m) >= 0) return d.id;
    }
    return null;
  }, marker);
  check("找得到第一台设备那篇文档", !!docIdA, String(docIdA));

  if (docIdA) {
    // 用 store 层直接改（这一段验的是同步语义，不是输入链路）
    const stampA = "A-EDIT-" + Date.now();
    const stampB = "B-EDIT-" + Date.now();
    await page.evaluate(async ([id, tag]) => {
      const text = await XMarkStore.readDoc(id);
      await XMarkStore.saveDoc(id, { content: text + "\n\n" + tag });
      await XMarkApp.runSync({ silent: true });
    }, [docIdA, stampA]);

    await pageB.evaluate(async ([id, tag]) => {
      const text = await XMarkStore.readDoc(id);
      await XMarkStore.saveDoc(id, { content: text + "\n\n" + tag });
    }, [docIdA, stampB]);

    // B 先同步：远端已有 A 的版本，本地又改过 → 冲突
    await configureWebdav(pageB, "127.0.0.1:" + DAV_PORT);
    const conflictSync = await pageB.evaluate(async () => {
      const result = await XMarkApp.runSync({ silent: false });
      if (!result) return { null: true };
      return { ok: result.ok, code: result.code, message: result.message, conflicts: result.conflicts, pushed: result.pushed, pulled: result.pulled, errors: result.errors };
    });
    check("B 同步时检测到 1 处冲突", conflictSync && conflictSync.conflicts === 1, JSON.stringify(conflictSync));

    const conflictListText = await pageB.evaluate(async () => {
      // 等设置面板把「上次同步 / 冲突副本」刷出来
      for (let i = 0; i < 30; i += 1) {
        const list = document.getElementById("conflictList");
        if (list && /冲突/.test(list.innerText || "") && !/没有冲突副本/.test(list.innerText || "")) return list.innerText;
        await new Promise((r) => setTimeout(r, 200));
      }
      const list = document.getElementById("conflictList");
      return list ? "TIMEOUT: " + list.innerText : "NO_PANEL";
    });
    check("设置里列出了冲突副本", /冲突/.test(conflictListText) && !/没有冲突副本/.test(conflictListText), conflictListText);

    const libHasConflict = await pageB.evaluate(() =>
      XMarkStore.listDocs().some((d) => /[（(]冲突 /.test(String(d.title || ""))));
    check("文档库里也看得到冲突副本", libHasConflict);
  }

  /* ---------- G. 离线首访：发布期合并出来的 bundle 也要进预缓存 ---------- */
  console.log("\n[G] 离线首访：合并后的 bundle 必须进预缓存（否则「装完立刻断网」= 没样式）");
  const WEB_BUNDLED = join(TMP, "web-bundled");
  await copyDir(WEB, WEB_BUNDLED);
  const indexHtml = await fs.readFile(join(WEB_BUNDLED, "index.html"), "utf8");
  const styleTags = [...indexHtml.matchAll(/<link[^>]+rel="stylesheet"[^>]*>/gi)].map((m) => m[0]);
  const cssPaths = styleTags
    .map((tag) => (tag.match(/href="([^"]+)"/) || [])[1] || "")
    .filter((href) => href && !/print\.css/.test(href))
    .map((href) => join(WEB_BUNDLED, href.replace(/^\.\//, "").split("?")[0]));
  let bundleText = "";
  for (const f of cssPaths) bundleText += (await fs.readFile(f, "utf8")) + "\n";
  await fs.mkdir(join(WEB_BUNDLED, "bundle"), { recursive: true });
  await fs.writeFile(join(WEB_BUNDLED, "bundle", "css-assets-e2e.css"), bundleText, "utf8");
  // 页面只留 bundle + print.css，模拟线上发布期的「9 份合并成 1 份」
  let bundledHtml = indexHtml;
  for (const tag of styleTags) {
    if (/print\.css/.test(tag)) continue;
    bundledHtml = bundledHtml.replace(tag, "");
  }
  bundledHtml = bundledHtml.replace(/<\/head>/i, '  <link rel="stylesheet" href="bundle/css-assets-e2e.css" />\n</head>');
  await fs.writeFile(join(WEB_BUNDLED, "index.html"), bundledHtml, "utf8");

  const PORT2 = await freePort();
  servers.push(start(process.execPath, ["tools/serve.mjs", String(PORT2), WEB_BUNDLED]));
  const up2 = await waitHttp("http://127.0.0.1:" + PORT2 + "/");
  check("模拟线上的打包站点已就绪", up2);

  const pageG = await browserA.newPage();
  const logsG = [];
  pageG.on("pageerror", (err) => logsG.push(err.message));
  await pageG.goto("http://127.0.0.1:" + PORT2 + "/", { waitUntil: "domcontentloaded", timeout: 20000 });
  const controlled = await pageG
    .waitForFunction(() => !!(navigator.serviceWorker && navigator.serviceWorker.controller), { timeout: 30000 })
    .then(() => true)
    .catch(() => false);
  check("SW 已接管页面", controlled);

  const cachedBundle = await pageG.evaluate(async () => {
    const keys = await caches.keys();
    for (const k of keys) {
      const c = await caches.open(k);
      const hit = await c.match("bundle/css-assets-e2e.css", { ignoreSearch: true });
      if (hit) return k;
    }
    return null;
  });
  check("安装期把 bundle 预缓存了", !!cachedBundle, String(cachedBundle));

  await pageG.setOfflineMode(true);
  await pageG.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
  await sleep(1500);
  const offlineStyle = await pageG.evaluate(() => ({
    var: getComputedStyle(document.documentElement).getPropertyValue("--bg-base").trim(),
    sheets: document.styleSheets.length
  }));
  check("离线重载后样式仍生效（--bg-base 有值）", !!offlineStyle.var, JSON.stringify(offlineStyle));
  await pageG.setOfflineMode(false);
  await pageG.close();

  /* ---------- F. 控制台无报错 ---------- */
  const errs = (page.__logs || []).filter((line) => !/favicon|404 \(Not Found\)/.test(line));
  check("主页面控制台没有 JS 报错", errs.length === 0, errs.slice(0, 3).join(" | "));
} catch (err) {
  failed += 1;
  failures.push("e2e 抛错：" + (err && err.stack ? err.stack : err));
  console.log("e2e 抛错：" + (err && err.message));
} finally {
  try { if (browserA) await browserA.close(); } catch (err) { /* 忽略 */ }
  try { if (browserB) await browserB.close(); } catch (err) { /* 忽略 */ }
  servers.forEach((child) => { try { child.kill(); } catch (err) { /* 忽略 */ } });
  await sleep(300);
  try { await fs.rm(TMP, { recursive: true, force: true }); } catch (err) { /* 忽略 */ }
}

console.log("\n========================================");
console.log("通过 " + passed + " / " + (passed + failed));
if (failed) {
  console.log("失败项：");
  failures.forEach((f) => console.log("  - " + f));
  process.exit(1);
}
console.log("浏览器端到端验收全过。");

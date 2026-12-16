#!/usr/bin/env node
/**
 * tools/test-remote.mjs — 传输层 + 同步引擎的端到端测试（真实 HTTP，零依赖）
 *
 * 和 tools/test-sync.mjs 的区别：那份用内存远端验证「状态迁移」；这份真的起一个
 * tools/mock-webdav.mjs，走真实的 PUT / GET / DELETE，验证：
 *   · remote.js 的 URL 拼接、Basic 头、错误码映射（401 → EPERM、404 → ENOTFOUND）
 *   · sync.js 在三方比对下「两台设备」能不能真的互相同步、删除与冲突
 *   · 端到端加密：远端只存密文、另一端用同一口令还原
 *
 * 用法：node tools/test-remote.mjs   （退出码 0 = 全过）
 * 端口：8793（无认证）、8794（有认证）。被占用时换端口。
 */
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);
const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..");
const remote = require("../web/js/remote.js");
const sync = require("../web/js/sync.js");

const PORT = 8793;
const AUTH_PORT = 8794;
const HOST = "127.0.0.1:" + PORT;
const AUTH_HOST = "127.0.0.1:" + AUTH_PORT;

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
function eq(name, actual, expected) {
  check(name, JSON.stringify(actual) === JSON.stringify(expected), "实际 " + JSON.stringify(actual) + "，期望 " + JSON.stringify(expected));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitUp(port, tries = 60) {
  for (let i = 0; i < tries; i += 1) {
    try {
      // 任何 HTTP 响应都说明端口已监听（mock 对 / 返回 405 之类都算）
      await fetch("http://127.0.0.1:" + port + "/__ping__");
      return true;
    } catch (err) {
      await sleep(100);
    }
  }
  return false;
}

function startServer(port, extra) {
  const args = [join(HERE, "mock-webdav.mjs"), String(port), "--quiet"].concat(extra || []);
  const child = spawn(process.execPath, args, { cwd: REPO, stdio: "ignore" });
  child.unref();
  return child;
}

/* 内存本地库（与 test-sync.mjs 同款） */
let copySeq = 0;
function makeDocs(initial) {
  const map = new Map();
  Object.entries(initial || {}).forEach(([id, v]) => map.set(id, Object.assign({ createdAt: 1000, updatedAt: 1000 }, v)));
  const metaOf = (id) => {
    const v = map.get(id);
    return { id, title: v.title, createdAt: v.createdAt, updatedAt: v.updatedAt, pinned: !!v.pinned, words: v.words || 0 };
  };
  return {
    map,
    list() { return [...map.keys()].map(metaOf); },
    async read(id) { return map.has(id) ? map.get(id).content : null; },
    async apply(m, content) {
      const old = map.get(m.id) || { createdAt: m.createdAt || Date.now() };
      map.set(m.id, { title: m.title, content, createdAt: old.createdAt, updatedAt: m.updatedAt || Date.now(), words: 0 });
    },
    async remove(id) { map.delete(id); },
    async copy(title, content) {
      copySeq += 1;
      const id = "copy-" + copySeq;
      map.set(id, { title, content, createdAt: 2000, updatedAt: 2000, words: 0 });
      return metaOf(id);
    },
    edit(id, content, at) {
      const v = map.get(id);
      v.content = content;
      v.updatedAt = at || Date.now();
    }
  };
}

function makeDevice(docs, cfg, state) {
  const holder = { state: state || { v: 1, deviceId: "", lastSyncAt: 0, lastResult: null, docs: {}, tombstones: [] } };
  const engine = sync.create({
    remote,
    cfg: { kind: cfg.kind, webdav: cfg, cos: cfg, enc: cfg.enc || { enabled: false, passphrase: "" } },
    docs,
    getState: () => holder.state,
    saveState: async (next) => { holder.state = next; }
  });
  return { engine, holder, docs };
}

const davCfg = (root) => ({ kind: "webdav", scheme: "http", baseUrl: HOST, user: "", pass: "", root: root });

/* ---------------- 用例 ---------------- */

async function caseWebdavTransport() {
  console.log("\n[A] remote.js 真实 WebDAV：测连接 / 写读删 / 错误码");
  const cfg = davCfg("t1");
  const t = await remote.test(cfg);
  check("test() 通过", t.ok === true, JSON.stringify(t));

  const put = await remote.put(cfg, "notes/a.md", "# 标题\n正文", "text/markdown; charset=utf-8");
  check("PUT 成功", put.ok === true, JSON.stringify(put));
  const got = await remote.get(cfg, "notes/a.md");
  check("GET 成功", got.ok === true);
  eq("GET 内容一致", got.text, "# 标题\n正文");

  const url = remote.url(cfg, "notes/a.md");
  eq("公开 URL 拼接", url, "http://" + HOST + "/t1/notes/a.md");

  const missing = await remote.get(cfg, "notes/none.md");
  eq("缺失对象 → ENOTFOUND", missing.code, "ENOTFOUND");

  const del = await remote.del(cfg, "notes/a.md");
  check("DELETE 成功", del.ok === true);
  const again = await remote.get(cfg, "notes/a.md");
  eq("删除后 404", again.code, "ENOTFOUND");

  const bad = await remote.get({ kind: "webdav", scheme: "http", baseUrl: "", user: "", pass: "", root: "x" }, "a");
  eq("配置不完整 → ECONFIG", bad.code, "ECONFIG");
}

async function caseWebdavAuth() {
  console.log("\n[B] remote.js 认证：对的密钥能写、错的被拒");
  const good = { kind: "webdav", scheme: "http", baseUrl: AUTH_HOST, user: "demo", pass: "secret", root: "t2" };
  const ok = await remote.put(good, "a.txt", "hello", "text/plain");
  check("带正确 Basic 头写入成功", ok.ok === true, JSON.stringify(ok));

  const bad = { kind: "webdav", scheme: "http", baseUrl: AUTH_HOST, user: "demo", pass: "wrong", root: "t2" };
  const denied = await remote.get(bad, "a.txt");
  eq("错误密钥 → EPERM", denied.code, "EPERM");
}

async function caseSyncTwoDevices() {
  console.log("\n[C] 两台设备经真实 WebDAV 同步：推送 / 拉取 / 冲突 / 删除");
  const cfg = davCfg("t3");

  const d1 = makeDevice(makeDocs({ a: { title: "A", content: "A-v1" }, b: { title: "B", content: "B-v1" } }), cfg);
  let r = await d1.engine.run();
  check("设备1 首次同步可以推上去", r.ok === true, JSON.stringify(r));
  eq("设备1 推送 2 篇", r.pushed, 2);

  const d2 = makeDevice(makeDocs({}), cfg);
  r = await d2.engine.run();
  eq("设备2 拉取 2 篇", r.pulled, 2);
  eq("设备2 内容正确", d2.docs.map.get("a").content, "A-v1");

  d1.docs.edit("a", "A-v2", 9000);
  r = await d1.engine.run();
  eq("设备1 推送改动", r.pushed, 1);

  r = await d2.engine.run();
  eq("设备2 拉取改动", r.pulled, 1);
  eq("设备2 拿到新内容", d2.docs.map.get("a").content, "A-v2");

  // 两边都改 b
  d1.docs.edit("b", "B-from-1", 12000);
  await d1.engine.run();
  d2.docs.edit("b", "B-from-2", 13000);
  r = await d2.engine.run();
  eq("设备2 记 1 次冲突", r.conflicts, 1);
  eq("设备2 保留自己的版本", d2.docs.map.get("b").content, "B-from-2");
  const copyId = [...d2.docs.map.keys()].find((id) => id.startsWith("copy-"));
  check("设备2 生成冲突副本", !!copyId);
  eq("冲突副本是设备1 的版本", d2.docs.map.get(copyId).content, "B-from-1");

  // 删除传播
  const hashA = await sync.contentHash(d2.docs.map.get("a").content);
  d2.docs.map.delete("a");
  d2.holder.state = Object.assign({}, d2.holder.state, { tombstones: [{ id: "a", deletedAt: Date.now(), hash: hashA }] });
  r = await d2.engine.run();
  eq("设备2 传播删除", r.deleted, 1);

  r = await d1.engine.run();
  eq("设备1 删除本地 a", r.deleted, 1);
  eq("设备1 已经没有 a", d1.docs.map.has("a"), false);
}

async function caseEncryption() {
  console.log("\n[D] 端到端加密：远端只存密文，另一端用同一口令还原");
  const cfg = davCfg("t4");
  const passphrase = "correct horse battery staple";

  const d1 = makeDevice(makeDocs({ s: { title: "秘密", content: "这是一段不该以明文出现在远端的正文" } }),
    Object.assign({}, cfg, { enc: { enabled: true, passphrase: passphrase } }));
  let r = await d1.engine.run();
  check("设备1 加密推送成功", r.ok === true, JSON.stringify(r));
  eq("推送 1 篇", r.pushed, 1);

  const raw = await remote.get(cfg, "docs/s.md");
  check("远端正文是密文载荷", raw.ok && raw.text.indexOf("XNOTE-ENC1\n") === 0, raw.ok ? raw.text.slice(0, 24) : JSON.stringify(raw));
  check("远端不含明文", raw.ok && raw.text.indexOf("不该以明文") < 0);

  const d2 = makeDevice(makeDocs({}),
    Object.assign({}, cfg, { enc: { enabled: true, passphrase: passphrase } }));
  r = await d2.engine.run();
  eq("设备2 拉取 1 篇", r.pulled, 1);
  eq("设备2 用口令还原明文", d2.docs.map.get("s").content, "这是一段不该以明文出现在远端的正文");

  // 索引里是明文指纹（用于冲突检测），但不含正文
  const idx = await remote.get(cfg, "index.json");
  check("index.json 不含正文", idx.ok && idx.text.indexOf("不该以明文") < 0);

  // 错误口令：必须失败，而且不能把本地清掉
  const d3 = makeDevice(makeDocs({ keep: { title: "本地", content: "本地内容" } }),
    Object.assign({}, cfg, { enc: { enabled: true, passphrase: "wrong passphrase" } }));
  r = await d3.engine.run();
  check("错误口令不会成功", r.ok === false || (r.errors && r.errors.length > 0), JSON.stringify(r && r.errors));
  eq("错误口令不破坏本地文档", d3.docs.map.get("keep").content, "本地内容");
}

async function caseShellEncryption() {
  console.log("\n[E] 壳托管口令：页面只传 credential id，不读口令");
  const cfg = davCfg("t5");
  const seen = [];
  global.XMarkHost = {
    credentialEncrypt: async (id, field, salt, text) => {
      seen.push(["enc", id, field, salt]);
      return "XNOTE-ENC1\niv\n" + Buffer.from(String(text), "utf8").toString("base64");
    },
    credentialDecrypt: async (id, field, salt, payload) => {
      seen.push(["dec", id, field, salt]);
      return Buffer.from(String(payload).split("\n")[2], "base64").toString("utf8");
    }
  };
  try {
    const enc = { enabled: true, shell: true, credentialId: "xnote-enc" };
    const d1 = makeDevice(
      makeDocs({ s: { title: "壳", content: "壳托管口令的正文" } }),
      Object.assign({}, cfg, { enc: enc })
    );
    let r = await d1.engine.run();
    check("壳托管口令加密推送成功", r.ok === true, JSON.stringify(r));
    const raw = await remote.get(cfg, "docs/s.md");
    check("远端是密文载荷", raw.ok && raw.text.indexOf("XNOTE-ENC1\n") === 0);
    check("远端不含明文", raw.ok && raw.text.indexOf("壳托管口令的正文") < 0);

    const d2 = makeDevice(makeDocs({}), Object.assign({}, cfg, { enc: enc }));
    r = await d2.engine.run();
    eq("另一端拉取成功", r.pulled, 1);
    eq("另一端还原明文", d2.docs.map.get("s").content, "壳托管口令的正文");
    check("壳能力按 credential id 被调用", seen.some((x) => x[1] === "xnote-enc"));
    check("配置里没有口令值", !Object.prototype.hasOwnProperty.call(enc, "passphrase"));
  } finally {
    delete global.XMarkHost;
  }
}

async function caseShellRemote() {
  console.log("\n[F] 壳托管 WebDAV 密钥：页面不读密钥，credential.request 代发");
  const calls = [];
  const hostChecks = [];
  global.XMarkHost = {
    credentialRequestReady: () => true,
    ensureNetHost: async (host, port, scheme) => {
      hostChecks.push([host, port, scheme]);
      return true;
    },
    credentialRequest: async (args) => {
      calls.push(args);
      const init = { method: args.method, headers: args.headers || {} };
      if (args.method === "PUT") {
        init.body = args.bodyEncoding === "base64" ? Buffer.from(args.body, "base64") : args.body;
      }
      const res = await fetch(args.url, init);
      const bytes = Buffer.from(await res.arrayBuffer());
      const headers = {};
      res.headers.forEach((value, key) => { headers[key] = value; });
      return { status: res.status, headers: headers, body: bytes.toString("base64") };
    }
  };
  try {
    const cfg = {
      kind: "webdav", scheme: "http", baseUrl: HOST, user: "demo", root: "t6",
      shell: true, credentialId: "xnote-webdav"
    };
    const t = await remote.test(cfg);
    check("壳托管 test() 通过", t.ok === true, JSON.stringify(t));
    check("请求里带 credential id", calls.length >= 3 && calls.every((c) => c.id === "xnote-webdav"));
    check("WebDAV 使用 basic 认证描述", calls.every((c) => c.auth && c.auth.type === "basic" && c.auth.user === "demo" && c.auth.password_field === "pass"));
    check("ensureNetHost 被调用", hostChecks.length > 0 && hostChecks[0][0] === "127.0.0.1");
    check("页面请求不包含密钥值", calls.every((c) => !Object.prototype.hasOwnProperty.call(c, "pass")));
  } finally {
    delete global.XMarkHost;
  }
}

async function caseShellCos() {
  console.log("\n[G] 壳托管 COS 密钥：URL 与 cos-s3 认证描述");
  const calls = [];
  global.XMarkHost = {
    credentialRequestReady: () => true,
    ensureNetHost: async () => true,
    credentialRequest: async (args) => {
      calls.push(args);
      return { status: 200, headers: {}, body: "" };
    }
  };
  try {
    const cfg = {
      kind: "cos", bucket: "b-1", region: "ap-guangzhou", prefix: "xnote",
      shell: true, credentialId: "xnote-cos"
    };
    const res = await remote.put(cfg, "docs/a.md", "hello", "text/markdown; charset=utf-8");
    check("COS 壳托管 PUT 成功", res.ok === true, JSON.stringify(res));
    check("请求带 credential id", calls.length === 1 && calls[0].id === "xnote-cos");
    eq("COS URL", calls[0].url, "https://b-1.cos.ap-guangzhou.myqcloud.com/xnote/docs/a.md");
    eq("Content-Type 透传", calls[0].headers["Content-Type"], "text/markdown; charset=utf-8");
    eq("cos-s3 认证类型", calls[0].auth.type, "cos-s3");
    eq("cos-s3 字段名", [calls[0].auth.access_key_field, calls[0].auth.secret_key_field], ["secretId", "secretKey"]);
    eq("cos-s3 region", calls[0].auth.region, "ap-guangzhou");
    eq("请求体传递", [calls[0].body, calls[0].bodyEncoding], ["hello", "utf8"]);
  } finally {
    delete global.XMarkHost;
  }
}

/* ---------------- 运行 ---------------- */

const servers = [];
let exitCode = 0;
try {
  servers.push(startServer(PORT, []));
  servers.push(startServer(AUTH_PORT, ["--auth", "demo:secret"]));
  const up = (await waitUp(PORT)) && (await waitUp(AUTH_PORT));
  check("mock WebDAV 已就绪（" + PORT + " / " + AUTH_PORT + "）", up);
  if (up) {
    await caseWebdavTransport();
    await caseWebdavAuth();
    await caseSyncTwoDevices();
    await caseEncryption();
    await caseShellEncryption();
    await caseShellRemote();
    await caseShellCos();
  } else {
    failed += 1;
    failures.push("mock WebDAV 没起来");
  }
} catch (err) {
  failed += 1;
  failures.push("测试抛错：" + (err && err.stack ? err.stack : err));
  console.log("测试抛错：" + (err && err.message));
} finally {
  servers.forEach((child) => { try { child.kill(); } catch (err) { /* 忽略 */ } });
}

console.log("\n========================================");
console.log("通过 " + passed + " / " + (passed + failed));
if (failed) {
  console.log("失败项：");
  failures.forEach((f) => console.log("  - " + f));
  exitCode = 1;
} else {
  console.log("传输层 + 同步端到端测试全过。");
}
process.exit(exitCode);

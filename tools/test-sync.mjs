#!/usr/bin/env node
/**
 * tools/test-sync.mjs — 云同步引擎的确定性单元测试（零依赖，Node 18+）
 *
 * 为什么要有它：sync.js 的冲突/墓碑/三方比对是「静默出错」的典型地带——
 * 编译通过、界面正常，但可能悄悄丢一篇文档。这里用一个内存远端 + 内存本地库，
 * 把每一种状态迁移都跑一遍并断言结果。
 *
 * 用法：node tools/test-sync.mjs   （退出码 0 = 全过）
 */
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const sync = require("../web/js/sync.js");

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

/* ---------------- 测试替身：内存远端 ---------------- */

function makeRemote() {
  const store = new Map();
  const stats = { get: 0, put: 0, del: 0 };
  const cfg = { kind: "webdav", webdav: {} };
  return {
    store,
    stats,
    cfg,
    async get(_c, key) {
      stats.get += 1;
      if (!store.has(key)) return { ok: false, code: "ENOTFOUND", message: "没有这个对象" };
      return { ok: true, text: store.get(key) };
    },
    async put(_c, key, body) {
      stats.put += 1;
      store.set(key, String(body));
      return { ok: true, bytes: String(body).length };
    },
    async del(_c, key) {
      stats.del += 1;
      if (!store.has(key)) return { ok: false, code: "ENOTFOUND", message: "没有这个对象" };
      store.delete(key);
      return { ok: true };
    },
    crypto: {
      isEncrypted: () => false,
      newSalt: () => "c2FsdA==",
      deriveKey: async () => { throw new Error("本用例未开启加密"); },
      encrypt: () => { throw new Error("本用例未开启加密"); },
      decrypt: () => { throw new Error("本用例未开启加密"); }
    }
  };
}

/* ---------------- 测试替身：内存本地库 ---------------- */

let copySeq = 0;

function makeDocs(initial) {
  const map = new Map();
  Object.entries(initial || {}).forEach(([id, v]) => map.set(id, Object.assign({ createdAt: 1000, updatedAt: 1000 }, v)));
  const metaOf = (id) => {
    const v = map.get(id);
    return {
      id,
      title: v.title,
      createdAt: v.createdAt,
      updatedAt: v.updatedAt,
      pinned: !!v.pinned,
      words: v.words || 0
    };
  };
  return {
    map,
    list() {
      return [...map.keys()].map(metaOf);
    },
    async read(id) {
      return map.has(id) ? map.get(id).content : null;
    },
    async apply(m, content) {
      const old = map.get(m.id) || { createdAt: m.createdAt || Date.now() };
      map.set(m.id, {
        title: m.title,
        content,
        createdAt: old.createdAt,
        updatedAt: m.updatedAt || Date.now(),
        words: m.words || 0
      });
    },
    async remove(id) {
      map.delete(id);
    },
    async copy(title, content) {
      copySeq += 1;
      const id = "copy-" + copySeq;
      map.set(id, { title, content, createdAt: 2000, updatedAt: 2000, words: 0 });
      return metaOf(id);
    },
    /** 模拟「用户在本机编辑」 */
    edit(id, content, at) {
      const v = map.get(id);
      v.content = content;
      v.updatedAt = at || Date.now();
    },
    title(id, title) {
      map.get(id).title = title;
    }
  };
}

function makeEngine(remote, docs, state) {
  const holder = { state: state || { v: 1, deviceId: "", lastSyncAt: 0, lastResult: null, docs: {}, tombstones: [] } };
  const engine = sync.create({
    remote,
    cfg: { kind: "webdav", webdav: {}, enc: { enabled: false, passphrase: "" } },
    docs,
    getState: () => holder.state,
    saveState: async (next) => { holder.state = next; },
    now: (() => { let t = 100000; return () => (t += 1000); })()
  });
  return { engine, holder };
}

function listRemoteDocs(remote) {
  return [...remote.store.keys()]
    .filter((k) => k.startsWith("docs/") && k.endsWith(".md"))
    .map((k) => k.slice("docs/".length, -3))
    .sort();
}

function remoteIndex(remote) {
  const raw = remote.store.get("index.json");
  return raw ? JSON.parse(raw) : null;
}

/* ---------------- 用例 ---------------- */

async function case1_pushThenNoop() {
  console.log("\n[1] 首次同步推送，第二次同步不应重复上传正文");
  const remote = makeRemote();
  const docs = makeDocs({ a: { title: "A", content: "# A\n正文" }, b: { title: "B", content: "# B" } });
  const { engine } = makeEngine(remote, docs);

  const r1 = await engine.run();
  check("首次 ok", r1.ok === true, JSON.stringify(r1));
  eq("首次推送 2 篇", r1.pushed, 2);
  eq("远端有 2 篇", listRemoteDocs(remote), ["a", "b"]);
  check("远端有 index.json", !!remoteIndex(remote));
  eq("index 里 2 条", Object.keys(remoteIndex(remote).docs).length, 2);
  check("index 带 salt 字段", "salt" in remoteIndex(remote));

  const putsAfterFirst = remote.stats.put;
  const r2 = await engine.run();
  eq("第二次全部一致", r2.unchanged, 2);
  eq("第二次不写正文", remote.stats.put - putsAfterFirst, 0);
}

async function case2_pullRemoteChange() {
  console.log("\n[2] 远端改了一篇 → 拉回本地");
  const remote = makeRemote();
  const docs = makeDocs({ a: { title: "A", content: "v1" } });
  const { engine } = makeEngine(remote, docs);
  await engine.run();

  // 另一台设备改了正文并更新 index（模拟）
  const idx = remoteIndex(remote);
  const hash = await sync.contentHash("v2-from-remote");
  remote.store.set("docs/a.md", "v2-from-remote");
  idx.docs.a.contentHash = hash;
  idx.docs.a.title = "A2";
  remote.store.set("index.json", JSON.stringify(idx));

  const r = await engine.run();
  eq("拉取 1 篇", r.pulled, 1);
  eq("本地正文更新", docs.map.get("a").content, "v2-from-remote");
  eq("本地标题更新", docs.map.get("a").title, "A2");
}

async function case3_localChangePush() {
  console.log("\n[3] 本地改了一篇 → 推到远端");
  const remote = makeRemote();
  const docs = makeDocs({ a: { title: "A", content: "v1" } });
  const { engine } = makeEngine(remote, docs);
  await engine.run();

  docs.edit("a", "v2-local", 5000);
  const r = await engine.run();
  eq("推送 1 篇", r.pushed, 1);
  eq("远端正文更新", remote.store.get("docs/a.md"), "v2-local");
  eq("index 指纹同步", remoteIndex(remote).docs.a.contentHash, await sync.contentHash("v2-local"));
}

async function case4_conflict() {
  console.log("\n[4] 两边都改 → 保留本地 + 远端旧版变成冲突副本");
  const remote = makeRemote();
  const docs = makeDocs({ a: { title: "A", content: "base" } });
  const { engine } = makeEngine(remote, docs);
  await engine.run();

  // 远端被另一台设备改了
  const idx = remoteIndex(remote);
  remote.store.set("docs/a.md", "remote-edit");
  idx.docs.a.contentHash = await sync.contentHash("remote-edit");
  remote.store.set("index.json", JSON.stringify(idx));
  // 本地也改了
  docs.edit("a", "local-edit", 7000);

  const r = await engine.run();
  eq("记 1 次冲突", r.conflicts, 1);
  eq("本地保留自己的版本", docs.map.get("a").content, "local-edit");
  const copyIds = [...docs.map.keys()].filter((id) => id.startsWith("copy-"));
  eq("生成 1 篇冲突副本", copyIds.length, 1);
  check("冲突副本标题带「冲突」", /冲突/.test(docs.map.get(copyIds[0]).title), docs.map.get(copyIds[0]).title);
  eq("冲突副本内容是远端版本", docs.map.get(copyIds[0]).content, "remote-edit");
  eq("远端最终是本地版本", remote.store.get("docs/a.md"), "local-edit");
  eq("远端也有冲突副本", listRemoteDocs(remote).length, 2);
}

async function case5_deletePropagates() {
  console.log("\n[5] 本地删除 → 墓碑 → 另一台设备拉取时删除本地");
  const remote = makeRemote();
  const docs = makeDocs({ a: { title: "A", content: "x" }, b: { title: "B", content: "y" } });
  const { engine, holder } = makeEngine(remote, docs);
  await engine.run();

  const hashA = await sync.contentHash("x");
  docs.map.delete("a");
  // 直接调用引擎前，模拟 store.deleteDoc 写入墓碑（app 层负责）
  holder.state = Object.assign({}, holder.state, {
    tombstones: [{ id: "a", deletedAt: 90000, hash: hashA }]
  });

  const r = await engine.run();
  eq("传播删除 1 篇", r.deleted, 1);
  eq("远端正文被删", remote.store.has("docs/a.md"), false);
  eq("index 里没有 a", !!remoteIndex(remote).docs.a, false);
  check("index 有墓碑", remoteIndex(remote).tombstones.some((t) => t.id === "a"));

  // 第二台设备：只有远端
  const docs2 = makeDocs({ b: { title: "B", content: "y" } });
  const { engine: engine2 } = makeEngine(remote, docs2);
  await engine2.run();
  eq("另一台设备没有 a", docs2.map.has("a"), false);
  eq("另一台设备保留 b", docs2.map.has("b"), true);
}

async function case6_restoreAfterRemoteEdit() {
  console.log("\n[6] 删除后另一台设备又改了 → 以用户数据优先，恢复回来");
  const remote = makeRemote();
  const docs = makeDocs({ a: { title: "A", content: "x" } });
  const { engine, holder } = makeEngine(remote, docs);
  await engine.run();

  const hashA = await sync.contentHash("x");
  docs.map.delete("a");
  holder.state = Object.assign({}, holder.state, { tombstones: [{ id: "a", deletedAt: 90000, hash: hashA }] });

  // 远端被改了（不是删除时的 hash）
  const idx = remoteIndex(remote);
  remote.store.set("docs/a.md", "edited-after-delete");
  idx.docs.a.contentHash = await sync.contentHash("edited-after-delete");
  remote.store.set("index.json", JSON.stringify(idx));

  const r = await engine.run();
  eq("恢复 1 篇", r.restored, 1);
  eq("本地恢复出 a", docs.map.has("a"), true);
  eq("恢复的是远端新内容", docs.map.get("a").content, "edited-after-delete");
}

async function case7_badRemoteIndex() {
  console.log("\n[7] 远端 index.json 坏掉 → 报错而不是把本地清空");
  const remote = makeRemote();
  const docs = makeDocs({ a: { title: "A", content: "x" } });
  const { engine } = makeEngine(remote, docs);
  remote.store.set("index.json", "{ 这不是 JSON");

  const r = await engine.run();
  eq("返回失败", r.ok, false);
  eq("错误码是 EINDEX", r.code, "EINDEX");
  eq("本地文档没被动", docs.map.get("a").content, "x");
}

async function case8_noConfig() {
  console.log("\n[8] 没配置远端 → 直接拒绝，不发任何请求");
  const remote = makeRemote();
  const docs = makeDocs({ a: { title: "A", content: "x" } });
  const engine = sync.create({
    remote,
    cfg: { kind: "none", enc: { enabled: false } },
    docs,
    state: { v: 1, deviceId: "", docs: {}, tombstones: [], lastSyncAt: 0 },
    saveState: async (s) => s
  });
  const r = await engine.run();
  eq("错误码 ECONFIG", r.code, "ECONFIG");
  eq("没有发出任何请求", remote.stats.get + remote.stats.put + remote.stats.del, 0);
}

/* ---------------- 运行 ---------------- */

const cases = [
  case1_pushThenNoop,
  case2_pullRemoteChange,
  case3_localChangePush,
  case4_conflict,
  case5_deletePropagates,
  case6_restoreAfterRemoteEdit,
  case7_badRemoteIndex,
  case8_noConfig
];

for (const fn of cases) {
  try {
    await fn();
  } catch (err) {
    failed += 1;
    failures.push(fn.name + " 抛错：" + (err && err.stack ? err.stack : err));
    console.log("  FAIL " + fn.name + " 抛错：" + (err && err.message));
  }
}

console.log("\n========================================");
console.log("通过 " + passed + " / " + (passed + failed));
if (failed) {
  console.log("失败项：");
  failures.forEach((f) => console.log("  - " + f));
  process.exit(1);
}
console.log("同步引擎单元测试全过。");

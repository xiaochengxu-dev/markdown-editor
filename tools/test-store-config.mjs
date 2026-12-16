#!/usr/bin/env node
/**
 * tools/test-store-config.mjs —— XShell 配置落盘（config.json + secrets.json）单测（零依赖，Node 18+）
 *
 * store.js 依赖 window / XMarkHost，这里用内存假宿主跑同一份源码，验证：
 *   1. 旧 settings.json 一次性迁移：非敏感进 config.app、敏感进 secrets.json、未知字段保留、旧文件归档后移除；
 *   2. saveSettings 拆分与合并：保存后 config 里永远不出现敏感字段，未知 config 字段不丢；
 *   3. saveTheme 只改 config.theme；
 *   4. 缺失 secrets.json 按空处理；config 里意外出现的敏感字段会被搬到 secrets；
 *   5. 损坏的 config.json 先归档，再用 config.json.bak 恢复。
 *
 * 用法：node tools/test-store-config.mjs （退出码 0 = 全过）
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const STORE_SRC = readFileSync(join(ROOT, "web", "js", "store.js"), "utf8");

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
  check(name, JSON.stringify(actual) === JSON.stringify(expected),
    "实际 " + JSON.stringify(actual) + "，期望 " + JSON.stringify(expected));
}

function memoryStorage(seed) {
  const map = new Map(Object.entries(seed || {}));
  return {
    getItem(key) { return map.has(key) ? map.get(key) : null; },
    setItem(key, value) { map.set(key, String(value)); },
    removeItem(key) { map.delete(key); },
    key(index) { return Array.from(map.keys())[index] || null; },
    get length() { return map.size; }
  };
}

async function boot(files, prefs, options) {
  const calls = [];
  const credentials = {};
  const host = {
    ready: Promise.resolve(),
    state: { kind: "xshell", own: { grant_id: "g-own" } },
    has: () => true,
    fsRead: async (rel) => {
      if (!(rel in files)) {
        const err = new Error("ENOENT");
        err.code = "ENOENT";
        throw err;
      }
      calls.push("read:" + rel);
      return String(files[rel]);
    },
    fsWrite: async (rel, text) => {
      files[rel] = String(text);
      calls.push("write:" + rel);
      return { size: String(text).length };
    },
    fsStat: async (rel) => ({ exists: rel in files, is_dir: false, modified_ms: Date.now() }),
    fsList: async () => ({ items: [] }),
    fsRemove: async (rel) => {
      if (!(rel in files)) {
        const err = new Error("ENOENT");
        err.code = "ENOENT";
        throw err;
      }
      delete files[rel];
      calls.push("remove:" + rel);
      return { ok: true };
    },
    fsMkdir: async () => ({ ok: true })
  };
  if (options && options.credential) {
    host.credentialSave = async (id, fields, label) => {
      credentials[id] = { id: id, fields: JSON.parse(JSON.stringify(fields || {})), label: label || "" };
      calls.push("credential.save:" + id);
      return { credential: { id: id, kind: "note", label: label || "", fields: Object.keys(fields || {}) } };
    };
    host.credentialPatch = async (id, fields) => {
      if (!credentials[id]) {
        const err = new Error("凭据不存在");
        err.code = "EIO";
        throw err;
      }
      Object.assign(credentials[id].fields, JSON.parse(JSON.stringify(fields || {})));
      calls.push("credential.patch:" + id);
      return { credential: { id: id, kind: "note", label: credentials[id].label, fields: Object.keys(credentials[id].fields) } };
    };
    host.credentialEncrypt = async () => "XNOTE-ENC1\niv\ncipher";
    host.credentialDecrypt = async () => "plain";
  }
  if (options && options.remote) {
    host.credentialRequestReady = () => true;
    host.hasPerm = (name) => name === "net.fetch";
    host.credentialRequest = async () => ({ status: 200, headers: {}, body: "" });
    host.ensureNetHost = async () => true;
  }
  const localStorage = memoryStorage(prefs ? { "xui.prefs.v1": JSON.stringify(prefs) } : {});
  const fakeWindow = {
    console,
    XMarkHost: host,
    localStorage,
    setTimeout,
    clearTimeout,
    indexedDB: undefined,
    BroadcastChannel: undefined
  };
  new Function("window", STORE_SRC)(fakeWindow);
  await fakeWindow.XMarkStore.ready;
  return { store: fakeWindow.XMarkStore, files, calls, localStorage, credentials };
}

function parse(files, name) {
  return JSON.parse(files[name]);
}

function noSecretValues(text, values) {
  return values.every((value) => !String(text).includes(value));
}

const SECRET_VALUES = ["dav-pass", "legacy-token", "top-secret", "sid-value", "skey-value", "phrase-value"];

/* ---------------- 1. 旧 settings.json 迁移 ---------------- */
console.log("\n[1] 旧 settings.json → config.json + secrets.json");

{
  const legacyText = JSON.stringify({
    version: 1,
    editor: { mode: "sv", fontSize: 20, lineWidth: 900, typewriter: true, autosaveMs: 1500 },
    ui: { sidebar: false, outline: true },
    remote: {
      kind: "webdav",
      webdav: { scheme: "https", baseUrl: "dav.example.com/root", user: "alice", pass: "dav-pass", root: "xnote", token: "legacy-token" },
      cos: { bucket: "b-123", region: "ap-guangzhou", prefix: "xnote", imagePrefix: "img", domain: "", secretId: "sid-value", secretKey: "skey-value" },
      enc: { enabled: true, passphrase: "phrase-value" },
      remember: true,
      autoSync: true,
      futureField: "keep"
    },
    futureTop: { a: 1 },
    token: "top-secret"
  }, null, 2);
  const files = { "settings.json": legacyText };
  const prefs = { mode: "light", skin: "jade", customAccent: "#123456", density: "comfortable", motion: "subtle" };
  const { store, files: out, calls } = await boot(files, prefs);

  eq("mode = xshell", store.mode, "xshell");
  eq("settings 合成 editor", store.settings.editor.mode, "sv");
  eq("settings 合成 ui", store.settings.ui, { sidebar: false, outline: true });
  eq("settings 从 secrets 合成 webdav.pass", store.settings.remote.webdav.pass, "dav-pass");
  eq("settings 从 secrets 合成 cos.secretId", store.settings.remote.cos.secretId, "sid-value");
  eq("settings 从 secrets 合成 cos.secretKey", store.settings.remote.cos.secretKey, "skey-value");
  eq("settings 从 secrets 合成 enc.passphrase", store.settings.remote.enc.passphrase, "phrase-value");
  eq("settings 保留 autoSync", store.settings.remote.autoSync, true);

  check("生成了 config.json 与 secrets.json", "config.json" in out && "secrets.json" in out);
  const config = parse(out, "config.json");
  const secrets = parse(out, "secrets.json");
  eq("schemaVersion = 1", config.schemaVersion, 1);
  eq("theme 从旧 localStorage 迁移", config.theme, {
    mode: "light", skin: "jade", customAccent: "#123456", density: "comfortable", motion: "subtle"
  });
  eq("非敏感 editor 进 app", config.app.editor, { mode: "sv", fontSize: 20, lineWidth: 900, typewriter: true, autosaveMs: 1500 });
  eq("非敏感 ui 进 app", config.app.ui, { sidebar: false, outline: true });
  eq("非敏感 remote 进 app", config.app.remote.webdav.baseUrl, "dav.example.com/root");
  eq("未知 remote 字段保留在 config", config.app.remote.futureField, "keep");
  check("未知顶层字段保留在 app", config.app.futureTop && config.app.futureTop.a === 1);
  check("config 不含任何敏感值", noSecretValues(JSON.stringify(config), SECRET_VALUES),
    JSON.stringify(config).slice(0, 300));
  eq("secrets.webdav.pass", secrets.webdav.pass, "dav-pass");
  eq("secrets.cos.secretId", secrets.cos.secretId, "sid-value");
  eq("secrets.cos.secretKey", secrets.cos.secretKey, "skey-value");
  eq("secrets.enc.passphrase", secrets.enc.passphrase, "phrase-value");
  eq("未知敏感字段也进 secrets", secrets.webdav.pass && secrets.webdav.token, "legacy-token");
  eq("顶层敏感字段进 secrets", secrets.token, "top-secret");

  check("旧 settings.json 已移除", !("settings.json" in out));
  eq("旧 settings.json 原样归档", out["settings.migrated.json"], legacyText);
  check("归档发生在写入之后", calls.indexOf("write:settings.migrated.json") > calls.indexOf("write:config.json"));
}

/* ---------------- 2. saveSettings 拆分与未知字段保留 ---------------- */
console.log("\n[2] saveSettings 拆分与未知字段保留");

{
  const files = {
    "config.json": JSON.stringify({
      schemaVersion: 1,
      theme: { mode: "dark", skin: "amber", customAccent: null, density: "default", motion: "full" },
      plugins: { "my-plugin": { enabled: false, config: { keep: true } } },
      futureTop: { keep: true },
      app: {
        editor: { mode: "ir", fontSize: 16, lineWidth: 780, typewriter: false, autosaveMs: 800 },
        ui: { sidebar: true, outline: false },
        remote: {
          kind: "webdav",
          webdav: { scheme: "https", baseUrl: "old.example.com", user: "u", root: "xnote", token: "old-remote-token" },
          cos: { bucket: "", region: "", prefix: "xnote", imagePrefix: "md-img", domain: "" },
          enc: { enabled: false },
          remember: true,
          autoSync: false,
          futureRemote: { keep: 1 }
        },
        futureApp: { keep: true }
      }
    })
  };
  const { store, files: out } = await boot(files, null);

  check("读取时把 config 里的敏感字段搬到 secrets", "secrets.json" in out);
  eq("读取后 settings.webdav.token 来自 secrets", store.settings.remote.webdav.token, undefined);

  await store.saveSettings({
    editor: { fontSize: 22 },
    remote: { kind: "cos", cos: { bucket: "new-bucket", secretId: "new-id", secretKey: "new-key" } }
  });

  const config = parse(out, "config.json");
  const secrets = parse(out, "secrets.json");
  eq("新 editor 值写入 app", config.app.editor.fontSize, 22);
  eq("remote.kind 更新", config.app.remote.kind, "cos");
  eq("cos 非敏感字段更新", config.app.remote.cos.bucket, "new-bucket");
  check("config 不含新的敏感值", noSecretValues(JSON.stringify(config), ["new-id", "new-key"]));
  eq("secrets 更新 cos.secretId", secrets.cos.secretId, "new-id");
  eq("secrets 更新 cos.secretKey", secrets.cos.secretKey, "new-key");
  eq("secrets 保留旧的未知 webdav.token", secrets.webdav.token, "old-remote-token");
  eq("未知 app 字段保留", config.app.futureApp, { keep: true });
  eq("未知 remote 字段保留", config.app.remote.futureRemote, { keep: 1 });
  eq("未知顶层字段保留", config.futureTop, { keep: true });
  eq("plugins 保留", config.plugins["my-plugin"].config, { keep: true });
  eq("theme 不被 saveSettings 改动", config.theme.mode, "dark");
  check("写 config 前刷新了 config.json.bak", "config.json.bak" in out);
}

/* ---------------- 3. saveTheme 只改 config.theme ---------------- */
console.log("\n[3] saveTheme 只改 config.theme");

{
  const files = {
    "config.json": JSON.stringify({
      schemaVersion: 1,
      theme: { mode: "dark", skin: "amber", customAccent: null, density: "default", motion: "full", futureThemeField: 1 },
      app: { editor: { fontSize: 18 }, futureApp: "x" }
    })
  };
  const { store, files: out } = await boot(files, null);
  await store.saveTheme({ mode: "light", skin: "crimson", customAccent: null, density: "compact", motion: "reduced" });
  const config = parse(out, "config.json");
  eq("theme.mode 更新", config.theme.mode, "light");
  eq("theme.skin 更新", config.theme.skin, "crimson");
  eq("theme.density 更新", config.theme.density, "compact");
  eq("theme.motion 更新", config.theme.motion, "reduced");
  eq("未知 theme 字段保留", config.theme.futureThemeField, 1);
  eq("app 不受影响", config.app, { editor: { fontSize: 18 }, futureApp: "x" });
  eq("store.theme 同步", store.theme.mode, "light");
}

/* ---------------- 4. 缺失 secrets / config 里意外的敏感字段 ---------------- */
console.log("\n[4] 缺失 secrets 按空处理；config 意外敏感字段被搬走");

{
  const files = {
    "config.json": JSON.stringify({
      schemaVersion: 1,
      theme: { mode: "dark", skin: "amber", customAccent: null, density: "default", motion: "full" },
      futureTop: { x: 1 },
      app: {
        editor: { mode: "ir", fontSize: 16, lineWidth: 780, typewriter: false, autosaveMs: 800 },
        ui: { sidebar: true, outline: false },
        remote: {
          kind: "cos",
          webdav: { scheme: "https", baseUrl: "", user: "", pass: "leaked-pass", root: "xnote" },
          cos: { bucket: "b-1", region: "ap-guangzhou", prefix: "xnote", imagePrefix: "md-img", domain: "", secretId: "leaked-id", secretKey: "leaked-key" },
          enc: { enabled: true, passphrase: "leaked-phrase" },
          remember: true,
          autoSync: false
        }
      }
    })
  };
  const { store, files: out } = await boot(files, null);
  const config = parse(out, "config.json");
  const secrets = parse(out, "secrets.json");
  eq("config 里的 pass 被搬走", config.app.remote.webdav.pass, undefined);
  eq("config 里的 secretId 被搬走", config.app.remote.cos.secretId, undefined);
  eq("config 里的 secretKey 被搬走", config.app.remote.cos.secretKey, undefined);
  eq("config 里的 passphrase 被搬走", config.app.remote.enc.passphrase, undefined);
  check("config 不含泄漏值", noSecretValues(JSON.stringify(config), ["leaked-pass", "leaked-id", "leaked-key", "leaked-phrase"]));
  eq("secrets 收到 webdav.pass", secrets.webdav.pass, "leaked-pass");
  eq("secrets 收到 cos.secretId", secrets.cos.secretId, "leaked-id");
  eq("secrets 收到 cos.secretKey", secrets.cos.secretKey, "leaked-key");
  eq("secrets 收到 enc.passphrase", secrets.enc.passphrase, "leaked-phrase");
  eq("settings 合成后仍能读到", store.settings.remote.cos.secretKey, "leaked-key");
  eq("未知顶层字段保留", config.futureTop, { x: 1 });
  check("secrets.json 已创建", "secrets.json" in out);
}

{
  const files = {
    "config.json": JSON.stringify({
      schemaVersion: 1,
      theme: { mode: "dark", skin: "amber", customAccent: null, density: "default", motion: "full" },
      app: {
        editor: { mode: "ir", fontSize: 16, lineWidth: 780, typewriter: false, autosaveMs: 800 },
        ui: { sidebar: true, outline: false },
        remote: {
          kind: "cos",
          cos: { bucket: "b-1", region: "ap-guangzhou", prefix: "xnote", imagePrefix: "md-img", domain: "", secretId: "", secretKey: "" }
        }
      }
    })
  };
  const { store } = await boot(files, null);
  eq("缺失 secrets 时 secretId 为空", store.settings.remote.cos.secretId, "");
  eq("缺失 secrets 时 secretKey 为空", store.settings.remote.cos.secretKey, "");
  eq("缺失 secrets 不假装有值", store.settings.remote.webdav.pass, "");
  check("没有 sensitive 时不创建 secrets.json", !("secrets.json" in files));
}

/* ---------------- 5. 损坏 config 归档 + .bak 恢复 ---------------- */
console.log("\n[5] 损坏 config.json：先归档，再用 .bak 恢复");

{
  const goodConfig = JSON.stringify({
    schemaVersion: 1,
    theme: { mode: "light", skin: "azure", customAccent: null, density: "default", motion: "full" },
    app: { editor: { mode: "ir", fontSize: 16, lineWidth: 780, typewriter: false, autosaveMs: 800 }, futureApp: { keep: true } }
  }, null, 2);
  const files = {
    "config.json": "{ this is not json",
    "config.json.bak": goodConfig
  };
  const { store, files: out } = await boot(files, null);
  const config = parse(out, "config.json");
  eq("从 .bak 恢复 theme", config.theme.skin, "azure");
  eq("从 .bak 恢复 app", config.app.editor.fontSize, 16);
  eq("未知 app 字段保留", config.app.futureApp, { keep: true });
  const corruptName = Object.keys(out).find((name) => /^config\.corrupt-\d+\.json$/.test(name));
  check("损坏的原 config 已归档", !!corruptName);
  eq("归档内容是原始损坏文本", corruptName ? out[corruptName] : null, "{ this is not json");
  eq(".bak 没有被损坏文本覆盖", out["config.json.bak"], goodConfig);
  check("store 恢复正常", store.settings.editor.lineWidth === 780 && store.theme.mode === "light");
}

/* ---------------- 6. 损坏 secrets 归档后按空 ---------------- */
console.log("\n[6] 损坏 secrets.json：先归档，再按空处理");

{
  const files = {
    "config.json": JSON.stringify({
      schemaVersion: 1,
      theme: { mode: "dark", skin: "amber", customAccent: null, density: "default", motion: "full" },
      app: {
        editor: { mode: "ir", fontSize: 16, lineWidth: 780, typewriter: false, autosaveMs: 800 },
        ui: { sidebar: true, outline: false },
        remote: { kind: "cos", cos: { bucket: "b-1", region: "ap-guangzhou", prefix: "xnote", imagePrefix: "md-img", domain: "" } }
      }
    }),
    "secrets.json": "{ broken secrets"
  };
  const { store, files: out } = await boot(files, null);
  const secrets = parse(out, "secrets.json");
  eq("损坏后重建为合法空 secrets", secrets.schemaVersion, 1);
  const archive = Object.keys(out).find((name) => /^secrets\.corrupt-\d+\.json$/.test(name));
  check("损坏的 secrets 已归档", !!archive);
  eq("归档内容是原始损坏文本", archive ? out[archive] : null, "{ broken secrets");
  eq("损坏 secrets 按空处理", store.settings.remote.cos.secretId, "");
}

/* ---------------- 7. config.json 已存在时仍补合并旧 settings.json ---------------- */
console.log("\n[7] config.json 已存在时仍合并旧 settings.json 的缺项与凭据");

{
  const files = {
    "config.json": JSON.stringify({
      schemaVersion: 1,
      theme: { mode: "dark", skin: "amber", customAccent: null, density: "default", motion: "full" },
      app: {
        editor: { mode: "ir", fontSize: 16, lineWidth: 780, typewriter: false, autosaveMs: 800 },
        remote: {
          kind: "webdav",
          webdav: { scheme: "https", baseUrl: "old.example.com", root: "xnote" }
        }
      }
    }),
    "settings.json": JSON.stringify({
      version: 1,
      editor: { mode: "sv", fontSize: 20 },
      remote: {
        kind: "webdav",
        webdav: { scheme: "https", baseUrl: "legacy.example.com", user: "alice", pass: "dav-pass", root: "xnote" },
        cos: { bucket: "b-1", secretId: "sid-value", secretKey: "skey-value" },
        enc: { enabled: true, passphrase: "phrase-value" }
      },
      futureTop: { a: 1 }
    })
  };
  const { store, files: out } = await boot(files, null);
  const config = parse(out, "config.json");
  const secrets = parse(out, "secrets.json");
  eq("已有 editor 不被旧文件覆盖", config.app.editor.mode, "ir");
  eq("旧文件补齐 editor 缺项", config.app.editor.fontSize, 16);
  eq("旧文件补齐 webdav.user", config.app.remote.webdav.user, "alice");
  eq("已有 baseUrl 不被旧文件覆盖", config.app.remote.webdav.baseUrl, "old.example.com");
  check("config 不含旧凭据", noSecretValues(JSON.stringify(config), ["dav-pass", "sid-value", "skey-value", "phrase-value"]));
  eq("旧凭据进 secrets", secrets.webdav.pass, "dav-pass");
  eq("旧 COS 密钥进 secrets", secrets.cos.secretKey, "skey-value");
  eq("旧未知顶层字段补进 app", config.app.futureTop, { a: 1 });
  eq("旧凭据可从 settings 合成", store.settings.remote.webdav.pass, "dav-pass");
  check("旧 settings.json 已归档", !("settings.json" in out) && "settings.migrated.json" in out);
}

console.log("\n[8] 加密口令迁入壳凭据，secrets.json 不再保留");

{
  const files = {
    "config.json": JSON.stringify({
      schemaVersion: 1,
      theme: { mode: "dark", skin: "amber", customAccent: null, density: "default", motion: "full" },
      app: {
        editor: { mode: "ir", fontSize: 16, lineWidth: 780, typewriter: false, autosaveMs: 800 },
        remote: {
          kind: "cos",
          cos: { bucket: "b-1", region: "ap-guangzhou", prefix: "xnote" },
          enc: { enabled: true, passphrase: "" },
          remember: true
        }
      }
    }),
    "secrets.json": JSON.stringify({
      schemaVersion: 1,
      enc: { passphrase: "phrase-value" },
      cos: { secretId: "sid-value", secretKey: "skey-value" }
    })
  };
  const { store, files: out, credentials } = await boot(files, null, { credential: true });
  const config = parse(out, "config.json");
  const secrets = parse(out, "secrets.json");
  eq("口令进入壳凭据", credentials["xnote-enc"].fields.passphrase, "phrase-value");
  eq("config 标记 shell 托管", config.app.remote.enc.shell, true);
  eq("secrets 不再有口令", secrets.enc && secrets.enc.passphrase, undefined);
  eq("运行期 settings 不拿口令", store.settings.remote.enc.passphrase, "");
  eq("运行期 settings 知道 shell 托管", store.settings.remote.enc.shell, true);
  eq("其它远端凭据仍在 secrets", secrets.cos.secretKey, "skey-value");
  check("config 中不出现口令明文", noSecretValues(JSON.stringify(config), ["phrase-value"]));
}

console.log("\n[9] WebDAV/COS 远端密钥迁入壳；后续单字段更新走 patch");

{
  const files = {
    "config.json": JSON.stringify({
      schemaVersion: 1,
      theme: { mode: "dark", skin: "amber", customAccent: null, density: "default", motion: "full" },
      app: {
        remote: {
          kind: "cos",
          webdav: { scheme: "https", baseUrl: "dav.example.com/xnote", user: "alice", root: "xnote" },
          cos: { bucket: "b-1", region: "ap-guangzhou", prefix: "xnote", imagePrefix: "md-img" },
          enc: { enabled: true },
          remember: true
        }
      }
    }),
    "secrets.json": JSON.stringify({
      schemaVersion: 1,
      webdav: { pass: "dav-pass", token: "keep-token" },
      cos: { secretId: "sid-value", secretKey: "skey-value" },
      enc: { passphrase: "phrase-value" }
    })
  };
  const { store, files: out, credentials } = await boot(files, null, { credential: true, remote: true });
  const config = parse(out, "config.json");
  const secrets = parse(out, "secrets.json");
  eq("WebDAV 密钥进入壳", credentials["xnote-webdav"].fields.pass, "dav-pass");
  eq("COS 密钥进入壳", credentials["xnote-cos"].fields.secretKey, "skey-value");
  eq("加密口令进入壳", credentials["xnote-enc"].fields.passphrase, "phrase-value");
  eq("WebDAV 标记 shell", config.app.remote.webdav.shell, true);
  eq("COS 标记 shell", config.app.remote.cos.shell, true);
  eq("加密标记 shell", config.app.remote.enc.shell, true);
  check("secrets 不再有 WebDAV 密钥", secrets.webdav.pass === undefined);
  eq("未知 WebDAV 敏感字段保留", secrets.webdav.token, "keep-token");
  check("secrets 不再有 COS 密钥", !secrets.cos);
  eq("运行期 WebDAV shell", store.settings.remote.webdav.shell, true);
  eq("运行期 COS shell", store.settings.remote.cos.shell, true);
  eq("运行期 COS 密钥为空", store.settings.remote.cos.secretKey, "");

  const next = await store.saveSettings({ remote: { cos: { secretKey: "new-skey" } } });
  eq("COS 单字段更新保留 SecretId", credentials["xnote-cos"].fields.secretId, "sid-value");
  eq("COS 单字段更新写入新密钥", credentials["xnote-cos"].fields.secretKey, "new-skey");
  eq("保存后 COS 仍标记 shell", parse(out, "config.json").app.remote.cos.shell, true);
  check("保存后 secrets 不写新密钥", parse(out, "secrets.json").cos.secretKey === undefined);
  eq("保存后运行期 settings 仍为空", next.remote.cos.secretKey, "");
}

console.log("");
console.log("[store-config] 通过 " + passed + " 项，失败 " + failed + " 项。");
if (failed > 0) {
  for (const item of failures) console.error("  ✗ " + item);
  process.exit(1);
}

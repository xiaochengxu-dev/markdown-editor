/* 本地存储层（js/store.js）
 *
 * 目标：一套文档模型，三种落盘方式，且用户的正文永远是**纯 Markdown 文本**。
 *
 *   XShellStore   fs.own → library.json / docs/<id>.md / settings.json / exports/
 *   BrowserStore  IndexedDB "xnote" v1 → kv(library,settings) + docs(meta) + bodies(content)
 *   LocalStore    localStorage（file:// 或 IndexedDB 被禁用时的兜底）
 *
 * 写库顺序：先写正文，再写 library.json。索引坏了可以从 docs/ 重建，正文坏了就真没了。
 * 正文与元数据分离：侧栏读列表不需要把每篇文章都读进内存。
 */
(function (global) {
  "use strict";

  var DB_NAME = "xnote";
  var DB_VERSION = 1;
  var LS_PREFIX = "xnote:";

  /* ---------------- 通用工具 ---------------- */

  function uid() {
    return "d-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
  }

  function emptyLibrary() {
    return { version: 1, docs: [], lastOpenId: null };
  }

  function safeJsonParse(text, fallback) {
    try {
      var v = JSON.parse(text);
      return v == null ? fallback : v;
    } catch (e) {
      return fallback;
    }
  }

  function stripFrontMatter(md) {
    if (!/^---\s*\n/.test(md)) return { body: md, front: "" };
    var end = md.indexOf("\n---", 3);
    if (end < 0) return { body: md, front: "" };
    var after = md.indexOf("\n", end + 4);
    return { body: after < 0 ? "" : md.slice(after + 1), front: md.slice(0, after < 0 ? md.length : after) };
  }

  /** 从正文里猜一个标题：第一个 ATX 标题 → 第一行非空文本 → 未命名。 */
  function deriveTitle(md) {
    var body = stripFrontMatter(String(md || "")).body;
    var lines = body.split(/\r?\n/);
    for (var i = 0; i < lines.length; i += 1) {
      var m = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(lines[i]);
      if (m) return cleanInline(m[1]).slice(0, 120) || "未命名文档";
    }
    for (var j = 0; j < lines.length; j += 1) {
      var t = lines[j].trim();
      if (!t) continue;
      if (/^(?:[-*+]\s|\d+[.)]\s|>|\|\s*:?-{3,}|\`\`\`)/.test(t)) continue;
      return cleanInline(t).slice(0, 120) || "未命名文档";
    }
    return "未命名文档";
  }

  function cleanInline(text) {
    return String(text)
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\`([^\`]*)\`/g, "$1")
      .replace(/[*_~]/g, "")
      .replace(/<[^>]+>/g, "")
      .replace(/\s+/g, " ")
      .trim();
  }

  /** 摘要：去掉代码块 / front matter / 标题符号，供侧栏预览与全文搜索。 */
  function deriveExcerpt(md, limit) {
    var body = stripFrontMatter(String(md || "")).body
      .replace(/```[\s\S]*?```/g, " ")
      .replace(/~~~[\s\S]*?~~~/g, " ")
      .replace(/^\s{0,3}#{1,6}\s+/gm, "")
      .replace(/^\s{0,3}>\s?/gm, "")
      .replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/gm, "")
      .replace(/^\s*\|.*\|\s*$/gm, " ")
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/[*_~\`]/g, "")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    return body.slice(0, limit || 96);
  }

  /** 中文按字、英文按词；返回 {words, chars, lines}。 */
  function stats(md) {
    var text = String(md || "");
    var cjk = (text.match(/[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g) || []).length;
    var latin = (text.replace(/[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g, " ")
      .match(/[A-Za-z0-9_][A-Za-z0-9_'’-]*/g) || []).length;
    return {
      words: cjk + latin,
      chars: text.length,
      lines: text.length ? text.split(/\r?\n/).length : 0
    };
  }

  function str(v) {
    return String(v == null ? "" : v).trim();
  }

  /** 从 "https://host/path" 拆出协议与其余部分；也接受只写 "host/path"。 */
  function splitScheme(value) {
    var raw = str(value);
    var cut = raw.indexOf("://");
    if (cut > 0) {
      var scheme = raw.slice(0, cut).toLowerCase();
      return { scheme: scheme === "http" || scheme === "https" ? scheme : "", rest: raw.slice(cut + 3) };
    }
    return { scheme: "", rest: raw };
  }

  function trimSlashes(value) {
    return str(value).replace(/^\/+/, "").replace(/\/+$/, "");
  }

  /**
   * 设置模型。三道保证：
   *   1. 任何字段都**白名单化**——没列进来的键在读盘时会被丢掉（新功能必须同时改这里和 saveSettings）；
   *   2. 值都是「可用或回落默认」，不把用户的脏值带进运行期；
   *   3. remote（远端存储：WebDAV / COS）默认 `kind:"none"`，即**默认零外发**，
   *      不配置就不存在任何网络请求——这是「本地优先、无云端」承诺的技术兜底。
   */
  function normalizeSettings(raw) {
    var defaults = {
      version: 1,
      editor: {
        mode: "ir",
        fontSize: 16,
        lineWidth: 780,
        typewriter: false,
        autosaveMs: 800
      },
      ui: {
        sidebar: true,
        outline: false
      },
      remote: {
        // none | webdav | cos
        kind: "none",
        webdav: { scheme: "https", baseUrl: "", user: "", pass: "", root: "xnote" },
        cos: { bucket: "", region: "", prefix: "xnote", imagePrefix: "md-img", domain: "", secretId: "", secretKey: "" },
        enc: { enabled: false, passphrase: "" },
        /** 「保存到本机」：关掉时只在本会话内存里用，重启就没了。 */
        remember: true,
        /** 自动同步：默认关。开了才允许后台请求。 */
        autoSync: false
      }
    };
    var s = raw && typeof raw === "object" ? raw : {};
    var out = JSON.parse(JSON.stringify(defaults));
    if (s.editor) {
      var e = s.editor;
      if (e.mode === "ir" || e.mode === "sv" || e.mode === "preview") out.editor.mode = e.mode;
      var fs = Number(e.fontSize);
      if (fs >= 12 && fs <= 24) out.editor.fontSize = fs;
      var lw = Number(e.lineWidth);
      if (lw >= 560 && lw <= 1200) out.editor.lineWidth = lw;
      out.editor.typewriter = !!e.typewriter;
      var as = Number(e.autosaveMs);
      if (as >= 300 && as <= 4000) out.editor.autosaveMs = as;
    }
    if (s.ui) {
      out.ui.sidebar = s.ui.sidebar !== false;
      out.ui.outline = !!s.ui.outline;
    }
    if (s.remote && typeof s.remote === "object") {
      var r = s.remote;
      out.remote.kind = r.kind === "webdav" || r.kind === "cos" ? r.kind : "none";
      if (r.webdav && typeof r.webdav === "object") {
        // 协议有两个来源：地址里自带的（用户粘贴了完整 URL）优先，其次是显式选择的 scheme。
        // 这里曾经只取地址里的协议，导致「地址不带协议 + 手动选 http」被静默改回 https。
        var parsed = splitScheme(r.webdav.baseUrl);
        var declared = str(r.webdav.scheme).toLowerCase();
        out.remote.webdav.scheme = parsed.scheme || (declared === "http" || declared === "https" ? declared : "https");
        out.remote.webdav.baseUrl = trimSlashes(parsed.rest);
        out.remote.webdav.user = str(r.webdav.user);
        out.remote.webdav.pass = str(r.webdav.pass);
        out.remote.webdav.root = trimSlashes(r.webdav.root) || "xnote";
      }
      if (r.cos && typeof r.cos === "object") {
        out.remote.cos.bucket = str(r.cos.bucket);
        out.remote.cos.region = str(r.cos.region).toLowerCase().replace(/^cos\./, "");
        out.remote.cos.prefix = trimSlashes(r.cos.prefix) || "xnote";
        out.remote.cos.imagePrefix = trimSlashes(r.cos.imagePrefix) || "md-img";
        out.remote.cos.domain = trimSlashes(splitScheme(r.cos.domain).rest);
        out.remote.cos.secretId = str(r.cos.secretId);
        out.remote.cos.secretKey = str(r.cos.secretKey);
      }
      if (r.enc && typeof r.enc === "object") {
        out.remote.enc.enabled = !!r.enc.enabled;
        out.remote.enc.passphrase = String(r.enc.passphrase == null ? "" : r.enc.passphrase);
      }
      out.remote.remember = r.remember !== false;
      out.remote.autoSync = !!r.autoSync;
    }
    return out;
  }

  /** 同步状态：只存「上次同步时的内容指纹」与墓碑，不进 library.json（避免和文档索引互相污染）。 */
  function emptySyncState() {
    return { v: 1, deviceId: "", lastSyncAt: 0, lastResult: null, docs: {}, tombstones: [] };
  }

  function normalizeSyncState(raw) {
    var out = emptySyncState();
    if (!raw || typeof raw !== "object") return out;
    out.deviceId = str(raw.deviceId);
    out.lastSyncAt = Number(raw.lastSyncAt) || 0;
    out.lastResult = raw.lastResult && typeof raw.lastResult === "object" ? raw.lastResult : null;
    if (raw.docs && typeof raw.docs === "object") {
      Object.keys(raw.docs).forEach(function (id) {
        var item = raw.docs[id];
        if (!item || typeof item !== "object") return;
        out.docs[id] = { syncedHash: str(item.syncedHash), at: Number(item.at) || 0 };
      });
    }
    if (Array.isArray(raw.tombstones)) {
      out.tombstones = raw.tombstones.filter(function (t) {
        return t && typeof t === "object" && str(t.id);
      }).map(function (t) {
        return { id: str(t.id), deletedAt: Number(t.deletedAt) || 0 };
      });
    }
    return out;
  }

  /* ---------------- 1. XShell 私有目录 ---------------- */

  function XShellStore() {
    this.mode = "xshell";
    this.label = "XShell 私有目录";
    this.detail = "apps/<app>/data";
  }

  XShellStore.prototype.init = async function () {
    var host = global.XMarkHost;
    // 先证明私有目录真的可读可写，否则宁可回退，也不要把文档写进一个黑洞。
    // 已存在视为成功（不同壳实现的 EEXIST 行为不一致）。
    var mkdir = function (rel) {
      return host.fsMkdir(rel).catch(function (err) {
        if (err && (err.code === "EEXIST" || err.code === "EISDIR")) return true;
        throw err;
      });
    };
    await mkdir("docs");
    await mkdir("exports");
    var st = await host.fsStat("library.json").catch(function () { return { exists: false }; });
    if (!st || !st.exists) {
      this.pendingRebuild = true;
    }
    return this;
  };

  XShellStore.prototype.readJson = async function (rel, fallback) {
    try {
      var text = await global.XMarkHost.fsRead(rel);
      return safeJsonParse(text, fallback);
    } catch (err) {
      if (err && (err.code === "ENOENT" || err.code === "EISDIR")) return fallback;
      throw err;
    }
  };

  XShellStore.prototype.writeJson = function (rel, value) {
    return global.XMarkHost.fsWrite(rel, JSON.stringify(value, null, 2) + "\n");
  };

  XShellStore.prototype.loadLibrary = async function () {
    if (this.pendingRebuild) {
      var rebuilt = await this.rebuild();
      if (rebuilt.docs.length) return rebuilt;
      return emptyLibrary();
    }
    var lib = await this.readJson("library.json", null);
    if (!lib || !Array.isArray(lib.docs)) return this.rebuild();
    return lib;
  };

  XShellStore.prototype.rebuild = async function () {
    var host = global.XMarkHost;
    var lib = emptyLibrary();
    var listing;
    try {
      listing = await host.fsList("docs");
    } catch (err) {
      return lib;
    }
    var files = (listing.items || []).filter(function (it) {
      return !it.is_dir && /\.(md|markdown)$/i.test(it.name);
    });
    var self = this;
    await Promise.all(files.map(async function (it) {
      var rel = "docs/" + it.name;
      var id = it.name.replace(/\.(md|markdown)$/i, "");
      var content = "";
      try {
        content = await host.fsRead(rel);
      } catch (err) {
        return;
      }
      var st = await host.fsStat(rel).catch(function () { return null; });
      lib.docs.push(self.metaFor(id, content, st && st.modified_ms ? st.modified_ms : Date.now()));
    }));
    lib.docs.sort(function (a, b) { return b.updatedAt - a.updatedAt; });
    lib.lastOpenId = lib.docs.length ? lib.docs[0].id : null;
    await this.writeJson("library.json", lib);
    return lib;
  };

  XShellStore.prototype.metaFor = function (id, content, updatedAt) {
    var s = stats(content);
    return {
      id: id,
      title: deriveTitle(content),
      excerpt: deriveExcerpt(content),
      createdAt: updatedAt,
      updatedAt: updatedAt,
      pinned: false,
      words: s.words
    };
  };

  XShellStore.prototype.saveLibrary = function (lib) {
    return this.writeJson("library.json", lib);
  };

  XShellStore.prototype.readDoc = function (id) {
    return global.XMarkHost.fsRead("docs/" + id + ".md").catch(function (err) {
      if (err && err.code === "ENOENT") return null;
      throw err;
    });
  };

  XShellStore.prototype.writeDoc = async function (meta, content) {
    await global.XMarkHost.fsWrite("docs/" + meta.id + ".md", content);
  };

  XShellStore.prototype.removeDoc = function (id) {
    return global.XMarkHost.fsRemove("docs/" + id + ".md").catch(function (err) {
      if (err && err.code === "ENOENT") return true;
      throw err;
    });
  };

  XShellStore.prototype.loadSettings = async function () {
    return normalizeSettings(await this.readJson("settings.json", null));
  };

  XShellStore.prototype.saveSettings = function (settings) {
    return this.writeJson("settings.json", settings);
  };

  XShellStore.prototype.loadSyncState = async function () {
    return normalizeSyncState(await this.readJson("sync.json", null));
  };

  XShellStore.prototype.saveSyncState = function (state) {
    return this.writeJson("sync.json", state);
  };

  /** 导出兜底：写进私有目录 exports/，返回值只用于 UI 提示，不外泄绝对路径。 */
  XShellStore.prototype.writeExport = function (name, text) {
    var safe = String(name || "export.md").replace(/[\\/:*?"<>|]+/g, "-");
    return global.XMarkHost.fsWrite("exports/" + safe, text);
  };

  XShellStore.prototype.usage = async function () {
    try {
      var lib = await this.loadLibrary();
      var bytes = lib.docs.reduce(function (sum, d) { return sum + (d.words || 0) * 3; }, 0);
      return { docs: lib.docs.length, bytes: bytes, approximate: true };
    } catch (err) {
      return null;
    }
  };

  /* ---------------- 2. 浏览器 IndexedDB ---------------- */

  function idbRequest(req) {
    return new Promise(function (resolve, reject) {
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error || new Error("IndexedDB 操作失败")); };
    });
  }

  function idbTx(db, stores, mode) {
    return db.transaction(stores, mode || "readonly");
  }

  function BrowserStore() {
    this.mode = "browser";
    this.label = "本机 IndexedDB";
    this.detail = "浏览器本地数据库";
    this.db = null;
  }

  BrowserStore.available = function () {
    try {
      return !!global.indexedDB;
    } catch (e) {
      return false;
    }
  };

  BrowserStore.prototype.open = function () {
    var self = this;
    return new Promise(function (resolve, reject) {
      var req = global.indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains("kv")) db.createObjectStore("kv");
        if (!db.objectStoreNames.contains("docs")) db.createObjectStore("docs", { keyPath: "id" });
        if (!db.objectStoreNames.contains("bodies")) db.createObjectStore("bodies", { keyPath: "id" });
      };
      req.onsuccess = function () {
        self.db = req.result;
        resolve(self);
      };
      req.onerror = function () {
        reject(req.error || new Error("无法打开 IndexedDB"));
      };
    });
  };

  BrowserStore.prototype.init = async function () {
    await this.open();
    return this;
  };

  BrowserStore.prototype.kvGet = function (key) {
    var store = idbTx(this.db, ["kv"]).objectStore("kv");
    return idbRequest(store.get(key));
  };

  BrowserStore.prototype.kvSet = function (key, value) {
    var store = idbTx(this.db, ["kv"], "readwrite").objectStore("kv");
    return idbRequest(store.put(value, key));
  };

  BrowserStore.prototype.loadLibrary = async function () {
    var lib = await this.kvGet("library");
    if (!lib || !Array.isArray(lib.docs)) return this.rebuild();
    return lib;
  };

  BrowserStore.prototype.rebuild = async function () {
    var db = this.db;
    var docs = await idbRequest(idbTx(db, ["docs"]).objectStore("docs").getAll());
    var self = this;
    var out = emptyLibrary();
    out.docs = docs.map(function (meta) {
      return Object.assign({}, meta, { excerpt: meta.excerpt || "" });
    });
    out.docs.sort(function (a, b) { return b.updatedAt - a.updatedAt; });
    out.lastOpenId = out.docs.length ? out.docs[0].id : null;
    await this.saveLibrary(out);
    return out;
  };

  BrowserStore.prototype.saveLibrary = function (lib) {
    return this.kvSet("library", lib);
  };

  BrowserStore.prototype.readDoc = async function (id) {
    var body = await idbRequest(idbTx(this.db, ["bodies"]).objectStore("bodies").get(id));
    return body && typeof body.content === "string" ? body.content : null;
  };

  BrowserStore.prototype.writeDoc = async function (meta, content) {
    var db = this.db;
    var tx = idbTx(db, ["docs", "bodies"], "readwrite");
    tx.objectStore("docs").put(meta);
    tx.objectStore("bodies").put({ id: meta.id, content: content });
    return new Promise(function (resolve, reject) {
      tx.oncomplete = function () { resolve(true); };
      tx.onerror = function () { reject(tx.error || new Error("写入 IndexedDB 失败")); };
      tx.onabort = function () { reject(tx.error || new Error("写入 IndexedDB 被中止")); };
    });
  };

  BrowserStore.prototype.removeDoc = async function (id) {
    var db = this.db;
    var tx = idbTx(db, ["docs", "bodies"], "readwrite");
    tx.objectStore("docs").delete(id);
    tx.objectStore("bodies").delete(id);
    return new Promise(function (resolve, reject) {
      tx.oncomplete = function () { resolve(true); };
      tx.onerror = function () { reject(tx.error); };
    });
  };

  BrowserStore.prototype.loadSettings = async function () {
    return normalizeSettings(await this.kvGet("settings"));
  };

  BrowserStore.prototype.saveSettings = function (settings) {
    return this.kvSet("settings", settings);
  };

  BrowserStore.prototype.loadSyncState = async function () {
    return normalizeSyncState(await this.kvGet("sync"));
  };

  BrowserStore.prototype.saveSyncState = function (state) {
    return this.kvSet("sync", state);
  };

  BrowserStore.prototype.writeExport = function () {
    return Promise.resolve(null);
  };

  BrowserStore.prototype.usage = async function () {
    try {
      if (global.navigator.storage && global.navigator.storage.estimate) {
        var est = await global.navigator.storage.estimate();
        return { bytes: est.usage || 0, quota: est.quota || 0 };
      }
    } catch (e) { /* 忽略 */ }
    return null;
  };

  /* ---------------- 3. localStorage 兜底 ---------------- */

  function LocalStore() {
    this.mode = "file";
    this.label = "浏览器 localStorage";
    this.detail = "file:// 或 IndexedDB 不可用时的兜底";
  }

  LocalStore.prototype.key = function (k) { return LS_PREFIX + k; };

  LocalStore.prototype.init = async function () {
    if (!global.localStorage) throw new Error("localStorage 不可用");
    return this;
  };

  LocalStore.prototype.loadLibrary = async function () {
    var lib = safeJsonParse(global.localStorage.getItem(this.key("library")), null);
    if (!lib || !Array.isArray(lib.docs)) return emptyLibrary();
    return lib;
  };

  LocalStore.prototype.saveLibrary = function (lib) {
    global.localStorage.setItem(this.key("library"), JSON.stringify(lib));
    return Promise.resolve(true);
  };

  LocalStore.prototype.readDoc = function (id) {
    return Promise.resolve(global.localStorage.getItem(this.key("doc:" + id)));
  };

  LocalStore.prototype.writeDoc = function (meta, content) {
    global.localStorage.setItem(this.key("doc:" + meta.id), content);
    return Promise.resolve(true);
  };

  LocalStore.prototype.removeDoc = function (id) {
    global.localStorage.removeItem(this.key("doc:" + id));
    return Promise.resolve(true);
  };

  LocalStore.prototype.loadSettings = async function () {
    return normalizeSettings(safeJsonParse(global.localStorage.getItem(this.key("settings")), null));
  };

  LocalStore.prototype.saveSettings = function (settings) {
    global.localStorage.setItem(this.key("settings"), JSON.stringify(settings));
    return Promise.resolve(true);
  };

  LocalStore.prototype.loadSyncState = async function () {
    return normalizeSyncState(safeJsonParse(global.localStorage.getItem(this.key("sync")), null));
  };

  LocalStore.prototype.saveSyncState = function (state) {
    global.localStorage.setItem(this.key("sync"), JSON.stringify(state));
    return Promise.resolve(true);
  };

  LocalStore.prototype.writeExport = function () {
    return Promise.resolve(null);
  };

  LocalStore.prototype.usage = function () {
    var total = 0;
    try {
      for (var i = 0; i < global.localStorage.length; i += 1) {
        var k = global.localStorage.key(i) || "";
        if (k.indexOf(LS_PREFIX) === 0) total += (global.localStorage.getItem(k) || "").length * 2;
      }
    } catch (e) { /* 忽略 */ }
    return Promise.resolve({ bytes: total, approximate: true });
  };

  /* ---------------- 门面 ---------------- */

  var backend = null;
  var library = emptyLibrary();
  var settings = normalizeSettings(null);
  var channel = null;
  var remoteHandlers = [];

  function broadcast(type, payload) {
    if (!channel) return;
    try {
      channel.postMessage({ type: type, payload: payload || null, at: Date.now() });
    } catch (e) { /* 忽略 */ }
  }

  function setupChannel() {
    try {
      if (typeof global.BroadcastChannel !== "function") return;
      channel = new global.BroadcastChannel("xnote-sync");
      channel.onmessage = function (ev) {
        if (!ev.data || !ev.data.type) return;
        remoteHandlers.forEach(function (fn) {
          try {
            fn(ev.data.type, ev.data.payload);
          } catch (err) {
            global.console.warn("[store] 多标签同步处理失败：", err);
          }
        });
      };
    } catch (e) {
      channel = null;
    }
  }

  async function init() {
    var host = global.XMarkHost;
    await host.ready;

    var wantShell = host.state.kind === "xshell" && !!host.state.own && host.has("fs.write");
    if (wantShell) {
      try {
        backend = await new XShellStore().init();
      } catch (err) {
        global.console.warn("[store] XShell 私有目录不可用，回退浏览器存储：", err);
        backend = null;
      }
    }

    if (!backend && BrowserStore.available()) {
      try {
        backend = await new BrowserStore().init();
      } catch (err) {
        global.console.warn("[store] IndexedDB 不可用，回退 localStorage：", err);
        backend = null;
      }
    }

    if (!backend) {
      try {
        backend = await new LocalStore().init();
      } catch (err) {
        // 最坏情况：纯内存，至少本次会话能写；明确告知用户。
        backend = {
          mode: "memory",
          label: "仅本次会话",
          detail: "没有可用的持久化存储",
          loaded: emptyLibrary(),
          loadLibrary: async function () { return this.loaded; },
          saveLibrary: async function (lib) { this.loaded = lib; },
          readDoc: async function (id) { this.bodies = this.bodies || {}; return this.bodies[id] || null; },
          writeDoc: async function (meta, content) { this.bodies = this.bodies || {}; this.bodies[meta.id] = content; },
          removeDoc: async function (id) { if (this.bodies) delete this.bodies[id]; },
          loadSettings: async function () { return normalizeSettings(null); },
          saveSettings: async function () { return true; },
          loadSyncState: async function () { return normalizeSyncState(null); },
          saveSyncState: async function () { return true; },
          writeExport: async function () { return null; },
          usage: async function () { return null; }
        };
      }
    }

    setupChannel();
    library = await backend.loadLibrary();
    settings = await backend.loadSettings();
    return { mode: backend.mode, label: backend.label, detail: backend.detail };
  }

  function metaOf(id) {
    return library.docs.filter(function (d) { return d.id === id; })[0] || null;
  }

  function upsertMeta(meta) {
    var idx = -1;
    for (var i = 0; i < library.docs.length; i += 1) {
      if (library.docs[i].id === meta.id) { idx = i; break; }
    }
    if (idx >= 0) library.docs[idx] = meta;
    else library.docs.unshift(meta);
    library.docs.sort(function (a, b) {
      if (!!a.pinned !== !!b.pinned) return a.pinned ? -1 : 1;
      return b.updatedAt - a.updatedAt;
    });
  }

  function removeMeta(id) {
    library.docs = library.docs.filter(function (d) { return d.id !== id; });
    if (library.lastOpenId === id) {
      library.lastOpenId = library.docs.length ? library.docs[0].id : null;
    }
  }

  var api = {
    ready: null,
    get mode() { return backend ? backend.mode : "booting"; },
    get label() { return backend ? backend.label : "初始化中"; },
    get detail() { return backend ? backend.detail : ""; },
    get library() { return library; },
    get settings() { return settings; },
    get backend() { return backend; },

    init: init,
    uid: uid,
    normalizeSettings: normalizeSettings,
    deriveTitle: deriveTitle,
    deriveExcerpt: deriveExcerpt,
    stats: stats,

    listDocs: function () {
      return library.docs.slice();
    },

    getMeta: metaOf,

    async readDoc(id) {
      var content = await backend.readDoc(id);
      return content == null ? "" : content;
    },

    async loadDoc(id) {
      var content = await api.readDoc(id);
      return { meta: metaOf(id), content: content };
    },

    /** 新建文档（不写正文时创建一个空文件，保证 docs/ 里立刻有一篇）。 */
    async createDoc(title, content) {
      var md = content == null ? "" : String(content);
      var s = stats(md);
      var now = Date.now();
      var meta = {
        id: uid(),
        title: title || deriveTitle(md),
        excerpt: deriveExcerpt(md),
        createdAt: now,
        updatedAt: now,
        pinned: false,
        words: s.words
      };
      await backend.writeDoc(meta, md);
      upsertMeta(meta);
      library.lastOpenId = meta.id;
      await backend.saveLibrary(library);
      broadcast("library");
      return meta;
    },

    /** 保存正文 + 元数据。content 传 null 表示只更新元数据。 */
    async saveDoc(id, patch) {
      var meta = metaOf(id);
      if (!meta) throw new Error("文档不存在：" + id);
      var next = Object.assign({}, meta);
      if (patch && typeof patch.content === "string") {
        var content = patch.content;
        var s = stats(content);
        next.words = s.words;
        next.excerpt = deriveExcerpt(content);
        if (patch.title == null && (!meta.title || meta.title === "未命名文档")) {
          next.title = deriveTitle(content);
        }
        await backend.writeDoc(next, content);
      }
      if (patch && typeof patch.title === "string") next.title = patch.title.trim().slice(0, 200) || "未命名文档";
      if (patch && typeof patch.pinned === "boolean") next.pinned = patch.pinned;
      next.updatedAt = Date.now();
      upsertMeta(next);
      await backend.saveLibrary(library);
      broadcast("saved", { id: id });
      return next;
    },

    async deleteDoc(id) {
      await backend.removeDoc(id);
      removeMeta(id);
      await backend.saveLibrary(library);
      broadcast("library");
      return true;
    },

    /** 撤销删除：把原来的元数据与正文原样写回（保留 id / 创建时间）。 */
    async restoreDoc(meta, content) {
      if (!meta || !meta.id) throw new Error("缺少要恢复的文档元数据");
      await backend.writeDoc(meta, content == null ? "" : String(content));
      upsertMeta(meta);
      library.lastOpenId = meta.id;
      await backend.saveLibrary(library);
      broadcast("library");
      return meta;
    },

    async renameDoc(id, title) {
      return api.saveDoc(id, { title: title });
    },

    async setPinned(id, pinned) {
      return api.saveDoc(id, { pinned: !!pinned });
    },

    async setLastOpen(id) {
      library.lastOpenId = id;
      await backend.saveLibrary(library);
    },

    /** 批量导入：一次性写多篇，最后只落一次索引。 */
    async importDocs(items) {
      var created = [];
      for (var i = 0; i < items.length; i += 1) {
        var item = items[i] || {};
        var md = item.content == null ? "" : String(item.content);
        var s = stats(md);
        var now = Date.now();
        var meta = {
          id: uid(),
          title: (item.title || deriveTitle(md)).slice(0, 200),
          excerpt: deriveExcerpt(md),
          createdAt: now,
          updatedAt: now,
          pinned: false,
          words: s.words
        };
        await backend.writeDoc(meta, md);
        upsertMeta(meta);
        created.push(meta);
      }
      if (created.length) {
        library.lastOpenId = created[0].id;
        await backend.saveLibrary(library);
        broadcast("library");
      }
      return created;
    },

    async saveSettings(patch) {
      var pRemote = (patch && patch.remote) || {};
      settings = normalizeSettings(Object.assign({}, settings, patch, {
        editor: Object.assign({}, settings.editor, patch && patch.editor),
        ui: Object.assign({}, settings.ui, patch && patch.ui),
        remote: Object.assign({}, settings.remote, pRemote, {
          webdav: Object.assign({}, settings.remote.webdav, pRemote.webdav),
          cos: Object.assign({}, settings.remote.cos, pRemote.cos),
          enc: Object.assign({}, settings.remote.enc, pRemote.enc)
        })
      }));
      await backend.saveSettings(settings);
      return settings;
    },

    /** 同步状态（内容指纹 / 墓碑 / 设备号）：与 settings 分开存，避免每次同步都重写设置。 */
    async loadSyncState() {
      try {
        return normalizeSyncState(await backend.loadSyncState());
      } catch (err) {
        global.console.warn("[store] 读取同步状态失败：", err);
        return normalizeSyncState(null);
      }
    },

    async saveSyncState(state) {
      var next = normalizeSyncState(state);
      await backend.saveSyncState(next);
      return next;
    },

    async writeExport(name, text) {
      return backend.writeExport(name, text);
    },

    usage: function () {
      return backend.usage();
    },

    onRemote: function (fn) {
      remoteHandlers.push(fn);
      return function () {
        remoteHandlers = remoteHandlers.filter(function (f) { return f !== fn; });
      };
    }
  };

  api.ready = init();

  global.XMarkStore = api;
})(window);

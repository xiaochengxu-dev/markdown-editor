/* 云同步引擎（js/sync.js）
 *
 * 只做「数据往返」，不做 UI、不碰 DOM、不认识 XMarkStore 的具体实现——
 * 本地存储通过 docs 适配器注入，远端通过 XMarkRemote（js/remote.js）注入。
 * 这样它可以在 Node 里被直接 require 做单元测试（内存适配器 + mock WebDAV）。
 *
 * 数据契约（远端）：
 *   <root>/index.json                 { v, salt, updatedAt, device, docs:{id:meta}, tombstones:[{id,deletedAt,hash}] }
 *   <root>/docs/<id>.md               正文（开启端到端加密时是 XNOTE-ENC1 载荷）
 *   冲突副本不写 conflicts/ 目录，而是**变成一篇普通文档**（标题带「冲突」后缀）再推送，
 *   这样任何一台设备都能看到它，也不依赖「谁先写谁后写」的目录语义。
 *
 * 三方比对：本地当前 hash / 上次成功同步的 hash（syncedHash）/ 远端 index 里的 hash。
 *   —— 只有拿到「基线」，才能分清「只改了一边」和「两边都改了」。
 */
(function (global) {
  "use strict";

  var INDEX_KEY = "index.json";
  var DOC_PREFIX = "docs/";
  var STATE_VERSION = 1;

  function hex(buffer) {
    var bytes = new Uint8Array(buffer);
    var out = "";
    for (var i = 0; i < bytes.length; i += 1) out += ("0" + bytes[i].toString(16)).slice(-2);
    return out;
  }

  function subtle() {
    var c = global.crypto || global.msCrypto;
    return c && c.subtle ? c.subtle : null;
  }

  /** 内容指纹：只取前 16 个 hex 字符，足够区分文档版本，又不至于把 index.json 撑大。 */
  async function contentHash(text) {
    var s = subtle();
    if (!s) throw new Error("缺少 WebCrypto：无法计算文档指纹（需要 https / localhost）");
    var buf = new TextEncoder().encode(String(text == null ? "" : text));
    return hex(await s.digest("SHA-256", buf)).slice(0, 16);
  }

  function shortId() {
    return Math.random().toString(36).slice(2, 8);
  }

  function deviceId() {
    return "d" + Date.now().toString(36) + shortId();
  }

  function normalizeIndex(raw) {
    var out = { v: STATE_VERSION, salt: "", updatedAt: 0, device: "", docs: {}, tombstones: [] };
    if (!raw || typeof raw !== "object") return out;
    out.salt = String(raw.salt || "");
    out.updatedAt = Number(raw.updatedAt) || 0;
    out.device = String(raw.device || "");
    if (raw.docs && typeof raw.docs === "object") {
      Object.keys(raw.docs).forEach(function (id) {
        var m = raw.docs[id];
        if (!m || typeof m !== "object" || !String(m.contentHash || "")) return;
        out.docs[id] = {
          id: id,
          title: String(m.title || ""),
          contentHash: String(m.contentHash),
          updatedAt: Number(m.updatedAt) || 0,
          createdAt: Number(m.createdAt) || 0,
          pinned: !!m.pinned,
          words: Number(m.words) || 0
        };
      });
    }
    if (Array.isArray(raw.tombstones)) {
      out.tombstones = raw.tombstones.filter(function (t) {
        return t && typeof t === "object" && String(t.id || "");
      }).map(function (t) {
        return { id: String(t.id), deletedAt: Number(t.deletedAt) || 0, hash: String(t.hash || "") };
      });
    }
    return out;
  }

  function tombstonesToMap(list) {
    var map = Object.create(null);
    (list || []).forEach(function (t) { if (t && t.id) map[t.id] = t; });
    return map;
  }

  function mergeTombstones(a, b) {
    var map = tombstonesToMap(a);
    (b || []).forEach(function (t) {
      if (!t || !t.id) return;
      var old = map[t.id];
      if (!old || Number(t.deletedAt) > Number(old.deletedAt)) map[t.id] = { id: t.id, deletedAt: Number(t.deletedAt) || 0, hash: String(t.hash || "") };
    });
    return Object.keys(map).map(function (id) { return map[id]; });
  }

  /**
   * @param {object} options
   *   remote   XMarkRemote（put/get/del/test）
   *   cfg      settings.remote（已归一化；kind=webdav|cos）
   *   docs     { list(), read(id), apply(meta,content), remove(id), copy(title,content) }
   *   getState() 每次同步开始时读一次同步状态（不要传快照：删除产生的墓碑要能被下一轮看到）
   *   saveState(next) 持久化
   *   now()    可注入的时钟（测试用）
   *   onProgress(phase, detail)
   */
  function create(options) {
    var opts = options || {};
    var remote = opts.remote;
    var cfg = opts.cfg || {};
    var docs = opts.docs;
    var state = opts.state || { v: 1, deviceId: "", lastSyncAt: 0, lastResult: null, docs: {}, tombstones: [] };
    var now = typeof opts.now === "function" ? opts.now : function () { return Date.now(); };
    var progress = typeof opts.onProgress === "function" ? opts.onProgress : function () {};
    var running = null;
    var key = null;

    /** 状态是「每轮重新读」的：删除墓碑、上次指纹都可能在两次 run 之间变化。 */
    function currentState() {
      if (typeof opts.getState === "function") {
        var latest = opts.getState();
        if (latest) state = latest;
      }
      return state;
    }

    function fail(code, message) {
      return { ok: false, code: code, message: message };
    }

    function remoteCfg() {
      return cfg.kind === "cos" ? cfg.cos : cfg.webdav;
    }

    function docKey(id) {
      return DOC_PREFIX + id + ".md";
    }

    async function getKey(salt) {
      if (key) return key;
      if (!cfg.enc || !cfg.enc.enabled) return null;
      if (!cfg.enc.shell && !cfg.enc.passphrase) throw new Error("已开启端到端加密，但没有设置口令");
      key = cfg.enc.shell
        ? await remote.crypto.deriveShellKey(cfg.enc.credentialId || "xnote-enc", salt)
        : await remote.crypto.deriveKey(cfg.enc.passphrase, salt);
      return key;
    }

    async function encodeBody(text, salt) {
      var k = await getKey(salt);
      if (!k) return String(text);
      return remote.crypto.encrypt(k, String(text));
    }

    async function decodeBody(text, salt) {
      var raw = String(text == null ? "" : text);
      if (!remote.crypto.isEncrypted(raw)) return raw;
      var k = await getKey(salt);
      if (!k) throw new Error("远端内容是加密的，但本机没有口令");
      return remote.crypto.decrypt(k, raw);
    }

    async function loadIndex() {
      var res = await remote.get(remoteCfg(), INDEX_KEY);
      if (!res.ok) {
        if (res.code === "ENOTFOUND") return { index: normalizeIndex(null), existed: false };
        return { index: null, existed: false, error: res };
      }
      if (!res.text || !res.text.trim()) return { index: normalizeIndex(null), existed: false };
      try {
        return { index: normalizeIndex(JSON.parse(res.text)), existed: true };
      } catch (err) {
        return { index: null, existed: true, error: fail("EINDEX", "远端 index.json 不是合法 JSON：" + err.message) };
      }
    }

    async function saveIndex(index) {
      var payload = JSON.stringify(index, null, 2);
      return remote.put(remoteCfg(), INDEX_KEY, payload, "application/json");
    }

    function setState(next) {
      state = next;
      return Promise.resolve(typeof opts.saveState === "function" ? opts.saveState(next) : next);
    }

    /** 单次同步。并发调用会复用同一个在飞的 Promise，避免两轮互相覆盖索引。 */
    function run() {
      if (running) return running;
      running = runOnce().then(function (result) {
        running = null;
        return result;
      }, function (err) {
        running = null
        throw err;
      });
      return running;
    }

    async function runOnce() {
      if (!cfg || cfg.kind !== "webdav" && cfg.kind !== "cos") {
        return fail("ECONFIG", "还没有配置远端存储");
      }
      if (!remote || typeof remote.get !== "function") {
        return fail("ECONFIG", "远端传输层不可用");
      }
      currentState();
      if (!state.deviceId) {
        state = Object.assign({}, state, { deviceId: deviceId() });
      }

      progress("pull-index", "读取远端索引");
      var loaded = await loadIndex();
      if (loaded.error) return loaded.error;
      var index = loaded.index;
      var salt = index.salt || "";
      var needSaveIndex = !loaded.existed;

      if (cfg.enc && cfg.enc.enabled && !salt) {
        salt = remote.crypto.newSalt();
        index.salt = salt;
        needSaveIndex = true;
      }

      var remoteTomb = tombstonesToMap(index.tombstones);
      var localTomb = tombstonesToMap(state.tombstones);
      var tombstones = mergeTombstones(state.tombstones, index.tombstones);
      var tombMap = tombstonesToMap(tombstones);

      var localList = docs.list();
      var localMap = Object.create(null);
      localList.forEach(function (m) { if (m && m.id) localMap[m.id] = m; });

      var result = { ok: true, pulled: 0, pushed: 0, conflicts: 0, deleted: 0, unchanged: 0, restored: 0, errors: [],
        pulledIds: [], pushedIds: [], deletedIds: [], conflictIds: [] };
      var nextStateDocs = Object.assign({}, state.docs);
      var ids = Object.keys(Object.assign({}, localMap, index.docs));

      for (var i = 0; i < ids.length; i += 1) {
        var id = ids[i];
        var localMeta = localMap[id];
        var remoteMeta = index.docs[id];
        var tomb = tombMap[id];
        var baseline = nextStateDocs[id] && nextStateDocs[id].syncedHash ? nextStateDocs[id].syncedHash : "";

        try {
          /* ---------- 两边都在 ---------- */
          if (localMeta && remoteMeta) {
            var localText = await docs.read(id);
            var localHash = await contentHash(localText);
            if (localHash === remoteMeta.contentHash) {
              nextStateDocs[id] = { syncedHash: localHash, at: Number(localMeta.updatedAt) || now() };
              result.unchanged += 1;
              continue;
            }
            if (baseline && localHash === baseline) {
              // 只有远端变了：拉下来覆盖本地
              var pulled = await pullDoc(id, remoteMeta, salt);
              if (!pulled.ok) { result.errors.push(pulled); continue; }
              nextStateDocs[id] = { syncedHash: remoteMeta.contentHash, at: now() };
              result.pulled += 1;
              result.pulledIds.push(id);
              continue;
            }
            if (baseline && remoteMeta.contentHash === baseline) {
              // 只有本地变了：推上去
              var pushed = await pushDoc(id, localMeta, localText, salt);
              if (!pushed.ok) { result.errors.push(pushed); continue; }
              index.docs[id] = pushed.meta;
              nextStateDocs[id] = { syncedHash: pushed.meta.contentHash, at: now() };
              needSaveIndex = true;
              result.pushed += 1;
              result.pushedIds.push(id);
              continue;
            }
            // 两边都变了（或本地从未同步过）：本地留下，远端内容变成一篇冲突副本
            var remoteText = await readRemoteDoc(id, remoteMeta, salt);
            if (!remoteText.ok) { result.errors.push(remoteText); continue; }
            var copy = await docs.copy(conflictTitle(remoteMeta.title), remoteText.text);
            var copyPushed = await pushDoc(copy.id, copy, remoteText.text, salt);
            if (!copyPushed.ok) { result.errors.push(copyPushed); }
            else {
              index.docs[copy.id] = copyPushed.meta;
              nextStateDocs[copy.id] = { syncedHash: copyPushed.meta.contentHash, at: now() };
            }
            var keep = await pushDoc(id, localMeta, localText, salt);
            if (!keep.ok) { result.errors.push(keep); continue; }
            index.docs[id] = keep.meta;
            nextStateDocs[id] = { syncedHash: keep.meta.contentHash, at: now() };
            needSaveIndex = true;
            result.conflicts += 1;
            result.pushed += 1;
            result.conflictIds.push(id);
            result.pushedIds.push(id);
            continue;
          }

          /* ---------- 只有本地有（新文档，或「本地删了但远端还留着」） ---------- */
          if (localMeta && !remoteMeta) {
            if (tomb) {
              var localNow = await contentHash(await docs.read(id));
              if (localNow === tomb.hash) {
                await docs.remove(id);
                result.deleted += 1;
                result.deletedIds.push(id);
                delete nextStateDocs[id];
                continue;
              }
              // 删除之后本地又改了：以本地为准复活
              result.restored += 1;
              tombstones = tombstones.filter(function (t) { return t.id !== id; });
              tombMap = tombstonesToMap(tombstones);
            }
            var localText2 = await docs.read(id);
            var pushNew = await pushDoc(id, localMeta, localText2, salt);
            if (!pushNew.ok) { result.errors.push(pushNew); continue; }
            index.docs[id] = pushNew.meta;
            nextStateDocs[id] = { syncedHash: pushNew.meta.contentHash, at: now() };
            needSaveIndex = true;
            result.pushed += 1;
            result.pushedIds.push(id);
            continue;
          }

          /* ---------- 只有远端有 ---------- */
          if (!localMeta && remoteMeta) {
            if (tomb) {
              if (remoteMeta.contentHash === tomb.hash) {
                // 本地删过、远端没再动过：把删除传播过去
                var del = await remote.del(remoteCfg(), docKey(id));
                if (!del.ok && del.code !== "ENOTFOUND") { result.errors.push(del); continue; }
                delete index.docs[id];
                delete nextStateDocs[id];
                needSaveIndex = true;
                result.deleted += 1;
                result.deletedIds.push(id);
                continue;
              }
              // 删除之后另一台设备又改了：恢复回来（用户数据优先）
              result.restored += 1;
              tombstones = tombstones.filter(function (t) { return t.id !== id; });
              tombMap = tombstonesToMap(tombstones);
            }
            var pulled2 = await pullDoc(id, remoteMeta, salt);
            if (!pulled2.ok) { result.errors.push(pulled2); continue; }
            nextStateDocs[id] = { syncedHash: remoteMeta.contentHash, at: now() };
            result.pulled += 1;
            result.pulledIds.push(id);
            continue;
          }
        } catch (err) {
          result.errors.push(fail("ERUN", (err && err.message) || String(err)));
        }
      }

      // 本地删除产生的墓碑：写进远端索引（7 天后再清，见 pruneTombstones）
      var cutoff = now() - 7 * 24 * 3600 * 1000;
      tombstones = tombstones.filter(function (t) { return t.deletedAt >= cutoff || !t.deletedAt; });
      if (Object.keys(localTomb).length || Object.keys(remoteTomb).length) needSaveIndex = true;
      index.tombstones = tombstones;
      index.updatedAt = now();
      index.device = state.deviceId;

      if (needSaveIndex) {
        progress("push-index", "写回远端索引");
        var saved = await saveIndex(index);
        if (!saved.ok) {
          result.ok = false;
          result.code = saved.code;
          result.message = saved.message || "写回远端索引失败";
          return result;
        }
      }

      var nextState = Object.assign({}, state, {
        v: 1,
        docs: nextStateDocs,
        tombstones: tombstones,
        lastSyncAt: now(),
        lastResult: {
          pulled: result.pulled,
          pushed: result.pushed,
          conflicts: result.conflicts,
          deleted: result.deleted,
          at: now()
        }
      });
      await setState(nextState);
      if (result.errors.length) result.ok = result.errors.length < ids.length;
      return result;
    }

    function conflictTitle(title) {
      var stamp = new Date(now()).toISOString().slice(0, 16).replace(/[-:]/g, "").replace("T", "-");
      return (title || "未命名文档") + " (冲突 " + stamp + ")";
    }

    async function readRemoteDoc(id, meta, salt) {
      var res = await remote.get(remoteCfg(), docKey(id));
      if (!res.ok) return res;
      try {
        var text = await decodeBody(res.text, salt);
        if ((await contentHash(text)) !== meta.contentHash && meta.contentHash) {
          // 远端正文与索引指纹不一致：宁可报错也不要静默覆盖本地
          return fail("EHASH", "远端正文与 index.json 的指纹不一致（" + id + "）");
        }
        return { ok: true, text: text };
      } catch (err) {
        return fail("EDECRYPT", (err && err.message) || String(err));
      }
    }

    async function pullDoc(id, meta, salt) {
      var got = await readRemoteDoc(id, meta, salt);
      if (!got.ok) return got;
      await docs.apply(meta, got.text);
      return { ok: true };
    }

    async function pushDoc(id, meta, text, salt) {
      var plain = String(text == null ? "" : text);
      var hash = await contentHash(plain);
      var body;
      try {
        body = await encodeBody(plain, salt);
      } catch (err) {
        return fail("EENCRYPT", (err && err.message) || String(err));
      }
      var res = await remote.put(remoteCfg(), docKey(id), body, "text/markdown; charset=utf-8");
      if (!res.ok) return res;
      return {
        ok: true,
        meta: {
          id: id,
          title: String(meta.title || ""),
          contentHash: hash,
          updatedAt: Number(meta.updatedAt) || now(),
          createdAt: Number(meta.createdAt) || now(),
          pinned: !!meta.pinned,
          words: Number(meta.words) || 0
        }
      };
    }

    return {
      run: run,
      /** 覆盖远端索引（排障用：远端索引坏了可以重建）。 */
      rebuild: run,
      state: function () { return state; },
      isRunning: function () { return !!running; }
    };
  }

  var api = {
    create: create,
    contentHash: contentHash,
    normalizeIndex: normalizeIndex,
    mergeTombstones: mergeTombstones,
    emptyIndex: function () { return normalizeIndex(null); }
  };

  global.XMarkSync = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);

/* 模拟壳（js/shell-mock.js）
 *
 * 只用于开发与自检：把 URL 加上 ?mock=xshell（可叠加 &perms=all）时，在浏览器里安装一个
 * 与 XShell 桥同形状的 window.__XSHELL__：
 *
 *   - fs.own 的私有目录 → localStorage（键前缀 xnote-mock-fs:）
 *   - fs.dir.pick       → 直接返回一个带 3 篇示例 Markdown 的只读「外部目录」
 *   - win.chrome        → 空实现（frameless 由 perms 控制）
 *   - sys.info          → 与壳 0.2 一致的字段：caps / granted_perms / dirs
 *
 * 这样 host.js 之上的代码（存储、导入、窗口控制、host-check）在没有壳的机器上也能跑通，
 * 而且**不需要改一行业务代码**。真实壳注入的 window.__XSHELL__ 优先级更高，本脚本不会覆盖。
 */
(function (global) {
  "use strict";

  if (global.__XSHELL__) return;
  if (!/[?&]mock=(1|xshell)\b/i.test(global.location.search)) return;

  var all = /[?&]perms=all\b/i.test(global.location.search);
  var granted = ["fs.own", "kv", "window.render"];
  if (all) granted.push("fs.dir.external", "window.frameless", "clipboard", "notify");
  else granted.push("fs.dir.external", "clipboard", "notify");
  var frameless = granted.indexOf("window.frameless") >= 0;

  var CAPS = [
    "sys.info", "fs.dirs", "fs.list", "fs.read", "fs.write", "fs.mkdir", "fs.remove", "fs.stat",
    "fs.dir.request", "fs.dir.pick", "fs.readRange", "media.open", "media.close",
    "win.chrome", "win.create", "win.set", "win.close", "ev.publish",
    "hotkey.bind", "hotkey.unbind", "hotkey.list"
  ].map(function (name) { return { name: name, since: name === "sys.info" || name.indexOf("fs.") === 0 ? "0.1" : "0.2" }; });

  var OWN = { grant_id: "mock-own", label: "应用私有目录", mode: "rw", source: "own", root_kind: "data_root" };
  var EXT = { grant_id: "mock-ext", label: "示例笔记（只读）", mode: "ro", source: "external", root_kind: "external" };

  var PREFIX = "xnote-mock-fs:";
  var EXT_PREFIX = "xnote-mock-ext:";

  function storeKey(prefix) { return prefix + "v1"; }

  function load(prefix) {
    try {
      return JSON.parse(global.localStorage.getItem(storeKey(prefix)) || "null") || { files: {}, dirs: ["."] };
    } catch (e) {
      return { files: {}, dirs: ["."] };
    }
  }

  function save(prefix, db) {
    try {
      global.localStorage.setItem(storeKey(prefix), JSON.stringify(db));
    } catch (e) { /* 配额满：模拟环境里直接忽略 */ }
  }

  function norm(rel) {
    return String(rel || "")
      .replace(/\\/g, "/")
      .split("/")
      .filter(function (p) { return p && p !== "."; })
      .join("/");
  }

  function fail(code, message) {
    return Promise.reject({ code: code, message: message });
  }

  function ensure(db, prefix, rel, isDir) {
    var parts = norm(rel).split("/").filter(Boolean);
    var cur = "";
    parts.forEach(function (p, i) {
      cur = cur ? cur + "/" + p : p;
      if (i < parts.length - 1 || isDir) {
        if (db.dirs.indexOf(cur) < 0) db.dirs.push(cur);
      }
    });
  }

  function parentOf(rel) {
    var p = norm(rel).split("/");
    p.pop();
    return p.join("/");
  }

  function baseOf(rel) {
    var p = norm(rel).split("/");
    return p[p.length - 1];
  }

  function resolveDb(grant) {
    return grant === EXT.grant_id ? { db: load(EXT_PREFIX), prefix: EXT_PREFIX } : { db: load(PREFIX), prefix: PREFIX };
  }

  function findFile(db, rel) {
    var r = norm(rel);
    if (Object.prototype.hasOwnProperty.call(db.files, r)) return r;
    return null;
  }

  function listDir(db, rel) {
    var r = norm(rel);
    if (r && db.dirs.indexOf(r) < 0) {
      // 目录可能是由文件路径隐式创建的
      var hasChild = Object.keys(db.files).some(function (f) { return f.indexOf(r + "/") === 0; });
      if (!hasChild) throw { code: "ENOENT", message: "目录不存在" };
    }
    var items = [];
    var seen = Object.create(null);
    Object.keys(db.files).forEach(function (file) {
      if (r && file.indexOf(r + "/") !== 0) return;
      var rest = r ? file.slice(r.length + 1) : file;
      var seg = rest.split("/")[0];
      if (!seg) return;
      var isDir = rest.indexOf("/") >= 0;
      if (seen[seg]) return;
      seen[seg] = true;
      items.push({
        name: seg,
        is_dir: isDir,
        size: isDir ? 0 : utf8len(db.files[r ? r + "/" + seg : seg] || "")
      });
    });
    db.dirs.forEach(function (dir) {
      if (r && dir.indexOf(r + "/") !== 0) return;
      var rest = r ? dir.slice(r.length + 1) : dir;
      var seg = rest.split("/")[0];
      if (!seg || seen[seg]) return;
      seen[seg] = true;
      items.push({ name: seg, is_dir: true, size: 0 });
    });
    items.sort(function (a, b) {
      if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    return { items: items };
  }

  function utf8len(text) {
    try { return new global.TextEncoder().encode(String(text)).length; } catch (e) { return String(text).length; }
  }

  function b64(bytes) {
    var bin = "";
    for (var i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
    return global.btoa(bin);
  }

  function putFile(prefix, rel, content) {
    var db = load(prefix);
    var r = norm(rel);
    ensure(db, prefix, r, false);
    if (db.dirs.indexOf(parentOf(r)) < 0 && parentOf(r)) db.dirs.push(parentOf(r));
    db.files[r] = content;
    save(prefix, db);
  }

  function seed() {
    if (global.localStorage.getItem(storeKey(EXT_PREFIX))) return;
    var notes = {
      "README.md": "# 示例笔记文件夹\n\n这是模拟壳提供的只读目录，用来在浏览器里验证「导入文件夹」流程。\n\n- 导入是把内容**复制**进文档库\n- 原文件不会被修改\n",
      "notes/欢迎.md": "# 欢迎\n\n这篇来自模拟外部目录。\n\n> 导入后可以在文档库里继续编辑。\n",
      "notes/项目/计划.md": "# 计划\n\n- [x] 搭好编辑器\n- [ ] 写一篇真实文档\n"
    };
    Object.keys(notes).forEach(function (k) { putFile(EXT_PREFIX, k, notes[k]); });
    var db = load(EXT_PREFIX);
    ensure(db, EXT_PREFIX, "notes/项目", true);
    save(EXT_PREFIX, db);
  }
  seed();

  function call(cap, args) {
    args = args || {};
    return Promise.resolve().then(function () {
      if (cap === "sys.info") {
        return {
          shell_version: "0.2.0-mock",
          bridge_version: "0.2",
          app_id: "mock-app",
          origin: global.location.origin,
          granted_perms: granted.slice(),
          baseline_perms: ["window.render", "fs.own", "kv"],
          dirs: [OWN, EXT],
          caps: CAPS
        };
      }
      if (cap === "fs.dirs") {
        return [OWN, EXT];
      }
      if (cap === "fs.dir.pick") {
        return EXT;
      }
      if (cap === "win.chrome") {
        return { ok: true };
      }
      if (cap === "ev.publish") {
        return { ok: true };
      }
      if (cap.indexOf("fs.") === 0) {
        var grant = args.dir;
        if (!grant) throw { code: "EINVAL", message: "缺少 dir（grant_id）" };
        var resolved = resolveDb(grant);
        var db = resolved.db;
        var prefix = resolved.prefix;
        var rel = norm(args.rel);

        if (cap === "fs.list") {
          return listDir(db, rel);
        }
        if (cap === "fs.read" || cap === "fs.readRange") {
          var hit = findFile(db, rel);
          if (!hit) throw { code: "ENOENT", message: "文件不存在" };
          var text = db.files[hit];
          if (cap === "fs.readRange") {
            // 真实壳按 UTF-8 字节切；mock 也必须按字节，否则中文探针会"碰巧通过"
            var all = new global.TextEncoder().encode(text);
            var offset = Number(args.offset) || 0;
            var want = args.len == null ? all.length - offset : Number(args.len);
            if (!(want > 0)) throw { code: "EINVAL", message: "len 必须是大于 0 的整数" };
            if (offset >= all.length) {
              return { offset: offset, len: 0, size: all.length, encoding: "base64", data: "" };
            }
            var part = all.slice(offset, Math.min(all.length, offset + want));
            return { offset: offset, len: part.length, size: all.length, encoding: "base64", data: b64(part) };
          }
          return { encoding: "utf8", data: text, size: utf8len(text) };
        }
        if (cap === "fs.write") {
          if (grant === EXT.grant_id) throw { code: "EROFS", message: "该目录为只读授权" };
          var data = typeof args.data === "string" ? args.data : "";
          putFile(PREFIX, rel, data);
          return { size: utf8len(data) };
        }
        if (cap === "fs.mkdir") {
          var d2 = load(prefix);
          ensure(d2, prefix, rel, true);
          save(prefix, d2);
          return { ok: true };
        }
        if (cap === "fs.stat") {
          var f = findFile(db, rel);
          if (f) return { exists: true, is_dir: false, size: utf8len(db.files[f]), modified_ms: Date.now() };
          if (db.dirs.indexOf(rel) >= 0) return { exists: true, is_dir: true, size: 0, modified_ms: Date.now() };
          return { exists: false };
        }
        if (cap === "fs.remove") {
          var before = load(prefix);
          var found = false;
          Object.keys(before.files).forEach(function (f) {
            if (f === rel || (args.recursive && f.indexOf(rel + "/") === 0)) {
              delete before.files[f];
              found = true;
            }
          });
          before.dirs = before.dirs.filter(function (d) {
            if (d === rel || (args.recursive && d.indexOf(rel + "/") === 0)) return false;
            return true;
          });
          save(prefix, before);
          if (!found) throw { code: "ENOENT", message: "目标不存在" };
          return { ok: true };
        }
      }
      throw { code: "EUNSUPPORTED", message: "模拟壳未实现能力：" + cap };
    });
  }

  var api = {
    version: "0.2.0-mock",
    platform: "windows",
    chrome: {
      frameless: frameless,
      window_id: "main",
      controls: ["minimize", "toggle_maximize", "close", "start_drag", "start_resize"]
    },
    call: call,
    _resolve: function () { /* 模拟壳不需要回包 */ }
  };

  try {
    Object.defineProperty(global, "__XSHELL__", {
      value: Object.freeze(api),
      writable: false,
      configurable: false,
      enumerable: false
    });
    Object.defineProperty(global, "__XSHELL_MOCK__", { value: true, writable: false, configurable: false });
  } catch (e) {
    global.__XSHELL__ = api;
    global.__XSHELL_MOCK__ = true;
  }

  global.console.info("[shell-mock] 已启用模拟壳（?mock=xshell" + (all ? "&perms=all" : "") + "）");
})(window);

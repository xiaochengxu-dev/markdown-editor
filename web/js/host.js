/* 宿主适配层（js/host.js）
 *
 * 把「浏览器」和「XShell 壳」两种运行环境收敛成一套 API，供 UI 做渐进增强：
 *
 *   window.__XSHELL__ 存在  → 走壳能力（能力清单以 sys.info.caps 为准）
 *   不存在                  → 浏览器降级（IndexedDB 存储、File System Access 导入、下载导出）
 *
 * 三条规则（与 XShell 设计文档 §2.1 / v0.2 能力契约对齐）：
 *   1. 能力可探测：一切以 has(name) 判断，绝不按版本号猜；
 *   2. 无旁路：壳里的路径只认 grant_id，页面永远拿不到绝对路径；
 *   3. 失败要响：不支持就抛 code=EUNSUPPORTED，让 UI 降级，不假装成功。
 *
 * 所有错误统一归一化成带 code 的 Error：{ code: "EACCES", message: "…" }。
 */
(function (global) {
  "use strict";

  /** 编辑器关心的能力（顺序只影响自检页展示）。 */
  var CAPS = [
    { name: "sys.info", label: "宿主信息 / 能力清单", since: "0.1" },
    { name: "fs.dirs", label: "目录授权清单", since: "0.1" },
    { name: "fs.list", label: "列目录（私有目录）", since: "0.1" },
    { name: "fs.read", label: "读文件（UTF-8）", since: "0.1" },
    { name: "fs.write", label: "写文件（私有目录）", since: "0.1" },
    { name: "fs.mkdir", label: "建目录", since: "0.1" },
    { name: "fs.remove", label: "删文件 / 目录", since: "0.1" },
    { name: "fs.stat", label: "文件状态", since: "0.1" },
    { name: "fs.dir.pick", label: "选择外部文件夹（只读导入）", since: "0.2" },
    { name: "fs.readRange", label: "大文件定点读", since: "0.2" },
    { name: "win.chrome", label: "无边框窗口控制", since: "0.2" },
    { name: "credential.save", label: "壳密钥（保存）", since: "0.7" },
    { name: "credential.list", label: "壳密钥（列表）", since: "0.7" },
    { name: "credential.patch", label: "壳密钥（更新单字段）", since: "0.7" },
    { name: "credential.delete", label: "壳密钥（删除）", since: "0.7" },
    { name: "credential.encrypt", label: "壳内加密", since: "0.7" },
    { name: "credential.decrypt", label: "壳内解密", since: "0.7" },
    { name: "credential.request", label: "壳内代发网络请求", since: "0.7" },
    { name: "net.fetch", label: "网络请求（权限）", since: "0.3", perm: true },
    // clipboard / notify 是**权限**不是能力：壳的 sys.info.caps 里没有它们，
    // 能不能用只看 granted_perms。用 perm: true 标出来，避免 has() 永远 false 造成误判。
    { name: "clipboard", label: "剪贴板（权限）", since: "0.1", perm: true },
    { name: "notify", label: "系统通知（权限）", since: "0.1", perm: true }
  ];

  var shell = global.__XSHELL__ || null;
  var capIndex = Object.create(null);

  var state = {
    kind: "browser",        // "xshell" | "browser" | "file"
    mock: !!global.__XSHELL_MOCK__,
    ready: false,
    shellVersion: null,
    bridgeVersion: null,
    caps: [],
    granted: [],
    dirs: [],
    own: null,              // { grant_id, label, mode }
    chrome: { frameless: false, windowId: "main", controls: [] },
    fsAccess: typeof global.showDirectoryPicker === "function",
    error: null
  };

  function makeError(code, message, data) {
    var err = new Error(message || code || "EIO");
    err.code = code || "EIO";
    if (data != null) err.data = data;
    return err;
  }

  function normalizeError(raw) {
    if (raw && raw.code) return makeError(raw.code, raw.message || raw.code, raw.data);
    if (raw instanceof Error) {
      return makeError(raw.code || "EIO", raw.message);
    }
    return makeError("EIO", raw && raw.message ? raw.message : String(raw));
  }

  function unsupported(message) {
    return makeError("EUNSUPPORTED", message);
  }

  /* ---------------- 桥调用 ---------------- */

  function call(cap, args) {
    if (!shell || typeof shell.call !== "function") {
      return Promise.reject(unsupported("当前宿主没有能力桥（不在 XShell 中）"));
    }
    return Promise.resolve(shell.call(cap, args || {})).catch(function (raw) {
      throw normalizeError(raw);
    });
  }

  function setCaps(list) {
    capIndex = Object.create(null);
    state.caps = Array.isArray(list) ? list : [];
    state.caps.forEach(function (cap) {
      if (cap && cap.name) capIndex[cap.name] = { name: cap.name, since: cap.since || "" };
    });
  }

  function has(name) {
    return !!capIndex[name];
  }

  /** 该 App 在壳里已获批的权限（sys.info.granted_perms）。 */
  function hasPerm(name) {
    return state.granted.indexOf(name) !== -1;
  }

  function capabilities() {
    var out = CAPS.map(function (cap) {
      var granted = cap.perm ? hasPerm(cap.name) : has(cap.name);
      return {
        name: cap.name,
        label: cap.label,
        since: cap.since,
        kind: cap.perm ? "permission" : "capability",
        available: granted
      };
    });
    // 壳里可能还有编辑器没用到的新能力：按「未知能力」原样列出，便于自检页展示
    state.caps.forEach(function (cap) {
      if (!out.some(function (c) { return c.name === cap.name; })) {
        out.push({ name: cap.name, label: "（未知能力）", since: cap.since || "", available: true });
      }
    });
    return out;
  }

  function describe() {
    if (state.kind === "xshell") {
      return "XShell " + (state.shellVersion || "(未知版本)") +
        (state.bridgeVersion ? " · 桥 " + state.bridgeVersion : "");
    }
    if (state.kind === "file") return "本地文件（file://）";
    return "浏览器";
  }

  /* ---------------- 私有目录（fs.own） ---------------- */

  function ownGrant() {
    if (!state.own) {
      throw unsupported("还没有拿到应用私有目录授权（fs.dirs 里没有 source=own 的目录）");
    }
    return state.own.grant_id;
  }

  function fsList(rel) {
    return call("fs.list", rel ? { dir: ownGrant(), rel: rel } : { dir: ownGrant() });
  }

  function fsRead(rel) {
    return call("fs.read", { dir: ownGrant(), rel: rel, encoding: "utf8" }).then(function (res) {
      return res && typeof res.data === "string" ? res.data : "";
    });
  }

  function fsWrite(rel, text) {
    return call("fs.write", { dir: ownGrant(), rel: rel, data: String(text == null ? "" : text), encoding: "utf8" });
  }

  function fsStat(rel) {
    return call("fs.stat", rel ? { dir: ownGrant(), rel: rel } : { dir: ownGrant() });
  }

  function fsRemove(rel, recursive) {
    return call("fs.remove", { dir: ownGrant(), rel: rel, recursive: !!recursive });
  }

  function fsMkdir(rel) {
    return call("fs.mkdir", { dir: ownGrant(), rel: rel });
  }

  /* ---------------- 页面密钥（bridge 0.7） ---------------- */

  function credentialSave(id, fields, label, kind) {
    return call("credential.save", {
      id: id,
      kind: kind || "note",
      label: label || "墨匣密钥",
      fields: fields || {}
    }).then(function (res) { return res && res.credential ? res.credential : res; });
  }

  function credentialList() {
    return call("credential.list", {}).then(function (res) {
      return res && Array.isArray(res.credentials) ? res.credentials : [];
    });
  }

  function credentialPatch(id, fields) {
    return call("credential.patch", { id: id, fields: fields || {} }).then(function (res) {
      return res && res.credential ? res.credential : res;
    });
  }

  function credentialDelete(id) {
    return call("credential.delete", { id: id });
  }

  function credentialEncrypt(id, field, salt, text) {
    return call("credential.encrypt", {
      id: id,
      field: field || "passphrase",
      salt: salt,
      text: String(text == null ? "" : text),
      prefix: "XNOTE-ENC1"
    }).then(function (res) { return res && typeof res.payload === "string" ? res.payload : ""; });
  }

  function credentialDecrypt(id, field, salt, payload) {
    return call("credential.decrypt", {
      id: id,
      field: field || "passphrase",
      salt: salt,
      payload: String(payload == null ? "" : payload),
      prefix: "XNOTE-ENC1"
    }).then(function (res) { return res && typeof res.text === "string" ? res.text : ""; });
  }

  function credentialReady() {
    return has("credential.save") && has("credential.encrypt") && has("credential.decrypt");
  }

  function credentialRequest(args) {
    return call("credential.request", args || {});
  }

  var netHostCache = Object.create(null);

  function ensureNetHost(host, port, scheme) {
    var s = String(scheme || "https").toLowerCase();
    var p = port || (s === "http" ? 80 : 443);
    var key = s + "://" + String(host || "").toLowerCase() + ":" + p;
    if (netHostCache[key]) return Promise.resolve(true);
    if (!has("net.hosts.request")) {
      return Promise.reject(unsupported("当前宿主不支持主机授权（需要 XShell v0.3）"));
    }
    if (!hasPerm("net.fetch")) {
      return Promise.reject(unsupported("缺少 net.fetch 权限，无法访问网络"));
    }
    return call("net.hosts.request", { host: host, port: p, scheme: s }).then(function (res) {
      if (res && res.approved) {
        netHostCache[key] = true;
        return true;
      }
      throw makeError("EPERM", "用户拒绝访问该主机");
    });
  }

  function credentialRequestReady() {
    return has("credential.save") &&
      has("credential.request") &&
      hasPerm("net.fetch");
  }

  /* ---------------- 外部目录（只读导入） ---------------- */

  function pickDir(label, mode) {
    if (!has("fs.dir.pick")) {
      return Promise.reject(unsupported("当前宿主不支持选择文件夹（需要 XShell v0.2 + fs.dir.external 权限）"));
    }
    return call("fs.dir.pick", { label: label || "选择要导入的文件夹", mode: mode || "ro" }).then(function (grant) {
      // 壳的取消回包是 { cancelled: true }（不是错误），不要把它当失败
      if (grant && grant.cancelled === true) {
        var cancel = makeError("EUSER_CANCEL", "已取消选择文件夹");
        cancel.cancelled = true;
        throw cancel;
      }
      if (!grant || !grant.grant_id) {
        var err = makeError("EINVAL", "壳没有返回目录授权");
        throw err;
      }
      return grant;
    }).catch(function (err) {
      // 只有 EUSER_CANCEL 才是用户取消；ENOENT 表示「目录已移动/不可访问」，必须让 UI 看见
      if (err && err.code === "EUSER_CANCEL") err.cancelled = true;
      throw err;
    });
  }

  function listDir(grantId, rel) {
    var args = { dir: grantId };
    if (rel) args.rel = rel;
    return call("fs.list", args);
  }

  function readFile(grantId, rel, encoding) {
    return call("fs.read", { dir: grantId, rel: rel, encoding: encoding || "utf8" });
  }

  /** 定点读：返回 { offset, len, size, bytes: Uint8Array }。 */
  function readRange(grantId, rel, offset, len) {
    if (!has("fs.readRange")) {
      return Promise.reject(unsupported("当前宿主不支持 fs.readRange（需要 XShell v0.2）"));
    }
    var args = { dir: grantId, rel: rel, offset: offset || 0 };
    // len 缺省时不要传 0：真实壳把 0 当非法参数，mock 又把它解释成「读到尾」，两边语义不同
    if (len != null && len > 0) args.len = len;
    return call("fs.readRange", args).then(function (res) {
      return {
        offset: Number(res.offset) || 0,
        len: Number(res.len) || 0,
        size: Number(res.size) || 0,
        bytes: res.data ? decodeBase64(res.data) : new Uint8Array(0)
      };
    });
  }

  function decodeBase64(text) {
    var bin = global.atob(String(text || ""));
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  /* ---------------- 剪贴板 / 通知 / 窗口 ---------------- */

  function clipboardWrite(text) {
    var value = String(text == null ? "" : text);
    if (global.navigator.clipboard && global.navigator.clipboard.writeText) {
      return global.navigator.clipboard.writeText(value).catch(function () {
        return legacyCopy(value);
      });
    }
    return legacyCopy(value);
  }

  function legacyCopy(value) {
    try {
      var ta = document.createElement("textarea");
      ta.value = value;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.top = "-1000px";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      var ok = document.execCommand("copy");
      document.body.removeChild(ta);
      if (!ok) throw unsupported("浏览器拒绝了剪贴板写入");
      return Promise.resolve(true);
    } catch (err) {
      return Promise.reject(normalizeError(err));
    }
  }

  function notify(title, body) {
    if (!("Notification" in global)) {
      return Promise.reject(unsupported("当前宿主不支持系统通知"));
    }
    function fire() {
      new global.Notification(title, { body: body, icon: "./icons/icon-192.png" });
      return true;
    }
    if (global.Notification.permission === "granted") return Promise.resolve(fire());
    if (global.Notification.permission === "denied") {
      return Promise.reject(unsupported("通知权限被拒绝，可在壳的权限详情里重新授权"));
    }
    return global.Notification.requestPermission().then(function (permission) {
      if (permission === "granted") return fire();
      throw unsupported("用户未授予通知权限");
    });
  }

  function chrome(action, extra) {
    if (!has("win.chrome")) {
      return Promise.reject(unsupported("当前宿主不支持窗口控制（需要 XShell v0.2 + window.frameless 权限）"));
    }
    var args = { action: action };
    if (extra) Object.keys(extra).forEach(function (k) { args[k] = extra[k]; });
    return call("win.chrome", args).then(function () { return true; });
  }

  function startResize(direction) {
    return chrome("start_resize", { direction: direction || "south_east" });
  }

  function onEvent(handler) {
    var previous = global.__XSHELL_EV__;
    global.__XSHELL_EV__ = function (topic, data) {
      try {
        if (typeof previous === "function") previous(topic, data);
      } catch (err) {
        /* 前一个订阅者出错不阻断后来者 */
      }
      try {
        handler(topic, data);
      } catch (err) {
        global.console.error("[host] 事件处理失败：", err);
      }
    };
    return function unsubscribe() {
      global.__XSHELL_EV__ = previous;
    };
  }

  /* ---------------- 启动 ---------------- */

  function publishHostState() {
    try {
      document.documentElement.setAttribute("data-host", state.kind);
      document.documentElement.setAttribute("data-mock-shell", state.mock ? "1" : "0");
      document.documentElement.setAttribute("data-frameless", state.chrome.frameless ? "1" : "0");
    } catch (e) { /* 忽略 */ }
    try {
      global.dispatchEvent(new CustomEvent("xnote:host", { detail: state }));
    } catch (e) { /* 老浏览器没有 CustomEvent 构造器 */ }
  }

  async function bootstrap() {
    if (!shell) {
      state.kind = location.protocol === "file:" ? "file" : "browser";
      state.ready = true;
      publishHostState();
      return state;
    }

    state.kind = "xshell";
    try {
      var info = await call("sys.info", {});
      state.shellVersion = info.shell_version || null;
      state.bridgeVersion = info.bridge_version || null;
      state.granted = Array.isArray(info.granted_perms) ? info.granted_perms.slice() : [];
      state.dirs = Array.isArray(info.dirs) ? info.dirs.slice() : [];
      setCaps(info.caps || []);
      state.own = state.dirs.find(function (d) { return d && d.source === "own"; }) || null;

      if (shell.chrome && has("win.chrome")) {
        state.chrome = {
          frameless: !!shell.chrome.frameless,
          windowId: shell.chrome.window_id || "main",
          controls: Array.isArray(shell.chrome.controls) ? shell.chrome.controls.slice() : []
        };
      }
      if (!state.own) {
        state.error = {
          code: "EUNSUPPORTED",
          message: "壳没有发下应用私有目录授权，文档会回退到浏览器存储"
        };
      }
    } catch (err) {
      state.error = { code: err.code || "EIO", message: err.message };
    }
    state.ready = true;
    publishHostState();
    return state;
  }

  var ready = bootstrap();

  global.XMarkHost = Object.freeze({
    CAPS: CAPS,
    state: state,
    ready: ready,
    call: call,
    has: has,
    hasPerm: hasPerm,
    capabilities: capabilities,
    describe: describe,
    isShell: function () { return state.kind === "xshell"; },
    isBrowserGrant: function (grant) { return !!(grant && grant.browser === true); },
    // 私有目录
    fsList: fsList,
    fsRead: fsRead,
    fsWrite: fsWrite,
    fsStat: fsStat,
    fsRemove: fsRemove,
    fsMkdir: fsMkdir,
    // 页面密钥（值在壳的 Windows 密钥管理器）
    credentialSave: credentialSave,
    credentialList: credentialList,
    credentialPatch: credentialPatch,
    credentialDelete: credentialDelete,
    credentialRequest: credentialRequest,
    credentialEncrypt: credentialEncrypt,
    credentialDecrypt: credentialDecrypt,
    credentialReady: credentialReady,
    credentialRequestReady: credentialRequestReady,
    ensureNetHost: ensureNetHost,
    // 外部目录（只读）
    pickDir: pickDir,
    listDir: listDir,
    readFile: readFile,
    readRange: readRange,
    // 系统
    clipboardWrite: clipboardWrite,
    notify: notify,
    chrome: chrome,
    startDrag: function () { return chrome("start_drag"); },
    minimize: function () { return chrome("minimize"); },
    toggleMaximize: function () { return chrome("toggle_maximize"); },
    /** 只读查询主窗是否最大化（壳 0.5.7+ 返回 `{ ok, maximized }`）。 */
    windowState: function () { return chrome("state"); },
    closeWindow: function () { return chrome("close"); },
    startResize: startResize,
    onEvent: onEvent,
    makeError: makeError,
    normalizeError: normalizeError
  });
})(window);

/* 本地存储层（js/store.js）
 *
 * 目标：一套文档模型，三种落盘方式，且用户的正文永远是**纯 Markdown 文本**。
 *
 *   XShellStore   fs.own → library.json / docs/<id>.md / config.json / secrets.json / exports/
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
        webdav: { scheme: "https", baseUrl: "", user: "", pass: "", root: "xnote", shell: false },
        cos: { bucket: "", region: "", prefix: "xnote", imagePrefix: "md-img", domain: "", secretId: "", secretKey: "", shell: false },
        enc: { enabled: false, passphrase: "", shell: false },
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
        out.remote.webdav.shell = !!r.webdav.shell;
      }
      if (r.cos && typeof r.cos === "object") {
        out.remote.cos.bucket = str(r.cos.bucket);
        out.remote.cos.region = str(r.cos.region).toLowerCase().replace(/^cos\./, "");
        out.remote.cos.prefix = trimSlashes(r.cos.prefix) || "xnote";
        out.remote.cos.imagePrefix = trimSlashes(r.cos.imagePrefix) || "md-img";
        out.remote.cos.domain = trimSlashes(splitScheme(r.cos.domain).rest);
        out.remote.cos.secretId = str(r.cos.secretId);
        out.remote.cos.secretKey = str(r.cos.secretKey);
        out.remote.cos.shell = !!r.cos.shell;
      }
      if (r.enc && typeof r.enc === "object") {
        out.remote.enc.enabled = !!r.enc.enabled;
        out.remote.enc.passphrase = String(r.enc.passphrase == null ? "" : r.enc.passphrase);
        out.remote.enc.shell = !!r.enc.shell;
      }
      out.remote.remember = r.remember !== false;
      out.remote.autoSync = !!r.autoSync;
    }
    return out;
  }

  /* ---------------- App 配置：config.json + secrets.json ----------------
   *
   * XShell 的固定配置规范（xshell/docs/应用配置规范.md）：
   *   - 非敏感设置写入 data/config.json 的 app 里（editor / ui / 非敏感 remote）；
   *   - 主题写入 config.json 的 theme（XUI 字段映射，由 app.js 驱动 XUI）；
   *   - 页面级敏感字段写入同目录 secrets.json，不进 config、不被壳备份。
   * 读取时把两份文件重新合成 normalizeSettings 认识的形状；写入时拆分回来。
   * 旧 settings.json 只做一次性迁移：归档后移除，不留两份来源。
   */

  var CONFIG_FILE = "config.json";
  var CONFIG_BAK_FILE = "config.json.bak";
  var SECRETS_FILE = "secrets.json";
  var LEGACY_SETTINGS_FILE = "settings.json";
  var LEGACY_ARCHIVE_FILE = "settings.migrated.json";
  var CONFIG_SCHEMA_VERSION = 1;
  var XUI_PREFS_KEY = "xui.prefs.v1";
  var ENC_CREDENTIAL_ID = "xnote-enc";
  var WEBDAV_CREDENTIAL_ID = "xnote-webdav";
  var COS_CREDENTIAL_ID = "xnote-cos";

  var THEME_MODES = ["dark", "light", "system"];
  var THEME_SKINS = ["amber", "jade", "azure", "violet", "crimson", "slate", "custom"];
  var THEME_DENSITIES = ["compact", "default", "comfortable"];
  var THEME_MOTIONS = ["full", "subtle", "reduced", "none"];

  // 按分隔符 / camelCase 分词后判断字段名是否敏感；这既是迁移分类器，也在读盘时做防御性清理。
  var SECRET_KEY_TOKENS = [
    "pass", "pwd", "passphrase", "secret", "token", "apikey", "accesskey", "privatekey",
    "clientsecret", "credential", "credentials", "authorization", "cookie", "session", "auth", "key"
  ];

  function isPlainObject(value) {
    return !!value && typeof value === "object" && !Array.isArray(value);
  }

  function shellCredentialReady() {
    var host = global.XMarkHost;
    return !!(host &&
      typeof host.credentialSave === "function" &&
      typeof host.credentialEncrypt === "function" &&
      typeof host.credentialDecrypt === "function" &&
      typeof host.has === "function" &&
      host.has("credential.save") &&
      host.has("credential.encrypt") &&
      host.has("credential.decrypt"));
  }

  function shellRequestReady() {
    var host = global.XMarkHost;
    return !!(host &&
      typeof host.credentialRequestReady === "function" &&
      host.credentialRequestReady() &&
      typeof host.hasPerm === "function" &&
      host.hasPerm("net.fetch"));
  }

  /**
   * 把能迁的页面密钥迁到壳。读盘与保存共用：保存时用户刚输入的密钥也会在这里
   * 搬进壳并从 secrets 删除；任一能力/权限/主机迁移失败则保留原值，不丢数据。
   */
  async function migratePageCredentials(config, secrets) {
    if (!isPlainObject(config) || !isPlainObject(secrets)) return false;
    var app = config.app;
    if (!isPlainObject(app)) return false;
    if (isPlainObject(app.remote) && app.remote.remember === false) return false;
    var changed = false;
    var host = global.XMarkHost;

    if (shellCredentialReady() &&
        isPlainObject(secrets.enc) &&
        typeof secrets.enc.passphrase === "string" &&
        secrets.enc.passphrase.length > 0) {
      try {
        await host.credentialSave(
          ENC_CREDENTIAL_ID,
          { passphrase: secrets.enc.passphrase },
          "墨匣加密口令"
        );
        delete secrets.enc.passphrase;
        if (!Object.keys(secrets.enc).length) delete secrets.enc;
        if (!isPlainObject(app.remote)) app.remote = {};
        if (!isPlainObject(app.remote.enc)) app.remote.enc = {};
        app.remote.enc.shell = true;
        changed = true;
      } catch (err) {
        global.console.warn("[store] 加密口令迁入壳密钥失败，保留 secrets.json：", err);
      }
    }

    if (shellRequestReady() && isPlainObject(app.remote)) {
      var webdav = app.remote.webdav;
      if (isPlainObject(webdav) &&
          isPlainObject(secrets.webdav) &&
          typeof secrets.webdav.pass === "string" &&
          secrets.webdav.pass.length > 0) {
        var canWebdav = webdav.shell === true || !!str(webdav.user);
        if (canWebdav) {
          try {
            if (webdav.shell === true) {
              await host.credentialPatch(WEBDAV_CREDENTIAL_ID, { pass: secrets.webdav.pass });
            } else {
              await host.credentialSave(
                WEBDAV_CREDENTIAL_ID,
                { pass: secrets.webdav.pass },
                "墨匣 WebDAV 密钥",
                "webdav"
              );
            }
            delete secrets.webdav.pass;
            if (!Object.keys(secrets.webdav).length) delete secrets.webdav;
            webdav.shell = true;
            changed = true;
          } catch (err) {
            global.console.warn("[store] WebDAV 密钥迁入壳密钥失败，保留 secrets.json：", err);
          }
        }
      }

      var cos = app.remote.cos;
      if (isPlainObject(secrets.cos)) {
        var sid = typeof secrets.cos.secretId === "string" ? secrets.cos.secretId : "";
        var skey = typeof secrets.cos.secretKey === "string" ? secrets.cos.secretKey : "";
        if (isPlainObject(cos) && cos.shell === true && (sid || skey)) {
          try {
            var patch = {};
            if (sid) patch.secretId = sid;
            if (skey) patch.secretKey = skey;
            await host.credentialPatch(COS_CREDENTIAL_ID, patch);
            if (sid) delete secrets.cos.secretId;
            if (skey) delete secrets.cos.secretKey;
            if (!Object.keys(secrets.cos).length) delete secrets.cos;
            changed = true;
          } catch (err) {
            global.console.warn("[store] COS 密钥更新到壳密钥失败，保留 secrets.json：", err);
          }
        } else if (!isPlainObject(cos) || cos.shell !== true) {
          if (sid && skey) {
            if (!isPlainObject(cos)) {
              cos = {};
              app.remote.cos = cos;
            }
            try {
              await host.credentialSave(
                COS_CREDENTIAL_ID,
                { secretId: sid, secretKey: skey },
                "墨匣 COS 密钥",
                "cos"
              );
              delete secrets.cos.secretId;
              delete secrets.cos.secretKey;
              if (!Object.keys(secrets.cos).length) delete secrets.cos;
              cos.shell = true;
              changed = true;
            } catch (err) {
              global.console.warn("[store] COS 密钥迁入壳密钥失败，保留 secrets.json：", err);
            }
          }
        }
      }
    }
    return changed;
  }

  function cloneJson(value) {
    return value == null ? value : JSON.parse(JSON.stringify(value));
  }

  function byteLength(text) {
    try {
      return new TextEncoder().encode(text).length;
    } catch (err) {
      return String(text).length;
    }
  }

  function defaultTheme() {
    return { mode: "dark", skin: "amber", customAccent: null, density: "default", motion: "full" };
  }

  function normalizeTheme(raw) {
    var out = defaultTheme();
    if (!isPlainObject(raw)) return out;
    if (THEME_MODES.indexOf(raw.mode) >= 0) out.mode = raw.mode;
    if (THEME_SKINS.indexOf(raw.skin) >= 0) out.skin = raw.skin;
    if (typeof raw.customAccent === "string" && /^#[0-9a-fA-F]{6}$/.test(raw.customAccent)) out.customAccent = raw.customAccent;
    if (THEME_DENSITIES.indexOf(raw.density) >= 0) out.density = raw.density;
    if (THEME_MOTIONS.indexOf(raw.motion) >= 0) out.motion = raw.motion;
    return out;
  }

  /** 补齐/校验 theme 的已知字段，同时保留不认识的新字段。 */
  function mergeThemeWithDefaults(raw) {
    var out = isPlainObject(raw) ? cloneJson(raw) : {};
    var norm = normalizeTheme(raw);
    Object.keys(norm).forEach(function (key) { out[key] = norm[key]; });
    return out;
  }

  function readLegacyThemePrefs() {
    try {
      if (!global.localStorage) return null;
      var raw = global.localStorage.getItem(XUI_PREFS_KEY);
      return raw ? safeJsonParse(raw, null) : null;
    } catch (err) {
      return null;
    }
  }

  function isSensitiveKey(name) {
    var tokens = String(name == null ? "" : name)
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .replace(/[^A-Za-z0-9]+/g, " ")
      .toLowerCase()
      .split(/\s+/);
    for (var i = 0; i < tokens.length; i += 1) {
      var token = tokens[i];
      if (!token) continue;
      if (SECRET_KEY_TOKENS.indexOf(token) >= 0) return true;
      if (token.indexOf("pass") === 0 || token.indexOf("pwd") === 0 || token.indexOf("secret") === 0) return true;
    }
    return false;
  }

  /** 把 remote 拆成可进 config 的部分与必须进 secrets 的部分（两层：remote.<group>.<field>）。 */
  function splitRemoteFields(remote) {
    var plain = {};
    var secret = {};
    if (!isPlainObject(remote)) return { plain: plain, secret: secret };
    Object.keys(remote).forEach(function (key) {
      var value = remote[key];
      if (isSensitiveKey(key)) {
        secret[key] = cloneJson(value);
        return;
      }
      if (isPlainObject(value)) {
        var subPlain = {};
        var subSecret = {};
        Object.keys(value).forEach(function (subKey) {
          if (isSensitiveKey(subKey)) subSecret[subKey] = cloneJson(value[subKey]);
          else subPlain[subKey] = cloneJson(value[subKey]);
        });
        plain[key] = subPlain;
        if (Object.keys(subSecret).length) secret[key] = subSecret;
      } else {
        plain[key] = cloneJson(value);
      }
    });
    return { plain: plain, secret: secret };
  }

  /** incoming 覆盖 base（同组内按字段覆盖，base 里不认识的字段保留）。 */
  function mergeSecretGroups(base, incoming) {
    var out = isPlainObject(base) ? cloneJson(base) : {};
    if (!isPlainObject(incoming)) return out;
    Object.keys(incoming).forEach(function (key) {
      if (isPlainObject(incoming[key]) && isPlainObject(out[key])) {
        out[key] = Object.assign({}, out[key], cloneJson(incoming[key]));
      } else {
        out[key] = cloneJson(incoming[key]);
      }
    });
    return out;
  }

  /** 迁移/修复时用：已有非空值优先，incoming 只补空位。 */
  function mergeSecretsFillMissing(existing, incoming) {
    var out = isPlainObject(existing) ? cloneJson(existing) : {};
    if (!isPlainObject(incoming)) return out;
    Object.keys(incoming).forEach(function (key) {
      var value = incoming[key];
      if (isPlainObject(value)) {
        var target = isPlainObject(out[key]) ? out[key] : {};
        Object.keys(value).forEach(function (subKey) {
          var current = target[subKey];
          if (!(subKey in target) || current === "" || current == null) target[subKey] = cloneJson(value[subKey]);
        });
        out[key] = target;
        return;
      }
      var cur = out[key];
      if (!(key in out) || cur === "" || cur == null) out[key] = cloneJson(value);
    });
    return out;
  }

  /** 非敏感 remote 合并：existing 保留未知字段，next 覆盖已知字段。 */
  function mergeRemoteFields(existing, next) {
    var out = isPlainObject(existing) ? cloneJson(existing) : {};
    if (!isPlainObject(next)) return out;
    Object.keys(next).forEach(function (key) {
      var value = next[key];
      if (isPlainObject(value) && isPlainObject(out[key])) {
        out[key] = Object.assign({}, out[key], cloneJson(value));
      } else {
        out[key] = cloneJson(value);
      }
    });
    return out;
  }

  function hasAnySecret(value) {
    if (value == null) return false;
    if (typeof value === "string") return value.length > 0;
    if (typeof value !== "object") return true;
    if (Array.isArray(value)) return value.length > 0;
    return Object.keys(value).some(function (key) {
      if (key === "schemaVersion") return false;
      return hasAnySecret(value[key]);
    });
  }

  /** 把 config + secrets 合成为 normalizeSettings 的输入。 */
  function settingsRawFromConfig(config, secrets) {
    var app = isPlainObject(config) && isPlainObject(config.app) ? cloneJson(config.app) : {};
    var remote = isPlainObject(app.remote) ? cloneJson(app.remote) : {};
    var sec = isPlainObject(secrets) ? secrets : {};
    ["webdav", "cos", "enc"].forEach(function (group) {
      if (isPlainObject(sec[group])) remote[group] = Object.assign({}, remote[group], cloneJson(sec[group]));
    });
    app.remote = remote;
    return app;
  }

  /** 旧 settings.json → app + 敏感分组。未知顶层字段进 app，未知敏感字段进 secrets 保留。 */
  function legacySettingsParts(legacy) {
    var app = {};
    var secret = {};
    if (isPlainObject(legacy.remote)) {
      var split = splitRemoteFields(legacy.remote);
      app.remote = split.plain;
      secret = split.secret;
    }
    if (isPlainObject(legacy.editor)) app.editor = cloneJson(legacy.editor);
    if (isPlainObject(legacy.ui)) app.ui = cloneJson(legacy.ui);
    Object.keys(legacy).forEach(function (key) {
      if (key === "editor" || key === "ui" || key === "remote") return;
      if (isSensitiveKey(key)) secret[key] = cloneJson(legacy[key]);
      else app[key] = cloneJson(legacy[key]);
    });
    return { app: app, secret: secret };
  }

  /** 已有 config.app 优先，旧字段只补齐空缺；子对象按字段补。 */
  function mergeLegacyApp(existingApp, legacyApp) {
    var out = isPlainObject(existingApp) ? cloneJson(existingApp) : {};
    function mergeMissing(target, source) {
      if (!isPlainObject(source)) return;
      Object.keys(source).forEach(function (key) {
        if (!(key in target) || target[key] == null) {
          target[key] = cloneJson(source[key]);
          return;
        }
        if (isPlainObject(target[key]) && isPlainObject(source[key])) {
          mergeMissing(target[key], source[key]);
        }
      });
    }
    mergeMissing(out, legacyApp);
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

  XShellStore.prototype.readTextMaybe = async function (rel) {
    try {
      return await global.XMarkHost.fsRead(rel);
    } catch (err) {
      if (err && (err.code === "ENOENT" || err.code === "EISDIR")) return null;
      throw err;
    }
  };

  /**
   * 写 config / secrets。XShell 桥（0.2）没有 fs.rename，做不了真正的临时文件 + rename；
   * 这里先写 secrets 再写 config，失败时尽力把两份恢复到写入前的内容。
   */
  XShellStore.prototype.commitConfig = async function (config, secrets, flags) {
    var host = global.XMarkHost;
    var writeConfig = !!(flags && flags.config);
    var writeSecrets = !!(flags && flags.secrets);
    var secretsText = writeSecrets ? JSON.stringify(secrets, null, 2) + "\n" : null;
    var configText = writeConfig ? JSON.stringify(config, null, 2) + "\n" : null;
    if ((configText && byteLength(configText) > 1024 * 1024) ||
        (secretsText && byteLength(secretsText) > 1024 * 1024)) {
      var tooBig = new Error("配置文件超过 1 MiB 上限");
      tooBig.code = "ETOOLARGE";
      throw tooBig;
    }
    var prevConfig = writeConfig ? await this.readTextMaybe(CONFIG_FILE) : null;
    var prevSecrets = writeSecrets ? await this.readTextMaybe(SECRETS_FILE) : null;
    var secretsStarted = false;
    var configStarted = false;
    try {
      if (writeSecrets) {
        secretsStarted = true;
        await host.fsWrite(SECRETS_FILE, secretsText);
      }
      if (writeConfig) {
        // 旧文件能解析时才用它刷新 .bak；损坏的旧内容不要覆盖掉上一份可用备份。
        var prevParsed = prevConfig != null ? safeJsonParse(prevConfig, null) : null;
        var prevHasSecret = isPlainObject(prevParsed) && isPlainObject(prevParsed.app) &&
          isPlainObject(prevParsed.app.remote) && Object.keys(splitRemoteFields(prevParsed.app.remote).secret).length > 0;
        if (isPlainObject(prevParsed) && !prevHasSecret) {
          try { await host.fsWrite(CONFIG_BAK_FILE, prevConfig); } catch (e) { /* 备份失败不阻断主写入 */ }
        }
        configStarted = true;
        await host.fsWrite(CONFIG_FILE, configText);
      }
    } catch (err) {
      if (configStarted) {
        try {
          if (prevConfig == null) {
            try { await host.fsRemove(CONFIG_FILE); } catch (e) { /* 原本就不存在 */ }
          } else {
            await host.fsWrite(CONFIG_FILE, prevConfig);
          }
        } catch (e2) { /* 恢复失败时保留原始错误 */ }
      }
      if (secretsStarted) {
        try {
          if (prevSecrets == null) {
            try { await host.fsRemove(SECRETS_FILE); } catch (e) { /* 原本就不存在 */ }
          } else {
            await host.fsWrite(SECRETS_FILE, prevSecrets);
          }
        } catch (e2) { /* 恢复失败时保留原始错误 */ }
      }
      throw err;
    }
  };

  /** 旧 settings.json 归档：先写一份副本，再移除原文件；写副本失败时不动原文件。 */
  XShellStore.prototype.archiveLegacySettings = async function (legacyText) {
    var host = global.XMarkHost;
    var name = LEGACY_ARCHIVE_FILE;
    var existing = await this.readTextMaybe(name);
    if (existing != null && existing !== legacyText) {
      name = "settings.migrated-" + Date.now() + ".json";
      existing = await this.readTextMaybe(name);
    }
    if (existing !== legacyText) await host.fsWrite(name, legacyText);
    await host.fsRemove(LEGACY_SETTINGS_FILE);
  };

  XShellStore.prototype.archiveCorruptFile = async function (rel, text) {
    var name = String(rel).replace(/\.json$/i, "") + ".corrupt-" + Date.now() + ".json";
    await global.XMarkHost.fsWrite(name, text);
    return name;
  };

  /**
   * 读取/初始化 config.json + secrets.json。
   * - config.json 缺失：用旧 settings.json（若有）和 XUI 旧 localStorage 主题创建；
   * - 已有 config 缺 theme / app：补齐但不丢未知字段；
   * - config.app 里意外出现敏感字段：搬进 secrets.json 并从 config 移除；
   * - 旧 settings.json 处理完归档并移除，避免出现两份来源。
   */
  XShellStore.prototype.loadConfigState = async function () {
    var configText = await this.readTextMaybe(CONFIG_FILE);
    var config = null;
    var configCorrupt = false;
    if (configText != null) {
      config = safeJsonParse(configText, null);
      if (!isPlainObject(config)) {
        configCorrupt = true;
        config = null;
        // 先保留损坏原文件（写不进去就中止，不能静默覆盖用户数据）；再尝试上一份 .bak。
        await this.archiveCorruptFile(CONFIG_FILE, configText);
        var backupText = await this.readTextMaybe(CONFIG_BAK_FILE);
        if (backupText != null) {
          var backup = safeJsonParse(backupText, null);
          if (isPlainObject(backup)) config = backup;
        }
      }
    }
    var legacyText = await this.readTextMaybe(LEGACY_SETTINGS_FILE);
    var legacy = null;
    if (legacyText != null) {
      legacy = safeJsonParse(legacyText, null);
      if (!isPlainObject(legacy)) legacy = null;
    }
    var secretsText = await this.readTextMaybe(SECRETS_FILE);
    var secretsCorrupt = false;
    var secrets = null;
    if (secretsText != null) {
      secrets = safeJsonParse(secretsText, null);
      if (!isPlainObject(secrets)) {
        secretsCorrupt = true;
        secrets = {};
        // 归档失败时不往下走：宁可让启动失败，也不能用空对象覆盖掉可能还能恢复的文件。
        await this.archiveCorruptFile(SECRETS_FILE, secretsText);
      } else {
        secrets = cloneJson(secrets);
      }
    }
    if (!isPlainObject(secrets)) secrets = {};

    var writeConfig = configCorrupt;
    var writeSecrets = secretsCorrupt;
    var archiveLegacyText = null;

    if (!config) {
      config = {
        schemaVersion: CONFIG_SCHEMA_VERSION,
        theme: normalizeTheme(readLegacyThemePrefs()),
        plugins: {},
        app: {}
      };
      writeConfig = true;
    } else {
      config = cloneJson(config);
      if (config.schemaVersion !== CONFIG_SCHEMA_VERSION) {
        config.schemaVersion = CONFIG_SCHEMA_VERSION;
        writeConfig = true;
      }
      if (!isPlainObject(config.theme)) {
        config.theme = normalizeTheme(readLegacyThemePrefs());
        writeConfig = true;
      } else {
        var mergedTheme = mergeThemeWithDefaults(config.theme);
        if (JSON.stringify(mergedTheme) !== JSON.stringify(config.theme)) {
          config.theme = mergedTheme;
          writeConfig = true;
        }
      }
      if (!isPlainObject(config.app)) {
        config.app = {};
        writeConfig = true;
      }
    }

    if (legacyText != null) {
      if (legacy) {
        var parts = legacySettingsParts(legacy);
        var beforeApp = JSON.stringify(config.app);
        var beforeSecrets = JSON.stringify(secrets);
        config.app = mergeLegacyApp(config.app, parts.app);
        secrets = mergeSecretsFillMissing(secrets, parts.secret);
        // 即使 config.json 已存在，旧文件里的缺项（尤其本地密钥）也要补进新文件；
        // 两个合并函数都只补缺口，不覆盖 config/secrets 已有的值。
        if (JSON.stringify(config.app) !== beforeApp) writeConfig = true;
        if (JSON.stringify(secrets) !== beforeSecrets) writeSecrets = true;
      }
      // 无论这次是否合并（包括旧文件已损坏），都不该继续留在固定读取路径附近；归档后移除。
      archiveLegacyText = legacyText;
    }

    // 防御：config 中不应有敏感值（可能是旧版本或手改写入）。搬到 secrets 并从 config 删除。
    if (isPlainObject(config.app) && isPlainObject(config.app.remote)) {
      var remoteSplit = splitRemoteFields(config.app.remote);
      if (Object.keys(remoteSplit.secret).length) {
        config.app.remote = remoteSplit.plain;
        var beforeSecrets = JSON.stringify(secrets);
        secrets = mergeSecretsFillMissing(secrets, remoteSplit.secret);
        if (hasAnySecret(remoteSplit.secret) && JSON.stringify(secrets) !== beforeSecrets) writeSecrets = true;
        writeConfig = true;
      }
    }

    // 端到端加密口令迁到壳密钥管理：先从 secrets.json 搬走，页面只保留 shell 标记。
    // 只在桥支持且用户选择「保存到本机」时迁移；失败就原样留在 secrets.json，不丢口令。
    if (shellCredentialReady() &&
        isPlainObject(config.app) &&
        isPlainObject(secrets.enc) &&
        typeof secrets.enc.passphrase === "string" &&
        secrets.enc.passphrase.length > 0) {
      if (!isPlainObject(config.app.remote)) config.app.remote = {};
      var canRemember = config.app.remote.remember !== false;
      if (canRemember) {
        try {
          await global.XMarkHost.credentialSave(
            ENC_CREDENTIAL_ID,
            { passphrase: secrets.enc.passphrase },
            "墨匣加密口令"
          );
          delete secrets.enc.passphrase;
          if (!Object.keys(secrets.enc).length) delete secrets.enc;
          if (!isPlainObject(config.app.remote.enc)) config.app.remote.enc = {};
          config.app.remote.enc.shell = true;
          writeConfig = true;
          writeSecrets = true;
        } catch (err) {
          global.console.warn("[store] 加密口令迁入壳密钥失败，保留 secrets.json：", err);
        }
      }
    }

    // WebDAV / COS 远端密钥迁到壳密钥管理：壳代发请求，页面只保留 shell 标记。
    // 需要 net.fetch 权限 + credential.request 能力；任一缺失就整体保持旧路径。
    if (shellRequestReady() &&
        isPlainObject(config.app) &&
        isPlainObject(config.app.remote) &&
        config.app.remote.remember !== false) {
      var webdav = config.app.remote.webdav;
      if (isPlainObject(secrets.webdav) &&
          typeof secrets.webdav.pass === "string" &&
          secrets.webdav.pass.length > 0 &&
          isPlainObject(webdav) &&
          str(webdav.user)) {
        try {
          await global.XMarkHost.credentialSave(
            WEBDAV_CREDENTIAL_ID,
            { pass: secrets.webdav.pass },
            "墨匣 WebDAV 密钥",
            "webdav"
          );
          delete secrets.webdav.pass;
          if (!Object.keys(secrets.webdav).length) delete secrets.webdav;
          webdav.shell = true;
          writeConfig = true;
          writeSecrets = true;
        } catch (err) {
          global.console.warn("[store] WebDAV 密钥迁入壳密钥失败，保留 secrets.json：", err);
        }
      }
      var cos = config.app.remote.cos;
      if (isPlainObject(secrets.cos) &&
          typeof secrets.cos.secretId === "string" &&
          secrets.cos.secretId.length > 0 &&
          typeof secrets.cos.secretKey === "string" &&
          secrets.cos.secretKey.length > 0) {
        if (!isPlainObject(cos)) {
          cos = {};
          config.app.remote.cos = cos;
        }
        try {
          await global.XMarkHost.credentialSave(
            COS_CREDENTIAL_ID,
            { secretId: secrets.cos.secretId, secretKey: secrets.cos.secretKey },
            "墨匣 COS 密钥",
            "cos"
          );
          delete secrets.cos.secretId;
          delete secrets.cos.secretKey;
          if (!Object.keys(secrets.cos).length) delete secrets.cos;
          cos.shell = true;
          writeConfig = true;
          writeSecrets = true;
        } catch (err) {
          global.console.warn("[store] COS 密钥迁入壳密钥失败，保留 secrets.json：", err);
        }
      }
    }

    if (secrets.schemaVersion == null) secrets.schemaVersion = CONFIG_SCHEMA_VERSION;

    if (writeConfig || writeSecrets) {
      await this.commitConfig(config, secrets, { config: writeConfig, secrets: writeSecrets });
    }
    if (archiveLegacyText != null) {
      try {
        await this.archiveLegacySettings(archiveLegacyText);
      } catch (err) {
        global.console.warn("[store] 旧 settings.json 归档失败，暂保留原文件：", err);
      }
    }

    this.config = config;
    this.secrets = secrets;
    this.theme = normalizeTheme(config.theme);
    return { config: config, secrets: secrets };
  };

  XShellStore.prototype.enqueueConfigWrite = function (fn) {
    var self = this;
    var run = (self._configQueue || Promise.resolve()).then(fn, fn);
    self._configQueue = run.then(function () {}, function () {});
    return run;
  };

  XShellStore.prototype.saveSettingsLocked = async function (settings) {
    var config = await this.readJson(CONFIG_FILE, null);
    if (!isPlainObject(config)) {
      config = isPlainObject(this.config) ? cloneJson(this.config) : {
        schemaVersion: CONFIG_SCHEMA_VERSION,
        theme: normalizeTheme(this.theme || readLegacyThemePrefs()),
        plugins: {},
        app: {}
      };
    } else {
      config = cloneJson(config);
    }
    if (config.schemaVersion == null) config.schemaVersion = CONFIG_SCHEMA_VERSION;
    if (!isPlainObject(config.theme)) config.theme = normalizeTheme(this.theme || readLegacyThemePrefs());
    if (!isPlainObject(config.app)) config.app = {};

    var existingSecrets = await this.readJson(SECRETS_FILE, null);
    var secretsExisted = isPlainObject(existingSecrets);
    var secrets = secretsExisted ? cloneJson(existingSecrets) : {};
    var app = config.app;

    // 先清掉可能残留在 config.app.remote 里的敏感字段，保证它们只走 secrets。
    var existingPlainRemote = {};
    if (isPlainObject(app.remote)) {
      var existingSplit = splitRemoteFields(app.remote);
      existingPlainRemote = existingSplit.plain;
      secrets = mergeSecretsFillMissing(secrets, existingSplit.secret);
    }

    if (isPlainObject(settings.editor)) app.editor = cloneJson(settings.editor);
    if (isPlainObject(settings.ui)) app.ui = cloneJson(settings.ui);
    if (isPlainObject(settings.remote)) {
      var nextSplit = splitRemoteFields(settings.remote);
      app.remote = mergeRemoteFields(existingPlainRemote, nextSplit.plain);
      // 设置里的敏感值覆盖旧 secrets（空字符串也算显式清空）。
      secrets = mergeSecretGroups(secrets, nextSplit.secret);
    }
    // 刚输入的密钥也可能在这里迁入壳（已有壳状态则 patch 单字段）。
    await migratePageCredentials(config, secrets);
    // 其它 app 字段原样保留（未知的新版本字段不能因一次保存丢失）。
    if (secrets.schemaVersion == null) secrets.schemaVersion = CONFIG_SCHEMA_VERSION;

    var writeSecrets = secretsExisted
      ? JSON.stringify(secrets) !== JSON.stringify(existingSecrets)
      : hasAnySecret(secrets);
    await this.commitConfig(config, secrets, { config: true, secrets: writeSecrets });
    this.config = config;
    this.secrets = secrets;
    return { config: config, secrets: secrets };
  };

  XShellStore.prototype.saveThemeLocked = async function (theme) {
    var config = await this.readJson(CONFIG_FILE, null);
    if (!isPlainObject(config)) {
      config = isPlainObject(this.config) ? cloneJson(this.config) : {
        schemaVersion: CONFIG_SCHEMA_VERSION,
        theme: normalizeTheme(readLegacyThemePrefs()),
        plugins: {},
        app: {}
      };
    } else {
      config = cloneJson(config);
    }
    if (config.schemaVersion == null) config.schemaVersion = CONFIG_SCHEMA_VERSION;
    if (!isPlainObject(config.theme)) config.theme = {};
    if (!isPlainObject(config.app)) config.app = {};

    var existingTheme = cloneJson(config.theme);
    var nextTheme = mergeThemeWithDefaults(theme);
    Object.keys(nextTheme).forEach(function (key) { existingTheme[key] = nextTheme[key]; });
    config.theme = existingTheme;

    await this.commitConfig(config, this.secrets || {}, { config: true, secrets: false });
    this.config = config;
    this.theme = normalizeTheme(config.theme);
    return cloneJson(this.theme);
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
    var state = await this.loadConfigState();
    return normalizeSettings(settingsRawFromConfig(state.config, state.secrets));
  };

  XShellStore.prototype.saveSettings = function (settings) {
    var self = this;
    return this.enqueueConfigWrite(function () {
      return self.saveSettingsLocked(settings);
    }).then(function (state) {
      return normalizeSettings(settingsRawFromConfig(state.config, state.secrets));
    });
  };

  XShellStore.prototype.saveTheme = function (theme) {
    var self = this;
    return this.enqueueConfigWrite(function () {
      return self.saveThemeLocked(theme);
    });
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
    /** XShell 模式下 config.json 的 theme（已归一化）；浏览器模式为 null，主题仍由 XUI 存 localStorage。 */
    get theme() { return backend && backend.theme ? cloneJson(backend.theme) : null; },
    get backend() { return backend; },

    init: init,
    uid: uid,
    normalizeSettings: normalizeSettings,
    normalizeTheme: normalizeTheme,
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
      var saved = await backend.saveSettings(settings);
      if (saved && typeof saved === "object" && saved.remote) {
        settings = normalizeSettings(saved);
      }
      return settings;
    },

    /** 把 XUI 的当前主题写回 config.json（仅 XShell 模式；浏览器模式仍由 XUI 写 localStorage）。 */
    saveTheme: function (theme) {
      if (backend && typeof backend.saveTheme === "function") return backend.saveTheme(theme);
      return Promise.resolve(null);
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

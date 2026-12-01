/* ==========================================================================
 * XUI Internationalization (i18n) Runtime
 *
 * - Built-in zh-CN & en-US base dictionaries (zero fetch required under file://)
 * - Extensible via XUI.i18n.register(locale, dict)
 * - Declarative DOM binding: data-i18n, data-i18n-placeholder, data-i18n-title, data-i18n-tooltip
 * - RTL aware (<html dir="rtl"> for ar/he/fa/ur)
 * - Desktop formatters: formatBytes, formatDuration, formatTimecode, formatNumber
 * - Cross-window sync via BroadcastChannel("xui-sync")
 * ========================================================================== */
(function (root) {
  "use strict";

  var XUI = (root.XUI = root.XUI || {});

  var STORAGE_KEY = "xui.locale.v1";
  var CHANNEL_NAME = "xui-sync";
  var RTL_PREFIXES = ["ar", "he", "fa", "ur"];

  var dicts = {
    "zh-CN": {
      "xui.theme.dark": "暗色",
      "xui.theme.light": "白天",
      "xui.theme.system": "跟随系统",
      "xui.skin.amber": "琥珀",
      "xui.skin.jade": "翡翠",
      "xui.skin.azure": "蔚蓝",
      "xui.skin.violet": "星紫",
      "xui.skin.crimson": "绯红",
      "xui.skin.slate": "玄岩",
      "xui.skin.custom": "自定义",
      "xui.density.compact": "紧凑",
      "xui.density.default": "标准",
      "xui.density.comfortable": "舒展",
      "xui.motion.full": "完整动效",
      "xui.motion.subtle": "轻柔",
      "xui.motion.reduced": "减弱",
      "xui.action.confirm": "确认",
      "xui.action.cancel": "取消",
      "xui.action.close": "关闭",
      "xui.action.save": "保存",
      "xui.action.delete": "删除",
      "xui.action.rename": "重命名",
      "xui.action.copy": "复制",
      "xui.action.search": "搜索",
      "xui.action.undo": "撤销",
      "xui.action.export": "导出",
      "xui.action.upload": "上传",
      "xui.cmdk.placeholder": "输入命令或搜索界面、皮肤、模式…",
      "xui.cmdk.empty": "没有匹配的命令",
      "xui.cmdk.hint": "↑↓ 选择 · Enter 执行 · Esc 关闭",
      "xui.build.new": "发现新版本 {id}，正在刷新…"
    },
    "en-US": {
      "xui.theme.dark": "Dark",
      "xui.theme.light": "Light",
      "xui.theme.system": "System",
      "xui.skin.amber": "Amber",
      "xui.skin.jade": "Jade",
      "xui.skin.azure": "Azure",
      "xui.skin.violet": "Violet",
      "xui.skin.crimson": "Crimson",
      "xui.skin.slate": "Slate",
      "xui.skin.custom": "Custom",
      "xui.density.compact": "Compact",
      "xui.density.default": "Default",
      "xui.density.comfortable": "Comfortable",
      "xui.motion.full": "Full Motion",
      "xui.motion.subtle": "Subtle",
      "xui.motion.reduced": "Reduced",
      "xui.action.confirm": "Confirm",
      "xui.action.cancel": "Cancel",
      "xui.action.close": "Close",
      "xui.action.save": "Save",
      "xui.action.delete": "Delete",
      "xui.action.rename": "Rename",
      "xui.action.copy": "Copy",
      "xui.action.search": "Search",
      "xui.action.undo": "Undo",
      "xui.action.export": "Export",
      "xui.action.upload": "Upload",
      "xui.cmdk.placeholder": "Type a command or search views, skins, themes...",
      "xui.cmdk.empty": "No matching commands",
      "xui.cmdk.hint": "↑↓ Navigate · Enter Run · Esc Close",
      "xui.build.new": "New build {id} — reloading…"
    }
  };

  var currentLocale = "zh-CN";
  var fallbackLocale = "en-US";
  var listeners = [];
  var channel = null;
  var initialized = false;

  function normalizeLocale(code) {
    if (!code || typeof code !== "string") return null;
    if (dicts[code]) return code;
    var low = code.toLowerCase();
    if (low.indexOf("zh") === 0) return "zh-CN";
    if (low.indexOf("en") === 0) return "en-US";
    return code;
  }

  function isRtl(locale) {
    var base = String(locale || "").toLowerCase().split("-")[0];
    return RTL_PREFIXES.indexOf(base) >= 0;
  }

  function register(locale, entries) {
    if (!locale || !entries || typeof entries !== "object") return;
    if (!dicts[locale]) dicts[locale] = {};
    Object.keys(entries).forEach(function (k) {
      dicts[locale][k] = entries[k];
    });
  }

  function t(key, params) {
    var table = dicts[currentLocale] || {};
    var fb = dicts[fallbackLocale] || {};
    var tpl = table[key] != null ? table[key] : (fb[key] != null ? fb[key] : key);
    if (!params) return String(tpl);
    return String(tpl).replace(/\{(\w+)\}/g, function (_, name) {
      return params[name] != null ? String(params[name]) : "{" + name + "}";
    });
  }

  function applyDOM(scope) {
    var container = scope || document;
    container.querySelectorAll("[data-i18n]").forEach(function (el) {
      el.textContent = t(el.getAttribute("data-i18n"));
    });
    container.querySelectorAll("[data-i18n-placeholder]").forEach(function (el) {
      el.setAttribute("placeholder", t(el.getAttribute("data-i18n-placeholder")));
    });
    container.querySelectorAll("[data-i18n-title]").forEach(function (el) {
      el.setAttribute("title", t(el.getAttribute("data-i18n-title")));
    });
    container.querySelectorAll("[data-i18n-tooltip]").forEach(function (el) {
      el.setAttribute("data-tooltip", t(el.getAttribute("data-i18n-tooltip")));
    });
    container.querySelectorAll("[data-i18n-aria]").forEach(function (el) {
      el.setAttribute("aria-label", t(el.getAttribute("data-i18n-aria")));
    });
  }

  function syncHtmlAttrs() {
    var html = document.documentElement;
    html.setAttribute("lang", currentLocale);
    html.setAttribute("dir", isRtl(currentLocale) ? "rtl" : "ltr");
  }

  function emit(broadcast) {
    listeners.forEach(function (fn) {
      try { fn(currentLocale); } catch (e) { /* isolate */ }
    });
    if (broadcast && channel) {
      try { channel.postMessage({ type: "xui-locale", locale: currentLocale }); } catch (e) { /* ignore */ }
    }
  }

  function setLocale(locale, opts) {
    var norm = normalizeLocale(locale);
    if (!norm) return;
    var o = opts || {};
    currentLocale = norm;
    syncHtmlAttrs();
    applyDOM(document);
    if (o.persist !== false) {
      try { window.localStorage.setItem(STORAGE_KEY, currentLocale); } catch (e) { /* ignore */ }
    }
    emit(o.broadcast !== false);
  }

  function toggleLocale() {
    setLocale(currentLocale === "zh-CN" ? "en-US" : "zh-CN");
    return currentLocale;
  }

  function getLocale() {
    return currentLocale;
  }

  function getLocales() {
    return Object.keys(dicts);
  }

  function onChange(fn) {
    if (typeof fn === "function") listeners.push(fn);
    return function unsubscribe() {
      var idx = listeners.indexOf(fn);
      if (idx >= 0) listeners.splice(idx, 1);
    };
  }

  /* ---------- Locale-Aware Formatters ---------- */
  function formatBytes(bytes) {
    if (!bytes || bytes < 0) return "0 B";
    var units = ["B", "KB", "MB", "GB", "TB"];
    var idx = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
    var val = bytes / Math.pow(1024, idx);
    return (idx === 0 ? val : val.toFixed(val >= 100 ? 0 : 1)) + " " + units[idx];
  }

  function formatDuration(ms) {
    if (!ms || ms < 0) return "0:00";
    var total = Math.floor(ms / 1000);
    var h = Math.floor(total / 3600);
    var m = Math.floor((total % 3600) / 60);
    var s = total % 60;
    var pad = function (n) { return n < 10 ? "0" + n : String(n); };
    return h > 0 ? h + ":" + pad(m) + ":" + pad(s) : m + ":" + pad(s);
  }

  function formatTimecode(seconds, fps) {
    var rate = fps || 30;
    var totalFrames = Math.max(0, Math.floor((seconds || 0) * rate));
    var f = totalFrames % rate;
    var totalSec = Math.floor(totalFrames / rate);
    var s = totalSec % 60;
    var m = Math.floor(totalSec / 60) % 60;
    var h = Math.floor(totalSec / 3600);
    var pad = function (n) { return n < 10 ? "0" + n : String(n); };
    return pad(h) + ":" + pad(m) + ":" + pad(s) + ":" + pad(f);
  }

  function formatNumber(n) {
    try {
      return new Intl.NumberFormat(currentLocale).format(n);
    } catch (e) {
      return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
    }
  }

  function init(opts) {
    var o = opts || {};
    if (o.fallback) fallbackLocale = o.fallback;
    var resolved = o.defaultLocale || null;

    try {
      var saved = window.localStorage.getItem(STORAGE_KEY);
      if (saved) resolved = saved;
    } catch (e) { /* ignore */ }

    try {
      var qLang = new URLSearchParams(window.location.search).get("lang");
      if (qLang) resolved = qLang;
    } catch (e) { /* ignore */ }

    if (!resolved && typeof navigator !== "undefined" && navigator.language) {
      resolved = navigator.language;
    }

    currentLocale = normalizeLocale(resolved) || "zh-CN";
    syncHtmlAttrs();
    applyDOM(document);

    if (!initialized) {
      initialized = true;
      if (typeof BroadcastChannel !== "undefined") {
        try {
          channel = new BroadcastChannel(CHANNEL_NAME);
          channel.onmessage = function (ev) {
            if (!ev.data || ev.data.type !== "xui-locale" || !ev.data.locale) return;
            if (ev.data.locale !== currentLocale) {
              setLocale(ev.data.locale, { persist: false, broadcast: false });
            }
          };
        } catch (e) { /* ignore */ }
      }
    }

    return currentLocale;
  }

  XUI.i18n = {
    init: init,
    register: register,
    t: t,
    applyDOM: applyDOM,
    setLocale: setLocale,
    toggleLocale: toggleLocale,
    getLocale: getLocale,
    getLocales: getLocales,
    onChange: onChange,
    formatBytes: formatBytes,
    formatDuration: formatDuration,
    formatTimecode: formatTimecode,
    formatNumber: formatNumber
  };
})(typeof window !== "undefined" ? window : globalThis);

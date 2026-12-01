/* ==========================================================================
 * XUI Theme, Skin, Density & Motion Engine
 *
 * Features:
 *   - Modes: "dark" | "light" | "system" (tracks OS prefers-color-scheme)
 *   - Skins: "amber" | "jade" | "azure" | "violet" | "crimson" | "slate" | "custom"
 *   - Custom Accent Generator: derives hover/active/soft/ring + WCAG-safe text-on-accent
 *   - Density: "compact" | "default" | "comfortable"
 *   - Motion: "full" | "subtle" | "reduced"
 *   - Multi-window Sync via BroadcastChannel + localStorage + URL query params
 *   - Zero external dependencies; safe under file:// and WebView2/Tauri.
 * ========================================================================== */
(function (root) {
  "use strict";

  var XUI = (root.XUI = root.XUI || {});

  var STORAGE_KEY = "xui.prefs.v1";
  var CHANNEL_NAME = "xui-sync";
  var CUSTOM_STYLE_ID = "xui-custom-accent-vars";

  var SKINS = [
    { id: "amber",   dark: "#FF7A45", light: "#C84A17" },
    { id: "jade",    dark: "#2FB98A", light: "#13825D" },
    { id: "azure",   dark: "#3E8EF7", light: "#1E6CE0" },
    { id: "violet",  dark: "#9B6BFF", light: "#6E3EE0" },
    { id: "crimson", dark: "#F2555A", light: "#D13038" },
    { id: "slate",   dark: "#9AA3B5", light: "#3A4250" }
  ];

  var VALID_MODES = ["dark", "light", "system"];
  var VALID_DENSITIES = ["compact", "default", "comfortable"];
  var VALID_MOTIONS = ["full", "subtle", "reduced"];

  /* ---------- Color Science Utilities (Hex / RGB / HSL / WCAG Contrast) ---------- */
  function normalizeHex(hex) {
    if (typeof hex !== "string") return null;
    var s = hex.trim().replace(/^#/, "");
    if (s.length === 3) {
      s = s[0] + s[0] + s[1] + s[1] + s[2] + s[2];
    }
    if (!/^[0-9a-fA-F]{6}$/.test(s)) return null;
    return "#" + s.toUpperCase();
  }

  function hexToRgb(hex) {
    var h = normalizeHex(hex);
    if (!h) return null;
    return {
      r: parseInt(h.slice(1, 3), 16),
      g: parseInt(h.slice(3, 5), 16),
      b: parseInt(h.slice(5, 7), 16)
    };
  }

  function rgbToHex(r, g, b) {
    var clamp = function (v) { return Math.max(0, Math.min(255, Math.round(v))); };
    var to2 = function (v) { var s = clamp(v).toString(16); return s.length === 1 ? "0" + s : s; };
    return ("#" + to2(r) + to2(g) + to2(b)).toUpperCase();
  }

  function rgbToHsl(r, g, b) {
    r /= 255; g /= 255; b /= 255;
    var max = Math.max(r, g, b), min = Math.min(r, g, b);
    var h = 0, s = 0, l = (max + min) / 2;
    if (max !== min) {
      var d = max - min;
      s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
      if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
      else if (max === g) h = (b - r) / d + 2;
      else h = (r - g) / d + 4;
      h /= 6;
    }
    return { h: h * 360, s: s * 100, l: l * 100 };
  }

  function hslToRgb(h, s, l) {
    h = ((h % 360) + 360) % 360 / 360;
    s = Math.max(0, Math.min(100, s)) / 100;
    l = Math.max(0, Math.min(100, l)) / 100;
    var r, g, b;
    if (s === 0) {
      r = g = b = l;
    } else {
      var hue2rgb = function (p, q, t) {
        if (t < 0) t += 1;
        if (t > 1) t -= 1;
        if (t < 1 / 6) return p + (q - p) * 6 * t;
        if (t < 1 / 2) return q;
        if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
        return p;
      };
      var q = l < 0.5 ? l * (1 + s) : l + s - l * s;
      var p = 2 * l - q;
      r = hue2rgb(p, q, h + 1 / 3);
      g = hue2rgb(p, q, h);
      b = hue2rgb(p, q, h - 1 / 3);
    }
    return { r: Math.round(r * 255), g: Math.round(g * 255), b: Math.round(b * 255) };
  }

  function relativeLuminance(rgb) {
    var lin = function (c) {
      var v = c / 255;
      return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * lin(rgb.r) + 0.7152 * lin(rgb.g) + 0.0722 * lin(rgb.b);
  }

  function contrastRatio(hexA, hexB) {
    var a = hexToRgb(hexA), b = hexToRgb(hexB);
    if (!a || !b) return 1;
    var l1 = relativeLuminance(a), l2 = relativeLuminance(b);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  }

  /**
   * Derive a full accessible accent ramp from any user-picked Hex color.
   * Automatically adjusts hover/active direction for dark vs light surfaces
   * and picks WCAG-optimal foreground text (#0B0C0E vs #FFFFFF).
   */
  function deriveAccentPalette(hex, isLight) {
    var base = normalizeHex(hex) || "#FF7A45";
    var rgb = hexToRgb(base);
    var hsl = rgbToHsl(rgb.r, rgb.g, rgb.b);

    // Gently keep lightness in an ergonomic band for the target theme
    var accentL = isLight ? Math.min(hsl.l, 52) : Math.max(hsl.l, 48);
    var accentRgb = hslToRgb(hsl.h, hsl.s, accentL);
    var accentHex = rgbToHex(accentRgb.r, accentRgb.g, accentRgb.b);

    var hoverL = isLight ? Math.max(accentL - 7, 16) : Math.min(accentL + 7, 84);
    var activeL = isLight ? Math.max(accentL - 14, 12) : Math.max(accentL - 7, 22);
    var hoverRgb = hslToRgb(hsl.h, hsl.s, hoverL);
    var activeRgb = hslToRgb(hsl.h, hsl.s, activeL);

    var cDark = contrastRatio(accentHex, "#0B0C0E");
    var cWhite = contrastRatio(accentHex, "#FFFFFF");
    var onAccent = cDark >= cWhite ? "#0B0C0E" : "#FFFFFF";

    var softAlpha = isLight ? 0.12 : 0.14;
    var ringAlpha = isLight ? 0.34 : 0.38;
    var selAlpha = isLight ? 0.18 : 0.24;

    return {
      accent: accentHex,
      hover: rgbToHex(hoverRgb.r, hoverRgb.g, hoverRgb.b),
      active: rgbToHex(activeRgb.r, activeRgb.g, activeRgb.b),
      soft: "rgba(" + accentRgb.r + ", " + accentRgb.g + ", " + accentRgb.b + ", " + softAlpha + ")",
      ring: "rgba(" + accentRgb.r + ", " + accentRgb.g + ", " + accentRgb.b + ", " + ringAlpha + ")",
      selection: "rgba(" + accentRgb.r + ", " + accentRgb.g + ", " + accentRgb.b + ", " + selAlpha + ")",
      onAccent: onAccent,
      contrast: Math.max(cDark, cWhite)
    };
  }

  /* ---------- Runtime State ---------- */
  var state = {
    mode: "dark",          // dark | light | system
    resolvedTheme: "dark", // dark | light
    skin: "amber",         // amber | jade | azure | violet | crimson | slate | custom
    customAccent: "#FF7A45",
    density: "default",    // compact | default | comfortable
    motion: "full",        // full | subtle | reduced
    // 用户是否显式选过动效档位。没选过时 data-motion 不落到 DOM 上，
    // 让系统 prefers-reduced-motion 兜底；显式选了 full 就必须盖过系统设置。
    motionExplicit: false
  };

  var listeners = [];
  var channel = null;
  var mediaQuery = null;
  var transitionTimer = null;
  var initialized = false;

  function resolveSystemTheme() {
    if (typeof window !== "undefined" && window.matchMedia) {
      return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
    }
    return "dark";
  }

  function loadPersisted() {
    try {
      var raw = window.localStorage.getItem(STORAGE_KEY);
      if (raw) {
        var saved = JSON.parse(raw);
        if (VALID_MODES.indexOf(saved.mode) >= 0) state.mode = saved.mode;
        if (saved.skin) state.skin = saved.skin;
        if (normalizeHex(saved.customAccent)) state.customAccent = normalizeHex(saved.customAccent);
        if (VALID_DENSITIES.indexOf(saved.density) >= 0) state.density = saved.density;
        if (VALID_MOTIONS.indexOf(saved.motion) >= 0) {
          state.motion = saved.motion;
          state.motionExplicit = true;
        }
      }
    } catch (e) { /* storage disabled */ }

    // URL query overrides take precedence for multi-window / preview deep links
    try {
      var params = new URLSearchParams(window.location.search);
      var qTheme = params.get("theme");
      var qSkin = params.get("skin");
      var qAccent = params.get("accent");
      var qDensity = params.get("density");
      var qMotion = params.get("motion");
      var qWin = params.get("window");

      if (VALID_MODES.indexOf(qTheme) >= 0) state.mode = qTheme;
      if (qSkin) state.skin = qSkin;
      if (normalizeHex(qAccent)) {
        state.customAccent = normalizeHex(qAccent);
        state.skin = "custom";
      }
      if (VALID_DENSITIES.indexOf(qDensity) >= 0) state.density = qDensity;
      if (VALID_MOTIONS.indexOf(qMotion) >= 0) {
        state.motion = qMotion;
        state.motionExplicit = true;
      }
      if (qWin === "bare") document.documentElement.setAttribute("data-window", "bare");
    } catch (e) { /* ignore */ }
  }

  function savePersisted() {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify({
        mode: state.mode,
        skin: state.skin,
        customAccent: state.customAccent,
        density: state.density,
        motion: state.motion
      }));
    } catch (e) { /* ignore */ }
  }

  function syncCustomAccentStyle() {
    var existing = document.getElementById(CUSTOM_STYLE_ID);
    if (state.skin !== "custom") {
      if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
      return;
    }
    var pal = deriveAccentPalette(state.customAccent, state.resolvedTheme === "light");
    var css =
      ':root[data-skin="custom"] {' +
      " --accent: " + pal.accent + ";" +
      " --accent-hover: " + pal.hover + ";" +
      " --accent-active: " + pal.active + ";" +
      " --accent-soft: " + pal.soft + ";" +
      " --accent-ring: " + pal.ring + ";" +
      " --surface-selection: " + pal.selection + ";" +
      " --text-on-accent: " + pal.onAccent + ";" +
      " }";
    if (!existing) {
      existing = document.createElement("style");
      existing.id = CUSTOM_STYLE_ID;
      document.head.appendChild(existing);
    }
    existing.textContent = css;
  }

  function syncMetaThemeColor() {
    var meta = document.querySelector('meta[name="theme-color"]');
    if (!meta) return;
    meta.setAttribute("content", state.resolvedTheme === "light" ? "#F2F4F7" : "#0B0C0E");
  }

  function applyDOM(animate) {
    var el = document.documentElement;
    state.resolvedTheme = state.mode === "system" ? resolveSystemTheme() : state.mode;

    if (animate && state.motion !== "reduced") {
      el.classList.add("xui-theme-transition");
      clearTimeout(transitionTimer);
      transitionTimer = setTimeout(function () {
        el.classList.remove("xui-theme-transition");
      }, 220);
    }

    el.setAttribute("data-theme", state.resolvedTheme);

    if (state.skin === "amber") el.removeAttribute("data-skin");
    else el.setAttribute("data-skin", state.skin);

    if (state.density === "default") el.removeAttribute("data-density");
    else el.setAttribute("data-density", state.density);

    // Default (non-explicit) "full" resolves against the OS preference so the UI
    // reflects reality: users with prefers-reduced-motion see "reduced" active and
    // get no animations; everyone else gets full motion. An explicit user choice
    // (setMotion / ?motion= / persisted) always wins and writes data-motion directly.
    if (!state.motionExplicit && state.motion === "full" && typeof window !== "undefined" && window.matchMedia) {
      if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
        state.motion = "reduced";
      }
    }
    el.setAttribute("data-motion", state.motion);

    syncCustomAccentStyle();
    syncMetaThemeColor();
  }

  function emit(broadcast) {
    var snapshot = getState();
    listeners.forEach(function (fn) {
      try { fn(snapshot); } catch (e) { /* isolate listener */ }
    });
    if (broadcast && channel) {
      try { channel.postMessage({ type: "xui-theme", payload: snapshot }); } catch (e) { /* ignore */ }
    }
  }

  function getState() {
    var activeHex = state.customAccent;
    if (state.skin !== "custom") {
      var found = SKINS.find(function (s) { return s.id === state.skin; }) || SKINS[0];
      activeHex = state.resolvedTheme === "light" ? found.light : found.dark;
    } else {
      activeHex = deriveAccentPalette(state.customAccent, state.resolvedTheme === "light").accent;
    }
    return {
      mode: state.mode,
      resolvedTheme: state.resolvedTheme,
      skin: state.skin,
      customAccent: state.customAccent,
      activeAccent: activeHex,
      density: state.density,
      motion: state.motion
    };
  }

  function setMode(mode, opts) {
    if (VALID_MODES.indexOf(mode) < 0) return;
    var o = opts || {};
    state.mode = mode;
    applyDOM(o.animate !== false);
    if (o.persist !== false) savePersisted();
    emit(o.broadcast !== false);
  }

  function toggleMode() {
    setMode(state.resolvedTheme === "dark" ? "light" : "dark");
  }

  function setSkin(skinId, opts) {
    var valid = skinId === "custom" || SKINS.some(function (s) { return s.id === skinId; });
    if (!valid) return;
    var o = opts || {};
    state.skin = skinId;
    applyDOM(o.animate !== false);
    if (o.persist !== false) savePersisted();
    emit(o.broadcast !== false);
  }

  function cycleSkin() {
    var idx = SKINS.findIndex(function (s) { return s.id === state.skin; });
    var next = SKINS[(idx + 1) % SKINS.length];
    setSkin(next.id);
    return next.id;
  }

  function setCustomAccent(hex, opts) {
    var norm = normalizeHex(hex);
    if (!norm) return null;
    var o = opts || {};
    state.customAccent = norm;
    state.skin = "custom";
    applyDOM(false);
    if (o.persist !== false) savePersisted();
    emit(o.broadcast !== false);
    return deriveAccentPalette(norm, state.resolvedTheme === "light");
  }

  function setDensity(density, opts) {
    if (VALID_DENSITIES.indexOf(density) < 0) return;
    var o = opts || {};
    state.density = density;
    applyDOM(false);
    if (o.persist !== false) savePersisted();
    emit(o.broadcast !== false);
  }

  function setMotion(motion, opts) {
    if (VALID_MOTIONS.indexOf(motion) < 0) return;
    var o = opts || {};
    state.motion = motion;
    state.motionExplicit = true;
    applyDOM(false);
    if (o.persist !== false) savePersisted();
    emit(o.broadcast !== false);
  }

  function onChange(fn) {
    if (typeof fn === "function") listeners.push(fn);
    return function unsubscribe() {
      var idx = listeners.indexOf(fn);
      if (idx >= 0) listeners.splice(idx, 1);
    };
  }

  function init(defaults) {
    if (defaults && typeof defaults === "object") {
      if (VALID_MODES.indexOf(defaults.mode) >= 0) state.mode = defaults.mode;
      if (defaults.skin) state.skin = defaults.skin;
      if (VALID_DENSITIES.indexOf(defaults.density) >= 0) state.density = defaults.density;
      if (VALID_MOTIONS.indexOf(defaults.motion) >= 0) state.motion = defaults.motion;
    }

    loadPersisted();
    applyDOM(false);

    if (!initialized) {
      initialized = true;
      if (typeof window !== "undefined" && window.matchMedia) {
        mediaQuery = window.matchMedia("(prefers-color-scheme: light)");
        var onSystemChange = function () {
          if (state.mode === "system") {
            applyDOM(true);
            emit(false);
          }
        };
        if (mediaQuery.addEventListener) mediaQuery.addEventListener("change", onSystemChange);
        else if (mediaQuery.addListener) mediaQuery.addListener(onSystemChange);
      }

      if (typeof BroadcastChannel !== "undefined") {
        try {
          channel = new BroadcastChannel(CHANNEL_NAME);
          channel.onmessage = function (ev) {
            if (!ev.data || ev.data.type !== "xui-theme" || !ev.data.payload) return;
            var p = ev.data.payload;
            state.mode = p.mode || state.mode;
            state.skin = p.skin || state.skin;
            if (normalizeHex(p.customAccent)) state.customAccent = normalizeHex(p.customAccent);
            state.density = p.density || state.density;
            state.motion = p.motion || state.motion;
            applyDOM(true);
            emit(false);
          };
        } catch (e) { /* BroadcastChannel unavailable */ }
      }
    }

    emit(false);
    return getState();
  }

  XUI.theme = {
    SKINS: SKINS,
    init: init,
    getState: getState,
    setMode: setMode,
    toggleMode: toggleMode,
    setSkin: setSkin,
    cycleSkin: cycleSkin,
    setCustomAccent: setCustomAccent,
    setDensity: setDensity,
    setMotion: setMotion,
    onChange: onChange,
    deriveAccentPalette: deriveAccentPalette,
    contrastRatio: contrastRatio,
    normalizeHex: normalizeHex
  };
})(typeof window !== "undefined" ? window : globalThis);

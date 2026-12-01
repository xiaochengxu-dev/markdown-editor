/* PWA 装配（js/pwa.js）
 *
 * 四件事：
 *   1. 注册 Service Worker（断网可开、可写）；
 *   2. 安装到桌面（浏览器里才有；壳里安装入口是壳自己的应用面板）；
 *   3. 发布后自动换新：页面 <meta name="build-id"> vs /build.json，不一致就提示刷新；
 *   4. 离线状态提示。
 *
 * 导航策略以 sw.js 为准：network-first + 4s 超时回退缓存（保证发布后第一次导航就能拿到新壳），
 * 静态资源 stale-while-revalidate。页面这一层只负责「发现新 build-id 后尽快换掉旧页面」。
 */
(function (global) {
  "use strict";

  var DISMISS_KEY = "xnote:pwa-install-dismissed";
  var BUILD_POLL_MS = 60000;
  var RELOAD_GRACE_MS = 3000;
  var reloading = false;
  var countdownTimer = null;
  var countdownId = null;
  var banner = null;
  var installPrompt = null;

  var state = {
    swSupported: false,
    registered: false,
    standalone: false,
    canInstall: false,
    updateReady: false,
    online: global.navigator.onLine !== false,
    buildId: null
  };

  function isLocalhost() {
    var h = location.hostname;
    return h === "localhost" || h === "127.0.0.1" || h === "[::1]" || h === "::1";
  }

  function isSecure() {
    return location.protocol === "https:" || isLocalhost();
  }

  function inShell() {
    return !!(global.__XSHELL__ && typeof global.__XSHELL__.call === "function");
  }

  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  }

  function ensureBanner() {
    if (banner && document.body.contains(banner)) return banner;
    banner = document.getElementById("pwaBanner");
    if (!banner) {
      banner = el("div", "pwa-banner");
      banner.id = "pwaBanner";
      banner.setAttribute("role", "status");
      banner.setAttribute("aria-live", "polite");
      document.body.appendChild(banner);
    }
    banner.hidden = true;
    return banner;
  }

  function hideBanner() {
    if (banner) banner.hidden = true;
  }

  /** actions: [{ label, primary?, ghost?, onClick }]，最后一颗永远是「稍后」。 */
  function showBanner(message, actions) {
    var bar = ensureBanner();
    bar.textContent = "";
    bar.appendChild(el("span", "pwa-banner-msg", message));
    (actions || []).forEach(function (action) {
      var btn = el("button", "xui-btn is-sm" + (action.primary ? " is-primary" : action.ghost ? " is-ghost" : ""), action.label);
      btn.type = "button";
      btn.addEventListener("click", function () {
        hideBanner();
        if (typeof action.onClick === "function") action.onClick();
      });
      bar.appendChild(btn);
    });
    var later = el("button", "xui-btn is-sm is-ghost", "稍后");
    later.type = "button";
    later.addEventListener("click", hideBanner);
    bar.appendChild(later);
    bar.hidden = false;
  }

  function emit() {
    try {
      global.dispatchEvent(new CustomEvent("xnote:pwa", { detail: state }));
    } catch (e) { /* 忽略 */ }
  }

  /* ---------------- 安装 ---------------- */

  function promptInstall() {
    if (!installPrompt) return Promise.resolve("unavailable");
    return installPrompt.prompt().then(function () {
      return installPrompt ? installPrompt.userChoice : null;
    }).then(function (choice) {
      if (choice && choice.outcome === "dismissed") {
        try { global.localStorage.setItem(DISMISS_KEY, "1"); } catch (e) { /* 忽略 */ }
      }
      installPrompt = null;
      state.canInstall = false;
      emit();
      return choice ? choice.outcome : "unknown";
    }).catch(function () {
      installPrompt = null;
      state.canInstall = false;
      emit();
      return "error";
    });
  }

  function setupInstall() {
    state.standalone = (global.matchMedia && global.matchMedia("(display-mode: standalone)").matches) || global.navigator.standalone === true;
    if (state.standalone) document.documentElement.setAttribute("data-display-mode", "standalone");
    if (inShell() || state.standalone) return;
    global.addEventListener("beforeinstallprompt", function (event) {
      event.preventDefault();
      installPrompt = event;
      state.canInstall = true;
      emit();
      // 离线时离线横幅优先，不要再拿安装横幅盖掉它
      if (global.navigator.onLine === false) return;
      var dismissed = false;
      try { dismissed = global.localStorage.getItem(DISMISS_KEY) === "1"; } catch (e) { /* 忽略 */ }
      if (dismissed) return;
      showBanner("把墨匣装到桌面：独立窗口、离线可写。", [
        { label: "安装", primary: true, onClick: promptInstall },
        {
          label: "不再提示",
          ghost: true,
          onClick: function () { try { global.localStorage.setItem(DISMISS_KEY, "1"); } catch (e) { /* 忽略 */ } }
        }
      ]);
    });
    global.addEventListener("appinstalled", function () {
      installPrompt = null;
      state.canInstall = false;
      state.standalone = true;
      document.documentElement.setAttribute("data-display-mode", "standalone");
      emit();
      showBanner("已安装到桌面，之后可以从开始菜单或桌面图标启动墨匣。", []);
    });
  }

  /* ---------------- 更新 ---------------- */

  function applyUpdate() {
    return global.navigator.serviceWorker.getRegistration().then(function (reg) {
      var target = reg && (reg.waiting || reg.installing);
      if (target) target.postMessage({ type: "SKIP_WAITING" });
      global.setTimeout(function () {
        if (!reloading) global.location.reload();
      }, 2000);
    }).catch(function () {
      global.location.reload();
    });
  }

  function markUpdateReady() {
    if (state.updateReady) return;
    state.updateReady = true;
    emit();
    showBanner("新版本已就绪。", [
      { label: "重新载入", primary: true, onClick: applyUpdate },
      {
        label: "继续用旧版",
        ghost: true,
        onClick: function () { state.updateReady = false; emit(); }
      }
    ]);
  }

  function register() {
    if (!("serviceWorker" in global.navigator) || !isSecure()) return;
    state.swSupported = true;
    // 首次安装时 SW 也会 controllerchange：这一下不能刷新（页面本身好好的，刷了等于白闪一次）
    var hadController = !!global.navigator.serviceWorker.controller;
    global.navigator.serviceWorker.addEventListener("controllerchange", function () {
      if (!hadController) {
        hadController = true;
        return;
      }
      if (reloading) return;
      reloading = true;
      global.location.reload();
    });
    // 等应用真正可用之后再装 Service Worker：首次打开时 10MB 预缓存会和编辑器资源抢带宽/代理，
    // 让人误以为「打开很慢」。先给用户界面，再在后台离线化。
    var started = false;
    var waitAppReady = global.setInterval(function () {
      var app = document.getElementById("app");
      if (!app || app.getAttribute("data-ready") !== "1") return;
      global.clearInterval(waitAppReady);
      if (started) return;
      started = true;
      global.navigator.serviceWorker.register("sw.js", { scope: "./", updateViaCache: "none" }).then(function (reg) {
        state.registered = true;
        emit();
        if (reg.waiting && global.navigator.serviceWorker.controller) markUpdateReady();
        reg.addEventListener("updatefound", function () {
          var installing = reg.installing;
          if (!installing) return;
          installing.addEventListener("statechange", function () {
            if (installing.state === "installed" && global.navigator.serviceWorker.controller) markUpdateReady();
          });
        });
      }).catch(function (err) {
        global.console.warn("[pwa] Service Worker 注册失败：", err);
      });
    }, 600);
    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState !== "visible") return;
      global.navigator.serviceWorker.getRegistration().then(function (reg) {
        if (reg) reg.update();
      }).catch(function () {});
    });
    global.addEventListener("pagehide", function () { global.clearInterval(waitAppReady); });
  }

  /* ---------------- build-id：发布后自动换到新版 ---------------- */

  function pageBuildId() {
    var meta = document.querySelector('meta[name="build-id"]');
    var id = meta && meta.getAttribute("content");
    if (!id || id.indexOf("__") === 0) return null;
    return id;
  }

  function cancelCountdown() {
    if (countdownTimer) {
      global.clearInterval(countdownTimer);
      countdownTimer = null;
    }
    countdownId = null;
  }

  function startCountdown(id) {
    cancelCountdown();
    countdownId = id;
    var left = Math.max(1, Math.round(RELOAD_GRACE_MS / 1000));
    function paint() {
      var bar = ensureBanner();
      bar.textContent = "";
      bar.appendChild(el("span", "pwa-banner-msg", "新版本已发布，" + left + " 秒后自动刷新。"));
      var now = el("button", "xui-btn is-sm is-primary", "立刻刷新");
      now.type = "button";
      now.addEventListener("click", function () {
        cancelCountdown();
        reloadForBuild(id);
      });
      bar.appendChild(now);
      var later = el("button", "xui-btn is-sm is-ghost", "稍后");
      later.type = "button";
      later.addEventListener("click", function () {
        cancelCountdown();
        hideBanner();
      });
      bar.appendChild(later);
      bar.hidden = false;
    }
    paint();
    countdownTimer = global.setInterval(function () {
      left -= 1;
      if (left <= 0) {
        cancelCountdown();
        reloadForBuild(id);
        return;
      }
      paint();
    }, 1000);
  }

  function reloadForBuild(id) {
    var key = "xnote:reload-for:" + id;
    var seen = 0;
    try { seen = Number(global.sessionStorage.getItem(key) || 0); } catch (e) { seen = 0; }
    if (seen >= 2) {
      showBanner("有新版本，但本页仍是旧缓存，请手动刷新一次。", [
        { label: "刷新", primary: true, onClick: function () { global.location.reload(); } }
      ]);
      return;
    }
    try { global.sessionStorage.setItem(key, String(seen + 1)); } catch (e) { /* 忽略 */ }
    state.updateReady = true;
    emit();
    var sw = global.navigator.serviceWorker;
    if (!sw || typeof sw.getRegistration !== "function") {
      global.location.reload();
      return;
    }
    sw.getRegistration().then(function (reg) {
      if (!reg) {
        global.location.reload();
        return;
      }
      if (reg.waiting || reg.installing) {
        applyUpdate();
        return;
      }
      try { reg.update(); } catch (e) { /* 忽略 */ }
      var waited = 0;
      var timer = global.setInterval(function () {
        waited += 200;
        if (reg.waiting || reg.installing || waited >= 4000) {
          global.clearInterval(timer);
          applyUpdate();
        }
      }, 200);
    }).catch(function () {
      global.location.reload();
    });
  }

  function checkBuild() {
    var current = pageBuildId();
    if (!current) return;
    if (!("fetch" in global)) return;
    fetch("build.json?t=" + Date.now(), { cache: "no-store" }).then(function (res) {
      return res && res.ok ? res.json() : null;
    }).then(function (info) {
      var next = info && info.buildId;
      if (!next || next === current) return;
      if (countdownId === next) return;
      if (document.visibilityState === "hidden") {
        reloadForBuild(next);
        return;
      }
      startCountdown(next);
    }).catch(function () { /* 404 / 离线：忽略 */ });
  }

  function startBuildWatch() {
    state.buildId = pageBuildId();
    if (!state.buildId) return;
    checkBuild();
    global.setInterval(checkBuild, BUILD_POLL_MS);
    global.addEventListener("focus", checkBuild);
    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState === "visible") checkBuild();
    });
  }

  /* ---------------- 在线 / 离线 ---------------- */

  function setupNetworkChip() {
    function paint() {
      state.online = global.navigator.onLine !== false;
      document.documentElement.setAttribute("data-network", state.online ? "online" : "offline");
      emit();
      if (!state.online) {
        showBanner("当前离线。编辑与保存仍然可用，内容存在本机。", []);
      } else {
        hideBanner();
      }
    }
    global.addEventListener("online", paint);
    global.addEventListener("offline", paint);
    paint();
  }

  function init() {
    ensureBanner();
    setupInstall();
    setupNetworkChip();
    register();
    startBuildWatch();
    emit();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();

  global.XMarkPWA = Object.freeze({
    state: state,
    promptInstall: promptInstall,
    checkBuild: checkBuild
  });
})(window);

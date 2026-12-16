/* 应用主控（js/app.js）
 *
 * 这里是「壳」：状态机、事件绑定、文档动作、导入导出、查找、设置。
 * 具体能力分别委托给：
 *   XMarkHost   宿主适配（XShell / 浏览器）
 *   XMarkStore  文档持久化（fs.own / IndexedDB / localStorage）
 *   XMarkEditor 编辑器内核（Vditor）
 *   XMarkLibrary 侧栏列表
 */
(function (global) {
  "use strict";

  var $ = function (id) { return document.getElementById(id); };
  var APP_VERSION = (document.querySelector('meta[name="xnote-version"]') || {}).content || "0.1.0";
  var BUILD_ID = (document.querySelector('meta[name="build-id"]') || {}).content || "__BUILD_ID__";

  /* ---------------- 首次运行的内置示例文档 ---------------- */

  var WELCOME = [
    "# 欢迎使用 墨匣 XNote",
    "",
    "> 本地优先、无需登录的 Markdown 编辑器。所有内容只存在你的设备上。",
    "",
    "## 从这里开始",
    "",
    "1. 左侧是 **文档库**。`Ctrl+N` 新建一篇，`Ctrl+K` 打开命令面板。",
    "2. 顶部标题可以直接改；正文会在你停手约 0.8 秒后自动保存。",
    "3. 想把磁盘上的旧笔记搬进来？点文档库右上角的导入按钮。",
    "",
    "## 支持的 Markdown",
    "",
    "- **粗体**、*斜体*、~~删除线~~、`行内代码`",
    "- 任务列表：",
    "  - [x] 打开编辑器",
    "  - [ ] 写第一篇真正的笔记",
    "  - [ ] 把常用快捷键记下来",
    "",
    "| 能力 | 说明 | 快捷键 |",
    "| --- | --- | --- |",
    "| 保存 | 手动立即落盘 | Ctrl+S |",
    "| 查找 | 在正文里搜索 | Ctrl+F |",
    "| 导出 | Markdown / HTML / PDF | Ctrl+Shift+E |",
    "",
    "## 代码块",
    "",
    "```js",
    "function greet(name) {",
    "  return \"你好，\" + name;",
    "}",
    "",
    "console.log(greet(\"世界\"));",
    "```",
    "",
    "## 数学公式",
    "",
    "行内公式：$E = mc^2$；块级公式：",
    "",
    "$$",
    "a^2 + b^2 = c^2",
    "$$",
    "",
    "## Mermaid 图表",
    "",
    "```mermaid",
    "graph LR",
    "  A[写 Markdown] --> B{保存}",
    "  B -->|本地| C[IndexedDB / XShell 私有目录]",
    "  B -->|导出| D[.md / .html / PDF]",
    "```",
    "",
    "## 在 XShell 里",
    "",
    "装进 XShell 后，这篇文档会落到壳的应用私有目录（`apps/<app>/data/docs/`），",
    "窗口是无边框的，还能用「导入文件夹」把本地 Markdown 读进来（只读、复制进库，不动原文件）。",
    "",
    "---",
    "",
    "写点你自己的吧。这篇示例可以随时删掉。"
  ].join("\n");

  /* ---------------- 状态 ---------------- */

  var state = {
    booted: false,
    doc: null,
    content: "",
    dirty: false,
    saving: false,
    savePromise: null,
    saveTimer: null,
    savedAt: 0,
    settings: null,
    editorMounted: false,
    /** 文档切换序号：异步加载期间用户又切了别的文档时，旧请求不许覆盖新文档。 */
    openToken: 0,
    outline: [],
    outlineSpy: null,
    stats: { words: 0, chars: 0, lines: 0 },
    find: { open: false, replace: false, ranges: [], current: -1, query: "" }
  };

  /* 草稿兜底：换版刷新 / 崩溃时，异步落盘可能来不及完成，先同步写一份到 localStorage。
   * 只在「有未保存内容」时写；保存成功后立即清掉；打开文档时若发现比 meta.updatedAt 新，就恢复。 */
  var DRAFT_PREFIX = "xnote:draft:";

  var library = null;

  /* ---------------- 小工具 ---------------- */

  function escapeHtml(text) {
    return String(text == null ? "" : text)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function debounce(fn, ms) {
    var timer = null;
    return function () {
      var args = arguments;
      var self = this;
      clearTimeout(timer);
      timer = setTimeout(function () { fn.apply(self, args); }, ms);
    };
  }

  function isDark() {
    var attr = document.documentElement.getAttribute("data-theme");
    if (attr === "light") return false;
    if (attr === "dark") return true;
    return !(global.matchMedia && global.matchMedia("(prefers-color-scheme: light)").matches);
  }

  /* ---------------- 主题偏好：config.theme 为 XShell 模式事实源 ----------------
   *
   * 注入的 window.__XSHELL__.config 在文档开始时可用：index.html 的头部脚本先把
   * config.theme 落到 DOM 与 XUI 的本地缓存，避免闪屏；XUI 引擎本身不改（仍读写 xui.prefs.v1）。
   * 用户切换主题后由 onChange 写回 config.json。浏览器模式继续只走 localStorage。
   */

  var savedThemeKey = "";

  function defaultThemeConfig() {
    return { mode: "dark", skin: "amber", customAccent: null, density: "default", motion: "full" };
  }

  /** config.theme → XUI 偏好；XUI 目前只有 full/subtle/reduced，把 "none" 折到 "reduced"。 */
  function xuiPrefsFromTheme(raw) {
    var normalize = global.XMarkStore && global.XMarkStore.normalizeTheme;
    var theme = normalize ? normalize(raw) : Object.assign(defaultThemeConfig(), raw && typeof raw === "object" ? raw : {});
    if (theme.motion === "none") theme.motion = "reduced";
    return {
      mode: theme.mode,
      skin: theme.skin,
      customAccent: theme.customAccent,
      density: theme.density,
      motion: theme.motion
    };
  }

  function injectedConfigTheme() {
    var shell = global.__XSHELL__;
    var config = shell && shell.config;
    if (!config || typeof config !== "object" || !config.theme || typeof config.theme !== "object") return null;
    return config.theme;
  }

  function themeConfigFromXui() {
    var t = global.XUI.theme.getState();
    return {
      mode: t.mode,
      skin: t.skin,
      customAccent: t.skin === "custom" ? t.customAccent : null,
      density: t.density,
      motion: t.motion
    };
  }

  function rememberTheme(theme) {
    var normalized = global.XMarkStore && global.XMarkStore.normalizeTheme
      ? global.XMarkStore.normalizeTheme(theme)
      : theme;
    savedThemeKey = JSON.stringify(normalized);
  }

  /** 用 XUI 的现有 API 应用主题（不写 localStorage；调用方负责镜像缓存）。 */
  function applyThemeToXui(theme) {
    if (!global.XUI || !global.XUI.theme) return;
    var api = global.XUI.theme;
    var want = xuiPrefsFromTheme(theme);
    var current = api.getState();
    var wantAccent = api.normalizeHex(want.customAccent);
    if (want.skin === "custom") {
      if (wantAccent && api.normalizeHex(current.customAccent) !== wantAccent) {
        api.setCustomAccent(wantAccent, { persist: false, broadcast: false });
      }
      if (api.getState().skin !== "custom") api.setSkin("custom", { persist: false, broadcast: false });
    } else if (current.skin !== want.skin) {
      api.setSkin(want.skin, { persist: false, broadcast: false });
    }
    if (current.mode !== want.mode) api.setMode(want.mode, { persist: false, broadcast: false });
    if (current.density !== want.density) api.setDensity(want.density, { persist: false, broadcast: false });
    if (current.motion !== want.motion) api.setMotion(want.motion, { persist: false, broadcast: false });
    rememberTheme(want);
  }

  /** 文档开始时把注入的 config.theme 镜像到 XUI 的本地缓存，让未改动的 XUI 引擎读到同一份值。 */
  function syncThemeMirrorFromInjectedConfig() {
    var injected = injectedConfigTheme();
    if (!injected) return null;
    var prefs = xuiPrefsFromTheme(injected);
    try {
      if (global.localStorage) global.localStorage.setItem("xui.prefs.v1", JSON.stringify(prefs));
    } catch (e) { /* 隐私模式 / file:// 下 localStorage 可能不可用 */ }
    return prefs;
  }

  function persistThemeToConfig() {
    if (!global.XMarkStore || global.XMarkStore.mode !== "xshell") return;
    if (!global.XUI || !global.XUI.theme) return;
    var raw = themeConfigFromXui();
    var theme = global.XMarkStore.normalizeTheme ? global.XMarkStore.normalizeTheme(raw) : raw;
    var key = JSON.stringify(theme);
    if (key === savedThemeKey) return;
    savedThemeKey = key;
    global.XMarkStore.saveTheme(theme).catch(function (err) {
      savedThemeKey = "";
      global.console.warn("[app] 主题偏好写入 config.json 失败：", err);
      if (global.XUI && global.XUI.ui) {
        try { global.XUI.ui.toast("主题偏好保存失败：" + ((err && err.message) || err), { type: "error" }); } catch (e) { /* 忽略 */ }
      }
    });
  }

  function formatClock(ts) {
    if (!ts) return "";
    var d = new Date(ts);
    var hh = String(d.getHours()).padStart(2, "0");
    var mm = String(d.getMinutes()).padStart(2, "0");
    return hh + ":" + mm;
  }

  function syncDocumentTitle(title) {
    document.title = (title || "未命名文档") + " — 墨匣 XNote";
  }

  function shortId(id) {
    return String(id || "").replace(/^d-/, "").slice(0, 8);
  }

  /* ---------------- 图标 ---------------- */

  var EXTRA_ICONS = {
    chevronUp: '<polyline points="6 15 12 9 18 15"></polyline>',
    replace: '<path d="M4 9V7a3 3 0 0 1 3-3h9"></path><polyline points="13 1 17 5 13 9"></polyline><path d="M20 15v2a3 3 0 0 1-3 3H8"></path><polyline points="11 23 7 19 11 15"></polyline>',
    pin: '<path d="M12 17v5"></path><path d="M9 3h6l-1 5 3 3v2H7v-2l3-3z"></path>',
    save: '<path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"></path><polyline points="17 21 17 13 7 13 7 21"></polyline><polyline points="7 3 7 8 15 8"></polyline>',
    external: '<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path><polyline points="15 3 21 3 21 9"></polyline><line x1="10" y1="14" x2="21" y2="3"></line>'
  };

  function registerIcons() {
    if (!global.XUI || !global.XUI.icons) return;
    Object.keys(EXTRA_ICONS).forEach(function (name) {
      global.XUI.icons.register(name, EXTRA_ICONS[name]);
    });
    paintIconSlots(document);
  }

  function paintIconSlots(scope) {
    if (!global.XUI || !global.XUI.icons) return;
    (scope || document).querySelectorAll("[data-icon]").forEach(function (el) {
      if (el.getAttribute("data-painted") === "1") return;
      var name = el.getAttribute("data-icon");
      el.innerHTML = global.XUI.icons.svg(name, 16);
      el.setAttribute("data-painted", "1");
    });
  }

  /* ---------------- 状态栏 / 标题栏 ---------------- */

  function setSaveState(kind, text) {
    var dot = $("saveDot");
    var statusDot = $("statusSaveDot");
    var labels = { saved: "已保存", saving: "保存中…", dirty: "未保存", error: "保存失败", ready: "就绪" };
    var cls = kind === "saved" ? " is-saved" : kind === "saving" ? " is-saving" : kind === "dirty" ? " is-dirty" : kind === "error" ? " is-error" : "";
    if (dot) dot.className = "app-save-dot" + cls;
    if (statusDot) statusDot.className = "app-save-dot" + cls;
    if ($("saveState")) $("saveState").textContent = text || labels[kind] || "就绪";
    if ($("statusSaveText")) $("statusSaveText").textContent = text || labels[kind] || "就绪";
  }

  function paintHost() {
    var host = global.XMarkHost;
    if (!host) return;
    var s = host.state;
    if ($("statShell")) {
      $("statShell").textContent = host.describe();
      $("statShell").title = "运行环境：" + host.describe() + (s.mock ? "（模拟壳）" : "");
    }
    if ($("titlebarHost")) {
      $("titlebarHost").hidden = s.kind !== "xshell";
      $("titlebarHost").textContent = s.kind === "xshell" ? (s.mock ? "模拟壳" : "XShell " + (s.shellVersion || "")) : "";
    }
    if ($("titlebarContext")) {
      $("titlebarContext").textContent = s.kind === "xshell"
        ? (s.mock ? "模拟壳 · 开发预览" : "XShell · " + (s.chrome.frameless ? "无边框" : "窗口托管"))
        : (s.kind === "file" ? "本地文件 · 离线存储" : "本地优先 · 无需登录");
    }
    var dot = $("storageDot");
    if (dot) {
      dot.className = "app-storage-dot";
      if (s.kind === "xshell") dot.classList.add("is-xshell");
      else if (s.kind === "file") dot.classList.add("is-file");
      else dot.classList.add("is-browser");
    }
    if (s.error && $("storageText")) {
      $("storageText").textContent = s.error.message;
      if (dot) dot.classList.add("is-fallback");
    }
  }

  function paintStorage() {
    var store = global.XMarkStore;
    var host = global.XMarkHost;
    var label = store.mode === "xshell" ? "XShell 私有目录" : store.mode === "browser" ? "本机 IndexedDB" : store.mode === "file" ? "localStorage 兜底" : store.label;
    // 壳里却没用上私有目录：必须显式说明，不能静默把文档写进浏览器存储
    if (host.state.kind === "xshell" && store.mode !== "xshell") {
      label = "降级：浏览器存储（私有目录不可用）";
    }
    if ($("storageText")) $("storageText").textContent = label + " · " + store.listDocs().length + " 篇";
    if ($("statStore")) $("statStore").textContent = label;
    if ($("docPathHint") && state.doc) {
      $("docPathHint").textContent = storagePathLabel(state.doc.id);
    }
  }

  function storagePathLabel(id) {
    var store = global.XMarkStore;
    if (store.mode === "xshell") return "私有目录 · docs/" + id + ".md";
    if (store.mode === "browser") return "IndexedDB · " + shortId(id);
    return "localStorage · " + shortId(id);
  }

  function updateStats(content) {
    var s = global.XMarkStore.stats(content || "");
    state.stats = s;
    if ($("statWords")) $("statWords").textContent = String(s.words);
    if ($("statChars")) $("statChars").textContent = String(s.chars);
    if ($("statLines")) $("statLines").textContent = String(s.lines);
    if ($("statRead")) $("statRead").textContent = String(Math.max(1, Math.round(s.words / 300)));
    if ($("statMode")) {
      var mode = global.XMarkEditor.getMode ? global.XMarkEditor.getMode() : null;
      $("statMode").textContent = mode === "sv" ? "分屏源码" : mode === "wysiwyg" ? "所见即所得" : "即时渲染";
    }
  }

  /* ---------------- 大纲 ---------------- */

  function parseHeadings(md) {
    var text = String(md || "");
    var lines = text.split(/\r?\n/);
    var out = [];
    var inFence = false;
    var fence = "";
    for (var i = 0; i < lines.length; i += 1) {
      var line = lines[i];
      var fenceMatch = /^\s{0,3}(\`\`\`|~~~)/.exec(line);
      if (fenceMatch) {
        if (!inFence) {
          inFence = true;
          fence = fenceMatch[1];
        } else if (line.indexOf(fence) >= 0) {
          inFence = false;
        }
        continue;
      }
      if (inFence) continue;
      var m = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
      if (m) {
        out.push({ level: m[1].length, text: m[2].replace(/[*_~`]/g, "").trim(), line: i });
      }
    }
    return out;
  }

  function renderOutline(md) {
    var list = $("outlineList");
    var empty = $("outlineEmpty");
    if (!list) return;
    var headings = parseHeadings(md);
    state.outline = headings;
    if (!headings.length) {
      list.innerHTML = "";
      if (empty) empty.hidden = false;
      return;
    }
    if (empty) empty.hidden = true;
    list.innerHTML = headings.map(function (h, i) {
      return (
        '<li role="presentation">' +
          '<button class="app-outline-item" type="button" data-heading="' + i + '" style="padding-left:' + (6 + (h.level - 1) * 12) + 'px">' +
            '<span class="app-outline-marker">' + h.level + "</span>" +
            '<span class="app-outline-text">' + escapeHtml(h.text) + "</span>" +
          "</button>" +
        "</li>"
      );
    }).join("");
  }

  var renderOutlineSoon = debounce(function () {
    renderOutline(state.content);
  }, 320);

  function bindOutlineClicks() {
    var list = $("outlineList");
    if (!list) return;
    list.addEventListener("click", function (ev) {
      var btn = ev.target.closest && ev.target.closest("[data-heading]");
      if (!btn) return;
      var idx = Number(btn.getAttribute("data-heading"));
      var ok = global.XMarkEditor.scrollToHeading(idx);
      if (!ok) {
        setTimeout(function () { global.XMarkEditor.scrollToHeading(idx); }, 120);
      }
      Array.prototype.forEach.call(list.querySelectorAll(".app-outline-item"), function (node) {
        node.classList.toggle("is-active", node === btn);
      });
    });
  }

  function bindOutlineSpy() {
    if (!state.settings || !state.settings.ui.outline) return;
    var scroller = global.XMarkEditor.getScroller ? global.XMarkEditor.getScroller() : null;
    if (!scroller) return;
    if (state.outlineSpy) scroller.removeEventListener("scroll", state.outlineSpy);
    var ticking = false;
    state.outlineSpy = function () {
      if (ticking) return;
      ticking = true;
      global.requestAnimationFrame(function () {
        ticking = false;
        var nodes = global.XMarkEditor.getHeadingElements();
        if (!nodes.length) return;
        var base = scroller.getBoundingClientRect().top + 80;
        var current = 0;
        for (var i = 0; i < nodes.length; i += 1) {
          if (nodes[i].getBoundingClientRect().top <= base) current = i;
          else break;
        }
        var items = $("outlineList").querySelectorAll(".app-outline-item");
        Array.prototype.forEach.call(items, function (node, i) {
          node.classList.toggle("is-active", i === current);
        });
      });
    };
    scroller.addEventListener("scroll", state.outlineSpy, { passive: true });
  }

  /* ---------------- 编辑器挂载 / 打开文档 ---------------- */

  function editorOptions() {
    var s = (state.settings && state.settings.editor) || {};
    return {
      el: $("vditor"),
      value: state.content,
      dark: isDark(),
      mode: s.mode,
      fontSize: s.fontSize,
      lineWidth: s.lineWidth,
      typewriter: s.typewriter,
      onInput: onEditorInput,
      onReady: onEditorReady,
      // 粘贴/拖入的图片：配置了图床就传上去换外链，否则返回 null 走 data URL 内嵌
      onImage: uploadImageFromEditor,
      onBlur: function () { if (state.dirty) saveNow("失焦"); },
      onTip: function (message) {
        if (global.XUI && global.XUI.ui) global.XUI.ui.toast(message, { type: "warn" });
      }
    };
  }

  function mountEditor() {
    // 内核没就绪时不要硬挂：editor.js 的 mount 会直接抛错，把整屏变成「启动失败」
    if (!global.XMarkEditor.isLoaded()) return false;
    var opts = editorOptions();
    if (!state.editorMounted) {
      global.XMarkEditor.mount(opts);
      state.editorMounted = true;
    } else {
      global.XMarkEditor.setValue(state.content);
      global.XMarkEditor.setTheme(isDark());
      global.XMarkEditor.setFontSize(opts.fontSize);
      global.XMarkEditor.setLineWidth(opts.lineWidth);
    }
    if (state.settings && state.settings.ui.outline) $("outlinePanel").hidden = false;
    return true;
  }

  function onEditorReady() {
    bindOutlineSpy();
    updateStats(state.content);
    hideEditorSkeleton();
    // 「外壳可交互」与「编辑器就绪」是两个信号：PWA 等后者才注册 SW，避免抢内核的带宽
    var app = $("app");
    if (app && app.getAttribute("data-editor-ready") !== "1") {
      app.setAttribute("data-editor-ready", "1");
      try {
        global.dispatchEvent(new CustomEvent("xnote:editor-ready", { detail: { at: Date.now() } }));
      } catch (err) { /* 忽略 */ }
    }
  }

  function onEditorInput(value) {
    state.content = value;
    state.dirty = true;
    setSaveState("dirty", "未保存");
    updateStats(value);
    renderOutlineSoon();
    scheduleSave();
    // 用户现敲了一个 Mermaid/公式块：把对应渲染器提前拉起来，离线时也不至于一直失败
    if (value.indexOf("\u0060\u0060\u0060mermaid") >= 0 && !document.getElementById("vditorMermaidScript")) {
      global.XMarkEditor.ensureAssets(value).catch(function () { /* 下一次输入还会再触发 */ });
    }
  }

  /* ---------------- 草稿兜底（同步写，专给「来不及 await」的场景） ---------------- */

  function draftKey(id) {
    return DRAFT_PREFIX + id;
  }

  function writeDraftSync() {
    if (!state.doc) return false;
    var titleEl = $("docTitle");
    try {
      global.localStorage.setItem(draftKey(state.doc.id), JSON.stringify({
        content: state.content,
        title: titleEl ? titleEl.value : state.doc.title,
        at: Date.now()
      }));
      return true;
    } catch (err) {
      // 隐私模式 / 配额满：没有草稿兜底也不影响主流程，但别让异常冒出去
      return false;
    }
  }

  function clearDraft(id) {
    try { global.localStorage.removeItem(draftKey(id)); } catch (err) { /* 忽略 */ }
  }

  function readDraft(id) {
    try {
      var raw = global.localStorage.getItem(draftKey(id));
      return raw ? JSON.parse(raw) : null;
    } catch (err) {
      return null;
    }
  }

  /**
   * 自动保存节奏：**尾部防抖 + 最大等待**。
   *
   * 纯尾部防抖在连续输入时永远不会触发（每次输入都重置定时器），
   * 于是「自上次保存以来的全部输入」一直悬在内存里——换版自动刷新、崩溃、断电都会整段丢。
   * 这里加一条上限：距上次成功保存超过 MAX_UNSAVED_MS 就立刻存一次。
   */
  var MAX_UNSAVED_MS = 5000;

  function scheduleSave() {
    clearTimeout(state.saveTimer);
    var delay = (state.settings && state.settings.editor.autosaveMs) || 800;
    var waited = state.savedAt ? Date.now() - state.savedAt : 0;
    var wait = waited >= MAX_UNSAVED_MS ? 0 : delay;
    state.saveTimer = setTimeout(function () {
      saveNow("自动保存");
    }, wait);
  }

  function saveNow(reason) {
    clearTimeout(state.saveTimer);
    if (!state.doc) return Promise.resolve(null);
    if (state.savePromise) {
      return state.savePromise.then(function () { return saveNow(reason); });
    }
    var id = state.doc.id;
    var content = state.content;
    var titleValue = $("docTitle") ? $("docTitle").value : state.doc.title;
    // 标题还是占位符时不要把它写死，交给 store 从正文首个标题派生
    var effectiveTitle = !titleValue || !titleValue.trim() || titleValue === "未命名文档" ? null : titleValue;
    setSaveState("saving", "保存中…");
    state.saving = true;
    state.savePromise = global.XMarkStore.saveDoc(id, { content: content, title: effectiveTitle })
      .then(function (meta) {
        state.doc = meta;
        state.dirty = false;
        state.savedAt = Date.now();
        clearDraft(id);
        syncDocumentTitle(meta.title);
        setSaveState("saved", "已保存 · " + formatClock(state.savedAt));
        if (meta.title && $("docTitle") && document.activeElement !== $("docTitle")) {
          $("docTitle").value = meta.title;
        }
        paintStorage();
        if (library) library.render(global.XMarkStore.listDocs(), id);
        notifySaved(meta);
        return meta;
      })
      .catch(function (err) {
        console.error("[app] 保存失败：", err);
        setSaveState("error", "保存失败 · " + (err.code || "EIO"));
        if (global.XUI && global.XUI.ui) {
          global.XUI.ui.toast("保存失败：" + (err.message || err) + "（点这里重试）", {
            type: "error",
            duration: 8000,
            actionLabel: "重试",
            onAction: function () { saveNow("重试"); }
          });
        }
        throw err;
      })
      .finally(function () {
        state.saving = false;
        state.savePromise = null;
        if (state.dirty && reason !== "重试") scheduleSave();
      });
    return state.savePromise;
  }

  /** 落盘成功的广播：PWA 的换版倒计时与云同步都靠它拿到「现在可以安全刷新」的信号。 */
  function notifySaved(meta) {
    try {
      global.dispatchEvent(new CustomEvent("xnote:saved", { detail: { id: meta && meta.id, at: Date.now() } }));
    } catch (err) { /* 老浏览器没有 CustomEvent 构造器，忽略 */ }
    scheduleAutoSync();
  }

  /**
   * 把「还没落盘的东西」全部落盘，返回 Promise。
   *
   * 为什么必须单独有它：`location.reload()`（换版）不会等异步写盘，
   * 而 IndexedDB 事务与壳的 `fs.write` 都是异步的；`beforeunload` 里发起保存也不会被等待。
   */
  function flushPendingSave(reason) {
    clearTimeout(state.saveTimer);
    if (!state.doc) return Promise.resolve(null);
    if (state.savePromise) {
      return state.savePromise.then(function () { return flushPendingSave(reason); });
    }
    if (!state.dirty) return Promise.resolve(null);
    return saveNow(reason || "自动换版");
  }

  /* ---------------- 编辑区骨架 / 内核错误态 ---------------- */

  /** 文档已打开、但 Vditor 内核（lute 约 592KB gz）还在路上时，先给编辑区一个占位。 */
  function showEditorSkeleton(text) {
    var sk = $("editorSkeleton");
    if (!sk) return;
    var msg = sk.querySelector("[data-skeleton-msg]");
    if (msg) msg.textContent = text || "正在载入编辑器内核…";
    sk.hidden = false;
  }

  function hideEditorSkeleton() {
    var sk = $("editorSkeleton");
    if (sk) sk.hidden = true;
  }

  function showEditorError(message) {
    var sk = $("editorSkeleton");
    if (!sk) {
      if (global.XUI && global.XUI.ui) global.XUI.ui.toast(message, { type: "error" });
      return;
    }
    sk.hidden = false;
    sk.textContent = "";
    var p = document.createElement("p");
    p.className = "app-editor-skeleton-msg";
    p.textContent = message;
    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "xui-btn is-sm";
    btn.textContent = "重试";
    btn.addEventListener("click", function () {
      var id = state.doc && state.doc.id;
      if (id) openDoc(id, { force: true });
    });
    sk.appendChild(p);
    sk.appendChild(btn);
  }

  async function openDoc(id, options) {
    options = options || {};
    if (!id) return;
    if (state.doc && state.doc.id === id && !options.force) {
      global.XMarkEditor.focus();
      return;
    }
    if (state.doc && state.dirty) {
      try { await saveNow("切换文档"); } catch (e) { /* 保存失败已提示 */ }
    }
    var meta = global.XMarkStore.getMeta(id);
    if (!meta) return;
    var content = "";
    try {
      content = await global.XMarkStore.readDoc(id);
    } catch (err) {
      global.XUI.ui.toast("读取文档失败：" + (err.message || err), { type: "error" });
      return;
    }

    // 草稿兜底：上次「换版刷新 / 崩溃」时异步落盘没写完，这里捡回来
    var draft = readDraft(id);
    var draftTitle = meta.title;
    if (draft && typeof draft.content === "string" && Number(draft.at || 0) > Number(meta.updatedAt || 0) && draft.content !== content) {
      content = draft.content;
      if (draft.title && draft.title.trim()) draftTitle = draft.title;
    }

    // 切换序号：读文档 / 等内核期间用户又切了别的文档，旧请求不许把新文档覆盖回去
    var token = (state.openToken += 1);

    state.doc = meta;
    state.content = content;
    state.dirty = false;
    state.savedAt = meta.updatedAt;
    if (draft && content === draft.content && draft.at) state.dirty = true;

    // 先把「壳」更新完：标题、统计、大纲、侧栏、存储提示立即正确
    $("emptyState").hidden = true;
    $("docTitle").value = draftTitle;
    syncDocumentTitle(draftTitle);
    setSaveState(state.dirty ? "dirty" : "saved", state.dirty ? "已恢复未保存的草稿" : (meta.updatedAt ? "已保存 · " + formatClock(meta.updatedAt) : "已保存"));
    updateStats(content);
    renderOutline(content);
    if (library) {
      library.setActive(id);
      library.render(global.XMarkStore.listDocs(), id);
    }
    paintStorage();
    global.XMarkStore.setLastOpen(id).catch(function () { /* 忽略 */ });
    closeFind(true);

    // 内核就绪与 UI 就绪解耦：先让用户看到内容结构，再等 592KB 的 lute
    if (global.XMarkEditor.isLoaded()) {
      hideEditorSkeleton();
      mountEditor();
    } else {
      showEditorSkeleton("正在载入编辑器内核（首次约 600KB，之后走本地缓存）…");
    }
    try {
      await global.XMarkEditor.ensureCritical(content);
    } catch (err) {
      if (token !== state.openToken) return;
      showEditorError("编辑器内核加载失败：" + (err.message || err) + "（断网时首次打开需要先联网一次）");
      return;
    }
    if (token !== state.openToken) return;
    hideEditorSkeleton();
    mountEditor();

    // Mermaid 3.4MB：先让编辑器可用，再在后台补图；只有用户还没动过正文时才重渲染
    if (global.XMarkEditor.needsMermaid && global.XMarkEditor.needsMermaid(content)) {
      global.XMarkEditor.ensureAssets(content).then(function () {
        if (state.doc && state.doc.id === id && !state.dirty && !options.silentMermaid) {
          global.XMarkEditor.setValue(state.content);
        }
      }).catch(function () { /* 没加载成功就保留代码块，下次编辑会再试 */ });
    }
    if (!options.silent) {
      setTimeout(function () { global.XMarkEditor.focus(); }, 30);
    }
  }

  function showEmpty() {
    $("emptyState").hidden = false;
    hideEditorSkeleton();
    $("docTitle").value = "";
    state.doc = null;
    state.content = "";
    state.dirty = false;
    setSaveState("ready", "就绪");
    updateStats("");
    renderOutline("");
    $("docPathHint").textContent = "还没有打开文档";
    if (state.editorMounted) global.XMarkEditor.setValue("");
  }

  /* ---------------- 文档动作 ---------------- */

  async function newDoc(options) {
    options = options || {};
    if (state.dirty) {
      try { await saveNow("新建文档"); } catch (e) { /* 已提示 */ }
    }
    var meta = await global.XMarkStore.createDoc("", options.content || "");
    await openDoc(meta.id, { force: true });
    if (!options.content) {
      var input = $("docTitle");
      if (input) {
        input.focus();
        input.select();
      }
    }
  }

  async function renameDoc(id) {
    var meta = global.XMarkStore.getMeta(id);
    if (!meta) return;
    var title = await promptText({
      title: "重命名文档",
      label: "文档标题",
      value: meta.title,
      placeholder: "给这篇文档起个名字"
    });
    if (title == null) return;
    var next = await global.XMarkStore.renameDoc(id, title);
    if (library) library.render(global.XMarkStore.listDocs(), state.doc && state.doc.id);
    if (state.doc && state.doc.id === id) {
      state.doc = next;
      $("docTitle").value = next.title;
      syncDocumentTitle(next.title);
    }
  }

  async function deleteDoc(id) {
    var meta = global.XMarkStore.getMeta(id);
    if (!meta) return;
    var ok = await global.XUI.ui.confirm({
      title: "删除文档",
      message: "「" + escapeHtml(meta.title) + "」将从本机删除。删除后 10 秒内可以撤销。",
      danger: true,
      confirmLabel: "删除"
    });
    if (!ok) return;
    var content = "";
    try { content = await global.XMarkStore.readDoc(id); } catch (e) { content = ""; }
    await global.XMarkStore.deleteDoc(id);
    // 删除要能被另一台设备理解成「删除」，而不是「从没同步过」→ 先记墓碑（带被删时的指纹）
    await recordTombstone(id, content);
    var docs = global.XMarkStore.listDocs();
    if (state.doc && state.doc.id === id) {
      state.doc = null;
      if (docs.length) await openDoc(docs[0].id);
      else showEmpty();
    }
    if (library) library.render(docs, state.doc && state.doc.id);
    paintStorage();
    global.XUI.ui.toast("已删除「" + meta.title + "」", {
      type: "warn",
      duration: 10000,
      actionLabel: "撤销",
      onAction: async function () {
        try {
          await global.XMarkStore.restoreDoc(meta, content);
          await dropTombstone(id);
          if (library) library.render(global.XMarkStore.listDocs(), state.doc && state.doc.id);
          paintStorage();
          global.XUI.ui.toast("已恢复「" + meta.title + "」", { type: "success" });
        } catch (err) {
          global.XUI.ui.toast("撤销失败：" + (err.message || err), { type: "error" });
        }
      }
    });
  }

  async function duplicateDoc(id) {
    var meta = global.XMarkStore.getMeta(id);
    if (!meta) return;
    var content = await global.XMarkStore.readDoc(id);
    var next = await global.XMarkStore.createDoc(meta.title + "（副本）", content);
    if (library) library.render(global.XMarkStore.listDocs(), next.id);
    await openDoc(next.id);
    global.XUI.ui.toast("已创建副本", { type: "success" });
  }

  async function togglePin(id) {
    var meta = global.XMarkStore.getMeta(id);
    if (!meta) return;
    await global.XMarkStore.setPinned(id, !meta.pinned);
    if (library) library.render(global.XMarkStore.listDocs(), state.doc && state.doc.id);
  }

  function docMenu(id, x, y) {
    var meta = global.XMarkStore.getMeta(id);
    if (!meta) return;
    global.XUI.ui.menu([
      { label: "打开", shortcut: "Enter", onClick: function () { openDoc(id); } },
      { label: "重命名", onClick: function () { renameDoc(id); } },
      { label: "创建副本", onClick: function () { duplicateDoc(id); } },
      { label: meta.pinned ? "取消置顶" : "置顶", onClick: function () { togglePin(id); } },
      { separator: true },
      { label: "导出 Markdown", onClick: function () { if (state.doc && state.doc.id === id) exportMarkdown(); else openDoc(id).then(exportMarkdown); } },
      { label: "复制 Markdown", onClick: function () { if (state.doc && state.doc.id === id) copyMarkdown(); else openDoc(id).then(copyMarkdown); } },
      { separator: true },
      { label: "删除", danger: true, onClick: function () { deleteDoc(id); } }
    ], x, y);
  }

  /* ---------------- 通用输入弹窗 ---------------- */

  function promptText(opts) {
    return new Promise(function (resolve) {
      var wrap = document.createElement("div");
      wrap.className = "app-form";
      var label = document.createElement("label");
      label.className = "xui-field-label";
      label.textContent = opts.label || "";
      var input = document.createElement("input");
      input.className = "xui-input";
      input.type = "text";
      input.value = opts.value || "";
      input.placeholder = opts.placeholder || "";
      input.setAttribute("aria-label", opts.label || "输入");
      var field = document.createElement("div");
      field.className = "xui-field";
      field.appendChild(label);
      field.appendChild(input);
      wrap.appendChild(field);
      var settled = false;
      function finish(value) {
        if (settled) return;
        settled = true;
        resolve(value);
      }
      global.XUI.ui.dialog({
        title: opts.title || "输入",
        body: wrap,
        actions: [
          { label: "取消", variant: "ghost", onClick: function () { finish(null); return true; } },
          { label: "确定", variant: "primary", onClick: function () { finish(input.value.trim()); return true; } }
        ],
        onClose: function () { finish(null); }
      });
      input.addEventListener("keydown", function (ev) {
        if (ev.key === "Enter") {
          ev.preventDefault();
          finish(input.value.trim());
          global.XUI.ui.closeDialog();
        }
      });
      setTimeout(function () {
        input.focus();
        input.select();
      }, 40);
    });
  }

  /* ---------------- 导入 ---------------- */

  var IMPORT_RE = /\.(md|markdown|mdown|mkd)$/i;
  var SKIP_DIR_RE = /^(\.|node_modules$|__MACOSX$|\$RECYCLE\.BIN$)/i;
  var MAX_IMPORT_FILES = 500;
  var MAX_IMPORT_BYTES = 8 * 1024 * 1024;

  function titleFromRel(rel) {
    var name = String(rel || "").split("/").pop() || "未命名文档";
    return name.replace(IMPORT_RE, "").trim() || "未命名文档";
  }

  async function importFromShell() {
    var host = global.XMarkHost;
    var grant;
    try {
      grant = await host.pickDir("选择包含 Markdown 的文件夹", "ro");
    } catch (err) {
      if (err && err.cancelled) return;
      global.XUI.ui.toast("选择文件夹失败：" + (err.message || err) + (err.code ? "（" + err.code + "）" : ""), { type: "error", duration: 6000 });
      return;
    }
    setSaveState("saving", "扫描文件夹…");
    var files = [];
    var visited = 0;
    async function walk(rel, depth) {
      if (depth > 5 || files.length >= MAX_IMPORT_FILES) return;
      var listing;
      try {
        listing = await host.listDir(grant.grant_id, rel);
      } catch (err) {
        return;
      }
      var items = (listing && listing.items) || [];
      for (var i = 0; i < items.length; i += 1) {
        var item = items[i];
        var childRel = rel ? rel + "/" + item.name : item.name;
        if (item.is_dir) {
          if (SKIP_DIR_RE.test(item.name)) continue;
          await walk(childRel, depth + 1);
        } else if (IMPORT_RE.test(item.name)) {
          files.push({ rel: childRel, size: item.size || 0 });
          if (files.length >= MAX_IMPORT_FILES) break;
        }
        visited += 1;
      }
    }
    await walk("", 0);
    if (!files.length) {
      setSaveState("error", "没有可导入的文件");
      global.XUI.ui.toast("这个文件夹里没有 .md / .markdown 文件", { type: "warn" });
      return;
    }
    var items = [];
    var failures = [];
    for (var i = 0; i < files.length; i += 1) {
      setSaveState("saving", "导入 " + (i + 1) + "/" + files.length + "…");
      try {
        if (files[i].size > MAX_IMPORT_BYTES) throw new Error("文件超过 8MB");
        var res = await host.readFile(grant.grant_id, files[i].rel, "utf8");
        items.push({ title: titleFromRel(files[i].rel), content: res && typeof res.data === "string" ? res.data : "" });
      } catch (err) {
        failures.push(files[i].rel + "：" + (err.message || err));
      }
    }
    await finishImport(items, failures, grant.label || "外部文件夹");
  }

  async function importFromBrowserFS() {
    if (!global.showDirectoryPicker) return pickFilesFallback();
    var root;
    try {
      root = await global.showDirectoryPicker({ mode: "read" });
    } catch (err) {
      if (err && err.name === "AbortError") return;
      global.XUI.ui.toast("打开文件夹失败：" + (err.message || err), { type: "error" });
      return;
    }
    setSaveState("saving", "扫描文件夹…");
    var items = [];
    var failures = [];
    async function walk(dir, rel, depth) {
      if (depth > 5 || items.length >= MAX_IMPORT_FILES) return;
      for await (var entry of dir.values()) {
        var childRel = rel ? rel + "/" + entry.name : entry.name;
        if (entry.kind === "directory") {
          if (SKIP_DIR_RE.test(entry.name)) continue;
          await walk(entry, childRel, depth + 1);
        } else if (IMPORT_RE.test(entry.name)) {
          try {
            var file = await entry.getFile();
            if (file.size > MAX_IMPORT_BYTES) throw new Error("文件超过 8MB");
            items.push({ title: titleFromRel(childRel), content: await file.text() });
          } catch (err) {
            failures.push(childRel + "：" + (err.message || err));
          }
          setSaveState("saving", "读取 " + items.length + " 篇…");
          if (items.length >= MAX_IMPORT_FILES) return;
        }
      }
    }
    try {
      await walk(root, "", 0);
    } catch (err) {
      failures.push((err.message || String(err)));
    }
    if (!items.length && !failures.length) {
      setSaveState("ready", "没有可导入的文件");
      global.XUI.ui.toast("这个文件夹里没有 .md / .markdown 文件", { type: "warn" });
      return;
    }
    await finishImport(items, failures, root.name || "本地文件夹");
  }

  function pickFilesFallback() {
    var input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    input.accept = ".md,.markdown,.mdown,.mkd,text/markdown";
    input.setAttribute("webkitdirectory", "");
    input.style.display = "none";
    document.body.appendChild(input);
    input.addEventListener("change", function () {
      var files = Array.prototype.slice.call(input.files || []);
      document.body.removeChild(input);
      handleFileList(files);
    });
    input.click();
  }

  async function handleFileList(files) {
    var list = (files || []).filter(function (f) { return IMPORT_RE.test(f.name); });
    if (!list.length) {
      global.XUI.ui.toast("没有找到 Markdown 文件（支持 .md / .markdown）", { type: "warn" });
      return;
    }
    setSaveState("saving", "读取 " + list.length + " 个文件…");
    var items = [];
    var failures = [];
    for (var i = 0; i < list.length; i += 1) {
      try {
        if (list[i].size > MAX_IMPORT_BYTES) throw new Error("文件超过 8MB");
        items.push({
          title: titleFromRel(list[i].webkitRelativePath || list[i].name),
          content: await list[i].text()
        });
      } catch (err) {
        failures.push(list[i].name + "：" + (err.message || err));
      }
    }
    await finishImport(items, failures, "拖入 / 选择的文件");
  }

  async function finishImport(items, failures, sourceLabel) {
    if (!items.length) {
      setSaveState("error", "导入失败");
      global.XUI.ui.toast("没有成功读取任何文件" + (failures.length ? "：" + failures[0] : ""), { type: "error", duration: 7000 });
      return;
    }
    try {
      var created = await global.XMarkStore.importDocs(items);
      if (library) library.render(global.XMarkStore.listDocs(), state.doc && state.doc.id);
      paintStorage();
      setSaveState("saved", "已导入 " + created.length + " 篇");
      global.XUI.ui.toast(
        "已从「" + sourceLabel + "」导入 " + created.length + " 篇" + (failures.length ? "（" + failures.length + " 个失败）" : ""),
        { type: failures.length ? "warn" : "success", duration: 5000 }
      );
      if (failures.length) console.warn("[app] 导入失败清单：", failures);
      if (created.length) await openDoc(created[0].id);
      if (global.XMarkHost.state.kind === "xshell" && global.XMarkHost.hasPerm("notify")) {
        global.XMarkHost.notify("导入完成", created.length + " 篇 Markdown 已加入文档库").catch(function () {});
      }
    } catch (err) {
      setSaveState("error", "写入失败");
      global.XUI.ui.toast("导入写入失败：" + (err.message || err), { type: "error", duration: 7000 });
    }
  }

  function importFolder() {
    var host = global.XMarkHost;
    if (host.state.kind === "xshell" && host.has("fs.dir.pick")) return importFromShell();
    return importFromBrowserFS();
  }

  /* ---------------- 导出 ---------------- */

  function safeFileName(name) {
    return String(name || "note").replace(/[\\/:*?"<>|]+/g, "-").replace(/\s+/g, " ").trim().slice(0, 80) || "note";
  }

  function downloadFile(name, text, mime) {
    try {
      var blob = new Blob([text], { type: mime || "text/plain;charset=utf-8" });
      var url = URL.createObjectURL(blob);
      var a = document.createElement("a");
      a.href = url;
      a.download = name;
      a.style.display = "none";
      document.body.appendChild(a);
      a.click();
      setTimeout(function () {
        URL.revokeObjectURL(url);
        if (a.parentNode) a.parentNode.removeChild(a);
      }, 1500);
      return true;
    } catch (err) {
      console.error("[app] 下载失败：", err);
      return false;
    }
  }

  async function backupToShell(name, text) {
    if (global.XMarkHost.state.kind !== "xshell") return null;
    try {
      await global.XMarkStore.writeExport(name, text);
      return true;
    } catch (err) {
      return null;
    }
  }

  var EXPORT_CSS = [
    ":root{color-scheme:light}",
    "*{box-sizing:border-box}",
    "body{margin:0;background:#fff;color:#1a1d23;font:16px/1.75 -apple-system,BlinkMacSystemFont,'Segoe UI','Microsoft YaHei UI','PingFang SC',sans-serif}",
    "article{max-width:760px;margin:0 auto;padding:48px 24px 96px}",
    "h1,h2,h3,h4{line-height:1.3;font-weight:650;margin:1.6em 0 .6em}",
    "h1{font-size:1.9em;border-bottom:1px solid #e6e8ec;padding-bottom:.3em}",
    "h2{font-size:1.45em;border-bottom:1px solid #eef0f3;padding-bottom:.25em}",
    "p,ul,ol,blockquote,table,pre{margin:0 0 1em}",
    "a{color:#b34012;text-decoration:none;border-bottom:1px solid rgba(179,64,18,.25)}",
    "blockquote{border-left:3px solid #d7dbe2;background:#f8f9fb;padding:.6em 1em;color:#4a5261;border-radius:0 6px 6px 0}",
    "code{font:.9em/1.6 'Cascadia Mono',Consolas,monospace;background:#f2f4f7;border:1px solid #e6e8ec;border-radius:4px;padding:.1em .35em}",
    "pre{background:#f7f8fa;border:1px solid #e6e8ec;border-radius:8px;padding:14px 16px;overflow:auto}",
    "pre code{background:none;border:0;padding:0}",
    "table{border-collapse:collapse;width:100%;font-size:.94em}",
    "th,td{border:1px solid #e2e5ea;padding:8px 12px;text-align:left}",
    "th{background:#f4f6f9;font-weight:600}",
    "img{max-width:100%;border-radius:6px}",
    "hr{border:0;border-top:1px solid #e6e8ec;margin:2em 0}",
    ".xnote-math{margin:1em 0;overflow-x:auto;overflow-y:hidden}",
    ".xnote-math math{font-size:1.05em}",
    "svg{max-width:100%;height:auto}",
    ".hljs-comment,.hljs-quote{color:#6b7280}",
    ".hljs-keyword,.hljs-selector-tag,.hljs-literal{color:#b34012}",
    ".hljs-string,.hljs-attr,.hljs-template-variable{color:#0b7a4b}",
    ".hljs-number,.hljs-built_in,.hljs-symbol{color:#1e6ce0}",
    ".hljs-title,.hljs-section{color:#7c3aed;font-weight:600}",
    "input[type=checkbox]{margin-right:.4em}",
    "@media print{article{max-width:none;padding:0}}"
  ].join("\n");

  /**
   * 从编辑器渲染后的 DOM 抽一份干净正文：
   *   - 去掉编辑标记（标题的 #、代码围栏、公式的 $ 只属于编辑态）；
   *   - 公式交给本地 KaTeX 输出 MathML（自包含，不依赖 KaTeX 字体文件）；
   *   - 代码高亮 / 表格 / Mermaid SVG 原样保留。
   */
  function renderedBodyHTML() {
    var root = global.XMarkEditor.getRenderedRoot ? global.XMarkEditor.getRenderedRoot() : null;
    if (!root) return "";
    var clone = root.cloneNode(true);
    var strip = function (sel) {
      Array.prototype.forEach.call(clone.querySelectorAll(sel), function (n) {
        if (n.parentNode) n.parentNode.removeChild(n);
      });
    };
    strip('.vditor-ir__marker, [data-type$="-open-marker"], [data-type$="-close-marker"], .vditor-copy, textarea, .vditor-tooltipped');

    Array.prototype.forEach.call(clone.querySelectorAll(".language-math[data-math]"), function (node) {
      var tex = node.getAttribute("data-math") || "";
      var display = node.tagName === "DIV" || !!node.querySelector(".katex-display");
      var holder = document.createElement(display ? "div" : "span");
      holder.className = "xnote-math";
      try {
        holder.innerHTML = global.katex.renderToString(tex, { output: "mathml", displayMode: display, throwOnError: false });
      } catch (err) {
        holder.textContent = tex;
      }
      if (node.parentNode) node.parentNode.replaceChild(holder, node);
    });

    // 公式预览之前被包在 pre 里：换成 div，避免 pre 的等宽排版
    Array.prototype.forEach.call(clone.querySelectorAll("pre"), function (pre) {
      pre.removeAttribute("style");
      if (!pre.querySelector("math")) return;
      var div = document.createElement("div");
      div.className = "xnote-math-block";
      div.innerHTML = pre.innerHTML;
      if (pre.parentNode) pre.parentNode.replaceChild(div, pre);
    });

    strip('script, style, span[style*="position:absolute"], span[style*="position: absolute"]');
    Array.prototype.forEach.call(clone.querySelectorAll('input[type="checkbox"]'), function (box) { box.disabled = true; });

    var attrs = ["contenteditable", "spellcheck", "placeholder", "data-block", "data-node-id", "data-type", "data-marker", "data-newline", "data-render", "data-math", "data-processed", "aria-hidden", "tabindex"];
    [clone].concat(Array.prototype.slice.call(clone.querySelectorAll("*"))).forEach(function (el) {
      attrs.forEach(function (a) { el.removeAttribute(a); });
      // SVG 内部的 id 被 <use>/marker 引用，不能删；其它元素的编辑器 id 无所谓
      var inSvg = el.closest && el.closest("svg");
      if (!inSvg) el.removeAttribute("id");
      var cls = el.getAttribute ? el.getAttribute("class") : null;
      if (cls) {
        var kept = cls.split(/\s+/).filter(function (c) { return c && !/^(vditor-|protyle-)/.test(c); });
        if (kept.length) el.setAttribute("class", kept.join(" "));
        else el.removeAttribute("class");
      }
    });
    return clone.innerHTML;
  }

  function buildStandaloneHTML(title) {
    var body = renderedBodyHTML();
    if (!body) {
      try { body = global.XMarkEditor.getHTML(); } catch (err) { body = ""; }
    }
    if (!body) body = "<pre>" + escapeHtml(state.content) + "</pre>";
    return [
      "<!doctype html>",
      '<html lang="zh-CN"><head><meta charset="utf-8">',
      '<meta name="viewport" content="width=device-width,initial-scale=1">',
      "<title>" + escapeHtml(title) + "</title>",
      "<style>" + EXPORT_CSS + "</style>",
      "</head><body><article>",
      body,
      "</article></body></html>"
    ].join("\n");
  }

  async function exportMarkdown() {
    if (!state.doc) return;
    var name = safeFileName(state.doc.title) + ".md";
    downloadFile(name, state.content, "text/markdown;charset=utf-8");
    var backup = await backupToShell(name, state.content);
    global.XUI.ui.toast("已导出 " + name + (backup ? "，并备份到私有目录 exports/" : ""), { type: "success" });
  }

  async function exportHTML() {
    if (!state.doc) return;
    var name = safeFileName(state.doc.title) + ".html";
    var html = buildStandaloneHTML(state.doc.title);
    downloadFile(name, html, "text/html;charset=utf-8");
    var backup = await backupToShell(name, html);
    global.XUI.ui.toast("已导出 " + name + (backup ? "，并备份到私有目录 exports/" : ""), { type: "success" });
  }

  function printDoc() {
    closeFind(true);
    setTimeout(function () { global.print(); }, 60);
  }

  async function copyMarkdown() {
    if (!state.doc) return;
    try {
      await global.XMarkHost.clipboardWrite(state.content);
      global.XUI.ui.toast("Markdown 已复制到剪贴板", { type: "success" });
    } catch (err) {
      global.XUI.ui.toast("复制失败：" + (err.message || err), { type: "error" });
    }
  }

  async function copyHTML() {
    if (!state.doc) return;
    var html = buildStandaloneHTML(state.doc.title);
    try {
      await global.XMarkHost.clipboardWrite(html);
      global.XUI.ui.toast("HTML 已复制到剪贴板", { type: "success" });
    } catch (err) {
      global.XUI.ui.toast("复制失败：" + (err.message || err), { type: "error" });
    }
  }

  function exportMenu(anchor) {
    var rect = anchor && anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : { left: 240, bottom: 120 };
    global.XUI.ui.menu([
      { label: "导出 Markdown（.md）", onClick: exportMarkdown },
      { label: "导出独立 HTML（.html）", onClick: exportHTML },
      { label: "打印 / 另存为 PDF", onClick: printDoc },
      { separator: true },
      { label: "复制 Markdown", onClick: copyMarkdown },
      { label: "复制 HTML", onClick: copyHTML }
    ], rect.left, rect.bottom + 4);
  }

  /* ---------------- 查找 / 替换 ---------------- */

  function findRoot() {
    return global.XMarkEditor.getSearchRoot ? global.XMarkEditor.getSearchRoot() : null;
  }

  function collectRanges(root, query) {
    var ranges = [];
    if (!root || !query) return ranges;
    var needle = query.toLowerCase();
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: function (node) {
        if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
        var parent = node.parentElement;
        if (parent && /^(SCRIPT|STYLE)$/.test(parent.tagName)) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    var node = walker.nextNode();
    while (node) {
      var text = node.nodeValue;
      var hay = text.toLowerCase();
      var idx = hay.indexOf(needle);
      var guard = 0;
      while (idx >= 0 && guard < 500) {
        var range = document.createRange();
        range.setStart(node, idx);
        range.setEnd(node, idx + query.length);
        ranges.push(range);
        guard += 1;
        idx = hay.indexOf(needle, idx + query.length);
      }
      if (ranges.length > 3000) break;
      node = walker.nextNode();
    }
    return ranges;
  }

  function clearHighlights() {
    if (global.CSS && global.CSS.highlights) {
      global.CSS.highlights.delete("xnote-find");
      global.CSS.highlights.delete("xnote-find-current");
    }
  }

  function paintHighlights() {
    if (!(global.CSS && global.CSS.highlights && global.Highlight)) return false;
    clearHighlights();
    if (!state.find.ranges.length) return true;
    try {
      var all = new global.Highlight();
      state.find.ranges.forEach(function (r) { all.add(r); });
      global.CSS.highlights.set("xnote-find", all);
      var current = state.find.ranges[state.find.current];
      if (current) {
        var one = new global.Highlight();
        one.add(current);
        global.CSS.highlights.set("xnote-find-current", one);
      }
      return true;
    } catch (err) {
      return false;
    }
  }

  function scrollRangeIntoView(range) {
    if (!range) return;
    try {
      var rect = range.getBoundingClientRect();
      var scroller = global.XMarkEditor.getScroller ? global.XMarkEditor.getScroller() : null;
      if (scroller && scroller.scrollBy) {
        if (rect.top < 120 || rect.bottom > global.innerHeight - 80) {
          scroller.scrollBy({ top: rect.top - global.innerHeight * 0.35, behavior: "smooth" });
        }
      }
    } catch (err) { /* 忽略 */ }
  }

  function updateFind(scroll) {
    var input = $("findInput");
    var query = input ? input.value : "";
    state.find.query = query;
    state.find.ranges = query ? collectRanges(findRoot(), query) : [];
    if (state.find.current >= state.find.ranges.length) state.find.current = state.find.ranges.length ? 0 : -1;
    if (state.find.current < 0 && state.find.ranges.length) state.find.current = 0;
    paintHighlights();
    if (state.find.ranges.length && scroll !== false) scrollRangeIntoView(state.find.ranges[state.find.current]);
    if ($("findCount")) {
      $("findCount").textContent = state.find.ranges.length
        ? (state.find.current + 1) + "/" + state.find.ranges.length
        : "0/0";
      $("findCount").classList.toggle("is-empty", !state.find.ranges.length);
    }
  }

  function openFind(replace) {
    var panel = $("findPanel");
    if (!panel) return;
    panel.hidden = false;
    state.find.open = true;
    var toggle = $("findToggleReplace");
    if (replace) {
      $("replaceRow").hidden = false;
      if (toggle) toggle.setAttribute("aria-expanded", "true");
      state.find.replace = true;
    }
    var selected = "";
    try {
      selected = String(global.getSelection ? global.getSelection().toString() : "").trim();
    } catch (e) { selected = ""; }
    if (selected && selected.length < 200 && !/\n/.test(selected)) {
      $("findInput").value = selected;
    }
    updateFind();
    setTimeout(function () {
      $("findInput").focus();
      $("findInput").select();
    }, 30);
  }

  function closeFind(force) {
    var panel = $("findPanel");
    if (!panel) return;
    if (!state.find.open && !force) return;
    panel.hidden = true;
    state.find.open = false;
    state.find.replace = false;
    clearHighlights();
    if ($("replaceRow")) $("replaceRow").hidden = true;
    if ($("findToggleReplace")) $("findToggleReplace").setAttribute("aria-expanded", "false");
    if (force !== true) global.XMarkEditor.focus();
  }

  function gotoMatch(delta) {
    if (!state.find.ranges.length) {
      updateFind(false);
      return;
    }
    state.find.current = (state.find.current + delta + state.find.ranges.length) % state.find.ranges.length;
    paintHighlights();
    if (!paintHighlights()) {
      // 没有 CSS Highlight API：退化成原生选区
      try {
        var sel = global.getSelection();
        sel.removeAllRanges();
        sel.addRange(state.find.ranges[state.find.current]);
      } catch (e) { /* 忽略 */ }
    }
    scrollRangeIntoView(state.find.ranges[state.find.current]);
    if ($("findCount")) $("findCount").textContent = (state.find.current + 1) + "/" + state.find.ranges.length;
  }

  function replaceCurrent() {
    var range = state.find.ranges[state.find.current];
    if (!range) return;
    var replacement = $("replaceInput").value;
    try {
      var sel = global.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      var ok = document.execCommand("insertText", false, replacement);
      if (!ok) {
        range.deleteContents();
        var node = document.createTextNode(replacement);
        range.insertNode(node);
      }
    } catch (err) {
      global.XUI.ui.toast("替换失败：" + (err.message || err), { type: "error" });
      return;
    }
    state.content = global.XMarkEditor.getValue();
    state.dirty = true;
    setSaveState("dirty", "未保存");
    updateStats(state.content);
    scheduleSave();
    setTimeout(function () { updateFind(true); }, 60);
  }

  function replaceAll() {
    var query = state.find.query;
    var replacement = $("replaceInput").value;
    if (!query) return;
    var content = state.content;
    var lower = content.toLowerCase();
    var needle = query.toLowerCase();
    var out = "";
    var from = 0;
    var count = 0;
    while (true) {
      var idx = lower.indexOf(needle, from);
      if (idx < 0) break;
      out += content.slice(from, idx) + replacement;
      from = idx + query.length;
      count += 1;
      if (count > 10000) break;
    }
    out += content.slice(from);
    if (!count) {
      global.XUI.ui.toast("没有找到要替换的内容", { type: "warn" });
      return;
    }
    state.content = out;
    global.XMarkEditor.setValue(out);
    state.dirty = true;
    setSaveState("dirty", "未保存");
    updateStats(out);
    scheduleSave();
    updateFind(false);
    // Vditor 的 setValue 是异步重渲染：等 DOM 稳定后再算一次命中数，否则计数会停在旧值
    global.setTimeout(function () { if (state.find.open) updateFind(false); }, 260);
    global.XUI.ui.toast("已替换 " + count + " 处", { type: "success" });
  }

  /* ---------------- 远端存储：云同步 + 图床 ---------------- */

  var SYNC_IDLE_MS = 2500;
  var AUTO_SYNC_GAP_MS = 30000;
  var syncTimer = null;
  var syncRunning = null;
  var lastAutoSyncAt = 0;
  var lastSyncAt = 0;
  var HTTP_SCHEME = "http";
  var ENC_CREDENTIAL_ID = "xnote-enc";
  var WEBDAV_CREDENTIAL_ID = "xnote-webdav";
  var COS_CREDENTIAL_ID = "xnote-cos";
  /** 「不保存到本机」时，密钥只活在这个对象里：调用方通过 remoteCfg() 与磁盘上的设置合并使用。 */
  var volatileRemote = { davPass: "", cosId: "", cosKey: "", encPass: "" };
  var SECRET_FIELDS = { setDavPass: "davPass", setCosId: "cosId", setCosKey: "cosKey", setEncPass: "encPass" };

  /** 把设置里的 remote 收敛成 XMarkRemote 认识的配置；缺关键字段就返回 null（= 不配置、不发请求）。 */
  function remoteCfg() {
    var r = (state.settings && state.settings.remote) || {};
    if (r.kind === "webdav") {
      if (!r.webdav || !r.webdav.baseUrl) return null;
      if (r.webdav.shell) {
        return {
          kind: "webdav",
          scheme: r.webdav.scheme === HTTP_SCHEME ? HTTP_SCHEME : "https",
          baseUrl: r.webdav.baseUrl,
          user: r.webdav.user,
          root: r.webdav.root || "xnote",
          shell: true,
          credentialId: "xnote-webdav"
        };
      }
      return {
        kind: "webdav",
        scheme: r.webdav.scheme === HTTP_SCHEME ? HTTP_SCHEME : "https",
        baseUrl: r.webdav.baseUrl,
        user: r.webdav.user,
        pass: r.webdav.pass || volatileRemote.davPass,
        root: r.webdav.root || "xnote"
      };
    }
    if (r.kind === "cos") {
      var c = r.cos || {};
      if (c.shell) {
        if (!c.bucket || !c.region) return null;
        return {
          kind: "cos",
          scheme: "https",
          bucket: c.bucket,
          region: c.region,
          prefix: c.prefix || "xnote",
          domain: c.domain || "",
          shell: true,
          credentialId: "xnote-cos"
        };
      }
      var cosId = c.secretId || volatileRemote.cosId;
      var cosKey = c.secretKey || volatileRemote.cosKey;
      if (!c.bucket || !c.region || !cosId || !cosKey) return null;
      return {
        kind: "cos",
        scheme: "https",
        bucket: c.bucket,
        region: c.region,
        prefix: c.prefix || "xnote",
        secretId: cosId,
        secretKey: cosKey,
        domain: c.domain || ""
      };
    }
    return null;
  }

  /** 图床只支持「能给出公开 URL」的后端：目前就是 COS（WebDAV 取决于服务端是否公开读）。 */
  function imageCfg() {
    var cfg = remoteCfg();
    if (!cfg || cfg.kind !== "cos") return null;
    return Object.assign({}, cfg, {
      prefix: (state.settings.remote.cos.imagePrefix || "md-img"),
      domain: state.settings.remote.cos.domain || ""
    });
  }

  function hasRemote() { return !!remoteCfg(); }

  function shellEncReady() {
    return !!(global.XMarkHost &&
      typeof global.XMarkHost.credentialReady === "function" &&
      global.XMarkHost.credentialReady());
  }

  /** 冲突副本是 sync.js 生成的普通文档，标题形如「原文 (冲突 20261202-1830)」——用标题识别，不额外存状态。 */
  function conflictDocs() {
    return global.XMarkStore.listDocs().filter(function (d) {
      return /[（(]冲突 /.test(String((d && d.title) || ""));
    });
  }

  /** 设置面板与状态栏共用的一行摘要：远端 / 上次同步 / 设备 / 冲突数。 */
  function syncStateLine(st) {
    var parts = [remoteLabel()];
    var at = (st && st.lastSyncAt) || lastSyncAt;
    if (at) parts.push("上次同步 " + formatClock(at));
    if (st && st.deviceId) parts.push("设备 " + shortId(st.deviceId));
    var conflicts = conflictDocs().length;
    if (conflicts) parts.push("冲突副本 " + conflicts);
    return parts.join(" · ");
  }

  /** 只看冲突副本：把文档库搜索词设成「冲突」，比弹一个一次性列表更好用（可继续搜索/编辑/删除）。 */
  function showConflicts() {
    var list = conflictDocs();
    if (!list.length) {
      if (global.XUI && global.XUI.ui) global.XUI.ui.toast("没有冲突副本", { type: "info" });
      return;
    }
    var sidebar = $("sidebar");
    if (sidebar && sidebar.classList.contains("is-hidden")) toggleSidebar();
    var box = $("docSearch");
    if (box) {
      box.value = "冲突";
      try { box.dispatchEvent(new Event("input", { bubbles: true })); } catch (err) { /* 忽略 */ }
      if ($("docSearchClear")) $("docSearchClear").hidden = false;
    }
  }

  function remoteLabel() {
    var r = (state.settings && state.settings.remote) || {};
    if (r.kind === "webdav") return "WebDAV · " + (r.webdav.baseUrl || "未填写");
    if (r.kind === "cos") return "COS · " + (r.cos.bucket || "未填写");
    return "未配置";
  }

  function two(n) { return (n < 10 ? "0" : "") + n; }

  /** 图片 key：日期分层 + 随机串，天然避开同名覆盖，也让「按天清理」成为可能。 */
  function imageKey(name) {
    var d = new Date();
    var ext = (/\.([a-z0-9]{2,5})$/i.exec(String(name || "")) || [])[1] || "png";
    var safe = String(name || "image").replace(/[^A-Za-z0-9._-]+/g, "-").slice(-40).replace(/^-+/, "") || "image";
    return d.getFullYear() + "/" + two(d.getMonth() + 1) + "/" + two(d.getDate()) + "/" +
      Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8) + "." + ext.toLowerCase();
  }

  /**
   * 粘贴/拖入的图片：配置了 COS 就传上去换外链，否则返回 null 让 editor.js 走原来的 data URL 内嵌。
   * 这条路径让 .md 不再被 base64 撑大（3MB 图会变成 4MB 文本，每次自动保存都要整篇重写）。
   */
  function uploadImageFromEditor(file) {
    var cfg = imageCfg();
    if (!cfg || !global.XMarkRemote) return Promise.resolve(null);
    var key = imageKey(file && file.name);
    return global.XMarkRemote.put(cfg, key, file, (file && file.type) || "image/png").then(function (res) {
      if (!res.ok) {
        var err = new Error(res.message || "图片上传失败");
        err.code = res.code;
        throw err;
      }
      return global.XMarkRemote.url(cfg, key);
    });
  }

  /** 设置面板里的冲突副本列表：最多列 5 条，点一下直接打开那篇。 */
  function paintConflictList() {
    var box = $("conflictList");
    if (!box) return;
    var list = conflictDocs();
    box.textContent = "";
    if (!list.length) {
      var empty = document.createElement("span");
      empty.className = "xui-field-hint";
      empty.textContent = "没有冲突副本。";
      box.appendChild(empty);
      return;
    }
    list.slice(0, 5).forEach(function (doc) {
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "xui-btn is-sm is-ghost app-conflict-item";
      btn.textContent = doc.title;
      btn.title = "打开这篇冲突副本";
      btn.addEventListener("click", function () { openDoc(doc.id); });
      box.appendChild(btn);
    });
    if (list.length > 5) {
      var more = document.createElement("button");
      more.type = "button";
      more.className = "xui-btn is-sm is-ghost";
      more.textContent = "还有 " + (list.length - 5) + " 篇…";
      more.addEventListener("click", showConflicts);
      box.appendChild(more);
    }
  }

  /** 同步后刷新「设置 → 远端与同步」那几行（对话框没开就什么都不做）。 */
  function refreshSyncPanel() {
    var el = $("syncStateText");
    if (!el) return;
    global.XMarkStore.loadSyncState().then(function (st) {
      el.textContent = syncStateLine(st);
      paintConflictList();
    }).catch(function () { /* 读不到就保持原样 */ });
  }

  /* ------- 同步执行 ------- */

  function syncDocsAdapter() {
    return {
      list: function () { return global.XMarkStore.listDocs(); },
      read: function (id) { return global.XMarkStore.readDoc(id); },
      apply: async function (meta, content) {
        var next = Object.assign({}, meta, {
          excerpt: global.XMarkStore.deriveExcerpt(content),
          words: global.XMarkStore.stats(content).words,
          updatedAt: meta.updatedAt || Date.now(),
          createdAt: meta.createdAt || Date.now()
        });
        await global.XMarkStore.restoreDoc(next, content);
      },
      remove: function (id) { return global.XMarkStore.deleteDoc(id); },
      copy: function (title, content) { return global.XMarkStore.createDoc(title, content); }
    };
  }

  /**
   * 删除墓碑：远端不知道「这篇是被删了还是从没同步过」，所以删之前先把指纹记下来。
   * 没有墓碑时另一台设备会把删除当成「初次同步」，把文档又拉回来。
   */
  async function recordTombstone(id, content) {
    if (!global.XMarkSync) return;
    try {
      var st = await global.XMarkStore.loadSyncState();
      var hash = "";
      try { hash = await global.XMarkSync.contentHash(content == null ? "" : content); } catch (err) { hash = ""; }
      var cutoff = Date.now() - 7 * 24 * 3600 * 1000;
      st.tombstones = (st.tombstones || []).filter(function (t) { return t.id !== id && t.deletedAt >= cutoff; });
      st.tombstones.push({ id: id, deletedAt: Date.now(), hash: hash });
      delete st.docs[id];
      await global.XMarkStore.saveSyncState(st);
    } catch (err) {
      global.console.warn("[app] 记录删除墓碑失败：", err);
    }
  }

  async function dropTombstone(id) {
    if (!global.XMarkSync) return;
    try {
      var st = await global.XMarkStore.loadSyncState();
      var before = (st.tombstones || []).length;
      st.tombstones = (st.tombstones || []).filter(function (t) { return t.id !== id; });
      if (st.tombstones.length !== before) await global.XMarkStore.saveSyncState(st);
    } catch (err) { /* 忽略 */ }
  }

  function paintSyncState(kind, text) {
    var el = $("statSync");
    if (!el) return;
    var fallback = kind === "off" ? "未配置同步" : kind === "syncing" ? "同步中…" : kind === "ok" ? "已同步" : kind === "error" ? "同步失败" : "同步";
    var label = text || fallback;
    el.textContent = label;
    el.title = label + (lastSyncAt ? " · 上次同步 " + formatClock(lastSyncAt) : "") + "（点一下立即同步 · 设置里可改远端）";
    el.className = "xui-status-item app-status-btn app-status-sync" +
      (kind === "error" ? " is-error" : kind === "ok" ? " is-ok" : "");
    el.disabled = kind === "syncing";
  }

  function syncPhaseText(phase) {
    if (phase === "pull-index") return "读取远端索引…";
    if (phase === "push-index") return "写回远端索引…";
    return "同步中…";
  }

  /**
   * 单次同步（前台命令面板 / 状态栏 / 自动同步共用）。
   * silent=true 时不弹「已是最新」这类打扰提示，只在失败与冲突时说话。
   */
  function runSync(options) {
    options = options || {};
    var ui = global.XUI && global.XUI.ui;
    var cfg = remoteCfg();
    if (!cfg) {
      paintSyncState("off", "未配置同步");
      if (!options.silent && ui) ui.toast("还没配置远端存储：设置 → 远端与同步", { type: "info" });
      return Promise.resolve(null);
    }
    if (!global.XMarkSync || !global.XMarkRemote) {
      if (ui) ui.toast("同步模块未加载（缺少 js/remote.js 或 js/sync.js）", { type: "error" });
      return Promise.resolve(null);
    }
    if (syncRunning) return syncRunning;

    paintSyncState("syncing", "同步中…");
    var encCfg = Object.assign({ enabled: false, passphrase: "" }, state.settings.remote.enc);
    syncRunning = (async function () {
      var syncState = await global.XMarkStore.loadSyncState();
      var engine = global.XMarkSync.create({
        remote: global.XMarkRemote,
        cfg: { kind: cfg.kind, webdav: cfg, cos: cfg, enc: encCfg },
        docs: syncDocsAdapter(),
        getState: function () { return syncState; },
        saveState: function (next) {
          syncState = next;
          return global.XMarkStore.saveSyncState(next);
        },
        onProgress: function (phase) { paintSyncState("syncing", syncPhaseText(phase)); }
      });
      var result = await engine.run();
      if (!result) return null;
      if (!result.ok) {
        paintSyncState("error", "同步失败");
        if (ui) ui.toast("同步失败：" + (result.message || result.code || "未知错误"), { type: "error", duration: 9000 });
        return result;
      }
      var parts = [];
      if (result.pushed) parts.push("上传 " + result.pushed);
      if (result.pulled) parts.push("下载 " + result.pulled);
      if (result.deleted) parts.push("删除 " + result.deleted);
      if (result.conflicts) parts.push("冲突 " + result.conflicts);
      var summary = parts.length ? parts.join(" · ") : "已是最新";
      lastSyncAt = Date.now();
      paintSyncState("ok", "同步：" + summary);
      if (library) library.render(global.XMarkStore.listDocs(), state.doc && state.doc.id);
      paintStorage();
      refreshSyncPanel();
      if (result.conflicts && ui) {
        ui.toast("发现 " + result.conflicts + " 处冲突：你的版本保留，另一版存成了「冲突副本」文档", {
          type: "warn",
          duration: 15000,
          actionLabel: "查看冲突副本",
          onAction: showConflicts
        });
      } else if (!options.silent && ui) {
        ui.toast("同步完成：" + summary, { type: "success" });
      }
      // 打开着的这篇被远端更新过：用户没在输入就换上新内容，否则只提示
      if (state.doc && result.pulledIds.indexOf(state.doc.id) >= 0) {
        if (state.dirty) {
          if (ui) ui.toast("当前文档在远端有新版本，保存后重新打开即可看到", { type: "info", duration: 9000 });
        } else {
          await openDoc(state.doc.id, { force: true });
        }
      }
      return result;
    })().catch(function (err) {
      paintSyncState("error", "同步失败");
      if (ui) ui.toast("同步失败：" + (err.message || err), { type: "error", duration: 9000 });
      return null;
    }).then(function (result) {
      syncRunning = null;
      return result;
    });
    return syncRunning;
  }

  /** 自动同步：保存后等一下再跑，避免每次按键都触发一轮网络往返。 */
  function scheduleAutoSync() {
    if (!state.settings || !state.settings.remote.autoSync) return;
    if (!remoteCfg()) return;
    if (syncRunning) return;
    // 节流：30 秒内已经自动同步过就跳过（手动「立即同步」不受影响）
    if (Date.now() - lastAutoSyncAt < AUTO_SYNC_GAP_MS) return;
    clearTimeout(syncTimer);
    syncTimer = setTimeout(function () {
      lastAutoSyncAt = Date.now();
      runSync({ silent: true });
    }, SYNC_IDLE_MS);
  }

  /* ------- 设置面板：远端与同步 ------- */

  var EMPTY_REMOTE = {
    kind: "none",
    webdav: { scheme: "https", baseUrl: "", user: "", pass: "", root: "xnote", shell: false },
    cos: { bucket: "", region: "", prefix: "xnote", imagePrefix: "md-img", domain: "", secretId: "", secretKey: "", shell: false },
    enc: { enabled: false, passphrase: "", shell: false },
    remember: true,
    autoSync: false
  };

  function remoteField(id, label, value, opts) {
    opts = opts || {};
    var type = opts.type || "text";
    return '<div class="xui-field"><label class="xui-field-label" for="' + id + '">' + escapeHtml(label) + "</label>" +
      '<input class="xui-input" id="' + id + '" type="' + type + '" value="' + escapeHtml(value == null ? "" : value) +
      '" placeholder="' + escapeHtml(opts.placeholder || "") + '" autocomplete="off" spellcheck="false"' +
      (type === "password" ? ' data-secret="1"' : "") + " />" +
      (opts.hint ? '<span class="xui-field-hint">' + escapeHtml(opts.hint) + "</span>" : "") +
      "</div>";
  }

  function remoteSettingsHtml() {
    var r = (state.settings && state.settings.remote) || EMPTY_REMOTE;
    var w = r.webdav || EMPTY_REMOTE.webdav;
    var c = r.cos || EMPTY_REMOTE.cos;
    var enc = r.enc || EMPTY_REMOTE.enc;
    var kind = r.kind || "none";
    var volatileHint = r.remember === false ? "（密钥未保存到本机，重启后需重新填写）" : "";
    return [
      '<section class="app-settings-section">',
        '<h4 class="app-settings-title">远端与同步</h4>',
        '<div class="app-settings-grid">',
          '<div class="xui-field"><label class="xui-field-label" for="setRemoteKind">类型</label>',
            '<select class="xui-select" id="setRemoteKind">',
              '<option value="none"' + (kind === "none" ? " selected" : "") + ">不使用（纯本机）</option>",
              '<option value="webdav"' + (kind === "webdav" ? " selected" : "") + ">WebDAV</option>",
              '<option value="cos"' + (kind === "cos" ? " selected" : "") + ">腾讯云 COS</option>",
            "</select>",
            '<span class="xui-field-hint">默认「不使用」：不配置就完全不会发出网络请求。图片外链只有 COS 支持。</span>',
          "</div>",
          '<div class="xui-field"><span class="xui-field-label">状态</span>',
            '<b id="syncStateText">' + escapeHtml(remoteLabel()) + "</b>",
            '<span class="xui-field-hint" id="syncEncHint">' + (enc.enabled ? "端到端加密：已开启（远端只存密文）" : "端到端加密：未开启") + escapeHtml(volatileHint) + "</span>",
          "</div>",
          '<div class="xui-field"><span class="xui-field-label">冲突副本</span>',
            '<div class="app-conflict-list" id="conflictList"></div>',
            '<span class="xui-field-hint">两端都改同一篇时，你的版本保留，另一版变成这里的一篇文档；点开可以逐段取舍。</span>',
          "</div>",
        "</div>",
        '<div class="app-remote-panel" data-remote-panel="webdav"' + (kind === "webdav" ? "" : " hidden") + ">",
          '<div class="app-settings-grid">',
            '<div class="xui-field"><label class="xui-field-label" for="setDavBase">服务地址</label>',
              '<input class="xui-input" id="setDavBase" type="text" value="' + escapeHtml(w.baseUrl) + '" placeholder="主机/路径（不带协议）" autocomplete="off" spellcheck="false" />',
              '<span class="xui-field-hint">例如自建 Nextcloud 的 WebDAV 根路径；协议用下面这一栏选。</span>',
            "</div>",
            '<div class="xui-field"><label class="xui-field-label" for="setDavScheme">协议</label>',
              '<select class="xui-select" id="setDavScheme">',
                '<option value="https"' + (w.scheme !== HTTP_SCHEME ? " selected" : "") + ">https</option>",
                '<option value="http"' + (w.scheme === HTTP_SCHEME ? " selected" : "") + ">http</option>",
              "</select>",
            "</div>",
            remoteField("setDavUser", "用户名", w.user),
            remoteField("setDavPass", "密钥", w.shell ? "" : w.pass, {
              type: "password",
              hint: w.shell
                ? "已由壳密钥管理；输入新密钥会更新到壳密钥。"
                : "只存在本机；不会写进导出文件与日志。"
            }),
          "</div>",
        "</div>",
        '<div class="app-remote-panel" data-remote-panel="cos"' + (kind === "cos" ? "" : " hidden") + ">",
          '<div class="app-settings-grid">',
            remoteField("setCosBucket", "存储桶", c.bucket, { placeholder: "桶名-APPID", hint: "必须带 -APPID 后缀，与控制台桶列表一致。" }),
            remoteField("setCosRegion", "地域", c.region, { placeholder: "ap-guangzhou", hint: "全小写，不要带 cos. 前缀。" }),
            remoteField("setCosPrefix", "同步目录", c.prefix, { hint: "同步的 index.json 与 docs/ 放在这个前缀下。" }),
            remoteField("setCosImagePrefix", "图床目录", c.imagePrefix, { hint: "粘贴的图片会传到这里，正文写外链。" }),
            remoteField("setCosDomain", "访问域名", c.domain, { hint: "可选：已备案并绑定到桶的自定义域名；留空用默认域名。" }),
            remoteField("setCosId", "SecretId", c.shell ? "" : c.secretId, {
              hint: c.shell
                ? "已由壳密钥管理；输入新值会更新到壳密钥。"
                : "建议单独建一个 CAM 子用户，只给目标前缀的上传权限。"
            }),
            remoteField("setCosKey", "SecretKey", c.shell ? "" : c.secretKey, {
              type: "password",
              hint: c.shell
                ? "已由壳密钥管理；输入新密钥会更新到壳密钥。"
                : "只存在本机；不会写进导出文件与日志。"
            }),
          "</div>",
        "</div>",
        '<div class="app-settings-grid">',
          '<div class="xui-field"><span class="xui-field-label">行为</span>',
            '<label class="xui-toggle"><input type="checkbox" id="setAutoSync"' + (r.autoSync ? " checked" : "") + '><span class="xui-toggle-track"><span class="xui-toggle-knob"></span></span><span>保存后自动同步</span></label>',
            '<label class="xui-toggle"><input type="checkbox" id="setEnc"' + (enc.enabled ? " checked" : "") + '><span class="xui-toggle-track"><span class="xui-toggle-knob"></span></span><span>端到端加密（远端只存密文）</span></label>',
            '<label class="xui-toggle"><input type="checkbox" id="setRemember"' + (r.remember !== false ? " checked" : "") + '><span class="xui-toggle-track"><span class="xui-toggle-knob"></span></span><span>把密钥保存在本机（关掉则仅本次会话）</span></label>',
          "</div>",
          remoteField("setEncPass", "加密口令", enc.shell ? "" : enc.passphrase, {
            type: "password",
            hint: enc.shell
              ? "已由壳密钥管理；留空保持不变，输入新口令会更新到壳密钥。"
              : "两端要一致；丢了口令远端密文无法恢复。"
          }),
        "</div>",
        '<div class="app-remote-actions">',
          '<button class="xui-btn is-sm" id="btnRemoteTest" type="button">测试连接</button>',
          '<button class="xui-btn is-sm is-primary" id="btnSyncNow" type="button">立即同步</button>',
          '<button class="xui-btn is-sm is-ghost" id="btnRemoteClear" type="button">清空远端配置</button>',
        "</div>",
        '<p class="xui-field-hint">同步语义：每篇文档同一时间只保留一个版本；两端都改同一篇时，你的版本保留，另一版自动变成一篇「冲突副本」。删除会以墓碑传播，不会被另一台设备「复活」。</p>',
      "</section>"
    ].join("");
  }

  function bindRemoteSettings(body) {
    var kindEl = body.querySelector("#setRemoteKind");
    var panels = body.querySelectorAll("[data-remote-panel]");
    var stateEl = body.querySelector("#syncStateText");

    /** 关闭「保存到本机」时，密钥不能落盘：只在 patch 里剔掉这些字段（内存里由 volatileRemote 兜着）。 */
    function stripSecrets(patch) {
      var copy = JSON.parse(JSON.stringify(patch || {}));
      if (copy.webdav) delete copy.webdav.pass;
      if (copy.cos) { delete copy.cos.secretId; delete copy.cos.secretKey; }
      if (copy.enc) delete copy.enc.passphrase;
      return copy;
    }

    function saveRemote(patch) {
      var next = patch;
      if (state.settings && state.settings.remote && state.settings.remote.remember === false) {
        next = stripSecrets(patch);
      }
      return global.XMarkStore.saveSettings({ remote: next }).then(function (nextSettings) {
        state.settings = nextSettings;
        var r = (nextSettings && nextSettings.remote) || {};
        if (r.webdav && r.webdav.shell) {
          volatileRemote.davPass = "";
          var davPassEl = body.querySelector("#setDavPass");
          if (davPassEl) davPassEl.value = "";
        }
        if (r.cos && r.cos.shell) {
          volatileRemote.cosId = "";
          volatileRemote.cosKey = "";
          var cosIdEl = body.querySelector("#setCosId");
          var cosKeyEl = body.querySelector("#setCosKey");
          if (cosIdEl) cosIdEl.value = "";
          if (cosKeyEl) cosKeyEl.value = "";
        }
        if (r.enc && r.enc.shell) {
          volatileRemote.encPass = "";
          var encPassEl = body.querySelector("#setEncPass");
          if (encPassEl) encPassEl.value = "";
        }
        paintSyncState(remoteCfg() ? "idle" : "off", remoteCfg() ? "同步" : "未配置同步");
      }).catch(function (err) {
        global.XUI.ui.toast("保存远端配置失败：" + (err.message || err), { type: "error" });
      });
    }

    function togglePanels(kind) {
      Array.prototype.forEach.call(panels, function (p) {
        p.hidden = p.getAttribute("data-remote-panel") !== kind;
      });
    }

    if (stateEl) {
      global.XMarkStore.loadSyncState().then(function (st) {
        stateEl.textContent = syncStateLine(st);
        paintConflictList();
      }).catch(function () { /* 读不到就保持默认文案 */ });
    }

    if (kindEl) {
      kindEl.addEventListener("change", function () {
        togglePanels(kindEl.value);
        saveRemote({ kind: kindEl.value });
        if (stateEl) stateEl.textContent = kindEl.value === "none" ? "不使用远端" : "已选择 " + kindEl.value + "，填完点「测试连接」";
      });
    }

    var map = [
      ["setDavBase", "webdav", "baseUrl"],
      ["setDavScheme", "webdav", "scheme"],
      ["setDavUser", "webdav", "user"],
      ["setDavPass", "webdav", "pass"],
      ["setCosBucket", "cos", "bucket"],
      ["setCosRegion", "cos", "region"],
      ["setCosPrefix", "cos", "prefix"],
      ["setCosImagePrefix", "cos", "imagePrefix"],
      ["setCosDomain", "cos", "domain"],
      ["setCosId", "cos", "secretId"],
      ["setCosKey", "cos", "secretKey"]
    ];
    map.forEach(function (item) {
      var el = body.querySelector("#" + item[0]);
      if (!el) return;
      el.addEventListener("change", function () {
        if (SECRET_FIELDS[item[0]]) volatileRemote[SECRET_FIELDS[item[0]]] = el.value;
        var patch = {};
        patch[item[1]] = {};
        patch[item[1]][item[2]] = el.value;
        saveRemote(patch);
      });
    });

    var encPassEl = body.querySelector("#setEncPass");
    if (encPassEl) {
      encPassEl.addEventListener("change", function () {
        var value = encPassEl.value;
        if (!value) return;
        var remember = !(state.settings && state.settings.remote && state.settings.remote.remember === false);
        var currentlyShell = !!(state.settings && state.settings.remote &&
          state.settings.remote.enc && state.settings.remote.enc.shell);
        if (shellEncReady() && remember) {
          global.XMarkHost.credentialSave(
            ENC_CREDENTIAL_ID,
            { passphrase: value },
            "墨匣加密口令"
          ).then(function () {
            volatileRemote.encPass = "";
            encPassEl.value = "";
            return saveRemote({ enc: { passphrase: "", shell: true } });
          }).then(function () {
            global.XUI.ui.toast("加密口令已保存到壳密钥管理", { type: "success" });
          }).catch(function (err) {
            global.XUI.ui.toast("保存加密口令失败：" + (err.message || err), { type: "error" });
          });
          return;
        }
        if (currentlyShell) {
          global.XUI.ui.toast("当前壳不支持密钥加密；口令仍由壳托管，未写入页面配置", { type: "error" });
          encPassEl.value = "";
          return;
        }
        volatileRemote.encPass = value;
        saveRemote({ enc: { passphrase: value, shell: false } });
      });
    }

    var autoEl = body.querySelector("#setAutoSync");
    if (autoEl) {
      autoEl.addEventListener("change", function () {
        saveRemote({ autoSync: autoEl.checked });
        global.XUI.ui.toast(autoEl.checked ? "已开启保存后自动同步" : "已关闭自动同步", { type: "info" });
      });
    }
    var encEl = body.querySelector("#setEnc");
    if (encEl) {
      encEl.addEventListener("change", function () {
        saveRemote({ enc: { enabled: encEl.checked } });
        var hint = body.querySelector("#syncEncHint");
        if (hint) hint.textContent = encEl.checked ? "端到端加密：已开启（远端只存密文）" : "端到端加密：未开启";
      });
    }
    var rememberEl = body.querySelector("#setRemember");
    if (rememberEl) {
      rememberEl.addEventListener("change", function () {
        if (rememberEl.checked) {
          saveRemote({ remember: true });
          global.XUI.ui.toast("已开启保存：密钥会存在本机", { type: "info" });
          return;
        }
        // 关闭保存：把已经落盘的密钥清掉，只在本次会话内存里留一份
        var shellDav = !!(state.settings.remote.webdav && state.settings.remote.webdav.shell);
        var shellCos = !!(state.settings.remote.cos && state.settings.remote.cos.shell);
        if (!shellDav) volatileRemote.davPass = state.settings.remote.webdav.pass || volatileRemote.davPass;
        else volatileRemote.davPass = "";
        if (!shellCos) {
          volatileRemote.cosId = state.settings.remote.cos.secretId || volatileRemote.cosId;
          volatileRemote.cosKey = state.settings.remote.cos.secretKey || volatileRemote.cosKey;
        } else {
          volatileRemote.cosId = "";
          volatileRemote.cosKey = "";
        }
        var shellEnc = !!(state.settings.remote.enc && state.settings.remote.enc.shell);
        if (!shellEnc) {
          volatileRemote.encPass = state.settings.remote.enc.passphrase || volatileRemote.encPass;
        } else {
          volatileRemote.encPass = "";
        }
        var clearShell = Promise.resolve();
        function deleteShell(id) {
          if (global.XMarkHost && typeof global.XMarkHost.credentialDelete === "function") {
            clearShell = clearShell.then(function () { return global.XMarkHost.credentialDelete(id); });
          }
        }
        if (shellEnc) deleteShell(ENC_CREDENTIAL_ID);
        if (shellDav) deleteShell(WEBDAV_CREDENTIAL_ID);
        if (shellCos) deleteShell(COS_CREDENTIAL_ID);
        clearShell.then(function () {
          return global.XMarkStore.saveSettings({
            remote: {
              remember: false,
              webdav: { pass: "", shell: false },
              cos: { secretId: "", secretKey: "", shell: false },
              enc: { passphrase: "", shell: false }
            }
          });
        }).then(function (next) {
          state.settings = next;
          global.XUI.ui.toast(
            (shellEnc || shellDav || shellCos)
              ? "已关闭保存：壳里的密钥已删除，需要重新填写"
              : "已关闭保存：密钥只在本次会话内存里，重启后需重新填写",
            { type: "info", duration: 9000 }
          );
        }).catch(function (err) {
          global.XUI.ui.toast("关闭保存失败：" + (err.message || err), { type: "error" });
        });
      });
    }

    var testBtn = body.querySelector("#btnRemoteTest");
    if (testBtn) {
      testBtn.addEventListener("click", function () {
        var cfg = remoteCfg();
        if (!cfg) {
          global.XUI.ui.toast("先把必填项填完（COS 需要桶/地域/SecretId/SecretKey）", { type: "warn" });
          return;
        }
        testBtn.disabled = true;
        testBtn.textContent = "测试中…";
        global.XMarkRemote.test(cfg).then(function (res) {
          if (res.ok) {
            global.XUI.ui.toast("连接正常：" + (res.message || res.detail || "读写成功"), { type: "success", duration: 8000 });
          } else {
            global.XUI.ui.toast("连接失败：" + (res.message || res.code || "未知错误"), { type: "error", duration: 12000 });
          }
        }).catch(function (err) {
          global.XUI.ui.toast("连接测试出错：" + (err.message || err), { type: "error" });
        }).then(function () {
          testBtn.disabled = false;
          testBtn.textContent = "测试连接";
        });
      });
    }

    var syncBtn = body.querySelector("#btnSyncNow");
    if (syncBtn) {
      syncBtn.addEventListener("click", function () {
        syncBtn.disabled = true;
        runSync({ silent: false }).then(function () {
          syncBtn.disabled = false;
          refreshSyncPanel();
        });
      });
    }

    var clearBtn = body.querySelector("#btnRemoteClear");
    if (clearBtn) {
      clearBtn.addEventListener("click", function () {
        global.XUI.ui.confirm({
          title: "清空远端配置",
          message: "本机保存的远端地址与密钥会被清掉（远端数据不动）。",
          confirmLabel: "清空"
        }).then(function (ok) {
          if (!ok) return;
          var empty = JSON.parse(JSON.stringify(EMPTY_REMOTE));
          var shellEnc = !!(state.settings && state.settings.remote &&
            state.settings.remote.enc && state.settings.remote.enc.shell);
          var shellDav = !!(state.settings && state.settings.remote &&
            state.settings.remote.webdav && state.settings.remote.webdav.shell);
          var shellCos = !!(state.settings && state.settings.remote &&
            state.settings.remote.cos && state.settings.remote.cos.shell);
          var clearShell = Promise.resolve();
          function deleteShell(id) {
            if (global.XMarkHost && typeof global.XMarkHost.credentialDelete === "function") {
              clearShell = clearShell.then(function () { return global.XMarkHost.credentialDelete(id); });
            }
          }
          if (shellEnc) deleteShell(ENC_CREDENTIAL_ID);
          if (shellDav) deleteShell(WEBDAV_CREDENTIAL_ID);
          if (shellCos) deleteShell(COS_CREDENTIAL_ID);
          clearShell.then(function () {
            return global.XMarkStore.saveSettings({ remote: empty });
          }).then(function (next) {
            state.settings = next;
            volatileRemote.davPass = "";
            volatileRemote.cosId = "";
            volatileRemote.cosKey = "";
            volatileRemote.encPass = "";
            if (kindEl) kindEl.value = "none";
            togglePanels("none");
            paintSyncState("off", "未配置同步");
            global.XUI.ui.toast("已清空远端配置", { type: "success" });
          }).catch(function (err) {
            global.XUI.ui.toast("清空远端配置失败：" + (err.message || err), { type: "error" });
          });
        });
      });
    }
  }

  /* ---------------- 设置 / 关于 / 存储 ---------------- */

  function applyEditorSettings() {
    var s = state.settings.editor;
    global.XMarkEditor.setFontSize(s.fontSize);
    global.XMarkEditor.setLineWidth(s.lineWidth);
    global.XMarkEditor.setTypewriter(s.typewriter);
    if (state.editorMounted) {
      var currentMode = global.XMarkEditor.getMode();
      if (currentMode !== s.mode) {
        // 模式切换需要重建内核：先保住正文
        var content = global.XMarkEditor.getValue();
        global.XMarkEditor.destroy();
        state.editorMounted = false;
        state.content = content;
        mountEditor();
      }
    }
  }

  function syncThemeToEditor() {
    if (state.editorMounted) global.XMarkEditor.setTheme(isDark());
  }

  function openSettings() {
    var theme = global.XUI.theme.getState();
    var s = state.settings.editor;
    var body = document.createElement("div");
    body.className = "app-settings";
    body.innerHTML = [
      '<section class="app-settings-section">',
        '<h4 class="app-settings-title">外观</h4>',
        '<div class="app-settings-grid">',
          '<div class="xui-field"><span class="xui-field-label">主题</span>',
            '<div class="xui-seg" data-seg="theme">',
              '<button class="xui-seg-item' + (theme.mode === "dark" ? " is-active" : "") + '" type="button" data-value="dark">暗色</button>',
              '<button class="xui-seg-item' + (theme.mode === "light" ? " is-active" : "") + '" type="button" data-value="light">白天</button>',
              '<button class="xui-seg-item' + (theme.mode === "system" ? " is-active" : "") + '" type="button" data-value="system">跟随系统</button>',
            "</div>",
          "</div>",
          '<div class="xui-field"><label class="xui-field-label" for="setSkin">皮肤</label>',
            '<select class="xui-select" id="setSkin">',
              [["amber", "琉璃橘（amber）"], ["jade", "翡翠（jade）"], ["azure", "蔚蓝（azure）"], ["violet", "星紫（violet）"], ["crimson", "绯红（crimson）"], ["slate", "玄岩（slate）"]].map(function (skin) {
                return '<option value="' + skin[0] + '"' + (theme.skin === skin[0] ? " selected" : "") + ">" + skin[1] + "</option>";
              }).join(""),
            "</select>",
          "</div>",
          '<div class="xui-field"><label class="xui-field-label" for="setDensity">信息密度</label>',
            '<select class="xui-select" id="setDensity">',
              [["compact", "紧凑（compact）"], ["default", "标准（default）"], ["comfortable", "舒展（comfortable）"]].map(function (d) {
                return '<option value="' + d[0] + '"' + (theme.density === d[0] ? " selected" : "") + ">" + d[1] + "</option>";
              }).join(""),
            "</select>",
          "</div>",
          '<div class="xui-field"><label class="xui-field-label" for="setMotion">动效</label>',
            '<select class="xui-select" id="setMotion">',
              [["full", "完整（full）"], ["subtle", "轻柔（subtle）"], ["reduced", "减弱（reduced）"]].map(function (m) {
                return '<option value="' + m[0] + '"' + (theme.motion === m[0] ? " selected" : "") + ">" + m[1] + "</option>";
              }).join(""),
            "</select>",
          "</div>",
        "</div>",
      "</section>",
      '<section class="app-settings-section">',
        '<h4 class="app-settings-title">编辑器</h4>',
        '<div class="app-settings-grid">',
          '<div class="xui-field"><label class="xui-field-label" for="setMode">默认模式</label>',
            '<select class="xui-select" id="setMode">',
              '<option value="ir"' + (s.mode === "ir" ? " selected" : "") + ">即时渲染（IR）</option>",
              '<option value="sv"' + (s.mode === "sv" ? " selected" : "") + ">分屏源码（SV）</option>",
            "</select>",
            '<span class="xui-field-hint">切换后会重建编辑区，正文与保存状态不受影响。</span>',
          "</div>",
          '<div class="xui-field"><label class="xui-field-label" for="setFontSize">正文大小 <output id="fontSizeOut">' + s.fontSize + "</output> px</label>",
            '<input class="xui-slider" id="setFontSize" type="range" min="12" max="24" step="1" value="' + s.fontSize + '">',
          "</div>",
          '<div class="xui-field"><label class="xui-field-label" for="setLineWidth">阅读列宽 <output id="lineWidthOut">' + s.lineWidth + "</output> px</label>",
            '<input class="xui-slider" id="setLineWidth" type="range" min="560" max="1200" step="20" value="' + s.lineWidth + '">',
          "</div>",
          '<div class="xui-field"><span class="xui-field-label">打字机模式</span>',
            '<label class="xui-toggle"><input type="checkbox" id="setTypewriter"' + (s.typewriter ? " checked" : "") + '><span class="xui-toggle-track"><span class="xui-toggle-knob"></span></span><span>让当前行保持居中</span></label>',
          "</div>",
          '<div class="xui-field"><label class="xui-field-label" for="setAutosave">自动保存</label>',
            '<select class="xui-select" id="setAutosave">',
              [[300, "0.3 秒"], [800, "0.8 秒（默认）"], [1500, "1.5 秒"], [2500, "2.5 秒"]].map(function (pair) {
                return '<option value="' + pair[0] + '"' + (s.autosaveMs === pair[0] ? " selected" : "") + ">" + pair[1] + "</option>";
              }).join(""),
            "</select>",
          "</div>",
        "</div>",
      "</section>",
      '<section class="app-settings-section">',
        '<h4 class="app-settings-title">存储</h4>',
        '<div class="app-settings-kv" id="settingsStorage">',
          "<span>位置</span><b>" + escapeHtml(global.XMarkStore.label) + "</b>",
          "<span>模式</span><b>" + escapeHtml(global.XMarkStore.mode) + "</b>",
          "<span>文档数</span><b>" + global.XMarkStore.listDocs().length + "</b>",
        "</div>",
        '<p class="xui-field-hint">' + escapeHtml(global.XMarkStore.detail || "") + "。所有正文都是纯 Markdown 文本，导出即备份。</p>",
      "</section>",
      remoteSettingsHtml()
    ].join("");

    global.XUI.ui.dialog({
      title: "设置",
      body: body,
      size: "lg",
      actions: [{ label: "完成", variant: "primary", onClick: function () { return true; } }]
    });

    bindRemoteSettings(body);

    var seg = body.querySelector('[data-seg="theme"]');
    if (seg) {
      seg.addEventListener("click", function (ev) {
        var btn = ev.target.closest("[data-value]");
        if (!btn) return;
        Array.prototype.forEach.call(seg.querySelectorAll("[data-value]"), function (b) {
          b.classList.toggle("is-active", b === btn);
        });
        global.XUI.theme.setMode(btn.getAttribute("data-value"));
        syncThemeToEditor();
      });
    }
    var onThemePart = function (id, fn) {
      var el = body.querySelector("#" + id);
      if (el) el.addEventListener("change", function () { fn(el.value); });
    };
    onThemePart("setSkin", function (v) { global.XUI.theme.setSkin(v); });
    onThemePart("setDensity", function (v) { global.XUI.theme.setDensity(v); });    onThemePart("setMotion", function (v) { global.XUI.theme.setMotion(v); });

    var modeEl = body.querySelector("#setMode");
    if (modeEl) {
      modeEl.addEventListener("change", function () {
        global.XMarkStore.saveSettings({ editor: { mode: modeEl.value } }).catch(function () {});
        state.settings = global.XMarkStore.settings;
        applyEditorSettings();
        global.XUI.ui.toast("已切换到" + (modeEl.value === "sv" ? "分屏源码" : "即时渲染") + "模式", { type: "info" });
      });
    }
    var sizeEl = body.querySelector("#setFontSize");
    if (sizeEl) {
      sizeEl.addEventListener("input", function () {
        body.querySelector("#fontSizeOut").textContent = sizeEl.value;
        global.XMarkEditor.setFontSize(sizeEl.value);
      });
      sizeEl.addEventListener("change", function () {
        global.XMarkStore.saveSettings({ editor: { fontSize: Number(sizeEl.value) } }).catch(function () {});
      });
    }
    var widthEl = body.querySelector("#setLineWidth");
    if (widthEl) {
      widthEl.addEventListener("input", function () {
        body.querySelector("#lineWidthOut").textContent = widthEl.value;
        global.XMarkEditor.setLineWidth(widthEl.value);
      });
      widthEl.addEventListener("change", function () {
        global.XMarkStore.saveSettings({ editor: { lineWidth: Number(widthEl.value) } }).catch(function () {});
      });
    }
    var tw = body.querySelector("#setTypewriter");
    if (tw) {
      tw.addEventListener("change", function () {
        global.XMarkEditor.setTypewriter(tw.checked);
        global.XMarkStore.saveSettings({ editor: { typewriter: tw.checked } }).catch(function () {});
      });
    }
    var autosaveEl = body.querySelector("#setAutosave");
    if (autosaveEl) {
      autosaveEl.addEventListener("change", function () {
        // store.saveSettings 会同步更新内存里的 settings；立刻同步到 app state，
        // 让新间隔影响下一次 scheduleSave，而不是等到重载才生效。
        global.XMarkStore.saveSettings({ editor: { autosaveMs: Number(autosaveEl.value) } }).catch(function () {});
        state.settings = global.XMarkStore.settings;
        global.XUI.ui.toast("自动保存间隔已改为 " + (Number(autosaveEl.value) / 1000) + " 秒", { type: "info" });
      });
    }
  }

  function openStorageInfo() {
    var store = global.XMarkStore;
    var host = global.XMarkHost;
    var body = document.createElement("div");
    body.className = "app-form";
    body.innerHTML = [
      '<div class="app-settings-kv">',
        "<span>存储方式</span><b>" + escapeHtml(store.label) + "</b>",
        "<span>实现</span><b>" + escapeHtml(store.mode) + "</b>",
        "<span>说明</span><b>" + escapeHtml(store.detail || "-") + "</b>",
        "<span>文档数</span><b>" + store.listDocs().length + "</b>",
        "<span>运行环境</span><b>" + escapeHtml(host.describe()) + "</b>",
      "</div>",
      '<p class="xui-field-hint">' +
        (store.mode === "xshell"
          ? "文档保存在 XShell 的应用私有目录，卸载应用会连同目录一起清理；需要长期留存的稿子请导出。"
          : "文档保存在这台设备的浏览器数据库里，清理浏览器站点数据会清空文档；重要内容请导出 .md 备份。") +
      "</p>",
      '<p class="xui-field-hint">正文是纯 Markdown：每篇一个文件（壳里是 docs/&lt;id&gt;.md，浏览器里是 IndexedDB 的一条记录）。</p>'
    ].join("");
    global.XUI.ui.dialog({
      title: "存储详情",
      body: body,
      actions: [{ label: "关闭", variant: "ghost", onClick: function () { return true; } }]
    });
    store.usage().then(function (usage) {
      if (!usage || !body.isConnected) return;
      var kb = usage.bytes ? Math.round(usage.bytes / 1024) : 0;
      var line = document.createElement("p");
      line.className = "xui-field-hint";
      line.textContent = usage.approximate ? "粗略占用：约 " + kb + " KB" : "已用空间：" + kb + " KB" + (usage.quota ? " / " + Math.round(usage.quota / 1024 / 1024) + " MB" : "");
      body.appendChild(line);
    }).catch(function () {});
  }

  function openAbout() {
    var host = global.XMarkHost;
    var store = global.XMarkStore;
    var body = document.createElement("div");
    body.className = "app-form app-about";
    var build = BUILD_ID && BUILD_ID.indexOf("__") !== 0 ? BUILD_ID : "本地开发版";
    body.innerHTML = [
      '<div class="app-about-head">',
        '<img src="./icons/icon.svg" alt="" width="48" height="48" />',
        "<div><h3>墨匣 <b>XNote</b></h3><p>本地优先的 Markdown 编辑器 · 不需要登录</p></div>",
      "</div>",
      '<div class="app-settings-kv">',
        "<span>版本</span><b>" + escapeHtml(APP_VERSION) + "</b>",
        "<span>构建</span><b>" + escapeHtml(build) + "</b>",
        "<span>运行环境</span><b>" + escapeHtml(host.describe()) + "</b>",
        "<span>存储</span><b>" + escapeHtml(store.label) + "</b>",
        "<span>编辑器内核</span><b>Vditor（本地 vendored）</b>",
        "<span>设计系统</span><b>XUI 1.0</b>",
      "</div>",
      '<p class="xui-field-hint">数据只存在本机：浏览器 IndexedDB 或 XShell 应用私有目录。没有账号、没有云端、没有遥测。</p>',
      '<div class="app-about-links">',
        '<a class="xui-btn is-sm" href="./host-check.html" target="_blank" rel="noopener">能力自检</a>',
        '<span class="xui-field-hint">源码：github.com/xiaochengxu-dev/markdown-editor</span>',
      "</div>"
    ].join("");
    global.XUI.ui.dialog({
      title: "关于 墨匣 XNote",
      body: body,
      actions: [{ label: "关闭", variant: "ghost", onClick: function () { return true; } }]
    });
  }

  /* ---------------- 命令面板 ---------------- */

  /**
   * 手动检查更新：直接问 /build.json 与页面 meta 的差异，不必等 60s 轮询。
   * 有新版本时交给 pwa.js 的倒计时逻辑（它在用户输入期间会自动暂停）。
   */
  function checkUpdate() {
    var pwa = global.XMarkPWA;
    var ui = global.XUI && global.XUI.ui;
    var localBuild = BUILD_ID && BUILD_ID.indexOf("__") !== 0 ? BUILD_ID : "本地开发版";
    if (!pwa || typeof pwa.checkBuild !== "function") {
      if (ui) ui.toast("更新检查不可用：Service Worker 未就绪（file:// 或非 https）", { type: "warn" });
      return Promise.resolve(null);
    }
    return pwa.checkBuild({ manual: true }).then(function (result) {
      if (!ui) return result;
      if (!result || !result.current) {
        ui.toast("当前页面没有 build-id（本地开发版），无法比对版本", { type: "info" });
        return result;
      }
      if (result.error) {
        ui.toast("检查更新失败：离线，或 build.json 不可达", { type: "warn" });
        return result;
      }
      if (result.same) ui.toast("已是最新版本 · " + localBuild, { type: "success" });
      else ui.toast("发现新版本 " + result.next + "，准备刷新…", { type: "info" });
      return result;
    }).catch(function (err) {
      if (ui) ui.toast("检查更新失败：" + (err.message || err), { type: "error" });
      return null;
    });
  }

  function openPalette() {
    global.XUI.ui.commandPalette({
      placeholder: "输入命令：新建、导出、切换主题、设置…",
      commands: [
        { label: "新建文档", shortcut: "Ctrl N", group: "文档", action: function () { newDoc(); } },
        { label: "保存", shortcut: "Ctrl S", group: "文档", action: function () { saveNow("手动保存"); } },
        { label: "重命名当前文档", group: "文档", action: function () { if (state.doc) renameDoc(state.doc.id); } },
        { label: "创建副本", group: "文档", action: function () { if (state.doc) duplicateDoc(state.doc.id); } },
        { label: "删除当前文档", group: "文档", action: function () { if (state.doc) deleteDoc(state.doc.id); } },
        { label: "导入 Markdown 文件夹", group: "导入导出", action: importFolder },
        { label: "导出 Markdown", shortcut: "Ctrl Shift E", group: "导入导出", action: exportMarkdown },
        { label: "导出 HTML", group: "导入导出", action: exportHTML },
        { label: "打印 / 另存为 PDF", group: "导入导出", action: printDoc },
        { label: "复制 Markdown", group: "导入导出", action: copyMarkdown },
        { label: "查找", shortcut: "Ctrl F", group: "视图", action: function () { openFind(false); } },
        { label: "替换", shortcut: "Ctrl H", group: "视图", action: function () { openFind(true); } },
        { label: "切换文档库", shortcut: "Ctrl \\", group: "视图", action: toggleSidebar },
        { label: "切换大纲", shortcut: "Ctrl Shift O", group: "视图", action: toggleOutline },
        { label: "切换明暗主题", shortcut: "Ctrl Shift L", group: "外观", action: toggleTheme },
        { label: "切换皮肤", group: "外观", action: function () { global.XUI.theme.cycleSkin(); syncThemeToEditor(); } },
        { label: "设置", group: "应用", action: openSettings },
        { label: "检查更新", group: "应用", action: checkUpdate },
        { label: "立即同步", group: "应用", action: function () { if (hasRemote()) runSync({ silent: false }); else openSettings(); } },
        { label: "存储详情", group: "应用", action: openStorageInfo },
        { label: "能力自检", group: "应用", action: function () { global.open("./host-check.html", "_blank"); } },
        { label: "关于", group: "应用", action: openAbout }
      ]
    });
  }

  /* ---------------- 视图开关 / 主题 ---------------- */

  function toggleSidebar() {
    var sidebar = $("sidebar");
    var btn = $("btnSidebar");
    var narrow = global.matchMedia("(max-width: 960px)").matches;
    if (narrow) {
      var open = !sidebar.classList.contains("is-open");
      sidebar.classList.toggle("is-open", open);
      if (btn) btn.setAttribute("aria-pressed", open ? "true" : "false");
      return;
    }
    var hidden = sidebar.classList.toggle("is-hidden");
    if (btn) btn.setAttribute("aria-pressed", hidden ? "false" : "true");
    if (state.settings) {
      global.XMarkStore.saveSettings({ ui: { sidebar: !hidden } }).catch(function () {});
    }
  }

  function toggleOutline() {
    var panel = $("outlinePanel");
    var show = panel.hidden;
    panel.hidden = !show;
    $("btnOutline").setAttribute("aria-pressed", show ? "true" : "false");
    $("navOutline").classList.toggle("is-active", show);
    if (show) {
      renderOutline(state.content);
      bindOutlineSpy();
    }
    if (state.settings) {
      global.XMarkStore.saveSettings({ ui: { outline: show } }).catch(function () {});
    }
  }

  function toggleTheme() {
    global.XUI.theme.toggleMode();
    syncThemeToEditor();
    paintThemeButton();
  }

  function paintThemeButton() {
    var btn = $("btnTheme");
    if (!btn) return;
    var icon = btn.querySelector("[data-icon]");
    if (icon) icon.innerHTML = global.XUI.icons.svg(isDark() ? "moon" : "sun", 16);
    btn.title = isDark() ? "切换到白天（Ctrl+Shift+L）" : "切换到暗色（Ctrl+Shift+L）";
  }

  /* ---------------- 无边框窗口 ---------------- */

  function setupFrameless() {
    var host = global.XMarkHost;
    if (host.state.kind !== "xshell" || !host.state.chrome.frameless) return;
    if ($("windowControls")) $("windowControls").hidden = false;
    if ($("winMin")) $("winMin").addEventListener("click", function () { host.minimize().catch(function () {}); });

    // 最大化后按钮要变「还原」：壳 0.5.7 起 win.chrome 返回 maximized，
    // 并在状态变化（Win+↑ / 拖到边缘 / 双击标题栏）时推 win.state。
    var ICON_MAX = '<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><rect x="2.2" y="2.2" width="7.6" height="7.6" rx="1" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>';
    var ICON_RESTORE = '<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><rect x="2.2" y="4.2" width="5.6" height="5.6" rx="1" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M4.2 4.2V2h5.8v5.6H7.8" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>';
    var maxBtn = $("winMax");
    function setMaximized(on) {
      if (maxBtn) maxBtn.innerHTML = on ? ICON_RESTORE : ICON_MAX;
    }
    function toggleMax() {
      host.toggleMaximize().then(function (r) {
        if (r && "maximized" in r) setMaximized(!!r.maximized);
      }).catch(function () {});
    }
    if (maxBtn) maxBtn.addEventListener("click", function () { toggleMax(); });
    if ($("winClose")) $("winClose").addEventListener("click", function () { host.closeWindow().catch(function () {}); });

    // 初始状态 + 跟随壳推来的状态变化（旧壳没有这两个能力，静默保持静态图标）。
    if (typeof host.windowState === "function") {
      host.windowState().then(function (r) {
        if (r && "maximized" in r) setMaximized(!!r.maximized);
      }).catch(function () {});
    }
    if (typeof host.onEvent === "function") {
      host.onEvent(function (topic, data) {
        if (topic === "win.state" && data) setMaximized(!!data.maximized);
      });
    }

    var titlebar = $("titlebar");
    titlebar.addEventListener("pointerdown", function (ev) {
      if (ev.button !== 0) return;
      if (ev.target.closest("button, a, input")) return;
      host.startDrag().catch(function () {});
    });
    titlebar.addEventListener("dblclick", function (ev) {
      if (ev.target.closest("button, a, input")) return;
      toggleMax();
    });

    var dirs = ["north", "south", "east", "west", "north_east", "north_west", "south_east", "south_west"];
    dirs.forEach(function (dir) {
      var node = document.createElement("div");
      node.className = "app-resize app-resize--" + dir.replace("_", "-");
      node.addEventListener("pointerdown", function (ev) {
        ev.preventDefault();
        host.startResize(dir).catch(function () {});
      });
      document.body.appendChild(node);
    });
  }

  /* ---------------- 事件绑定 ---------------- */

  function setupLibrary() {
    library = global.XMarkLibrary.create({
      ids: {
        list: "docList",
        empty: "docListEmpty",
        count: "docCount",
        search: "docSearch",
        searchClear: "docSearchClear"
      },
      hooks: {
        onOpen: function (id) {
          openDoc(id);
          if (global.matchMedia("(max-width: 960px)").matches) $("sidebar").classList.remove("is-open");
        },
        onMenu: docMenu,
        onContextMenu: docMenu,
        onRename: function (id) { renameDoc(id); }
      }
    });
    library.render(global.XMarkStore.listDocs(), null);
  }

  function bindEvents() {
    $("btnNewDoc").addEventListener("click", function () { newDoc(); });
    $("btnImport").addEventListener("click", importFolder);
    $("btnFind").addEventListener("click", function () { openFind(false); });
    $("btnOutline").addEventListener("click", toggleOutline);
    $("btnOutlineClose").addEventListener("click", function () { if (!$("outlinePanel").hidden) toggleOutline(); });
    $("btnExport").addEventListener("click", function () { exportMenu($("btnExport")); });
    $("btnTheme").addEventListener("click", toggleTheme);
    $("btnSidebar").addEventListener("click", toggleSidebar);
    $("btnStorageInfo").addEventListener("click", openStorageInfo);
    $("btnMore").addEventListener("click", function (ev) {
      var rect = ev.currentTarget.getBoundingClientRect();
      global.XUI.ui.menu([
        { label: "设置", shortcut: "Ctrl ,", onClick: openSettings },
        { label: "存储详情", onClick: openStorageInfo },
        { label: "能力自检", onClick: function () { global.open("./host-check.html", "_blank"); } },
        { separator: true },
        { label: "键盘快捷键", onClick: showShortcuts },
        { label: "关于 墨匣 XNote", onClick: openAbout }
      ], rect.right - 200, rect.bottom + 4);
    });

    $("navDocs").addEventListener("click", function () {
      if (global.matchMedia("(max-width: 960px)").matches) $("sidebar").classList.toggle("is-open");
      else if ($("sidebar").classList.contains("is-hidden")) toggleSidebar();
      library.focusSearch();
    });
    $("navOutline").addEventListener("click", toggleOutline);
    $("navSearch").addEventListener("click", function () {
      if (global.matchMedia("(max-width: 960px)").matches) $("sidebar").classList.add("is-open");
      else $("sidebar").classList.remove("is-hidden");
      library.focusSearch();
    });
    $("navCheck").addEventListener("click", function () { global.open("./host-check.html", "_blank"); });
    $("navSettings").addEventListener("click", openSettings);
    if ($("statSync")) {
      $("statSync").addEventListener("click", function () {
        if (!hasRemote()) { openSettings(); return; }
        runSync({ silent: false });
      });
    }
    if ($("statStore")) $("statStore").addEventListener("click", openStorageInfo);
    if ($("statShell")) $("statShell").addEventListener("click", openAbout);

    $("emptyNew").addEventListener("click", function () { newDoc(); });
    $("emptyImport").addEventListener("click", importFolder);
    $("emptyDemo").addEventListener("click", async function () {
      var meta = await global.XMarkStore.createDoc("欢迎使用 墨匣 XNote", WELCOME);
      await openDoc(meta.id);
    });

    var title = $("docTitle");
    title.addEventListener("input", function () {
      if (!state.doc) return;
      // 标题也是「未保存内容」：以前这里只挂 500ms 定时器、不置 dirty，
      // 于是换版自动刷新 / 关页面前的三个兜底全都不会管它，新标题会静默丢。
      state.dirty = true;
      setSaveState("dirty", "未保存");
      scheduleSave();
    });
    title.addEventListener("keydown", function (ev) {
      if (ev.key === "Enter") {
        ev.preventDefault();
        title.blur();
      }
    });
    title.addEventListener("blur", function () {
      flushPendingSave("标题失焦").catch(function () { /* 已提示 */ });
    });

    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState !== "hidden" || !state.dirty) return;
      // 先同步写一份草稿：切后台时异步落盘可能被冻结/限流
      writeDraftSync();
      saveNow("切换到后台");
    });
    global.addEventListener("pagehide", function () {
      if (!state.dirty) return;
      writeDraftSync();
      saveNow("页面关闭");
    });
    global.addEventListener("beforeunload", function (ev) {
      if (!state.dirty) return;
      // 同步草稿 + 异步保存一起上：location.reload() 不会等 Promise，
      // 只有 localStorage 这一步是「离开前一定写完」的。
      writeDraftSync();
      saveNow("关闭页面");
      ev.preventDefault();
      ev.returnValue = "";
    });

    $("findInput").addEventListener("input", debounce(function () { updateFind(); }, 120));
    $("findInput").addEventListener("keydown", function (ev) {
      if (ev.key === "Enter") {
        ev.preventDefault();
        gotoMatch(ev.shiftKey ? -1 : 1);
      } else if (ev.key === "Escape") {
        ev.preventDefault();
        closeFind();
      }
    });
    $("findPrev").addEventListener("click", function () { gotoMatch(-1); });
    $("findNext").addEventListener("click", function () { gotoMatch(1); });
    $("findClose").addEventListener("click", function () { closeFind(); });
    $("findToggleReplace").addEventListener("click", function () {
      var row = $("replaceRow");
      var show = row.hidden;
      row.hidden = !show;
      state.find.replace = show;
      $("findToggleReplace").setAttribute("aria-expanded", show ? "true" : "false");
      if (show) $("replaceInput").focus();
    });
    $("replaceOne").addEventListener("click", replaceCurrent);
    $("replaceAll").addEventListener("click", replaceAll);
    $("replaceInput").addEventListener("keydown", function (ev) {
      if (ev.key === "Enter") {
        ev.preventDefault();
        replaceCurrent();
      } else if (ev.key === "Escape") {
        closeFind();
      }
    });

    document.addEventListener("keydown", function (ev) {
      var mod = ev.ctrlKey || ev.metaKey;
      if (!mod) {
        if (ev.key === "Escape" && state.find.open) {
          ev.preventDefault();
          closeFind();
        }
        return;
      }
      var openOverlay = document.querySelector(".xui-dialog-backdrop, .xui-cmdk-backdrop");
      var key = ev.key.toLowerCase();
      if (key === "s") {
        ev.preventDefault();
        saveNow("手动保存");
      } else if (key === "n") {
        ev.preventDefault();
        newDoc();
      } else if (key === "k") {
        ev.preventDefault();
        openPalette();
      } else if (key === "f") {
        ev.preventDefault();
        openFind(false);
      } else if (key === "h") {
        ev.preventDefault();
        openFind(true);
      } else if (key === "e" && ev.shiftKey) {
        ev.preventDefault();
        exportMenu($("btnExport"));
      } else if (key === "o" && ev.shiftKey) {
        ev.preventDefault();
        toggleOutline();
      } else if (key === "l" && ev.shiftKey) {
        ev.preventDefault();
        toggleTheme();
      } else if (key === "\\") {
        ev.preventDefault();
        toggleSidebar();
      } else if (key === ",") {
        ev.preventDefault();
        openSettings();
      } else if (openOverlay && key === "p") {
        ev.preventDefault();
      }
    }, true);

    setupDropZone();
    paintThemeButton();
    if (global.XUI.theme.onChange) {
      global.XUI.theme.onChange(function () {
        paintThemeButton();
        syncThemeToEditor();
        persistThemeToConfig();
      });
    }
    var onResize = debounce(function () {
      if (global.matchMedia("(max-width: 960px)").matches) {
        $("sidebar").classList.remove("is-open");
        if ($("outlinePanel").hidden === false) $("outlinePanel").hidden = true;
      }
    }, 200);
    global.addEventListener("resize", onResize);
  }

  function showShortcuts() {
    var rows = [
      ["Ctrl N", "新建文档"],
      ["Ctrl S", "立即保存"],
      ["Ctrl K", "命令面板"],
      ["Ctrl F", "查找"],
      ["Ctrl H", "替换"],
      ["Ctrl Shift E", "导出菜单"],
      ["Ctrl Shift O", "切换大纲"],
      ["Ctrl Shift L", "切换明暗"],
      ["Ctrl \\", "切换文档库"],
      ["Ctrl ,", "设置"],
      ["Esc", "关闭浮层 / 查找"]
    ];
    var body = document.createElement("div");
    body.className = "app-shortcuts";
    body.innerHTML = rows.map(function (r) {
      return '<div class="app-shortcut-row"><kbd class="xui-kbd">' + r[0] + "</kbd><span>" + r[1] + "</span></div>";
    }).join("");
    global.XUI.ui.dialog({
      title: "键盘快捷键",
      body: body,
      actions: [{ label: "知道了", variant: "primary", onClick: function () { return true; } }]
    });
  }

  function setupDropZone() {
    var overlay = document.createElement("div");
    overlay.className = "app-drop";
    overlay.hidden = true;
    overlay.innerHTML = '<div class="app-drop-inner">松手导入 Markdown 文件</div>';
    document.body.appendChild(overlay);
    var depth = 0;
    global.addEventListener("dragenter", function (ev) {
      if (!ev.dataTransfer || Array.prototype.indexOf.call(ev.dataTransfer.types || [], "Files") < 0) return;
      depth += 1;
      overlay.hidden = false;
    });
    global.addEventListener("dragover", function (ev) {
      if (ev.dataTransfer) ev.dataTransfer.dropEffect = "copy";
    });
    global.addEventListener("dragleave", function () {
      depth -= 1;
      if (depth <= 0) {
        depth = 0;
        overlay.hidden = true;
      }
    });
    global.addEventListener("drop", function (ev) {
      depth = 0;
      overlay.hidden = true;
      if (!ev.dataTransfer || !ev.dataTransfer.files || !ev.dataTransfer.files.length) return;
      ev.preventDefault();
      handleFileList(Array.prototype.slice.call(ev.dataTransfer.files));
    });
  }

  /* ---------------- 启动 ---------------- */

  async function restoreSession() {
    var docs = global.XMarkStore.listDocs();
    if (!docs.length) {
      try {
        await global.XMarkStore.createDoc("欢迎使用 墨匣 XNote", WELCOME);
        docs = global.XMarkStore.listDocs();
      } catch (err) {
        global.console.error("[app] 创建示例文档失败：", err);
      }
    }
    library.render(docs, null);
    var params = new URLSearchParams(location.search);
    if (params.get("new") === "1") {
      await newDoc();
      return;
    }
    var last = global.XMarkStore.library.lastOpenId;
    var target = last && docs.some(function (d) { return d.id === last; }) ? last : (docs[0] && docs[0].id);
    if (target) await openDoc(target, { silent: true });
    else showEmpty();
  }

  async function boot() {
    registerIcons();
    var injectedThemePrefs = syncThemeMirrorFromInjectedConfig();
    global.XUI.init({
      theme: injectedThemePrefs || { mode: "dark", skin: "amber", density: "default", motion: "full" },
      i18n: { defaultLocale: "zh-CN" }
    });
    paintHost();
    try {
      await global.XMarkStore.ready;
      // host.ready 里的 sys.info 是异步的：启动早期画的「浏览器 / 窗口托管 / 未知版本」必须在这里纠正，
      // 否则壳里会一直显示错误的运行环境文案。
      paintHost();
      paintStorage();
      state.settings = global.XMarkStore.settings;
      // config.theme 是 XShell 模式的事实源；读盘（含迁移）完成后把最终值同步进 XUI。
      var storedTheme = global.XMarkStore.theme;
      if (storedTheme) {
        if (global.XMarkStore.mode === "xshell") applyThemeToXui(storedTheme);
        rememberTheme(xuiPrefsFromTheme(storedTheme));
      } else {
        rememberTheme(themeConfigFromXui());
      }
      setupLibrary();
      bindOutlineClicks();
      bindEvents();
      setupFrameless();
      if (!state.settings.ui.sidebar) {
        $("sidebar").classList.add("is-hidden");
        $("btnSidebar").setAttribute("aria-pressed", "false");
      }
      if (state.settings.ui.outline) {
        $("outlinePanel").hidden = false;
        $("btnOutline").setAttribute("aria-pressed", "true");
        $("navOutline").classList.add("is-active");
      }
      paintThemeButton();
      paintSyncState(hasRemote() ? "idle" : "off", hasRemote() ? "同步" : "未配置同步");

      /* 外壳就绪 ≠ 编辑器就绪。
       *
       * 以前这里 await restoreSession()，而 restoreSession → openDoc → ensureCritical 要等
       * 592KB 的 lute：弱网 1Mbps 下用户盯着转圈 4.7s 才能看到侧栏和编辑区。
       * 现在：先把外壳交出来（侧栏/顶栏/按钮立刻可用），文档打开退到后台；
       * 打开过程中编辑区显示骨架，内核到齐再挂 Vditor（见 openDoc / onEditorReady）。 */
      if ($("bootScreen")) $("bootScreen").hidden = true;
      $("app").setAttribute("data-ready", "1");
      state.booted = true;
      paintIconSlots(document);

      restoreSession().catch(function (err) {
        console.error("[app] 恢复会话失败：", err);
        showEditorError("恢复文档失败：" + (err.message || err));
      });
      // 开了「保存后自动同步」的人，启动时也顺带同步一次（等文档先打开，别抢带宽）
      if (state.settings.remote.autoSync && hasRemote()) {
        global.setTimeout(function () { runSync({ silent: true }); }, 6000);
      }
    } catch (err) {
      console.error("[app] 启动失败：", err);
      if ($("bootScreen")) {
        $("bootScreen").hidden = false;
        $("bootScreen").innerHTML = '<p style="color:var(--danger)">启动失败：' + escapeHtml(err.message || String(err)) + "</p>" +
          '<button class="xui-btn is-sm" type="button" onclick="location.reload()">重新载入</button>';
      }
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }

  // 暴露少量调试入口（控制台里排查问题用；不作为公开 API）
  global.XMarkApp = {
    state: state,
    openDoc: openDoc,
    saveNow: saveNow,
    /** pwa.js 换版刷新前会 await 它；没有它就只能「先刷新再祈祷落盘完成」。 */
    flushPendingSave: flushPendingSave,
    hasUnsaved: function () { return !!state.dirty; },
    checkUpdate: checkUpdate,
    newDoc: newDoc,
    importFolder: importFolder,
    settings: openSettings,
    // 供 e2e / 控制台排查：直接触发导出与查找，免得为了让测试认识菜单 DOM 而加钩子
    exportMarkdown: exportMarkdown,
    exportHTML: exportHTML,
    copyMarkdown: copyMarkdown,
    openFind: openFind,
    updateFind: updateFind,
    replaceAll: replaceAll,
    // e2e 用：把「粘贴图片」这条链路暴露出来，免得为了测试去造一个真实的剪贴板事件
    uploadImage: uploadImageFromEditor,
    runSync: runSync
  };
})(window);

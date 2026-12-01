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
    titleTimer: null,
    savedAt: 0,
    settings: null,
    editorMounted: false,
    outline: [],
    outlineSpy: null,
    stats: { words: 0, chars: 0, lines: 0 },
    find: { open: false, replace: false, ranges: [], current: -1, query: "" }
  };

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
      onBlur: function () { if (state.dirty) saveNow("失焦"); },
      onTip: function (message) {
        if (global.XUI && global.XUI.ui) global.XUI.ui.toast(message, { type: "warn" });
      }
    };
  }

  function mountEditor() {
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
  }

  function onEditorReady() {
    bindOutlineSpy();
    updateStats(state.content);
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

  function scheduleSave() {
    clearTimeout(state.saveTimer);
    var delay = (state.settings && state.settings.editor.autosaveMs) || 800;
    state.saveTimer = setTimeout(function () {
      saveNow("自动保存");
    }, delay);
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
        syncDocumentTitle(meta.title);
        setSaveState("saved", "已保存 · " + formatClock(state.savedAt));
        if (meta.title && $("docTitle") && document.activeElement !== $("docTitle")) {
          $("docTitle").value = meta.title;
        }
        paintStorage();
        if (library) library.render(global.XMarkStore.listDocs(), id);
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
    try {
      await global.XMarkEditor.ensureCritical(content);
    } catch (err) {
      global.XUI.ui.toast("编辑器资源加载失败：" + (err.message || err) + "（离线首次打开需要先联网加载一次）", {
        type: "error",
        duration: 9000
      });
    }
    state.doc = meta;
    state.content = content;
    state.dirty = false;
    state.savedAt = meta.updatedAt;

    $("emptyState").hidden = true;
    $("docTitle").value = meta.title;
    syncDocumentTitle(meta.title);
    setSaveState("saved", meta.updatedAt ? "已保存 · " + formatClock(meta.updatedAt) : "已保存");
    updateStats(content);
    renderOutline(content);
    mountEditor();
    if (library) {
      library.setActive(id);
      library.render(global.XMarkStore.listDocs(), id);
    }
    paintStorage();
    global.XMarkStore.setLastOpen(id).catch(function () { /* 忽略 */ });
    // Mermaid 3.4MB：先让编辑器可用，再在后台补图；只有用户还没动过正文时才重渲染
    if (global.XMarkEditor.needsMermaid && global.XMarkEditor.needsMermaid(content)) {
      global.XMarkEditor.ensureAssets(content).then(function () {
        if (state.doc && state.doc.id === id && !state.dirty && !options.silentMermaid) {
          global.XMarkEditor.setValue(state.content);
        }
      }).catch(function () { /* 没加载成功就保留代码块，下次编辑会再试 */ });
    }
    closeFind(true);
    if (!options.silent) {
      setTimeout(function () { global.XMarkEditor.focus(); }, 30);
    }
  }

  function showEmpty() {
    $("emptyState").hidden = false;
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
      "</section>"
    ].join("");

    global.XUI.ui.dialog({
      title: "设置",
      body: body,
      size: "lg",
      actions: [{ label: "完成", variant: "primary", onClick: function () { return true; } }]
    });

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
        '<span class="xui-field-hint">源码：github.com/xiaozhai-dev/markdown-editor</span>',
      "</div>"
    ].join("");
    global.XUI.ui.dialog({
      title: "关于 墨匣 XNote",
      body: body,
      actions: [{ label: "关闭", variant: "ghost", onClick: function () { return true; } }]
    });
  }

  /* ---------------- 命令面板 ---------------- */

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
    if ($("winMax")) $("winMax").addEventListener("click", function () { host.toggleMaximize().catch(function () {}); });
    if ($("winClose")) $("winClose").addEventListener("click", function () { host.closeWindow().catch(function () {}); });

    var titlebar = $("titlebar");
    titlebar.addEventListener("pointerdown", function (ev) {
      if (ev.button !== 0) return;
      if (ev.target.closest("button, a, input")) return;
      host.startDrag().catch(function () {});
    });
    titlebar.addEventListener("dblclick", function (ev) {
      if (ev.target.closest("button, a, input")) return;
      host.toggleMaximize().catch(function () {});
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
      clearTimeout(state.titleTimer);
      state.titleTimer = setTimeout(function () {
        if (!state.doc) return;
        global.XMarkStore.saveDoc(state.doc.id, { title: title.value }).then(function (meta) {
          state.doc = meta;
          syncDocumentTitle(meta.title);
          library.render(global.XMarkStore.listDocs(), meta.id);
        }).catch(function () {});
      }, 500);
    });
    title.addEventListener("keydown", function (ev) {
      if (ev.key === "Enter") {
        ev.preventDefault();
        title.blur();
      }
    });
    title.addEventListener("blur", function () {
      if (state.doc && title.value.trim() !== state.doc.title) {
        global.XMarkStore.saveDoc(state.doc.id, { title: title.value }).then(function (meta) {
          state.doc = meta;
          syncDocumentTitle(meta.title);
          library.render(global.XMarkStore.listDocs(), meta.id);
        }).catch(function () {});
      }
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

    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState === "hidden" && state.dirty) saveNow("切换到后台");
    });
    global.addEventListener("pagehide", function () {
      if (state.dirty) saveNow("页面关闭");
    });
    global.addEventListener("beforeunload", function (ev) {
      if (state.dirty) {
        saveNow("关闭页面");
        ev.preventDefault();
        ev.returnValue = "";
      }
    });

    setupDropZone();
    paintThemeButton();
    if (global.XUI.theme.onChange) {
      global.XUI.theme.onChange(function () {
        paintThemeButton();
        syncThemeToEditor();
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
    global.XUI.init({
      theme: { mode: "dark", skin: "amber", density: "default", motion: "full" },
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
      setupLibrary();
      bindOutlineClicks();
      bindEvents();
      setupFrameless();
      await restoreSession();
      paintHost();
      paintStorage();
      if (!state.settings.ui.sidebar) {
        $("sidebar").classList.add("is-hidden");
        $("btnSidebar").setAttribute("aria-pressed", "false");
      }
      if (state.settings.ui.outline) {
        $("outlinePanel").hidden = false;
        $("btnOutline").setAttribute("aria-pressed", "true");
        $("navOutline").classList.add("is-active");
      }
      paintStorage();
      paintThemeButton();
      if ($("bootScreen")) $("bootScreen").hidden = true;
      $("app").setAttribute("data-ready", "1");
      state.booted = true;
      paintIconSlots(document);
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
    newDoc: newDoc,
    importFolder: importFolder,
    settings: openSettings,
    // 供 e2e / 控制台排查：直接触发导出与查找，免得为了让测试认识菜单 DOM 而加钩子
    exportMarkdown: exportMarkdown,
    exportHTML: exportHTML,
    copyMarkdown: copyMarkdown,
    openFind: openFind,
    updateFind: updateFind,
    replaceAll: replaceAll
  };
})(window);

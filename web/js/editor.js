/* 编辑器内核封装（js/editor.js）
 *
 * 选型：Vditor（本地 vendored，cdn 指向 ./vendor/vditor），默认 IR（即时渲染）模式。
 * 这一层只做四件事：
 *   1. 把 Vditor 的构造参数收敛成「XNote 的编辑器配置」（模式/主题/字号/行宽/打字机）；
 *   2. 暴露稳定的读写 API（getValue/setValue/getHTML/focus/destroy），不让 UI 直接摸实例；
 *   3. 接管图片粘贴/拖拽：不联网，按 data URL 内嵌进 Markdown（有体积上限）；
 *   4. 给查找/大纲提供「当前可搜索的根节点」与标题跳转。
 */
(function (global) {
  "use strict";

  // 注意结尾不要带斜杠：Vditor 自己会拼 '/dist/...'，多一个斜杠会变成
  // vendor/vditor//dist/...，与 SW 预缓存里的路径（单斜杠）对不上，离线时图标/KaTeX 就 404。
  var CDN = (function () {
    var base = "./vendor/vditor";
    try {
      var s = document.currentScript;
      if (s && s.src) base = new URL("../vendor/vditor/", s.src).href;
    } catch (e) { /* file:// 下 currentScript 也可能拿不到，退回相对路径 */ }
    return String(base).replace(/\/+$/, "");
  })();

  /** 工具栏：只保留写 Markdown 真正会用到的动作，其余交给命令面板与快捷键。 */
  var TOOLBAR = [
    "headings", "bold", "italic", "strike", "|",
    "list", "ordered-list", "check", "|",
    "quote", "code", "inline-code", "table", "line", "|",
    "link", "upload", "|",
    "undo", "redo", "|",
    "both", "preview", "export", "fullscreen"
  ];

  /**
   * Vditor 自己的加载器（addScript）用的是**同步 XHR**，而 Service Worker 不拦截同步 XHR。
   * 结果就是：断网重开后，lute / 图标 / KaTeX 会直接从网络失败（页面还能开，编辑器起不来）。
   * 因此这里提前用普通 <script> 把它们加载好，并写入 Vditor 期望的 id：
   * Vditor 看到同 id 的脚本就不再走同步 XHR，也不会重复加载。
   */
  var ASSETS = {
    lute: { src: CDN + "/dist/js/lute/lute.min.js", id: "vditorLuteScript" },
    i18n: { src: CDN + "/dist/js/i18n/zh_CN.js", id: "vditorI18nScriptzh_CN" },
    icons: { src: CDN + "/dist/js/icons/ant.js", id: "vditorIconScript" },
    hljs: { src: CDN + "/dist/js/highlight.js/highlight.min.js?v=11.7.0", id: "vditorHljsScript" },
    hljsThird: { src: CDN + "/dist/js/highlight.js/third-languages.js?v=1.0.1", id: "vditorHljsThirdScript" },
    katex: { src: CDN + "/dist/js/katex/katex.min.js?v=0.16.9", id: "vditorKatexScript" },
    mhchem: { src: CDN + "/dist/js/katex/mhchem.min.js?v=0.16.9", id: "vditorKatexChemScript" },
    mermaid: { src: CDN + "/dist/js/mermaid/mermaid.min.js?v=11.16.1", id: "vditorMermaidScript" }
  };

  var loading = Object.create(null);

  function loadAsset(asset) {
    if (!asset) return Promise.resolve(true);
    if (loading[asset.id]) return loading[asset.id];
    if (asset.css) {
      var existing = document.getElementById(asset.id);
      if (existing) return Promise.resolve(true);
      loading[asset.id] = new Promise(function (resolve, reject) {
        var link = document.createElement("link");
        link.rel = "stylesheet";
        link.href = asset.src;
        link.id = asset.id;
        link.addEventListener("load", function () { resolve(true); });
        link.addEventListener("error", function () { reject(new Error("样式加载失败：" + asset.src)); });
        document.head.appendChild(link);
      });
      return loading[asset.id];
    }
    if (document.getElementById(asset.id)) return Promise.resolve(true);
    loading[asset.id] = new Promise(function (resolve, reject) {
      var script = document.createElement("script");
      script.src = asset.src;
      script.id = asset.id;
      script.async = true;
      script.addEventListener("load", function () { resolve(true); });
      script.addEventListener("error", function () {
        delete loading[asset.id];
        reject(new Error("脚本加载失败：" + asset.src));
      });
      (document.head || document.documentElement).appendChild(script);
    });
    return loading[asset.id];
  }

  function hasFence(md, lang) {
    var re = lang
      ? new RegExp("^\\s{0,3}(?:\u0060{3,}|~{3,})\\s*" + lang + "\\b", "m")
      : /^\s{0,3}(?:\u0060{3,}|~{3,})/m;
    return re.test(String(md || ""));
  }

  function needsMermaid(md) {
    return hasFence(md, "mermaid");
  }

  /**
   * 打开文档前必须就绪的资源（不含 Mermaid：3.4MB，等它会让首屏白等）。
   * 依赖是有顺序的：mhchem 必须等 katex（否则读不到 katex.__defineMacro），
   * third-languages 必须等 hljs（否则顶层就调 hljs.registerLanguage）。
   */
  function ensureCritical(md) {
    var text = String(md || "");
    var tasks = [Promise.all([ASSETS.lute, ASSETS.i18n, ASSETS.icons].map(loadAsset))];
    if (hasFence(text)) {
      tasks.push(loadAsset(ASSETS.hljs).then(function () { return loadAsset(ASSETS.hljsThird); }));
    }
    if (/\$[^$\n]+\$/.test(text)) {
      tasks.push(loadAsset(ASSETS.katex).then(function () { return loadAsset(ASSETS.mhchem); }));
    }
    return Promise.all(tasks);
  }

  /** 全部资源（含 Mermaid）；内部按需加载，可重复调用。 */
  function ensureAssets(md) {
    return ensureCritical(md).then(function () {
      if (needsMermaid(md)) return loadAsset(ASSETS.mermaid);
      return true;
    });
  }

  function isLoaded() {
    return !!document.getElementById(ASSETS.lute.id);
  }

  var instance = null;
  var hostEl = null;
  var options = {};
  var ready = false;
  var readyCallbacks = [];
  var MAX_IMAGE_BYTES = 3 * 1024 * 1024;
  /** 走图床时的上限：不塞进 .md，所以可以比内嵌宽松得多。 */
  var MAX_REMOTE_IMAGE_BYTES = 20 * 1024 * 1024;

  function whenReady(fn) {
    if (ready) fn();
    else readyCallbacks.push(fn);
  }

  function fireReady() {
    ready = true;
    var list = readyCallbacks.slice();
    readyCallbacks.length = 0;
    list.forEach(function (fn) {
      try { fn(); } catch (err) { global.console.warn("[editor] ready 回调失败：", err); }
    });
  }

  function fileToDataUrl(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () { resolve(String(reader.result || "")); };
      reader.onerror = function () { reject(reader.error || new Error("读取文件失败")); };
      reader.readAsDataURL(file);
    });
  }

  function safeAlt(name) {
    return String(name || "image").replace(/\.[^.]+$/, "").replace(/[\[\]\n\r]/g, " ").slice(0, 80) || "image";
  }

  /**
   * Vditor 的 upload.handler 语义：返回字符串 = 错误提示；返回 null = 由内核默认上传。
   * 我们不在上传文件，所以在这里自己把图片转成 Markdown 插进正文，然后返回 null 结束流程。
   *
   * 两条路径：
   *   1. 配了图床（options.onImage 返回 URL）→ 正文写外链，.md 里不再有 base64；
   *   2. 没配 / 上传失败 → 退回 data URL 内嵌（本地优先的老行为，受 MAX_IMAGE_BYTES 限制）。
   * 为什么值得区分：3MB 的图变成约 4MB 的 base64 文本，每次自动保存都要把整篇重写一遍。
   */
  function insertImageMd(file) {
    var handler = options.onImage;
    var remote = typeof handler === "function"
      ? Promise.resolve().then(function () { return handler(file); })
      : Promise.resolve(null);
    function embed() {
      if (file.size > MAX_IMAGE_BYTES) {
        throw new Error("图片超过 " + Math.round(MAX_IMAGE_BYTES / 1024 / 1024) + "MB，且没有可用的图床（设置 → 远端与同步）");
      }
      return fileToDataUrl(file).then(function (data) {
        return "![" + safeAlt(file.name) + "](" + data + ")";
      });
    }
    return remote.then(function (url) {
      if (url) return "![" + safeAlt(file.name) + "](" + url + ")";
      return embed();
    }, function (err) {
      // 图床失败要给可读的提示，同时留一条「内嵌」退路：不让人贴了图却什么都没发生
      if (options.onTip) {
        options.onTip("图片上传失败（" + ((err && err.message) || err) + "），已改为内嵌到正文");
      }
      if (file.size > MAX_IMAGE_BYTES) throw err;
      return embed();
    });
  }

  function uploadHandler(files) {
    var list = Array.prototype.slice.call(files || []).filter(function (f) {
      return f && /^image\//.test(f.type || "");
    });
    if (!list.length) {
      return "目前只支持插入图片（截图粘贴 / 拖拽图片文件）";
    }
    var tooBig = list.filter(function (f) { return f.size > MAX_REMOTE_IMAGE_BYTES; });
    if (tooBig.length) {
      return "图片超过 " + Math.round(MAX_REMOTE_IMAGE_BYTES / 1024 / 1024) + "MB，请先压缩";
    }
    Promise.all(list.map(insertImageMd)).then(function (items) {
      var ok = insertValue(items.join("\n\n") + "\n\n");
      if (!ok && options.onTip) options.onTip("图片已读取，但插入失败，请把光标放进正文再试");
    }).catch(function (err) {
      if (options.onTip) options.onTip("插入图片失败：" + (err.message || err));
    });
    return null;
  }

  function mount(o) {
    if (!global.Vditor) {
      throw new Error("Vditor 未加载：检查 vendor/vditor/dist/index.min.js 是否存在");
    }
    if (!isLoaded()) {
      throw new Error("编辑器资源尚未就绪：调用 XMarkEditor.ensureAssets(markdown) 后再 mount");
    }
    options = o || {};
    hostEl = typeof o.el === "string" ? document.getElementById(o.el) : o.el;
    if (!hostEl) throw new Error("编辑器挂载点不存在");
    hostEl.innerHTML = "";
    ready = false;

    var dark = !!o.dark;
    var mode = o.mode === "sv" ? "sv" : "ir";
    var fontSize = o.fontSize || 16;
    var lineWidth = o.lineWidth || 780;

    hostEl.style.setProperty("--xnote-font-size", fontSize + "px");
    hostEl.style.setProperty("--xnote-line-width", lineWidth + "px");
    if (o.lineHeight) hostEl.style.setProperty("--xnote-line-height", String(o.lineHeight));

    instance = new global.Vditor(hostEl, {
      cdn: CDN,
      lang: "zh_CN",
      icon: "ant",
      theme: dark ? "dark" : "classic",
      mode: mode,
      height: "100%",
      width: "100%",
      value: o.value || "",
      placeholder: "开始写点什么… 支持 Markdown / 表格 / 公式 / Mermaid",
      cache: { enable: false },
      undoDelay: 500,
      typewriterMode: !!o.typewriter,
      toolbar: TOOLBAR,
      toolbarConfig: { pin: false },
      counter: { enable: false },
      outline: { enable: false },
      preview: {
        delay: 220,
        actions: [],
        hljs: {
          enable: true,
          lineNumber: false,
          style: dark ? "github-dark" : "github"
        },
        math: { engine: "KaTeX", inlineDigit: false },
        markdown: { toc: true, mark: true, footnotes: true, autoSpace: true },
        theme: {
          current: dark ? "dark" : "light",
          path: CDN + "/dist/css/content-theme"
        }
      },
      link: { isOpen: false },
      image: { isPreview: true },
      upload: {
        accept: "image/*",
        max: MAX_REMOTE_IMAGE_BYTES,
        handler: uploadHandler
      },
      classes: { preview: "vditor-reset" },
      input: function (value) {
        if (options.onInput) options.onInput(value);
      },
      after: function () {
        fireReady();
        if (options.onReady) options.onReady();
      },
      keydown: function (ev) {
        if (options.onKeydown) options.onKeydown(ev);
      },
      focus: function (value) {
        if (options.onFocus) options.onFocus(value);
      },
      blur: function (value) {
        if (options.onBlur) options.onBlur(value);
      }
    });

    return instance;
  }

  function isReady() {
    return ready;
  }

  function getValue() {
    return instance ? instance.getValue() : "";
  }

  function setValue(md) {
    if (!instance) return;
    instance.setValue(md == null ? "" : String(md), true);
  }

  function getHTML() {
    return instance ? instance.getHTML() : "";
  }

  function focus() {
    if (instance) instance.focus();
  }

  function insertValue(md) {
    if (!instance) return false;
    try {
      instance.insertValue(md, true);
      return true;
    } catch (err) {
      global.console.warn("[editor] 插入失败：", err);
      return false;
    }
  }

  function insertMD(md) {
    if (!instance) return false;
    try {
      instance.insertMD(md);
      return true;
    } catch (err) {
      global.console.warn("[editor] 插入 Markdown 失败：", err);
      return false;
    }
  }

  function setTheme(dark) {
    if (!instance) return;
    try {
      instance.setTheme(
        dark ? "dark" : "classic",
        dark ? "dark" : "light",
        dark ? "github-dark" : "github"
      );
      hostEl.style.setProperty("--xnote-code-theme", dark ? "github-dark" : "github");
    } catch (err) {
      global.console.warn("[editor] 切换主题失败：", err);
    }
  }

  function setFontSize(px) {
    if (hostEl) hostEl.style.setProperty("--xnote-font-size", Number(px) + "px");
  }

  function setLineWidth(px) {
    if (hostEl) hostEl.style.setProperty("--xnote-line-width", Number(px) + "px");
  }

  function setTypewriter(on) {
    if (!instance) return;
    try {
      instance.setTypewriterMode ? instance.setTypewriterMode(!!on) : null;
    } catch (err) { /* 旧版本没有这个方法，静默降级 */ }
    if (instance.vditor && instance.vditor.options) {
      instance.vditor.options.typewriterMode = !!on;
    }
  }

  function getMode() {
    return instance ? instance.getCurrentMode() : null;
  }

  /**
   * 可搜索 / 可滚动的内容根节点。Vditor 的 DOM 是「三套模式各占一个容器」：
   *   IR      → .vditor-ir > pre.vditor-reset
   *   SV      → pre.vditor-sv.vditor-reset
   *   Preview → .vditor-preview > .vditor-reset
   * 这里按当前模式挑，找不到就退回整个内容区，绝不返回 null 让调用方空转。
   */
  function getSearchRoot() {
    if (!hostEl) return null;
    var mode = getMode();
    if (mode === "sv") {
      return hostEl.querySelector(".vditor-sv") || hostEl.querySelector(".vditor-content");
    }
    if (mode === "wysiwyg") {
      var wys = hostEl.querySelector(".vditor-wysiwyg > .vditor-reset");
      if (wys) return wys;
    }
    var preview = hostEl.querySelector(".vditor-preview > .vditor-reset");
    if (preview && preview.offsetParent !== null && preview.textContent.trim()) return preview;
    return hostEl.querySelector(".vditor-ir > .vditor-reset") || hostEl.querySelector(".vditor-content");
  }

  function getHeadingElements() {
    var root = getSearchRoot();
    if (!root) return [];
    return Array.prototype.slice.call(root.querySelectorAll("h1,h2,h3,h4,h5,h6"));
  }

  /** 当前模式下真正滚动的容器（IR 是根 pre 自己；SV / Preview 是外层容器）。 */
  function getScroller() {
    if (!hostEl) return null;
    var mode = getMode();
    if (mode === "sv") return hostEl.querySelector(".vditor-sv") || hostEl.querySelector(".vditor-content");
    if (mode === "wysiwyg") {
      var wys = hostEl.querySelector(".vditor-wysiwyg > .vditor-reset");
      if (wys) return wys;
    }
    if (mode === "ir") {
      return hostEl.querySelector(".vditor-ir > .vditor-reset") || hostEl.querySelector(".vditor-ir");
    }
    return hostEl.querySelector(".vditor-preview") || hostEl.querySelector(".vditor-content");
  }

  function scrollToHeading(index) {
    var headings = getHeadingElements();
    var el = headings[index];
    if (!el) return false;
    try {
      el.scrollIntoView({ block: "start", behavior: "smooth" });
    } catch (err) {
      el.scrollIntoView();
    }
    return true;
  }

  function scrollToTop() {
    var root = getSearchRoot();
    if (!root) return;
    var scroller = root.closest(".vditor-ir, .vditor-preview, .vditor-sv, .vditor-content");
    if (scroller && scroller.scrollTo) scroller.scrollTo({ top: 0, behavior: "smooth" });
    else if (root.parentElement) root.parentElement.scrollTop = 0;
  }

  /** 渲染后的 DOM 根（导出 HTML 用）：IR / WYSIWYG 取编辑区，SV 取预览区。 */
  function getRenderedRoot() {
    if (!hostEl) return null;
    var mode = getMode();
    if (mode === "wysiwyg") return hostEl.querySelector(".vditor-wysiwyg > .vditor-reset");
    if (mode === "ir") return hostEl.querySelector(".vditor-ir > .vditor-reset");
    var preview = hostEl.querySelector(".vditor-preview > .vditor-reset");
    return preview && preview.textContent.trim() ? preview : null;
  }

  function destroy() {
    if (instance) {
      try { instance.destroy(); } catch (err) { global.console.warn("[editor] 销毁失败：", err); }
    }
    instance = null;
    ready = false;
    if (hostEl) hostEl.innerHTML = "";
  }

  function setPreviewMode(mode) {
    if (!instance) return;
    try {
      instance.setPreviewMode(mode);
    } catch (err) { /* 忽略 */ }
  }

  function toggleToolbarPreview() {
    // 复用 Vditor 自己的预览按钮：它维护了模式切换时的滚动位置与状态
    var btn = hostEl && hostEl.querySelector('.vditor-toolbar__item button[data-type="preview"]');
    if (btn) btn.click();
    return !!btn;
  }

  global.XMarkEditor = Object.freeze({
    CDN: CDN,
    ensureAssets: ensureAssets,
    ensureCritical: ensureCritical,
    needsMermaid: needsMermaid,
    isLoaded: isLoaded,
    mount: mount,
    isReady: isReady,
    whenReady: whenReady,
    getValue: getValue,
    setValue: setValue,
    getHTML: getHTML,
    getMode: getMode,
    focus: focus,
    insertValue: insertValue,
    insertMD: insertMD,
    setTheme: setTheme,
    setFontSize: setFontSize,
    setLineWidth: setLineWidth,
    setTypewriter: setTypewriter,
    getSearchRoot: getSearchRoot,
    getRenderedRoot: getRenderedRoot,
    getScroller: getScroller,
    getHeadingElements: getHeadingElements,
    scrollToHeading: scrollToHeading,
    scrollToTop: scrollToTop,
    setPreviewMode: setPreviewMode,
    toggleToolbarPreview: toggleToolbarPreview,
    destroy: destroy
  });
})(window);

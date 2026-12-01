/* 文档库侧栏（js/library.js）
 *
 * 只做渲染与交互，不碰存储：数据由 app.js 传进来，动作通过 hooks 回调出去。
 * 这样「列表长什么样」和「保存怎么做」可以分别改，不会互相牵扯。
 */
(function (global) {
  "use strict";

  var refs = null;
  var hooks = {};
  var docs = [];
  var activeId = null;
  var query = "";

  function escapeHtml(text) {
    return String(text == null ? "" : text)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function formatRelative(ts) {
    if (!ts) return "刚刚";
    var diff = Date.now() - ts;
    if (diff < 60 * 1000) return "刚刚";
    if (diff < 60 * 60 * 1000) return Math.floor(diff / 60000) + " 分钟前";
    if (diff < 24 * 60 * 60 * 1000) return Math.floor(diff / 3600000) + " 小时前";
    if (diff < 48 * 60 * 60 * 1000) return "昨天";
    var d = new Date(ts);
    var now = new Date();
    var sameYear = d.getFullYear() === now.getFullYear();
    var mm = String(d.getMonth() + 1).padStart(2, "0");
    var dd = String(d.getDate()).padStart(2, "0");
    return sameYear ? mm + "-" + dd : d.getFullYear() + "-" + mm + "-" + dd;
  }

  function matches(doc) {
    if (!query) return true;
    var q = query.toLowerCase();
    return String(doc.title || "").toLowerCase().indexOf(q) >= 0 ||
      String(doc.excerpt || "").toLowerCase().indexOf(q) >= 0;
  }

  function itemHtml(doc, isActive) {
    var pinned = doc.pinned ? '<span class="app-doc-item-pin" title="已置顶">' + global.XUI.icons.svg("hash", 12) + "</span>" : "";
    var excerpt = query ? '<span class="app-doc-item-excerpt">' + escapeHtml(doc.excerpt || "（空文档）") + "</span>" : "";
    return (
      '<li role="presentation">' +
        '<div class="app-doc-item' + (isActive ? " is-active" : "") + '" role="option" tabindex="0" aria-selected="' + (isActive ? "true" : "false") + '" data-id="' + escapeHtml(doc.id) + '">' +
          '<div class="app-doc-item-row">' +
            pinned +
            '<span class="app-doc-item-title" title="' + escapeHtml(doc.title) + '">' + escapeHtml(doc.title || "未命名文档") + "</span>" +
          "</div>" +
          '<div class="app-doc-item-meta">' +
            '<span>' + formatRelative(doc.updatedAt) + "</span>" +
            '<span aria-hidden="true">·</span>' +
            "<span>" + (doc.words || 0) + " 字</span>" +
            excerpt +
          "</div>" +
          '<button class="app-doc-item-more" type="button" data-more="' + escapeHtml(doc.id) + '" aria-label="文档操作" title="文档操作">' +
            global.XUI.icons.svg("more", 14) +
          "</button>" +
        "</div>" +
      "</li>"
    );
  }

  function render() {
    if (!refs) return;
    var list = docs.filter(matches);
    refs.count.textContent = String(docs.length);
    refs.empty.hidden = !(docs.length > 0 && list.length === 0);
    if (docs.length === 0) {
      refs.list.innerHTML = "";
      refs.empty.hidden = true;
      return;
    }
    var pinned = list.filter(function (d) { return d.pinned; });
    var rest = list.filter(function (d) { return !d.pinned; });
    var html = "";
    var group = function (label, arr) {
      if (!arr.length) return;
      if (pinned.length && !query) html += '<li class="app-doc-group-label" role="presentation">' + label + "</li>";
      arr.forEach(function (doc) {
        html += itemHtml(doc, doc.id === activeId);
      });
    };
    group("置顶", pinned);
    group("最近更新", rest);
    refs.list.innerHTML = html;
  }

  function bind() {
    refs.list.addEventListener("click", function (ev) {
      var more = ev.target.closest && ev.target.closest("[data-more]");
      if (more) {
        ev.stopPropagation();
        var id = more.getAttribute("data-more");
        if (hooks.onMenu) hooks.onMenu(id, more);
        return;
      }
      var item = ev.target.closest && ev.target.closest(".app-doc-item");
      if (item && hooks.onOpen) hooks.onOpen(item.getAttribute("data-id"));
    });

    refs.list.addEventListener("dblclick", function (ev) {
      var item = ev.target.closest && ev.target.closest(".app-doc-item");
      if (item && hooks.onRename) hooks.onRename(item.getAttribute("data-id"));
    });

    refs.list.addEventListener("contextmenu", function (ev) {
      var item = ev.target.closest && ev.target.closest(".app-doc-item");
      if (!item) return;
      ev.preventDefault();
      if (hooks.onContextMenu) hooks.onContextMenu(item.getAttribute("data-id"), ev.clientX, ev.clientY);
    });

    refs.list.addEventListener("keydown", function (ev) {
      var item = ev.target.closest && ev.target.closest(".app-doc-item");
      if (!item) return;
      var id = item.getAttribute("data-id");
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        if (hooks.onOpen) hooks.onOpen(id);
      } else if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
        ev.preventDefault();
        var items = Array.prototype.slice.call(refs.list.querySelectorAll(".app-doc-item"));
        var idx = items.indexOf(item);
        var next = items[idx + (ev.key === "ArrowDown" ? 1 : -1)];
        if (next) next.focus();
      }
    });

    if (refs.search) {
      var timer = null;
      refs.search.addEventListener("input", function () {
        query = refs.search.value.trim();
        if (refs.searchClear) refs.searchClear.hidden = !query;
        clearTimeout(timer);
        timer = setTimeout(render, 80);
      });
      refs.search.addEventListener("keydown", function (ev) {
        if (ev.key === "Escape" && query) {
          ev.preventDefault();
          clearQuery();
        }
      });
    }

    if (refs.searchClear) {
      refs.searchClear.addEventListener("click", function () {
        clearQuery();
        if (refs.search) refs.search.focus();
      });
    }
  }

  function clearQuery() {
    query = "";
    if (refs.search) refs.search.value = "";
    if (refs.searchClear) refs.searchClear.hidden = true;
    render();
  }

  function create(options) {
    refs = {
      list: document.getElementById(options.ids.list),
      empty: document.getElementById(options.ids.empty),
      count: document.getElementById(options.ids.count),
      search: options.ids.search ? document.getElementById(options.ids.search) : null,
      searchClear: options.ids.searchClear ? document.getElementById(options.ids.searchClear) : null
    };
    hooks = options.hooks || {};
    bind();
    return {
      render: function (nextDocs, nextActiveId) {
        docs = (nextDocs || []).slice();
        activeId = nextActiveId || null;
        render();
      },
      setActive: function (id) {
        activeId = id || null;
        render();
      },
      docs: function () { return docs.slice(); },
      query: function () { return query; },
      focusSearch: function () {
        if (refs.search) {
          refs.search.focus();
          refs.search.select();
        }
      },
      clearQuery: clearQuery,
      refresh: render
    };
  }

  global.XMarkLibrary = Object.freeze({
    create: create,
    formatRelative: formatRelative
  });
})(window);

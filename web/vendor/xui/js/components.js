/* ==========================================================================
 * XUI Interactive Component Behaviors — Zero Dependencies
 *
 * Includes:
 *   - Toast notifications (success/warn/error/info + action button)
 *   - Dialog & Confirm (focus trap, Esc close, focus restore)
 *   - Drawer (left/right slide panel)
 *   - Context / Dropdown Menu (viewport clamped, keyboard navigable)
 *   - Command Palette (Ctrl+K / Cmd+K fuzzy search)
 *   - Tabs, TreeView, Resizable SplitPanes, VirtualList (overscan ±10)
 * ========================================================================== */
(function (root) {
  "use strict";

  var XUI = (root.XUI = root.XUI || {});

  function t(key) {
    return XUI.i18n ? XUI.i18n.t(key) : key;
  }

  function icon(name, size) {
    return XUI.icons ? XUI.icons.svg(name, size) : "";
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function getFocusables(container) {
    return Array.prototype.slice.call(
      container.querySelectorAll(
        'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
      )
    ).filter(function (node) {
      return node.offsetParent !== null || node === document.activeElement;
    });
  }

  /* ---------- Pointer Capture Guards ----------
   * set/releasePointerCapture throw when the pointer id is no longer active
   * (fast release, synthetic events, some WebView2 cases). Capture is an
   * optimization, never a requirement, so failures must not abort the handler.
   */
  function capturePointer(node, id) {
    try { if (node.setPointerCapture) node.setPointerCapture(id); } catch (e) { /* non-fatal */ }
  }

  function releasePointer(node, id) {
    try { if (node.releasePointerCapture) node.releasePointerCapture(id); } catch (e) { /* non-fatal */ }
  }

  /* ---------- Shared Motion Helpers ----------
   * Overlays stay mounted while their leave transition plays, so exits are
   * interruptible and never snap. Timings are read from computed style, which
   * means data-motion="reduced" (0.01ms) collapses to a near-instant teardown.
   */
  function maxTime(list) {
    if (!list) return 0;
    return String(list).split(",").reduce(function (max, part) {
      var v = parseFloat(part);
      if (isNaN(v)) return max;
      return Math.max(max, /ms\s*$/.test(part.trim()) ? v : v * 1000);
    }, 0);
  }

  /* Run `done` once the node's leave transition settles (transitionend or a timed fallback). */
  function afterTransition(node, done) {
    var cs = window.getComputedStyle(node);
    var total = Math.max(maxTime(cs.transitionDuration), maxTime(cs.transitionDelay));
    var settled = false;
    var timer = null;
    function finish() {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      node.removeEventListener("transitionend", onEnd);
      done();
    }
    function onEnd(ev) { if (ev.target === node) finish(); }
    node.addEventListener("transitionend", onEnd);
    timer = setTimeout(finish, total + 48);
    return {
      cancel: function () {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        node.removeEventListener("transitionend", onEnd);
      }
    };
  }

  /* ========================================================================
   * 1. Toast
   * ======================================================================== */
  var toastStack = null;

  function ensureToastStack() {
    if (!toastStack || !toastStack.parentNode) {
      toastStack = el("div", "xui-toast-stack");
      toastStack.setAttribute("aria-live", "polite");
      document.body.appendChild(toastStack);
    }
    return toastStack;
  }

  function toast(message, opts) {
    var o = opts || {};
    var stack = ensureToastStack();
    var node = el("div", "xui-toast" + (o.type ? " is-" + o.type : ""));
    node.setAttribute("role", "status");

    var TYPE_ICONS = { success: "check", warn: "warn", error: "warn", info: "info" };
    if (o.type && TYPE_ICONS[o.type]) {
      var ic = el("span", "xui-toast-icon");
      ic.innerHTML = icon(TYPE_ICONS[o.type], 16);
      node.appendChild(ic);
    }

    node.appendChild(el("span", "xui-toast-msg", message));

    var duration = o.duration || 3200;
    var closed = false;
    var timer = null;
    var startedAt = Date.now();
    var remaining = duration;

    /* Lifetime meter: a composited bar drained by CSS; the duration is set here so
     * it matches the auto-dismiss timing, and hover freezes both in lockstep. */
    var bar = el("span", "xui-toast-progress");
    bar.setAttribute("aria-hidden", "true");
    bar.style.animationDuration = duration + "ms";

    function dismiss() {
      if (closed) return;
      closed = true;
      if (timer) clearTimeout(timer);
      node.classList.add("is-leaving");
      setTimeout(function () {
        if (node.parentNode) node.parentNode.removeChild(node);
      }, maxTime(window.getComputedStyle(node).animationDuration) + 48);
    }

    function arm(delay) {
      if (timer) clearTimeout(timer);
      startedAt = Date.now();
      remaining = delay;
      timer = setTimeout(dismiss, delay);
    }

    if (o.actionLabel && typeof o.onAction === "function") {
      var btn = el("button", "xui-btn is-sm is-ghost", o.actionLabel);
      btn.type = "button";
      btn.addEventListener("click", function () {
        o.onAction();
        dismiss();
      });
      node.appendChild(btn);
    }

    /* Pause the countdown and its meter while the pointer rests on the toast. */
    node.addEventListener("mouseenter", function () {
      if (timer) {
        remaining -= (Date.now() - startedAt);
        if (remaining < 0) remaining = 0;
        clearTimeout(timer);
        timer = null;
      }
      bar.style.animationPlayState = "paused";
    });
    node.addEventListener("mouseleave", function () {
      if (!closed && !timer) {
        arm(remaining);
        bar.style.animationPlayState = "running";
      }
    });

    node.appendChild(bar);
    arm(duration);
    stack.appendChild(node);
    return { dismiss: dismiss };
  }

  /* ========================================================================
   * 2. Dialog & Confirm (with focus trap & focus restore)
   * ======================================================================== */
  var activeDialog = null;
  var dialogExit = null;

  function closeDialog(immediate) {
    if (!activeDialog) return;
    var state = activeDialog;
    activeDialog = null;
    document.removeEventListener("keydown", state.onKeydown);

    var backdrop = state.backdrop;
    backdrop.classList.remove("is-open");

    function teardown() {
      if (backdrop.parentNode) backdrop.parentNode.removeChild(backdrop);
      if (dialogExit && dialogExit.node === backdrop) dialogExit = null;
    }

    // A pending leave is superseded: cancel it so we never remove a live backdrop.
    if (dialogExit) { dialogExit.cancel(); dialogExit = null; }
    if (immediate === true) {
      teardown();
    } else {
      var handle = afterTransition(backdrop, teardown);
      dialogExit = { node: backdrop, cancel: handle.cancel };
    }

    if (state.lastFocused && typeof state.lastFocused.focus === "function") {
      try { state.lastFocused.focus(); } catch (e) { /* ignore */ }
    }
    if (typeof state.onClose === "function") state.onClose();
  }

  function dialog(opts) {
    closeDialog(true);
    var o = opts || {};
    var lastFocused = document.activeElement;

    var backdrop = el("div", "xui-dialog-backdrop");
    var box = el("div", "xui-dialog" + (o.size === "lg" ? " is-lg" : ""));
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-modal", "true");

    var head = el("div", "xui-dialog-head");
    var title = el("h3", "xui-dialog-title", o.title || "");
    head.appendChild(title);

    if (o.dismissible !== false) {
      var closeBtn = el("button", "xui-icon-btn is-sm");
      closeBtn.type = "button";
      closeBtn.setAttribute("aria-label", t("xui.action.close"));
      closeBtn.innerHTML = icon("close", 16);
      closeBtn.addEventListener("click", closeDialog);
      head.appendChild(closeBtn);
    }

    var body = el("div", "xui-dialog-body");
    if (typeof o.body === "string") body.innerHTML = o.body;
    else if (o.body instanceof HTMLElement) body.appendChild(o.body);

    box.appendChild(head);
    box.appendChild(body);

    if (Array.isArray(o.actions) && o.actions.length) {
      var foot = el("div", "xui-dialog-foot");
      o.actions.forEach(function (act) {
        var b = el("button", "xui-btn" + (act.variant ? " is-" + act.variant : ""), act.label);
        b.type = "button";
        b.addEventListener("click", function () {
          var res = typeof act.onClick === "function" ? act.onClick() : true;
          if (res !== false) closeDialog();
        });
        foot.appendChild(b);
      });
      box.appendChild(foot);
    }

    backdrop.appendChild(box);
    backdrop.addEventListener("click", function (ev) {
      if (ev.target === backdrop && o.dismissible !== false) closeDialog();
    });

    function onKeydown(ev) {
      if (ev.key === "Escape" && o.dismissible !== false) {
        ev.preventDefault();
        closeDialog();
        return;
      }
      if (ev.key === "Tab") {
        var list = getFocusables(box);
        if (!list.length) return;
        var first = list[0], last = list[list.length - 1];
        if (ev.shiftKey && document.activeElement === first) {
          ev.preventDefault();
          last.focus();
        } else if (!ev.shiftKey && document.activeElement === last) {
          ev.preventDefault();
          first.focus();
        }
      }
    }

    document.body.appendChild(backdrop);
    document.addEventListener("keydown", onKeydown);
    activeDialog = { backdrop: backdrop, lastFocused: lastFocused, onKeydown: onKeydown, onClose: o.onClose };

    // Commit the pre-open style before flipping .is-open so the enter transition plays.
    void backdrop.offsetWidth;
    backdrop.classList.add("is-open");

    var focusList = getFocusables(box);
    if (focusList.length) focusList[0].focus();
    else { box.setAttribute("tabindex", "-1"); box.focus(); }

    return { close: closeDialog, element: box };
  }

  function confirm(opts) {
    var o = opts || {};
    return new Promise(function (resolve) {
      var resolved = false;
      function done(val) {
        if (resolved) return;
        resolved = true;
        resolve(val);
      }
      dialog({
        title: o.title || t("xui.action.confirm"),
        body: '<p style="margin:0;color:var(--text-2);line-height:1.55">' + (o.message || "") + "</p>",
        onClose: function () { done(false); },
        actions: [
          { label: o.cancelLabel || t("xui.action.cancel"), variant: "ghost", onClick: function () { done(false); } },
          { label: o.confirmLabel || t("xui.action.confirm"), variant: o.danger ? "danger" : "primary", onClick: function () { done(true); } }
        ]
      });
    });
  }

  /* ========================================================================
   * 3. Drawer
   * ======================================================================== */
  var activeDrawer = null;
  var drawerExit = null;

  function closeDrawer(immediate) {
    if (!activeDrawer) return;
    var state = activeDrawer;
    activeDrawer = null;
    document.removeEventListener("keydown", state.onKeydown);

    var backdrop = state.backdrop;
    var panel = state.panel;
    backdrop.classList.remove("is-open");
    panel.classList.remove("is-open");

    function teardown() {
      if (backdrop.parentNode) backdrop.parentNode.removeChild(backdrop);
      if (panel.parentNode) panel.parentNode.removeChild(panel);
      if (drawerExit && drawerExit.panel === panel) drawerExit = null;
    }

    if (drawerExit) { drawerExit.cancel(); drawerExit = null; }
    if (immediate === true) {
      teardown();
    } else {
      // The panel carries the slide transition, so it decides when teardown is safe.
      var handle = afterTransition(panel, teardown);
      drawerExit = { panel: panel, cancel: handle.cancel };
    }

    if (typeof state.onClose === "function") state.onClose();
  }

  function drawer(opts) {
    closeDrawer(true);
    var o = opts || {};
    var backdrop = el("div", "xui-drawer-backdrop");
    var panel = el("aside", "xui-drawer");
    if (o.side === "left") panel.setAttribute("data-side", "left");
    if (o.width) panel.style.width = typeof o.width === "number" ? o.width + "px" : o.width;

    var head = el("div", "xui-drawer-head");
    head.appendChild(el("strong", "xui-t-small", o.title || ""));
    var closeBtn = el("button", "xui-icon-btn is-sm");
    closeBtn.type = "button";
    closeBtn.innerHTML = icon("close", 16);
    closeBtn.addEventListener("click", closeDrawer);
    head.appendChild(closeBtn);

    var body = el("div", "xui-drawer-body");
    if (typeof o.body === "string") body.innerHTML = o.body;
    else if (o.body instanceof HTMLElement) body.appendChild(o.body);

    panel.appendChild(head);
    panel.appendChild(body);
    backdrop.addEventListener("click", closeDrawer);

    function onKeydown(ev) {
      if (ev.key === "Escape") closeDrawer();
    }

    document.body.appendChild(backdrop);
    document.body.appendChild(panel);
    document.addEventListener("keydown", onKeydown);

    // Commit the off-screen state before sliding in so the enter transition plays.
    void panel.offsetWidth;
    backdrop.classList.add("is-open");
    panel.classList.add("is-open");

    activeDrawer = { backdrop: backdrop, panel: panel, onKeydown: onKeydown, onClose: o.onClose };
    return { close: closeDrawer, element: panel };
  }

  /* ========================================================================
   * 4. Context / Dropdown Menu
   * ======================================================================== */
  var menuEl = null;
  var menuExit = null;
  var menuState = { items: [], focusIdx: -1, onClose: null };

  function closeMenu(immediate) {
    if (!menuEl) return;
    var node = menuEl;
    node.classList.remove("is-open");
    menuState.items = [];
    menuState.focusIdx = -1;
    document.removeEventListener("mousedown", onMenuOutside, true);
    document.removeEventListener("keydown", onMenuKeydown, true);

    if (menuExit) { menuExit.cancel(); menuExit = null; }
    if (immediate === true) {
      node.innerHTML = "";
    } else {
      var handle = afterTransition(node, function () {
        node.innerHTML = "";
        if (menuExit && menuExit.node === node) menuExit = null;
      });
      menuExit = { node: node, cancel: handle.cancel };
    }

    if (typeof menuState.onClose === "function") {
      var cb = menuState.onClose;
      menuState.onClose = null;
      cb();
    }
  }

  function onMenuOutside(ev) {
    if (menuEl && !menuEl.contains(ev.target)) closeMenu();
  }

  function onMenuKeydown(ev) {
    if (ev.key === "Escape") { ev.preventDefault(); closeMenu(); return; }
    if (!menuState.items.length) return;
    if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
      ev.preventDefault();
      var dir = ev.key === "ArrowDown" ? 1 : -1;
      menuState.focusIdx = (menuState.focusIdx + dir + menuState.items.length) % menuState.items.length;
      menuState.items.forEach(function (btn, idx) {
        btn.classList.toggle("is-focused", idx === menuState.focusIdx);
      });
      menuState.items[menuState.focusIdx].focus();
    }
  }

  function menu(items, x, y, onClose) {
    closeMenu(true);
    if (!menuEl) {
      menuEl = el("div", "xui-menu");
      menuEl.setAttribute("role", "menu");
      document.body.appendChild(menuEl);
    }

    menuState.items = [];
    menuState.focusIdx = -1;
    menuState.onClose = onClose || null;

    (items || []).forEach(function (item) {
      if (item.separator) {
        menuEl.appendChild(el("div", "xui-menu-sep"));
        return;
      }
      if (item.labelOnly) {
        menuEl.appendChild(el("div", "xui-menu-label", item.labelOnly));
        return;
      }
      var btn = el(
        "button",
        "xui-menu-item" + (item.danger ? " is-danger" : "") + (item.active ? " is-active" : "")
      );
      btn.type = "button";
      btn.setAttribute("role", "menuitem");
      if (item.disabled) btn.disabled = true;

      var left = el("span", "xui-row");
      if (item.icon) {
        var ic = el("span");
        ic.innerHTML = icon(item.icon, 14);
        left.appendChild(ic);
      }
      left.appendChild(el("span", "", item.label || ""));
      btn.appendChild(left);

      if (item.shortcut) {
        btn.appendChild(el("kbd", "xui-kbd", item.shortcut));
      }

      btn.addEventListener("click", function () {
        closeMenu();
        if (typeof item.onClick === "function") item.onClick();
      });
      menuEl.appendChild(btn);
      if (!item.disabled) menuState.items.push(btn);
    });

    // Measure with offset* (transform-free) and clamp to the viewport, then anchor
    // transform-origin to the edge the menu grew from so it expands out of its trigger.
    var w = menuEl.offsetWidth;
    var h = menuEl.offsetHeight;
    var leftPos = Math.min(x, window.innerWidth - w - 10);
    var topPos = Math.min(y, window.innerHeight - h - 10);
    menuEl.style.transformOrigin = (y + h + 10 > window.innerHeight ? "bottom left" : "top left");
    menuEl.style.left = Math.max(8, leftPos) + "px";
    menuEl.style.top = Math.max(8, topPos) + "px";

    // offsetWidth above forced a style flush, so the pre-open state is committed.
    menuEl.classList.add("is-open");

    setTimeout(function () {
      document.addEventListener("mousedown", onMenuOutside, true);
      document.addEventListener("keydown", onMenuKeydown, true);
    }, 0);

    return { close: closeMenu };
  }

  /* ========================================================================
   * 5. Command Palette (Ctrl+K / Cmd+K)
   * ======================================================================== */
  var activeCmdk = null;
  var cmdkExit = null;

  function closeCommandPalette(immediate) {
    if (!activeCmdk) return;
    var s = activeCmdk;
    activeCmdk = null;
    var backdrop = s.backdrop;
    backdrop.classList.remove("is-open");

    function teardown() {
      if (backdrop.parentNode) backdrop.parentNode.removeChild(backdrop);
      if (cmdkExit && cmdkExit.node === backdrop) cmdkExit = null;
      if (s.lastFocused && typeof s.lastFocused.focus === "function") {
        try { s.lastFocused.focus(); } catch (e) { /* ignore */ }
      }
    }

    if (cmdkExit) { cmdkExit.cancel(); cmdkExit = null; }
    if (immediate === true) {
      teardown();
    } else {
      var handle = afterTransition(backdrop, teardown);
      cmdkExit = { node: backdrop, cancel: handle.cancel };
    }
  }

  function commandPalette(opts) {
    closeCommandPalette(true);
    var o = opts || {};
    var commands = Array.isArray(o.commands) ? o.commands : [];
    var lastFocused = document.activeElement;
    var selectedIdx = 0;
    var filtered = commands.slice();

    var backdrop = el("div", "xui-cmdk-backdrop");
    var box = el("div", "xui-cmdk");
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-modal", "true");

    var inputRow = el("div", "xui-cmdk-input-row");
    var searchIc = el("span", "xui-t-caption");
    searchIc.innerHTML = icon("search", 16);
    var input = el("input", "xui-cmdk-input");
    input.type = "text";
    input.placeholder = o.placeholder || t("xui.cmdk.placeholder");
    var escKbd = el("kbd", "xui-kbd", "Esc");
    inputRow.appendChild(searchIc);
    inputRow.appendChild(input);
    inputRow.appendChild(escKbd);

    var list = el("div", "xui-cmdk-list");
    var foot = el("div", "xui-cmdk-foot");
    foot.appendChild(el("span", "", t("xui.cmdk.hint")));
    foot.appendChild(el("span", "xui-nums", commands.length + " cmds"));

    box.appendChild(inputRow);
    box.appendChild(list);
    box.appendChild(foot);
    backdrop.appendChild(box);

    function renderList() {
      list.innerHTML = "";
      if (!filtered.length) {
        var empty = el("div", "xui-t-caption", t("xui.cmdk.empty"));
        empty.style.padding = "20px";
        empty.style.textAlign = "center";
        list.appendChild(empty);
        return;
      }
      if (selectedIdx >= filtered.length) selectedIdx = 0;
      filtered.forEach(function (cmd, idx) {
        var item = el("button", "xui-cmdk-item" + (idx === selectedIdx ? " is-selected" : ""));
        item.type = "button";
        var left = el("span", "xui-row");
        if (cmd.icon) {
          var ic = el("span");
          ic.innerHTML = icon(cmd.icon, 15);
          left.appendChild(ic);
        }
        left.appendChild(el("span", "", cmd.label));
        if (cmd.group) left.appendChild(el("span", "xui-badge", cmd.group));
        item.appendChild(left);
        if (cmd.shortcut) item.appendChild(el("kbd", "xui-kbd", cmd.shortcut));

        item.addEventListener("mouseenter", function () {
          selectedIdx = idx;
          list.querySelectorAll(".xui-cmdk-item").forEach(function (n, i) {
            n.classList.toggle("is-selected", i === selectedIdx);
          });
        });
        item.addEventListener("click", function () {
          closeCommandPalette();
          if (typeof cmd.action === "function") cmd.action();
        });
        list.appendChild(item);
      });
    }

    input.addEventListener("input", function () {
      var q = input.value.trim().toLowerCase();
      filtered = !q ? commands.slice() : commands.filter(function (c) {
        return (
          (c.label && c.label.toLowerCase().indexOf(q) >= 0) ||
          (c.group && c.group.toLowerCase().indexOf(q) >= 0) ||
          (c.keywords && c.keywords.toLowerCase().indexOf(q) >= 0)
        );
      });
      selectedIdx = 0;
      renderList();
    });

    input.addEventListener("keydown", function (ev) {
      if (ev.key === "Escape") { ev.preventDefault(); closeCommandPalette(); }
      else if (ev.key === "ArrowDown" && filtered.length) {
        ev.preventDefault();
        selectedIdx = (selectedIdx + 1) % filtered.length;
        renderList();
      } else if (ev.key === "ArrowUp" && filtered.length) {
        ev.preventDefault();
        selectedIdx = (selectedIdx - 1 + filtered.length) % filtered.length;
        renderList();
      } else if (ev.key === "Enter" && filtered[selectedIdx]) {
        ev.preventDefault();
        var cmd = filtered[selectedIdx];
        closeCommandPalette();
        if (typeof cmd.action === "function") cmd.action();
      }
    });

    backdrop.addEventListener("click", function (ev) {
      if (ev.target === backdrop) closeCommandPalette();
    });

    document.body.appendChild(backdrop);
    activeCmdk = { backdrop: backdrop, lastFocused: lastFocused };
    renderList();

    // Commit the pre-open style before flipping .is-open so the enter transition plays.
    void backdrop.offsetWidth;
    backdrop.classList.add("is-open");
    input.focus();

    return { close: closeCommandPalette };
  }

  /* ========================================================================
   * 6. Declarative Tabs & Trees
   * ======================================================================== */
  function initTabs(scope) {
    (scope || document).querySelectorAll("[data-xui-tabs]").forEach(function (group) {
      if (group._xuiBound) return;
      group._xuiBound = true;
      var tabs = group.querySelectorAll("[data-tab]");
      var panels = group.querySelectorAll("[data-tab-panel]");
      tabs.forEach(function (btn) {
        btn.addEventListener("click", function () {
          var target = btn.getAttribute("data-tab");
          tabs.forEach(function (b) {
            var on = b === btn;
            b.classList.toggle("is-active", on);
            b.setAttribute("aria-selected", on ? "true" : "false");
          });
          panels.forEach(function (p) {
            p.classList.toggle("is-active", p.getAttribute("data-tab-panel") === target);
          });
        });
      });
    });
  }

  function initTrees(scope) {
    (scope || document).querySelectorAll(".xui-tree").forEach(function (tree) {
      if (tree._xuiBound) return;
      tree._xuiBound = true;

      /* Give each children box a single clipped inner track so the CSS can animate
       * grid-template-rows 0fr -> 1fr instead of snapping display:none. */
      tree.querySelectorAll(".xui-tree-children").forEach(function (box) {
        if (box.querySelector(":scope > .xui-tree-children-inner")) return;
        var inner = el("div", "xui-tree-children-inner");
        while (box.firstChild) inner.appendChild(box.firstChild);
        box.appendChild(inner);
      });

      tree.addEventListener("click", function (ev) {
        var row = ev.target.closest(".xui-tree-row");
        if (!row) return;
        var next = row.nextElementSibling;
        if (next && next.classList.contains("xui-tree-children")) {
          var open = !next.classList.contains("is-open");
          next.classList.toggle("is-open", open);
          row.setAttribute("aria-expanded", open ? "true" : "false");
        }
        tree.querySelectorAll(".xui-tree-row").forEach(function (r) {
          r.classList.toggle("is-active", r === row);
        });
      });
    });
  }

  /* ========================================================================
   * 7. Sliding Indicators (Segmented Control pill / Tabs underline)
   *    FLIP-style: one absolutely positioned node per host, moved with
   *    transform + width only. Self-heals when consumers rebuild innerHTML.
   * ======================================================================== */
  function initIndicators(scope) {
    (scope || document).querySelectorAll(".xui-seg, .xui-tabs-list").forEach(function (host) {
      if (host._xuiIndBound) return;
      host._xuiIndBound = true;

      var isSeg = host.classList.contains("xui-seg");
      var activeSel = isSeg ? ".xui-seg-item.is-active" : ".xui-tab.is-active";
      var indicator = el("span", isSeg ? "xui-seg-indicator" : "xui-tab-indicator");
      indicator.setAttribute("aria-hidden", "true");
      host.insertBefore(indicator, host.firstChild);
      host.setAttribute("data-xui-indicator", "");

      function place(immediate) {
        if (!indicator.isConnected) host.insertBefore(indicator, host.firstChild);
        var active = host.querySelector(activeSel);
        var ar = active ? active.getBoundingClientRect() : null;
        if (!ar || !ar.width) {
          indicator.style.opacity = "0";
          return;
        }
        var hr = host.getBoundingClientRect();
        var scrollX = host.scrollLeft || 0;
        var x, y, w, h;

        if (isSeg) {
          var segCls = "xui-seg-indicator" + (active.classList.contains("is-accent") ? " is-accent" : "");
          if (indicator.className !== segCls) indicator.className = segCls;
          x = ar.left - hr.left - host.clientLeft + scrollX;
          y = ar.top - hr.top - host.clientTop;
          w = ar.width;
          h = ar.height;
        } else {
          var editor = host.classList.contains("is-editor");
          var tabCls = "xui-tab-indicator" + (editor ? " is-editor" : "");
          if (indicator.className !== tabCls) indicator.className = tabCls;
          // Mirrors the CSS ::after geometry: 8px inset at the bottom, full width for editor tabs.
          var pad = editor ? 0 : 8;
          x = ar.left - hr.left - host.clientLeft + scrollX + pad;
          w = Math.max(0, ar.width - pad * 2);
          h = 2;
          y = editor ? (ar.top - hr.top) : (ar.top - hr.top + ar.height - 2);
        }

        if (immediate) indicator.style.transition = "none";
        indicator.style.opacity = "1";
        indicator.style.width = w + "px";
        indicator.style.height = h + "px";
        indicator.style.transform = "translate(" + Math.round(x) + "px," + Math.round(y) + "px)";
        if (immediate) {
          void indicator.offsetWidth;
          indicator.style.transition = "";
        }
      }

      function resync() { place(false); }

      place(true);

      if (typeof MutationObserver !== "undefined") {
        var mo = new MutationObserver(resync);
        mo.observe(host, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
      }
      if (typeof ResizeObserver !== "undefined") {
        var ro = new ResizeObserver(function () { place(true); });
        ro.observe(host);
      }
    });
  }

  /* ========================================================================
   * 8. Tooltips (single floating node: viewport clamped, edge flipped,
   *    origin-anchored, with a fast-follow grace period between triggers)
   * ======================================================================== */
  var tooltipEl = null;
  var tooltipTimer = null;
  var tooltipTarget = null;
  var tooltipHiddenAt = 0;

  function tooltipNode() {
    if (!tooltipEl) {
      tooltipEl = el("div", "xui-tooltip");
      tooltipEl.setAttribute("role", "tooltip");
      document.body.appendChild(tooltipEl);
    }
    return tooltipEl;
  }

  function placeTooltip(target) {
    var node = tooltipNode();
    var tr = target.getBoundingClientRect();
    var w = node.offsetWidth;
    var h = node.offsetHeight;
    var gap = 6;
    var place = target.getAttribute("data-tooltip-pos");
    if (place !== "top" && place !== "bottom" && place !== "left" && place !== "right") {
      place = tr.top - gap - h >= 4 ? "top" : "bottom";
    }

    var x, y;
    if (place === "top") { x = tr.left + tr.width / 2 - w / 2; y = tr.top - gap - h; }
    else if (place === "bottom") { x = tr.left + tr.width / 2 - w / 2; y = tr.bottom + gap; }
    else if (place === "left") { x = tr.left - gap - w; y = tr.top + tr.height / 2 - h / 2; }
    else { x = tr.right + gap; y = tr.top + tr.height / 2 - h / 2; }

    var origin = "50% 100%";
    if (place === "bottom") origin = "50% 0";
    else if (place === "left") origin = "100% 50%";
    else if (place === "right") origin = "0 50%";

    node.setAttribute("data-pos", place);
    node.style.transformOrigin = origin;
    node.style.left = Math.round(Math.max(6, Math.min(x, window.innerWidth - w - 6))) + "px";
    node.style.top = Math.round(Math.max(6, Math.min(y, window.innerHeight - h - 6))) + "px";
  }

  function showTooltip(target) {
    var text = target.getAttribute("data-tooltip");
    if (!text) return;
    tooltipTarget = target;
    var node = tooltipNode();
    node.textContent = text;
    placeTooltip(target);
    node.classList.add("is-open");
  }

  function hideTooltip() {
    if (tooltipTimer) { clearTimeout(tooltipTimer); tooltipTimer = null; }
    if (!tooltipEl) return;
    tooltipEl.classList.remove("is-open");
    if (tooltipTarget) tooltipHiddenAt = Date.now();
    tooltipTarget = null;
  }

  function initTooltips() {
    if (document._xuiTipBound) return;
    document._xuiTipBound = true;
    document.documentElement.classList.add("xui-tooltip-js");

    document.addEventListener("pointerover", function (ev) {
      var target = ev.target.closest && ev.target.closest("[data-tooltip]");
      if (!target || target === tooltipTarget) return;
      if (tooltipTimer) clearTimeout(tooltipTimer);
      var attr = target.getAttribute("data-tooltip-delay");
      // Fast-follow: hopping between neighbouring triggers shows the next one instantly.
      var delay = attr != null ? parseInt(attr, 10) : (Date.now() - tooltipHiddenAt < 400 ? 0 : 320);
      tooltipTimer = setTimeout(function () { showTooltip(target); }, isNaN(delay) ? 0 : delay);
    });

    document.addEventListener("pointerout", function (ev) {
      var target = ev.target.closest && ev.target.closest("[data-tooltip]");
      if (!target) return;
      if (tooltipTimer) { clearTimeout(tooltipTimer); tooltipTimer = null; }
      if (tooltipTarget === target) hideTooltip();
    });

    // A press, a scroll or losing the window dismisses the tooltip immediately.
    document.addEventListener("pointerdown", hideTooltip, true);
    window.addEventListener("scroll", hideTooltip, true);
    window.addEventListener("blur", hideTooltip);
  }

  /* ---------- Resizable Split Panes ---------- */
  function initSplits(scope) {
    (scope || document).querySelectorAll(".xui-split").forEach(function (split) {
      if (split._xuiBound) return;
      split._xuiBound = true;
      var vertical = split.getAttribute("data-dir") === "vertical";
      var handles = split.querySelectorAll(":scope > .xui-split-handle");

      handles.forEach(function (handle) {
        handle.addEventListener("mousedown", function (ev) {
          ev.preventDefault();
          var prev = handle.previousElementSibling;
          var next = handle.nextElementSibling;
          if (!prev || !next) return;

          var startPos = vertical ? ev.clientY : ev.clientX;
          var prevSize = vertical ? prev.getBoundingClientRect().height : prev.getBoundingClientRect().width;
          var nextSize = vertical ? next.getBoundingClientRect().height : next.getBoundingClientRect().width;
          var minSize = parseInt(prev.getAttribute("data-min") || "120", 10);

          handle.classList.add("is-dragging");
          document.body.style.cursor = vertical ? "row-resize" : "col-resize";

          function onMove(moveEv) {
            var delta = (vertical ? moveEv.clientY : moveEv.clientX) - startPos;
            var newPrev = Math.max(minSize, Math.min(prevSize + nextSize - minSize, prevSize + delta));
            prev.style.flex = "0 0 " + newPrev + "px";
          }

          function onUp() {
            handle.classList.remove("is-dragging");
            document.body.style.cursor = "";
            document.removeEventListener("mousemove", onMove);
            document.removeEventListener("mouseup", onUp);
          }

          document.addEventListener("mousemove", onMove);
          document.addEventListener("mouseup", onUp);
        });
      });
    });
  }

  /* ========================================================================
   * 9. Virtual List (Viewport ±10 overscan for 10,000+ rows)
   * ======================================================================== */
  function createVirtualList(container, opts) {
    var o = opts || {};
    var items = o.items || [];
    var rowHeight = o.rowHeight || 38;
    var overscan = o.overscan != null ? o.overscan : 10;
    var renderRow = o.renderRow || function (item) { return String(item); };

    container.classList.add("xui-vlist");
    container.innerHTML = "";
    var spacer = el("div", "xui-vlist-spacer");
    container.appendChild(spacer);

    function render() {
      spacer.style.height = items.length * rowHeight + "px";
      var scrollTop = container.scrollTop;
      var viewH = container.clientHeight || 320;
      var start = Math.max(0, Math.floor(scrollTop / rowHeight) - overscan);
      var end = Math.min(items.length, Math.ceil((scrollTop + viewH) / rowHeight) + overscan);

      var frag = document.createDocumentFragment();
      for (var i = start; i < end; i++) {
        var row = el("div", "xui-vlist-row");
        row.style.height = rowHeight + "px";
        row.style.top = i * rowHeight + "px";
        row.setAttribute("data-index", String(i));
        var content = renderRow(items[i], i);
        if (typeof content === "string") row.innerHTML = content;
        else if (content instanceof HTMLElement) row.appendChild(content);
        frag.appendChild(row);
      }
      spacer.innerHTML = "";
      spacer.appendChild(frag);
    }

    container.addEventListener("scroll", render, { passive: true });
    render();

    return {
      update: function (nextItems) { items = nextItems || []; render(); },
      refresh: render
    };
  }

  /* ========================================================================
   * 10. Popover (Anchored Floating Panel)
   *     One shared fixed node: viewport clamped, transform-origin anchored to
   *     the edge it grew from, and an interruptible leave via afterTransition().
   * ======================================================================== */
  var popoverEl = null;
  var popoverExit = null;
  var popoverState = { anchor: null, opts: null, onClose: null };

  function closePopover(immediate) {
    if (!popoverEl) return;
    var node = popoverEl;
    node.classList.remove("is-open");
    popoverState.anchor = null;
    popoverState.opts = null;
    document.removeEventListener("mousedown", onPopoverOutside, true);
    document.removeEventListener("keydown", onPopoverKeydown, true);
    window.removeEventListener("resize", onPopoverReflow);
    window.removeEventListener("scroll", onPopoverReflow, true);

    if (popoverExit) { popoverExit.cancel(); popoverExit = null; }
    if (immediate === true) {
      node.innerHTML = "";
    } else {
      var handle = afterTransition(node, function () {
        node.innerHTML = "";
        if (popoverExit && popoverExit.node === node) popoverExit = null;
      });
      popoverExit = { node: node, cancel: handle.cancel };
    }

    if (typeof popoverState.onClose === "function") {
      var cb = popoverState.onClose;
      popoverState.onClose = null;
      cb();
    }
  }

  function onPopoverOutside(ev) {
    if (!popoverEl || popoverEl.contains(ev.target)) return;
    // A press on the anchor is left to the trigger's own toggle handler.
    if (popoverState.anchor && popoverState.anchor.contains(ev.target)) return;
    closePopover();
  }

  function onPopoverKeydown(ev) {
    if (ev.key === "Escape") { ev.preventDefault(); closePopover(); }
  }

  function onPopoverReflow() {
    if (popoverEl && popoverState.anchor) positionPopover(popoverState.anchor, popoverState.opts || {});
  }

  function positionPopover(anchor, o) {
    var node = popoverEl;
    var ar = anchor.getBoundingClientRect();
    var w = node.offsetWidth;
    var h = node.offsetHeight;
    var gap = o.offset != null ? o.offset : 6;
    var margin = 8;

    var side = o.side;
    if (side !== "top" && side !== "bottom" && side !== "left" && side !== "right") {
      side = (ar.bottom + gap + h <= window.innerHeight - margin || ar.top - gap - h < margin) ? "bottom" : "top";
    }

    var align = o.align === "center" || o.align === "end" ? o.align : "start";
    var x, y, origin;

    if (side === "left" || side === "right") {
      x = side === "left" ? ar.left - gap - w : ar.right + gap;
      y = ar.top + ar.height / 2 - h / 2;
      origin = side === "left" ? "100% 50%" : "0 50%";
    } else {
      if (align === "center") x = ar.left + ar.width / 2 - w / 2;
      else if (align === "end") x = ar.right - w;
      else x = ar.left;
      y = side === "top" ? ar.top - gap - h : ar.bottom + gap;
      origin = (align === "end" ? "100%" : align === "center" ? "50%" : "0") + (side === "top" ? " 100%" : " 0");
    }

    node.setAttribute("data-side", side);
    node.style.transformOrigin = origin;
    node.style.left = Math.round(Math.max(margin, Math.min(x, window.innerWidth - w - margin))) + "px";
    node.style.top = Math.round(Math.max(margin, Math.min(y, window.innerHeight - h - margin))) + "px";
  }

  function popover(anchor, opts) {
    if (!anchor) return null;
    var o = opts || {};

    // Clicking the same anchor again toggles the popover shut.
    if (popoverEl && popoverState.anchor === anchor && popoverEl.classList.contains("is-open")) {
      closePopover();
      return null;
    }

    closePopover(true);
    if (!popoverEl) {
      popoverEl = el("div", "xui-popover");
      popoverEl.setAttribute("role", "dialog");
      document.body.appendChild(popoverEl);
    }

    popoverEl.className = "xui-popover" + (o.className ? " " + o.className : "");
    popoverEl.style.width = o.width ? (typeof o.width === "number" ? o.width + "px" : o.width) : "";

    var content = o.content;
    popoverEl.innerHTML = "";
    if (typeof content === "string") popoverEl.innerHTML = content;
    else if (content instanceof HTMLElement) popoverEl.appendChild(content);

    popoverState.anchor = anchor;
    popoverState.opts = o;
    popoverState.onClose = o.onClose || null;

    // positionPopover() reads offsetWidth, which also commits the pre-open transform.
    positionPopover(anchor, o);
    void popoverEl.offsetWidth;
    popoverEl.classList.add("is-open");

    if (o.dismissible !== false) {
      setTimeout(function () {
        document.addEventListener("mousedown", onPopoverOutside, true);
        document.addEventListener("keydown", onPopoverKeydown, true);
      }, 0);
    }
    window.addEventListener("resize", onPopoverReflow);
    window.addEventListener("scroll", onPopoverReflow, true);

    if (o.autofocus !== false) {
      var focusList = getFocusables(popoverEl);
      if (focusList.length) focusList[0].focus();
    }

    return { close: closePopover, element: popoverEl };
  }

  /* ========================================================================
   * 11. Accordion (composited grid-template-rows fold, optional single-open)
   * ======================================================================== */
  function initAccordions(scope) {
    (scope || document).querySelectorAll(".xui-accordion").forEach(function (acc) {
      if (acc._xuiAccBound) return;
      acc._xuiAccBound = true;
      var single = acc.hasAttribute("data-single");

      /* Wrap each panel's content in a clipped track so CSS can tween 0fr -> 1fr. */
      acc.querySelectorAll(".xui-accordion-panel").forEach(function (panel) {
        if (panel.querySelector(":scope > .xui-accordion-inner")) return;
        var inner = el("div", "xui-accordion-inner");
        while (panel.firstChild) inner.appendChild(panel.firstChild);
        panel.appendChild(inner);
      });

      acc.addEventListener("click", function (ev) {
        var head = ev.target.closest && ev.target.closest(".xui-accordion-head");
        if (!head || !acc.contains(head)) return;
        var item = head.closest(".xui-accordion-item");
        if (!item) return;
        var open = !item.classList.contains("is-open");

        if (single && open) {
          acc.querySelectorAll(".xui-accordion-item.is-open").forEach(function (other) {
            if (other === item) return;
            other.classList.remove("is-open");
            var otherHead = other.querySelector(".xui-accordion-head");
            if (otherHead) otherHead.setAttribute("aria-expanded", "false");
          });
        }

        item.classList.toggle("is-open", open);
        head.setAttribute("aria-expanded", open ? "true" : "false");
      });
    });
  }

  /* ========================================================================
   * 12. Combobox (filterable input + floating listbox, keyboard navigable)
   * ======================================================================== */
  function comboboxLabel(opt) {
    var label = opt.querySelector(".xui-combobox-opt-label");
    return (label || opt).textContent.trim();
  }

  function initComboboxes(scope) {
    (scope || document).querySelectorAll(".xui-combobox").forEach(function (cb) {
      if (cb._xuiCbBound) return;
      cb._xuiCbBound = true;

      var input = cb.querySelector(".xui-combobox-input") || cb.querySelector("input");
      var list = cb.querySelector(".xui-combobox-list");
      if (!input || !list) return;

      var opts = Array.prototype.slice.call(list.querySelectorAll(".xui-combobox-opt"));
      var visible = opts.slice();
      var focusIdx = -1;

      input.setAttribute("role", "combobox");
      input.setAttribute("aria-autocomplete", "list");
      input.setAttribute("aria-expanded", "false");

      function setFocus() {
        opts.forEach(function (opt, idx) {
          opt.classList.toggle("is-focused", idx === focusIdx);
        });
      }

      function open() {
        cb.classList.add("is-open");
        input.setAttribute("aria-expanded", "true");
      }

      function close() {
        cb.classList.remove("is-open");
        input.setAttribute("aria-expanded", "false");
        focusIdx = -1;
        setFocus();
      }

      function filter() {
        var q = input.value.trim().toLowerCase();
        visible = [];
        opts.forEach(function (opt) {
          var match = !q || comboboxLabel(opt).toLowerCase().indexOf(q) >= 0;
          opt.classList.toggle("is-hidden", !match);
          if (match) visible.push(opt);
        });
        focusIdx = visible.length ? 0 : -1;
        setFocus();
      }

      function choose(opt) {
        if (!opt) return;
        input.value = comboboxLabel(opt);
        opts.forEach(function (o) { o.classList.toggle("is-selected", o === opt); });
        cb.dispatchEvent(new CustomEvent("xui:combobox", {
          bubbles: true,
          detail: { value: opt.getAttribute("data-value") || input.value, label: input.value }
        }));
        close();
      }

      opts.forEach(function (opt) {
        opt.setAttribute("role", "option");
        opt.addEventListener("mousedown", function (ev) {
          ev.preventDefault(); // keep focus on the input
          choose(opt);
        });
        opt.addEventListener("mouseenter", function () {
          focusIdx = visible.indexOf(opt);
          setFocus();
        });
      });

      input.addEventListener("focus", function () { open(); filter(); });
      input.addEventListener("input", function () { open(); filter(); });
      input.addEventListener("keydown", function (ev) {
        if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
          ev.preventDefault();
          open();
          if (!visible.length) return;
          var dir = ev.key === "ArrowDown" ? 1 : -1;
          focusIdx = (focusIdx + dir + visible.length) % visible.length;
          setFocus();
          if (visible[focusIdx].scrollIntoView) visible[focusIdx].scrollIntoView({ block: "nearest" });
        } else if (ev.key === "Enter") {
          if (cb.classList.contains("is-open") && visible[focusIdx]) {
            ev.preventDefault();
            choose(visible[focusIdx]);
          }
        } else if (ev.key === "Escape") {
          if (cb.classList.contains("is-open")) { ev.preventDefault(); close(); }
        }
      });

      document.addEventListener("pointerdown", function (ev) {
        if (!cb.contains(ev.target)) close();
      });

      cb._xuiCombobox = { open: open, close: close, filter: filter };
    });
  }

  /* ========================================================================
   * 13. Scrubbable Number (horizontal drag / arrow keys / dblclick to type)
   * ======================================================================== */
  function initScrubbables(scope) {
    (scope || document).querySelectorAll("[data-xui-scrub]").forEach(function (node) {
      if (node._xuiScrubBound) return;
      node._xuiScrubBound = true;
      node.classList.add("xui-scrub");
      if (!node.hasAttribute("tabindex")) node.setAttribute("tabindex", "0");
      node.setAttribute("role", "spinbutton");

      var min = parseFloat(node.getAttribute("data-min"));
      var max = parseFloat(node.getAttribute("data-max"));
      var step = parseFloat(node.getAttribute("data-step"));
      var unit = node.getAttribute("data-unit") || "";
      var value = parseFloat(node.getAttribute("data-value"));
      if (isNaN(min)) min = 0;
      if (isNaN(max)) max = 100;
      if (isNaN(step) || step <= 0) step = 1;
      if (isNaN(value)) value = min;

      var pxPerStep = 3;

      function format(v) {
        return String(Math.round(v * 100) / 100);
      }

      function render() {
        node.setAttribute("aria-valuenow", format(value));
        node.setAttribute("aria-valuemin", format(min));
        node.setAttribute("aria-valuemax", format(max));
        if (!node.classList.contains("is-editing")) node.textContent = format(value) + unit;
      }

      function setValue(next) {
        next = Math.max(min, Math.min(max, next));
        if (next === value) return;
        value = next;
        node.setAttribute("data-value", format(value));
        render();
        node.dispatchEvent(new CustomEvent("xui:scrub", { bubbles: true, detail: { value: value } }));
      }

      render();

      node.addEventListener("pointerdown", function (ev) {
        if (node.classList.contains("is-editing")) return;
        if (ev.button != null && ev.button !== 0) return;
        ev.preventDefault();
        node.focus();
        node.classList.add("is-scrubbing");
        var startX = ev.clientX;
        var startVal = value;

        function onMove(m) {
          var steps = Math.round((m.clientX - startX) / pxPerStep);
          setValue(startVal + steps * step * (m.shiftKey ? 10 : 1));
        }
        function onUp() {
          node.classList.remove("is-scrubbing");
          document.removeEventListener("pointermove", onMove);
          document.removeEventListener("pointerup", onUp);
          document.removeEventListener("pointercancel", onUp);
        }
        document.addEventListener("pointermove", onMove);
        document.addEventListener("pointerup", onUp);
        document.addEventListener("pointercancel", onUp);
      });

      node.addEventListener("keydown", function (ev) {
        var mult = ev.shiftKey ? 10 : 1;
        if (ev.key === "ArrowRight" || ev.key === "ArrowUp") { ev.preventDefault(); setValue(value + step * mult); }
        else if (ev.key === "ArrowLeft" || ev.key === "ArrowDown") { ev.preventDefault(); setValue(value - step * mult); }
        else if (ev.key === "Enter" || ev.key === "F2") { ev.preventDefault(); startEdit(); }
      });

      node.addEventListener("dblclick", function (ev) { ev.preventDefault(); startEdit(); });

      function startEdit() {
        if (node.classList.contains("is-editing")) return;
        node.classList.add("is-editing");
        var input = el("input", "xui-scrub-input");
        input.type = "text";
        input.value = format(value);
        node.textContent = "";
        node.appendChild(input);
        input.focus();
        input.select();

        function commit(apply) {
          if (!node.classList.contains("is-editing")) return;
          node.classList.remove("is-editing");
          if (apply) {
            var v = parseFloat(input.value);
            if (!isNaN(v)) setValue(v);
          }
          node.textContent = "";
          render();
        }

        input.addEventListener("keydown", function (e) {
          if (e.key === "Enter") { e.preventDefault(); commit(true); }
          else if (e.key === "Escape") { e.preventDefault(); commit(false); }
        });
        input.addEventListener("blur", function () { commit(true); });
      }
    });
  }

  /* ========================================================================
   * 14. Hold to Confirm (press-and-hold progress, emitted as "xui:hold")
   * ======================================================================== */
  function initHoldToConfirms(scope) {
    (scope || document).querySelectorAll("[data-xui-hold]").forEach(function (btn) {
      if (btn._xuiHoldBound) return;
      btn._xuiHoldBound = true;
      btn.classList.add("xui-hold");

      var dur = parseInt(btn.getAttribute("data-xui-hold"), 10);
      if (isNaN(dur) || dur <= 0) dur = 900;
      var releaseDur = 140;

      var fill = btn.querySelector(".xui-hold-fill");
      if (!fill) {
        fill = el("span", "xui-hold-fill");
        fill.setAttribute("aria-hidden", "true");
        btn.insertBefore(fill, btn.firstChild);
      }

      var timer = null;
      var armed = false;

      function fillTo(scale, ms) {
        fill.style.transition = "transform " + ms + "ms var(--ease-out)";
        fill.style.transform = "scaleX(" + scale + ")";
      }

      function start(ev) {
        if (ev && ev.button != null && ev.button !== 0) return;
        if (armed) return;
        armed = true;
        clearTimeout(timer);
        btn.classList.add("is-holding");
        fill.style.transition = "none";
        fill.style.transform = "scaleX(0)";
        void fill.offsetWidth; // commit the reset before re-arming the fill transition
        fill.style.transition = "transform " + dur + "ms linear";
        fill.style.transform = "scaleX(1)";
        timer = setTimeout(complete, dur);
      }

      function cancel() {
        if (!armed) return;
        armed = false;
        clearTimeout(timer);
        timer = null;
        btn.classList.remove("is-holding");
        fillTo(0, releaseDur);
      }

      function complete() {
        armed = false;
        timer = null;
        btn.classList.remove("is-holding");
        btn.classList.add("is-complete");
        fillTo(0, releaseDur);
        btn.dispatchEvent(new CustomEvent("xui:hold", {
          bubbles: true,
          detail: { value: btn.getAttribute("data-value") }
        }));
        setTimeout(function () { btn.classList.remove("is-complete"); }, 520);
      }

      btn.addEventListener("pointerdown", start);
      btn.addEventListener("pointerup", cancel);
      btn.addEventListener("pointerleave", cancel);
      btn.addEventListener("pointercancel", cancel);
      btn.addEventListener("contextmenu", function (ev) { ev.preventDefault(); });
      btn.addEventListener("keydown", function (ev) {
        if ((ev.key === " " || ev.key === "Enter") && !ev.repeat) {
          ev.preventDefault();
          start(ev);
        }
      });
      btn.addEventListener("keyup", function (ev) {
        if (ev.key === " " || ev.key === "Enter") { ev.preventDefault(); cancel(); }
      });
    });
  }

  /* ========================================================================
   * 15. Drag Sortable (pointer reorder; siblings re-settle via FLIP transform)
   * ======================================================================== */
  function initSortables(scope) {
    (scope || document).querySelectorAll(".xui-sortable").forEach(function (list) {
      if (list._xuiSortBound) return;
      list._xuiSortBound = true;

      list.addEventListener("pointerdown", function (ev) {
        if (ev.button != null && ev.button !== 0) return;
        var item = ev.target.closest && ev.target.closest(".xui-sortable-item");
        if (!item || item.parentNode !== list) return;

        var fromIndex = Array.prototype.indexOf.call(list.children, item);
        var startX = ev.clientX;
        var startY = ev.clientY;
        var rect0 = item.getBoundingClientRect();
        var placeholder = null;
        var active = false;
        var THRESHOLD = 3;

        function siblings() {
          return Array.prototype.slice.call(list.children).filter(function (n) {
            return n !== item && n !== placeholder;
          });
        }

        function targetIndex(order, y) {
          for (var i = 0; i < order.length; i++) {
            var r = order[i].getBoundingClientRect();
            if (y < r.top + r.height / 2) return i;
          }
          return order.length;
        }

        /* Lift the row out of flow (fixed) and drop a placeholder into its slot. */
        function begin() {
          active = true;
          placeholder = el("div", "xui-sortable-placeholder");
          placeholder.style.height = rect0.height + "px";
          list.insertBefore(placeholder, item);
          item.classList.add("is-dragging");
          item.style.position = "fixed";
          item.style.left = rect0.left + "px";
          item.style.top = rect0.top + "px";
          item.style.width = rect0.width + "px";
          item.style.height = rect0.height + "px";
          item.style.margin = "0";
          item.style.pointerEvents = "none";
          item.style.willChange = "transform";
          item.style.transform = "translate3d(0,0,0)";
        }

        function onMove(moveEv) {
          var dy = moveEv.clientY - startY;
          if (!active) {
            if (Math.abs(dy) < THRESHOLD && Math.abs(moveEv.clientX - startX) < THRESHOLD) return;
            begin();
          }
          moveEv.preventDefault();
          item.style.transform = "translate3d(0," + dy + "px,0)";

          var order = siblings();
          var idx = targetIndex(order, moveEv.clientY);
          var ref = order[idx] || null;

          var before = order.map(function (n) { return n.getBoundingClientRect(); });
          if (ref) list.insertBefore(placeholder, ref);
          else list.appendChild(placeholder);
          /* FLIP: invert the jump, then play back to zero — transform only. */
          order.forEach(function (n, i) {
            var a = n.getBoundingClientRect();
            var ddx = before[i].left - a.left;
            var ddy = before[i].top - a.top;
            if (!ddx && !ddy) return;
            n.style.transition = "none";
            n.style.transform = "translate(" + ddx + "px," + ddy + "px)";
            void n.offsetWidth;
            n.style.transition = "transform var(--d-base) var(--ease-out)";
            n.style.transform = "";
          });
        }

        function cleanup() {
          item.style.position = "";
          item.style.left = "";
          item.style.top = "";
          item.style.width = "";
          item.style.height = "";
          item.style.margin = "";
          item.style.pointerEvents = "";
          item.style.willChange = "";
          item.style.transform = "";
          item.style.transition = "";
          item.classList.remove("is-dragging");
          if (placeholder && placeholder.parentNode) placeholder.parentNode.removeChild(placeholder);
        }

        function onUp() {
          item.removeEventListener("pointermove", onMove);
          item.removeEventListener("pointerup", onUp);
          item.removeEventListener("pointercancel", onUp);
          releasePointer(item, ev.pointerId);
          if (!active) return;

          var target = placeholder.getBoundingClientRect();
          var delta = target.top - rect0.top;

          function finish() {
            if (settled) return;
            settled = true;
            item.removeEventListener("transitionend", onEnd);
            list.insertBefore(item, placeholder);
            cleanup();
            var toIndex = Array.prototype.indexOf.call(list.children, item);
            if (toIndex !== fromIndex) {
              list.dispatchEvent(new CustomEvent("xui:sort", {
                bubbles: true,
                detail: { from: fromIndex, to: toIndex, value: item.getAttribute("data-value") }
              }));
            }
          }
          function onEnd(e) { if (e.target === item && e.propertyName === "transform") finish(); }
          var settled = false;

          if (Math.abs(delta) < 0.5) { finish(); return; }
          item.style.transition = "transform var(--d-base) var(--ease-out)";
          item.style.transform = "translate3d(0," + delta + "px,0)";
          item.addEventListener("transitionend", onEnd);
          setTimeout(finish, 260);
        }

        item.addEventListener("pointermove", onMove);
        item.addEventListener("pointerup", onUp);
        item.addEventListener("pointercancel", onUp);
        capturePointer(item, ev.pointerId);
      });
    });
  }

  /* ========================================================================
   * 16. Swipe to Dismiss (threshold drag or momentum fling)
   * ======================================================================== */
  function initSwipeables(scope) {
    (scope || document).querySelectorAll("[data-xui-swipe]").forEach(function (item) {
      if (item._xuiSwipeBound) return;
      item._xuiSwipeBound = true;

      var wrap = item.closest(".xui-swipe-wrap");
      var startX = 0, startY = 0, dx = 0;
      var dragging = false, axis = null, samples = [];

      function velocity() {
        if (samples.length < 2) return 0;
        var a = samples[0], b = samples[samples.length - 1];
        var dt = b.t - a.t;
        if (dt <= 0) return 0;
        return (b.x - a.x) / dt;
      }

      function springBack() {
        dragging = false;
        item.style.transition = "transform var(--d-fast) var(--ease-out), opacity var(--d-fast) var(--ease-out)";
        item.style.transform = "";
        item.style.opacity = "";
      }

      function onDown(ev) {
        if (ev.button != null && ev.button !== 0) return;
        dragging = true; axis = null; dx = 0;
        startX = ev.clientX; startY = ev.clientY;
        samples = [{ t: ev.timeStamp, x: ev.clientX }];
        item.style.transition = "none";
        capturePointer(item, ev.pointerId);
      }

      function onMove(ev) {
        if (!dragging) return;
        var mx = ev.clientX - startX;
        var my = ev.clientY - startY;
        if (!axis) {
          if (Math.abs(mx) < 4 && Math.abs(my) < 4) return;
          axis = Math.abs(mx) > Math.abs(my) ? "x" : "y";
          if (axis === "y") { dragging = false; return; } // let vertical scroll own the gesture
        }
        ev.preventDefault();
        dx = Math.min(0, mx); // dismiss is leftward only
        item.style.transform = "translateX(" + dx + "px)";
        samples.push({ t: ev.timeStamp, x: ev.clientX });
        if (samples.length > 6) samples.shift();
      }

      function onUp(ev) {
        if (!dragging) return;
        dragging = false;
        releasePointer(item, ev.pointerId);

        var w = (wrap || item).getBoundingClientRect().width || 1;
        var v = velocity();
        var commit = dx < -w * 0.4 || (v < -0.5 && dx < -24);
        if (!commit) { springBack(); return; }

        item.style.transition = "transform var(--d-exit) var(--ease-in), opacity var(--d-exit) var(--ease-in)";
        item.style.transform = "translateX(-100%)";
        item.style.opacity = "0";

        var proceed = item.dispatchEvent(new CustomEvent("xui:swipe", {
          bubbles: true, cancelable: true,
          detail: { direction: "left", distance: Math.round(dx), velocity: Math.round(v * 1000) / 1000 }
        }));
        if (!proceed) { springBack(); return; } // consumer vetoed: keep the row
        if (wrap && wrap.parentNode) {
          afterTransition(item, function () { if (wrap.parentNode) wrap.parentNode.removeChild(wrap); });
        }
      }

      item.addEventListener("pointerdown", onDown);
      item.addEventListener("pointermove", onMove);
      item.addEventListener("pointerup", onUp);
      item.addEventListener("pointercancel", springBack);
    });
  }

  /* ========================================================================
   * 17. Color Picker (HSV panel embedded in the shared popover singleton)
   * ======================================================================== */
  function hsvToRgb(h, s, v) {
    h = ((h % 360) + 360) % 360;
    var c = v * s, x = c * (1 - Math.abs(((h / 60) % 2) - 1)), m = v - c;
    var r, g, b;
    if (h < 60) { r = c; g = x; b = 0; }
    else if (h < 120) { r = x; g = c; b = 0; }
    else if (h < 180) { r = 0; g = c; b = x; }
    else if (h < 240) { r = 0; g = x; b = c; }
    else if (h < 300) { r = x; g = 0; b = c; }
    else { r = c; g = 0; b = x; }
    return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)];
  }

  function rgbToHsv(r, g, b) {
    r /= 255; g /= 255; b /= 255;
    var max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
    var h = 0;
    if (d) {
      if (max === r) h = 60 * (((g - b) / d) % 6);
      else if (max === g) h = 60 * ((b - r) / d + 2);
      else h = 60 * ((r - g) / d + 4);
    }
    if (h < 0) h += 360;
    return [h, max ? d / max : 0, max];
  }

  function rgbToHex(rgb) {
    return "#" + rgb.map(function (n) {
      var s = n.toString(16);
      return s.length < 2 ? "0" + s : s;
    }).join("");
  }

  function parseHex(hex) {
    hex = String(hex == null ? "" : hex).trim().replace(/^#/, "");
    if (hex.length === 3) hex = hex[0] + hex[0] + hex[1] + hex[1] + hex[2] + hex[2];
    if (!/^[0-9a-fA-F]{6}$/.test(hex)) return null;
    return [
      parseInt(hex.slice(0, 2), 16),
      parseInt(hex.slice(2, 4), 16),
      parseInt(hex.slice(4, 6), 16)
    ];
  }

  function colorPicker(anchor, opts) {
    if (!anchor) return null;
    var o = opts || {};

    var seed = parseHex(o.value) || parseHex("#FF7A45");
    var hsv = rgbToHsv(seed[0], seed[1], seed[2]);
    var presetColors = o.presets || [
      "#FF7A45", "#4DA3FF", "#3DDC97", "#FFB020", "#FF5C5C", "#A78BFA", "#F2F3F5", "#1C1F25"
    ];

    var root = el("div", "xui-cpk");
    var sv = el("div", "xui-cpk-sv");
    var svThumb = el("div", "xui-cpk-thumb");
    sv.appendChild(svThumb);

    var hue = el("div", "xui-cpk-hue");
    var hueThumb = el("div", "xui-cpk-hue-thumb");
    hue.appendChild(hueThumb);

    var row = el("div", "xui-cpk-row");
    var preview = el("div", "xui-cpk-preview");
    var hexInput = el("input", "xui-cpk-hex");
    hexInput.type = "text";
    hexInput.spellcheck = false;
    hexInput.setAttribute("aria-label", "Hex color");
    row.appendChild(preview);
    row.appendChild(hexInput);

    var presets = el("div", "xui-cpk-presets");
    presetColors.forEach(function (c) {
      var b = el("button", "xui-cpk-preset");
      b.type = "button";
      b.style.background = c;
      b.setAttribute("data-color", c);
      b.setAttribute("aria-label", c);
      presets.appendChild(b);
    });

    root.appendChild(sv);
    root.appendChild(hue);
    root.appendChild(row);
    root.appendChild(presets);

    function hueCss() { return "hsl(" + hsv[0] + ", 100%, 50%)"; }

    function currentHex() { return rgbToHex(hsvToRgb(hsv[0], hsv[1], hsv[2])); }

    function render(silent) {
      var hex = currentHex();
      /* SV plane: white -> hue across X, transparent -> black up the Y axis. */
      sv.style.background =
        "linear-gradient(to top, rgb(0 0 0), transparent), " +
        "linear-gradient(to right, rgb(255 255 255), " + hueCss() + ")";
      svThumb.style.left = (hsv[1] * 100) + "%";
      svThumb.style.top = ((1 - hsv[2]) * 100) + "%";
      svThumb.style.background = hex;
      hueThumb.style.left = (hsv[0] / 360 * 100) + "%";
      hueThumb.style.background = hueCss();
      preview.style.background = hex;
      if (document.activeElement !== hexInput) hexInput.value = hex;
      if (!silent) {
        var detail = { hex: hex, rgb: hsvToRgb(hsv[0], hsv[1], hsv[2]), hsv: hsv.slice() };
        root.dispatchEvent(new CustomEvent("xui:color", { bubbles: true, detail: detail }));
        if (typeof o.onChange === "function") o.onChange(detail);
      }
    }

    function svSet(ev) {
      var r = sv.getBoundingClientRect();
      hsv[1] = Math.min(1, Math.max(0, (ev.clientX - r.left) / r.width));
      hsv[2] = 1 - Math.min(1, Math.max(0, (ev.clientY - r.top) / r.height));
      render();
    }
    var svDrag = false;
    sv.addEventListener("pointerdown", function (ev) {
      svDrag = true;
      capturePointer(sv, ev.pointerId);
      svSet(ev);
      ev.preventDefault();
    });
    sv.addEventListener("pointermove", function (ev) { if (svDrag) svSet(ev); });
    sv.addEventListener("pointerup", function (ev) {
      svDrag = false;
      releasePointer(sv, ev.pointerId);
    });

    function hueSet(ev) {
      var r = hue.getBoundingClientRect();
      hsv[0] = Math.min(1, Math.max(0, (ev.clientX - r.left) / r.width)) * 360;
      render();
    }
    var hueDrag = false;
    hue.addEventListener("pointerdown", function (ev) {
      hueDrag = true;
      capturePointer(hue, ev.pointerId);
      hueSet(ev);
      ev.preventDefault();
    });
    hue.addEventListener("pointermove", function (ev) { if (hueDrag) hueSet(ev); });
    hue.addEventListener("pointerup", function (ev) {
      hueDrag = false;
      releasePointer(hue, ev.pointerId);
    });

    function applyHex() {
      var rgb = parseHex(hexInput.value);
      if (!rgb) { hexInput.value = currentHex(); return; }
      hsv = rgbToHsv(rgb[0], rgb[1], rgb[2]);
      render();
    }
    hexInput.addEventListener("change", applyHex);
    hexInput.addEventListener("keydown", function (ev) { if (ev.key === "Enter") { ev.preventDefault(); applyHex(); } });

    presets.addEventListener("click", function (ev) {
      var b = ev.target.closest && ev.target.closest(".xui-cpk-preset");
      if (!b) return;
      var rgb = parseHex(b.getAttribute("data-color"));
      if (!rgb) return;
      hsv = rgbToHsv(rgb[0], rgb[1], rgb[2]);
      render();
    });

    var handle = popover(anchor, {
      content: root,
      width: 256,
      className: "xui-cpk-pop",
      autofocus: false,
      onClose: o.onClose
    });
    if (!handle) return null;
    render(true);

    return {
      close: closePopover,
      element: root,
      getColor: function () { return { hex: currentHex(), rgb: hsvToRgb(hsv[0], hsv[1], hsv[2]), hsv: hsv.slice() }; },
      setColor: function (hex) {
        var rgb = parseHex(hex);
        if (!rgb) return;
        hsv = rgbToHsv(rgb[0], rgb[1], rgb[2]);
        render(true);
      }
    };
  }

  function initAll(scope) {
    initTabs(scope);
    initTrees(scope);
    initSplits(scope);
    initIndicators(scope);
    initTooltips();
    initAccordions(scope);
    initComboboxes(scope);
    initScrubbables(scope);
    initHoldToConfirms(scope);
    initSortables(scope);
    initSwipeables(scope);
  }

  XUI.ui = {
    toast: toast,
    dialog: dialog,
    closeDialog: closeDialog,
    confirm: confirm,
    drawer: drawer,
    closeDrawer: closeDrawer,
    menu: menu,
    closeMenu: closeMenu,
    popover: popover,
    closePopover: closePopover,
    commandPalette: commandPalette,
    closeCommandPalette: closeCommandPalette,
    initTabs: initTabs,
    initTrees: initTrees,
    initSplits: initSplits,
    initIndicators: initIndicators,
    initTooltips: initTooltips,
    initAccordions: initAccordions,
    initComboboxes: initComboboxes,
    initScrubbables: initScrubbables,
    initHoldToConfirms: initHoldToConfirms,
    initSortables: initSortables,
    initSwipeables: initSwipeables,
    colorPicker: colorPicker,
    createVirtualList: createVirtualList,
    initAll: initAll
  };
})(typeof window !== "undefined" ? window : globalThis);

/* ==========================================================================
 * Xiaochengxu Dev UI (XUI) — Bootstrap & Unified Facade
 * Load order:
 *   <script src="js/theme.js"></script>
 *   <script src="js/i18n.js"></script>
 *   <script src="js/icons.js"></script>
 *   <script src="js/components.js"></script>
 *   <script src="js/xui.js"></script>
 *   <script src="js/build.js"></script>   // 可选：构建号 & 自动刷新
 * ========================================================================== */
(function (root) {
  "use strict";

  var XUI = (root.XUI = root.XUI || {});
  XUI.version = "1.0.0";

  XUI.init = function init(opts) {
    var o = opts || {};
    if (XUI.theme) XUI.theme.init(o.theme || {});
    if (XUI.i18n) XUI.i18n.init(o.i18n || {});
    if (XUI.ui && document.readyState !== "loading") {
      XUI.ui.initAll(document);
    } else if (XUI.ui) {
      document.addEventListener("DOMContentLoaded", function () {
        XUI.ui.initAll(document);
      });
    }
    return XUI;
  };
})(typeof window !== "undefined" ? window : globalThis);

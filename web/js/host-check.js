/* 能力自检（js/host-check.js）
 *
 * host-check.html 的唯一脚本。逐项探测 window.XMarkHost 暴露的宿主能力，把
 * 「期望 / 实际 / 耗时 / 错误码」渲染成卡片，外加一份可复制的纯文本诊断报告。
 *
 * 四条纪律：
 *   1. 不臆造能力：只调用 host.js 真实导出的函数；能力在不在，一律用 has()/hasPerm() 判断；
 *   2. 每项独立：一项失败不影响其它项，错误码原样显示（壳的 code 只认 code，message 只用于展示）；
 *   3. 不碰真实数据：私有目录探针只写 selfcheck/ 下的临时文件，跑完（含失败）都清理；
 *   4. 不打扰用户：通知只查权限不请求；窗口控制只展示不执行；外部目录必须用户点按钮后才选。
 */
(function (global) {
  "use strict";

  var doc = global.document;
  var host = global.XMarkHost || null;

  /* 探针路径与内容：只用 ASCII，保证「字符数 == 字节数」，size/offset/len 都能直接断言 */
  var PROBE_DIR = "selfcheck";
  var PROBE_FILE = PROBE_DIR + "/probe.txt";
  var RANGE_FILE = PROBE_DIR + "/range.txt";
  var RANGE_TEXT = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  var LOG_LIMIT = 40;

  var STATUS_TEXT = {
    pass: "通过",
    fail: "失败",
    warn: "警告",
    skip: "跳过",
    manual: "待手动",
    running: "运行中",
    idle: "等待"
  };

  var GROUP_TITLES = {
    host: "宿主与环境",
    sysinfo: "宿主信息 sys.info",
    fsown: "私有目录 fs.own",
    fsdir: "外部目录 fs.dir.pick",
    system: "系统能力（剪贴板 / 通知 / 窗口）",
    pwa: "PWA 与离线",
    web: "浏览器降级面"
  };

  var state = {
    byId: Object.create(null),
    results: [],
    log: [],
    running: false,
    startedAtMs: 0,
    startedAt: 0,
    finishedAt: 0,
    probe: null,
    progress: 0
  };

  /* ---------------- 小工具 ---------------- */

  function now() {
    return global.performance && typeof global.performance.now === "function" ? global.performance.now() : Date.now();
  }

  function $(id) {
    return doc ? doc.getElementById(id) : null;
  }

  function el(tag, cls, text) {
    var node = doc.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = String(text);
    return node;
  }

  function randomId() {
    return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
  }

  function pad2(n) {
    return n < 10 ? "0" + n : String(n);
  }

  function timeText(ms) {
    var d = new Date(ms);
    return pad2(d.getHours()) + ":" + pad2(d.getMinutes()) + ":" + pad2(d.getSeconds());
  }

  function stampText(ms) {
    var d = new Date(ms);
    return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) + " " + timeText(ms);
  }

  function kindText(kind) {
    if (kind === "xshell") return "XShell 宿主";
    if (kind === "file") return "本地文件（file://）";
    return "浏览器";
  }

  function isShell() {
    return !!(host && host.state && host.state.kind === "xshell");
  }

  /* ---------------- 结果构造 ---------------- */

  function ok(actual) {
    return { status: "pass", actual: actual };
  }

  function warn(actual) {
    return { status: "warn", actual: actual };
  }

  function skip(actual) {
    return { status: "skip", actual: actual };
  }

  function bad(code, actual) {
    return { status: "fail", code: code, actual: actual };
  }

  /** 壳能力测试的统一前置：没加载 host.js / 不在壳里，都在这里给出确定的跳过理由。 */
  function needShell() {
    if (!host) return bad("ENOHOST", "页面没有加载 js/host.js（window.XMarkHost 不存在）");
    if (host.state.kind !== "xshell") {
      return skip("不在壳里（当前 " + kindText(host.state.kind) + "）：这项只在 XShell 宿主里提供，浏览器走自己的降级路径");
    }
    return null;
  }

  function needOwn() {
    if (!host.state.own) {
      return bad("EPERM", "sys.info.dirs 里没有 source=own 的应用私有目录授权，文档库会降级到浏览器存储（见上方 sys.info.dirs 项）");
    }
    return null;
  }

  /* ---------------- 测试清单 ----------------
   * 每组按数组顺序渲染；run 返回 {status, actual, code}，抛出的 Error 由 runOne 收成失败。
   * manual: true 的项不参与「全部重跑」，必须由用户点卡片上的按钮触发。
   */

  var TESTS = [
    /* ── 宿主与环境 ─────────────────────────────────────────────────── */
    {
      id: "host.ready",
      group: "host",
      name: "宿主适配层就绪",
      expect: "window.XMarkHost.ready 解析完成，且 state.ready = true",
      run: async function () {
        if (!host) return bad("ENOHOST", "页面没有加载 js/host.js（window.XMarkHost 不存在）");
        if (!host.ready || typeof host.ready.then !== "function") return bad("EINVAL", "XMarkHost.ready 不是 Promise");
        await host.ready;
        if (host.state.ready !== true) return bad("EIO", "ready 已解析，但 state.ready 仍为 " + String(host.state.ready));
        return ok("ready 已解析 · state.ready=true · kind=" + host.state.kind);
      }
    },
    {
      id: "host.kind",
      group: "host",
      name: "宿主判定",
      expect: "state.kind 与探测结果一致：有 __XSHELL__ 判 xshell，file: 判 file，其余判 browser",
      run: async function () {
        if (!host) return bad("ENOHOST", "页面没有加载 js/host.js");
        await host.ready;
        var expected;
        if (global.__XSHELL__ && typeof global.__XSHELL__.call === "function") expected = "xshell";
        else if (global.location && global.location.protocol === "file:") expected = "file";
        else expected = "browser";
        if (host.state.kind !== expected) {
          return bad("EWATCH", "判定不一致：state.kind=" + host.state.kind + "，按探测应为 " + expected);
        }
        return ok("state.kind=" + host.state.kind + " · mock=" + (host.state.mock ? "true（模拟壳）" : "false"));
      }
    },
    {
      id: "host.describe",
      group: "host",
      name: "运行环境描述 describe()",
      expect: "返回非空字符串；壳里以 XShell 开头并带壳版本，浏览器里是「浏览器」",
      run: async function () {
        if (!host) return bad("ENOHOST", "页面没有加载 js/host.js");
        await host.ready;
        if (typeof host.describe !== "function") return bad("EUNSUPPORTED", "XMarkHost.describe 不存在（host.js 版本不对？）");
        var text = host.describe();
        if (!text || typeof text !== "string") return bad("EINVAL", "describe() 返回了空值：" + String(text));
        if (host.state.kind === "xshell" && text.indexOf("XShell") !== 0) {
          return bad("EWATCH", "壳里的 describe() 应以 XShell 开头，实际：" + text);
        }
        if (host.state.kind === "browser" && text.indexOf("浏览器") < 0) {
          return bad("EWATCH", "浏览器里的 describe() 应是「浏览器」，实际：" + text);
        }
        var versions = "shell=" + (host.state.shellVersion || "—") + " · bridge=" + (host.state.bridgeVersion || "—");
        return ok(text + " · " + versions);
      }
    },

    /* ── 宿主信息 sys.info ─────────────────────────────────────────── */
    {
      id: "sys.info.caps",
      group: "sysinfo",
      name: "能力清单 sys.info.caps",
      expect: "caps 非空数组；编辑器关心的能力能否命中记在「能力清单」里",
      run: async function () {
        var g = needShell();
        if (g) return g;
        var caps = host.state.caps;
        if (!Array.isArray(caps) || caps.length === 0) return bad("EUNSUPPORTED", "sys.info.caps 为空或不是数组（拿到 " + typeof caps + "）");
        var care = typeof host.capabilities === "function" ? host.capabilities() : [];
        var on = care.filter(function (c) { return c.available; }).length;
        var unknown = care.filter(function (c) { return c.label === "（未知能力）"; }).length;
        return ok(caps.length + " 项能力 · 编辑器关心的 " + care.length + " 项中 " + on + " 可用" + (unknown ? " · 另有 " + unknown + " 项本应用未用的新能力" : ""));
      }
    },
    {
      id: "sys.info.perms",
      group: "sysinfo",
      name: "已批权限 granted_perms",
      expect: "granted_perms 是数组，且含基线权限 fs.own（文档持久化的唯一依赖）",
      run: async function () {
        var g = needShell();
        if (g) return g;
        var granted = host.state.granted;
        if (!Array.isArray(granted) || granted.length === 0) return bad("EPERM", "sys.info.granted_perms 为空或不是数组");
        if (granted.indexOf("fs.own") < 0) {
          return bad("EPERM", "granted_perms 里没有 fs.own（基线权限）：" + granted.join(", "));
        }
        var extra = ["fs.dir.external", "window.frameless", "clipboard", "notify"].filter(function (perm) {
          return granted.indexOf(perm) >= 0;
        });
        return ok(granted.length + " 项：" + granted.join(" / ") + (extra.length ? "（manifest 声明的 4 项里批了 " + extra.length + " 项）" : ""));
      }
    },
    {
      id: "sys.info.dirs",
      group: "sysinfo",
      name: "目录授权 sys.info.dirs",
      expect: "dirs 里有一条 source=own 且 grant_id 非空的应用私有目录授权",
      run: async function () {
        var g = needShell();
        if (g) return g;
        var dirs = host.state.dirs;
        if (!Array.isArray(dirs) || dirs.length === 0) return bad("EPERM", "sys.info.dirs 为空或不是数组");
        var own = dirs.filter(function (d) { return d && d.source === "own"; })[0];
        if (!own) return bad("EPERM", "dirs 里没有 source=own 的目录（共 " + dirs.length + " 条）");
        if (!own.grant_id) return bad("EINVAL", "own 授权没有 grant_id（页面只认 grant_id + 相对路径）");
        return ok("own grant_id=" + own.grant_id + " · mode=" + (own.mode || "(未提供)") + " · label=" + (own.label || "—") + " · 共 " + dirs.length + " 条授权");
      }
    },

    /* ── 私有目录 fs.own ───────────────────────────────────────────── */
    {
      id: "fs.own.write",
      group: "fsown",
      name: "私有目录读写（mkdir → write → read）",
      expect: "在 selfcheck/ 下建目录、写探针文件、读回与写入逐字一致",
      run: async function () {
        var g = needShell();
        if (g) return g;
        var o = needOwn();
        if (o) return o;
        if (!host.has("fs.write") || !host.has("fs.read")) {
          return bad("EUNSUPPORTED", "宿主没有 fs.write / fs.read（能力清单见上方「能力清单」）");
        }
        var mkdirNote = "";
        if (host.has("fs.mkdir")) {
          try {
            await host.fsMkdir(PROBE_DIR);
          } catch (err) {
            var code = (err && err.code) || "EIO";
            if (code !== "EEXIST") mkdirNote = "（mkdir 回报 " + code + "，目录可能已存在，继续）";
          }
        }
        var content = "xnote-selfcheck probe " + randomId() + " @ " + new Date().toISOString() + "\n";
        var wrote = await host.fsWrite(PROBE_FILE, content);
        var back = await host.fsRead(PROBE_FILE);
        if (typeof back !== "string") return bad("EPARSE", "fs.read 没有返回字符串（拿到 " + typeof back + "）");
        if (back !== content) {
          return bad("EIO", "读回与写入不一致：写入 " + content.length + " 字节，读回 " + back.length + " 字节");
        }
        state.probe = { content: content, bytes: content.length, file: PROBE_FILE };
        var sizeText = wrote && typeof wrote.size === "number" ? "，壳回报 size=" + wrote.size : "";
        return ok("写 " + content.length + " 字节" + sizeText + " → 读回逐字一致 · " + PROBE_FILE + mkdirNote);
      }
    },
    {
      id: "fs.own.stat",
      group: "fsown",
      name: "文件状态 fs.stat",
      expect: "stat 返回 exists=true，且 size 与写入字节数一致",
      run: async function () {
        var g = needShell();
        if (g) return g;
        var o = needOwn();
        if (o) return o;
        if (!host.has("fs.stat")) return bad("EUNSUPPORTED", "宿主没有 fs.stat");
        var st = await host.fsStat(PROBE_FILE);
        if (!st || typeof st !== "object") return bad("EINVAL", "fs.stat 没有返回对象（拿到 " + typeof st + "）");
        if (st.exists !== true) return bad("ENOENT", "stat 报告探针文件不存在——上一步写入可能没有落盘");
        var parts = ["exists=true", "is_dir=" + (st.is_dir === true)];
        if (typeof st.size === "number") {
          if (state.probe && st.size !== state.probe.bytes) {
            return bad("EIO", "size 不一致：写入 " + state.probe.bytes + " 字节，stat 报 " + st.size);
          }
          parts.push("size=" + st.size + " 字节");
        } else {
          parts.push("size=(未提供)");
        }
        if (typeof st.modified_ms === "number") parts.push("modified_ms=" + st.modified_ms);
        return ok(parts.join(" · "));
      }
    },
    {
      id: "fs.own.remove",
      group: "fsown",
      name: "清理探针（remove）",
      expect: "remove 之后 stat 报告不存在，selfcheck/ 不留在私有目录里",
      run: async function () {
        var g = needShell();
        if (g) return g;
        var o = needOwn();
        if (o) return o;
        if (!host.has("fs.remove")) return bad("EUNSUPPORTED", "宿主没有 fs.remove");
        try {
          await host.fsRemove(PROBE_DIR, true);
        } catch (err) {
          var code = (err && err.code) || "EIO";
          if (code !== "ENOENT") return bad(code, "删除 " + PROBE_DIR + "/ 失败：" + ((err && err.message) || code));
        }
        if (!host.has("fs.stat")) {
          state.probe = null;
          return warn("已发起删除，但宿主没有 fs.stat，无法二次确认是否删干净");
        }
        var st = await host.fsStat(PROBE_DIR);
        if (st && st.exists === true) return bad("EIO", "删除后 stat 仍报告 " + PROBE_DIR + " 存在");
        state.probe = null;
        return ok("已删除 " + PROBE_DIR + "/（stat.exists=false）· 私有目录里没有残留探针");
      }
    },
    {
      id: "fs.readRange",
      group: "fsown",
      name: "大文件定点读 fs.readRange",
      expect: "offset=10、len=8、size=36，且解出的 8 字节等于原文第 11-18 个字符",
      run: async function () {
        var g = needShell();
        if (g) return g;
        if (!host.has("fs.readRange")) {
          return skip("宿主没有 fs.readRange（需要 XShell v0.2）：大于 32MB 的文件读不了，编辑器会明确提示文件过大");
        }
        var o = needOwn();
        if (o) return o;
        if (!host.has("fs.write")) return bad("EUNSUPPORTED", "宿主没有 fs.write，无法准备定点读的测试文件");
        await host.fsWrite(RANGE_FILE, RANGE_TEXT);
        var res = await host.readRange(host.state.own.grant_id, RANGE_FILE, 10, 8);
        if (!res || !res.bytes || typeof res.bytes.length !== "number") return bad("EPARSE", "fs.readRange 返回结构不对（缺 bytes）");
        if (res.offset !== 10) return bad("EINVAL", "回报 offset=" + res.offset + "，请求的是 10");
        if (res.bytes.length !== 8) return bad("EIO", "请求 len=8，实际解出 " + res.bytes.length + " 字节");
        if (res.len !== 8) return bad("EINVAL", "回报 len=" + res.len + "，请求的是 8");
        var plain = "";
        for (var i = 0; i < res.bytes.length; i += 1) plain += String.fromCharCode(res.bytes[i]);
        var want = RANGE_TEXT.slice(10, 18);
        if (plain !== want) return bad("EIO", "读回内容不对：期望 \"" + want + "\"，实际 \"" + plain + "\"");
        if (res.size !== RANGE_TEXT.length) {
          return bad("EIO", "回报 size=" + res.size + "，测试文件是 " + RANGE_TEXT.length + " 字节（ASCII 探针，字符数即可当字节数）");
        }
        return ok("offset=10 · len=8 · size=" + res.size + " · 读回 \"" + plain + "\"");
      }
    },

    /* ── 外部目录（必须用户点按钮） ─────────────────────────────────── */
    {
      id: "fs.dir.pick",
      group: "fsdir",
      name: "选择外部文件夹（只读）",
      expect: "用户选定后返回 grant_id，且 fs.list 能列出条目；取消按「跳过」处理，不算失败",
      manual: true,
      hint: "只读：只列目录，不回写原目录；系统文件夹选择框由壳弹出",
      run: async function () {
        var g = needShell();
        if (g) return g;
        if (!host.has("fs.dir.pick")) {
          return skip("宿主没有 fs.dir.pick（需要 XShell v0.2 + fs.dir.external 权限）：浏览器模式用 File System Access / input 导入");
        }
        if (!host.hasPerm("fs.dir.external")) {
          return skip("壳没有批准 fs.dir.external 权限（granted_perms 里没有），点了也只会拿到 EPERM");
        }
        var grant;
        try {
          grant = await host.pickDir("自检：选一个只读文件夹（验证 fs.list）", "ro");
        } catch (err) {
          var code = (err && err.code) || "EIO";
          if ((err && err.cancelled) || code === "EUSER_CANCEL" || code === "ENOENT") {
            return skip("用户取消了选择（按取消处理，不算失败）");
          }
          if (code === "EBUSY") return skip("已有一个目录选择框在打开（EBUSY），先处理掉它再试");
          throw err;
        }
        if (!grant || !grant.grant_id) return bad("EINVAL", "fs.dir.pick 没有返回 grant_id（页面只认 grant_id + 相对路径）");
        var listing = await host.listDir(grant.grant_id);
        if (!listing || !Array.isArray(listing.items)) return bad("EINVAL", "fs.list 没有返回 items 数组");
        var summary = "grant_id=" + grant.grant_id + " · mode=" + (grant.mode || "(未提供)") + " · 列出 " + listing.items.length + " 项";
        if (grant.mode && grant.mode !== "ro") {
          return warn(summary + "（外部目录应当是 ro，壳回报的 mode 不是只读）");
        }
        return ok(summary);
      }
    },

    /* ── 系统能力 ──────────────────────────────────────────────────── */
    {
      id: "clipboard.write",
      group: "system",
      name: "剪贴板写入",
      expect: "XMarkHost.clipboardWrite 写入随机串；能用 navigator.clipboard 读回时逐字比对",
      run: async function () {
        if (!host) return bad("ENOHOST", "页面没有加载 js/host.js");
        if (typeof host.clipboardWrite !== "function") return bad("EUNSUPPORTED", "XMarkHost.clipboardWrite 不存在");
        var token = "xnote-selfcheck-" + randomId();
        try {
          await host.clipboardWrite(token);
        } catch (err) {
          var writeCode = (err && err.code) || "EIO";
          var writeName = (err && err.name) || "";
          /* 浏览器策略（没有用户操作 / 来源不允许）不是「壳能力缺失」，按警告处理并给出可重试的办法 */
          if (writeCode === "EUNSUPPORTED" || writeName === "NotAllowedError" || writeName === "SecurityError") {
            return warn("浏览器拒绝了自动写入剪贴板（多半是还没有用户操作）：先点一下页面再点「重跑此项」通常就通过。code=" + writeCode);
          }
          throw err;
        }
        var clip = global.navigator && global.navigator.clipboard;
        if (!clip || typeof clip.readText !== "function") {
          return warn("已写入 " + token.length + " 个字符，但当前环境没有 navigator.clipboard.readText，无法校验读回");
        }
        var back;
        try {
          back = await clip.readText();
        } catch (err) {
          return warn("已写入 " + token.length + " 个字符；读回被浏览器拒绝（" + ((err && err.name) || "Error") + "），这是权限差异，不算失败");
        }
        if (back !== token) {
          return warn("已写入，但读回与写入不一致（可能被其它程序改写）：写 " + token.length + " 字符 / 读 " + String(back || "").length + " 字符");
        }
        return ok("写入并读回一致：" + token);
      }
    },
    {
      id: "notify.permission",
      group: "system",
      name: "系统通知权限",
      expect: "Notification API 存在、能读出 permission、requestPermission 可用；自检不主动弹权限框",
      run: async function () {
        if (!("Notification" in global)) {
          return skip("当前环境没有 Notification API：通知会退化为应用内 Toast");
        }
        var canAsk = typeof global.Notification.requestPermission === "function";
        var perm = global.Notification.permission || "(未知)";
        if (!canAsk) return skip("Notification 存在但没有 requestPermission，无法申请权限");
        if (isShell() && !host.hasPerm("notify")) {
          return warn("壳没有批准 notify 权限（granted_perms 里没有）：导入 / 导出完成只会弹 Toast。当前 permission=" + perm);
        }
        if (perm === "denied") return warn("通知权限已被拒绝（permission=denied）：可在站点设置里重新允许，或继续用 Toast");
        return ok("permission=" + perm + " · requestPermission 可用（自检不主动弹框）");
      }
    },
    {
      id: "win.chrome",
      group: "system",
      name: "无边框窗口控制 win.chrome",
      expect: "win.chrome 能力存在，chrome.frameless 是布尔值、controls 是非空数组、window_id 非空",
      run: async function () {
        var g = needShell();
        if (g) return g;
        if (!host.has("win.chrome")) {
          return skip("宿主没有 win.chrome（需要 XShell v0.2 + window.frameless 权限）：自绘窗口按钮隐藏，用系统标题栏");
        }
        var ch = host.state.chrome || {};
        var problems = [];
        if (typeof ch.frameless !== "boolean") problems.push("chrome.frameless 不是布尔值（" + typeof ch.frameless + "）");
        if (!Array.isArray(ch.controls) || ch.controls.length === 0) problems.push("chrome.controls 不是非空数组");
        if (!ch.windowId) problems.push("chrome.window_id 为空");
        if (problems.length) return bad("EINVAL", problems.join("；"));
        var actual = "frameless=" + ch.frameless + " · window_id=" + ch.windowId + " · controls=" + ch.controls.join(" / ");
        if (!ch.frameless) return warn(actual + "（壳未启用无边框：自绘窗口按钮不会显示，拖拽 / 最小化走系统标题栏）");
        return ok(actual + "（无边框已启用：主应用标题栏会变成窗口标题栏）");
      }
    },

    /* ── PWA 与离线 ────────────────────────────────────────────────── */
    {
      id: "pwa.sw",
      group: "pwa",
      name: "Service Worker 注册",
      expect: "navigator.serviceWorker.getRegistration() 返回注册；断网时页面由 SW 缓存提供",
      run: async function () {
        if (!("serviceWorker" in global.navigator) || typeof global.navigator.serviceWorker.getRegistration !== "function") {
          return skip("当前环境没有 serviceWorker（file:// 或不安全上下文都不支持）：断网无法打开页面");
        }
        if (global.location.protocol === "file:") {
          return skip("file:// 不支持 Service Worker：断网打开要先用 http(s) 访问一次（本地用 tools/serve.mjs）");
        }
        var reg;
        try {
          reg = await global.navigator.serviceWorker.getRegistration();
        } catch (err) {
          /* 协议不支持时 getRegistration() 会 reject（DOMException），这不是「壳坏了」，按跳过处理 */
          return skip("当前来源不支持 Service Worker：" + ((err && err.message) || err));
        }
        if (!reg) {
          return warn("还没有注册：先打开一次首页（./）会注册 SW；自检页自己故意不注册，避免抢首页的更新流程");
        }
        var worker = reg.active || reg.installing || reg.waiting;
        if (!worker) return warn("注册对象存在，但还没有任何 worker（installing / waiting / active 都为空）");
        var controlled = !!global.navigator.serviceWorker.controller;
        var status = "scope=" + reg.scope + " · state=" + worker.state + " · 本页已由 SW 接管=" + controlled;
        if (worker.state === "activated" && controlled) return ok(status);
        return warn(status + "（首次安装后刷新一次即可接管）");
      }
    },
    {
      id: "pwa.secure",
      group: "pwa",
      name: "安全上下文",
      expect: "isSecureContext = true（https 或 localhost）；否则 SW / 剪贴板等能力会被浏览器禁用",
      run: async function () {
        var secure = !!global.isSecureContext;
        var where = "protocol=" + global.location.protocol + " · host=" + (global.location.host || "(本地文件)");
        if (!secure) return warn("不是安全上下文（" + where + "）：SW、剪贴板、通知都可能被禁用");
        return ok("isSecureContext=true · " + where);
      }
    },
    {
      id: "pwa.standalone",
      group: "pwa",
      name: "窗口模式",
      expect: "读出 display-mode：独立窗口（standalone）或浏览器标签页；只报告，不判定失败",
      run: async function () {
        var mq = global.matchMedia ? global.matchMedia("(display-mode: standalone)") : null;
        var standalone = !!(mq && mq.matches) || global.navigator.standalone === true;
        return ok(standalone ? "独立窗口（display-mode=standalone）" : "浏览器标签页（display-mode=browser）");
      }
    },
    {
      id: "pwa.buildid",
      group: "pwa",
      name: "页面 build-id",
      expect: "存在 <meta name=\"build-id\"> 且不是 __BUILD_ID__ 占位符（发布时由流水线注入）",
      run: async function () {
        var meta = doc.querySelector('meta[name="build-id"]');
        if (!meta) return bad("ENOMETA", "页面缺少 <meta name=\"build-id\">：前端无法判断是否为新版本");
        var id = (meta.getAttribute("content") || "").trim();
        if (!id) return bad("ENOMETA", "<meta name=\"build-id\"> 的 content 为空");
        if (id.indexOf("__") === 0) return warn("还是占位符 " + id + "：发布流水线（scripts/inject-build-id.mjs）会注入真实值");
        return ok("build-id=" + id);
      }
    },

    /* ── 浏览器降级面 ──────────────────────────────────────────────── */
    {
      id: "web.indexedDB",
      group: "web",
      name: "IndexedDB",
      expect: "indexedDB 存在且可 open（浏览器 / PWA 的主存储）",
      run: async function () {
        if (!("indexedDB" in global) || !global.indexedDB) {
          return warn("没有 indexedDB：浏览器主存储不可用，文档会退到 localStorage（file:// 或隐私模式常见）");
        }
        if (typeof global.indexedDB.open !== "function") return warn("indexedDB 存在但没有 open()，不能当存储用");
        return ok("indexedDB 可用（BrowserStore 的库索引与正文都落在这里）");
      }
    },
    {
      id: "web.localStorage",
      group: "web",
      name: "localStorage",
      expect: "能写入、读回、删除一个探针键（file:// 的兜底存储）",
      run: async function () {
        var key = "xnote:selfcheck:probe";
        try {
          global.localStorage.setItem(key, "1");
          var back = global.localStorage.getItem(key);
          global.localStorage.removeItem(key);
          if (back !== "1") return warn("localStorage 可写但读回不一致（拿到 " + String(back) + "）");
          return ok("写入 / 读回 / 删除都正常");
        } catch (err) {
          return warn("localStorage 不可用（" + ((err && err.name) || "Error") + "）：file:// 或隐私模式下设置不会持久化");
        }
      }
    },
    {
      id: "web.fsAccess",
      group: "web",
      name: "文件系统访问（浏览器）",
      expect: "showDirectoryPicker 可用时能直接选目录；不可用时退回 input webkitdirectory",
      run: async function () {
        if (typeof global.showDirectoryPicker === "function") {
          return ok("showDirectoryPicker 可用：浏览器里可以直接选文件夹导入 Markdown");
        }
        return warn("没有 showDirectoryPicker：导入会退回 input[webkitdirectory]（Firefox / Safari 常见）");
      }
    },
    {
      id: "web.broadcastChannel",
      group: "web",
      name: "跨标签同步 BroadcastChannel",
      expect: "BroadcastChannel 可用（多标签同一篇文档「另一处已更新」提示依赖它）",
      run: async function () {
        if (typeof global.BroadcastChannel !== "function") {
          return warn("没有 BroadcastChannel：多标签并发编辑退化为「最后写入为准」，不会提示另一处已更新");
        }
        return ok("BroadcastChannel 可用（频道 xnote-sync）");
      }
    }
  ];

  /* ---------------- 结果读写 ---------------- */

  function setResult(id, result) {
    state.byId[id] = result;
    var found = false;
    for (var i = 0; i < state.results.length; i += 1) {
      if (state.results[i].id === id) {
        state.results[i] = result;
        found = true;
        break;
      }
    }
    if (!found) state.results.push(result);
  }

  function resultOf(id) {
    return state.byId[id] || null;
  }

  function pushLog(id, status, code, ms) {
    state.log.push({ at: Date.now(), id: id, status: status, code: code || "", ms: ms || 0 });
    if (state.log.length > LOG_LIMIT) state.log.shift();
    paintLog();
  }

  /* ---------------- 渲染：环境概要 ---------------- */

  function buildIdText() {
    var meta = doc ? doc.querySelector('meta[name="build-id"]') : null;
    var id = meta ? (meta.getAttribute("content") || "").trim() : "";
    if (!id) return "（缺少 meta）";
    return id.indexOf("__") === 0 ? id + "（占位符，发布时注入）" : id;
  }

  function ownText() {
    if (!host) return "—";
    if (host.state.kind !== "xshell") return "浏览器存储（IndexedDB）";
    if (!host.state.own) return "没有 own 授权（EPERM）";
    return host.state.own.grant_id + " · " + (host.state.own.mode || "?");
  }

  function capsSummary() {
    if (!host || typeof host.capabilities !== "function") return "—";
    var caps = host.capabilities();
    var on = caps.filter(function (c) { return c.available; }).length;
    return on + " / " + caps.length + " 可用";
  }

  function paintEnv() {
    var grid = $("envGrid");
    if (!grid) return;
    grid.textContent = "";
    if (!host) {
      grid.appendChild(kv("宿主适配层", "js/host.js 未加载（window.XMarkHost 不存在）", false));
      grid.appendChild(kv("页面来源", global.location.href, true));
      return;
    }
    var mock = !!host.state.mock;
    var origin = global.location.origin && global.location.origin !== "null" ? global.location.origin : "file://（本地文件）";
    rows();
    function rows() {
      grid.appendChild(kv("宿主类型", kindText(host.state.kind) + (mock ? " · 模拟壳" : ""), false));
      grid.appendChild(kv("壳版本", host.state.shellVersion || "—", true));
      grid.appendChild(kv("桥版本", host.state.bridgeVersion || "—", true));
      grid.appendChild(kv("describe()", host.describe(), false));
      grid.appendChild(kv("私有目录", ownText(), true));
      grid.appendChild(kv("已批权限 / 能力", (host.state.granted.length || 0) + " 项权限 · " + capsSummary(), false));
      grid.appendChild(kv("页面来源", origin + global.location.pathname + global.location.search, true));
      grid.appendChild(kv("安全上下文", "protocol=" + global.location.protocol + " · isSecureContext=" + (!!global.isSecureContext), true));
      grid.appendChild(kv("build-id", buildIdText(), true));
      grid.appendChild(kv("适配层就绪", host.state.ready ? "ready=true" : "ready=false", false));
    }
    paintBadge(mock);
  }

  function kv(key, value, mono) {
    var box = el("div", "hc-kv");
    box.appendChild(el("span", "hc-kv-key", key));
    box.appendChild(el("span", "hc-kv-val" + (mono ? " is-mono" : ""), value));
    return box;
  }

  function paintBadge(mock) {
    var badge = $("envBadge");
    if (!badge) return;
    if (!host) {
      badge.textContent = "host.js 未加载";
      badge.setAttribute("data-kind", "browser");
      return;
    }
    var kind = host.state.kind;
    badge.setAttribute("data-kind", kind);
    if (kind === "xshell") {
      badge.textContent = "XShell " + (host.state.shellVersion || "(未知版本)")
        + (host.state.bridgeVersion ? " · 桥 " + host.state.bridgeVersion : "")
        + (mock ? " · 模拟壳" : "");
    } else if (kind === "file") {
      badge.textContent = "file:// · 本地文件";
    } else {
      badge.textContent = mock ? "浏览器 · 模拟壳" : "浏览器 · 无壳";
    }
  }

  /* ---------------- 渲染：能力清单 ---------------- */

  function paintCaps() {
    var list = $("capsList");
    var meta = $("capsMeta");
    if (!list || !meta) return;
    list.textContent = "";
    var caps = host && typeof host.capabilities === "function" ? host.capabilities() : [];
    if (!caps.length) {
      var known = host && Array.isArray(host.CAPS) ? host.CAPS : [];
      meta.textContent = known.length ? "不在壳里：能力桥缺失，编辑器关心的 " + known.length + " 项全部按缺失处理" : "没有能力清单";
      known.forEach(function (cap) {
        list.appendChild(capChip(cap.name, false, cap.label + "（" + cap.since + "）"));
      });
      return;
    }
    var on = caps.filter(function (c) { return c.available; }).length;
    meta.textContent = on + " / " + caps.length + " 可用";
    caps.forEach(function (cap) {
      var label = (cap.label || "") + (cap.since ? " · since " + cap.since : "");
      list.appendChild(capChip(cap.name, cap.available, label));
    });
  }

  function capChip(name, available, title) {
    var chip = el("span", "hc-cap" + (available ? " is-on" : " is-off"));
    chip.appendChild(el("span", "hc-cap-dot"));
    chip.appendChild(doc.createTextNode(name));
    if (title) chip.title = title;
    chip.setAttribute("data-available", available ? "1" : "0");
    return chip;
  }

  /* ---------------- 渲染：测试卡片 ---------------- */

  function renderAll() {
    var wrap = $("checks");
    if (!wrap) return;
    wrap.textContent = "";
    var groups = [];
    TESTS.forEach(function (test) {
      var found = null;
      for (var i = 0; i < groups.length; i += 1) {
        if (groups[i].key === test.group) {
          found = groups[i];
          break;
        }
      }
      if (!found) {
        found = { key: test.group, tests: [] };
        groups.push(found);
      }
      found.tests.push(test);
    });
    groups.forEach(function (group) {
      var section = el("section", "hc-group");
      var pass = 0;
      group.tests.forEach(function (test) {
        var r = resultOf(test.id);
        if (r && r.status === "pass") pass += 1;
      });
      var head = el("div", "hc-group-head");
      head.appendChild(el("h2", "hc-group-title", GROUP_TITLES[group.key] || group.key));
      head.appendChild(el("span", "hc-group-meta", pass + " / " + group.tests.length + " 通过"));
      section.appendChild(head);
      var cards = el("div", "hc-cards");
      group.tests.forEach(function (test) {
        cards.appendChild(buildCard(test));
      });
      section.appendChild(cards);
      wrap.appendChild(section);
    });
  }

  function buildCard(test) {
    var r = resultOf(test.id) || { status: "idle", actual: "", code: "", ms: 0 };
    var card = el("article", "xui-card hc-test");
    card.setAttribute("data-status", r.status);
    card.setAttribute("data-test", test.id);

    var head = el("div", "hc-test-head");
    var pill = el("span", "hc-pill", STATUS_TEXT[r.status] || r.status);
    pill.setAttribute("data-status", r.status);
    head.appendChild(pill);
    head.appendChild(el("span", "hc-test-name", test.name));
    if (r.at) head.appendChild(el("span", "hc-test-ms", (r.ms || 0) + " ms"));
    card.appendChild(head);

    card.appendChild(testRow("期望", test.expect, false, ""));
    var actual = r.actual || (r.status === "idle" ? "等待运行" : r.status === "running" ? "正在执行…" : "—");
    card.appendChild(testRow("实际", actual, true, ""));
    if (r.status === "fail" && r.code) card.appendChild(testRow("错误码", r.code, false, "hc-test-code"));
    if (r.status === "warn" && test.hint) card.appendChild(testRow("提示", test.hint, false, ""));

    var foot = el("div", "hc-test-foot");
    var btn = el("button", "xui-btn is-sm is-ghost", test.manual ? "选择文件夹" : "重跑此项");
    btn.type = "button";
    btn.addEventListener("click", function () {
      if (test.manual) runManual(test);
      else runSingle(test);
    });
    foot.appendChild(btn);
    if (test.manual) foot.appendChild(el("span", "hc-test-hint", "只读 · 取消按跳过处理 · 不参与「全部重跑」"));
    card.appendChild(foot);

    if (test.id === "win.chrome") card.appendChild(buildWindowControls());
    return card;
  }

  function testRow(key, value, actual, extraCls) {
    var row = el("div", "hc-test-row");
    row.appendChild(el("span", "hc-test-key", key));
    row.appendChild(el("span", "hc-test-val" + (actual ? " is-actual" : "") + (extraCls ? " " + extraCls : ""), value));
    return row;
  }

  /** 窗口控制：只展示能力，不真正执行（点一下给出说明，避免把自检变成打扰）。 */
  function buildWindowControls() {
    var ch = (host && host.state && host.state.chrome) || {};
    var wrap = el("div", "hc-test-foot");
    var hint = el("span", "hc-test-hint", ch.frameless ? "窗口控制（只展示，不执行）：" : "壳未启用无边框，自绘窗口按钮不会显示：");
    var btns = el("span", "hc-winbtns");
    var marks = {
      minimize: '<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M2 6h8" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>',
      toggle_maximize: '<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><rect x="2.2" y="2.2" width="7.6" height="7.6" rx="1" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>',
      close: '<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M3 3l6 6M9 3l-6 6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>'
    };
    var shown = ["minimize", "toggle_maximize", "close"].filter(function (name) {
      return !Array.isArray(ch.controls) || ch.controls.length === 0 || ch.controls.indexOf(name) >= 0;
    });
    shown.forEach(function (name) {
      var b = el("button", "app-win-btn", "");
      b.type = "button";
      b.title = name + "（自检页不执行）";
      b.setAttribute("aria-label", name + "（自检页不执行）");
      b.setAttribute("aria-disabled", "true");
      b.innerHTML = marks[name] || "";
      b.addEventListener("click", function () {
        hint.textContent = "能力已暴露：" + name + "；自检页不会真的动窗口，" + name + " 由宿主自己执行。";
      });
      btns.appendChild(b);
    });
    if (ch.frameless) wrap.appendChild(btns);
    wrap.appendChild(hint);
    return wrap;
  }

  /* ---------------- 渲染：调用记录与状态栏 ---------------- */

  function paintLog() {
    var list = $("logList");
    if (!list) return;
    list.textContent = "";
    if (!state.log.length) {
      var empty = el("li", "", "还没有调用记录：跑一次自检后这里会按时间列出每一项。");
      list.appendChild(empty);
      return;
    }
    state.log.forEach(function (item) {
      var li = el("li", "", timeText(item.at) + "  " + item.id + "  " + (STATUS_TEXT[item.status] || item.status) + (item.code ? "  " + item.code : "") + "  " + item.ms + "ms");
      li.setAttribute("data-status", item.status);
      list.appendChild(li);
    });
  }

  function countOf(status) {
    var n = 0;
    TESTS.forEach(function (test) {
      var r = resultOf(test.id);
      if (r && r.status === status) n += 1;
    });
    return n;
  }

  function summaryText() {
    var parts = ["通过 " + countOf("pass"), "警告 " + countOf("warn"), "失败 " + countOf("fail"), "跳过 " + countOf("skip")];
    var manual = countOf("manual");
    if (manual) parts.push("待手动 " + manual);
    return parts.join(" · ");
  }

  function paintSummary() {
    var map = {
      sumPass: ["通过 ", "pass"],
      sumWarn: ["警告 ", "warn"],
      sumFail: ["失败 ", "fail"],
      sumSkip: ["跳过 ", "skip"],
      sumManual: ["待手动 ", "manual"]
    };
    Object.keys(map).forEach(function (id) {
      var node = $(id);
      if (!node) return;
      node.textContent = "";
      node.appendChild(el("span", "hc-dot"));
      node.appendChild(doc.createTextNode(map[id][0] + countOf(map[id][1])));
    });
    var timeNode = $("sumTime");
    if (timeNode) {
      var elapsed = state.startedAt ? Math.round((state.finishedAt || now()) - state.startedAt) : 0;
      timeNode.textContent = state.startedAt ? "耗时 " + elapsed + " ms" : "耗时 —";
    }
    var runNode = $("sumRun");
    if (runNode) {
      runNode.textContent = state.startedAtMs ? "上次运行 " + timeText(state.startedAtMs) : "尚未运行";
    }
  }

  /* ---------------- 提示 ---------------- */

  function setHint(text, tone) {
    var node = $("runHint");
    if (!node) return;
    node.textContent = text;
    if (tone) node.setAttribute("data-tone", tone);
    else node.removeAttribute("data-tone");
  }

  function toast(message, type) {
    try {
      if (global.XUI && global.XUI.ui && typeof global.XUI.ui.toast === "function") {
        global.XUI.ui.toast(message, { type: type || "info", duration: 2600 });
        return;
      }
    } catch (err) { /* 提示失败不能影响测试 */ }
    setHint(message, type === "error" ? "err" : "ok");
  }

  /* ---------------- 执行器 ---------------- */

  async function runOne(test) {
    var t0 = now();
    setResult(test.id, { id: test.id, status: "running", actual: "正在执行…", code: "", ms: 0, at: Date.now() });
    renderAll();
    var out;
    try {
      out = await test.run();
    } catch (err) {
      out = { status: "fail", code: (err && err.code) || "EIO", actual: (err && err.message) || String(err) };
    }
    if (!out || typeof out !== "object") out = { status: "fail", code: "EINTERNAL", actual: "测试没有返回结果" };
    var ms = Math.round(now() - t0);
    var status = out.status || "pass";
    var code = out.code || (status === "fail" ? "EIO" : "");
    var actual = out.actual != null ? String(out.actual) : "";
    setResult(test.id, { id: test.id, status: status, actual: actual, code: code, ms: ms, at: Date.now() });
    pushLog(test.id, status, code, ms);
    paintSummary();
    renderAll();
    return status;
  }

  async function runSingle(test) {
    if (state.running) return;
    state.running = true;
    setButtonBusy(true);
    setHint("正在运行：" + test.name, "");
    try {
      await runOne(test);
      announceResult(test);
    } finally {
      state.running = false;
      setButtonBusy(false);
      paintSummary();
    }
  }

  async function runManual(test) {
    if (state.running) return;
    state.running = true;
    setButtonBusy(true);
    setHint("等待你在系统对话框里选择文件夹…", "");
    try {
      await runOne(test);
      announceResult(test);
    } finally {
      state.running = false;
      setButtonBusy(false);
      paintSummary();
    }
  }

  /** 单跑一项之后把小结点回动作区，别让「正在等待选择文件夹」之类的临时文案留在页面上。 */
  function announceResult(test) {
    var r = resultOf(test.id) || { status: "idle" };
    var tone = r.status === "fail" ? "err" : r.status === "warn" ? "warn" : r.status === "skip" ? "" : "ok";
    setHint("已运行：" + test.name + " · " + (STATUS_TEXT[r.status] || r.status) + (r.code ? "（" + r.code + "）" : ""), tone);
  }

  function setButtonBusy(on) {
    var btn = $("btnRunAll");
    if (btn) {
      btn.disabled = !!on;
      btn.textContent = on ? "正在运行…" : "全部重跑";
    }
  }

  async function cleanupProbe() {
    if (!isShell() || !host.state.own || !host.has("fs.remove")) return;
    try {
      await host.fsRemove(PROBE_DIR, true);
    } catch (err) {
      /* 清理失败不写进结果：上面「清理探针」项已经报过具体 code */
    }
  }

  async function runAll() {
    if (state.running) return;
    state.running = true;
    state.startedAtMs = Date.now();
    state.startedAt = now();
    state.finishedAt = 0;
    state.log = [];
    state.probe = null;
    state.byId = Object.create(null);
    state.results = [];
    TESTS.forEach(function (test) {
      setResult(test.id, {
        id: test.id,
        status: test.manual ? "manual" : "idle",
        actual: test.manual ? "点「选择文件夹」才执行（只读，取消按跳过处理）" : "",
        code: "",
        ms: 0,
        at: 0
      });
    });
    paintEnv();
    paintCaps();
    paintLog();
    paintSummary();
    renderAll();
    setButtonBusy(true);
    setHint("正在运行…", "");
    if (!host) {
      TESTS.forEach(function (test) {
        setResult(test.id, { id: test.id, status: "fail", actual: "页面没有加载 js/host.js：能力桥完全缺失", code: "ENOHOST", ms: 0, at: Date.now() });
      });
      state.running = false;
      state.finishedAt = now();
      setButtonBusy(false);
      paintSummary();
      renderAll();
      setHint("host.js 没有加载：所有项都记为失败（ENOHOST）", "err");
      return;
    }
    try {
      await host.ready;
    } catch (err) {
      /* ready 自己失败也要把后续项跑成「失败」，而不是整页卡住 */
    }
    paintEnv();
    paintCaps();
    var total = TESTS.filter(function (t) { return !t.manual; }).length;
    var done = 0;
    for (var i = 0; i < TESTS.length; i += 1) {
      var test = TESTS[i];
      if (test.manual) continue;
      done += 1;
      setHint("正在运行 " + done + " / " + total + "：" + test.name, "");
      await runOne(test);
    }
    await cleanupProbe();
    state.running = false;
    state.finishedAt = now();
    setButtonBusy(false);
    paintSummary();
    renderAll();
    var failed = countOf("fail");
    setHint(
      failed ? "有 " + failed + " 项失败：点卡片上的「重跑此项」单独复现，或复制诊断信息给壳侧" : "全部跑完：" + summaryText(),
      failed ? "err" : "ok"
    );
  }

  /* ---------------- 复制诊断信息 ---------------- */

  function buildReport() {
    var lines = [];
    lines.push("墨匣 XNote · 能力自检报告");
    lines.push("时间: " + stampText(state.startedAtMs || Date.now()));
    lines.push("地址: " + global.location.href);
    if (!host) {
      lines.push("宿主: (js/host.js 未加载)");
    } else {
      lines.push("宿主: " + host.describe() + (host.state.mock ? " · 模拟壳" : ""));
      lines.push("壳版本: " + (host.state.shellVersion || "—") + " · 桥版本: " + (host.state.bridgeVersion || "—"));
      lines.push("私有目录: " + ownText());
      lines.push("能力: " + capsSummary());
      lines.push("权限: " + (host.state.granted.length ? host.state.granted.join(", ") : "—"));
    }
    lines.push("页面 build-id: " + buildIdText());
    lines.push("浏览器: " + (global.navigator.userAgent || "—"));
    lines.push("汇总: " + summaryText() + " · 耗时 " + (state.startedAt ? Math.round((state.finishedAt || now()) - state.startedAt) : 0) + " ms");
    lines.push("");
    TESTS.forEach(function (test) {
      var r = resultOf(test.id) || { status: "idle", actual: "", code: "", ms: 0 };
      lines.push("[" + (STATUS_TEXT[r.status] || r.status) + "] " + test.name + (r.ms ? " · " + r.ms + "ms" : "") + (r.code ? " · " + r.code : ""));
      lines.push("    期望: " + test.expect);
      lines.push("    实际: " + (r.actual || "—"));
    });
    lines.push("");
    lines.push("说明: fs.own 探针只写应用私有目录的 " + PROBE_DIR + "/ 并在结束时清理；外部目录只读。");
    return lines.join("\n");
  }

  async function copyReport() {
    var text = buildReport();
    try {
      if (host && typeof host.clipboardWrite === "function") {
        await host.clipboardWrite(text);
      } else if (global.navigator.clipboard && typeof global.navigator.clipboard.writeText === "function") {
        await global.navigator.clipboard.writeText(text);
      } else {
        throw new Error("当前环境没有可用的剪贴板写入能力");
      }
      toast("诊断信息已复制（" + text.split("\n").length + " 行）", "success");
      setHint("诊断信息已复制到剪贴板", "ok");
    } catch (err) {
      showReportFallback(text);
      setHint("自动复制被拒绝，已把报告摊开供手动复制", "warn");
    }
  }

  /** 剪贴板不可用时的兜底：把报告放进一个全选的 textarea，别让用户白跑一趟。 */
  function showReportFallback(text) {
    var overlay = el("div", "hc-fallback");
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("aria-modal", "true");
    overlay.setAttribute("aria-label", "诊断信息（手动复制）");
    var card = el("div", "xui-card hc-fallback-card");
    var title = el("h2", "hc-caps-title", "诊断信息（手动复制）");
    var area = el("textarea", "", "");
    area.value = text;
    area.setAttribute("readonly", "");
    area.spellcheck = false;
    var foot = el("div", "hc-fallback-foot");
    foot.appendChild(el("span", "hc-test-hint", "自动复制不可用时，请手动全选复制。"));
    var selectBtn = el("button", "xui-btn is-sm", "全选");
    selectBtn.type = "button";
    selectBtn.addEventListener("click", function () {
      area.focus();
      area.select();
    });
    var closeBtn = el("button", "xui-btn is-sm is-primary", "关闭");
    closeBtn.type = "button";
    closeBtn.addEventListener("click", function () {
      if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
    });
    foot.appendChild(selectBtn);
    foot.appendChild(closeBtn);
    card.appendChild(title);
    card.appendChild(area);
    card.appendChild(foot);
    overlay.appendChild(card);
    doc.body.appendChild(overlay);
    area.focus();
    area.select();
  }

  /* ---------------- 模拟壳开关 ---------------- */

  function toggleMock() {
    var url;
    try {
      url = new global.URL(global.location.href);
    } catch (err) {
      toast("当前地址不支持切换模拟壳", "error");
      return;
    }
    if (host && host.state.mock) {
      url.searchParams.delete("mock");
      url.searchParams.delete("perms");
    } else {
      url.searchParams.set("mock", "xshell");
      url.searchParams.set("perms", "all");
    }
    global.location.href = url.toString();
  }

  function paintMockButton() {
    var btn = $("btnMock");
    if (!btn) return;
    var mock = !!(host && host.state.mock);
    btn.textContent = mock ? "退出模拟壳（清掉 mock 参数）" : "模拟壳（?mock=xshell&perms=all）";
    btn.title = mock ? "重新载入真实环境（浏览器无壳或真正的 XShell）" : "在地址后加 ?mock=xshell&perms=all 重载：浏览器里跑同一套断言";
  }

  /* ---------------- 启动 ---------------- */

  function bind() {
    var runBtn = $("btnRunAll");
    if (runBtn) runBtn.addEventListener("click", function () { runAll(); });
    var copyBtn = $("btnCopy");
    if (copyBtn) copyBtn.addEventListener("click", function () { copyReport(); });
    var mockBtn = $("btnMock");
    if (mockBtn) mockBtn.addEventListener("click", toggleMock);
  }

  function boot() {
    if (global.XUI && typeof global.XUI.init === "function") {
      try {
        global.XUI.init({
          theme: { mode: "dark", skin: "amber", density: "default", motion: "full" },
          i18n: { defaultLocale: "zh-CN" }
        });
      } catch (err) {
        /* XUI 初始化失败不影响自检本身 */
      }
    }
    bind();
    paintEnv();
    paintCaps();
    paintLog();
    paintSummary();
    renderAll();
    paintMockButton();
    setHint("准备中…", "");
    runAll().catch(function (err) {
      state.running = false;
      setButtonBusy(false);
      setHint("自检执行器异常：" + ((err && err.message) || err), "err");
    });
  }

  if (doc && doc.readyState === "loading") doc.addEventListener("DOMContentLoaded", boot);
  else boot();

  /* 暴露给排障用：控制台里可以 __XNOTE_CHECK__.report() 直接拿纯文本报告 */
  global.__XNOTE_CHECK__ = {
    tests: TESTS,
    state: state,
    report: buildReport,
    run: runAll
  };
})(window);

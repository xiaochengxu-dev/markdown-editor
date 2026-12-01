/* 墨匣 XNote — Service Worker
 *
 * 这是一个没有构建步骤的多页面静态站（index / host-check / offline），
 * 所以缓存策略全部围绕 build-id 设计，不依赖任何构建产物哈希：
 *
 *   导航 HTML          network-first（4s 超时）→ 本页缓存 → index.html → offline.html
 *   css/js/图标/清单    stale-while-revalidate：先给缓存，后台换新，下次打开就是新版
 *   vditor 大资源       katex / mermaid / highlight 首次用到才进运行时缓存（单独缓存名，上限宽松）
 *   /sw.js             不拦截，更新交给浏览器
 *   /build.json        不拦截：发布版本探针必须每次打到网络，否则「有新版本」永远读到旧 build-id
 *
 * 为什么导航选「网络优先」，而音匣 XPlayer（项目里的姊妹应用）是「缓存优先」？
 *   XNote 的 HTML 是版本协商的入口：页面里的 <meta name="build-id"> 要和 /build.json 比对，
 *   如果先给缓存，一次会话里都拿不到新 build-id，「发布了、提示刷新」就会整体迟到。
 *   代价是每次打开要等一次网络往返（本地/内网通常几十毫秒，弱网最多等到 4s 超时再回缓存）。
 *   静态资源不需要这个新鲜度保证（文件名不带哈希、内容随 build-id 一起换），
 *   所以让它们走 stale-while-revalidate：秒开，后台悄悄换新。
 *   反过来，若把 HTML 也做成缓存优先，弱网下「打开」确实更快，
 *   但用户会连续几天看到旧页面，发布流水线的心跳就失灵了——这才是本项目更怕的问题。
 *
 * VERSION 由发布流水线（webhook.xiaozhai.dev）整行替换成 build-id，每次发布都换缓存名，
 * 旧的 activate 时清掉。本地手工改时保持递增即可。**这一行是流水线的替换锚点，不要合并到别的行。**
 * 新 worker 不自动 skipWaiting：等页面 js/pwa.js 发消息后再接管，
 * 避免「旧页面 + 新缓存」错配成白屏。
 */
"use strict";

const VERSION = "v1";

const CACHE_PREFIX = "xnote-";
const SHELL_CACHE = CACHE_PREFIX + "shell-" + VERSION;
const STATIC_CACHE = CACHE_PREFIX + "static-" + VERSION;
const RUNTIME_CACHE = CACHE_PREFIX + "runtime-" + VERSION;

/* 导航的网络等待上限：超过就回缓存。宁可吃一次 4s，也不要让「打开」无限转圈。 */
const NAV_TIMEOUT = 4000;
/* 静态资源上限：本地静态站的 css/js/图标总量远小于这个数，留余量给未来的字体与截图。 */
const STATIC_MAX_ENTRIES = 240;
/* vditor 的 katex(含字体)/mermaid/highlight 体积大、语言与主题子文件多，
 * 但都是「用到才有价值」的，给一个大上限够用即可。 */
const RUNTIME_MAX_ENTRIES = 600;

/** 应用壳：装完即可离线打开（单个失败不影响其余）。 */
const CORE = [
  // 页面骨架：三个入口都必须在，离线切页才不会掉到浏览器错误页
  "./",
  "./index.html",
  "./host-check.html",
  "./offline.html",
  // 清单与图标（manifest 里的每一项都要能离线取到，否则安装流程断在图标上）
  "./manifest.webmanifest",
  "./icons/icon.svg",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/icon-maskable-512.png",
  "./icons/apple-touch-icon.png",
  "./icons/favicon.ico",
  // 应用样式：打印样式也在内，离线时才敢点「打印为 PDF」
  "./css/app.css",
  "./css/editor.css",
  "./css/print.css",
  // XUI（vendored 设计系统，令牌/组件/布局/响应式）
  "./vendor/xui/css/xui.css",
  "./vendor/xui/css/tokens.css",
  "./vendor/xui/css/reset.css",
  "./vendor/xui/css/motion.css",
  "./vendor/xui/css/layout.css",
  "./vendor/xui/css/components.css",
  "./vendor/xui/css/responsive.css",
  "./vendor/xui/js/theme.js",
  "./vendor/xui/js/i18n.js",
  "./vendor/xui/js/icons.js",
  "./vendor/xui/js/components.js",
  "./vendor/xui/js/xui.js",
  // Vditor（vendored 编辑器内核）：首屏不带 katex/mermaid/highlight，按需进运行时缓存
  "./vendor/vditor/dist/index.min.js",
  "./vendor/vditor/dist/index.css",
  "./vendor/vditor/dist/method.min.js",
  "./vendor/vditor/dist/js/lute/lute.min.js",
  "./vendor/vditor/dist/js/i18n/zh_CN.js",
  "./vendor/vditor/dist/js/icons/ant.js",
  // 应用脚本：所有入口页共用的最小集合
  "./js/host.js",
  "./js/shell-mock.js",
  "./js/store.js",
  "./js/editor.js",
  "./js/library.js",
  "./js/app.js",
  "./js/pwa.js",
  "./js/host-check.js"
];

const ASSET_RE = /\.(?:css|js|mjs|json|webmanifest|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|otf)$/i;
/* 只有真正用到某个语法块/图表/高亮语言时才会去拉这些文件 */
const VENDOR_EXTRAS_RE = /\/vendor\/vditor\/dist\/js\/(?:katex|mermaid|highlight)/i;

self.addEventListener("install", (event) => {
  event.waitUntil(precache());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keep = new Set([SHELL_CACHE, STATIC_CACHE, RUNTIME_CACHE]);
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key.startsWith(CACHE_PREFIX) && !keep.has(key))
          .map((key) => caches.delete(key)),
      );
      // 首次安装就接管已打开的标签页，否则要等下一次刷新才受控
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // 更新必须由浏览器自己走，被 SW 拦下来会让「等新版本」永远等不到
  if (url.pathname.endsWith("/sw.js")) return;
  // 发布版本探针：绝不能走 SWR / 缓存优先，否则「新版本通知」永远读到旧 build-id
  if (url.pathname.endsWith("/build.json")) return;

  if (req.mode === "navigate") {
    event.respondWith(navigate(req));
    return;
  }
  if (VENDOR_EXTRAS_RE.test(url.pathname)) {
    event.respondWith(staleWhileRevalidate(req, event, RUNTIME_CACHE, RUNTIME_MAX_ENTRIES));
    return;
  }
  if (ASSET_RE.test(url.pathname)) {
    event.respondWith(staleWhileRevalidate(req, event, STATIC_CACHE, STATIC_MAX_ENTRIES));
  }
});

/* ---------------- 应用壳 ---------------- */

async function precache() {
  const cache = await caches.open(SHELL_CACHE);
  await Promise.all(
    CORE.map(async (url) => {
      try {
        // cache: "reload" 绕过 HTTP 缓存，确保装进去的是这一版真实字节
        const res = await fetch(new Request(url, { cache: "reload" }));
        if (res && res.ok) await cache.put(url, res);
      } catch (err) {
        /* 单个资源失败不阻断全部：宁可少一个图标，也不要整站没有 SW。
         * 真缺了关键文件时，导航兜底会退到 offline.html，用户看到的是「离线」而不是白屏。 */
      }
    }),
  );
}

function fetchWithTimeout(req, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(req, { signal: controller.signal }).finally(() => clearTimeout(timer));
}

/* ---------------- 策略 ---------------- */

/**
 * 导航：网络优先（4s 超时）→ 本页缓存 → index.html → offline.html。
 *
 * 为什么不是缓存优先：见文件头的取舍说明。要点是 HTML 承载 build-id，
 * 它必须是「这一版」的；而静态资源可以慢一拍。
 * 离线时最坏情况是等满 4s 再回缓存，这个代价由 NAV_TIMEOUT 封顶。
 */
async function navigate(req) {
  const cache = await caches.open(SHELL_CACHE);
  const url = new URL(req.url);

  const network = fetchWithTimeout(req, NAV_TIMEOUT)
    .then(async (res) => {
      if (res && res.ok && res.type === "basic") {
        // 用「去查询串」的键存：?new=1 这类入口只是页面参数，不该各存一份 HTML
        await cache.put(url.origin + url.pathname, res.clone());
        // 根路径顺带刷新 ./index.html：离线兜底与首页保持同一份
        if (url.pathname === "/") {
          await cache.put("./index.html", res.clone());
        }
      }
      return res;
    })
    .catch(() => null);

  const fresh = await network;
  if (fresh) return fresh;

  const hit =
    (await cache.match(url.origin + url.pathname)) ||
    (await cache.match(req, { ignoreSearch: true }));
  if (hit) return hit;

  const shell = await cache.match("./index.html");
  if (shell) return shell;

  const offline = await cache.match("./offline.html");
  if (offline) return offline;

  return new Response("离线且没有可用缓存", {
    status: 503,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}

/**
 * 静态资源：stale-while-revalidate（先给缓存，后台换新）。
 *
 * 命中不了本策略的缓存时会回落到壳缓存：安装期预缓存的 css/js 先落在 SHELL_CACHE 里，
 * 而 STATIC_CACHE 要等第一次真实请求才填。不回落到壳缓存的话，
 * 「装完第一次就断网」会出现 index.html 打得开、样式脚本全丢的假离线。
 */
async function staleWhileRevalidate(req, event, cacheName, maxEntries) {
  const cache = await caches.open(cacheName);
  let cached = await cache.match(req, { ignoreSearch: true });
  if (!cached && cacheName !== SHELL_CACHE) {
    cached = await matchIn([SHELL_CACHE], req);
  }

  const network = fetch(req)
    .then(async (res) => {
      if (res && res.ok && res.type === "basic") {
        await cache.put(req, res.clone());
        await prune(cache, maxEntries);
      }
      return res;
    })
    .catch(() => null);

  if (cached) {
    // 命中缓存时，后台更新不能随响应返回而中断，交给 waitUntil 续命
    if (event && typeof event.waitUntil === "function") {
      event.waitUntil(network.then(() => undefined));
    }
    return cached;
  }

  const res = await network;
  if (res) return res;

  return new Response("离线且没有缓存", {
    status: 504,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}

async function matchIn(cacheNames, req) {
  for (const name of cacheNames) {
    const cache = await caches.open(name);
    const hit = await cache.match(req, { ignoreSearch: true });
    if (hit) return hit;
  }
  return null;
}

/** 超出上限就按写入顺序丢最旧的条目；键的顺序即插入顺序，够用且不引入时间戳。 */
async function prune(cache, maxEntries) {
  try {
    const keys = await cache.keys();
    if (keys.length <= maxEntries) return;
    for (const key of keys.slice(0, keys.length - maxEntries)) {
      await cache.delete(key);
    }
  } catch (err) {
    /* 清理失败不影响使用，下一次写入再试 */
  }
}
/* 墨匣 XNote — Service Worker
 *
 * 这是一个没有构建步骤的多页面静态站（index / host-check / offline），
 * 所以缓存策略全部围绕 build-id 设计，不依赖任何构建产物哈希：
 *
 *   导航 HTML          缓存优先 + 后台换新（stale-while-revalidate）
 *                      命中就返回（秒开），同时后台取一份新 HTML 写回缓存；
 *                      没命中（本版本第一次打开 / 新装）才等网络，上限 4s 再退回退链
 *   css/js/图标/清单   缓存优先（cache-first，不回源）：缓存名里已经带了 build-id，
 *                      同一版本内文件不可能变，回源只会浪费带宽与 CacheStorage 写入
 *   vditor 大资源       katex / mermaid / highlight 首次用到才进运行时缓存（单独缓存名，上限宽松）
 *   /sw.js             不拦截，更新交给浏览器
 *   /build.json        不拦截：发布版本探针必须每次打到网络，否则「有新版本」永远读到旧 build-id
 *
 * 为什么导航从「网络优先」改成「缓存优先 + 后台换新」？
 *   网络优先的代价是每一次打开都要先交一次完整往返（本机 ~50ms，4G 200–400ms，弱网最多吃满 4s），
 *   用户看到的是「装了 PWA 还是要等一下」。而「会不会一直看到旧页面」这个问题，
 *   现在由 build-id 探针独立回答：js/pwa.js 每 60s + 窗口聚焦 + 标签页重新可见时取
 *   /build.json（服务端 no-store、本 SW 不拦截）与页面 <meta name="build-id"> 比对，
 *   不一致就提示/倒计时刷新。也就是说：HTML 的「新鲜度」不再由导航策略承担，
 *   导航可以放心先把手上这一版画出来。
 *   唯一的代价是「发布会话里的第一次打开」会先画出上一版 HTML，然后在几十毫秒后
 *   由探针发现新版本、走一次刷新——这条路径本来就是设计里有的（见 js/pwa.js 的
 *   reloadForBuild 与 sessionStorage 防抖）。
 *
 * 为什么静态资源从 SWR 改成纯缓存优先？
 *   SWR 每次请求都会在后台回源，而文件名不带哈希、服务端统一 no-cache，
 *   于是每次导航都会产生约 30 个条件请求，并把最大那几个文件（lute 解码后 3.5MB）
 *   重新写进 CacheStorage —— 而缓存名里已经有 build-id 了，这轮回源在同一个版本内
 *   不可能拿回任何新字节。版本切换由 VERSION 变名 + 旧缓存清理完成，不需要逐文件回源。
 *
 * 本地开发例外（DEV）：
 *   tools/serve.mjs 下 VERSION 恒为占位值、文件却随时在改，纯缓存优先会让「改完刷不出来」。
 *   所以 localhost / 127.0.0.1 / [::1] 仍然走「导航网络优先 + 资源 SWR」——
 *   线上不跑这条分支，本地保持改完就能看到。
 *
 * VERSION 由发布流水线（webhook.xiaochengxu.dev）整行替换成 build-id，每次发布都换缓存名，
 * 旧的 activate 时清掉。本地手工改时保持递增即可。**这一行是流水线的替换锚点，不要合并到别的行。**
 * 新 worker 不自动 skipWaiting：等页面 js/pwa.js 发消息后再接管，
 * 避免「旧页面 + 新缓存」错配成白屏。
 */
"use strict";

const VERSION = "v1";

/* 本地开发分流：serve.mjs 的 VERSION 是占位值，不能吃纯缓存优先。 */
const DEV = /^(?:localhost|127\.0\.0\.1|\[::1\]|::1)$/.test(self.location.hostname);

const CACHE_PREFIX = "xnote-";
const SHELL_CACHE = CACHE_PREFIX + "shell-" + VERSION;
const STATIC_CACHE = CACHE_PREFIX + "static-" + VERSION;
const RUNTIME_CACHE = CACHE_PREFIX + "runtime-" + VERSION;

/* 导航的用户等待上限（本版本首次打开才用得上）：超过就回退缓存，宁可吃一次 4s 也不无限转圈。 */
const NAV_TIMEOUT = 4000;
/* 后台换新的上限：没人在等它，但不能挂死，否则 waitUntil 会拖住 worker 生命周期。 */
const REFRESH_TIMEOUT = 20000;
/* 预缓存并发：40 个文件一次性打满会占满隧道带宽，和页面正在加载的编辑器资源抢通道。 */
const PRECACHE_CONCURRENCY = 4;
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
  "./vendor/vditor/dist/js/lute/lute.min.js",
  "./vendor/vditor/dist/js/i18n/zh_CN.js",
  "./vendor/vditor/dist/js/icons/ant.js",
  // 应用脚本：所有入口页共用的最小集合
  "./js/host.js",
  "./js/shell-mock.js",
  "./js/store.js",
  "./js/remote.js",
  "./js/sync.js",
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
  event.waitUntil(
    (async () => {
      const cache = await precache();
      // CORE 是「源码里的路径」，而发布流水线会把同源样式合并成 bundle/css-assets-<hash>.css
      // （见 AGENTS.md「发布时 CSS 会被合并」）——页面真正请求的是 bundle，不在 CORE 里。
      // 不补这一步：「装完立刻断网 → 再打开」会拿到 504 而不是样式。
      await precachePageAssets(cache);
    })(),
  );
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
    event.respondWith(DEV ? navigateNetworkFirst(req) : navigateCacheFirst(req, event));
    return;
  }
  if (VENDOR_EXTRAS_RE.test(url.pathname)) {
    event.respondWith(serveAsset(req, event, RUNTIME_CACHE, RUNTIME_MAX_ENTRIES));
    return;
  }
  if (ASSET_RE.test(url.pathname)) {
    event.respondWith(serveAsset(req, event, STATIC_CACHE, STATIC_MAX_ENTRIES));
  }
});

/* ---------------- 应用壳 ---------------- */

/**
 * 预缓存：`cache: "no-cache"` 用条件请求，而不是 `reload`。
 *
 * 每次发布都会换 VERSION → 换缓存名 → 全部 40 个文件重装。用 `reload` 会把 899KB
 * （其中 lute 一项 594KB）在每个客户端上重下一遍，即使这些文件一个字节都没变。
 * `no-cache` 会带上 If-None-Match，文件没变时服务端回 304，浏览器从 HTTP 缓存
 * 直接合成 200，走不出隧道流量；真变了才传输。最坏情况退化成 `reload`，不会更差。
 */
async function precache() {
  const cache = await caches.open(SHELL_CACHE);
  const queue = CORE.slice();
  async function worker() {
    while (queue.length) {
      const url = queue.shift();
      try {
        const res = await fetch(new Request(url, { cache: "no-cache" }));
        if (res && res.ok) await cache.put(url, res);
      } catch (err) {
        /* 单个资源失败不阻断全部：宁可少一个图标，也不要整站没有 SW。
         * 真缺了关键文件时，导航兜底会退到 offline.html，用户看到的是「离线」而不是白屏。 */
      }
    }
  }
  await Promise.all(Array.from({ length: PRECACHE_CONCURRENCY }, worker));
  return cache;
}

/**
 * 预缓存「页面里真正引用的同源资源」。
 *
 * 为什么不能只靠 CORE：CORE 写死的是源码路径，而发布流水线在注入前会把 9 个同源样式
 * 合并成 `bundle/css-assets-<hash>.css`（源文件还在，但页面不再引用它们）。
 * 于是「装完立刻断网再打开」时，HTML 从缓存出得来、样式却没人预缓存过 → 一屏无样式的白字。
 *
 * 做法：把已经缓存下来的 HTML 解析一遍，取其中的同源 `<link href>` / `<script src>`，
 * 统一**去掉查询串**再缓存（页面请求带 `?v=<buildId>`，`cache.match(..., { ignoreSearch: true })`
 * 才能命中同一份）。这样不依赖打包器产物名，也不需要在流水线里回写 CORE。
 * 任何一步失败都只跳过，不影响 SW 安装。
 */
async function precachePageAssets(cache) {
  const pages = ["./index.html", "./host-check.html", "./offline.html"];
  const seen = Object.create(null);
  const queue = [];
  for (const page of pages) {
    let html = null;
    try {
      html = await cache.match(page);
    } catch (err) {
      html = null;
    }
    if (!html) continue;
    let text = "";
    try {
      text = await html.text();
    } catch (err) {
      continue;
    }
    const re = /<(?:link|script)\b[^>]*?(?:href|src)\s*=\s*["']([^"']+)["']/gi;
    let m;
    while ((m = re.exec(text))) {
      const raw = String(m[1] || "").trim();
      if (!raw) continue;
      const path = raw.split("#")[0].split("?")[0];
      if (!/\.(?:css|js|mjs|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|otf)$/i.test(path)) continue;
      if (/^(?:data:|blob:|javascript:|about:)/i.test(raw)) continue;
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) || raw.indexOf("//") === 0) continue;
      if (seen[path]) continue;
      seen[path] = true;
      queue.push(path);
    }
  }
  if (!queue.length) return;
  async function worker() {
    while (queue.length) {
      const url = queue.shift();
      try {
        /* 先看壳缓存里有没有（CORE 已经抓过），有就跳过——省一次条件请求 */
        if (await cache.match(url, { ignoreSearch: true })) continue;
        const res = await fetch(new Request(url, { cache: "no-cache" }));
        if (res && res.ok) await cache.put(url, res);
      } catch (err) {
        /* 单个失败不阻断：缺一个资源也比整站没有 SW 好 */
      }
    }
  }
  await Promise.all(Array.from({ length: PRECACHE_CONCURRENCY }, worker));
}

function fetchWithTimeout(req, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(req, { signal: controller.signal }).finally(() => clearTimeout(timer));
}

/* ---------------- 导航策略 ---------------- */

/** 「去查询串」的键：?new=1 这类入口只是页面参数，不该各存一份 HTML。 */
function pageKey(url) {
  return url.origin + url.pathname;
}

/**
 * 线上导航：缓存优先 + 后台换新。
 *
 * 命中缓存立刻返回（首帧不等网络），同时用 waitUntil 在后台取一份新的写回缓存。
 * 后台换新顺手把 build-id 也换进缓存：新版本第一次打开拿到的虽然是旧页面，
 * 但下一次导航（以及 js/pwa.js 触发的刷新）就会落到新 HTML 上。
 */
async function navigateCacheFirst(req, event) {
  const cache = await caches.open(SHELL_CACHE);
  const url = new URL(req.url);
  const key = pageKey(url);
  const cached = (await cache.match(key)) || (await cache.match(req, { ignoreSearch: true }));

  const refresh = refreshShell(cache, req, url, key);

  if (cached) {
    // 后台更新不能随响应返回而中断，交给 waitUntil 续命
    if (event && typeof event.waitUntil === "function") event.waitUntil(refresh);
    return cached;
  }

  // 本版本第一次打开（或全新安装）：这时候必须等网络，用 NAV_TIMEOUT 封顶
  const res = await Promise.race([refresh, delay(NAV_TIMEOUT)]);
  if (res) return res;

  // 超时了也要让后台那份请求写完缓存，下一次导航才不用再等
  if (event && typeof event.waitUntil === "function") {
    event.waitUntil(refresh.then(() => undefined));
  }
  return offlineFallback(cache, req, url);
}

/** 等到超时就返回 null：`Promise.race` 用它给「等网络」封顶。 */
function delay(ms) {
  return new Promise((resolve) => setTimeout(() => resolve(null), ms));
}

/**
 * 本地开发导航：网络优先（4s 超时）→ 本页缓存 → index.html → offline.html。
 * 线上不走这条；留着是为了 `node tools/serve.mjs` 下改完 HTML 刷新就能看到。
 */
async function navigateNetworkFirst(req) {
  const cache = await caches.open(SHELL_CACHE);
  const url = new URL(req.url);
  const res = await refreshShell(cache, req, url, pageKey(url), NAV_TIMEOUT);
  if (res) return res;
  return offlineFallback(cache, req, url);
}

/**
 * 取一份新 HTML 并写回缓存；失败返回 null（调用方决定回退到缓存还是离线页）。
 * 成功时把根路径顺带同步到 ./index.html，离线兜底与首页保持同一份。
 */
async function refreshShell(cache, req, url, key, timeoutMs) {
  try {
    const res = timeoutMs ? await fetchWithTimeout(req, timeoutMs) : await fetchWithTimeout(req, REFRESH_TIMEOUT);
    if (res && res.ok && res.type === "basic") {
      await cache.put(key, res.clone());
      if (url.pathname === "/") await cache.put("./index.html", res.clone());
    }
    return res;
  } catch (err) {
    return null;
  }
}

async function offlineFallback(cache, req, url) {
  const hit =
    (await cache.match(pageKey(url))) ||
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

/* ---------------- 静态资源策略 ---------------- */

/**
 * 线上静态资源：缓存优先，命中就不再回源。
 *
 * 依据是缓存名里的 VERSION = build-id：同一版本内服务端文件不会变，回源只能拿回 304，
 * 却要付出「约 30 个请求 + 把几 MB 解码后内容重写进 CacheStorage」的代价。
 * 版本一变，activate 清掉旧缓存，自然全部重新取。
 *
 * 命中不了本策略的缓存时会回落到壳缓存：安装期预缓存的 css/js 先落在 SHELL_CACHE 里，
 * 而 STATIC_CACHE 要等第一次真实请求才填。不回落到壳缓存的话，
 * 「装完第一次就断网」会出现 index.html 打得开、样式脚本全丢的假离线。
 */
async function serveAsset(req, event, cacheName, maxEntries) {
  return DEV
    ? staleWhileRevalidate(req, event, cacheName, maxEntries)
    : cacheFirst(req, cacheName, maxEntries);
}

async function cacheFirst(req, cacheName, maxEntries) {
  const cache = await caches.open(cacheName);
  const hit = await lookup(cache, cacheName, req);
  if (hit) return hit;

  const res = await fetch(req).catch(() => null);
  if (res && res.ok && res.type === "basic") {
    await cache.put(req, res.clone());
    await prune(cache, maxEntries);
  }
  if (res) return res;

  return new Response("离线且没有缓存", {
    status: 504,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}

/**
 * 本地开发用：stale-while-revalidate（先给缓存，后台换新）。
 * 线上不用它——见文件头「为什么静态资源从 SWR 改成纯缓存优先」。
 */
async function staleWhileRevalidate(req, event, cacheName, maxEntries) {
  const cache = await caches.open(cacheName);
  const cached = await lookup(cache, cacheName, req);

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

/** 先查自己的缓存，再回落到壳缓存（安装期预缓存的 css/js 在那边）。 */
async function lookup(cache, cacheName, req) {
  const hit = await cache.match(req, { ignoreSearch: true });
  if (hit) return hit;
  if (cacheName === SHELL_CACHE) return null;
  return matchIn([SHELL_CACHE], req);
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

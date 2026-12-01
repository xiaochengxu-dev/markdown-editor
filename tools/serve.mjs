#!/usr/bin/env node
/**
 * 墨匣 XNote — 零依赖本地静态服务器。
 *
 * 为什么不是 python -m http.server：它把 .webmanifest 映射错 MIME、也不发 Cache-Control，
 * 于是本地调试 PWA / SW 的行为和线上不一致。这里对齐 mf01 的口径：
 *   - html / js / css / webmanifest / build.json / sw.js 一律 no-cache（发布靠 build-id 换版本）
 *   - 其余静态资源同样 no-cache（本项目文件名不带内容哈希）
 *   - .webmanifest → application/manifest+json，.md → text/markdown
 *
 * 用法：
 *   node tools/serve.mjs            # http://127.0.0.1:8790/
 *   node tools/serve.mjs 8080       # 换端口
 *   node tools/serve.mjs 8790 .     # 换根目录
 */
import { createServer } from "node:http";
import { createReadStream, promises as fs } from "node:fs";
import { extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const ROOT = resolve(process.argv[3] || join(HERE, "..", "web"));
const PORT = Number(process.argv[2] || process.env.PORT || 8790);
const HOST = process.env.HOST || "127.0.0.1";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".map": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
  ".pdf": "application/pdf"
};

function send(res, status, body, headers = {}) {
  res.writeHead(status, {
    "cache-control": "no-cache, no-store, must-revalidate",
    "x-content-type-options": "nosniff",
    ...headers
  });
  res.end(body);
}

/** 把请求路径收敛到 ROOT 内，拒绝 .. 穿越与反斜杠花样。 */
function safePath(urlPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(urlPath.split("?")[0]);
  } catch {
    return null;
  }
  if (decoded.includes("\u0000") || decoded.includes("\\")) return null;
  const rel = normalize(decoded).replace(/^([/\\])+/, "");
  const abs = resolve(ROOT, rel);
  if (abs !== ROOT && !abs.startsWith(ROOT + sep)) return null;
  return abs;
}

async function resolveFile(abs) {
  try {
    const st = await fs.stat(abs);
    if (st.isDirectory()) {
      const index = join(abs, "index.html");
      const ist = await fs.stat(index).catch(() => null);
      return ist && ist.isFile() ? index : null;
    }
    return st.isFile() ? abs : null;
  } catch {
    return null;
  }
}

const server = createServer(async (req, res) => {
  if (req.method !== "GET" && req.method !== "HEAD") {
    send(res, 405, "Method Not Allowed", { "content-type": "text/plain; charset=utf-8", allow: "GET, HEAD" });
    return;
  }

  const abs = safePath(req.url || "/");
  if (!abs) {
    send(res, 400, "Bad Request", { "content-type": "text/plain; charset=utf-8" });
    return;
  }

  const file = await resolveFile(abs);
  if (!file) {
    const notFound = await resolveFile(join(ROOT, "offline.html"));
    if (notFound && !(req.url || "").includes(".")) {
      send(res, 404, await fs.readFile(notFound), { "content-type": MIME[".html"] });
    } else {
      send(res, 404, "404 Not Found", { "content-type": "text/plain; charset=utf-8" });
    }
    console.log("404", req.url);
    return;
  }

  const ext = extname(file).toLowerCase();
  const type = MIME[ext] || "application/octet-stream";
  const stat = await fs.stat(file);
  res.writeHead(200, {
    "content-type": type,
    "content-length": stat.size,
    // 全部 no-cache：本项目文件名不带内容哈希，版本切换靠 build-id 与 SW 的 VERSION，
    // 若让浏览器长缓存，发布后「页面新、资源旧」的组合会直接把编辑器弄坏。
    "cache-control": "no-cache, no-store, must-revalidate",
    "x-content-type-options": "nosniff",
    "service-worker-allowed": "/"
  });

  if (req.method === "HEAD") {
    res.end();
    return;
  }
  createReadStream(file)
    .on("error", () => res.destroy())
    .pipe(res);
});

server.listen(PORT, HOST, () => {
  console.log("墨匣 XNote · 本地服务");
  console.log("  root: " + ROOT);
  console.log("  url:  http://" + HOST + ":" + PORT + "/");
  console.log("  PWA / SW 只在 localhost 或 https 下可用；file:// 打开会走 localStorage 兜底。");
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => server.close(() => process.exit(0)));
}

#!/usr/bin/env node
/**
 * 墨匣 XNote — 零依赖 Mock WebDAV 服务（云同步离线集成测试专用）。
 *
 * 目的：给 web/ 里的 WebDAV 同步客户端一个可重复、可重启、断网也能跑的靶子。
 * 只使用 Node 内置模块，不引第三方依赖；默认内存存储，--dir 时镜像落盘，
 * 用来验证「重启后远端仍在」这类跨进程行为。
 *
 * 用法：
 *   node tools/mock-webdav.mjs
 *   node tools/mock-webdav.mjs 8791 --auth xnote:secret --dir D:\temp\mockdav
 *   node tools/mock-webdav.mjs 8792 --quiet
 *
 * 支持的 DAV 子集：
 *   OPTIONS  /<path>        204 + CORS 预检头
 *   PUT      /<path>        写对象（自动建父目录），201 新建 / 204 覆盖，回 ETag
 *   GET      /<path>        200 + 内容；Content-Type 取存储时的值
 *   HEAD     /<path>        200 + Content-Length / ETag，无 body
 *   DELETE   /<path>        删除文件或整个集合（子项一并删除），204 / 404
 *   PROPFIND /<path>        207 Multi-Status，Depth: 0 自身、Depth: 1 自身 + 直接子项
 *   MKCOL    /<path>/       201 建目录；已存在 405
 *
 * 明确不做（测试里若需要请另写用例，不要指望这个 mock）：
 *   LOCK / UNLOCK（无锁，客户端只能靠 ETag 自觉）
 *   MOVE / COPY / PROPPATCH / REPORT / MKCOL 之外的扩展方法
 *   Depth: infinity 与 Depth: 1 以外的遍历（infinity 按 1 降级处理）
 *   Range 断点续传、If-Match / If-None-Match / If-Modified-Since 条件请求
 *   目录请求不带尾斜杠的 301 重定向（本实现直接按目录处理，href 仍以 / 结尾）
 *   Digest 认证、TLS、多用户、配额、自定义属性、XML 请求体解析（请求体只排空不读）
 *
 * 退出：SIGINT / SIGTERM 打印 [mock-webdav] bye 后退出。
 */

import { createHash, timingSafeEqual } from "node:crypto";
import { promises as fs } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, resolve, sep } from "node:path";

const HOST = "127.0.0.1";
const DEFAULT_PORT = 8791;
const MAX_BODY = 64 * 1024 * 1024;
/** 落盘模式下的元数据文件（记录 Content-Type），不会出现在 PROPFIND 里。 */
const META_FILE = ".mock-webdav-meta.json";
const META_PREFIX = ".mock-webdav-";
const ALLOW_METHODS = "OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, MKCOL";

/** 所有响应都带的头：CORS 全放开（测试页在别的端口）、禁用缓存（避免同步用例读到旧体）。 */
const COMMON_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-expose-headers": "ETag, Content-Length",
  "access-control-allow-methods": ALLOW_METHODS,
  "access-control-allow-headers": "*",
  "access-control-max-age": "600",
  "cache-control": "no-store",
  dav: "1"
};

const EXT_MIME = new Map([
  [".json", "application/json"],
  [".md", "text/markdown"],
  [".markdown", "text/markdown"],
  [".txt", "text/plain"],
  [".html", "text/html"],
  [".css", "text/css"],
  [".js", "text/javascript"],
  [".mjs", "text/javascript"],
  [".svg", "image/svg+xml"],
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".gif", "image/gif"],
  [".pdf", "application/pdf"],
  [".zip", "application/zip"]
]);

const USAGE = "用法：node tools/mock-webdav.mjs [port] [--auth user:pass] [--dir <目录>] [--quiet]";

// ---------------------------------------------------------------------------
// 通用工具
// ---------------------------------------------------------------------------

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function guessMime(name) {
  const dot = name.lastIndexOf(".");
  if (dot < 0) return "application/octet-stream";
  return EXT_MIME.get(name.slice(dot).toLowerCase()) || "application/octet-stream";
}

function normalizeMime(value) {
  if (typeof value !== "string") return "application/octet-stream";
  const trimmed = value.trim();
  return trimmed || "application/octet-stream";
}

/** 把 URL 路径收敛成存储键；任何穿越花样都在这里拒掉（内存模式同样生效）。 */
function parseTarget(rawUrl) {
  const raw = rawUrl || "/";
  const queryAt = raw.indexOf("?");
  const pathname = queryAt === -1 ? raw : raw.slice(0, queryAt);
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    throw new HttpError(400, "bad_path", "路径不是合法的 URI 编码");
  }
  if (!decoded.startsWith("/")) throw new HttpError(400, "bad_path", "路径必须以 / 开头");
  if (decoded.includes("\u0000")) throw new HttpError(400, "bad_path", "路径含 NUL 字符");
  if (decoded.includes("\\")) throw new HttpError(400, "bad_path", "路径含反斜杠");
  const segments = [];
  for (const segment of decoded.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") throw new HttpError(403, "path_traversal", "拒绝 .. 路径段");
    if (segment.toLowerCase().startsWith(META_PREFIX)) {
      throw new HttpError(403, "reserved_name", `保留名称：${segment}`);
    }
    if (/[<>:"|?*\u0000-\u001f]/.test(segment)) {
      throw new HttpError(400, "bad_path", `路径段含非法字符：${segment}`);
    }
    segments.push(segment);
  }
  return {
    key: segments.join("/"),
    segments,
    isDirPath: segments.length > 0 && decoded.endsWith("/")
  };
}

function xmlEscape(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function hrefFor(key, isDir) {
  const encoded = key
    .split("/")
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  const href = `/${encoded}`;
  if (isDir && !href.endsWith("/")) return `${href}/`;
  return href;
}

function parseDepth(value) {
  const normalized = String(value || "").trim().toLowerCase();
  // infinity 明确不支持，按 1 降级：客户端拿到的仍是一份合法响应。
  if (normalized === "1" || normalized === "infinity") return 1;
  return 0;
}

function checkAuth(req, auth) {
  const header = req.headers.authorization || "";
  const match = /^basic\s+([A-Za-z0-9+/=]+)$/i.exec(String(header));
  if (!match) return false;
  let decoded;
  try {
    decoded = Buffer.from(match[1], "base64").toString("utf8");
  } catch {
    return false;
  }
  const left = Buffer.from(decoded, "utf8");
  const right = Buffer.from(`${auth.user}:${auth.pass}`, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

function readBody(req) {
  return new Promise((resolveBody, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new HttpError(413, "payload_too_large", "请求体超过 64MiB 上限"));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolveBody(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

// ---------------------------------------------------------------------------
// 存储：内存 Map 为准；--dir 时把内容镜像到磁盘，重启时再读回来
// ---------------------------------------------------------------------------

class Store {
  constructor(dir) {
    this.root = dir ? resolve(dir) : null;
    /** key -> { isDir, data?, mime?, mtime, etag? }；根目录 key 为空串 */
    this.entries = new Map();
    /** key -> 存储时的 mime，落盘模式会写进 META_FILE，重启后仍能还原 Content-Type */
    this.meta = new Map();
    this.entries.set("", { isDir: true, mtime: Date.now() });
  }

  /** 磁盘绝对路径 + 根目录约束（内存模式不调用）。 */
  absPath(key) {
    const abs = resolve(this.root, key.split("/").join(sep));
    if (abs !== this.root && !abs.startsWith(this.root + sep)) {
      throw new HttpError(403, "path_escape", "路径逃出了存储根目录");
    }
    return abs;
  }

  async init() {
    if (!this.root) return;
    await fs.mkdir(this.root, { recursive: true });
    await this.loadMeta();
    await this.loadDir("");
  }

  async loadMeta() {
    try {
      const raw = await fs.readFile(join(this.root, META_FILE), "utf8");
      const parsed = JSON.parse(raw);
      for (const [key, value] of Object.entries(parsed || {})) {
        if (value && typeof value.mime === "string") this.meta.set(key, value.mime);
      }
    } catch {
      // 首次启动没有元数据（或文件损坏）：全部按扩展名兜底，不阻塞启动。
    }
  }

  async loadDir(rel) {
    let dirents;
    try {
      dirents = await fs.readdir(this.absPath(rel), { withFileTypes: true });
    } catch {
      return;
    }
    dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const dirent of dirents) {
      if (dirent.name.startsWith(META_PREFIX)) continue;
      const key = rel ? `${rel}/${dirent.name}` : dirent.name;
      if (dirent.isDirectory()) {
        const stat = await fs.stat(this.absPath(key)).catch(() => null);
        this.entries.set(key, { isDir: true, mtime: stat ? stat.mtimeMs : Date.now() });
        await this.loadDir(key);
      } else if (dirent.isFile()) {
        try {
          const abs = this.absPath(key);
          const [data, stat] = await Promise.all([fs.readFile(abs), fs.stat(abs)]);
          this.entries.set(key, {
            isDir: false,
            data,
            mime: this.meta.get(key) || guessMime(dirent.name),
            mtime: stat.mtimeMs
          });
        } catch {
          // 加载期被外部删掉/占用：跳过，别让整个服务起不来。
        }
      }
    }
  }

  get(key) {
    return this.entries.get(key);
  }

  etag(key) {
    const entry = this.entries.get(key);
    if (!entry || entry.isDir) return null;
    if (!entry.etag) entry.etag = `"${createHash("md5").update(entry.data).digest("hex")}"`;
    return entry.etag;
  }

  ensureDirAncestors(key) {
    const segments = key.split("/").filter(Boolean);
    let prefix = "";
    for (let i = 0; i < segments.length - 1; i++) {
      prefix = prefix ? `${prefix}/${segments[i]}` : segments[i];
      const entry = this.entries.get(prefix);
      if (entry && !entry.isDir) {
        throw new HttpError(409, "parent_is_file", `父路径 ${prefix} 是文件`);
      }
      if (!entry) this.entries.set(prefix, { isDir: true, mtime: Date.now() });
    }
  }

  async putFile(key, data, mime) {
    const existing = this.entries.get(key);
    if (existing && existing.isDir) {
      throw new HttpError(409, "is_directory", "PUT 目标是目录");
    }
    const existed = Boolean(existing);
    this.ensureDirAncestors(key);
    if (this.root) {
      const abs = this.absPath(key);
      await fs.mkdir(dirname(abs), { recursive: true });
      await fs.writeFile(abs, data);
    }
    this.entries.set(key, { isDir: false, data, mime, mtime: Date.now() });
    this.meta.set(key, mime);
    await this.flushMeta();
    return { existed };
  }

  async makeDir(key) {
    if (this.entries.has(key)) throw new HttpError(405, "already_exists", "目标已存在");
    this.ensureDirAncestors(key);
    if (this.root) await fs.mkdir(this.absPath(key), { recursive: true });
    this.entries.set(key, { isDir: true, mtime: Date.now() });
  }

  async remove(key) {
    const entry = this.entries.get(key);
    if (!entry) return false;
    const prefix = `${key}/`;
    for (const candidate of [...this.entries.keys()]) {
      if (candidate === key || candidate.startsWith(prefix)) {
        this.entries.delete(candidate);
        this.meta.delete(candidate);
      }
    }
    if (this.root) await fs.rm(this.absPath(key), { recursive: true, force: true });
    await this.flushMeta();
    return true;
  }

  /** 直接子项（排序保证 PROPFIND 输出稳定，方便快照断言）。 */
  children(key) {
    const prefix = key ? `${key}/` : "";
    const out = [];
    for (const candidate of this.entries.keys()) {
      if (!candidate || candidate === key || !candidate.startsWith(prefix)) continue;
      if (candidate.slice(prefix.length).includes("/")) continue;
      out.push(candidate);
    }
    return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }

  async flushMeta() {
    if (!this.root) return;
    const payload = {};
    for (const [key, mime] of this.meta) payload[key] = { mime };
    try {
      await fs.writeFile(join(this.root, META_FILE), JSON.stringify(payload), "utf8");
    } catch (err) {
      console.warn(`[mock-webdav] 元数据写入失败：${err.message}`);
    }
  }
}

// ---------------------------------------------------------------------------
// HTTP 响应
// ---------------------------------------------------------------------------

function send(res, status, body, headers = {}, { headOnly = false } = {}) {
  const payload = body == null ? null : Buffer.isBuffer(body) ? body : Buffer.from(String(body), "utf8");
  const out = { ...COMMON_HEADERS, ...headers };
  if (payload) out["content-length"] = String(payload.length);
  res.writeHead(status, out);
  if (!payload || headOnly) {
    res.end();
    return;
  }
  res.end(payload);
}

function sendJson(res, status, object, headers = {}) {
  send(res, status, JSON.stringify(object), {
    "content-type": "application/json; charset=utf-8",
    ...headers
  });
}

function fail(res, status, code, message) {
  sendJson(res, status, { error: message, code });
}

// ---------------------------------------------------------------------------
// 各方法
// ---------------------------------------------------------------------------

async function handlePut(req, res, target, store) {
  if (!target.key || target.isDirPath || (store.get(target.key) && store.get(target.key).isDir)) {
    req.resume();
    throw new HttpError(409, "is_directory", "PUT 目标必须是文件路径");
  }
  const body = await readBody(req);
  const mime = normalizeMime(req.headers["content-type"]);
  const { existed } = await store.putFile(target.key, body, mime);
  send(res, existed ? 204 : 201, null, {
    etag: store.etag(target.key),
    "content-type": mime
  });
}

function handleRead(req, res, target, store, headOnly) {
  const entry = store.get(target.key);
  if (!entry || (!entry.isDir && target.isDirPath)) {
    throw new HttpError(404, "not_found", "对象不存在");
  }
  if (entry.isDir) throw new HttpError(405, "is_directory", "目录没有内容体");
  send(
    res,
    200,
    entry.data,
    {
      "content-type": entry.mime,
      "content-length": String(entry.data.length),
      etag: store.etag(target.key),
      "last-modified": new Date(entry.mtime).toUTCString()
    },
    { headOnly }
  );
}

async function handleDelete(req, res, target, store) {
  if (!target.key) throw new HttpError(405, "root_not_allowed", "根目录不能删除");
  const entry = store.get(target.key);
  if (!entry || (!entry.isDir && target.isDirPath)) {
    throw new HttpError(404, "not_found", "对象不存在");
  }
  await store.remove(target.key);
  send(res, 204, null);
}

function buildMultistatus(items, store) {
  const lines = ['<?xml version="1.0" encoding="utf-8"?>', '<d:multistatus xmlns:d="DAV:">'];
  for (const { key, entry } of items) {
    if (!entry) continue;
    const isDir = Boolean(entry.isDir);
    const name = key ? key.split("/").pop() : "/";
    const length = isDir ? 0 : entry.data.length;
    const lastModified = new Date(entry.mtime || Date.now()).toUTCString();
    lines.push("<d:response>");
    lines.push(`<d:href>${hrefFor(key, isDir)}</d:href>`);
    lines.push("<d:propstat>");
    lines.push("<d:prop>");
    lines.push(`<d:displayname>${xmlEscape(name)}</d:displayname>`);
    lines.push(`<d:getcontentlength>${length}</d:getcontentlength>`);
    lines.push(`<d:getlastmodified>${lastModified}</d:getlastmodified>`);
    if (!isDir) {
      lines.push(`<d:getetag>${store.etag(key)}</d:getetag>`);
      lines.push(`<d:getcontenttype>${xmlEscape(entry.mime)}</d:getcontenttype>`);
    }
    lines.push(`<d:resourcetype>${isDir ? "<d:collection/>" : ""}</d:resourcetype>`);
    lines.push("</d:prop>");
    lines.push("<d:status>HTTP/1.1 200 OK</d:status>");
    lines.push("</d:propstat>");
    lines.push("</d:response>");
  }
  lines.push("</d:multistatus>");
  return `${lines.join("\n")}\n`;
}

function handlePropfind(req, res, target, store) {
  const entry = store.get(target.key);
  if (!entry || (!entry.isDir && target.isDirPath)) {
    throw new HttpError(404, "not_found", "对象不存在");
  }
  const depth = parseDepth(req.headers.depth);
  const items = [{ key: target.key, entry }];
  if (depth > 0 && entry.isDir) {
    for (const childKey of store.children(target.key)) {
      items.push({ key: childKey, entry: store.get(childKey) });
    }
  }
  const xml = buildMultistatus(items, store);
  send(res, 207, xml, { "content-type": 'application/xml; charset="utf-8"' });
}

async function handleMkcol(req, res, target, store) {
  if (!target.key) throw new HttpError(405, "already_exists", "根目录已存在");
  if (store.get(target.key)) throw new HttpError(405, "already_exists", "目标已存在");
  await store.makeDir(target.key);
  send(res, 201, null);
}

async function handle(req, res, ctx) {
  const method = (req.method || "GET").toUpperCase();
  const target = parseTarget(req.url || "/");

  // PUT 需要保留请求体给业务；其余方法一律排空，避免 keep-alive 串包。
  if (method !== "PUT") req.resume();

  if (method === "OPTIONS") {
    // 预检不要求认证：浏览器 preflight 不会带 Authorization。
    send(res, 204, null, {
      "access-control-allow-methods": ALLOW_METHODS,
      "access-control-allow-headers": "*",
      "access-control-max-age": "600",
      allow: ALLOW_METHODS
    });
    return;
  }

  if (ctx.auth && !checkAuth(req, ctx.auth)) {
    sendJson(
      res,
      401,
      { error: "需要 Basic 认证", code: "unauthorized" },
      { "www-authenticate": 'Basic realm="mock"' }
    );
    return;
  }

  switch (method) {
    case "PUT":
      await handlePut(req, res, target, ctx.store);
      return;
    case "GET":
      handleRead(req, res, target, ctx.store, false);
      return;
    case "HEAD":
      handleRead(req, res, target, ctx.store, true);
      return;
    case "DELETE":
      await handleDelete(req, res, target, ctx.store);
      return;
    case "PROPFIND":
      handlePropfind(req, res, target, ctx.store);
      return;
    case "MKCOL":
      await handleMkcol(req, res, target, ctx.store);
      return;
    default:
      throw new HttpError(405, "method_not_allowed", `不支持的方法：${method}`);
  }
}

function onError(res, err) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  if (err instanceof HttpError) {
    fail(res, err.status, err.code, err.message);
    return;
  }
  console.error("[mock-webdav] 未预期错误：", err);
  fail(res, 500, "internal_error", err && err.message ? err.message : "内部错误");
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const options = { port: DEFAULT_PORT, auth: null, dir: null, quiet: false, help: false };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--quiet") {
      options.quiet = true;
    } else if (arg === "--auth") {
      options.auth = argv[++i];
    } else if (arg.startsWith("--auth=")) {
      options.auth = arg.slice("--auth=".length);
    } else if (arg === "--dir") {
      options.dir = argv[++i];
    } else if (arg.startsWith("--dir=")) {
      options.dir = arg.slice("--dir=".length);
    } else if (arg.startsWith("-")) {
      throw new Error(`未知参数：${arg}`);
    } else {
      positional.push(arg);
    }
  }
  if (positional.length > 1) throw new Error(`多余的位置参数：${positional.join(" ")}`);
  if (positional.length === 1) {
    if (!/^\d+$/.test(positional[0])) throw new Error(`端口必须是数字：${positional[0]}`);
    options.port = Number(positional[0]);
  }
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
    throw new Error(`端口超出范围：${options.port}`);
  }
  if (options.auth !== null) {
    if (typeof options.auth !== "string" || !options.auth.includes(":")) {
      throw new Error("--auth 需要 user:pass 形式");
    }
    const colon = options.auth.indexOf(":");
    options.auth = { user: options.auth.slice(0, colon), pass: options.auth.slice(colon + 1) };
  }
  if (options.dir !== null && (typeof options.dir !== "string" || options.dir === "")) {
    throw new Error("--dir 需要目录路径");
  }
  return options;
}

let options;
try {
  options = parseArgs(process.argv.slice(2));
} catch (err) {
  console.error(`[mock-webdav] ${err.message}`);
  console.error(USAGE);
  process.exit(2);
}
if (options.help) {
  console.log(USAGE);
  process.exit(0);
}

const store = new Store(options.dir);
try {
  await store.init();
} catch (err) {
  console.error(`[mock-webdav] 初始化存储失败：${err.message}`);
  process.exit(1);
}

const ctx = { store, auth: options.auth, quiet: options.quiet };
const server = createServer((req, res) => {
  const started = Date.now();
  res.once("finish", () => {
    if (!ctx.quiet) {
      console.log(`[mock-webdav] ${req.method} ${req.url} -> ${res.statusCode} (${Date.now() - started}ms)`);
    }
  });
  handle(req, res, ctx).catch((err) => onError(res, err));
});

try {
  await new Promise((listenResolve, listenReject) => {
    const onListenError = (err) => listenReject(err);
    server.once("error", onListenError);
    server.listen(options.port, HOST, () => {
      server.off("error", onListenError);
      listenResolve();
    });
  });
} catch (err) {
  console.error(`[mock-webdav] 启动失败：${err.message}`);
  process.exit(1);
}

console.log(
  `[mock-webdav] listening http://${HOST}:${options.port}（auth=${ctx.auth ? "on" : "off"}, 存储=${options.dir ? "目录" : "内存"}）`
);

server.on("error", (err) => {
  console.error(`[mock-webdav] 服务错误：${err.message}`);
  process.exit(1);
});

let closing = false;
function shutdown() {
  if (closing) return;
  closing = true;
  console.log("[mock-webdav] bye");
  if (typeof server.closeAllConnections === "function") server.closeAllConnections();
  server.close(() => process.exit(0));
  // 兜底：极端情况下 close 回调等不到（半开连接），1s 后强制退出。
  setTimeout(() => process.exit(0), 1000);
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, shutdown);
}

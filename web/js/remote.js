/* 远端存储适配层（js/remote.js）
 *
 * 这个文件负责什么：
 *   1. 把「把一篇笔记放到远端」抽象成几个动作：put / get / del / test / presign / url，
 *      同时支持两种后端：
 *        - WebDAV：任意兼容的 HTTP 文件端点，用 Basic 头访问；
 *        - 腾讯云 COS：对象存储，v5 签名（签名放 URL query），浏览器里也能直接发；
 *   2. COS v5 签名的完整实现（SHA-1 + HMAC-SHA-1，走 WebCrypto，Node 18+ 同名可用）；
 *   3. 端到端加密的三个小工具（PBKDF2 派生 + AES-GCM 加解密），挂在 XMarkRemote.crypto。
 *
 * 它不负责什么：
 *   - 不碰 DOM、不读 location、不在加载时发任何请求：加载只建对象，
 *     所以 Node 里 require 就能做单元测试；
 *   - 不管同步策略（什么时候推、冲突怎么合）、不管 UI 文案、不管配置怎么存；
 *   - 不引入任何依赖：hash / HMAC 用 WebCrypto，base64 用 btoa / Buffer 兜底。
 *
 * 几条纪律：
 *   - 预期内的失败不 throw，统一返回 {ok:false, code, message}；code 只取 7 个之一：
 *     ECONFIG（配置不全 / 不合法）、ECORS（浏览器跨域被拦）、ESIGN（签名被拒）、
 *     EPERM（403 类权限问题）、ENOTFOUND（404）、ENET（网络 / 离线）、EHTTP（其它状态码）。
 *   - 协议与主机全部来自运行时配置，本文件里不写死任何远端地址。
 *   - 失败文案要可操作：说清「下一步改哪里」，而不是把原始异常丢给用户。
 *   - 经典脚本 IIFE、ES2019、2 空格缩进、UTF-8、LF。
 */
(function (global) {
  "use strict";

  /* ---------------- 常量 ---------------- */

  /** 对外承诺的错误码白名单：调用方只需要认这 7 个。 */
  var CODE_LIST = ["ECONFIG", "ECORS", "ESIGN", "EPERM", "ENOTFOUND", "ENET", "EHTTP"];

  /** 自检探针的固定 key：放在 root / prefix 下，写完读、读完删。 */
  var PROBE_KEY = ".xnote-probe";

  /** 探针正文固定 32 字节（16 字节随机数 → 32 个 ASCII 十六进制字符）。 */
  var PROBE_BYTES = 32;

  /** 加密载荷的格式标记：第一行版本，第二行 IV（base64），第三行密文（base64）。 */
  var ENC_PREFIX = "XNOTE-ENC1";

  var DEFAULT_TYPE = "application/octet-stream";
  var DEFAULT_EXPIRES = 900;
  var MAX_KEY_CHARS = 900;
  var ENC_ITERATIONS = 150000;
  var ENC_SALT_BYTES = 16;
  var ENC_IV_BYTES = 12;

  /** COS 里「签名问题」的错误码；命中这些就把 403 判成 ESIGN，而不是 EPERM。 */
  var SIGN_CODES = [
    "signaturedoesnotmatch",
    "invalidaccesskeyid",
    "invalidsecretid",
    "signatureexpired",
    "requesttimetooskewed",
    "invalidsignature",
    "invalidrequest"
  ];

  /* ---------------- 通用小工具 ---------------- */

  function fail(code, message) {
    return { ok: false, code: code, message: message };
  }

  function trim(text) {
    return String(text == null ? "" : text).replace(/^\s+|\s+$/g, "");
  }

  function errText(err) {
    if (!err) return "未知错误";
    return err.message || String(err);
  }

  /** 带 code 的 Error：加密 / 签名这类「环境不满足」的失败要走 throw。 */
  function configError(message, code) {
    var err = new Error(message);
    err.code = code || "ECONFIG";
    return err;
  }

  function isBrowser() {
    return typeof global.window !== "undefined" && typeof global.document !== "undefined";
  }

  /** 去掉配置里手误带上的协议前缀，只留 host + path。 */
  function stripScheme(value) {
    var text = trim(value);
    var index = text.indexOf("://");
    return index < 0 ? text : text.slice(index + 3);
  }

  /** 目录型字段（root / prefix / domain）统一成「不带首尾斜杠」的形态。 */
  function normalizeDir(value) {
    return trim(value).replace(/^\/+/, "").replace(/\/+$/, "");
  }

  /* ---------------- 编码：UTF-8 / base64 / 十六进制 / 随机数 ---------------- */

  function utf8Bytes(text) {
    var value = String(text == null ? "" : text);
    if (typeof global.TextEncoder === "function") return new global.TextEncoder().encode(value);
    if (typeof global.Buffer === "function" && typeof global.Buffer.from === "function") {
      return new Uint8Array(global.Buffer.from(value, "utf8"));
    }
    /* 兜底：先按 URI 编码拿到转义序列，再逐字节还原（老环境才会走到）。 */
    var escaped = encodeURIComponent(value);
    var bytes = [];
    for (var i = 0; i < escaped.length; i += 1) {
      var ch = escaped.charAt(i);
      if (ch === "%") {
        bytes.push(parseInt(escaped.substr(i + 1, 2), 16));
        i += 2;
      } else {
        bytes.push(escaped.charCodeAt(i));
      }
    }
    return new Uint8Array(bytes);
  }

  function textOf(bytes) {
    var view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (typeof global.TextDecoder === "function") return new global.TextDecoder("utf-8").decode(view);
    if (typeof global.Buffer === "function" && typeof global.Buffer.from === "function") {
      return global.Buffer.from(view).toString("utf8");
    }
    var escaped = "";
    for (var i = 0; i < view.length; i += 1) {
      escaped += "%" + (view[i] < 16 ? "0" : "") + view[i].toString(16);
    }
    return decodeURIComponent(escaped);
  }

  var B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

  /** 手写 base64 兜底：极端环境里既没有 Buffer 也没有 btoa 时不让加密直接崩掉。 */
  function base64HandRolled(bytes) {
    var view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    var out = "";
    for (var i = 0; i < view.length; i += 3) {
      var a = view[i];
      var b = i + 1 < view.length ? view[i + 1] : 0;
      var c = i + 2 < view.length ? view[i + 2] : 0;
      out += B64_ALPHABET.charAt(a >> 2);
      out += B64_ALPHABET.charAt(((a & 3) << 4) | (b >> 4));
      out += i + 1 < view.length ? B64_ALPHABET.charAt(((b & 15) << 2) | (c >> 6)) : "=";
      out += i + 2 < view.length ? B64_ALPHABET.charAt(c & 63) : "=";
    }
    return out;
  }

  function unbase64HandRolled(text) {
    var clean = String(text == null ? "" : text).replace(/[^A-Za-z0-9+/]/g, "");
    var out = [];
    for (var i = 0; i < clean.length; i += 4) {
      var c0 = B64_ALPHABET.indexOf(clean.charAt(i));
      var c1 = B64_ALPHABET.indexOf(clean.charAt(i + 1));
      var c2 = i + 2 < clean.length ? B64_ALPHABET.indexOf(clean.charAt(i + 2)) : -1;
      var c3 = i + 3 < clean.length ? B64_ALPHABET.indexOf(clean.charAt(i + 3)) : -1;
      out.push(((c0 << 2) | (c1 >> 4)) & 255);
      if (c2 >= 0) out.push(((c1 << 4) | (c2 >> 2)) & 255);
      if (c3 >= 0) out.push(((c2 << 6) | c3) & 255);
    }
    return new Uint8Array(out);
  }

  function bytesToBase64(bytes) {
    var view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (typeof global.Buffer === "function" && typeof global.Buffer.from === "function") {
      return global.Buffer.from(view).toString("base64");
    }
    if (typeof global.btoa === "function") {
      var binary = "";
      for (var i = 0; i < view.length; i += 1) binary += String.fromCharCode(view[i]);
      return global.btoa(binary);
    }
    return base64HandRolled(view);
  }

  function base64ToBytes(text) {
    var clean = String(text == null ? "" : text).replace(/\s+/g, "");
    if (!clean) return new Uint8Array(0);
    if (typeof global.Buffer === "function" && typeof global.Buffer.from === "function") {
      return new Uint8Array(global.Buffer.from(clean, "base64"));
    }
    if (typeof global.atob === "function") {
      var binary = global.atob(clean);
      var out = new Uint8Array(binary.length);
      for (var i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
      return out;
    }
    return unbase64HandRolled(clean);
  }

  function hexOf(bytes) {
    var view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    var out = "";
    for (var i = 0; i < view.length; i += 1) out += (view[i] < 16 ? "0" : "") + view[i].toString(16);
    return out;
  }

  function randomBytes(size) {
    var out = new Uint8Array(size);
    var source = global.crypto;
    if (source && typeof source.getRandomValues === "function") {
      source.getRandomValues(out);
      return out;
    }
    var nodeCryptoModule = nodeCrypto();
    if (nodeCryptoModule && typeof nodeCryptoModule.randomBytes === "function") {
      var fromNode = nodeCryptoModule.randomBytes(size);
      for (var i = 0; i < size; i += 1) out[i] = fromNode[i];
      return out;
    }
    /* 极端兜底：只用于自检探针这类一次性内容，绝不用在密钥上（那种情况上面一定有 WebCrypto）。 */
    for (var j = 0; j < size; j += 1) out[j] = Math.floor(Math.random() * 256);
    return out;
  }

  /* ---------------- WebCrypto 取用 ---------------- */

  var cachedCrypto = null;
  var cryptoProbed = false;

  function nodeCrypto() {
    if (typeof require !== "function") return null;
    try {
      return require("node:crypto");
    } catch (err) {
      return null;
    }
  }

  /**
   * 拿一个「有 subtle 的 crypto」：浏览器用 globalThis.crypto；
   * Node 18+ 先看全局同名对象，没有再退回 node:crypto 的 webcrypto。
   */
  function cryptoBox() {
    if (cryptoProbed) return cachedCrypto;
    cryptoProbed = true;
    var candidate = global.crypto;
    if (candidate && candidate.subtle && typeof candidate.subtle.digest === "function") {
      cachedCrypto = candidate;
      return cachedCrypto;
    }
    var nodeCryptoModule = nodeCrypto();
    if (nodeCryptoModule && nodeCryptoModule.webcrypto && nodeCryptoModule.webcrypto.subtle) {
      cachedCrypto = nodeCryptoModule.webcrypto;
    }
    return cachedCrypto;
  }

  function hasSubtle(box) {
    return !!(box && box.subtle && typeof box.subtle.digest === "function" && typeof box.subtle.importKey === "function");
  }

  /** SHA-1 摘要 → 十六进制字符串（签名里的 FormatString 哈希）。 */
  async function sha1Hex(text) {
    var box = cryptoBox();
    if (!hasSubtle(box)) throw configError("当前环境没有 crypto.subtle，无法计算签名（需要安全上下文）");
    var digest = await box.subtle.digest("SHA-1", utf8Bytes(text));
    return hexOf(new Uint8Array(digest));
  }

  /**
   * HMAC-SHA-1 → 十六进制字符串。
   * keyText 是「字符串形式的 key」：COS v5 第一步把 SecretKey 当 key、KeyTime 当消息；
   * 第二步把这一步得到的十六进制字符串本身当 key、StringToSign 当消息。
   */
  async function hmacSha1Hex(keyText, message) {
    var box = cryptoBox();
    if (!hasSubtle(box)) throw configError("当前环境没有 crypto.subtle，无法计算签名（需要安全上下文）");
    var key = await box.subtle.importKey(
      "raw",
      utf8Bytes(keyText),
      { name: "HMAC", hash: { name: "SHA-1" } },
      false,
      ["sign"]
    );
    var signature = await box.subtle.sign("HMAC", key, utf8Bytes(message));
    return hexOf(new Uint8Array(signature));
  }

  /* ---------------- 地址拼接 ---------------- */

  function schemeOf(cfg) {
    var scheme = trim(cfg && cfg.scheme).toLowerCase();
    var index = scheme.indexOf("://");
    if (index >= 0) scheme = scheme.slice(0, index);
    scheme = scheme.replace(/^\/+/, "").replace(/\/+$/, "");
    return scheme || "https";
  }

  /**
   * root / prefix 与 key 的幂等拼接：key 已经带了这一段就不重复拼，
   * 避免调用方同时传 prefix:"xnote" 和 key:"xnote/a.md" 时拼出 xnote/xnote/a.md。
   */
  function joinKey(dir, key) {
    var base = normalizeDir(dir);
    var name = trim(key).replace(/^\/+/, "");
    if (!base) return name;
    if (name === base) return name;
    if (name.indexOf(base + "/") === 0) return name;
    return base + "/" + name;
  }

  /** key 按 / 分段编码：段内转义，斜杠保留成路径分隔符。 */
  function encodePath(key) {
    var parts = String(key == null ? "" : key).split("/");
    var out = [];
    for (var i = 0; i < parts.length; i += 1) out.push(encodeURIComponent(parts[i]));
    return out.join("/");
  }

  function webdavBase(cfg) {
    return stripScheme(cfg && cfg.baseUrl).replace(/^\/+/, "").replace(/\/+$/, "");
  }

  function webdavUrl(cfg, key) {
    var full = joinKey(cfg && cfg.root, key);
    return schemeOf(cfg) + "://" + webdavBase(cfg) + (full ? "/" + encodePath(full) : "");
  }

  function cosHost(cfg) {
    return trim(cfg.bucket).toLowerCase() + ".cos." + trim(cfg.region).toLowerCase() + ".myqcloud.com";
  }

  function cosDomain(cfg) {
    return normalizeDir(stripScheme(cfg && cfg.domain));
  }

  /** WebDAV 的 Basic 头：没有 user / pass 就不带（匿名端点）。 */
  function basicHeader(cfg) {
    var user = trim(cfg && cfg.user);
    var pass = cfg && cfg.pass != null ? String(cfg.pass) : "";
    if (!user && !pass) return "";
    return "Basic " + bytesToBase64(utf8Bytes(user + ":" + pass));
  }

  /* ---------------- 配置校验（纯本地，不发请求） ---------------- */

  function isSafeCosKey(value) {
    return /^[A-Za-z0-9._~\-/+]+$/.test(String(value == null ? "" : value));
  }

  function validateCos(cfg) {
    var bucket = trim(cfg.bucket).toLowerCase();
    var region = trim(cfg.region).toLowerCase();
    var secretId = trim(cfg.secretId);
    var secretKey = trim(cfg.secretKey);
    if (!bucket) return fail("ECONFIG", 'bucket 为空：填含 APPID 的桶名，例如 "notes-1250000000"');
    if (!/^[a-z0-9][a-z0-9-]*-[0-9]+$/.test(bucket)) {
      return fail("ECONFIG", 'bucket 必须形如 "notes-1250000000"（全小写、末尾是 APPID），当前是 "' + trim(cfg.bucket) + '"');
    }
    if (!region) return fail("ECONFIG", 'region 为空：填地域名，例如 "ap-guangzhou"');
    if (region.indexOf("cos.") === 0) return fail("ECONFIG", 'region 不要带 "cos." 前缀，直接写 ap-guangzhou');
    if (!/^[a-z0-9][a-z0-9-]*$/.test(region)) {
      return fail("ECONFIG", 'region 只能是小写字母、数字与连字符，当前是 "' + trim(cfg.region) + '"');
    }
    var prefix = normalizeDir(cfg.prefix);
    if (prefix && !isSafeCosKey(prefix)) {
      return fail("ECONFIG", "prefix 只能包含 ASCII 安全字符（字母 / 数字 / . _ - ~ + /），中文目录名请先换掉");
    }
    if (cfg.shell) {
      if (!trim(cfg.credentialId)) return fail("ECONFIG", "credentialId 为空：壳托管配置缺少 credential id");
      if (!global.XMarkHost || typeof global.XMarkHost.credentialRequest !== "function") {
        return fail("ECONFIG", "当前壳不支持 credential.request（需要 XShell bridge 0.7）");
      }
      if (typeof global.XMarkHost.credentialRequestReady === "function" &&
          !global.XMarkHost.credentialRequestReady()) {
        return fail("ECONFIG", "当前壳没有 net.fetch 权限，无法代发网络请求");
      }
      return { ok: true };
    }
    if (!secretId) return fail("ECONFIG", "secretId 为空：填访问密钥里的 SecretId");
    if (!secretKey) return fail("ECONFIG", "secretKey 为空：填访问密钥里的 SecretKey");
    if (/\s/.test(secretId) || /\s/.test(secretKey)) {
      return fail("ECONFIG", "secretId / secretKey 里不能有空格或换行（从控制台复制时很容易带进来）");
    }
    return { ok: true };
  }

  function validateSync(cfg) {
    if (!cfg || typeof cfg !== "object") return fail("ECONFIG", "远端配置为空：至少要有 kind 与连接信息");
    var kind = trim(cfg.kind).toLowerCase();
    if (kind !== "webdav" && kind !== "cos") {
      return fail("ECONFIG", 'kind 只能是 "webdav" 或 "cos"，当前是 ' + (trim(cfg.kind) ? '"' + trim(cfg.kind) + '"' : "空"));
    }
    var scheme = schemeOf(cfg);
    if (scheme !== "http" && scheme !== "https") {
      return fail("ECONFIG", 'scheme 只能是 http 或 https，当前是 "' + scheme + '"');
    }
    if (kind === "cos") return validateCos(cfg);

    var base = webdavBase(cfg);
    if (!base) return fail("ECONFIG", 'baseUrl 为空：填 host 或 host/path，例如 "dav.example.com/xnote"（不带协议）');
    if (/\s/.test(base)) return fail("ECONFIG", "baseUrl 里不能有空格或换行");
    if (cfg.shell) {
      if (!trim(cfg.credentialId)) return fail("ECONFIG", "credentialId 为空：壳托管配置缺少 credential id");
      if (!global.XMarkHost || typeof global.XMarkHost.credentialRequest !== "function") {
        return fail("ECONFIG", "当前壳不支持 credential.request（需要 XShell bridge 0.7）");
      }
      if (typeof global.XMarkHost.credentialRequestReady === "function" &&
          !global.XMarkHost.credentialRequestReady()) {
        return fail("ECONFIG", "当前壳没有 net.fetch 权限，无法代发网络请求");
      }
      return { ok: true };
    }
    var user = trim(cfg.user);
    var pass = cfg.pass == null ? "" : String(cfg.pass);
    if ((user && !pass) || (!user && pass)) {
      return fail("ECONFIG", "user 与 pass 要成对给：只填一个会拼出错误的 Basic 头（匿名端点两个都不填）");
    }
    return { ok: true };
  }

  function validate(cfg) {
    return Promise.resolve(validateSync(cfg));
  }

  /** key 的本地校验：返回 fail 对象表示不合法，null 表示可以用。 */
  function checkKey(cfg, key) {
    var k = trim(key);
    if (!k) return fail("ECONFIG", "key 不能为空");
    if (k.charAt(0) === "/") return fail("ECONFIG", 'key 不要以 "/" 开头：root / prefix 会自动拼在前面');
    if (k.length > MAX_KEY_CHARS) {
      return fail("ECONFIG", "key 太长（" + k.length + " 字符）：建议拆目录或换短名字（上限 " + MAX_KEY_CHARS + "）");
    }
    var segments = k.split("/");
    for (var i = 0; i < segments.length; i += 1) {
      if (!segments[i]) return fail("ECONFIG", 'key 里不能有连续的 "/"，也不能以 "/" 结尾');
      if (segments[i] === "." || segments[i] === "..") return fail("ECONFIG", 'key 里不能出现 "." 或 ".." 段（避免写到 root 之外）');
    }
    if (cfg && trim(cfg.kind).toLowerCase() === "cos") {
      if (!isSafeCosKey(k)) {
        return fail("ECONFIG", "COS 的 key 只能包含 ASCII 安全字符（字母 / 数字 / . _ - ~ + /）：中文文件名请先换成拼音或哈希再上传");
      }
      return null;
    }
    if (/[\u0000-\u001f\u007f]/.test(k)) return fail("ECONFIG", "key 里不能有控制字符或换行");
    return null;
  }

  /* ---------------- 描述 / 能力探测 ---------------- */

  function describe(cfg) {
    if (!cfg || typeof cfg !== "object") return "（未配置远端）";
    var kind = trim(cfg.kind).toLowerCase();
    if (kind === "cos") {
      var bucket = trim(cfg.bucket);
      var region = trim(cfg.region);
      if (!bucket || !region) return "腾讯云 COS ·（配置不完整）";
      return "腾讯云 COS · " + bucket + " · " + region;
    }
    if (kind === "webdav") {
      var base = stripScheme(cfg.baseUrl);
      var slash = base.indexOf("/");
      var host = slash < 0 ? base : base.slice(0, slash);
      return "WebDAV · " + (host || "（未配置）");
    }
    return "（无法识别的远端类型：kind 只能是 webdav 或 cos）";
  }

  function ready() {
    if (hasSubtle(cryptoBox())) {
      return Promise.resolve({ ok: true, subtle: true, browser: isBrowser() });
    }
    return Promise.resolve(
      fail(
        "ECONFIG",
        "当前环境没有可用的 crypto.subtle：COS 签名与端到端加密都依赖 WebCrypto，请用较新的浏览器并通过 https / 本机回环地址打开，或在 Node 18+ 里运行"
      )
    );
  }

  /* ---------------- COS v5 签名 ---------------- */

  /** COS 的 camSafeUrlEncode：在 encodeURIComponent 之上再编码 ! ' ( ) * 。 */
  function camSafeUrlEncode(value) {
    return encodeURIComponent(String(value == null ? "" : value))
      .replace(/!/g, "%21")
      .replace(/'/g, "%27")
      .replace(/\(/g, "%28")
      .replace(/\)/g, "%29")
      .replace(/\*/g, "%2A");
  }

  function clampExpires(value) {
    var seconds = Math.round(Number(value));
    if (!isFinite(seconds) || seconds <= 0) return DEFAULT_EXPIRES;
    if (seconds < 60) return 60;
    if (seconds > 7 * 24 * 3600) return 7 * 24 * 3600;
    return seconds;
  }

  /**
   * 生成 COS 预签名 URL（签名放 query，不发任何请求）。
   *
   * 严格按 COS v5 的步骤来，任何一处不同都会得到 SignatureDoesNotMatch：
   *   KeyTime      = (now-1);(now-1+expires)
   *   SignKey      = hex(HMAC-SHA1(key=SecretKey, msg=KeyTime))   ← 结果是十六进制「字符串」
   *   FormatString = method(小写) + 换行 + "/" + 原始key + 换行 + urlParamString + 换行 + headerString + 换行
   *   StringToSign = "sha1" + 换行 + KeyTime + 换行 + hex(SHA1(FormatString)) + 换行
   *   q-signature  = hex(HMAC-SHA1(key=SignKey 的 UTF-8 字节, msg=StringToSign))
   *
   * 只签 host；传了 contentType 才追加 content-type。不签 content-length / expect：
   * 浏览器不许页面改这两个头，签进去必然对不上。
   */
  async function cosPresign(cfg, opt) {
    var box = cryptoBox();
    if (!hasSubtle(box)) {
      return fail("ECONFIG", "当前环境没有 crypto.subtle，无法生成 COS 签名（浏览器需要 https 或本机回环地址）");
    }
    var kErr = checkKey(cfg, opt.key);
    if (kErr) return kErr;

    var fullKey = joinKey(cfg.prefix, opt.key);
    var host = cosHost(cfg);
    var method = String(opt.method || "GET").toLowerCase();
    var expires = clampExpires(opt.expires);
    var start = Math.floor(Date.now() / 1000) - 1;
    var keyTime = start + ";" + (start + expires);

    /* 参与签名的头：host 必签，content-type 可选。顺序在下面按「编码后的 key」字典序排。 */
    var pairs = [{ name: "host", value: host }];
    if (opt.contentType) pairs.push({ name: "content-type", value: String(opt.contentType) });
    var signed = pairs.map(function (pair) {
      return { name: camSafeUrlEncode(pair.name.toLowerCase()), value: camSafeUrlEncode(pair.value) };
    });
    signed.sort(function (a, b) {
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    });

    var headerList = signed.map(function (pair) { return pair.name; }).join(";");
    var headerString = signed.map(function (pair) { return pair.name + "=" + pair.value; }).join("&");

    /* 本次不签任何 query 参数（response-* 之类），但 q-url-param-list 必须保留成空值。 */
    var urlParamList = "";
    var urlParamString = "";

    var formatString = method + "\n/" + fullKey + "\n" + urlParamString + "\n" + headerString + "\n";

    var signature;
    var formatHash;
    var stringToSign;
    var signKey;
    try {
      formatHash = await sha1Hex(formatString);
      stringToSign = "sha1\n" + keyTime + "\n" + formatHash + "\n";
      signKey = await hmacSha1Hex(trim(cfg.secretKey), keyTime);
      signature = await hmacSha1Hex(signKey, stringToSign);
    } catch (err) {
      return fail(err && err.code ? err.code : "ECONFIG", errText(err));
    }

    var query = [
      "q-sign-algorithm=sha1",
      "q-ak=" + camSafeUrlEncode(trim(cfg.secretId)),
      "q-sign-time=" + keyTime,
      "q-key-time=" + keyTime,
      "q-header-list=" + headerList,
      "q-url-param-list=" + urlParamList,
      "q-signature=" + signature
    ].join("&");

    var target = schemeOf(cfg) + "://" + host + "/" + encodePath(fullKey) + "?" + query;
    var headers = {};
    if (opt.contentType) headers["Content-Type"] = String(opt.contentType);

    return {
      ok: true,
      url: target,
      headers: headers,
      method: method.toUpperCase(),
      key: fullKey,
      headerList: headerList,
      expires: expires
    };
  }

  /* ---------------- 网络失败 → 错误码 ---------------- */

  function fetchImpl() {
    return typeof global.fetch === "function" ? global.fetch : null;
  }

  function isSignFailure(code) {
    var lower = String(code == null ? "" : code).toLowerCase();
    if (!lower) return false;
    for (var i = 0; i < SIGN_CODES.length; i += 1) {
      if (lower === SIGN_CODES[i] || lower.indexOf(SIGN_CODES[i]) === 0) return true;
    }
    return false;
  }

  function parseServiceCode(body) {
    var text = String(body == null ? "" : body);
    var xml = /<Code>([^<]{1,80})<\/Code>/i.exec(text);
    if (xml) return xml[1];
    var json = /"(?:code|Code)"\s*:\s*"([^"]{1,80})"/.exec(text);
    return json ? json[1] : "";
  }

  /** 摘一小段响应正文用于排障：去掉标签、压掉空白、限长。 */
  function bodyHint(body) {
    var text = String(body == null ? "" : body)
      .replace(/<[^>]*>/g, " ")
      .replace(/\s+/g, " ");
    text = trim(text);
    return text.length > 120 ? text.slice(0, 120) + "…" : text;
  }

  function networkFail(err, kind, action) {
    var detail = errText(err);
    var offline = typeof global.navigator !== "undefined" && global.navigator && global.navigator.onLine === false;
    if (offline) return fail("ENET", "当前离线（" + action + "）：联网后重试；本地编辑不受影响，改动还在草稿里");
    if (!isBrowser()) {
      return fail("ENET", "网络请求失败（" + action + "）：" + detail + "。检查域名解析、端口与端点地址，或目标服务是否可达");
    }
    if (kind === "webdav") {
      return fail(
        "ECORS",
        "浏览器发不出这个请求（" + action + "）：WebDAV 端点通常不返回跨域响应头，浏览器会把它报成网络错误。换用带跨域头的网关，或让服务端补上跨域设置；也可能是网络不通（" + detail + "）"
      );
    }
    return fail(
      "ECORS",
      "浏览器拦了跨域请求（" + action + "）：到 COS 桶的跨域设置里放行本站来源、PUT / GET / DELETE 动作与 Content-Type 头，然后刷新重试；也可能是离线或网络不通（" + detail + "）"
    );
  }

  async function httpFail(res, kind, action) {
    var status = res && typeof res.status === "number" ? res.status : 0;
    var body = "";
    try {
      body = await res.text();
    } catch (err) {
      body = "";
    }
    var serviceCode = parseServiceCode(body);
    var hint = bodyHint(body);

    if (status === 401) {
      return fail("EPERM", "身份没有被接受（401 · " + action + "）：检查 user / pass 是否成对、有没有多复制空格或换行");
    }
    if (status === 403) {
      if (kind === "cos") {
        if (isSignFailure(serviceCode)) {
          return fail(
            "ESIGN",
            "COS 签名被拒（" + (serviceCode || "403") + "）：核对 SecretId / SecretKey 是否成对、region 与 bucket 是否一致、本机时间偏差（COS 允许 15 分钟）；key 的编码方式与签名不一致也会落到这个错误"
          );
        }
        return fail(
          "EPERM",
          "COS 权限不足（" + (serviceCode || "403") + "）：到桶的访问策略里给这个密钥放行 " + action + "（最小权限策略常常只给 PutObject）"
        );
      }
      return fail("EPERM", "WebDAV 拒绝访问（403 · " + action + "）：检查 user / pass 与该目录的写权限；只读端点无法写入");
    }
    if (status === 404) {
      return fail(
        "ENOTFOUND",
        (kind === "cos" ? "COS 里找不到这个对象（404）" : "WebDAV 路径不存在（404）") +
          "：检查 root / prefix / baseUrl 与 key 是否拼错（" + action + "）"
      );
    }
    if (status === 405) {
      return fail("EPERM", "端点不接受 " + action + "（405）：WebDAV 只读挂载，或桶策略不允许这个动作");
    }
    if (status === 409) {
      return fail("EHTTP", "资源冲突（409 · " + action + "）：同名路径被占用，或父目录不存在");
    }
    return fail(
      "EHTTP",
      "请求失败（HTTP " + status + (serviceCode ? " · " + serviceCode : "") + "）：" + action + (hint ? " · 响应片段：" + hint : "")
    );
  }

  function headerOf(res, name) {
    try {
      if (!res || !res.headers || typeof res.headers.get !== "function") return "";
      return res.headers.get(name) || "";
    } catch (err) {
      return "";
    }
  }

  async function responseText(res) {
    if (res && typeof res.arrayBuffer === "function") {
      var buffer = await res.arrayBuffer();
      return textOf(new Uint8Array(buffer));
    }
    return String(await res.text());
  }

  function byteLengthOf(body) {
    if (body == null) return 0;
    if (typeof body === "string") return utf8Bytes(body).length;
    if (typeof body.byteLength === "number") return body.byteLength;
    if (typeof body.size === "number") return body.size;
    if (typeof body.length === "number") return body.length;
    return 0;
  }

  /* ---------------- 零请求的诊断接口 ---------------- */

  /**
   * 只算不发：给出「将要请求的 URL 与头」。给测试与排障用，
   * 也方便把 URL 贴给用户对着看是 host / key 拼错了，还是签名过期了。
   */
  async function presign(cfg, opts) {
    var v = validateSync(cfg);
    if (!v.ok) return v;
    if (cfg.shell) {
      return fail("ECONFIG", "壳托管密钥由 credential.request 代发，无法在页面本地预签名");
    }
    var o = opts || {};
    var method = trim(o.method || "GET").toUpperCase();
    if (!method) method = "GET";
    if (!/^[A-Z]+$/.test(method)) return fail("ECONFIG", "method 只写 GET / PUT / DELETE 这样的动作名");
    var kErr = checkKey(cfg, o.key);
    if (kErr) return kErr;
    var contentType = trim(o.contentType);

    if (trim(cfg.kind).toLowerCase() === "webdav") {
      var headers = {};
      var basic = basicHeader(cfg);
      if (basic) headers["Authorization"] = basic;
      if (contentType) headers["Content-Type"] = contentType;
      return { ok: true, url: webdavUrl(cfg, o.key), headers: headers, method: method };
    }
    return cosPresign(cfg, { method: method, key: o.key, contentType: contentType, expires: o.expires });
  }

  /**
   * 公开访问 URL（图片直接塞 src 用）。同步返回字符串：配置不合法时返回空串。
   * 这些桶通常是「公有读」，所以这里不带任何签名。
   */
  function urlFor(cfg, key) {
    var v = validateSync(cfg);
    if (!v.ok) return "";
    if (checkKey(cfg, key)) return "";
    if (trim(cfg.kind).toLowerCase() === "webdav") return webdavUrl(cfg, key);
    var host = cosDomain(cfg) || cosHost(cfg);
    return schemeOf(cfg) + "://" + host + "/" + encodePath(joinKey(cfg.prefix, key));
  }

  /* ---------------- 壳托管密钥：credential.request ---------------- */

  function shellUrl(cfg, key) {
    if (trim(cfg.kind).toLowerCase() === "webdav") return webdavUrl(cfg, key);
    var host = cosHost(cfg);
    return schemeOf(cfg) + "://" + host + "/" + encodePath(joinKey(cfg.prefix, key));
  }

  function shellHeader(headers, name) {
    if (!headers) return "";
    var want = String(name).toLowerCase();
    var keys = Object.keys(headers);
    for (var i = 0; i < keys.length; i += 1) {
      if (keys[i].toLowerCase() === want) return String(headers[keys[i]] == null ? "" : headers[keys[i]]);
    }
    return "";
  }

  function shellAuth(cfg) {
    if (trim(cfg.kind).toLowerCase() === "webdav") {
      var user = trim(cfg.user);
      return user
        ? { type: "basic", user: user, password_field: "pass" }
        : { type: "none" };
    }
    return {
      type: "cos-s3",
      access_key_field: "secretId",
      secret_key_field: "secretKey",
      region: trim(cfg.region)
    };
  }

  async function shellBodyPayload(body) {
    if (body == null) return { body: "", bodyEncoding: "utf8" };
    if (typeof body === "string") return { body: body, bodyEncoding: "utf8" };
    if (typeof body.arrayBuffer === "function") {
      var ab = await body.arrayBuffer();
      return { body: bytesToBase64(new Uint8Array(ab)), bodyEncoding: "base64" };
    }
    if (typeof Uint8Array !== "undefined" && body instanceof Uint8Array) {
      return { body: bytesToBase64(body), bodyEncoding: "base64" };
    }
    if (body && typeof body.byteLength === "number") {
      try {
        return { body: bytesToBase64(new Uint8Array(body.buffer, body.byteOffset || 0, body.byteLength)), bodyEncoding: "base64" };
      } catch (err) {
        return { body: String(body), bodyEncoding: "utf8" };
      }
    }
    return { body: String(body), bodyEncoding: "utf8" };
  }

  function shellError(err, action) {
    var code = err && err.code ? String(err.code) : "EIO";
    var msg = err && err.message ? String(err.message) : String(err || code);
    if (code === "EPERM") return fail("EPERM", msg);
    if (code === "EINVAL" || code === "EUNSUPPORTED") return fail("ECONFIG", msg);
    if (code === "ETOOLARGE") return fail("EHTTP", msg);
    return fail("ENET", "壳内请求失败（" + action + "）：" + msg);
  }

  async function shellRequest(cfg, method, key, body, type) {
    var host = global.XMarkHost;
    if (!host || typeof host.credentialRequest !== "function") {
      return fail("ECONFIG", "当前壳不支持 credential.request（需要 XShell bridge 0.7）");
    }
    var kind = trim(cfg.kind).toLowerCase();
    var url = shellUrl(cfg, key);
    var headers = {};
    if (method === "PUT" && trim(type)) headers["Content-Type"] = trim(type);
    var auth = shellAuth(cfg);
    var action = method;

    try {
      var u = new URL(url);
      var scheme = u.protocol.replace(/:$/, "");
      var port = u.port ? Number(u.port) : (scheme === "http" ? 80 : 443);
      await host.ensureNetHost(u.hostname, port, scheme);
    } catch (err) {
      return shellError(err, action);
    }

    var payload = method === "PUT" ? await shellBodyPayload(body) : { body: "", bodyEncoding: "utf8" };
    var args = {
      id: cfg.credentialId,
      method: method,
      url: url,
      headers: headers,
      auth: auth
    };
    if (method === "PUT") {
      args.body = payload.body;
      args.bodyEncoding = payload.bodyEncoding;
    }

    var out;
    try {
      out = await host.credentialRequest(args);
    } catch (err) {
      return shellError(err, action);
    }
    var text = textOf(out && out.body ? base64ToBytes(out.body) : new Uint8Array(0));
    var fake = {
      status: out && typeof out.status === "number" ? out.status : 0,
      ok: !!(out && out.status >= 200 && out.status < 300),
      headers: {
        get: function (name) { return shellHeader(out && out.headers, name); }
      },
      text: function () { return Promise.resolve(text); }
    };
    if (method === "DELETE" && fake.status === 404) return { ok: true, missing: true };
    if (!fake.ok) return httpFail(fake, kind, action);
    if (method === "GET") return { ok: true, text: text, etag: fake.headers.get("etag") };
    if (method === "PUT") {
      return {
        ok: true,
        bytes: byteLengthOf(body),
        etag: fake.headers.get("etag"),
        url: String(url).split("?")[0]
      };
    }
    return { ok: true };
  }

  /* ---------------- 三个动作：PUT / GET / DELETE ---------------- */

  async function put(cfg, key, body, type) {
    var v = validateSync(cfg);
    if (!v.ok) return v;
    var kErr = checkKey(cfg, key);
    if (kErr) return kErr;
    if (cfg.shell) return shellRequest(cfg, "PUT", key, body, type);
    var fetchFn = fetchImpl();
    if (!fetchFn) return fail("ECONFIG", "当前环境没有 fetch，发不出请求（Node 需要 18+，浏览器需要较新版本）");

    var contentType = trim(type) || DEFAULT_TYPE;
    var bytes = byteLengthOf(body);
    var signed = await presign(cfg, { method: "PUT", key: key, contentType: contentType });
    if (!signed.ok) return signed;

    var res;
    try {
      res = await fetchFn(signed.url, { method: "PUT", headers: signed.headers, body: body == null ? "" : body });
    } catch (err) {
      return networkFail(err, trim(cfg.kind).toLowerCase(), "PUT");
    }
    if (!res || !res.ok) return httpFail(res, trim(cfg.kind).toLowerCase(), "PUT");
    return {
      ok: true,
      bytes: bytes,
      etag: headerOf(res, "etag"),
      url: String(signed.url).split("?")[0]
    };
  }

  async function get(cfg, key) {
    var v = validateSync(cfg);
    if (!v.ok) return v;
    var kErr = checkKey(cfg, key);
    if (kErr) return kErr;
    if (cfg.shell) return shellRequest(cfg, "GET", key);
    var fetchFn = fetchImpl();
    if (!fetchFn) return fail("ECONFIG", "当前环境没有 fetch，发不出请求（Node 需要 18+，浏览器需要较新版本）");

    var signed = await presign(cfg, { method: "GET", key: key });
    if (!signed.ok) return signed;

    var res;
    try {
      res = await fetchFn(signed.url, { method: "GET", headers: signed.headers });
    } catch (err) {
      return networkFail(err, trim(cfg.kind).toLowerCase(), "GET");
    }
    if (!res || !res.ok) return httpFail(res, trim(cfg.kind).toLowerCase(), "GET");

    var text;
    try {
      text = await responseText(res);
    } catch (err) {
      return fail("ENET", "响应体读取失败（GET）：" + errText(err));
    }
    return { ok: true, text: text, etag: headerOf(res, "etag") };
  }

  async function del(cfg, key) {
    var v = validateSync(cfg);
    if (!v.ok) return v;
    var kErr = checkKey(cfg, key);
    if (kErr) return kErr;
    if (cfg.shell) return shellRequest(cfg, "DELETE", key);
    var fetchFn = fetchImpl();
    if (!fetchFn) return fail("ECONFIG", "当前环境没有 fetch，发不出请求（Node 需要 18+，浏览器需要较新版本）");

    var signed = await presign(cfg, { method: "DELETE", key: key });
    if (!signed.ok) return signed;

    var res;
    try {
      res = await fetchFn(signed.url, { method: "DELETE", headers: signed.headers });
    } catch (err) {
      return networkFail(err, trim(cfg.kind).toLowerCase(), "DELETE");
    }
    if (res && res.status === 404) return { ok: true, missing: true };
    if (!res || !res.ok) return httpFail(res, trim(cfg.kind).toLowerCase(), "DELETE");
    return { ok: true };
  }

  /* ---------------- 连接自检：写 → 读 → 删 ---------------- */

  /** 读 / 删被拒（最小权限策略只给 PutObject）时，结论仍然是「上传可用」。 */
  function partialResult(cfg) {
    return {
      ok: true,
      partial: true,
      bytes: PROBE_BYTES,
      message: "上传可用；回读/删除被拒绝（可能是权限最小化策略，属于预期）",
      key: joinKey(cfg.kind === "cos" ? cfg.prefix : cfg.root, PROBE_KEY)
    };
  }

  async function runTest(cfg) {
    var v = validateSync(cfg);
    if (!v.ok) return v;
    var kind = trim(cfg.kind).toLowerCase();

    /* 16 字节随机数 → 32 个十六进制字符，正好 32 字节 ASCII，写入与读回都好比对。 */
    var content = hexOf(randomBytes(PROBE_BYTES / 2));

    var putRes = await put(cfg, PROBE_KEY, content, "text/plain");
    if (!putRes.ok) {
      var writeMessage = "探针写入失败 — " + putRes.message;
      if (kind === "webdav" && putRes.code === "EPERM") {
        writeMessage += "（test() 要求 PUT + GET + DELETE 都被放行：只读端点只能当只读源用）";
      }
      return { ok: false, code: putRes.code, message: writeMessage, step: "put" };
    }

    var getRes = await get(cfg, PROBE_KEY);
    if (!getRes.ok) {
      if (getRes.code === "EPERM" || getRes.code === "ESIGN") {
        /* 上传已经证明可用；删除大概率也会被拒，试一次只为尽力清理。 */
        await del(cfg, PROBE_KEY);
        return partialResult(cfg);
      }
      return { ok: false, code: getRes.code, message: "上传可用，但回读失败 — " + getRes.message, step: "get" };
    }
    if (getRes.text !== content) {
      var got = String(getRes.text == null ? "" : getRes.text).length;
      return {
        ok: false,
        code: "EHTTP",
        message:
          "探针读回不一致：写入 " + PROBE_BYTES + " 字节，读回 " + got + " 字节（服务端改写了内容，或中间有缓存 / 转换层）",
        step: "get"
      };
    }

    var delRes = await del(cfg, PROBE_KEY);
    if (!delRes.ok) {
      if (delRes.code === "EPERM" || delRes.code === "ESIGN") return partialResult(cfg);
      return {
        ok: false,
        code: delRes.code,
        message:
          "上传与回读可用，但删除探针失败 — " + delRes.message + "（可以手动删掉 " + partialResult(cfg).key + "）",
        step: "del"
      };
    }

    return { ok: true, bytes: PROBE_BYTES, message: "写入 / 回读 / 删除全部可用（探针已清理）" };
  }

  /* ---------------- 端到端加密辅助 ---------------- */

  /** 16 字节随机盐 → base64。同步返回，await 也兼容。 */
  function newSalt() {
    return bytesToBase64(randomBytes(ENC_SALT_BYTES));
  }

  /** PBKDF2-SHA256 迭代 150000 次 → 256 位 AES-GCM 密钥；失败时 throw 一个带 code 的 Error。 */
  async function deriveKey(passphrase, saltB64) {
    var box = cryptoBox();
    if (!hasSubtle(box)) throw configError("当前环境没有 crypto.subtle，无法派生密钥（需要安全上下文）");
    var phrase = String(passphrase == null ? "" : passphrase);
    if (!phrase) throw configError("口令不能为空：空口令等于没加密");
    var salt = base64ToBytes(saltB64);
    if (!salt.length) throw configError("salt 为空：先用 crypto.newSalt() 生成 16 字节盐（它返回 base64）");
    var material = await box.subtle.importKey("raw", utf8Bytes(phrase), "PBKDF2", false, ["deriveKey"]);
    return box.subtle.deriveKey(
      { name: "PBKDF2", salt: salt, iterations: ENC_ITERATIONS, hash: "SHA-256" },
      material,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    );
  }

  /** 壳托管口令时的“密钥”引用：不包含口令，只记录 credential id 与盐。 */
  function deriveShellKey(credentialId, saltB64) {
    return {
      shell: true,
      credentialId: String(credentialId || "xnote-enc"),
      salt: String(saltB64 || "")
    };
  }

  async function encrypt(key, text) {
    if (!key) return { error: "ENOKEY", message: "没有密钥：先用 deriveKey() 派生一个再加密" };
    if (key.shell) {
      var host = global.XMarkHost;
      if (!host || typeof host.credentialEncrypt !== "function") {
        throw configError("当前壳不支持密钥加密（需要 XShell bridge 0.7）");
      }
      return host.credentialEncrypt(key.credentialId, "passphrase", key.salt, String(text == null ? "" : text));
    }
    var box = cryptoBox();
    if (!hasSubtle(box)) throw configError("当前环境没有 crypto.subtle，无法加密（需要安全上下文）");
    var iv = randomBytes(ENC_IV_BYTES);
    var cipher = await box.subtle.encrypt({ name: "AES-GCM", iv: iv }, key, utf8Bytes(String(text == null ? "" : text)));
    return ENC_PREFIX + "\n" + bytesToBase64(iv) + "\n" + bytesToBase64(new Uint8Array(cipher));
  }

  async function decrypt(key, payload) {
    if (!isEncrypted(payload)) return payload;
    if (!key) return { error: "ENOKEY", message: "没有密钥：先用 deriveKey() 派生一个再解密" };
    if (key.shell) {
      var host = global.XMarkHost;
      if (!host || typeof host.credentialDecrypt !== "function") {
        throw configError("当前壳不支持密钥解密（需要 XShell bridge 0.7）");
      }
      try {
        return await host.credentialDecrypt(key.credentialId, "passphrase", key.salt, String(payload));
      } catch (err) {
        return { error: "EDECRYPT", message: "解密失败：密钥不匹配或密文损坏" };
      }
    }
    var parts = String(payload).split("\n");
    if (parts.length < 3) return payload;
    var iv;
    var cipher;
    try {
      iv = base64ToBytes(parts[1]);
      cipher = base64ToBytes(parts[2]);
    } catch (err) {
      /* 起始标记对上了但正文坏了：当成普通文本原样交还，别把用户的笔记吃成错误。 */
      return payload;
    }
    if (!iv.length || !cipher.length) return payload;
    var box = cryptoBox();
    if (!hasSubtle(box)) throw configError("当前环境没有 crypto.subtle，无法解密（需要安全上下文）");
    var plain;
    try {
      plain = await box.subtle.decrypt({ name: "AES-GCM", iv: iv }, key, cipher);
    } catch (err) {
      return { error: "EDECRYPT", message: "解密失败：密钥不匹配或密文损坏" };
    }
    return textOf(new Uint8Array(plain));
  }

  function isEncrypted(text) {
    return typeof text === "string" && text.indexOf(ENC_PREFIX + "\n") === 0;
  }

  /* ---------------- 导出 ---------------- */

  var cryptoApi = {
    newSalt: newSalt,
    deriveKey: deriveKey,
    deriveShellKey: deriveShellKey,
    encrypt: encrypt,
    decrypt: decrypt,
    isEncrypted: isEncrypted
  };

  var api = {
    version: "1",
    codes: CODE_LIST.slice(),
    ready: ready,
    validate: validate,
    describe: describe,
    test: runTest,
    put: put,
    get: get,
    del: del,
    url: urlFor,
    presign: presign,
    crypto: cryptoApi
  };

  global.XMarkRemote = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);

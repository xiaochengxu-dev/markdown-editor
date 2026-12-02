#!/usr/bin/env node
/**
 * tools/cos-probe.mjs — 真实 COS 连通性探针（只打印状态码，绝不打印密钥）
 *
 * 为什么需要它：remote.js 的 v5 签名是纯 JS 手写的，单测只能证明「形状对」，
 * 只有打到真实 COS 才能证明「服务端认这个签名」。而密钥不能进日志、不能进对话，
 * 所以这里约定了一条纪律：**输出只允许出现状态码 / 错误码 / 字节数**。
 *
 * 用法（推荐：由系统既有的凭据工具注入环境变量，进程内不留明文）：
 *
 *   # 凭据存在 Windows 凭据管理器（不落明文），由 cos-cred.ps1 注入子进程
 *   .\cos-cred.ps1 run -Cmd "node tools/cos-probe.mjs"
 *
 *   # 或者你自己导环境变量（不要把值写进命令行历史）
 *   $env:COS_SECRET_ID=...; $env:COS_SECRET_KEY=...; $env:COS_REGION=ap-guangzhou; $env:COS_BUCKET=xxx-1250000000
 *   node tools/cos-probe.mjs
 *
 * 退出码：0 全通 / 2 环境变量不全 / 3 配置不合法 / 4 写入失败 / 5 回读失败
 *
 * 纪律（改这个文件时请守住）：
 *   · 不打印 SecretId / SecretKey / 签名串 / Authorization，连长度都只在被明确要求时才打印；
 *   · 失败只打印 code 与服务端返回的 <Code>（例如 SignatureDoesNotMatch），便于对照官方错误码表；
 *   · 探针对象写在 <prefix>/.xnote-e2e-<ts>.txt，用完立刻删；删不掉也只在最后一行提示。
 */
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const remote = require("../web/js/remote.js");

const id = process.env.COS_SECRET_ID || "";
const key = process.env.COS_SECRET_KEY || "";
const region = process.env.COS_REGION || "";
const bucket = process.env.COS_BUCKET || "";
const prefix = process.env.COS_PREFIX || "xnote-probe";

if (!id || !key || !region || !bucket) {
  console.log("[cos-probe] 缺少环境变量：COS_SECRET_ID / COS_SECRET_KEY / COS_REGION / COS_BUCKET");
  console.log("[cos-probe] 推荐用系统凭据工具注入（见本文件头注释），不要把密钥写在命令行里");
  process.exit(2);
}

const cfg = { kind: "cos", scheme: "https", bucket, region, prefix, secretId: id, secretKey: key };
const probeKey = ".xnote-e2e-" + Date.now() + ".txt";
const body = "xnote cos probe " + Date.now();

function short(res) {
  return res.ok ? "ok" : "FAIL code=" + (res.code || "?") + " msg=" + String(res.message || "").slice(0, 160);
}

async function main() {
  const v = await remote.validate(cfg);
  console.log("[cos-probe] validate:", v.ok ? "ok" : short(v));
  if (!v.ok) process.exit(3);

  const put = await remote.put(cfg, probeKey, body, "text/plain");
  console.log("[cos-probe] PUT:", short(put) + (put.ok ? " bytes=" + put.bytes + " etagLen=" + String(put.etag || "").length : ""));
  if (!put.ok) process.exit(4);

  // 只打印主机名：不打印完整 URL（虽然公开 URL 不含签名，但没有必要铺开）
  console.log("[cos-probe] public host:", String(remote.url(cfg, probeKey)).replace(/^(https?:\/\/[^/]+).*$/, "$1"));

  const got = await remote.get(cfg, probeKey);
  console.log("[cos-probe] GET:", short(got) + (got.ok ? " len=" + String(got.text || "").length : ""));
  if (got.ok && got.text !== body) console.log("[cos-probe] 警告：回读内容与写入不一致（服务端改写了内容）");

  const del = await remote.del(cfg, probeKey);
  console.log("[cos-probe] DELETE:", short(del) + (del.ok ? "（探针已清理）" : "（请手动删除 " + prefix + "/" + probeKey + "）"));

  process.exit(got.ok && del.ok ? 0 : 5);
}

main().catch((err) => {
  console.log("[cos-probe] crashed:", String((err && err.message) || err).slice(0, 200));
  process.exit(9);
});

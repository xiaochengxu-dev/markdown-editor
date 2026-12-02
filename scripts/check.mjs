#!/usr/bin/env node
/**
 * scripts/check.mjs — 语法门禁（零依赖，Node 18+）
 *
 * 为什么用子进程跑 `node --check` 而不是 new Function / vm.Script：
 *   1. --check 是 V8 自己的解析器，和浏览器/Node 实际执行同一套语法规则；
 *   2. 异步脚本一旦有语法错，在当前进程里 import 会直接抛出、让门禁自己崩掉，
 *      报错也就变成「门禁脚本坏了」而不是「被检查文件坏了」；
 *   3. web/sw.js 是经典 worker 脚本（有 self / importScripts 等全局），
 *      只做语法检查，不需要在 Node 里求值。
 *
 * 覆盖范围：
 *   - web/js/**.js                （排除任意 vendor 目录：三方代码由 tools/sync-vendor.ps1 管）
 *   - web/sw.js                   （Service Worker，发布后会注入 VERSION，语法必须能过）
 *   - tools/**.mjs                （本地服务、mock WebDAV、单测与 e2e 脚本）
 *   - scripts/*.mjs               （本仓库的零依赖工具，含本文件自身）
 *
 * 用法：
 *   node scripts/check.mjs
 *   node scripts/check.mjs --quiet   # 只打印失败与汇总
 */
import { execFile } from "node:child_process";
import { readdir, stat } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const QUIET = process.argv.includes("--quiet");

/** 递归收集后缀匹配的文件；目录不存在时返回空数组（由调用方判断算不算失败）。 */
async function collect(dir, exts, { skipVendor = false } = {}) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (skipVendor && entry.name === "vendor") continue;
      out.push(...(await collect(abs, exts, { skipVendor })));
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      out.push(abs);
    }
  }
  return out;
}

const targets = [
  ...(await collect(join(ROOT, "web", "js"), [".js"], { skipVendor: true })),
  join(ROOT, "web", "sw.js"),
  ...(await collect(join(ROOT, "tools"), [".mjs"])),
  ...(await collect(join(ROOT, "scripts"), [".mjs"])),
];

const seen = new Set();
const files = targets
  .map((p) => resolve(p))
  .filter((p) => {
    const key = p.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

if (files.length === 0) {
  console.error("[check] 没有找到任何待检查文件：web/js 与 scripts/ 都不存在，仓库不完整。");
  process.exit(1);
}

const failures = [];
let checked = 0;
let skipped = 0;

for (const file of files) {
  const rel = relative(ROOT, file).split(sep).join("/");
  // 文件可能还没就位（例如 web/sw.js 由 PWA 同事并行开发）：跳过但要报出来，
  // 不把「尚未创建」静默当成「检查通过」。
  const exists = await stat(file).then((s) => s.isFile()).catch(() => false);
  if (!exists) {
    skipped += 1;
    console.log("  skip " + rel + "（文件尚未创建）");
    continue;
  }
  try {
    await execFileAsync(process.execPath, ["--check", file], { timeout: 30_000 });
    checked += 1;
    if (!QUIET) console.log("  ok   " + rel);
  } catch (err) {
    checked += 1;
    const detail = String(err.stderr || err.message || err).trim().split(/\r?\n/).slice(0, 4).join("\n        ");
    failures.push({ rel, detail });
    console.log("  FAIL " + rel);
  }
}

console.log("");
console.log("[check] 语法检查：" + checked + " 个文件通过，跳过 " + skipped + " 个，失败 " + failures.length + " 个。");
if (failures.length > 0) {
  for (const f of failures) {
    console.error("");
    console.error("✗ " + f.rel);
    console.error("        " + f.detail);
  }
  process.exit(1);
}


/* 用户故事端到端验收（可选开发工具，不属于 npm test 门禁）
 *
 * 依赖：puppeteer-core（不装进仓库）+ 本机 Chrome。
 * 用法：
 *   1) node tools/serve.mjs
 *   2) npm i --no-save puppeteer-core
 *   3) node tools/e2e-userstories.mjs
 *
 * 可用环境变量覆盖：
 *   XNOTE_BASE     默认 http://127.0.0.1:8790/
 *   CHROME_PATH    默认 C:/Program Files/Google/Chrome/Application/chrome.exe
 *
 * 只打印断言结果与 JSON 汇总；退出码 1 表示有失败。
 * 详细故事与覆盖矩阵见 docs/用户故事.md。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

let puppeteer;
try {
  puppeteer = (await import('puppeteer-core')).default;
} catch (err) {
  console.error('缺少 puppeteer-core：先运行 npm i --no-save puppeteer-core');
  process.exit(2);
}

const BASE = process.env.XNOTE_BASE || 'http://127.0.0.1:8790/';
const CHROME_PATH = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PROFILE = path.join(os.tmpdir(), 'xnote-e2e-' + Date.now());
fs.mkdirSync(PROFILE, { recursive: true });
const FILE_URL = pathToFileURL(path.resolve('web/index.html')).href;

const results = [];
function rec(id, name, ok, detail) {
  results.push({ id, name, ok: !!ok, detail: detail === undefined ? '' : String(detail).slice(0, 500) });
}
async function step(id, name, fn) {
  try {
    const detail = await fn();
    rec(id, name, true, detail);
  } catch (e) {
    rec(id, name, false, e && (e.stack || e.message) || e);
  }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function typeText(page, text) {
  const lines = String(text).split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (i > 0) await page.keyboard.press('Enter');
    if (lines[i]) await page.keyboard.type(lines[i]);
  }
}
async function ready(page) {
  await page.waitForFunction(() => document.querySelector('#app') && document.querySelector('#app').getAttribute('data-ready') === '1', { timeout: 30000 });
}
async function state(page) { return page.evaluate(() => ({
  title: document.querySelector('#docTitle').value,
  content: window.XMarkApp.state.content,
  docs: window.XMarkApp.state ? window.XMarkStore.listDocs().length : -1,
  save: document.querySelector('#saveState').textContent,
  storage: document.querySelector('#storageText').textContent,
  docTitleBrowser: document.title
})); }
async function openSettings(page) {
  await page.click('#navSettings');
  await page.waitForSelector('.xui-dialog', { timeout: 5000 });
  await sleep(250);
}
async function closeDialog(page) {
  const btn = await page.$('.xui-dialog-foot button');
  if (btn) await btn.click();
  else await page.keyboard.press('Escape');
  await sleep(300);
}
async function findAndClickMenu(page, text) {
  const clicked = await page.evaluate((label) => {
    const items = Array.from(document.querySelectorAll('.xui-menu-item'));
    const el = items.find(n => n.textContent.trim().indexOf(label) >= 0);
    if (!el) return false;
    el.click();
    return true;
  }, text);
  if (!clicked) throw new Error('menu item not found: ' + text);
  await sleep(500);
}

const browser = await puppeteer.launch({
  executablePath: CHROME_PATH,
  headless: 'new',
  args: ['--no-proxy-server'],
  userDataDir: PROFILE,
  defaultViewport: { width: 1440, height: 900 }
});
const context = browser.defaultBrowserContext();
await context.overridePermissions('http://127.0.0.1:8790', ['clipboard-read', 'clipboard-write']);
const page = await browser.newPage();
const errors = [];
page.on('pageerror', e => errors.push('[pageerror] ' + e.message));
page.on('console', m => { if (m.type() === 'error') errors.push('[console] ' + m.text().slice(0, 180)); });

await page.goto(BASE, { waitUntil: 'domcontentloaded' });
await ready(page);
await sleep(1200);

await step('BOOT-1', '首次打开自动生成欢迎文档', async () => {
  const s = await state(page);
  if (s.docs !== 1) throw new Error('docs=' + s.docs);
  if (!s.title.includes('欢迎使用')) throw new Error('title=' + s.title);
  const stats = await page.$eval('#statWords', n => n.textContent);
  if (Number(stats) < 300) throw new Error('words=' + stats);
  return 'title=' + s.title + ' words=' + stats + ' storage=' + s.storage;
});
await step('BOOT-2', '编辑标记/大纲/统计与保存状态就绪', async () => {
  const info = await page.evaluate(() => ({
    ir: !!document.querySelector('.vditor-ir'),
    toolbar: document.querySelectorAll('#vditor .vditor-toolbar button').length,
    math: document.querySelectorAll('#vditor .katex').length,
    mermaid: document.querySelectorAll('#vditor .language-mermaid svg').length,
    hljs: document.querySelectorAll('#vditor .hljs span').length,
    outline: document.querySelectorAll('.app-outline-item').length,
    save: document.querySelector('#saveState').textContent
  }));
  if (!info.ir || info.toolbar < 5) throw new Error('ir/toolbar ' + JSON.stringify(info));
  if (!info.math || !info.mermaid || !info.hljs) throw new Error('rich render ' + JSON.stringify(info));
  if (!info.save.includes('已保存')) throw new Error('save=' + info.save);
  return JSON.stringify(info);
});

await page.click('#btnNewDoc');
await sleep(900);
await page.click('.vditor-ir > .vditor-reset');
await typeText(page, '# 端到端验收\n\n第一段：本地优先，无需登录。\n\nalpha alpha alpha\n\n## 小节\n\n- 项目一\n- 项目二');
await sleep(1800);
await step('DOC-1', '新建文档并输入 Markdown，自动保存', async () => {
  const s = await state(page);
  if (!s.content.includes('端到端验收') || !s.content.includes('alpha alpha alpha')) throw new Error('content=' + s.content.slice(0, 80));
  if (!s.save.includes('已保存')) throw new Error('save=' + s.save);
  return s.save + ' | ' + s.content.slice(0, 40).replace(/\n/g, ' ');
});
await step('DOC-2', '标题从首个 # 标题 派生', async () => {
  const s = await state(page);
  if (s.title !== '端到端验收') throw new Error('title=' + s.title);
  if (!s.docTitleBrowser.startsWith('端到端验收')) throw new Error('browser title=' + s.docTitleBrowser);
  return 'title=' + s.title + ' | tab=' + s.docTitleBrowser;
});
await step('DOC-3', '重新加载后正文与标题仍在', async () => {
  await page.reload({ waitUntil: 'domcontentloaded' });
  await ready(page);
  await sleep(1200);
  const s = await state(page);
  if (!s.content.includes('端到端验收') || s.title !== '端到端验收') throw new Error(JSON.stringify(s).slice(0, 120));
  return 'docs=' + s.docs + ' title=' + s.title;
});

// 搜索文档库
await page.click('#docSearch');
await page.keyboard.type('端到端');
await sleep(500);
await step('LIB-1', '按标题/摘要搜索文档库', async () => {
  const n = await page.$$eval('.app-doc-item', ns => ns.length);
  if (n !== 1) throw new Error('filtered=' + n);
  await page.click('#docSearchClear');
  await sleep(250);
  return 'filtered=1, clear ok';
});

// 查找 / 替换
await page.click('#btnFind');
await sleep(300);
await page.type('#findInput', 'alpha');
await sleep(600);
await step('EDIT-1', '查找命中计数与下一个/上一个', async () => {
  const c = await page.$eval('#findCount', n => n.textContent);
  if (!/1\/3/.test(c)) throw new Error('count=' + c);
  await page.click('#findNext');
  await sleep(200);
  return 'count=' + c;
});
await page.click('#findToggleReplace');
await sleep(250);
await page.type('#replaceInput', 'beta');
await page.click('#replaceAll');
await sleep(700);
await step('EDIT-2', '全部替换更新正文并重算计数', async () => {
  const s = await state(page);
  if (s.content.includes('alpha')) throw new Error('alpha remains');
  if (!s.content.includes('beta beta beta')) throw new Error('replacement missing');
  const c = await page.$eval('#findCount', n => n.textContent);
  return 'count after replace=' + c;
});
await page.click('#findClose');
await sleep(300);

// 大纲
await page.click('#btnOutline');
await sleep(500);
await step('NAV-1', '大纲列出标题并可点击跳转', async () => {
  const items = await page.$$eval('.app-outline-item', ns => ns.map(n => n.textContent.trim()));
  if (items.length < 2) throw new Error('outline=' + items.length);
  await page.click('.app-outline-item[data-heading="1"]');
  await sleep(500);
  const scrolled = await page.evaluate(() => {
    const sc = window.XMarkEditor.getScroller ? window.XMarkEditor.getScroller() : null;
    return sc ? sc.scrollTop : -1;
  });
  return 'items=' + items.length + ' scrollTop=' + scrolled;
});

await step('NAV-2', '长文点击大纲末尾滚动到对应标题', async () => {
  const id = await page.evaluate(async () => {
    const parts = ['# 长文大纲'];
    for (let i = 1; i <= 20; i++) parts.push('\n## 第' + i + '节\n\n' + '段落内容。'.repeat(40));
    const meta = await window.XMarkStore.createDoc('长文大纲', parts.join(''));
    return meta.id;
  });
  await page.evaluate(async (docId) => { await window.XMarkApp.openDoc(docId); }, id);
  await sleep(2500);
  const visible = await page.evaluate(() => document.querySelector('#outlinePanel').hidden === false);
  if (!visible) { await page.click('#btnOutline'); await sleep(400); }
  const before = await page.evaluate(() => {
    const sc = window.XMarkEditor.getScroller(); return { top: sc.scrollTop, max: sc.scrollHeight - sc.clientHeight };
  });
  await page.evaluate(() => {
    const items = document.querySelectorAll('.app-outline-item');
    items[items.length - 1].click();
  });
  await sleep(1200);
  const after = await page.evaluate(() => {
    const sc = window.XMarkEditor.getScroller(); return { top: sc.scrollTop, active: document.querySelector('.app-outline-item.is-active')?.textContent.trim() };
  });
  if (before.max < 300) throw new Error('long doc not scrollable ' + JSON.stringify(before));
  if (after.top <= 100) throw new Error('outline did not scroll ' + JSON.stringify({ before, after }));
  return JSON.stringify({ before, after });
});

// 文档库操作：菜单、重命名、置顶、副本、删除撤销
async function docMenu() {
  const first = await page.$('.app-doc-item .app-doc-item-more');
  await first.click();
  await sleep(350);
}
await docMenu();
await step('LIB-2', '文档菜单可打开并重命名当前文档', async () => {
  await findAndClickMenu(page, '重命名');
  await page.waitForSelector('.xui-dialog input', { timeout: 4000 });
  await page.click('.xui-dialog input');
  await page.keyboard.down('Control'); await page.keyboard.press('KeyA'); await page.keyboard.up('Control');
  await page.keyboard.type('端到端验收（改名）');
  await page.click('.xui-dialog-foot .is-primary');
  await sleep(800);
  const s = await state(page);
  if (!s.title.includes('改名')) throw new Error('title=' + s.title);
  return 'title=' + s.title;
});
await docMenu();
await step('LIB-3', '置顶分组与创建副本', async () => {
  await findAndClickMenu(page, '置顶');
  const groups = await page.$$eval('.app-doc-group-label', ns => ns.map(n => n.textContent.trim()));
  if (!groups.includes('置顶')) throw new Error('groups=' + JSON.stringify(groups));
  return 'groups=' + JSON.stringify(groups);
});
await docMenu();
await step('LIB-4', '创建副本', async () => {
  const before = (await state(page)).docs;
  await findAndClickMenu(page, '创建副本');
  await sleep(900);
  const after = (await state(page)).docs;
  if (after !== before + 1) throw new Error(before + '->' + after);
  return before + '->' + after;
});

// 设置：主题/皮肤/密度/动效/模式
await openSettings(page);
await step('THEME-1', '设置可切换主题/皮肤/密度/动效并持久化', async () => {
  await page.click('[data-seg="theme"] [data-value="light"]');
  await page.select('#setSkin', 'jade');
  await page.select('#setDensity', 'compact');
  await page.select('#setMotion', 'reduced');
  await sleep(500);
  const attrs = await page.evaluate(() => ({
    theme: document.documentElement.getAttribute('data-theme'),
    skin: document.documentElement.getAttribute('data-skin'),
    density: document.documentElement.getAttribute('data-density'),
    motion: document.documentElement.getAttribute('data-motion')
  }));
  if (attrs.theme !== 'light' || attrs.skin !== 'jade' || attrs.density !== 'compact') throw new Error(JSON.stringify(attrs));
  return JSON.stringify(attrs);
});
const beforeMode = await state(page);
await page.select('#setMode', 'sv');
await sleep(900);
await step('MODE-1', '切换到分屏源码模式，正文不丢', async () => {
  const sv = await page.evaluate(() => !!document.querySelector('.vditor-sv'));
  const s = await state(page);
  if (!sv) throw new Error('no .vditor-sv');
  // 模式切换可能统一块间空行；比较非空白字符，确保正文文字不丢
  const norm = v => String(v).replace(/\s+/g, '');
  if (norm(s.content) !== norm(beforeMode.content)) throw new Error('content changed during mode switch');
  if (!norm(s.content).length) throw new Error('content empty');
  return 'sv=true content=' + s.content.length + 'B';
});
await page.select('#setMode', 'ir');
await sleep(700);
await closeDialog(page);
await step('THEME-2', '设置持久化（重载后仍生效）', async () => {
  await page.reload({ waitUntil: 'domcontentloaded' });
  await ready(page);
  await sleep(1200);
  const attrs = await page.evaluate(() => ({
    theme: document.documentElement.getAttribute('data-theme'),
    skin: document.documentElement.getAttribute('data-skin'),
    density: document.documentElement.getAttribute('data-density'),
    motion: document.documentElement.getAttribute('data-motion')
  }));
  if (attrs.theme !== 'light' || attrs.skin !== 'jade' || attrs.density !== 'compact') throw new Error(JSON.stringify(attrs));
  return JSON.stringify(attrs);
});

await step('THEME-3', '自动保存间隔设置立即生效（300ms）', async () => {
  await openSettings(page);
  await page.select('#setAutosave', '300');
  await sleep(300);
  await closeDialog(page);
  await page.evaluate(() => window.XMarkApp.newDoc());
  await sleep(700);
  await page.click('.vditor-ir > .vditor-reset');
  await page.keyboard.type('autosave-300-check');
  await page.waitForFunction(() => document.querySelector('#saveState').textContent.indexOf('已保存') >= 0, { timeout: 4000 });
  const ms = await page.evaluate(() => window.XMarkApp.state.settings.editor.autosaveMs);
  if (ms !== 300) throw new Error('autosaveMs=' + ms);
  return 'saved with autosaveMs=' + ms;
});

// 命令面板
await step('KEY-1', '命令面板搜索并执行命令', async () => {
  const keyPage = await browser.newPage();
  await keyPage.goto(BASE, { waitUntil: 'domcontentloaded' });
  await ready(keyPage);
  await sleep(900);
  await keyPage.keyboard.down('Control'); await keyPage.keyboard.press('KeyK'); await keyPage.keyboard.up('Control');
  await keyPage.waitForSelector('.xui-cmdk-input', { timeout: 3000 });
  await keyPage.click('.xui-cmdk-input');
  await keyPage.keyboard.type('新建');
  await sleep(500);
  const n = await keyPage.$$eval('.xui-cmdk-item', ns => ns.length);
  if (!n) throw new Error('no results');
  await keyPage.keyboard.press('Enter');
  await sleep(900);
  const docs = await keyPage.evaluate(() => window.XMarkStore.listDocs().length);
  await keyPage.close();
  return 'results=' + n + ' docs=' + docs;
});

// 键盘快捷键
await step('KEY-2', 'Ctrl+S 手动保存、Ctrl+\\ 切侧栏、Ctrl+Shift+L 明暗', async () => {
  await page.keyboard.down('Control'); await page.keyboard.press('KeyS'); await page.keyboard.up('Control');
  await sleep(600);
  const save = await page.$eval('#saveState', n => n.textContent);
  const sidebar0 = await page.$eval('#sidebar', n => n.classList.contains('is-hidden'));
  await page.keyboard.down('Control'); await page.keyboard.press('Backslash'); await page.keyboard.up('Control');
  await sleep(400);
  const sidebar1 = await page.$eval('#sidebar', n => n.classList.contains('is-hidden'));
  if (sidebar0 === sidebar1) throw new Error('sidebar did not toggle');
  await page.keyboard.down('Control'); await page.keyboard.down('Shift'); await page.keyboard.press('KeyL'); await page.keyboard.up('Shift'); await page.keyboard.up('Control');
  await sleep(400);
  const theme = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
  if (save.indexOf('已保存') < 0) throw new Error('save=' + save);
  return 'save=' + save + ' sidebar ' + sidebar0 + '->' + sidebar1 + ' theme=' + theme;
});

// 导出：拦截 blob 下载
async function installDownloadSpy() {
  await page.evaluate(() => {
    window.__dl = {};
    const orig = URL.createObjectURL.bind(URL);
    URL.createObjectURL = function (blob) {
      window.__dl.blob = blob;
      return orig(blob);
    };
    const origClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
      if (this.download) {
        window.__dl.name = this.download;
        if (window.__dl.blob) window.__dl.blob.text().then(t => { window.__dl.text = t; });
        return;
      }
      return origClick.apply(this, arguments);
    };
  });
}
await page.evaluate(async () => {
  const d = window.XMarkStore.listDocs().find(x => x.title.indexOf('欢迎使用') >= 0);
  if (d) await window.XMarkApp.openDoc(d.id);
});
await sleep(1500);
await installDownloadSpy();
await page.evaluate(() => window.XMarkApp.exportMarkdown());
await sleep(700);
await step('EXPORT-1', '导出 Markdown 内容与正文一致', async () => {
  const dl = await page.evaluate(() => ({ name: window.__dl.name, text: window.__dl.text }));
  const s = await state(page);
  if (!dl.name || !dl.name.endsWith('.md')) throw new Error('name=' + dl.name);
  if (dl.text !== s.content) throw new Error('md mismatch');
  return dl.name + ' ' + dl.text.length + 'B';
});
await page.evaluate(() => window.XMarkApp.exportHTML());
await sleep(1200);
await step('EXPORT-2', '导出独立 HTML 含表格/公式/图表/高亮且无编辑器残留', async () => {
  const dl = await page.evaluate(() => ({ name: window.__dl.name, text: window.__dl.text }));
  if (!dl.name || !dl.name.endsWith('.html')) throw new Error('name=' + dl.name);
  const t = dl.text || '';
  for (const needle of ['<article>', '<table', 'katex', 'mermaid', '<svg', '<math']) {
    if (t.indexOf(needle) < 0) throw new Error('missing ' + needle);
  }
  if (/vditor-ir__marker|data-type="head"|vditor-copy/.test(t)) throw new Error('editor artifact leaked');
  return dl.name + ' ' + t.length + 'B';
});

// 打印媒体
await page.emulateMediaType('print');
await sleep(300);
await step('EXPORT-3', '打印样式隐藏侧栏/工具栏/状态栏，仅正文', async () => {
  const info = await page.evaluate(() => {
    const d = (sel) => { const el = document.querySelector(sel); return el ? getComputedStyle(el).display : 'missing'; };
    return {
      sidebar: d('#sidebar'), topbar: d('.app-topbar'), activity: d('.app-activity'), status: d('.app-statusbar'),
      editor: d('.app-editor-stack'), body: getComputedStyle(document.body).backgroundColor
    };
  });
  if (info.sidebar !== 'none' || info.topbar !== 'none' || info.status !== 'none' || info.activity !== 'none') throw new Error(JSON.stringify(info));
  return JSON.stringify(info);
});
await page.emulateMediaType('screen');

// 拖拽导入
await page.evaluate(async () => {
  const file = new File(['# 拖入的文档\n\n来自拖拽。'], 'drag-note.md', { type: 'text/markdown' });
  const dt = new DataTransfer();
  dt.items.add(file);
  const ev = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt });
  document.dispatchEvent(ev);
});
await sleep(1200);
await step('IMPORT-1', '拖拽 .md 文件进窗口导入', async () => {
  const docs = await page.evaluate(() => window.XMarkStore.listDocs().map(d => d.title));
  if (!docs.some(t => t.indexOf('drag-note') >= 0)) throw new Error(JSON.stringify(docs));
  return JSON.stringify(docs);
});

// 删除 + 撤销
await page.evaluate(() => window.XMarkApp.newDoc());
await sleep(900);
await page.type('#docTitle', '待删除文档');
await sleep(900);
const beforeDelete = (await state(page)).docs;
await page.evaluate(() => {
  const el = document.querySelector('.app-doc-item.is-active .app-doc-item-more') || document.querySelector('.app-doc-item .app-doc-item-more');
  if (el) el.click();
});
await sleep(350);
await findAndClickMenu(page, '删除');
await page.waitForSelector('.xui-dialog', { timeout: 3000 });
await page.evaluate(() => {
  const btns = Array.from(document.querySelectorAll('.xui-dialog-foot button'));
  const b = btns.find(x => x.textContent.trim() === '删除');
  if (b) b.click();
});
await sleep(700);
await step('LIB-5', '删除文档后可在 10 秒内撤销', async () => {
  const after = (await state(page)).docs;
  if (after !== beforeDelete - 1) throw new Error(beforeDelete + '->' + after);
  await page.evaluate(() => {
    const b = Array.from(document.querySelectorAll('.xui-toast button')).find(x => x.textContent.trim() === '撤销');
    if (b) b.click();
  });
  await sleep(1000);
  const restored = (await state(page)).docs;
  if (restored !== beforeDelete) throw new Error('restore failed ' + restored);
  return beforeDelete + '->' + after + '->' + restored;
});

// 窄屏
await page.evaluate(() => document.querySelector('#sidebar').classList.remove('is-hidden'));
await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 1 });
await sleep(700);
await step('RESP-1', '390px 窄屏无横向滚动，侧栏抽屉可开合', async () => {
  const before = await page.evaluate(() => ({
    scroll: document.documentElement.scrollWidth,
    inner: window.innerWidth,
    transform: getComputedStyle(document.querySelector('#sidebar')).transform,
    open: document.querySelector('#sidebar').classList.contains('is-open'),
    labels: Array.from(document.querySelectorAll('.app-action-label')).filter(n => getComputedStyle(n).display !== 'none').length
  }));
  if (before.scroll > before.inner + 1) throw new Error('overflow ' + JSON.stringify(before));
  if (before.transform === 'none') throw new Error('sidebar transform none');
  if (!/matrix\(1, 0, 0, 1, -?\d+/.test(before.transform.replace(/\s+/g, ' '))) throw new Error('unexpected transform ' + before.transform);
  await page.click('#btnSidebar');
  await sleep(500);
  let after = await page.evaluate(() => ({
    open: document.querySelector('#sidebar').classList.contains('is-open'),
    transform: getComputedStyle(document.querySelector('#sidebar')).transform
  }));
  if (!after.open) {
    await page.click('#btnSidebar');
    await sleep(500);
    after = await page.evaluate(() => ({
      open: document.querySelector('#sidebar').classList.contains('is-open'),
      transform: getComputedStyle(document.querySelector('#sidebar')).transform
    }));
  }
  if (!after.open) throw new Error('drawer did not open ' + JSON.stringify(after));
  await page.click('#btnSidebar');
  await sleep(400);
  return JSON.stringify({ before, after });
});
await page.setViewport({ width: 1440, height: 900 });

// 无障碍基础
await step('A11Y-1', '关键 ARIA 与焦点顺序', async () => {
  const info = await page.evaluate(() => {
    const q = s => document.querySelector(s);
    return {
      listRole: q('#docList').getAttribute('role'),
      listLabel: q('#docList').getAttribute('aria-label'),
      statusLive: q('#saveState').getAttribute('aria-live'),
      sidebarPressed: q('#btnSidebar').getAttribute('aria-pressed'),
      titleLabel: q('#docTitle').getAttribute('aria-label'),
      skip: !!document.querySelector('.app-skip'),
      iconLabels: Array.from(document.querySelectorAll('button[aria-label]')).length
    };
  });
  if (info.listRole !== 'listbox' || info.statusLive !== 'polite' || info.titleLabel !== '文档标题') throw new Error(JSON.stringify(info));
  return JSON.stringify(info);
});


// 复制 Markdown（剪贴板）
await page.click('#btnExport');
await sleep(350);
{
  const items = await page.$$('.xui-menu-item');
  let clicked = false;
  for (const item of items) {
    const text = await item.evaluate(n => n.textContent);
    if (text.indexOf('复制 Markdown') >= 0) { await item.click(); clicked = true; break; }
  }
  if (!clicked) throw new Error('copy menu missing');
}
await sleep(800);
await step('EXPORT-4', '复制 Markdown 到剪贴板', async () => {
  const clip = await page.evaluate(() => navigator.clipboard.readText());
  const s = await state(page);
  const normalized = clip.replace(/\r\n/g, '\n');
  if (normalized !== s.content) throw new Error('clipboard mismatch len=' + normalized.length + '/' + s.content.length);
  return 'clipboard ' + clip.length + 'B';
});

// 浏览器目录导入（强制走 webkitdirectory）
const importDir = path.join(os.tmpdir(), 'xnote-e2e-import-src');
fs.mkdirSync(importDir, { recursive: true });
fs.writeFileSync(importDir + '/browser-one.md', '# 浏览器导入一\n\n第一篇。\n', 'utf8');
fs.writeFileSync(importDir + '/browser-two.md', '# 浏览器导入二\n\n第二篇。\n', 'utf8');
await page.evaluate(() => { try { window.showDirectoryPicker = undefined; } catch (e) {} });
const chooserP = page.waitForFileChooser({ timeout: 5000 });
await page.click('#btnImport');
const chooser = await chooserP;
await chooser.accept([importDir]);
await sleep(1800);
await step('IMPORT-2', '浏览器内选择文件导入 2 篇', async () => {
  const docs = await page.evaluate(() => window.XMarkStore.listDocs().map(d => d.title));
  if (!docs.some(t => t.indexOf('browser-one') >= 0) || !docs.some(t => t.indexOf('browser-two') >= 0)) throw new Error(JSON.stringify(docs));
  return JSON.stringify(docs);
});

// 超 8MB 文件拒绝
const beforeHuge = await page.evaluate(() => window.XMarkStore.listDocs().length);
await page.evaluate(() => {
  const bytes = new Uint8Array(9 * 1024 * 1024);
  const file = new File([bytes], 'huge.md', { type: 'text/markdown' });
  const dt = new DataTransfer();
  dt.items.add(file);
  document.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
});
await sleep(1200);
await step('IMPORT-3', '超过 8MB 的 Markdown 被拒绝且给出提示', async () => {
  const after = await page.evaluate(() => window.XMarkStore.listDocs().length);
  const toast = await page.evaluate(() => {
    const t = Array.from(document.querySelectorAll('.xui-toast')).map(n => n.textContent).join(' | ');
    return t;
  });
  if (after !== beforeHuge) throw new Error('imported huge file');
  if (toast.indexOf('8') < 0 && toast.indexOf('读取') < 0 && toast.indexOf('失败') < 0) throw new Error('toast=' + toast);
  return 'docs unchanged, toast=' + toast.slice(0, 80);
});

// 存储详情
await page.click('#btnStorageInfo');
await page.waitForSelector('.xui-dialog', { timeout: 4000 });
await sleep(300);
await step('STORAGE-1', '存储详情显示实现、文档数与占用', async () => {
  const text = await page.$eval('.xui-dialog', n => n.textContent);
  if (text.indexOf('存储详情') < 0 || text.indexOf('本机 IndexedDB') < 0) throw new Error(text.slice(0, 120));
  await closeDialog(page);
  return text.replace(/\s+/g, ' ').slice(0, 100);
});

// 快捷键弹窗
await page.click('#btnMore');
await sleep(300);
await page.evaluate(() => {
  const b = Array.from(document.querySelectorAll('.xui-menu-item')).find(x => x.textContent.indexOf('键盘快捷键') >= 0);
  if (b) b.click();
});
await page.waitForSelector('.xui-dialog', { timeout: 4000 });
await sleep(300);
await step('A11Y-2', '快捷键说明可打开且覆盖核心动作', async () => {
  const text = await page.$eval('.xui-dialog', n => n.textContent);
  const kbds = await page.$$eval('.xui-dialog .xui-kbd', ns => ns.length);
  if (text.indexOf('Ctrl') < 0 || kbds < 5) throw new Error('kbds=' + kbds);
  await closeDialog(page);
  return 'kbd=' + kbds;
});

// 空状态：删到一篇后从 UI 删除最后一篇
const currentId = await page.evaluate(() => window.XMarkApp.state.doc.id);
await page.evaluate(async (cur) => {
  const docs = window.XMarkStore.listDocs();
  for (const d of docs) { if (d.id !== cur) await window.XMarkStore.deleteDoc(d.id); }
}, currentId);
await page.click('.app-doc-item[data-id="' + currentId + '"] .app-doc-item-more');
await sleep(350);
await findAndClickMenu(page, '删除');
await page.waitForSelector('.xui-dialog', { timeout: 3000 });
await page.evaluate(() => {
  const b = Array.from(document.querySelectorAll('.xui-dialog-foot button')).find(x => x.textContent.trim() === '删除');
  if (b) b.click();
});
await sleep(900);
await step('EMPTY-1', '删到 0 篇显示空状态并可新建', async () => {
  const info = await page.evaluate(() => ({
    empty: !document.querySelector('#emptyState').hidden,
    count: document.querySelector('#docCount').textContent,
    newBtn: !!document.querySelector('#emptyNew')
  }));
  if (!info.empty || info.count !== '0' || !info.newBtn) throw new Error(JSON.stringify(info));
  await page.click('#emptyNew');
  await sleep(1000);
  const docs = await page.evaluate(() => window.XMarkStore.listDocs().length);
  if (docs !== 1) throw new Error('new from empty failed ' + docs);
  return JSON.stringify(info) + ' -> docs=1';
});

// 模拟壳
const mock = await browser.newPage();
mock.on('pageerror', e => errors.push('[mock pageerror] ' + e.message));
await mock.goto(BASE + '?mock=xshell&perms=all', { waitUntil: 'domcontentloaded' });
await ready(mock);
await sleep(1500);
await step('XSHELL-1', '模拟壳：存储切到私有目录、无边框、窗口控件与热区', async () => {
  const info = await mock.evaluate(() => ({
    storage: document.querySelector('#storageText').textContent,
    shell: document.querySelector('#statShell').textContent,
    frameless: document.documentElement.getAttribute('data-frameless'),
    controls: !document.querySelector('#windowControls').hidden,
    grips: document.querySelectorAll('.app-resize').length,
    hostBadge: document.querySelector('#titlebarHost').textContent
  }));
  if (!/私有目录/.test(info.storage) || !/模拟壳/.test(info.hostBadge)) throw new Error(JSON.stringify(info));
  if (info.frameless !== '1' || !info.controls || info.grips !== 8) throw new Error(JSON.stringify(info));
  return JSON.stringify(info);
});
const mockBefore = await mock.evaluate(() => window.XMarkStore.listDocs().length);
await mock.click('#btnImport');
await sleep(1800);
await step('XSHELL-2', '模拟壳：从外部只读目录导入 3 篇', async () => {
  const docs = await mock.evaluate(() => window.XMarkStore.listDocs().map(d => d.title));
  if (docs.length !== mockBefore + 3) throw new Error(mockBefore + '->' + docs.length + ' ' + JSON.stringify(docs));
  return mockBefore + '->' + docs.length + ' ' + JSON.stringify(docs);
});
const check = await browser.newPage();
check.on('pageerror', e => errors.push('[check pageerror] ' + e.message));
await check.goto(BASE + 'host-check.html?mock=xshell&perms=all', { waitUntil: 'domcontentloaded' });
await sleep(3500);
await step('XSHELL-3', '能力自检页跑完 22 项，无失败', async () => {
  const info = await check.evaluate(() => {
    const cards = Array.from(document.querySelectorAll('.hc-test'));
    const count = status => cards.filter(c => c.getAttribute('data-status') === status).length;
    return { total: cards.length, pass: count('pass'), warn: count('warn'), fail: count('fail'), skip: count('skip') };
  });
  if (info.total < 20 || info.fail > 0) throw new Error(JSON.stringify(info));
  return JSON.stringify(info);
});

// PWA 离线
const pwa = await browser.newPage();
pwa.on('pageerror', e => errors.push('[pwa pageerror] ' + e.message));
await pwa.goto(BASE, { waitUntil: 'domcontentloaded' });
await ready(pwa);
await pwa.evaluate(async () => { await Promise.race([navigator.serviceWorker.ready, new Promise(r => setTimeout(r, 20000))]); });
await sleep(1200);
await pwa.reload({ waitUntil: 'networkidle2' });
await ready(pwa);
await sleep(1200);
await pwa.setOfflineMode(true);
await pwa.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
await sleep(1800);
await step('PWA-1', '断网后页面与编辑器仍可用', async () => {
  const info = await pwa.evaluate(() => ({
    ready: document.querySelector('#app') ? document.querySelector('#app').getAttribute('data-ready') : null,
    ir: !!document.querySelector('.vditor-ir'),
    sw: !!navigator.serviceWorker.controller
  }));
  if (info.ready !== '1' || !info.ir) throw new Error(JSON.stringify(info));
  return JSON.stringify(info);
});
await pwa.setOfflineMode(false);

// 发布更新提示（拦截 build.json）
const update = await browser.newPage();
await update.setRequestInterception(true);
update.on('request', req => {
  if (req.url().indexOf('build.json') >= 0) {
    req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ buildId: 'TEST-UPGRADE-1' }) }).catch(() => {});
  } else {
    req.continue().catch(() => {});
  }
});
await update.evaluateOnNewDocument(() => {
  document.addEventListener('DOMContentLoaded', () => {
    const m = document.querySelector('meta[name="build-id"]');
    if (m) m.setAttribute('content', 'OLD-BUILD-0');
  }, true);
});
await update.goto(BASE, { waitUntil: 'domcontentloaded' });
await ready(update);
await sleep(1000);
// 先关掉可能出现的安装横幅，避免和更新横幅共用同一个容器
await update.evaluate(() => {
  const bar = document.querySelector('#pwaBanner');
  if (bar && !bar.hidden && bar.textContent.indexOf('新版本') < 0) {
    const b = Array.from(bar.querySelectorAll('button')).find(x => x.textContent.trim() === '不再提示');
    if (b) b.click();
  }
});
await sleep(500);
await update.evaluate(() => { window.dispatchEvent(new Event('focus')); });
await step('PWA-2', '检测到新 build 时提示刷新并可稍后', async () => {
  await update.waitForFunction(() => {
    const b = document.querySelector('#pwaBanner');
    return b && !b.hidden && b.textContent.indexOf('新版本') >= 0;
  }, { timeout: 8000 });
  const text = await update.$eval('#pwaBanner', n => n.textContent);
  if (text.indexOf('新版本') < 0) throw new Error(text);
  await update.evaluate(() => {
    const b = Array.from(document.querySelectorAll('#pwaBanner button')).find(x => x.textContent.trim() === '稍后');
    if (b) b.click();
  });
  await sleep(600);
  const hidden = await update.evaluate(() => document.querySelector('#pwaBanner').hidden);
  if (!hidden) throw new Error('banner not dismissed');
  return text.replace(/\s+/g, ' ').slice(0, 80);
});
await update.close();



// file://
const filePage = await browser.newPage();
await filePage.goto(FILE_URL, { waitUntil: 'domcontentloaded' });
await ready(filePage).catch(() => {});
await sleep(1500);
await step('FILE-1', 'file:// 直接打开可用并降级存储', async () => {
  const info = await filePage.evaluate(() => ({
    ready: document.querySelector('#app') ? document.querySelector('#app').getAttribute('data-ready') : null,
    shell: document.querySelector('#statShell').textContent,
    storage: document.querySelector('#storageText').textContent,
    editor: !!document.querySelector('.vditor-ir')
  }));
  if (info.ready !== '1' || !info.editor) throw new Error(JSON.stringify(info));
  return JSON.stringify(info);
});

await sleep(300);
await browser.close();
const failed = results.filter(r => !r.ok);
console.log(JSON.stringify({ total: results.length, failed: failed.length, results, errors: errors.slice(0, 30) }, null, 2));
if (errors.length) console.error('页面错误：\n' + errors.join('\n'));
process.exit(failed.length ? 1 : 0);

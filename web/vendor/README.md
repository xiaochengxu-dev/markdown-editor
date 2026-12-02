# vendor/ — 第三方前端资源（pin 住的版本）

这两个目录不是本仓库的业务代码，是**原样 vendored** 的第三方产物。它们不参与 `node --check`，
升级必须走脚本而不是手改。

| 目录 | 上游 | 版本 | 许可证 | 用途 |
|---|---|---|---|---|
| `xui/` | [xiaochengxu-dev/ui](https://github.com/xiaochengxu-dev/ui) | 1.0.0 | MIT（见 `xui/LICENSE`） | 设计系统：令牌、布局、组件、主题/密度/动效引擎、内联图标 |
| `vditor/` | [Vditor](https://github.com/Vanessa219/vditor)（npm `vditor`） | 3.11.3 | MIT（见 `vditor/LICENSE`） | Markdown 编辑器内核（IR/SV/预览）+ Lute + KaTeX + Mermaid + highlight.js |

## 同步方式

```powershell
npm run vendor:sync        # 等价于 pwsh/powershell -File tools/sync-vendor.ps1
```

脚本会：

1. 从 `D:\work\xiaozhai-dev-ui` 复制 `css/` + `js/` + `LICENSE`；
2. `npm install vditor@3.11.3` 到 `.tmp-vendor/`，再按白名单裁剪复制：
   `index.min.js` / `index.css` / `method.min.js` / `images/` / `js/lute` / `js/katex` /
   `js/mermaid` / `js/i18n` / `js/icons` / `css/content-theme` /
   `js/highlight.js/highlight.min.js` + `third-languages.js` + 6 个常用主题；
3. 打印 `web/vendor/` 总体积。

**没有复制**：mathjax（6.3MB，本项目统一 KaTeX）、graphviz / echarts / markmap / abcjs / flowchart /
smiles-drawer / wavedraw / plantuml（Vditor 的可选渲染器，本项目不用）。用到时会由 Vditor 尝试加载并
在控制台报 404——属于预期，不要为了让控制台安静而把它们塞回来。

## 为什么把大文件放在这里

- **离线可用**：`web/js/editor.js` 会在打开文档前按需 `<script>` 预加载这些产物（见 `ensureAssets`），
  不走 Vditor 自带的同步 XHR —— 同步 XHR 不被 Service Worker 拦截，断网时会直接失败；
- **可审计**：版本、来源、许可证、裁剪清单都在本文件里，发布产物里没有 CDN 外链。

## 升级检查单

1. 改 `tools/sync-vendor.ps1` 里的版本号 / XUI 路径 → 跑脚本；
2. 在浏览器打开 `/`：代码块高亮、公式、Mermaid、表格、任务列表都要正常；
3. 断网刷新一次，确认编辑器仍能起来（资源已进 SW 缓存）；
4. 跑 `npm test`；
5. 回写 `docs/产品与架构.md` 的「实现偏差登记」（如果 DOM 结构/接口有变化）。

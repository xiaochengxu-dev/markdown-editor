# AGENTS.md · 墨匣 XNote

> 打开本仓先读这一页。**公开仓库**：`git push main` = 发布到 <https://markdown-editor.xiaochengxu.dev>
> （流水线 `webhook/projects/markdown-editor.sh`）。产品说明见 [README.md](README.md)。
> **设计真源是 [docs/产品与架构.md](docs/产品与架构.md)**：实现偏离设计时，回写它的「实现偏差登记」，
> 不是另写一份说明。

## 提交前跑什么

```powershell
npm test        # = node scripts/check.mjs && node scripts/verify.mjs（语法门禁 + 静态站门禁）
```

`package.json` 只是脚本入口，**没有构建**：`web/` 原样发布到线上。

端到端不进 CI，但动同步引擎 / 交互流程时必须本地跑过（需本机 Chrome + `npm i --no-save puppeteer-core`）：

```powershell
npm run test:e2e        # 同步端到端
npm run test:stories    # 用户故事覆盖
npm run test:sync       # 同步引擎单测 + 远端
```

## 真源文档

| 改什么 | 看哪 |
|---|---|
| 产品行为、数据模型、实现状态 | [docs/产品与架构.md](docs/产品与架构.md) |
| XShell 壳接入（权限、私有目录、生命周期） | [docs/XShell接入.md](docs/XShell接入.md) |
| 发布 / 运维 / 回滚 | [docs/发布与运维.md](docs/发布与运维.md) |
| 验收范围与实测结论 | [docs/验收清单.md](docs/验收清单.md)、[docs/验收记录.md](docs/验收记录.md) |
| 用户故事与覆盖矩阵 | [docs/用户故事.md](docs/用户故事.md) |

## 坑

- **首屏门槛不能合回去**：`boot()` 里 `data-ready` 只表示外壳可交互，编辑器（`lute` 约 592KB gz）
  在后台挂载——**别改回 `await restoreSession()` 再交外壳**，那会把弱网首屏从「立即可交互」打回「等内核」。
  依据与推演见 [docs/性能与云同步评估.md](docs/性能与云同步评估.md) §2.2。
- **发布时 CSS 会被合并**：流水线在注入前跑 `bundle_same_origin_css`，9 个样式合成
  `bundle/css-assets-*.css`（`print.css` 带 `media` 不参与）。改 `web/css/*` 不用管，但别以为线上的
  `<link>` 少了就是样式丢了。**JS 不做合并**（`vendor/vditor` 会按自身 script.src 定位资源）。
- **性能与云同步的取舍以实测为准**：[docs/性能与云同步评估.md](docs/性能与云同步评估.md) 里是基线数据，
  改同步 / 首屏 / 存储前先看它，别凭直觉。
- `web/vendor/` 是第三方代码快照，升级走 `tools/sync-vendor.ps1`，不要手改快照里的文件。
- 本机只有 Windows PowerShell 5.1（没有 `pwsh`）：文档里的 `pwsh ...` 要换成
  `powershell -NoProfile -ExecutionPolicy Bypass -File ...`。

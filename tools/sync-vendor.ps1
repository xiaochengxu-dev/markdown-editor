# 墨匣 XNote — 同步 vendored 三方资源（XUI + Vditor）
#
# 这两个目录是「pin 住的三方代码」，不属于本仓库的业务代码：
#   web/vendor/xui/      ← D:\work\xiaozhai-dev-ui 的 css/ + js/ + LICENSE
#   web/vendor/vditor/   ← npm vditor（按需裁剪，去掉 mathjax/graphviz/echarts 等用不上的渲染器）
#
# 升级流程：改下面的版本号 → 跑本脚本 → 本地打开 host-check.html + 编辑一篇含公式/Mermaid 的文档 →
# 全绿后再提交。CI 不对 vendor/ 做 node --check（第三方产物，语法检查没有意义）。
#
# 用法：
#   pwsh -File tools/sync-vendor.ps1
#   pwsh -File tools/sync-vendor.ps1 -XuiPath D:\work\xiaozhai-dev-ui -VditorVersion 3.11.3
[CmdletBinding()]
param(
  [string]$XuiPath = 'D:\work\xiaozhai-dev-ui',
  [string]$VditorVersion = '3.11.3',
  [string]$NpmPrefix = (Join-Path $PSScriptRoot '..\.tmp-vendor')
)

$ErrorActionPreference = 'Stop'
$root = Resolve-Path (Join-Path $PSScriptRoot '..')
$web = Join-Path $root 'web'
$vendor = Join-Path $web 'vendor'
$vditor = Join-Path $vendor 'vditor'
$vdDist = Join-Path $vditor 'dist'

if (-not (Test-Path (Join-Path $XuiPath 'css\xui.css'))) {
  throw "找不到 XUI：$XuiPath（可用 -XuiPath 指定 xiaozhai-dev-ui 仓库路径）"
}

Write-Host "[1/4] 同步 XUI ← $XuiPath" -ForegroundColor Cyan
$null = New-Item -ItemType Directory -Force (Join-Path $vendor 'xui\css'), (Join-Path $vendor 'xui\js')
Copy-Item (Join-Path $XuiPath 'css\*') (Join-Path $vendor 'xui\css') -Recurse -Force
Copy-Item (Join-Path $XuiPath 'js\*') (Join-Path $vendor 'xui\js') -Recurse -Force
Copy-Item (Join-Path $XuiPath 'LICENSE') (Join-Path $vendor 'xui\LICENSE') -Force

Write-Host "[2/4] 安装 vditor@$VditorVersion 到 $NpmPrefix" -ForegroundColor Cyan
$null = New-Item -ItemType Directory -Force $NpmPrefix
Push-Location $NpmPrefix
try {
  npm install "vditor@$VditorVersion" --no-audit --no-fund --silent 2>&1 | Out-Null
} finally {
  Pop-Location
}
$src = Join-Path $NpmPrefix 'node_modules\vditor\dist'
if (-not (Test-Path (Join-Path $src 'index.min.js'))) { throw "vditor 安装失败：$src 里没有 index.min.js" }

Write-Host '[3/4] 裁剪并复制 Vditor（保留 IR/SV/预览 + KaTeX + Mermaid + highlight 常用主题）' -ForegroundColor Cyan
if (Test-Path $vditor) { Remove-Item $vditor -Recurse -Force }
$null = New-Item -ItemType Directory -Force $vdDist
foreach ($f in @('index.min.js', 'index.css', 'method.min.js')) { Copy-Item (Join-Path $src $f) $vdDist -Force }
Copy-Item (Join-Path $src 'images') (Join-Path $vdDist 'images') -Recurse -Force
foreach ($d in @('js\lute', 'js\katex', 'js\mermaid', 'js\i18n', 'js\icons', 'css\content-theme')) {
  Copy-Item (Join-Path $src $d) (Join-Path $vdDist $d) -Recurse -Force
}
$hl = Join-Path $vdDist 'js\highlight.js'
$null = New-Item -ItemType Directory -Force (Join-Path $hl 'styles')
Copy-Item (Join-Path $src 'js\highlight.js\highlight.min.js') $hl -Force
Copy-Item (Join-Path $src 'js\highlight.js\third-languages.js') $hl -Force
foreach ($style in @('github.min.css', 'github-dark.min.css', 'atom-one-dark.min.css', 'atom-one-light.min.css', 'vs2015.min.css', 'monokai.min.css')) {
  Copy-Item (Join-Path $src ('js\highlight.js\styles\' + $style)) (Join-Path $hl 'styles') -Force
}
Copy-Item (Join-Path $NpmPrefix 'node_modules\vditor\LICENSE') (Join-Path $vditor 'LICENSE') -Force

Write-Host '[4/4] 体积核对' -ForegroundColor Cyan
$size = [math]::Round(((Get-ChildItem $vendor -Recurse -File | Measure-Object Length -Sum).Sum / 1MB), 2)
Write-Host "  vendor/ = $size MB（XUI 约 0.2MB，Vditor 约 9.9MB）"
Write-Host '  下一步：node tools/serve.mjs → 打开 /host-check.html 与一篇含公式/Mermaid 的文档自检' -ForegroundColor Green

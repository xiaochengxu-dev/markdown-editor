<#
  墨匣 XNote 图标生成器 —— 只依赖 Windows 自带的 GDI+（System.Drawing），零第三方依赖、零联网。

  视觉源：web/icons/icon.svg（唯一真源）。本脚本里的几何参数与那份 SVG 严格同构：
    32 网格 / 圆角 7 / 品牌底 #FF7A45 / 墨色 #14161A
    M 笔画 3.2 / 箭头笔画 2.2 / 线帽与拐角全圆角
  改形状的顺序永远是：先改 icon.svg，再改下面 $Geo 的同一组数字，最后重跑本脚本。
  两边不对齐时，浏览器里的 icon.svg 与栅格图会长得不一样。

  产物（全部落 web/icons/）：
    icon-192.png           192 透明底 + 圆角方 —— manifest 普通图标
    icon-512.png           512 透明底 + 圆角方 —— manifest 普通图标 / PWA 安装
    icon-maskable-512.png  512 满版底 + 图形缩到 80% 安全区 —— Android 自适应图标
                           （系统会按自己的形状裁切，所以图形必须收在内切 80% 圆里）
    apple-touch-icon.png   180 满版底、不透明 —— iOS 添加到主屏（系统自己切圆角，
                           这里留透明角会变成黑边）
    favicon.ico            16/32/48 三档 —— 老客户端、书签、/favicon.ico 兜底

  抗锯齿：每个尺寸都以 4x 超采样绘制，再用 HighQualityBicubic 缩到目标尺寸。
  GDI+ 的窄笔画在低于 4x 时会「掉像素」（16px 下 1px 的笔画会随机缺席），
  超采样把这个问题压到只剩半像素级的柔边。

  自检：生成后用 System.Drawing 逐个读回像素尺寸，与预期不符就报错退出（非 0），
  避免「文件在、尺寸错」的静默失败。

  用法：pwsh -NoProfile -File tools/gen-icons.ps1
  （脚本只用 PS 5.1 就有的语法，Windows PowerShell 5.1 与 PowerShell 7 都能跑）
#>

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Drawing

$Root = Split-Path -Parent $PSScriptRoot
$Out  = Join-Path $Root "web\icons"
if (-not (Test-Path $Out)) { New-Item -ItemType Directory -Path $Out -Force | Out-Null }

$Accent = [System.Drawing.ColorTranslator]::FromHtml("#FF7A45")
$Ink    = [System.Drawing.ColorTranslator]::FromHtml("#14161A")

# ---- 几何（与 web/icons/icon.svg 同一组数字，32 网格）--------------------
$Geo = @{
  Grid     = 32.0    # 设计网格
  Radius   = 7.0     # 圆角半径
  MStroke  = 3.2     # M 的笔画
  AStroke  = 2.2     # 箭头的笔画
  MLeft    = 5.2     # M 左竖笔 x
  MRight   = 16.0    # M 右竖笔 x
  MTop     = 8.7     # M 顶边 y
  MBottom  = 23.3    # M 底边 y
  MVertex  = 19.3    # M 中间 V 的顶点 y（略高于底边：小尺寸下仍能看出「M」的三条底）
  ArrowX   = 24.2    # 箭头竖干 x
  ArrowTop = 10.4    # 箭头竖干顶 y
  ArrowTip = 21.4    # 箭头尖 y
  ArrowDX  = 3.4     # 箭头两翼水平半宽（45 度）
}
$MaskableScale = 0.8  # maskable 的图形缩放：收进 80% 安全区
$SS = 4               # 超采样倍数

# ---- 绘制 --------------------------------------------------------------

function New-RoundRectPath {
  param([single]$Side, [single]$Rad)
  $d = $Rad * 2
  $p = [System.Drawing.Drawing2D.GraphicsPath]::new()
  $p.AddArc([single]0, [single]0, [single]$d, [single]$d, 180, 90)
  $p.AddArc([single]($Side - $d), [single]0, [single]$d, [single]$d, 270, 90)
  $p.AddArc([single]($Side - $d), [single]($Side - $d), [single]$d, [single]$d, 0, 90)
  $p.AddArc([single]0, [single]($Side - $d), [single]$d, [single]$d, 90, 90)
  $p.CloseFigure()
  return $p
}

<#
  在 4x 画布上绘制，再缩到 $Size。
  -Bleed 满版底色（maskable / apple-touch），否则透明底 + 圆角方。
  -Scale 图形整体缩放（maskable 用 0.8 收进安全区），围绕画布中心缩放。
#>
function New-MarkBitmap {
  param(
    [int]$Size,
    [switch]$Bleed,
    [single]$Scale = 1.0
  )

  $px = $Size * $SS
  $bmp = [System.Drawing.Bitmap]::new($px, $px, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode     = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.PixelOffsetMode   = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
  $g.Clear([System.Drawing.Color]::Transparent)

  $k = [single]($px / $Geo.Grid)   # 1 设计单位 = $k 像素
  $brush = [System.Drawing.SolidBrush]::new($Accent)
  if ($Bleed) {
    $g.FillRectangle($brush, 0, 0, $px, $px)
  } else {
    $path = New-RoundRectPath -Side ([single]$px) -Rad ([single]($Geo.Radius * $k))
    $g.FillPath($brush, $path)
    $path.Dispose()
  }
  $brush.Dispose()

  # 围绕画布中心做图形缩放：把设计坐标映射到「画布中心 + 偏移 * Scale」
  $cx = [single]($px / 2.0)
  $toX = { param([single]$u) $cx + ([single]($u * $k) - $cx) * $Scale }
  $toY = { param([single]$u) $cx + ([single]($u * $k) - $cx) * $Scale }

  # M：一条折线（左竖 → 左斜 → 顶点 → 右斜 → 右竖），圆帽圆拐角
  $penM = [System.Drawing.Pen]::new($Ink, [single]($Geo.MStroke * $k * $Scale))
  $penM.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
  $penM.EndCap   = [System.Drawing.Drawing2D.LineCap]::Round
  $penM.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round
  $mid = ($Geo.MLeft + $Geo.MRight) / 2.0
  $mPts = [System.Drawing.PointF[]]@(
    [System.Drawing.PointF]::new((& $toX $Geo.MLeft),   (& $toY $Geo.MBottom)),
    [System.Drawing.PointF]::new((& $toX $Geo.MLeft),   (& $toY $Geo.MTop)),
    [System.Drawing.PointF]::new((& $toX $mid),         (& $toY $Geo.MVertex)),
    [System.Drawing.PointF]::new((& $toX $Geo.MRight),  (& $toY $Geo.MTop)),
    [System.Drawing.PointF]::new((& $toX $Geo.MRight),  (& $toY $Geo.MBottom))
  )
  $g.DrawLines($penM, $mPts)
  $penM.Dispose()

  # 箭头：竖干 + 45 度两翼（M↓ 的「↓」）
  $penA = [System.Drawing.Pen]::new($Ink, [single]($Geo.AStroke * $k * $Scale))
  $penA.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
  $penA.EndCap   = [System.Drawing.Drawing2D.LineCap]::Round
  $penA.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round
  $g.DrawLine($penA,
    (& $toX $Geo.ArrowX), (& $toY $Geo.ArrowTop),
    (& $toX $Geo.ArrowX), (& $toY $Geo.ArrowTip))
  $headPts = [System.Drawing.PointF[]]@(
    [System.Drawing.PointF]::new((& $toX ($Geo.ArrowX - $Geo.ArrowDX)), (& $toY ($Geo.ArrowTip - $Geo.ArrowDX))),
    [System.Drawing.PointF]::new((& $toX $Geo.ArrowX),                 (& $toY $Geo.ArrowTip)),
    [System.Drawing.PointF]::new((& $toX ($Geo.ArrowX + $Geo.ArrowDX)), (& $toY ($Geo.ArrowTip - $Geo.ArrowDX)))
  )
  $g.DrawLines($penA, $headPts)
  $penA.Dispose()
  $g.Dispose()

  # 4x -> 目标尺寸
  $dst = [System.Drawing.Bitmap]::new($Size, $Size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $gd = [System.Drawing.Graphics]::FromImage($dst)
  $gd.InterpolationMode  = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $gd.PixelOffsetMode    = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $gd.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
  $gd.Clear([System.Drawing.Color]::Transparent)
  $gd.DrawImage($bmp,
    [System.Drawing.Rectangle]::new(0, 0, $Size, $Size),
    0, 0, $bmp.Width, $bmp.Height,
    [System.Drawing.GraphicsUnit]::Pixel)
  $gd.Dispose()
  $bmp.Dispose()

  # 满版图（maskable / apple-touch）必须「实底不透明」：双三次缩放在位图最外圈会采到
  # 画布外的透明像素，留下 1px 半透明边（iOS 会画成发丝黑边、Android 会在自适应裁切后露底）。
  # 把结果再 SourceOver 压到一层品牌底色上，alpha 一律回到 255，边缘颜色也归位。
  if ($Bleed) {
    $flat = [System.Drawing.Bitmap]::new($Size, $Size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $gf = [System.Drawing.Graphics]::FromImage($flat)
    $gf.CompositingMode = [System.Drawing.Drawing2D.CompositingMode]::SourceOver
    $gf.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
    $gf.Clear($Accent)
    $gf.DrawImage($dst, 0, 0, $Size, $Size)
    $gf.Dispose()
    $dst.Dispose()
    $dst = $flat
  }

  return $dst
}

# ---- 落盘 + 读回自检 ----------------------------------------------------

$script:Failures = 0

function Save-MarkPng {
  param(
    [int]$Size,
    [string]$Name,
    [switch]$Bleed,
    [single]$Scale = 1.0
  )

  $bmp = New-MarkBitmap -Size $Size -Bleed:$Bleed -Scale $Scale
  $path = Join-Path $Out $Name
  $bmp.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()

  $check = Assert-Image -Path $path -ExpectW $Size -ExpectH $Size

  # 透明度口径也验掉：满版图（maskable / apple-touch）四角必须不透明，
  # 透明底图（192/512）四角必须完全透明 —— 否则 iOS 会在主屏上画黑角。
  $probe = [System.Drawing.Bitmap]::new($path)
  $alphas = @(
    $probe.GetPixel(0, 0).A,
    $probe.GetPixel($Size - 1, 0).A,
    $probe.GetPixel(0, $Size - 1).A,
    $probe.GetPixel($Size - 1, $Size - 1).A
  )
  $probe.Dispose()
  $allOpaque = (($alphas | Where-Object { $_ -eq 255 }).Count -eq 4)
  $allClear = (($alphas | Where-Object { $_ -eq 0 }).Count -eq 4)
  $alphaOk = $true
  if ($Bleed -and -not $allOpaque) { $alphaOk = $false }
  if (-not $Bleed -and -not $allClear) { $alphaOk = $false }
  if (-not $alphaOk) {
    $script:Failures++
    Write-Host ("    四角透明度不符（期望 {0}）：实际 {1}" -f $(if ($Bleed) { "不透明" } else { "透明" }), ($alphas -join "/")) -ForegroundColor Red
  }

  $len = (Get-Item $path).Length
  $status = "尺寸 + 透明度自检通过"
  if (-not $check.Ok) { $status = "尺寸不符" }
  if (-not $alphaOk) { $status = "透明度不符" }
  "  {0,-22} {1,4}x{2,-4} {3,7:N0} B   {4}" -f $Name, $check.W, $check.H, $len, $status
}

function Assert-Image {
  param([string]$Path, [int]$ExpectW, [int]$ExpectH)
  $img = [System.Drawing.Image]::FromFile($Path)
  $w = $img.Width
  $h = $img.Height
  $img.Dispose()
  $ok = ($w -eq $ExpectW -and $h -eq $ExpectH)
  if (-not $ok) {
    $script:Failures++
    Write-Host ("    尺寸不符：期望 {0}x{1}，实际 {2}x{3}" -f $ExpectW, $ExpectH, $w, $h) -ForegroundColor Red
  }
  return [pscustomobject]@{ W = $w; H = $h; Ok = $ok }
}

<#
  ICO 帧用 32bpp BMP（BITMAPINFOHEADER + BGRA + 全 0 AND 掩码），不用 PNG-in-ICO：
  PNG 帧只有 256x256 那一档被普遍识别，16/32/48 塞 PNG 会让一部分老解码器
  （含 .NET 自己的 System.Drawing.Icon）直接报「范围超过数组结尾」。
#>
function Save-Ico {
  param([int[]]$Sizes, [string]$Name)

  $frames = New-Object System.Collections.Generic.List[object]
  foreach ($size in $Sizes) {
    $bmp = New-MarkBitmap -Size $size
    $rect = [System.Drawing.Rectangle]::new(0, 0, $size, $size)
    $locked = $bmp.LockBits($rect, [System.Drawing.Imaging.ImageLockMode]::ReadOnly, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $stride = $locked.Stride
    $rowBytes = $size * 4
    $pixels = New-Object "byte[]" ($stride * $size)
    [System.Runtime.InteropServices.Marshal]::Copy($locked.Scan0, $pixels, 0, $pixels.Length)
    $bmp.UnlockBits($locked)
    $bmp.Dispose()

    # AND 掩码每行按 32 位对齐；32bpp 自带 alpha，掩码全 0 即可
    $maskStride = [int]([Math]::Floor(($size + 31) / 32) * 4)
    $mask = New-Object "byte[]" ($maskStride * $size)

    $ms = New-Object System.IO.MemoryStream
    $fw = New-Object System.IO.BinaryWriter $ms
    # ICO 里 XOR 位图与 AND 掩码连续存放，BITMAPINFOHEADER 的高度要写两倍
    $fw.Write([UInt32]40)
    $fw.Write([Int32]$size)
    $fw.Write([Int32]($size * 2))
    $fw.Write([UInt16]1)
    $fw.Write([UInt16]32)
    $fw.Write([UInt32]0)
    $fw.Write([UInt32]($rowBytes * $size))
    $fw.Write([Int32]0)
    $fw.Write([Int32]0)
    $fw.Write([UInt32]0)
    $fw.Write([UInt32]0)
    for ($y = $size - 1; $y -ge 0; $y--) { $fw.Write($pixels, $y * $stride, $rowBytes) }
    $fw.Write($mask)
    $fw.Flush()
    $frames.Add([pscustomobject]@{ Size = $size; Bytes = $ms.ToArray() })
    $fw.Dispose()
    $ms.Dispose()
  }

  $path = Join-Path $Out $Name
  $fs = [System.IO.File]::Create($path)
  $bw = New-Object System.IO.BinaryWriter $fs
  $bw.Write([UInt16]0)               # reserved
  $bw.Write([UInt16]1)               # type = 1 图标
  $bw.Write([UInt16]$frames.Count)   # 帧数

  $offset = 6 + 16 * $frames.Count
  foreach ($f in $frames) {
    $bw.Write([byte]$f.Size)
    $bw.Write([byte]$f.Size)
    $bw.Write([byte]0)               # 调色板数
    $bw.Write([byte]0)               # reserved
    $bw.Write([UInt16]1)             # color planes
    $bw.Write([UInt16]32)            # bpp
    $bw.Write([UInt32]$f.Bytes.Length)
    $bw.Write([UInt32]$offset)
    $offset += $f.Bytes.Length
  }
  foreach ($f in $frames) { $bw.Write($f.Bytes) }
  $bw.Flush()
  $bw.Dispose()
  $fs.Dispose()

  # 自检：直接解析 ICO 目录，再让 System.Drawing 真解一遍，确认每帧都在且可解码
  $bytes = [System.IO.File]::ReadAllBytes($path)
  $count = [BitConverter]::ToUInt16($bytes, 4)
  $listed = @()
  for ($i = 0; $i -lt $count; $i++) {
    $entry = 6 + 16 * $i
    $listed += [int]$bytes[$entry]
  }
  $listed = $listed | Sort-Object
  $expect = $Sizes | Sort-Object
  $framOk = (($listed -join ",") -eq ($expect -join ","))

  $check = Assert-Ico -Path $path
  if (-not $framOk) {
    $script:Failures++
    Write-Host ("    ICO 帧不符：期望 {0}，实际 {1}" -f ($expect -join "/"), ($listed -join "/")) -ForegroundColor Red
  }
  $status = "尺寸自检通过"
  if (-not ($framOk -and $check)) { $status = "自检失败" }
  "  {0,-22} {1,-13} {2,7:N0} B   {3}" -f $Name, ($listed -join "/"), $bytes.Length, $status
}

<#
  用 System.Drawing.Icon 逐帧解一遍：这不是为了量尺寸，而是确认解码器不炸
  （PNG-in-ICO 在这步就会报错，能提前发现「浏览器打得开、桌面读不出」的坏文件）。
#>
function Assert-Ico {
  param([string]$Path)
  try {
    foreach ($s in @(16, 32, 48)) {
      $ico = [System.Drawing.Icon]::new($Path, $s, $s)
      if ($ico.Width -ne $s) { throw "帧 {0} 解出宽度 {1}" -f $s, $ico.Width }
      $ico.Dispose()
    }
    return $true
  } catch {
    $script:Failures++
    Write-Host ("    ICO 解码失败：{0}" -f $_.Exception.Message) -ForegroundColor Red
    return $false
  }
}

# ---- 主流程 ------------------------------------------------------------

Write-Host ""
Write-Host "墨匣 XNote 图标生成器（GDI+ · 4x 超采样）" -ForegroundColor Cyan
Write-Host ("输出目录：{0}" -f $Out) -ForegroundColor DarkGray
Write-Host ("几何：32 网格 / 圆角 {0} / M 笔画 {1} / 箭头 {2} —— 与 web/icons/icon.svg 同构" -f $Geo.Radius, $Geo.MStroke, $Geo.AStroke) -ForegroundColor DarkGray
Write-Host ""

Save-MarkPng -Size 192 -Name "icon-192.png"
Save-MarkPng -Size 512 -Name "icon-512.png"
Save-MarkPng -Size 512 -Name "icon-maskable-512.png" -Bleed -Scale $MaskableScale
Save-MarkPng -Size 180 -Name "apple-touch-icon.png" -Bleed
Save-Ico -Sizes @(16, 32, 48) -Name "favicon.ico"

Write-Host ""
if ($script:Failures -gt 0) {
  Write-Host ("有 {0} 项自检未通过，产物不可用。" -f $script:Failures) -ForegroundColor Red
  exit 1
}
Write-Host "全部产物的尺寸与透明度自检通过。图形口径来自 web/icons/icon.svg —— 改形状请先改 SVG 再重跑。" -ForegroundColor DarkGray
Write-Host "完成。" -ForegroundColor Green

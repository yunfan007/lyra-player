# Lyra 图标生成器
# 用法：pwsh -File scripts/make-icon.ps1
# 输入：assets/icon-src/lyra-mark.png（1024 母版：深色底 + 琥珀金里拉琴）
# 产物：assets/icon.ico（7 档）、assets/icon.png（1024 运行期图标）
#
# 路径纪律：先切到仓库根，之后所有项目内路径都写成相对路径。
# 做法：大尺寸直接用母版，按 20% 圆角裁掉四角（Windows 不平滑图标的方角在白底上很扎眼）；
# 小尺寸（<=48）先把金色琴体从深底抠出来，再重新排到按尺寸重绘的圆角底板上，
# 这样 16~32px 不会糊成一整块金色，琴形和星点还能辨认。

Add-Type -AssemblyName System.Drawing

$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
Set-Location -LiteralPath $repoRoot
$buildDir = 'assets'
$srcPath = Join-Path $buildDir 'icon-src\lyra-mark.png'
$icoPath = Join-Path $buildDir 'icon.ico'
$pngPath = Join-Path $buildDir 'icon.png'

if (-not (Test-Path -LiteralPath $srcPath)) { throw "缺少图标母版：$srcPath" }

$C = [System.Drawing.Color]
$bgTop = $C::FromArgb(255, 32, 36, 46)
$bgBottom = $C::FromArgb(255, 10, 11, 15)
$tileRadius = 0.2

# 生成圆角矩形路径；$r 是相对比例，实际直径取短边的 r*2，避免小图时圆角比例失调。
function New-RoundedRectPath {
  param([single]$x, [single]$y, [single]$w, [single]$h, [single]$r)
  $p = New-Object System.Drawing.Drawing2D.GraphicsPath
  $d = [Math]::Min($r * 2, [Math]::Min($w, $h))
  $p.AddArc($x, $y, $d, $d, 180, 90)
  $p.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
  $p.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
  $p.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
  $p.CloseFigure()
  return ,$p
}

# 从母版里“抠”出金色琴体：按亮度生成 alpha，再按 alpha 包围盒裁切，供小尺寸重排。
function Get-KeyedGlyph {
  param([string]$Path, [int]$Work = 640)

  $art = [System.Drawing.Bitmap]::FromFile($Path)
  $small = New-Object System.Drawing.Bitmap($Work, $Work, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($small)
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.DrawImage($art, 0, 0, $Work, $Work)
  $g.Dispose(); $art.Dispose()

  $rect = New-Object System.Drawing.Rectangle(0, 0, $Work, $Work)
  $data = $small.LockBits($rect, [System.Drawing.Imaging.ImageLockMode]::ReadWrite, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $buf = New-Object byte[] ($Work * $Work * 4)
  [System.Runtime.InteropServices.Marshal]::Copy($data.Scan0, $buf, 0, $buf.Length)
  $minX = $Work; $maxX = 0; $minY = $Work; $maxY = 0
  for ($y = 0; $y -lt $Work; $y++) {
    $row = $y * $Work
    for ($x = 0; $x -lt $Work; $x++) {
      $i = ($row + $x) * 4
      $lum = 0.299 * $buf[$i + 2] + 0.587 * $buf[$i + 1] + 0.114 * $buf[$i]
      $a = [Math]::Min(1.0, [Math]::Max(0.0, ($lum - 70) / 55))
      $buf[$i + 3] = [byte]($a * 255)
      if ($a -gt 0.35) {
        if ($x -lt $minX) { $minX = $x }
        if ($x -gt $maxX) { $maxX = $x }
        if ($y -lt $minY) { $minY = $y }
        if ($y -gt $maxY) { $maxY = $y }
      }
    }
  }
  [System.Runtime.InteropServices.Marshal]::Copy($buf, 0, $data.Scan0, $buf.Length)
  $small.UnlockBits($data)

  $pad = [int]($Work * 0.012)
  $cropX = [Math]::Max(0, $minX - $pad)
  $cropY = [Math]::Max(0, $minY - $pad)
  $cropW = [Math]::Min($Work - $cropX, ($maxX - $minX) + $pad * 2)
  $cropH = [Math]::Min($Work - $cropY, ($maxY - $minY) + $pad * 2)
  $glyph = New-Object System.Drawing.Bitmap($cropW, $cropH, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $gg = [System.Drawing.Graphics]::FromImage($glyph)
  $gg.DrawImage($small, (New-Object System.Drawing.Rectangle(0, 0, $cropW, $cropH)), (New-Object System.Drawing.Rectangle($cropX, $cropY, $cropW, $cropH)), [System.Drawing.GraphicsUnit]::Pixel)
  $gg.Dispose()
  $small.Dispose()
  return $glyph
}

$script:glyph = $null
$script:artSource = [System.Drawing.Bitmap]::FromFile($srcPath)

# >=64px 直接用母版（细节已经够）；更小的尺寸重绘底板 + 重排琴体，保证轮廓清楚。
function Draw-LyraTile {
  param([int]$Size)

  $bmp = New-Object System.Drawing.Bitmap($Size, $Size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
  $g.Clear([System.Drawing.Color]::Transparent)

  if ($Size -ge 64) {
    $clip = New-RoundedRectPath 0 0 $Size $Size ([single]($Size * $tileRadius))
    $g.SetClip($clip)
    $g.DrawImage($script:artSource, (New-Object System.Drawing.Rectangle(0, 0, $Size, $Size)))
    $g.ResetClip()
    $clip.Dispose()
  } else {
    $tile = New-RoundedRectPath 0 0 $Size $Size ([single]($Size * $tileRadius))
    $brush = [System.Drawing.Drawing2D.LinearGradientBrush]::new(
      [System.Drawing.PointF]::new(0, 0),
      [System.Drawing.PointF]::new([single]$Size, [single]$Size),
      $bgTop, $bgBottom)
    $g.FillPath($brush, $tile)
    $brush.Dispose()
    $tile.Dispose()

    if ($null -eq $script:glyph) { $script:glyph = Get-KeyedGlyph $srcPath }
    $ratio = $script:glyph.Height / $script:glyph.Width
    $maxW = $Size * 0.74
    $maxH = $Size * 0.72
    $gw = $maxW
    $gh = $gw * $ratio
    if ($gh -gt $maxH) { $gh = $maxH; $gw = $gh / $ratio }
    $dx = ($Size - $gw) / 2
    $dy = $Size * 0.88 - $gh
    $g.DrawImage($script:glyph, (New-Object System.Drawing.RectangleF([single]$dx, [single]$dy, [single]$gw, [single]$gh)))
  }

  $g.Dispose()
  return $bmp
}

# 生成 ICO 里的 BMP 条目：BITMAPINFOHEADER + 自下而上的 BGRA 行 + 全 0 AND 掩码。
# 高度写 h*2 是 ICO 的历史约定（XOR 图 + AND 掩码各占一份）。
function Get-IconDib {
  param([System.Drawing.Bitmap]$Bitmap)
  $w = $Bitmap.Width; $h = $Bitmap.Height
  $ms = New-Object System.IO.MemoryStream
  $bw = New-Object System.IO.BinaryWriter($ms)
  $bw.Write([uint32]40); $bw.Write([int32]$w); $bw.Write([int32]($h * 2))
  $bw.Write([uint16]1); $bw.Write([uint16]32); $bw.Write([uint32]0)
  $bw.Write([uint32]($w * $h * 4))
  $bw.Write([int32]0); $bw.Write([int32]0); $bw.Write([uint32]0); $bw.Write([uint32]0)
  $rect = New-Object System.Drawing.Rectangle(0, 0, $w, $h)
  $data = $Bitmap.LockBits($rect, [System.Drawing.Imaging.ImageLockMode]::ReadOnly, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $buf = New-Object byte[] ($w * $h * 4)
  [System.Runtime.InteropServices.Marshal]::Copy($data.Scan0, $buf, 0, $buf.Length)
  $Bitmap.UnlockBits($data)
  $stride = $w * 4
  for ($y = $h - 1; $y -ge 0; $y--) { $bw.Write($buf, $y * $stride, $stride) }
  $maskStride = [int]([Math]::Floor(($w + 31) / 32) * 4)
  $zeros = New-Object byte[] ($maskStride * $h)
  $bw.Write($zeros, 0, $zeros.Length)
  $bw.Flush()
  $bytes = $ms.ToArray()
  $bw.Dispose(); $ms.Dispose()
  return ,$bytes
}

function Get-IconPng {
  param([System.Drawing.Bitmap]$Bitmap)
  $ms = New-Object System.IO.MemoryStream
  $Bitmap.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
  $bytes = $ms.ToArray()
  $ms.Dispose()
  return ,$bytes
}

# 手工拼 ICO 容器：6 字节头 + 每档 16 字节目录项 + 图像数据依次排列。
# 256 档必须存 PNG（BMP 条目在 256 上兼容性差），其余存 DIB。
function Write-Ico {
  param([string]$Path, [int[]]$Sizes)
  $images = @()
  foreach ($s in $Sizes) {
    $bmp = Draw-LyraTile $s
    if ($s -ge 256) { $data = Get-IconPng $bmp } else { $data = Get-IconDib $bmp }
    $images += [pscustomobject]@{ Size = $s; Data = $data }
    $bmp.Dispose()
  }
  $fs = [System.IO.File]::Create($Path)
  $bw = New-Object System.IO.BinaryWriter($fs)
  $bw.Write([uint16]0); $bw.Write([uint16]1); $bw.Write([uint16]$images.Count)
  $offset = 6 + 16 * $images.Count
  foreach ($img in $images) {
    $dim = if ($img.Size -ge 256) { 0 } else { $img.Size }
    $bw.Write([byte]$dim); $bw.Write([byte]$dim)
    $bw.Write([byte]0); $bw.Write([byte]0)
    $bw.Write([uint16]1); $bw.Write([uint16]32)
    $bw.Write([uint32]$img.Data.Length); $bw.Write([uint32]$offset)
    $offset += $img.Data.Length
  }
  foreach ($img in $images) { $bw.Write([byte[]]$img.Data) }
  $bw.Flush(); $bw.Dispose(); $fs.Dispose()
  return (Get-Item $Path).Length
}

$icoBytes = Write-Ico $icoPath @(16, 24, 32, 48, 64, 128, 256)
$big = Draw-LyraTile 1024
$big.Save($pngPath, [System.Drawing.Imaging.ImageFormat]::Png)
$big.Dispose()

# 托盘图标：Windows 托盘要 PNG（nativeImage 不认 ICO），按 100% / 200% 缩放各出一张
foreach ($s in 16, 32) {
  $tray = Draw-LyraTile $s
  $tray.Save((Join-Path $buildDir "tray-$s.png"), [System.Drawing.Imaging.ImageFormat]::Png)
  $tray.Dispose()
}

$script:artSource.Dispose()
if ($script:glyph) { $script:glyph.Dispose() }
"icon.ico  $icoBytes B"
"icon.png  $((Get-Item $pngPath).Length) B"
"tray png  16/32 已写入 assets/"

# 构建 Rust 安装器，并把便携版 exe 压成 zip。
# 用法：
#   pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/build-installer.ps1
#   pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/build-installer.ps1 -SkipCargo
#   pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/build-installer.ps1 -SkipPortable
#
# 路径纪律：脚本先切到 code/，之后所有项目内路径都写成相对路径；
# 只有定位脚本根目录时才使用 $PSScriptRoot。
[CmdletBinding()]
param(
  [string]$Payload = "",
  [string]$Output = "",
  [switch]$SkipCargo,
  [switch]$SkipPortable
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Push-Location -LiteralPath $root

try {
  $base = (Get-Location).Path
  $docRoot = if (Test-Path -LiteralPath "README.md") { "." } else { ".." }
  $version = (Get-Content -LiteralPath "package.json" -Raw | ConvertFrom-Json).version

  # 参数允许传绝对路径；进入脚本后统一折算成相对路径，再交给子进程。
  if (-not $Payload) {
    $Payload = "release\win-unpacked"
  } else {
    $Payload = [System.IO.Path]::GetRelativePath($base, $Payload)
  }
  if (-not $Output) {
    $Output = "release\Lyra-$version-Setup.exe"
  } else {
    $Output = [System.IO.Path]::GetRelativePath($base, $Output)
  }

  if (-not (Test-Path -LiteralPath $Payload)) {
    throw "找不到应用目录：$Payload。先运行 electron-builder --win（会生成 release\win-unpacked）。"
  }

  if (-not $SkipCargo) {
    Write-Host "==> 编译 Rust 安装器"
    & cargo build --release --manifest-path "installer\Cargo.toml"
    if ($LASTEXITCODE -ne 0) { throw "cargo build 失败" }
  }

  $setup = "installer\target\release\lyra-setup.exe"
  $uninstall = "installer\target\release\lyra-uninstall.exe"
  $pack = "installer\target\release\lyra-pack.exe"
  foreach ($file in @($setup, $uninstall, $pack)) {
    if (-not (Test-Path -LiteralPath $file)) { throw "缺少构建产物：$file" }
  }

  Write-Host "==> 打包安装器"
  & $pack --base $setup --payload $Payload --uninstaller $uninstall --output $Output
  if ($LASTEXITCODE -ne 0) { throw "lyra-pack 失败" }

  if (-not $SkipPortable) {
    $portableExe = "release\Lyra-$version-portable-x64.exe"
    $portableZip = "release\Lyra-$version-portable-x64.zip"
    if (Test-Path -LiteralPath $portableExe) {
      Write-Host "==> 打包便携版 zip"
      $stage = Join-Path ([System.IO.Path]::GetTempPath()) ("lyra-portable-" + [guid]::NewGuid().ToString("N"))
      New-Item -ItemType Directory -Path $stage | Out-Null
      try {
        Copy-Item -LiteralPath $portableExe -Destination $stage
        Copy-Item -LiteralPath (Join-Path $docRoot "README.md") -Destination $stage
        Copy-Item -LiteralPath (Join-Path $docRoot "LICENSE.md") -Destination $stage
        if (Test-Path -LiteralPath $portableZip) { Remove-Item -LiteralPath $portableZip -Force }
        Compress-Archive -Path (Join-Path $stage "*") -DestinationPath $portableZip -CompressionLevel Optimal
      } finally {
        Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
      }
      Get-FileHash -Algorithm SHA256 -LiteralPath $portableZip |
        ForEach-Object { [pscustomobject]@{ Path = $portableZip; Hash = $_.Hash } }
    } else {
      Write-Warning "未找到便携版 exe：$portableExe，跳过 zip。"
    }
  }

  $item = Get-Item -LiteralPath $Output
  $hash = Get-FileHash -Algorithm SHA256 -LiteralPath $Output
  Write-Host ""
  Write-Host "安装器：$Output"
  Write-Host "大小：  $($item.Length) 字节"
  Write-Host "SHA256：$($hash.Hash)"
} finally {
  Pop-Location
}

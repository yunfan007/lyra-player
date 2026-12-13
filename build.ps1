#requires -Version 7.0
<#
.SYNOPSIS
    Lyra 构建脚本：可选编译 C++ 原生模块、Electron 应用、Rust 安装器和 LaTeX 文档，也可以一次构建完整安装包。

.DESCRIPTION
    不传任务参数时进入交互菜单；传了任务参数则按参数执行。
    -Package 会自动补齐它依赖的步骤（依赖安装、C++ 原生模块、Electron 应用、Rust 安装器）。

.PARAMETER All
    全部执行：依赖、C++、Electron、Rust 安装器、安装包/便携包、LaTeX 文档。

.PARAMETER Deps
    只安装 npm 依赖（npm ci，含 Electron 原生依赖重建）。

.PARAMETER Native
    编译 code/native 下的 C++ Node-API 模块。

.PARAMETER App
    编译 Electron 应用；默认先跑 typecheck 与 lint。

.PARAMETER Installer
    编译 installer/ 下的 Rust 安装器与打包器。

.PARAMETER Package
    构建安装版与便携版；自动补齐依赖、C++、Electron 和 Rust 安装器。

.PARAMETER Docs
    用 XeLaTeX 编译 latex/ 下的三份文档，输出到 release/docs。

.PARAMETER Clean
    构建前清理 code/node_modules、out、release、native/build、installer/target。
    单独使用 -Clean 时只清理，不构建。

.PARAMETER SkipChecks
    App 步骤跳过 typecheck 与 lint，只跑 build。适合已经单独跑过门禁的重复构建。

.PARAMETER KeepIntermediate
    打包完成后保留 code/release（win-unpacked、便携 exe 等中间物）。

.PARAMETER NoPause
    结束后不等待回车，方便在 CI 或其他脚本里调用。

.EXAMPLE
    .\build.ps1
    打开交互菜单，选择要编译的步骤。

.EXAMPLE
    .\build.ps1 -All -NoPause
    一次完成依赖、C++、Electron、Rust 安装器、安装包和文档。

.EXAMPLE
    .\build.ps1 -Native -App
    只编译 C++ 原生模块和 Electron 应用，自动补装依赖。

.EXAMPLE
    .\build.ps1 -Package -KeepIntermediate
    构建两个发行包，并保留 code/release 里的中间产物。

.EXAMPLE
    .\build.ps1 -Docs
    只重新编译 LaTeX 文档。

.EXAMPLE
    .\build.ps1 -Clean -All -NoPause
    先清理，再从零完整构建。
#>
[CmdletBinding()]
param(
    [switch]$All,
    [switch]$Deps,
    [switch]$Native,
    [switch]$App,
    [switch]$Installer,
    [switch]$Package,
    [switch]$Docs,
    [switch]$Clean,
    [switch]$SkipChecks,
    [switch]$KeepIntermediate,
    [switch]$NoPause
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# ---------------------------------------------------------------------------
# 路径与基础工具
# ---------------------------------------------------------------------------

# 脚本既可以放在仓库根，也可以放在 code/scripts；向上找到含 code/package.json 的目录。
$script:ProjectRoot = $PSScriptRoot
while ($script:ProjectRoot -and -not (Test-Path -LiteralPath (Join-Path $script:ProjectRoot 'code\package.json'))) {
    $parent = Split-Path -Parent $script:ProjectRoot
    if (-not $parent -or $parent -eq $script:ProjectRoot) {
        throw "找不到项目根目录：从 $PSScriptRoot 向上没有找到 code\package.json。"
    }
    $script:ProjectRoot = $parent
}

$script:CodeDir = Join-Path $script:ProjectRoot 'code'
$script:ReleaseDir = Join-Path $script:ProjectRoot 'release'
$script:LatexDir = Join-Path $script:ProjectRoot 'latex'
$script:PackageJson = Join-Path $script:CodeDir 'package.json'
$script:Version = (Get-Content -LiteralPath $script:PackageJson -Raw | ConvertFrom-Json).version

function Write-Section {
    param([string]$Title)
    Write-Host ''
    Write-Host ('=' * 72) -ForegroundColor DarkCyan
    Write-Host "  $Title" -ForegroundColor Cyan
    Write-Host ('=' * 72) -ForegroundColor DarkCyan
}

function Write-Step {
    param([string]$Message)
    Write-Host ''
    Write-Host "==> $Message" -ForegroundColor Yellow
}

function Get-RequiredCommand {
    param([string]$Name)
    $command = Get-Command $Name -ErrorAction SilentlyContinue
    if (-not $command) {
        throw "找不到命令 '$Name'。请先安装并把它加入 PATH。"
    }
    return $command.Source
}

function Invoke-External {
    param(
        [Parameter(Mandatory = $true)][string]$FilePath,
        [string[]]$Arguments = @(),
        [Parameter(Mandatory = $true)][string]$WorkingDirectory
    )

    if (-not (Test-Path -LiteralPath $WorkingDirectory)) {
        throw "工作目录不存在：$WorkingDirectory"
    }

    Push-Location -LiteralPath $WorkingDirectory
    try {
        & $FilePath @Arguments
        if ($LASTEXITCODE -ne 0) {
            $display = "$FilePath $($Arguments -join ' ')"
            throw "命令失败（退出码 $LASTEXITCODE）：$display"
        }
    } finally {
        Pop-Location
    }
}

function Remove-BuildPath {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path)) { return }
    Write-Host "  删除 $Path" -ForegroundColor DarkGray
    Remove-Item -LiteralPath $Path -Recurse -Force -ErrorAction Stop
}

function Format-Bytes {
    param([long]$Bytes)
    if ($Bytes -ge 1GB) { return ('{0:N2} GB' -f ($Bytes / 1GB)) }
    if ($Bytes -ge 1MB) { return ('{0:N2} MB' -f ($Bytes / 1MB)) }
    if ($Bytes -ge 1KB) { return ('{0:N2} KB' -f ($Bytes / 1KB)) }
    return "$Bytes B"
}

function Show-Artifact {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path)) { return }
    $item = Get-Item -LiteralPath $Path
    $hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $Path).Hash
    Write-Host ('  {0}' -f $item.Name) -ForegroundColor Green
    Write-Host ('    大小：{0}（{1} 字节）' -f (Format-Bytes $item.Length), $item.Length)
    Write-Host ('    SHA256：{0}' -f $hash)
}

# ---------------------------------------------------------------------------
# 任务实现
# ---------------------------------------------------------------------------

function Invoke-Deps {
    Write-Step '安装 npm 依赖（npm ci）'
    $npm = Get-RequiredCommand 'npm'
    Invoke-External -FilePath $npm -Arguments @('ci') -WorkingDirectory $script:CodeDir
}

function Invoke-Native {
    Write-Step '编译 C++ 原生模块'
    $npm = Get-RequiredCommand 'npm'
    Invoke-External -FilePath $npm -Arguments @('run', 'build:native') -WorkingDirectory $script:CodeDir
}

function Invoke-App {
    Write-Step '编译 Electron 应用'
    $npm = Get-RequiredCommand 'npm'

    if (-not $SkipChecks) {
        Invoke-External -FilePath $npm -Arguments @('run', 'typecheck') -WorkingDirectory $script:CodeDir
        Invoke-External -FilePath $npm -Arguments @('run', 'lint') -WorkingDirectory $script:CodeDir
    } else {
        Write-Host '  已跳过 typecheck 与 lint（-SkipChecks）' -ForegroundColor DarkYellow
    }

    Invoke-External -FilePath $npm -Arguments @('run', 'build') -WorkingDirectory $script:CodeDir
}

function Invoke-Installer {
    Write-Step '编译 Rust 安装器'
    $cargo = Get-RequiredCommand 'cargo'
    $manifest = Join-Path $script:CodeDir 'installer\Cargo.toml'
    Invoke-External -FilePath $cargo -Arguments @('build', '--release', '--manifest-path', $manifest) -WorkingDirectory $script:CodeDir
}

function Invoke-Package {
    Write-Step '构建安装版与便携版'

    # electron-builder 的输出目录；先清掉，避免旧 win-unpacked 混进新安装包。
    $builderRelease = Join-Path $script:CodeDir 'release'
    Remove-BuildPath $builderRelease

    $npx = Get-RequiredCommand 'npx'
    Invoke-External -FilePath $npx -Arguments @('electron-builder', '--win') -WorkingDirectory $script:CodeDir

    $winUnpacked = Join-Path $builderRelease 'win-unpacked'
    if (-not (Test-Path -LiteralPath (Join-Path $winUnpacked 'Lyra.exe'))) {
        throw "electron-builder 没有生成 win-unpacked：$winUnpacked"
    }

    # Rust 安装器在 Invoke-Installer 里已经编译过；这里跳过 cargo，只做打包。
    $installerScript = Join-Path $script:CodeDir 'scripts\build-installer.ps1'
    $pwsh = Get-RequiredCommand 'pwsh'
    Invoke-External -FilePath $pwsh -Arguments @(
        '-NoProfile',
        '-ExecutionPolicy', 'Bypass',
        '-File', $installerScript,
        '-SkipCargo'
    ) -WorkingDirectory $script:CodeDir

    $setup = Join-Path $builderRelease "Lyra-$script:Version-Setup.exe"
    $zip = Join-Path $builderRelease "Lyra-$script:Version-portable-x64.zip"
    foreach ($file in @($setup, $zip)) {
        if (-not (Test-Path -LiteralPath $file)) {
            throw "打包结果缺失：$file"
        }
    }

    New-Item -ItemType Directory -Path $script:ReleaseDir -Force | Out-Null
    Copy-Item -LiteralPath $setup -Destination $script:ReleaseDir -Force
    Copy-Item -LiteralPath $zip -Destination $script:ReleaseDir -Force

    Write-Host ''
    Write-Host '发行包已写入 release：' -ForegroundColor Green
    Show-Artifact (Join-Path $script:ReleaseDir "Lyra-$script:Version-Setup.exe")
    Show-Artifact (Join-Path $script:ReleaseDir "Lyra-$script:Version-portable-x64.zip")

    if (-not $KeepIntermediate) {
        Write-Host ''
        Write-Host '清理 code/release 中间物（需要保留请加 -KeepIntermediate）' -ForegroundColor DarkGray
        Remove-BuildPath $builderRelease
    }
}

function Invoke-Docs {
    Write-Step '编译 LaTeX 文档'

    if (-not (Test-Path -LiteralPath $script:LatexDir)) {
        throw "找不到 LaTeX 源目录：$script:LatexDir"
    }

    $xelatex = Get-RequiredCommand 'xelatex'
    $docsOut = Join-Path $script:ReleaseDir 'docs'
    New-Item -ItemType Directory -Path $docsOut -Force | Out-Null

    $texFiles = @(Get-ChildItem -LiteralPath $script:LatexDir -Filter '*.tex' -File | Sort-Object Name)
    if ($texFiles.Count -eq 0) {
        throw "latex/ 下没有 .tex 文件。"
    }

    $tempOut = Join-Path ([System.IO.Path]::GetTempPath()) ('lyra-docs-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $tempOut | Out-Null

    try {
        foreach ($tex in $texFiles) {
            Write-Host "  编译 $($tex.Name)" -ForegroundColor Gray

            # 两遍：第一遍生成 aux/toc，第二遍把目录与交叉引用写进 PDF。
            for ($pass = 1; $pass -le 2; $pass++) {
                Push-Location -LiteralPath $script:LatexDir
                try {
                    & $xelatex `
                        '-interaction=nonstopmode' `
                        '-halt-on-error' `
                        '-file-line-error' `
                        "-output-directory=$tempOut" `
                        $tex.Name
                    if ($LASTEXITCODE -ne 0) {
                        throw "XeLaTeX 编译失败：$($tex.Name)（第 $pass 遍）"
                    }
                } finally {
                    Pop-Location
                }
            }

            $pdf = Join-Path $tempOut ($tex.BaseName + '.pdf')
            if (-not (Test-Path -LiteralPath $pdf)) {
                throw "XeLaTeX 没有生成 PDF：$pdf"
            }
            Copy-Item -LiteralPath $pdf -Destination (Join-Path $docsOut ($tex.BaseName + '.pdf')) -Force
            Write-Host "    -> $(Join-Path $docsOut ($tex.BaseName + '.pdf'))" -ForegroundColor DarkGray
        }
    } finally {
        Remove-Item -LiteralPath $tempOut -Recurse -Force -ErrorAction SilentlyContinue
    }

    Write-Host ''
    Write-Host "文档已输出到 $docsOut" -ForegroundColor Green
}

function Invoke-Clean {
    Write-Step '清理构建中间物'
    foreach ($path in @(
        (Join-Path $script:CodeDir 'node_modules'),
        (Join-Path $script:CodeDir 'out'),
        (Join-Path $script:CodeDir 'release'),
        (Join-Path $script:CodeDir 'native\build'),
        (Join-Path $script:CodeDir 'installer\target')
    )) {
        Remove-BuildPath $path
    }
    Write-Host '清理完成（release/ 下的最终发行包未删除）' -ForegroundColor Green
}

# ---------------------------------------------------------------------------
# 交互菜单
# ---------------------------------------------------------------------------

function Read-Menu {
    while ($true) {
        # 每一轮都从空选择开始，避免上一次非法输入残留已选中的编号。
        $script:MenuDeps = $false
        $script:MenuNative = $false
        $script:MenuApp = $false
        $script:MenuInstaller = $false
        $script:MenuPackage = $false
        $script:MenuDocs = $false
        $script:MenuAll = $false
        $script:MenuClean = $false

        Write-Section "Lyra 构建脚本 · 版本 $script:Version"
        Write-Host '  1) 安装依赖（npm ci）'
        Write-Host '  2) 编译 C++ 原生模块'
        Write-Host '  3) 编译 Electron 应用（typecheck + lint + build）'
        Write-Host '  4) 编译 Rust 安装器'
        Write-Host '  5) 构建安装版 + 便携版'
        Write-Host '  6) 编译 LaTeX 文档'
        Write-Host '  7) 全部：依赖 + C++ + 应用 + 安装器 + 安装包 + 文档'
        Write-Host '  8) 清理构建中间物'
        Write-Host '  0) 退出'
        Write-Host ''
        $raw = Read-Host '输入编号（可多选，如 2,3,5；直接回车退出）'

        if ([string]::IsNullOrWhiteSpace($raw)) { return $false }

        $picked = @($raw -split '[,\s]+' | Where-Object { $_ -ne '' })
        if ($picked.Count -eq 0) { return $false }

        $hasTask = $false
        $valid = $true
        foreach ($item in $picked) {
            switch ($item.Trim()) {
                '1' { $script:MenuDeps = $true; $hasTask = $true }
                '2' { $script:MenuNative = $true; $hasTask = $true }
                '3' { $script:MenuApp = $true; $hasTask = $true }
                '4' { $script:MenuInstaller = $true; $hasTask = $true }
                '5' { $script:MenuPackage = $true; $hasTask = $true }
                '6' { $script:MenuDocs = $true; $hasTask = $true }
                '7' { $script:MenuAll = $true; $hasTask = $true }
                '8' { $script:MenuClean = $true; $hasTask = $true }
                '0' { return $false }
                default {
                    Write-Host "未知编号：$item" -ForegroundColor Red
                    $valid = $false
                }
            }
        }

        if ($valid -and $hasTask) { return $true }
        Write-Host '请重新输入。' -ForegroundColor Yellow
    }
}

# ---------------------------------------------------------------------------
# 主流程
# ---------------------------------------------------------------------------

$exitCode = 0
$pauseAtEnd = -not $NoPause
$hasTaskSwitch = $All -or $Deps -or $Native -or $App -or $Installer -or $Package -or $Docs

try {
    if (-not $hasTaskSwitch -and -not $Clean) {
        if (-not (Read-Menu)) {
            Write-Host '已退出。' -ForegroundColor DarkGray
            return
        }

        $Deps = $script:MenuDeps
        $Native = $script:MenuNative
        $App = $script:MenuApp
        $Installer = $script:MenuInstaller
        $Package = $script:MenuPackage
        $Docs = $script:MenuDocs
        $All = $script:MenuAll
        $Clean = $script:MenuClean
    }

    # 计算依赖：Package 自动补齐前面的步骤；All 包含全部。
    $runDeps = $Deps -or $Native -or $App -or $Package -or $All
    $runNative = $Native -or $Package -or $All
    $runApp = $App -or $Package -or $All
    $runInstaller = $Installer -or $Package -or $All
    $runPackage = $Package -or $All
    $runDocs = $Docs -or $All

    if (-not ($runDeps -or $runNative -or $runApp -or $runInstaller -or $runPackage -or $runDocs -or $Clean)) {
        Write-Host '没有选中任何任务。' -ForegroundColor Yellow
        return
    }

    $script:Timer = [System.Diagnostics.Stopwatch]::StartNew()
    Write-Section "Lyra 构建 · 版本 $script:Version"
    Write-Host "项目根：$script:ProjectRoot"
    Write-Host "执行计划：依赖=$runDeps  C++=$runNative  Electron=$runApp  Rust=$runInstaller  安装包=$runPackage  文档=$runDocs  清理=$Clean"

    if ($Clean) { Invoke-Clean }
    if ($runDeps) { Invoke-Deps }
    if ($runNative) { Invoke-Native }
    if ($runApp) { Invoke-App }
    if ($runInstaller) { Invoke-Installer }
    if ($runPackage) { Invoke-Package }
    if ($runDocs) { Invoke-Docs }

    $script:Timer.Stop()
    Write-Host ''
    Write-Host ('全部完成，用时 {0:N1} 秒。' -f $script:Timer.Elapsed.TotalSeconds) -ForegroundColor Green
}
catch {
    $exitCode = 1
    Write-Host ''
    Write-Host '构建失败：' -ForegroundColor Red
    Write-Host $_.Exception.Message -ForegroundColor Red
    if ($_.ScriptStackTrace) {
        Write-Host $_.ScriptStackTrace -ForegroundColor DarkGray
    }
}
finally {
    if ($pauseAtEnd) {
        Write-Host ''
        Read-Host '按回车退出' | Out-Null
    }
}

exit $exitCode

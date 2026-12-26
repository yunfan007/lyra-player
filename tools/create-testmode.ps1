#requires -Version 5.1

<#
.SYNOPSIS
    为 Lyra 创建 TestMode 凭证（Authority），并可直接以 /TestMode 启动。

.DESCRIPTION
    TestMode 必须同时满足两个条件：启动参数含 /TestMode（或 -TestMode / --TestMode），
    程序目录里有通过校验的 Authority 文件。本脚本按 code/src/shared/testmode.ts 的规则生成：
      User  1~16 个字符（默认当前 Windows 用户名）
      ID    5 位纯数字
      Key   16 位二进制
      Auth  8 位二进制 = Key 前 8 位与后 8 位逐位异或

    默认目标（-Mode Auto）：
      1. 已安装的 Lyra（读取注册表 InstallLocation，或 %LOCALAPPDATA%\Programs\Lyra）
      2. 找不到安装版时退回仓库的开发目录 code/

    带启动参数启动前，脚本会先关闭同一 exe 的旧 Lyra 进程；否则 Electron 的单实例锁
    会让新进程直接退出，旧窗口仍停留在普通模式。只想创建文件、不启动/不关进程时加 -NoLaunch。

    测完可运行 -Remove 删除 Authority，恢复普通启动。

.PARAMETER Mode
    目标类型：Auto（默认）、Installed、Portable、Dev。
    Portable 需要同时给出 -AppDir 或 -Exe（便携 exe 所在目录或路径）。

.PARAMETER AppDir
    程序目录：Authority 会写到这里。安装版/便携版是 Lyra*.exe 所在目录；
    Dev 模式是 code/ 目录。给定时优先于自动探测的安装目录。

.PARAMETER Exe
    指定要启动的 Lyra 可执行文件；其所在目录作为 Authority 的写入位置。
    便携版可以只写这个参数，不需要再写 -AppDir。

.PARAMETER User
    Authority 里的 User，1~16 个字符，默认取当前 Windows 用户名。

.PARAMETER Id
    5 位数字；不传则随机生成。

.PARAMETER Key
    16 位二进制；不传则随机生成。Auth 始终由 Key 计算，不需要手填。

.PARAMETER NoLaunch
    只生成（或删除）Authority，不启动 Lyra，也不会关闭正在运行的 Lyra。

.PARAMETER Remove
    删除目标目录里的 Authority；不生成新文件、不启动 Lyra。

.PARAMETER Force
    Authority 已存在时允许覆盖。

.EXAMPLE
    pwsh -NoProfile -File .\tools\create-testmode.ps1
    自动定位已安装的 Lyra，生成 Authority 并以 /TestMode 启动。

.EXAMPLE
    pwsh -NoProfile -File .\tools\create-testmode.ps1 -NoLaunch -User 测试员 -Id 12345 -Key 1010101010101010
    在已安装的 Lyra 目录写入指定凭证，不启动程序。

.EXAMPLE
    pwsh -NoProfile -File .\tools\create-testmode.ps1 -Mode Portable -AppDir 'D:\Lyra-portable' -Force
    给便携版目录写 Authority 并启动测试模式。

.EXAMPLE
    pwsh -NoProfile -File .\tools\create-testmode.ps1 -Mode Dev
    在 code/ 写入 Authority，并运行 npm run dev -- -- /TestMode。

.EXAMPLE
    pwsh -NoProfile -File .\tools\create-testmode.ps1 -Remove
    删除 Authority（默认自动定位的目标），下次普通启动不再进入测试模式。
#>
[CmdletBinding()]
param(
    [ValidateSet('Auto', 'Installed', 'Portable', 'Dev')]
    [string]$Mode = 'Auto',
    [string]$AppDir,
    [string]$Exe,
    [string]$User,
    [string]$Id,
    [string]$Key,
    [switch]$NoLaunch,
    [switch]$Remove,
    [switch]$Force
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$script:CodeDir = Join-Path (Split-Path -Parent $PSScriptRoot) 'code'

function Write-Note {
    param([string]$Message, [string]$Color = 'Gray')
    Write-Host $Message -ForegroundColor $Color
}

function Get-InstalledTarget {
    $candidates = New-Object System.Collections.Generic.List[string]

    $regKeys = @(
        'HKCU:\Software\Lyra\Lyra',
        'HKLM:\Software\Lyra\Lyra',
        'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Lyra',
        'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Lyra'
    )
    foreach ($regKey in $regKeys) {
        if (-not (Test-Path -LiteralPath $regKey)) { continue }
        $entry = Get-ItemProperty -LiteralPath $regKey -ErrorAction SilentlyContinue
        if ($null -eq $entry) { continue }

        if ($entry.PSObject.Properties['InstallLocation']) {
            $location = [string]$entry.InstallLocation
            if (-not [string]::IsNullOrWhiteSpace($location)) {
                $candidates.Add($location)
            }
        }
        if ($entry.PSObject.Properties['DisplayIcon']) {
            $icon = ([string]$entry.DisplayIcon) -replace ',\s*\d+$', ''
            if (-not [string]::IsNullOrWhiteSpace($icon)) {
                $iconDir = Split-Path -Parent $icon
                if ($iconDir) { $candidates.Add($iconDir) }
            }
        }
    }

    if ($env:LOCALAPPDATA) {
        $candidates.Add((Join-Path $env:LOCALAPPDATA 'Programs\Lyra'))
    }
    if ($env:ProgramFiles) {
        $candidates.Add((Join-Path $env:ProgramFiles 'Lyra'))
    }
    if (${env:ProgramFiles(x86)}) {
        $candidates.Add((Join-Path ${env:ProgramFiles(x86)} 'Lyra'))
    }

    foreach ($candidate in $candidates) {
        if ([string]::IsNullOrWhiteSpace($candidate)) { continue }
        $exePath = Join-Path $candidate 'Lyra.exe'
        if (Test-Path -LiteralPath $exePath -PathType Leaf) {
            $fullDir = (Resolve-Path -LiteralPath $candidate).Path
            return [pscustomobject]@{
                AppDir = $fullDir
                Exe    = (Resolve-Path -LiteralPath $exePath).Path
                Mode   = 'Installed'
            }
        }
    }
    return $null
}

function Find-PortableExe {
    param([string]$Directory)

    $exeCandidates = @(
        Get-ChildItem -LiteralPath $Directory -File -Filter 'Lyra*.exe' -ErrorAction SilentlyContinue |
            Where-Object { $_.Name -notmatch '(?i)setup|uninstall' }
    )
    if ($exeCandidates.Count -eq 0) { return $null }

    $portable = $exeCandidates | Where-Object { $_.Name -match '(?i)portable' } | Sort-Object Name | Select-Object -First 1
    if ($portable) { return $portable.FullName }
    return ($exeCandidates | Sort-Object Name | Select-Object -First 1).FullName
}

function Resolve-Target {
    $exePath = $null

    if ($Exe) {
        if (-not (Test-Path -LiteralPath $Exe -PathType Leaf)) {
            throw "指定的 exe 不存在：$Exe"
        }
        $exePath = (Resolve-Path -LiteralPath $Exe).Path
        $exeDir = Split-Path -Parent $exePath
        if ($AppDir) {
            if (-not (Test-Path -LiteralPath $AppDir -PathType Container)) {
                throw "指定的目录不存在：$AppDir"
            }
            # 先归一化，避免大小写和末尾分隔符造成误报
            $normalizedExeDir = [IO.Path]::GetFullPath($exeDir).TrimEnd('\', '/')
            $normalizedGivenDir = [IO.Path]::GetFullPath((Resolve-Path -LiteralPath $AppDir).Path).TrimEnd('\', '/')
            if ($normalizedExeDir -ine $normalizedGivenDir) {
                throw 'Exe 与 AppDir 不在同一目录：Authority 必须紧挨着可执行文件。'
            }
        }
        if ($Mode -eq 'Dev') {
            throw 'Mode=Dev 不能与 -Exe 同时使用。'
        }
        return [pscustomobject]@{
            AppDir = $exeDir
            Exe    = $exePath
            Mode   = 'Portable'
        }
    }

    if ($Mode -eq 'Dev') {
        $dir = if ($AppDir) { $AppDir } else { $script:CodeDir }
        if (-not (Test-Path -LiteralPath $dir -PathType Container)) {
            throw "开发目录不存在：$dir"
        }
        $fullDir = (Resolve-Path -LiteralPath $dir).Path
        if (-not (Test-Path -LiteralPath (Join-Path $fullDir 'package.json') -PathType Leaf)) {
            throw "开发目录里没有 package.json，不像是 Lyra 的 code 目录：$fullDir"
        }
        return [pscustomobject]@{
            AppDir = $fullDir
            Exe    = $null
            Mode   = 'Dev'
        }
    }

    if ($Mode -eq 'Portable') {
        if (-not $AppDir) {
            throw 'Mode=Portable 需要同时提供 -AppDir 或 -Exe。'
        }
        if (-not (Test-Path -LiteralPath $AppDir -PathType Container)) {
            throw "便携版目录不存在：$AppDir"
        }
        $fullDir = (Resolve-Path -LiteralPath $AppDir).Path
        $foundExe = Find-PortableExe -Directory $fullDir
        return [pscustomobject]@{
            AppDir = $fullDir
            Exe    = $foundExe
            Mode   = 'Portable'
        }
    }

    if ($Mode -eq 'Installed') {
        $dir = if ($AppDir) { $AppDir } else { $null }
        if ($dir) {
            if (-not (Test-Path -LiteralPath $dir -PathType Container)) {
                throw "安装目录不存在：$dir"
            }
            $fullDir = (Resolve-Path -LiteralPath $dir).Path
            $exeInDir = Join-Path $fullDir 'Lyra.exe'
            if (-not (Test-Path -LiteralPath $exeInDir -PathType Leaf)) {
                throw "安装目录里没有 Lyra.exe：$fullDir"
            }
            return [pscustomobject]@{
                AppDir = $fullDir
                Exe    = (Resolve-Path -LiteralPath $exeInDir).Path
                Mode   = 'Installed'
            }
        }
        $installed = Get-InstalledTarget
        if ($null -eq $installed) {
            throw '没有找到已安装的 Lyra；可用 -AppDir 指定便携版目录，或加 -Mode Dev 走开发模式。'
        }
        return $installed
    }

    # Auto：优先已安装版；若显式给了 AppDir/Exe，优先尊重显式路径
    if ($AppDir) {
        if (-not (Test-Path -LiteralPath $AppDir -PathType Container)) {
            throw "指定的目录不存在：$AppDir"
        }
        $fullDir = (Resolve-Path -LiteralPath $AppDir).Path
        $lyraExe = Join-Path $fullDir 'Lyra.exe'
        if (Test-Path -LiteralPath $lyraExe -PathType Leaf) {
            return [pscustomobject]@{
                AppDir = $fullDir
                Exe    = (Resolve-Path -LiteralPath $lyraExe).Path
                Mode   = 'Installed'
            }
        }
        $portableExe = Find-PortableExe -Directory $fullDir
        if ($portableExe) {
            return [pscustomobject]@{
                AppDir = $fullDir
                Exe    = $portableExe
                Mode   = 'Portable'
            }
        }
        if (Test-Path -LiteralPath (Join-Path $fullDir 'package.json') -PathType Leaf) {
            return [pscustomobject]@{
                AppDir = $fullDir
                Exe    = $null
                Mode   = 'Dev'
            }
        }
        return [pscustomobject]@{
            AppDir = $fullDir
            Exe    = $null
            Mode   = 'Portable'
        }
    }

    $installed = Get-InstalledTarget
    if ($null -ne $installed) { return $installed }

    if (Test-Path -LiteralPath (Join-Path $script:CodeDir 'package.json') -PathType Leaf) {
        return [pscustomobject]@{
            AppDir = $script:CodeDir
            Exe    = $null
            Mode   = 'Dev'
        }
    }

    throw '没有找到 Lyra：请用 -AppDir 指定程序目录，或用 -Mode Dev 指定开发目录。'
}

function New-TestModeIdentity {
    param(
        [bool]$HasUser,
        [string]$UserValue,
        [bool]$HasId,
        [string]$IdValue,
        [bool]$HasKey,
        [string]$KeyValue
    )

    if (-not $HasUser) {
        $UserValue = [Environment]::UserName
        if ([string]::IsNullOrWhiteSpace($UserValue)) { $UserValue = 'LyraTester' }
        if ($UserValue.Length -gt 16) { $UserValue = $UserValue.Substring(0, 16) }
    }
    if ([string]::IsNullOrWhiteSpace($UserValue)) {
        throw 'User 不能为空。'
    }
    $UserValue = $UserValue.Trim()
    if ($UserValue -match '[\r\n]') {
        throw 'User 不能包含换行。'
    }
    if ($UserValue.Length -gt 16) {
        throw 'User 最多 16 个字符。'
    }

    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try {
        if ($HasId -and -not [string]::IsNullOrEmpty($IdValue)) {
            $IdValue = $IdValue.Trim()
            if ($IdValue -notmatch '^[0-9]{5}$') {
                throw 'ID 必须是 5 位纯数字（00000~99999）。'
            }
        } else {
            $bytes = New-Object 'byte[]' 4
            $rng.GetBytes($bytes)
            $number = [BitConverter]::ToUInt32($bytes, 0) % 90000 + 10000
            $IdValue = $number.ToString('00000', [Globalization.CultureInfo]::InvariantCulture)
        }

        if ($HasKey -and -not [string]::IsNullOrEmpty($KeyValue)) {
            $KeyValue = $KeyValue.Trim()
            if ($KeyValue -notmatch '^[01]{16}$') {
                throw 'Key 必须是 16 位二进制（只含 0 和 1）。'
            }
        } else {
            $bytes = New-Object 'byte[]' 2
            $rng.GetBytes($bytes)
            $number = ([int]$bytes[0] * 256) + [int]$bytes[1]
            $KeyValue = [Convert]::ToString($number, 2).PadLeft(16, '0')
        }
    } finally {
        $rng.Dispose()
    }

    $authChars = for ($i = 0; $i -lt 8; $i++) {
        if ($KeyValue[$i] -eq $KeyValue[$i + 8]) { '0' } else { '1' }
    }
    $authValue = -join $authChars

    return [pscustomobject]@{
        User = $UserValue
        Id   = $IdValue
        Key  = $KeyValue
        Auth = $authValue
    }
}

function Get-TargetProcessIds {
    param([string]$TargetExe)

    $targetFull = [IO.Path]::GetFullPath($TargetExe)
    $result = New-Object System.Collections.Generic.List[int]

    $tree = @()
    try {
        $tree = @(Get-CimInstance -ClassName Win32_Process -ErrorAction Stop |
            Select-Object ProcessId, ParentProcessId, ExecutablePath)
    } catch {
        $tree = @()
    }

    if ($tree.Count -gt 0) {
        $selected = New-Object System.Collections.Generic.HashSet[int]
        foreach ($item in $tree) {
            if (-not $item.ExecutablePath) { continue }
            try {
                if ([IO.Path]::GetFullPath([string]$item.ExecutablePath) -ieq $targetFull) {
                    [void]$selected.Add([int]$item.ProcessId)
                }
            } catch {
                continue
            }
        }
        if ($selected.Count -gt 0) {
            # 便携版是启动器 ExecWait 临时目录里的 Lyra.exe；把所有后代进程一并收进来
            $changed = $true
            while ($changed) {
                $changed = $false
                foreach ($item in $tree) {
                    $procId = [int]$item.ProcessId
                    $parentId = [int]$item.ParentProcessId
                    if ($selected.Contains($parentId) -and -not $selected.Contains($procId)) {
                        [void]$selected.Add($procId)
                        $changed = $true
                    }
                }
            }
            foreach ($procId in $selected) { $result.Add($procId) }
            return @($result | Sort-Object)
        }
    }

    # CIM 不可用时退回按 exe 路径匹配（可能漏掉便携版临时目录里的子进程）
    foreach ($proc in Get-Process -ErrorAction SilentlyContinue) {
        $procPath = $null
        try { $procPath = $proc.Path } catch { $procPath = $null }
        if (-not $procPath) { continue }
        try {
            if ([IO.Path]::GetFullPath($procPath) -ieq $targetFull) { $result.Add([int]$proc.Id) }
        } catch {
            continue
        }
    }
    return @($result | Sort-Object)
}

function Stop-TargetProcesses {
    param([string]$TargetExe)

    $pids = @(Get-TargetProcessIds -TargetExe $TargetExe)
    if ($pids.Count -eq 0) { return }

    Write-Note ("检测到 Lyra 正在运行（{0} 个进程），先关闭再以测试模式启动。" -f $pids.Count) 'Yellow'
    foreach ($procId in $pids) {
        if (-not (Get-Process -Id $procId -ErrorAction SilentlyContinue)) { continue }
        try {
            Stop-Process -Id $procId -Force -ErrorAction Stop
        } catch {
            # 父进程退出时子进程可能同时消失，确认还活着才报错
            if (Get-Process -Id $procId -ErrorAction SilentlyContinue) {
                throw "无法关闭正在运行的 Lyra（PID $procId）：$($_.Exception.Message)"
            }
        }
    }

    $deadline = (Get-Date).AddSeconds(5)
    while ((Get-Date) -lt $deadline) {
        $alive = @($pids | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue })
        if ($alive.Count -eq 0) { return }
        Start-Sleep -Milliseconds 200
    }
    throw '等待旧 Lyra 进程退出超时，请手动结束 Lyra.exe 后重试。'
}

function Start-TestModeApp {
    param($Target)

    if ($Target.Mode -eq 'Dev') {
        $npm = Get-Command npm.cmd -ErrorAction SilentlyContinue
        if ($null -eq $npm) {
            $npm = Get-Command npm -ErrorAction SilentlyContinue
        }
        if ($null -eq $npm) {
            throw '找不到 npm，无法启动开发模式；请在 code 目录手动运行 npm run dev -- -- /TestMode。'
        }
        if (-not (Test-Path -LiteralPath (Join-Path $Target.AppDir 'node_modules') -PathType Container)) {
            throw "开发目录缺少 node_modules，请先在 $($Target.AppDir) 运行 npm ci。"
        }
        Write-Note '正在以开发模式启动：npm run dev -- -- /TestMode' 'Cyan'
        Push-Location -LiteralPath $Target.AppDir
        try {
            & $npm.Source run dev -- -- /TestMode
            if ($LASTEXITCODE -ne 0) {
                throw "开发模式启动失败，npm 退出码：$LASTEXITCODE"
            }
        } finally {
            Pop-Location
        }
        return
    }

    if (-not $Target.Exe -or -not (Test-Path -LiteralPath $Target.Exe -PathType Leaf)) {
        throw "在 $($Target.AppDir) 里没有找到 Lyra*.exe；便携版请用 -Exe 指定可执行文件，或先用 -NoLaunch 只写 Authority。"
    }

    Stop-TargetProcesses -TargetExe $Target.Exe
    Write-Note "正在以测试模式启动：$($Target.Exe) /TestMode" 'Cyan'
    $started = Start-Process -FilePath $Target.Exe -ArgumentList '/TestMode' -WorkingDirectory $Target.AppDir -PassThru
    if ($null -eq $started) {
        throw '启动 Lyra 失败。'
    }
    Start-Sleep -Milliseconds 1200
    if ($started.HasExited) {
        throw "Lyra 启动后立即退出（退出码 $($started.ExitCode)）；可能还有另一个位置的 Lyra 占用着单实例锁，先全部退出再重试。"
    }
}

try {
    $target = Resolve-Target
    $authorityPath = Join-Path $target.AppDir 'Authority'

    if ($Remove) {
        if (Test-Path -LiteralPath $authorityPath -PathType Leaf) {
            Remove-Item -LiteralPath $authorityPath -Force
            Write-Note "已删除 Authority：$authorityPath" 'Green'
            Write-Note '下次普通启动 Lyra 就不会再进入测试模式。' 'Gray'
        } else {
            Write-Note "没有找到 Authority：$authorityPath（无需清理）" 'Gray'
        }
        exit 0
    }

    $identity = New-TestModeIdentity `
        -HasUser $PSBoundParameters.ContainsKey('User') `
        -UserValue $User `
        -HasId $PSBoundParameters.ContainsKey('Id') `
        -IdValue $Id `
        -HasKey $PSBoundParameters.ContainsKey('Key') `
        -KeyValue $Key

    if (Test-Path -LiteralPath $authorityPath -PathType Leaf) {
        if (-not $Force) {
            throw "Authority 已存在：$authorityPath。用 -Force 覆盖，或加 -Remove 删除后再生成。"
        }
        $existing = Get-Item -LiteralPath $authorityPath
        if ($existing.IsReadOnly) { $existing.IsReadOnly = $false }
    }

    $content = @(
        '# Lyra TestMode Authority'
        '# 由 tools/create-testmode.ps1 生成；测完可运行同一脚本并加 -Remove 清理。'
        "User=$($identity.User)"
        "ID=$($identity.Id)"
        "Key=$($identity.Key)"
        "Auth=$($identity.Auth)"
        ''
    ) -join "`n"

    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    try {
        [IO.File]::WriteAllText($authorityPath, $content, $utf8NoBom)
    } catch {
        throw "无法写入 ${authorityPath}：$($_.Exception.Message)"
    }

    Write-Note 'TestMode 凭证已生成：' 'Green'
    Write-Note "  目标目录：$($target.AppDir)"
    Write-Note "  Authority：$authorityPath"
    Write-Note "  User：$($identity.User)"
    Write-Note "  ID：$($identity.Id)"
    Write-Note "  Key 末四位：$($identity.Key.Substring($identity.Key.Length - 4))"
    Write-Note "  Auth：$($identity.Auth)"

    if ($NoLaunch) {
        Write-Note '已按 -NoLaunch 跳过启动；需要时手动用 /TestMode 参数启动 Lyra。' 'Gray'
        exit 0
    }

    Start-TestModeApp -Target $target
    Write-Note '已启动。左下角出现「测试模式」即表示 Authority 校验通过。' 'Green'
    exit 0
} catch {
    Write-Host "错误：$($_.Exception.Message)" -ForegroundColor Red
    exit 1
}
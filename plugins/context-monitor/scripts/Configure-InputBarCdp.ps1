<#
.SYNOPSIS
手动配置 Antigravity 底部输入栏红黄绿灯胶囊（CDP --remote-debugging-port=0）开关（随插件自包含，无本机开发路径依赖）。

.DESCRIPTION
本脚本内置于 context-monitor 插件目录（scripts/Configure-InputBarCdp.ps1），任何用户安装插件后均可直接使用：
- 默认（-Status）：仅检查当前状态，不做任何修改；
- -Enable：写入用户级开关标志文件，并为原生 Antigravity.exe 快捷方式追加 --remote-debugging-port=0；
- -Disable：移除标志文件并清理原生快捷方式中的 --remote-debugging-port=0；
- -Toggle：按当前标志状态一键切换开/关；
- -InstallDesktopShortcut：在当前用户桌面生成指向本插件目录脚本的「开关Antigravity底栏红绿灯.cmd」。

.EXAMPLE
pwsh -NoProfile -File ~/.gemini/config/plugins/context-monitor/scripts/Configure-InputBarCdp.ps1 -Enable
pwsh -NoProfile -File ~/.gemini/config/plugins/context-monitor/scripts/Configure-InputBarCdp.ps1 -Toggle
pwsh -NoProfile -File ~/.gemini/config/plugins/context-monitor/scripts/Configure-InputBarCdp.ps1 -InstallDesktopShortcut
#>
[CmdletBinding()]
param(
  [switch]$Enable,
  [switch]$Disable,
  [switch]$Toggle,
  [switch]$Status,
  [switch]$IncludeIde,
  [switch]$InstallDesktopShortcut
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$actionCount = @($Enable, $Disable, $Toggle) | Where-Object { $_ } | Measure-Object | Select-Object -ExpandProperty Count
if ($actionCount -gt 1) {
  throw '只能从 -Enable / -Disable / -Toggle 中指定一个操作。'
}

$pluginRoot = Split-Path $PSScriptRoot -Parent
$flagDir = Join-Path $env:USERPROFILE '.gemini\config'
$flagFile = Join-Path $flagDir 'context-monitor-cdp.enabled'
$flagBefore = Test-Path -LiteralPath $flagFile -PathType Leaf

$mode = if ($Enable) {
  'enable'
} elseif ($Disable) {
  'disable'
} elseif ($Toggle) {
  if ($flagBefore) { 'disable' } else { 'enable' }
} else {
  'status'
}

$targetExes = if ($IncludeIde) { @('Antigravity.exe', 'Antigravity IDE.exe') } else { @('Antigravity.exe') }

if ($mode -eq 'enable') {
  if (-not (Test-Path -LiteralPath $flagDir)) { New-Item -ItemType Directory -Path $flagDir -Force | Out-Null }
  [System.IO.File]::WriteAllText($flagFile, ("enabled_at={0}`n" -f (Get-Date -Format o)), [System.Text.UTF8Encoding]::new($false))
} elseif ($mode -eq 'disable') {
  if (Test-Path -LiteralPath $flagFile) { Remove-Item -LiteralPath $flagFile -Force }
}

# 若从源码仓库运行且目标插件已安装，顺手同步到当前用户的插件目录
$pluginSynced = $false
if ($mode -eq 'enable') {
  $srcSidecar = Join-Path $pluginRoot 'sidecars\context_monitor'
  $installedRoot = Join-Path $env:USERPROFILE '.gemini\config\plugins\context-monitor'
  $installedSidecar = Join-Path $installedRoot 'sidecars\context_monitor'
  $isDifferentDir = ($pluginRoot.TrimEnd('\', '/') -ine $installedRoot.TrimEnd('\', '/'))
  if ($isDifferentDir -and (Test-Path -LiteralPath $srcSidecar -PathType Container) -and (Test-Path -LiteralPath $installedSidecar -PathType Container)) {
    Copy-Item -Path (Join-Path $srcSidecar '*') -Destination $installedSidecar -Force
    $installedScripts = Join-Path $installedRoot 'scripts'
    if (-not (Test-Path -LiteralPath $installedScripts)) { New-Item -ItemType Directory -Path $installedScripts -Force | Out-Null }
    Copy-Item -Path (Join-Path $PSScriptRoot 'Configure-InputBarCdp.ps1') -Destination $installedScripts -Force
    $pluginSynced = $true
  }
}

# 可选：在当前用户桌面生成通用一键开关脚本（自动定位已安装插件目录，无硬编码个人路径）
$desktopCmdPath = ''
if ($InstallDesktopShortcut) {
  $desktopDir = [Environment]::GetFolderPath('Desktop')
  if ($desktopDir -and (Test-Path -LiteralPath $desktopDir)) {
    $desktopCmdPath = Join-Path $desktopDir '开关Antigravity底栏红绿灯.cmd'
    $cmdBody = @(
      '@echo off'
      'chcp 65001 >nul'
      'setlocal'
      'set "PLUGIN_SCRIPT=%USERPROFILE%\.gemini\config\plugins\context-monitor\scripts\Configure-InputBarCdp.ps1"'
      'if not exist "%PLUGIN_SCRIPT%" ('
      '  echo 未找到已安装的 context-monitor 插件脚本：%PLUGIN_SCRIPT%'
      '  pause'
      '  exit /b 1'
      ')'
      'where pwsh.exe >nul 2>&1'
      'if errorlevel 1 ('
      '  echo 未在 PATH 中找到 pwsh.exe（PowerShell 7），请先安装 PowerShell 7。'
      '  pause'
      '  exit /b 1'
      ')'
      'if "%~1"=="" ('
      '  pwsh.exe -NoProfile -File "%PLUGIN_SCRIPT%" -Toggle'
      ') else ('
      '  pwsh.exe -NoProfile -File "%PLUGIN_SCRIPT%" %*'
      ')'
      'echo.'
      'pause'
    ) -join "`r`n"
    [System.IO.File]::WriteAllText($desktopCmdPath, $cmdBody + "`r`n", [System.Text.UTF8Encoding]::new($false))
  }
}

$scanDirs = New-Object System.Collections.Generic.List[string]
$seenDir = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)

function Add-Dir([string]$p, [bool]$expandSubdirs = $false) {
  if (-not $p -or -not (Test-Path -LiteralPath $p)) { return }
  if ($seenDir.Add($p)) { $scanDirs.Add($p) }
  if ($expandSubdirs) {
    Get-ChildItem -LiteralPath $p -Directory -ErrorAction SilentlyContinue | ForEach-Object {
      if ($_.Name -match '(?i)antigravity|^google(?:\b|[\s_-]|$)' -and $seenDir.Add($_.FullName)) {
        $scanDirs.Add($_.FullName)
      }
    }
  }
}

Add-Dir ([Environment]::GetFolderPath('Desktop')) $false
if ($env:USERPROFILE) {
  Add-Dir (Join-Path $env:USERPROFILE 'Desktop') $false
  Add-Dir (Join-Path $env:USERPROFILE '桌面') $false
}
foreach ($od in @($env:OneDrive, $env:OneDriveConsumer, $env:OneDriveCommercial)) {
  if ($od) {
    Add-Dir (Join-Path $od 'Desktop') $false
    Add-Dir (Join-Path $od '桌面') $false
  }
}
Add-Dir ([Environment]::GetFolderPath('Programs')) $true
Add-Dir ([Environment]::GetFolderPath('StartMenu')) $false
Add-Dir ([Environment]::GetFolderPath('Startup')) $false
if ($env:APPDATA) {
  Add-Dir (Join-Path $env:APPDATA 'Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar') $false
}
Add-Dir ([Environment]::GetFolderPath('CommonDesktopDirectory')) $false
Add-Dir ([Environment]::GetFolderPath('CommonPrograms')) $true

$ws = New-Object -ComObject WScript.Shell
$seenLnk = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
$matched = New-Object System.Collections.Generic.List[object]
$updated = New-Object System.Collections.Generic.List[string]
$readOnly = New-Object System.Collections.Generic.List[string]

foreach ($dir in $scanDirs) {
  Get-ChildItem -LiteralPath $dir -Filter '*.lnk' -File -ErrorAction SilentlyContinue | ForEach-Object {
    $lnkPath = $_.FullName
    if (-not $seenLnk.Add($lnkPath)) { return }
    try {
      $sc = $ws.CreateShortcut($lnkPath)
      $leaf = [System.IO.Path]::GetFileName([string]$sc.TargetPath)
      if (-not ($targetExes | Where-Object { $_ -ieq $leaf })) { return }
      $argsStr = [string]$sc.Arguments
      $hasPort = $argsStr -match '(?:^|\s)--remote-debugging-port(?:=|\s|$)'

      if ($mode -eq 'enable' -and -not $hasPort) {
        $nextArgs = ($argsStr.Trim() + ' --remote-debugging-port=0').Trim()
        try {
          $sc.Arguments = $nextArgs
          $sc.Save()
          $updated.Add($lnkPath)
          $hasPort = $true
          $argsStr = $nextArgs
        } catch {
          $readOnly.Add($lnkPath)
        }
      } elseif ($mode -eq 'disable' -and $hasPort) {
        $stripped = ([regex]::Replace($argsStr, '(?:^|\s+)--remote-debugging-port=(?:"0"|''0''|0)(?=\s|$)', ' ')).Trim()
        if ($stripped -ne $argsStr.Trim()) {
          try {
            $sc.Arguments = $stripped
            $sc.Save()
            $updated.Add($lnkPath)
            $argsStr = $stripped
            $hasPort = $argsStr -match '(?:^|\s)--remote-debugging-port(?:=|\s|$)'
          } catch {
            $readOnly.Add($lnkPath)
          }
        }
      }

      $matched.Add([pscustomobject]@{
        Path = $lnkPath
        Target = $leaf
        CdpEnabled = $hasPort
        Arguments = $argsStr
      })
    } catch {}
  }
}

$flagAfter = Test-Path -LiteralPath $flagFile -PathType Leaf
$portFile = if ($env:APPDATA) { Join-Path $env:APPDATA 'Antigravity\DevToolsActivePort' } else { '' }
$activePortText = if ($portFile -and (Test-Path -LiteralPath $portFile)) {
  ((Get-Content -LiteralPath $portFile -Encoding UTF8 | Select-Object -First 1) -as [string]).Trim()
} else {
  ''
}

Write-Host "=== Antigravity 底部输入栏红黄绿灯 CDP 配置 ($mode) ===" -ForegroundColor Cyan
Write-Host ("  脚本位置：{0}" -f $PSCommandPath) -ForegroundColor DarkGray
Write-Host ("  启动器开关标志：{0} ({1})" -f $(if ($flagAfter) { '[已开启]' } else { '[已关闭]' }), $flagFile) -ForegroundColor $(if ($flagAfter) { 'Green' } else { 'DarkGray' })
if ($pluginSynced) {
  Write-Host '  已安装插件目录：已同步最新版本' -ForegroundColor Green
}
if ($desktopCmdPath) {
  Write-Host ("  桌面一键开关已更新：{0}" -f $desktopCmdPath) -ForegroundColor Green
}

if ($matched.Count -gt 0) {
  Write-Host '  原生 Antigravity.exe 快捷方式：' -ForegroundColor Cyan
  foreach ($m in $matched) {
    $flag = if ($m.CdpEnabled) { '[已开启]' } else { '[未开启]' }
    $color = if ($m.CdpEnabled) { 'Green' } else { 'DarkGray' }
    Write-Host ("    {0} {1}" -f $flag, $m.Path) -ForegroundColor $color
  }
}

if ($mode -eq 'enable') {
  Write-Host "`n已开启底栏红绿灯 CDP 参数！请重启 Antigravity 生效。" -ForegroundColor Green
} elseif ($mode -eq 'disable') {
  Write-Host "`n已关闭底栏红绿灯 CDP 参数。重启 Antigravity 后即恢复零 CDP 状态（右侧栏面板仍可正常使用）。" -ForegroundColor Yellow
}

if ($readOnly.Count -gt 0) {
  Write-Host "`n以下公共目录快捷方式无写入权限（已跳过，未修改）：" -ForegroundColor Yellow
  foreach ($r in $readOnly) { Write-Host "  - $r" -ForegroundColor Yellow }
}

if ($activePortText) {
  Write-Host ("`n当前运行中的 DevToolsActivePort: {0} ({1})" -f $activePortText, $portFile) -ForegroundColor Green
} else {
  Write-Host "`n当前未检测到运行中的 DevToolsActivePort（重启 Antigravity 后自动生成）。" -ForegroundColor DarkGray
}

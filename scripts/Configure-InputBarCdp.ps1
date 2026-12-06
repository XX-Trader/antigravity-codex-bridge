<#
.SYNOPSIS
转发调用内置于 plugins/context-monitor/scripts/Configure-InputBarCdp.ps1 的自包含脚本（单一事实源）。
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
$target = Join-Path (Split-Path $PSScriptRoot -Parent) 'plugins\context-monitor\scripts\Configure-InputBarCdp.ps1'
if (-not (Test-Path -LiteralPath $target -PathType Leaf)) {
  throw "未找到插件内置脚本：$target"
}
& $target @PSBoundParameters

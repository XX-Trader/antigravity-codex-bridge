#requires -Version 7.0
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$DistDir,
    [string]$TargetDir,
    [string]$CargoBin,
    [string]$RustupHome,
    [string]$CargoHome
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$OutputEncoding = [Text.UTF8Encoding]::new($false)

$repoRoot = Split-Path -Parent $PSScriptRoot
$manifest = Join-Path $repoRoot 'rust\bridge-hook\Cargo.toml'
if (-not (Test-Path -LiteralPath $manifest)) {
    throw "Missing Rust manifest: $manifest"
}

if ($RustupHome) { $env:RUSTUP_HOME = $RustupHome }
if ($CargoHome) { $env:CARGO_HOME = $CargoHome }

$cargo = if ($CargoBin) {
    $CargoBin
} elseif ($env:CARGO_HOME -and (Test-Path -LiteralPath (Join-Path $env:CARGO_HOME 'bin\cargo.exe'))) {
    Join-Path $env:CARGO_HOME 'bin\cargo.exe'
} else {
    $cmd = Get-Command cargo.exe -CommandType Application -ErrorAction SilentlyContinue
    if ($cmd) { $cmd.Source } else { throw 'cargo.exe not found; pass -CargoBin or set CARGO_HOME/PATH' }
}

if (-not $TargetDir) {
    $TargetDir = if ($env:CODEX_EXECUTOR_RUST_TARGET) {
        $env:CODEX_EXECUTOR_RUST_TARGET
    } else {
        Join-Path (Split-Path -Parent $DistDir) 'rust_target'
    }
}

$resolvedTarget = [IO.Path]::GetFullPath($TargetDir).TrimEnd('\', '/')
$resolvedDist = [IO.Path]::GetFullPath($DistDir).TrimEnd('\', '/')
$resolvedRepo = [IO.Path]::GetFullPath($repoRoot).TrimEnd('\', '/')
if ($resolvedTarget -ieq $resolvedRepo -or $resolvedTarget.StartsWith($resolvedRepo + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
    throw "Refusing to place CARGO_TARGET_DIR inside Git repository: $resolvedTarget"
}
if ($resolvedDist -ieq $resolvedRepo -or $resolvedDist.StartsWith($resolvedRepo + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
    throw "Refusing to place compiled dist binary inside Git repository: $resolvedDist"
}

New-Item -ItemType Directory -Path $resolvedTarget -Force | Out-Null
New-Item -ItemType Directory -Path $resolvedDist -Force | Out-Null

$env:CARGO_TARGET_DIR = $resolvedTarget
& $cargo build --release --manifest-path $manifest
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$builtExe = Join-Path $resolvedTarget 'release\bridge-hook.exe'
if (-not (Test-Path -LiteralPath $builtExe)) {
    throw "Expected compiled binary not found: $builtExe"
}

$outExe = Join-Path $resolvedDist 'bridge-hook.exe'
$tmpExe = "$outExe.$PID.tmp"
Copy-Item -LiteralPath $builtExe -Destination $tmpExe -Force
for ($attempt = 0; $attempt -lt 10; $attempt++) {
    try {
        Move-Item -LiteralPath $tmpExe -Destination $outExe -Force
        break
    } catch {
        if ($attempt -eq 9) {
            Remove-Item -LiteralPath $tmpExe -Force -ErrorAction SilentlyContinue
            throw
        }
        Start-Sleep -Milliseconds (50 * ($attempt + 1))
    }
}
$info = Get-Item -LiteralPath $outExe
[PSCustomObject]@{
    ok = $true
    binary = $info.FullName
    size_bytes = $info.Length
    target_dir = $resolvedTarget
} | ConvertTo-Json -Compress

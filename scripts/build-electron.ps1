#Requires -Version 5.1
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$RootDir = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $RootDir

Write-Host "=== Packaging Native Windows Electron App (AgentHub.exe) ===" -ForegroundColor Cyan

# 1. Generate crisp icon.ico / icon.png
& node.exe '.\desktop\make-icon.mjs'
if ($LASTEXITCODE -ne 0) { throw "Icon generation failed" }

# 2. Clean previous output
$distDir = Join-Path $RootDir 'dist'
if (Test-Path -LiteralPath $distDir) {
  Remove-Item -LiteralPath $distDir -Recurse -Force
}

# 3. Package via @electron/packager using local Electron cache (asar=false so external CLIs can invoke mcp-stdio-server.mjs)
if (-not $env:ELECTRON_MIRROR) {
  $env:ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/'
}
& node.exe '.\scripts\package-electron.mjs'
if ($LASTEXITCODE -ne 0) { throw "Electron packaging failed with exit code $LASTEXITCODE" }

$exePath = Join-Path $distDir 'AgentHub-win32-x64\AgentHub.exe'
if (-not (Test-Path -LiteralPath $exePath)) {
  throw "Packaged executable missing: $exePath"
}
$sizeMB = [Math]::Round(((Get-Item -LiteralPath $exePath).Length / 1MB), 1)
Write-Host "[OK] Packaged Windows desktop app: $exePath ($sizeMB MB)" -ForegroundColor Green

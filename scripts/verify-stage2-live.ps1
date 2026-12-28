#Requires -Version 5.1
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$RootDir = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $RootDir

Write-Host "=== Stage 2 Live Cross-Agent Collaboration Verification (Claude #1 <-> Codex #2, Copilot #3) ===" -ForegroundColor Cyan
& node.exe (Join-Path $PSScriptRoot 'verify-stage2-live-collab.mjs')
if ($LASTEXITCODE -ne 0) {
  throw "Stage 2 live collaboration verification failed with exit code $LASTEXITCODE"
}
Write-Host "=== Stage 2 Live Collaboration PASSED ===" -ForegroundColor Green

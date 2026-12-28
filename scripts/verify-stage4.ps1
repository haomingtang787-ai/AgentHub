#Requires -Version 5.1
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$RootDir = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $RootDir

Write-Host "=== Stage 4 Verification (All 4 Adapters + Conditional DAG + Deadlock + Content Dedup) ===" -ForegroundColor Cyan
& node.exe (Join-Path $PSScriptRoot 'verify-stage4-all-adapters.mjs')
if ($LASTEXITCODE -ne 0) {
  throw "Stage 4 verification failed with exit code $LASTEXITCODE"
}
Write-Host "=== Stage 4 Verification PASSED ===" -ForegroundColor Green

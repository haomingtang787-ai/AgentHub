#Requires -Version 5.1
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$RootDir = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $RootDir

Write-Host "=== Stage 1 Windows Native MVP End-to-End & Chaos Verification ===" -ForegroundColor Cyan

# 1. Re-verify Stage 0 contracts & DDL first
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'verify-stage0.ps1')
if ($LASTEXITCODE -ne 0) { throw "Stage 0 baseline check failed" }

# 2. Validate active local JSON configs with PowerShell 5.1 ConvertFrom-Json
foreach ($rel in @('config\gateway.local.json', 'config\agents.local.json')) {
  $raw = Get-Content -LiteralPath (Join-Path $RootDir $rel) -Raw -Encoding UTF8
  $null = $raw | ConvertFrom-Json
  Write-Host "[OK] Valid active JSON (PS 5.1 safe): $rel" -ForegroundColor Green
}

# 3. Run full Node.js E2E + Chaos + Real Windows CLI Probe suite
& node.exe (Join-Path $PSScriptRoot 'verify-stage1-e2e.mjs')
if ($LASTEXITCODE -ne 0) {
  throw "Stage 1 E2E verification failed with exit code $LASTEXITCODE"
}

Write-Host "=== Stage 1 MVP Verification PASSED ===" -ForegroundColor Green

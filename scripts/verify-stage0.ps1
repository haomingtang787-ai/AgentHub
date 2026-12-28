#Requires -Version 5.1
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$RootDir = Split-Path -Parent $PSScriptRoot
Write-Host "=== Stage 0 Verification (Windows Native) ===" -ForegroundColor Cyan
Write-Host "Workspace: $RootDir"

# 1. Verify Node.js runtime
$nodeVersion = (& node -v).Trim()
Write-Host "[OK] Node.js: $nodeVersion" -ForegroundColor Green

# 2. Validate JSON files using Windows PowerShell 5.1 ConvertFrom-Json (also catches case-insensitive key collisions!)
$jsonFiles = @(
  "contracts\agent-card.schema.json",
  "contracts\task.schema.json",
  "contracts\message-artifact.schema.json",
  "config\gateway.example.json",
  "config\agents.example.json"
)

foreach ($rel in $jsonFiles) {
  $fullPath = Join-Path $RootDir $rel
  if (-not (Test-Path -LiteralPath $fullPath)) {
    throw "Missing required Stage 0 file: $fullPath"
  }
  $raw = Get-Content -LiteralPath $fullPath -Raw -Encoding UTF8
  $null = $raw | ConvertFrom-Json
  Write-Host "[OK] Valid JSON (PS 5.1 safe): $rel" -ForegroundColor Green
}

# 3. Run Node.js contract & SQLite DDL verification script
$mjsScript = Join-Path $PSScriptRoot "verify-stage0-contracts.mjs"
$checkResult = & node $mjsScript $RootDir
if ($LASTEXITCODE -ne 0) {
  throw "Stage 0 contract & SQLite DDL verification failed with exit code $LASTEXITCODE"
}
Write-Host "[OK] Contracts & SQLite DDL verified: $checkResult" -ForegroundColor Green

# 4. Check default loopback port availability (18790, 18791)
foreach ($port in @(18790, 18791)) {
  $inUse = Get-NetTCPConnection -LocalAddress '127.0.0.1' -LocalPort $port -ErrorAction SilentlyContinue
  if ($inUse) {
    Write-Host "[WARN] 127.0.0.1:$port is currently in use (PID: $($inUse.OwningProcess -join ',')). Change port in config\\gateway.local.json." -ForegroundColor Yellow
  } else {
    Write-Host "[OK] 127.0.0.1:$port is available" -ForegroundColor Green
  }
}

Write-Host "=== Stage 0 Verification Succeeded (Runtime gateway NOT yet implemented) ===" -ForegroundColor Cyan

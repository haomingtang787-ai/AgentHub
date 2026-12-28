#Requires -Version 5.1
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$RootDir = Split-Path -Parent $PSScriptRoot
$cfgPath = Join-Path $RootDir 'config\gateway.local.json'
$cfg = Get-Content -LiteralPath $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
$pidFile = $cfg.storage.pid_file

if (-not (Test-Path -LiteralPath $pidFile)) {
  Write-Host "[INFO] PID file not found ($pidFile). Checking port $($cfg.bind.port)..." -ForegroundColor Yellow
  $conn = Get-NetTCPConnection -LocalAddress '127.0.0.1' -LocalPort ([int]$cfg.bind.port) -ErrorAction SilentlyContinue
  if (-not $conn) {
    Write-Host "[OK] Gateway is not running." -ForegroundColor Green
    exit 0
  }
  $targetPid = $conn[0].OwningProcess
} else {
  $pidData = Get-Content -LiteralPath $pidFile -Raw -Encoding UTF8 | ConvertFrom-Json
  $targetPid = [int]$pidData.pid
}

$proc = Get-Process -Id $targetPid -ErrorAction SilentlyContinue
if ($proc) {
  Write-Host "Stopping Gateway process tree (PID: $targetPid) via taskkill /PID /T /F..." -ForegroundColor Cyan
  $prevPref = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  & taskkill.exe /PID $targetPid /T /F 2>&1 | Out-Null
  $ErrorActionPreference = $prevPref
  Start-Sleep -Milliseconds 500
} else {
  Write-Host "[INFO] Stale PID $targetPid is already exited; cleaning up PID file." -ForegroundColor Yellow
}

if (Test-Path -LiteralPath $pidFile) {
  Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
}

$stillUp = Get-NetTCPConnection -LocalAddress '127.0.0.1' -LocalPort ([int]$cfg.bind.port) -ErrorAction SilentlyContinue
if ($stillUp) {
  throw "Port 127.0.0.1:$($cfg.bind.port) is still bound after stop!"
}
Write-Host "[OK] Gateway stopped cleanly and 127.0.0.1:$($cfg.bind.port) is free." -ForegroundColor Green

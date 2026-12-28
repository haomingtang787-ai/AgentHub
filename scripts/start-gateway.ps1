#Requires -Version 5.1
param(
  [switch]$Background,
  [int]$Port = 0
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$RootDir = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $RootDir

# Enforce proxy bypass & UTF-8 for local Windows gateway
$env:NO_PROXY = '127.0.0.1,localhost,::1'
$env:PYTHONUTF8 = '1'
$env:PYTHONIOENCODING = 'utf-8'

$cfgPath = Join-Path $RootDir 'config\gateway.local.json'
if (-not (Test-Path -LiteralPath $cfgPath)) {
  throw "Missing config\gateway.local.json. Copy config\gateway.example.json first."
}
$cfg = Get-Content -LiteralPath $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
$targetPort = if ($Port -gt 0) { $Port } else { [int]$cfg.bind.port }
if ($Port -gt 0) { $env:GATEWAY_PORT = "$Port" }

# Preflight 1: Ensure data directories exist & harden NTFS ACL to current user only
$dataDir = $cfg.storage.data_dir
New-Item -ItemType Directory -Path $dataDir -Force | Out-Null
if ($cfg.windows.enforce_ntfs_user_only_acl) {
  $curUser = "$env:USERDOMAIN\$env:USERNAME"
  & icacls.exe $dataDir /inheritance:r /grant:r "${curUser}:(OI)(CI)F" | Out-Null
  if ($LASTEXITCODE -ne 0) {
    Write-Warning "icacls returned exit code $LASTEXITCODE on $dataDir (continuing)"
  } else {
    Write-Host "[OK] NTFS ACL restricted to current user ($curUser) on $dataDir" -ForegroundColor Green
  }
}

# Preflight 2: Check port availability
$inUse = Get-NetTCPConnection -LocalAddress '127.0.0.1' -LocalPort $targetPort -ErrorAction SilentlyContinue
if ($inUse) {
  throw "Port 127.0.0.1:$targetPort is already occupied by PID $($inUse.OwningProcess -join ','). Stop existing instance via .\scripts\stop-gateway.ps1 first."
}

$entry = Join-Path $RootDir 'src\main.mjs'
if ($Background) {
  $stdoutLog = Join-Path $cfg.storage.logs_dir 'launcher-stdout.log'
  $stderrLog = Join-Path $cfg.storage.logs_dir 'launcher-stderr.log'
  New-Item -ItemType Directory -Path $cfg.storage.logs_dir -Force | Out-Null

  $proc = Start-Process -FilePath 'node.exe' -ArgumentList @($entry) -WorkingDirectory $RootDir -WindowStyle Hidden -RedirectStandardOutput $stdoutLog -RedirectStandardError $stderrLog -PassThru
  Write-Host "[OK] Gateway started in background (PID: $($proc.Id))" -ForegroundColor Green

  # Wait up to 8s for /api/health
  $healthy = $false
  for ($i = 0; $i -lt 16; $i++) {
    Start-Sleep -Milliseconds 500
    try {
      $resp = Invoke-RestMethod -Uri "http://127.0.0.1:$targetPort/api/health" -Method Get -TimeoutSec 2
      if ($resp.ok) {
        $healthy = $true
        Write-Host "[OK] Dashboard ready at http://127.0.0.1:$targetPort (MCP: http://127.0.0.1:$($cfg.bind.mcp_http_port)/mcp)" -ForegroundColor Cyan
        break
      }
    } catch { }
  }
  if (-not $healthy) {
    throw "Gateway did not become healthy within 8s. Inspect $stderrLog"
  }
} else {
  Write-Host "Starting Local Multi-Agent Collaboration Gateway on http://127.0.0.1:$targetPort (Ctrl+C to stop)..." -ForegroundColor Cyan
  & node.exe $entry
}

#Requires -Version 5.1
param(
  [string]$TaskName = 'LocalAgentGatewayWin'
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if (-not $existing) {
  Write-Host "[OK] Scheduled Task '$TaskName' is not installed." -ForegroundColor Green
  exit 0
}

Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
Write-Host "[OK] Removed Windows Scheduled Task '$TaskName'." -ForegroundColor Green

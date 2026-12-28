#Requires -Version 5.1
param(
  [string]$TaskName = 'LocalAgentGatewayWin'
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$RootDir = Split-Path -Parent $PSScriptRoot
$StartScript = Join-Path $RootDir 'scripts\start-gateway.ps1'
if (-not (Test-Path -LiteralPath $StartScript)) {
  throw "Missing start script: $StartScript"
}

$action = New-ScheduledTaskAction `
  -Execute 'powershell.exe' `
  -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$StartScript`" -Background" `
  -WorkingDirectory $RootDir

$trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -RestartCount 3 `
  -RestartInterval (New-TimeSpan -Minutes 1) `
  -ExecutionTimeLimit ([TimeSpan]::Zero) `
  -MultipleInstances IgnoreNew

Register-ScheduledTask `
  -TaskName $TaskName `
  -Action $action `
  -Trigger $trigger `
  -Principal $principal `
  -Settings $settings `
  -Description 'Auto-starts the Windows-native Local Multi-Agent Collaboration Gateway (127.0.0.1:18790) at user logon without admin privileges.' `
  -Force | Out-Null

$info = Get-ScheduledTask -TaskName $TaskName
Write-Host "[OK] Registered non-admin Windows Scheduled Task: $($info.TaskName) (State: $($info.State))" -ForegroundColor Green
Write-Host "To uninstall anytime: .\scripts\uninstall-autostart.ps1" -ForegroundColor Cyan

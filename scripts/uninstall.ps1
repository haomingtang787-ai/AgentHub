#Requires -Version 5.1
param(
  [Parameter(Mandatory = $true)]
  [string]$InstallDir
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$normDir = [System.IO.Path]::GetFullPath($InstallDir).TrimEnd('\')
$driveRoot = [System.IO.Path]::GetPathRoot($normDir).TrimEnd('\')
if (-not $normDir -or $normDir.Equals($driveRoot, [System.StringComparison]::OrdinalIgnoreCase) -or (-not $normDir.EndsWith('\AgentHub', [System.StringComparison]::OrdinalIgnoreCase))) {
  throw "Refusing to uninstall from unsafe directory: $normDir"
}

# Stop only AgentHub processes launched from this install directory
$exeTarget = Join-Path $normDir 'AgentHub.exe'
Get-Process -Name 'AgentHub' -ErrorAction SilentlyContinue | Where-Object {
  try { $_.Path -and $_.Path.Equals($exeTarget, [System.StringComparison]::OrdinalIgnoreCase) } catch { $false }
} | Stop-Process -Force -ErrorAction SilentlyContinue

# Stop gateway PID only if owned by node.exe or AgentHub.exe
$pidFile = Join-Path $env:LOCALAPPDATA 'AgentHubGateway\data\gateway.pid.json'
if (Test-Path -LiteralPath $pidFile) {
  try {
    $pidObj = Get-Content -LiteralPath $pidFile -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($pidObj.pid) {
      $p = Get-Process -Id ([int]$pidObj.pid) -ErrorAction SilentlyContinue
      if ($p -and $p.ProcessName -match '^(node|AgentHub)$') {
        & taskkill.exe /PID ([int]$pidObj.pid) /T /F 2>$null | Out-Null
      }
    }
  } catch { }
}
Start-Sleep -Milliseconds 800

if (Test-Path -LiteralPath $normDir) {
  Remove-Item -LiteralPath $normDir -Recurse -Force
}

$shortcuts = @(
  (Join-Path ([Environment]::GetFolderPath('Desktop')) 'AgentHub.lnk'),
  (Join-Path ([Environment]::GetFolderPath('Programs')) 'AgentHub.lnk')
)
foreach ($lnk in $shortcuts) {
  if (Test-Path -LiteralPath $lnk) { Remove-Item -LiteralPath $lnk -Force -ErrorAction SilentlyContinue }
}

$runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
if (Test-Path $runKey) {
  Remove-ItemProperty -Path $runKey -Name 'AgentHub' -ErrorAction SilentlyContinue
  Remove-ItemProperty -Path $runKey -Name 'electron.app.AgentHub' -ErrorAction SilentlyContinue
}

$uninstKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\AgentHub'
if (Test-Path $uninstKey) {
  Remove-Item -Path $uninstKey -Recurse -Force -ErrorAction SilentlyContinue
}

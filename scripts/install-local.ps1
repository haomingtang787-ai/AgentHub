#Requires -Version 5.1
<#
.SYNOPSIS
  Native Windows Overwrite Installer for AgentHub (preserves all local user data).
.DESCRIPTION
  Installs or overwrite-updates AgentHub into %LOCALAPPDATA%\Programs\AgentHub,
  creates Desktop & Start Menu shortcuts, registers Windows Apps & Features entry,
  preserves %LOCALAPPDATA%\AgentHubGateway (SQLite DB, rooms, settings, pricing),
  and optionally launches the installed AgentHub.exe.
#>
param(
  [string]$SourceDir = '',
  [string]$ZipPath = '',
  [switch]$FromGitHub,
  [string]$Repo = 'haomingtang787-ai/AgentHub',
  [string]$InstallDir = "$env:LOCALAPPDATA\Programs\AgentHub",
  [switch]$NoLaunch
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

Write-Host "=== AgentHub Windows Native Overwrite Installer ===" -ForegroundColor Cyan

$scriptRoot = if ($PSScriptRoot) { $PSScriptRoot } else { (Get-Location).Path }
$repoRoot = Split-Path -Parent $scriptRoot
$tempStage = $null

try {
  # 1. Resolve installation source (Local dist dir, ZIP file, or GitHub Releases latest)
  if ($FromGitHub) {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    Write-Host "[1/5] Querying GitHub Releases ($Repo)..." -ForegroundColor Yellow
    $apiUrl = "https://api.github.com/repos/$Repo/releases/latest"
    $relRaw = (& curl.exe -fsSL --noproxy '*' -m 15 -H 'Accept: application/vnd.github+json' -H 'User-Agent: AgentHub-Installer/1.0' $apiUrl 2>$null) -join "`n"
    if ($LASTEXITCODE -ne 0 -or -not $relRaw) {
      $relRaw = (& curl.exe -fsSL --ssl-no-revoke -m 15 -H 'Accept: application/vnd.github+json' -H 'User-Agent: AgentHub-Installer/1.0' $apiUrl 2>$null) -join "`n"
    }
    if (-not $relRaw) { throw "Failed to query GitHub Releases for $Repo" }
    $rel = $relRaw | ConvertFrom-Json
    $asset = $rel.assets | Where-Object { $_.name -match 'AgentHub.*win32-x64.*\.zip$' } | Select-Object -First 1
    if (-not $asset) { $asset = $rel.assets | Where-Object { $_.name -match '\.zip$' } | Select-Object -First 1 }
    if (-not $asset) { throw "No Windows ZIP asset found in latest release $($rel.tag_name)" }

    $safeAssetName = Split-Path -Leaf ([string]$asset.name)
    $dlDir = Join-Path $env:LOCALAPPDATA 'AgentHubGateway\updates'
    New-Item -ItemType Directory -Path $dlDir -Force | Out-Null
    $ZipPath = Join-Path $dlDir $safeAssetName
    Write-Host "      Downloading $safeAssetName ($([Math]::Round($asset.size / 1MB, 1)) MB)..."
    & curl.exe -fsSL --noproxy '*' -m 180 -H 'User-Agent: AgentHub-Installer/1.0' -o $ZipPath $asset.browser_download_url
    if ($LASTEXITCODE -ne 0) {
      & curl.exe -fsSL --ssl-no-revoke -m 180 -H 'User-Agent: AgentHub-Installer/1.0' -o $ZipPath $asset.browser_download_url
      if ($LASTEXITCODE -ne 0) { throw "Failed to download $($asset.browser_download_url)" }
    }

    $shaAsset = $rel.assets | Where-Object { $_.name -match 'SHA256' } | Select-Object -First 1
    if ($shaAsset) {
      $shaText = (& curl.exe -fsSL --noproxy '*' -m 15 -H 'User-Agent: AgentHub-Installer/1.0' $shaAsset.browser_download_url 2>$null) -join "`n"
      if ($LASTEXITCODE -ne 0 -or -not $shaText) {
        $shaText = (& curl.exe -fsSL --ssl-no-revoke -m 15 -H 'User-Agent: AgentHub-Installer/1.0' $shaAsset.browser_download_url 2>$null) -join "`n"
      }
      if (-not $shaText) { throw "SHA256 checksum asset could not be fetched; aborting install for safety." }
      $line = ($shaText -split "`r?`n") | Where-Object { $_ -match [regex]::Escape($safeAssetName) } | Select-Object -First 1
      if (-not $line) { throw "No SHA256 entry found for $safeAssetName; aborting install for safety." }
      $expected = ($line.Trim() -split '\s+')[0].ToLower()
      if ($expected -notmatch '^[a-f0-9]{64}$') { throw "Invalid SHA256 checksum format: $expected" }
      $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $ZipPath).Hash.ToLower()
      if ($expected -ne $actual) { throw "SHA-256 mismatch! Expected $expected, got $actual" }
      Write-Host "      SHA-256 verified: $($actual.Substring(0, 16))..." -ForegroundColor Green
    }
  }

  if ($ZipPath) {
    if (-not (Test-Path -LiteralPath $ZipPath)) { throw "Zip file not found: $ZipPath" }
    $tempStage = Join-Path $env:TEMP ("agenthub-install-" + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $tempStage -Force | Out-Null
    Write-Host "[1/5] Extracting $ZipPath..." -ForegroundColor Yellow
    Expand-Archive -LiteralPath $ZipPath -DestinationPath $tempStage -Force
    if (Test-Path -LiteralPath (Join-Path $tempStage 'AgentHub.exe')) {
      $SourceDir = $tempStage
    } else {
      $nested = Get-ChildItem -LiteralPath $tempStage -Directory | Where-Object { Test-Path -LiteralPath (Join-Path $_.FullName 'AgentHub.exe') } | Select-Object -First 1
      if (-not $nested) { throw "AgentHub.exe not found inside $ZipPath" }
      $SourceDir = $nested.FullName
    }
  }

  if (-not $SourceDir) {
    $defaultDist = Join-Path $repoRoot 'dist\AgentHub-win32-x64'
    if (Test-Path -LiteralPath (Join-Path $defaultDist 'AgentHub.exe')) {
      $SourceDir = $defaultDist
    } else {
      throw "No built package found at $defaultDist. Run scripts\build-electron.ps1 first or pass -FromGitHub."
    }
  }
  if (-not (Test-Path -LiteralPath (Join-Path $SourceDir 'AgentHub.exe'))) {
    throw "AgentHub.exe missing in source directory: $SourceDir"
  }

  # 1b. Guard InstallDir against accidental root/parent deletion before robocopy /MIR
  $InstallDir = [System.IO.Path]::GetFullPath($InstallDir).TrimEnd('\')
  $driveRoot = [System.IO.Path]::GetPathRoot($InstallDir).TrimEnd('\')
  if (-not $InstallDir -or $InstallDir.Equals($driveRoot, [System.StringComparison]::OrdinalIgnoreCase) -or (-not $InstallDir.EndsWith('\AgentHub', [System.StringComparison]::OrdinalIgnoreCase))) {
    throw "Unsafe -InstallDir '$InstallDir'. Target path must end with '\AgentHub' and cannot be a drive root."
  }

  # 2. Stop running AgentHub Electron & owned gateway processes safely (verify process identity before kill)
  Write-Host "[2/5] Stopping running AgentHub processes..." -ForegroundColor Yellow
  $targetExe = Join-Path $InstallDir 'AgentHub.exe'
  Get-Process -Name 'AgentHub' -ErrorAction SilentlyContinue | Where-Object {
    try { (-not $_.Path) -or $_.Path.Equals($targetExe, [System.StringComparison]::OrdinalIgnoreCase) } catch { $false }
  } | Stop-Process -Force -ErrorAction SilentlyContinue
  $pidFile = Join-Path $env:LOCALAPPDATA 'AgentHubGateway\data\gateway.pid.json'
  if (Test-Path -LiteralPath $pidFile) {
    try {
      $pidObj = Get-Content -LiteralPath $pidFile -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($pidObj.pid) {
        $gp = Get-Process -Id ([int]$pidObj.pid) -ErrorAction SilentlyContinue
        if ($gp -and $gp.ProcessName -match '^(node|AgentHub)$') {
          & taskkill.exe /PID ([int]$pidObj.pid) /T /F 2>$null | Out-Null
        }
      }
    } catch { }
  }
  Start-Sleep -Milliseconds 900

  # 3. Overwrite-mirror application files into %LOCALAPPDATA%\Programs\AgentHub (preserving data/config & AgentHubGateway!)
  Write-Host "[3/5] Overwrite-installing to $InstallDir..." -ForegroundColor Yellow
  New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
  & robocopy.exe $SourceDir $InstallDir /MIR /XD data config /R:3 /W:1 /NFL /NDL /NJH /NJS /NC /NS | Out-Null
  if ($LASTEXITCODE -ge 8) {
    throw "robocopy overwrite failed with exit code $LASTEXITCODE"
  }

  $installedExe = Join-Path $InstallDir 'AgentHub.exe'
  $iconFile = Join-Path $InstallDir 'resources\app\desktop\icon.ico'
  $pkgJson = Join-Path $InstallDir 'resources\app\package.json'
  $appVer = '1.0.0'
  if (Test-Path -LiteralPath $pkgJson) {
    try { $appVer = (Get-Content -LiteralPath $pkgJson -Raw -Encoding UTF8 | ConvertFrom-Json).version } catch { }
  }

  # 4. Create Desktop & Start Menu shortcuts + Register safe Uninstall Metadata (no quote injection!)
  Write-Host "[4/5] Creating Windows Desktop & Start Menu shortcuts..." -ForegroundColor Yellow
  $wsh = New-Object -ComObject WScript.Shell
  $shortcutPaths = @(
    (Join-Path ([Environment]::GetFolderPath('Desktop')) 'AgentHub.lnk'),
    (Join-Path ([Environment]::GetFolderPath('Programs')) 'AgentHub.lnk')
  )
  foreach ($lnkPath in $shortcutPaths) {
    $sc = $wsh.CreateShortcut($lnkPath)
    $sc.TargetPath = $installedExe
    $sc.WorkingDirectory = $InstallDir
    $sc.Description = "AgentHub v$appVer - Local Multi-Agent Collaboration Desktop"
    if (Test-Path -LiteralPath $iconFile) { $sc.IconLocation = "$iconFile,0" }
    $sc.Save()
  }

  $uninstScript = Join-Path $InstallDir 'resources\app\scripts\uninstall.ps1'
  $uninstKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\AgentHub'
  New-Item -Path $uninstKey -Force | Out-Null
  Set-ItemProperty -Path $uninstKey -Name 'DisplayName' -Value 'AgentHub'
  Set-ItemProperty -Path $uninstKey -Name 'DisplayVersion' -Value $appVer
  Set-ItemProperty -Path $uninstKey -Name 'Publisher' -Value 'AgentHub'
  Set-ItemProperty -Path $uninstKey -Name 'InstallLocation' -Value $InstallDir
  if (Test-Path -LiteralPath $iconFile) {
    Set-ItemProperty -Path $uninstKey -Name 'DisplayIcon' -Value $iconFile
  }
  if (Test-Path -LiteralPath $uninstScript) {
    Set-ItemProperty -Path $uninstKey -Name 'UninstallString' -Value "powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$uninstScript`" -InstallDir `"$InstallDir`""
  } else {
    $escDir = $InstallDir.Replace("'", "''")
    Set-ItemProperty -Path $uninstKey -Name 'UninstallString' -Value "powershell.exe -NoProfile -ExecutionPolicy Bypass -Command `"& { param(`$d) Get-Process AgentHub -EA SilentlyContinue | Stop-Process -Force; if (`$d.EndsWith('\AgentHub')) { Remove-Item -LiteralPath `$d -Recurse -Force } } '$escDir'`""
  }
  Set-ItemProperty -Path $uninstKey -Name 'NoModify' -Value 1 -Type DWord
  Set-ItemProperty -Path $uninstKey -Name 'NoRepair' -Value 1 -Type DWord

  if ($FromGitHub -and $ZipPath -and (Test-Path -LiteralPath $ZipPath)) {
    Remove-Item -LiteralPath $ZipPath -Force -ErrorAction SilentlyContinue
  }

  Write-Host "[OK] AgentHub v$appVer installed cleanly to $InstallDir" -ForegroundColor Green
  Write-Host "     User data preserved at: $env:LOCALAPPDATA\AgentHubGateway" -ForegroundColor DarkGray

  # 5. Launch installed app
  if (-not $NoLaunch) {
    Write-Host "[5/5] Launching installed AgentHub.exe..." -ForegroundColor Yellow
    Start-Process -FilePath $installedExe -WorkingDirectory $InstallDir
  }
} finally {
  if ($tempStage -and (Test-Path -LiteralPath $tempStage)) {
    Remove-Item -LiteralPath $tempStage -Recurse -Force -ErrorAction SilentlyContinue
  }
}

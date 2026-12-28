#Requires -Version 5.1
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$RootDir = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $RootDir

& node.exe (Join-Path $PSScriptRoot 'backup-gateway.mjs')
if ($LASTEXITCODE -ne 0) {
  throw "Hot SQLite backup failed with exit code $LASTEXITCODE"
}

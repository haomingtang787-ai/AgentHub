@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo === 正在停止本地多 Agent 协作群聊网关 ===
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\stop-gateway.ps1"
pause

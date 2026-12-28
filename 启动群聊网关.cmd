@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo === 正在启动本地多 Agent 协作群聊网关 (Windows Native) ===
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start-gateway.ps1" -Background
if %ERRORLEVEL% NEQ 0 (
  echo [失败] 启动异常，请检查上方错误信息。
  pause
  exit /b %ERRORLEVEL%
)
start "" "http://127.0.0.1:18790"
echo [完成] 已在浏览器打开 http://127.0.0.1:18790 （可关闭此窗口，停止请双击 停止群聊网关.cmd）
timeout /t 4 >nul

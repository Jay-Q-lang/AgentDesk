@echo off
chcp 65001 >nul
setlocal
set "HUB_PORT=3220"

echo [AgentDesk] 正在停止端口 %HUB_PORT% 上的服务...
powershell -NoProfile -Command "$pids = Get-NetTCPConnection -LocalPort %HUB_PORT% -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique; if (-not $pids) { Write-Host '[AgentDesk] 当前未检测到运行中的服务。'; exit 0 }; foreach ($p in $pids) { Stop-Process -Id $p -Force -ErrorAction SilentlyContinue; Write-Host ('[AgentDesk] 已停止进程 PID=' + $p) }"
timeout /t 2 >nul

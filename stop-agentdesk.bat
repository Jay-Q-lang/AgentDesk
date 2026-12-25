@echo off
setlocal
set "HUB_PORT=3220"

echo [AgentDesk] Stopping server on port %HUB_PORT% ...
powershell -NoProfile -Command "$pids = Get-NetTCPConnection -LocalPort %HUB_PORT% -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique; if (-not $pids) { Write-Host '[AgentDesk] No running server found.'; exit 0 }; foreach ($p in $pids) { Stop-Process -Id $p -Force -ErrorAction SilentlyContinue; Write-Host ('[AgentDesk] Stopped PID=' + $p) }"
timeout /t 2 >nul

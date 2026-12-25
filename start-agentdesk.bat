@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

set "HUB_PORT=3220"
set "HUB_HOST=0.0.0.0"

echo [AgentDesk] 正在检查端口 %HUB_PORT% ...
powershell -NoProfile -Command "$c = Get-NetTCPConnection -LocalPort %HUB_PORT% -State Listen -ErrorAction SilentlyContinue; if ($c) { exit 0 } else { exit 1 }"
if %errorlevel%==0 (
  echo [AgentDesk] 服务已在后台运行，正在打开浏览器...
  start "" "http://127.0.0.1:%HUB_PORT%"
  exit /b 0
)

if not exist "node_modules" (
  echo [AgentDesk] 首次启动，正在安装依赖并构建前端...
  call npm install
  call npm run build
)

echo [AgentDesk] 正在后台启动服务（关闭本窗口不会停止服务）...
powershell -NoProfile -Command "$env:HUB_PORT='%HUB_PORT%'; $env:HUB_HOST='%HUB_HOST%'; if (-not $env:HOME) { $env:HOME=$env:USERPROFILE }; Start-Process -FilePath 'node' -ArgumentList '--import','tsx','server/index.ts' -WorkingDirectory '%CD%' -WindowStyle Hidden"

echo [AgentDesk] 等待服务就绪...
powershell -NoProfile -Command "for ($i=0; $i -lt 30; $i++) { Start-Sleep -Milliseconds 300; $c = Get-NetTCPConnection -LocalPort %HUB_PORT% -State Listen -ErrorAction SilentlyContinue; if ($c) { exit 0 } }; exit 1"

if %errorlevel%==0 (
  echo [AgentDesk] 启动成功！正在打开 http://127.0.0.1:%HUB_PORT% ...
  start "" "http://127.0.0.1:%HUB_PORT%"
) else (
  echo [AgentDesk] 启动超时，请运行 npm start 查看日志。
  pause
)

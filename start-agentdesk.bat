@echo off
setlocal
cd /d "%~dp0"

set "HUB_PORT=3220"
set "HUB_HOST=0.0.0.0"

echo [AgentDesk] Checking port %HUB_PORT% ...
powershell -NoProfile -Command "if (Get-NetTCPConnection -LocalPort %HUB_PORT% -State Listen -ErrorAction SilentlyContinue) { exit 0 } else { exit 1 }"
if %errorlevel%==0 (
  echo [AgentDesk] Already running on http://127.0.0.1:%HUB_PORT% - opening browser...
  start "" "http://127.0.0.1:%HUB_PORT%"
  timeout /t 2 >nul
  exit /b 0
)

set "NODE_EXE="
for /f "delims=" %%I in ('where node 2^>nul') do if not defined NODE_EXE set "NODE_EXE=%%I"
if not defined NODE_EXE if exist "D:\Program Files\nodejs\node.exe" set "NODE_EXE=D:\Program Files\nodejs\node.exe"
if not defined NODE_EXE if exist "C:\Program Files\nodejs\node.exe" set "NODE_EXE=C:\Program Files\nodejs\node.exe"

if not defined NODE_EXE (
  echo [AgentDesk] ERROR: node.exe not found. Please install Node.js 22+.
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo [AgentDesk] First run: installing dependencies and building UI...
  call npm install
  call npm run build
)

echo [AgentDesk] Starting background server using: "%NODE_EXE%"
powershell -NoProfile -Command "$env:HUB_PORT='%HUB_PORT%'; $env:HUB_HOST='%HUB_HOST%'; if (-not $env:HOME) { $env:HOME=$env:USERPROFILE }; Start-Process -FilePath '%NODE_EXE%' -ArgumentList '--import','tsx','server/index.ts' -WorkingDirectory '%CD%' -WindowStyle Hidden"

echo [AgentDesk] Waiting for server on port %HUB_PORT% ...
powershell -NoProfile -Command "for ($i=0; $i -lt 30; $i++) { Start-Sleep -Milliseconds 300; if (Get-NetTCPConnection -LocalPort %HUB_PORT% -State Listen -ErrorAction SilentlyContinue) { exit 0 } }; exit 1"

if %errorlevel%==0 (
  echo [AgentDesk] Started! Opening http://127.0.0.1:%HUB_PORT% ...
  start "" "http://127.0.0.1:%HUB_PORT%"
  timeout /t 2 >nul
) else (
  echo [AgentDesk] Startup timed out. Running foreground to show error:
  "%NODE_EXE%" --import tsx server/index.ts
  pause
)

@echo off
title Trading 212 Live Portfolio Tracker
cd /d "%~dp0"

echo ==============================================================
echo    Trading 212 Live Portfolio Tracker
echo ==============================================================
echo.

where node >nul 2>&1
if errorlevel 1 (
  echo [!] Node.js is not installed on this PC yet.
  echo     Opening https://nodejs.org so you can install the free LTS version...
  echo     After installing Node.js, double-click this file again!
  echo.
  start "" "https://nodejs.org/"
  pause
  exit /b 1
)

if exist ".git" (
  where git >nul 2>&1
  if not errorlevel 1 (
    echo Checking for latest dashboard updates from GitHub...
    git pull --ff-only >nul 2>&1
    if not errorlevel 1 (
      echo Updates checked - running the latest version!
    ) else (
      echo Could not reach GitHub right now - continuing with local copy.
    )
    echo.
  )
)

if not exist ".env" (
  echo First-time setup: let's add your Trading 212 API keys.
  echo.
  node scripts\setup-keys.mjs
  if errorlevel 1 (
    pause
    exit /b 1
  )
)

if exist ".env" (
  if not exist "data\orders_cache.json" (
    if not exist "data\invest_orders_cache.json" (
      echo First launch detected - downloading your Trading 212 history...
      echo.
      node scripts\sync-full-history.mjs
      echo.
    )
  )
)

node -e "fetch('http://127.0.0.1:3212/api/health',{signal:AbortSignal.timeout(1200)}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >nul 2>&1
if not errorlevel 1 (
  echo Dashboard is already running! Opening it in your browser...
  start "" "http://127.0.0.1:3212"
  timeout /t 2 /nobreak >nul
  exit /b 0
)

echo Starting live server and opening your browser...
echo (Keep this window open while using the dashboard. Close it to stop.)
echo.

start "" /b cmd /c "timeout /t 2 /nobreak >nul & start \"\" \"http://127.0.0.1:3212\""
node server.mjs

echo.
echo Server stopped.
pause

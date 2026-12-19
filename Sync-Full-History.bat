@echo off
title Trading 212 — Full History Sync
cd /d "%~dp0"

where node >nul 2>&1
if errorlevel 1 (
  echo Node.js is required first. Opening https://nodejs.org ...
  start "" "https://nodejs.org/"
  pause
  exit /b 1
)

node scripts\sync-full-history.mjs
echo.
pause

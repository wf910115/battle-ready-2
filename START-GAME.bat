@echo off
title Battle Ready - Ultimate Alien
cd /d "%~dp0"

if not exist package.json (
  echo Please put START-GAME.bat inside the battle-ready-phaser folder,
  echo next to package.json, then double-click it again.
  pause
  exit /b 1
)

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found. Please install the LTS version from nodejs.org first.
  pause
  exit /b 1
)

if not exist node_modules\phaser (
  echo First run: installing game packages, please wait...
  call npm.cmd install
  if errorlevel 1 (
    echo Install failed. Please take a screenshot of this window.
    pause
    exit /b 1
  )
)

echo Starting Battle Ready...
echo Your browser will open automatically. Keep this window open while playing.
echo Press Ctrl+C in this window to stop the game.
call npm.cmd run dev -- --open
pause

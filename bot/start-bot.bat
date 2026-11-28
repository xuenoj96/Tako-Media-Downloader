@echo off
rem Starts the GrabmOJi Telegram bot. Keep the window open while you want to use it; close it to stop.
setlocal
cd /d "%~dp0"
if not exist ".venv\Scripts\python.exe" (
  echo Run the setup first:  powershell -ExecutionPolicy Bypass -File "%~dp0setup.ps1"
  pause
  exit /b 1
)
title GrabmOJi bot
set PYTHONUTF8=1
".venv\Scripts\python.exe" -u bot.py
if errorlevel 1 (
  echo.
  echo Bot stopped with an error. Check bot\bot.log for details.
)
pause

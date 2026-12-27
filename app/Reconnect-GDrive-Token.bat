@echo off
title T3 Code - Reconnect Google Drive Token
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0t3-gdrive-sync.ps1" -Reconnect
echo.
pause

@echo off
setlocal
set "SCRIPT=%~dp0t3-sync-ui-server.mjs"

:: Ultra-fast single-process launch (zero PowerShell cold-start overhead!)
node.exe -e "require('node:sqlite');require('node:child_process').spawn(process.execPath,[process.argv[1]],{detached:true,stdio:'ignore',windowsHide:true}).unref()" "%SCRIPT%" >nul 2>nul && exit /b 0

:: Fallback: use T3 Code's bundled Electron runtime in Node mode
set "T3EXE=%LOCALAPPDATA%\Programs\t3code\T3 Code (Beta).exe"
if exist "%T3EXE%" (
    set "ELECTRON_RUN_AS_NODE=1"
    "%T3EXE%" -e "require('node:child_process').spawn(process.execPath,[process.argv[1]],{detached:true,stdio:'ignore',windowsHide:true,env:process.env}).unref()" "%SCRIPT%" >nul 2>nul && exit /b 0
)

echo [ERROR] Neither Node.js 22.5+ nor T3 Code was found on this PC.
pause
exit /b 1

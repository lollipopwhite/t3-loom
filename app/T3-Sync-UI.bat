@echo off
setlocal
set "SCRIPT=%~dp0t3-sync-ui-server.mjs"

:: Prefer Node.js 22.5+ (with built-in node:sqlite)
where node.exe >nul 2>nul
if %ERRORLEVEL%==0 (
    node.exe -e "try{require('node:sqlite');process.exit(0)}catch{process.exit(1)}" >nul 2>nul
    if %ERRORLEVEL%==0 (
        powershell.exe -NoProfile -WindowStyle Hidden -Command "Start-Process -FilePath 'node.exe' -ArgumentList '\"%SCRIPT%\"' -WindowStyle Hidden"
        exit /b 0
    )
)

:: Fallback: use T3 Code's bundled Electron runtime in Node mode (zero extra install!)
set "T3EXE=%LOCALAPPDATA%\Programs\t3code\T3 Code (Beta).exe"
if exist "%T3EXE%" (
    powershell.exe -NoProfile -WindowStyle Hidden -Command "$env:ELECTRON_RUN_AS_NODE='1'; Start-Process -FilePath '%T3EXE%' -ArgumentList '\"%SCRIPT%\"' -WindowStyle Hidden"
    exit /b 0
)

echo [ERROR] Neither Node.js 22.5+ nor T3 Code was found on this PC.
pause
exit /b 1

@echo off
chcp 65001 >nul
cd /d "%~dp0"
start "" cmd /c "timeout /t 2 >nul & start http://localhost:3456"
rem ============================================================================
rem Opens the browser once (above), then runs the server through launcher.js:
rem output is shown here and appended to logs\server.log (UTF-8);
rem if the server exits unexpectedly it restarts after 3s (up to 5 times).
rem Ctrl+C or closing this window stops it.
node launcher.js server.js
pause

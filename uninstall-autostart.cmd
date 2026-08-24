@echo off
REM ============================================================
REM  Remove FB Poster from Windows auto-start and stop it.
REM ============================================================
setlocal
set "STARTUP=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup"
set "SHORTCUT=%STARTUP%\FB-Poster.lnk"

if exist "%SHORTCUT%" (
  del "%SHORTCUT%"
  echo [OK] Autostart shortcut removed.
) else (
  echo [INFO] No autostart shortcut found.
)

echo Stopping any running server on port 8081...
for /f "tokens=5" %%p in ('netstat -ano ^| findstr ":8081" ^| findstr "LISTENING"') do (
  taskkill /F /PID %%p >nul 2>&1
)
echo [OK] Done.
pause

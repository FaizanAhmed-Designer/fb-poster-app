@echo off
REM =====================================================================
REM  FB POSTER - SERVER MODE (selling / credits, localhost test)
REM  Ye 2 cheezein chalata hai:
REM    1) License server  (port 8090) - credits, login, Stripe, FB posting
REM    2) Desktop app      (port 8081) - user ka UI, login+credits+connect
REM  Dono localhost par. Client server-mode mein chalta hai, is liye
REM  posting license server se hoti hai aur har post 1 credit kharch karta hai.
REM =====================================================================
cd /d "%~dp0"

REM --- Make project-local ffprobe visible for Reel duration/resolution checks ---
set "PATH=%~dp0tools\bin;%PATH%"

echo [SERVER MODE] Launching License Server on http://127.0.0.1:8090 ...
start "FB License Server" cmd /k "cd /d %~dp0license-server && node server.cjs"

echo [SERVER MODE] Waiting 3s for license server to boot...
timeout /t 3 /nobreak >nul

echo [SERVER MODE] Launching Desktop App (server-mode) on http://127.0.0.1:8081 ...
set APP_MODE=server
set PORT=8081
set LICENSE_SERVER_URL=http://127.0.0.1:8090

:loop
echo.
echo [SERVER MODE] Starting Desktop App at %date% %time%
echo [SERVER MODE] Open browser: http://127.0.0.1:8081
echo.
node server.cjs
set EXITCODE=%errorlevel%
if "%EXITCODE%"=="2" (
  echo.
  echo [SERVER MODE] Startup failed due to a configuration problem ^(see the message above^).
  echo [SERVER MODE] This will NOT fix itself by restarting. Fix the issue, then run this file again.
  echo.
  pause
  exit /b 2
)
echo [SERVER MODE] Desktop app exited (code %EXITCODE%). Restarting in 5s...
timeout /t 5 /nobreak >nul
goto loop

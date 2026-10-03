@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0.."
set "INSTALL_DIR=%CD%"
if not defined FBPOSTER_DATA_DIR set "FBPOSTER_DATA_DIR=%LOCALAPPDATA%\FBPoster"
set "DATA_DIR=%FBPOSTER_DATA_DIR%"
set "DOTENV_CONFIG_PATH=%DATA_DIR%\.env"

REM --- Make sure the database is provisioned and running ---
call "%~dp0ensure-pg.cmd"
if errorlevel 1 (
  echo [FB POSTER] Cannot start without the database. See the message above.
  pause
  exit /b 1
)

REM --- Load .env into this shell so PORT is known for the browser URL ---
for /f "usebackq tokens=1,* delims==" %%a in ("%DATA_DIR%\.env") do (
  set "k=%%a"
  if not "!k:~0,1!"=="#" if not "%%a"=="" set "%%a=%%b"
)
if not defined PORT set "PORT=8081"

REM --- Bundled node + ffprobe on PATH (ffprobe powers Reel duration/resolution checks) ---
set "PATH=%INSTALL_DIR%\runtime\node;%INSTALL_DIR%\runtime\ffprobe;%PATH%"

REM --- Open the browser once, then run under a watchdog ---
start "" "http://127.0.0.1:%PORT%"

:loop
echo.
echo [FB POSTER] Starting at %date% %time%  ->  http://127.0.0.1:%PORT%
echo [FB POSTER] Close this window to stop the app.
echo.
"%INSTALL_DIR%\runtime\node\node.exe" server.cjs
set "EXITCODE=%errorlevel%"
if "%EXITCODE%"=="2" (
  echo.
  echo [FB POSTER] Startup failed due to a configuration problem ^(see above^).
  echo [FB POSTER] Restarting will not help. Fix it, then run this again.
  echo.
  pause
  exit /b 2
)
echo [FB POSTER] Server exited ^(code %EXITCODE%^). Restarting in 5s...
timeout /t 5 /nobreak >nul
goto loop

@echo off
setlocal enabledelayedexpansion
REM Bundled health check. Makes NO changes. No Windows-service assumption.
if not defined FBPOSTER_DATA_DIR set "FBPOSTER_DATA_DIR=%LOCALAPPDATA%\FBPoster"
set "DATA_DIR=%FBPOSTER_DATA_DIR%"

REM Read PG_PORT / PORT from the data-dir .env (defaults 5433 / 8081).
set "PG_PORT=5433"
set "PORT=8081"
if exist "%DATA_DIR%\.env" (
  for /f "usebackq tokens=1,* delims==" %%a in ("%DATA_DIR%\.env") do (
    set "k=%%a"
    if not "!k:~0,1!"=="#" (
      if "%%a"=="PG_PORT" set "PG_PORT=%%b"
      if "%%a"=="PORT" set "PORT=%%b"
    )
  )
)

echo ============================================================
echo  FB Poster - status
echo ============================================================
set "RC=0"

echo [1] PostgreSQL on 127.0.0.1:%PG_PORT%
powershell -NoProfile -Command "if((Test-NetConnection 127.0.0.1 -Port %PG_PORT% -WarningAction SilentlyContinue).TcpTestSucceeded){exit 0}else{exit 1}" >nul 2>&1
if errorlevel 1 ( echo     FAIL - database not reachable & set "RC=1" ) else ( echo     PASS )

echo [2] App on 127.0.0.1:%PORT%
powershell -NoProfile -Command "if((Test-NetConnection 127.0.0.1 -Port %PORT% -WarningAction SilentlyContinue).TcpTestSucceeded){exit 0}else{exit 1}" >nul 2>&1
if errorlevel 1 ( echo     FAIL - app not running & set "RC=1" ) else ( echo     PASS )

echo [3] Autostart
schtasks /Query /TN "FBPoster247" >nul 2>&1
if not errorlevel 1 ( echo     PASS - 24/7 task present ) else (
  if exist "%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\FB-Poster.lnk" (
    echo     PASS - starts at logon ^(Startup shortcut^)
  ) else (
    echo     NOTE - no autostart. Run Enable-247-admin.cmd, or add the Startup shortcut.
  )
)

echo.
if "%RC%"=="0" ( echo  Result: PASS ) else ( echo  Result: FAIL - see above )
echo ============================================================
pause
endlocal & exit /b %RC%

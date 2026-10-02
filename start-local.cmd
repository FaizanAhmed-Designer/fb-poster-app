@echo off
REM =====================================================================
REM  FB POSTER - LOCAL MODE (free, no license / no credits)
REM  Normal app: aap khud FB token connect karte hain, posting aapke
REM  apne PC se hoti hai. Koi credit kharch nahi hota. Sell ke liye nahi.
REM =====================================================================
cd /d "%~dp0"
set APP_MODE=local
set PORT=8081
set PG_PORT=5433

REM --- Make project-local ffprobe visible for Reel duration/resolution checks ---
set "PATH=%~dp0tools\bin;%PATH%"

REM --- Preflight: stop any old instance of THIS server so a stale crash-looping
REM --- window (running pre-fix code) can't hold things hostage or confuse you.
echo [LOCAL MODE] Preflight: clearing any previous FB Poster instance...
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*server.cjs*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }" >nul 2>&1

REM --- Preflight: is PostgreSQL reachable? If not, try to start it automatically.
echo [LOCAL MODE] Preflight: checking PostgreSQL on 127.0.0.1:%PG_PORT% ...
powershell -NoProfile -Command "if ((Test-NetConnection 127.0.0.1 -Port %PG_PORT% -WarningAction SilentlyContinue).TcpTestSucceeded) { exit 0 } else { exit 1 }" >nul 2>&1
if errorlevel 1 (
  echo [LOCAL MODE] PostgreSQL is NOT running. Attempting to start service...
  powershell -NoProfile -Command "Start-Service -Name 'postgresql' -ErrorAction SilentlyContinue; Start-Sleep -Seconds 2; Start-Service -Name 'postgresql-x64-13' -ErrorAction SilentlyContinue; Start-Sleep -Seconds 2; Start-Service -Name 'postgresql-14' -ErrorAction SilentlyContinue; Start-Sleep -Seconds 2; Start-Service -Name 'postgresql-15' -ErrorAction SilentlyContinue; Start-Sleep -Seconds 2; Start-Service -Name 'postgresql-16' -ErrorAction SilentlyContinue; Start-Sleep -Seconds 3; if ((Test-NetConnection 127.0.0.1 -Port %PG_PORT% -WarningAction SilentlyContinue).TcpTestSucceeded) { exit 0 } else { exit 1 }" >nul 2>&1
  if errorlevel 1 (
    echo.
    echo [LOCAL MODE] PostgreSQL is NOT running on 127.0.0.1:%PG_PORT%.
    echo [LOCAL MODE] The app cannot start without the database.
    echo [LOCAL MODE] Fix: start your PostgreSQL service manually, then run this file again.
    echo.
    pause
    exit /b 2
  )
  echo [LOCAL MODE] PostgreSQL started successfully.
)

:loop
echo.
echo [LOCAL MODE] Starting FB Poster at %date% %time%
echo [LOCAL MODE] Once you see "listening on..." below, open your browser to:
echo [LOCAL MODE]   http://localhost:8081    or    http://127.0.0.1:8081
echo.
node server.cjs
set EXITCODE=%errorlevel%
if "%EXITCODE%"=="2" (
  echo.
  echo [LOCAL MODE] Startup failed due to a configuration problem ^(see the message above^).
  echo [LOCAL MODE] This will NOT fix itself by restarting. Fix the issue, then run this file again.
  echo.
  pause
  exit /b 2
)
echo [LOCAL MODE] Server exited (code %EXITCODE%). Restarting in 5 seconds...
timeout /t 5 /nobreak >nul
goto loop

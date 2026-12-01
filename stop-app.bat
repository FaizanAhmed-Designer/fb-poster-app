@echo off
setlocal enabledelayedexpansion
REM =====================================================================
REM  Stop FB Poster.
REM
REM  Stops the hidden watchdog FIRST: start-hidden.vbs restarts the server
REM  5 seconds after it dies, so killing only node would just get it back.
REM  Then kills only the PID listening on the app port.
REM
REM  Deliberately NOT `taskkill /IM node.exe /F` -- that would kill every
REM  Node process on this machine, including unrelated tools and dev
REM  servers. And by default it does NOT stop PostgreSQL, because the
REM  portable cluster is shared with the dev instance on port 8099.
REM  Pass --with-db to stop the database as well.
REM =====================================================================
cd /d "%~dp0"

set PORT=8081
set PG_PORT=5433
set PG_DUMP=
set PGDATA=
if exist "%~dp0.env" (
  for /f "usebackq tokens=1,* delims==" %%a in ("%~dp0.env") do (
    if /i "%%a"=="PORT" set "PORT=%%b"
    if /i "%%a"=="PG_PORT" set "PG_PORT=%%b"
    if /i "%%a"=="PG_DUMP" set "PG_DUMP=%%b"
    if /i "%%a"=="PGDATA" set "PGDATA=%%b"
  )
)
if "%PGDATA%"=="" set "PGDATA=D:\01-Coding-Projects\outreachpro-data\pgdata"
if "%PG_DUMP%"=="" (
  set "PGCTL=D:\01-Coding-Projects\outreachpro-data\postgresql\pgsql\bin\pg_ctl.exe"
) else (
  for %%f in ("%PG_DUMP%") do set "PGCTL=%%~dpfpg_ctl.exe"
)

echo [STOP] 1/3 stopping the hidden watchdog (start-hidden.vbs)...
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='wscript.exe'\" | Where-Object { $_.CommandLine -like '*start-hidden.vbs*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }" >nul 2>&1

echo [STOP] 2/3 stopping the server on port %PORT%...
set FOUND=0
for /f "tokens=5" %%p in ('netstat -ano ^| findstr ":%PORT%" ^| findstr "LISTENING"') do (
  set FOUND=1
  taskkill /F /PID %%p >nul 2>&1
)
if "%FOUND%"=="0" echo [STOP] nothing was listening on %PORT%.

if /i "%~1"=="--with-db" (
  echo [STOP] 3/3 stopping PostgreSQL on port %PG_PORT%...
  if exist "%PGCTL%" (
    "%PGCTL%" -D "%PGDATA%" -m fast stop
  ) else (
    echo [STOP] pg_ctl not found at "%PGCTL%" -- database left running.
  )
) else (
  REM No parentheses in this echo: a ")" inside a parenthesised block ends the
  REM block early and cmd then chokes on the leftover words.
  echo [STOP] 3/3 leaving PostgreSQL running - it is shared with dev. Use: stop-app.bat --with-db
)

echo [STOP] done.
endlocal

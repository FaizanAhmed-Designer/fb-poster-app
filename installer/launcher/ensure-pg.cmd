@echo off
setlocal
REM Ensure the bundled PostgreSQL cluster exists and is running. Idempotent.
if not defined FBPOSTER_DATA_DIR set "FBPOSTER_DATA_DIR=%LOCALAPPDATA%\FBPoster"
set "DATA_DIR=%FBPOSTER_DATA_DIR%"
set "PGDATA=%DATA_DIR%\data\pgdata"
set "PGCTL=%~dp0..\runtime\pgsql\bin\pg_ctl.exe"

if not exist "%PGDATA%\PG_VERSION" (
  call "%~dp0provision.cmd"
  exit /b %errorlevel%
)
if not exist "%DATA_DIR%\logs" mkdir "%DATA_DIR%\logs"

"%PGCTL%" status -D "%PGDATA%" >nul 2>&1
if errorlevel 1 (
  echo [FB POSTER] Starting PostgreSQL...
  "%PGCTL%" -D "%PGDATA%" -l "%DATA_DIR%\logs\pg.log" -w start
  if errorlevel 1 (
    echo [FB POSTER] ERROR: PostgreSQL failed to start. See "%DATA_DIR%\logs\pg.log".
    exit /b 1
  )
)
endlocal
exit /b 0

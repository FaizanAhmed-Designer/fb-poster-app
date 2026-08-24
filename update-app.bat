@echo off
setlocal enabledelayedexpansion

echo ============================================================
echo  FB Poster - Safe Update (data will NOT be deleted)
echo ============================================================
echo.

set APP_DIR=%~dp0

cd /d "%APP_DIR%"

rem ---- Load DB settings from .env if present (fallback to defaults) ----
set PG_HOST=127.0.0.1
set PG_PORT=5433
set PG_USER=outreachpro
set PG_PASSWORD=outreachpro
set PG_DATABASE=fb_poster
if exist "%APP_DIR%.env" (
  for /f "usebackq tokens=1,* delims==" %%a in ("%APP_DIR%.env") do (
    set "line=%%a"
    if not "!line:~0,1!"=="#" (
      if "%%a"=="PG_HOST" set "PG_HOST=%%b"
      if "%%a"=="PG_PORT" set "PG_PORT=%%b"
      if "%%a"=="PG_USER" set "PG_USER=%%b"
      if "%%a"=="PG_PASSWORD" set "PG_PASSWORD=%%b"
      if "%%a"=="PG_DATABASE" set "PG_DATABASE=%%b"
    )
  )
)

echo [1/5] Stopping any running FB Poster instance...
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*server.cjs*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }" >nul 2>&1
timeout /t 2 /nobreak >nul
echo Done.
echo.

echo [2/5] Backing up database...
if not exist "%APP_DIR%backups" mkdir "%APP_DIR%backups"
for /f "tokens=1-4 delims=/: " %%a in ("%date% %time%") do set ts=%%a%%b%%c-%%d
set BACKUP_FILE=%APP_DIR%backups\fb_poster-pre-update-%ts%.sql
set PGPASSWORD=%PG_PASSWORD%

rem ---- Locate pg_dump: PATH, then PG_DUMP env, then common install dirs ----
set "PGDUMP="
if defined PG_DUMP if exist "%PG_DUMP%" set "PGDUMP=%PG_DUMP%"
if not defined PGDUMP (
  where pg_dump >nul 2>&1
  if not errorlevel 1 set "PGDUMP=pg_dump"
)
if not defined PGDUMP if exist "C:\pgsql16\bin\pg_dump.exe" set "PGDUMP=C:\pgsql16\bin\pg_dump.exe"
if not defined PGDUMP (
  for /d %%d in ("C:\Program Files\PostgreSQL\*") do (
    if not defined PGDUMP if exist "%%d\bin\pg_dump.exe" set "PGDUMP=%%d\bin\pg_dump.exe"
  )
)
if not defined PGDUMP (
  echo [ERROR] pg_dump not found.
  echo Install PostgreSQL client tools or set PG_DUMP to the full path of pg_dump.exe.
  pause
  exit /b 1
)

"%PGDUMP%" -h %PG_HOST% -p %PG_PORT% -U %PG_USER% -d %PG_DATABASE% -F p -f "%BACKUP_FILE%"
if errorlevel 1 (
  echo [WARNING] pg_dump failed. Make sure PostgreSQL is running on %PG_HOST%:%PG_PORT%.
  echo If you want to continue without backup, press any key...
  pause >nul
) else (
  echo Backup saved: %BACKUP_FILE%
)
echo.

echo [3/5] Updating application code...
echo If you use git, run: git pull
echo If you downloaded a zip, replace the files now.
echo.
echo Press any key after you have updated the code...
pause >nul
echo.

echo [4/5] Verifying database connection...
powershell -NoProfile -Command "if ((Test-NetConnection %PG_HOST% -Port %PG_PORT% -WarningAction SilentlyContinue).TcpTestSucceeded) { exit 0 } else { exit 1 }" >nul 2>&1
if errorlevel 1 (
  echo [ERROR] PostgreSQL is NOT running on %PG_HOST%:%PG_PORT%.
  echo Start PostgreSQL service and run this script again.
  pause
  exit /b 1
)
echo Done.
echo.

echo [5/5] Starting FB Poster...
start "FB Poster" cmd /c "start-local.cmd"
echo.
echo ============================================================
echo  Update complete. Your data is safe in PostgreSQL.
echo  Backup location: %BACKUP_FILE%
echo ============================================================
echo.
pause

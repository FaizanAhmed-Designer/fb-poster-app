@echo off
setlocal

set APP_DIR=%~dp0
set BACKUP_DIR=%APP_DIR%backups

if not exist "%BACKUP_DIR%" mkdir "%BACKUP_DIR%"

for /f "tokens=1-4 delims=/: " %%a in ("%date% %time%") do set ts=%%a%%b%%c-%%d
set BACKUP_FILE=%BACKUP_DIR%\fb_poster-%%a%%b%%c-%%d.sql

echo Backing up database to:
echo %BACKUP_FILE%
echo.

set PGPASSWORD=%PG_PASSWORD%
if "%PG_PASSWORD%"=="" set PGPASSWORD=outreachpro

where pg_dump >nul 2>&1
if errorlevel 1 (
  echo [ERROR] pg_dump not found in PATH.
  echo Install PostgreSQL tools or add them to your system PATH.
  echo You can also set PG_DUMP environment variable to the full path.
  pause
  exit /b 1
)

pg_dump -h 127.0.0.1 -p 5433 -U outreachpro -d fb_poster -F p -f "%BACKUP_FILE%"
if errorlevel 1 (
  echo [ERROR] Backup failed. Make sure PostgreSQL is running.
) else (
  echo [OK] Backup completed successfully.
)

echo.
pause

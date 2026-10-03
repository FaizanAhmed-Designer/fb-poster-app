@echo off
setlocal
REM =====================================================================
REM  Registers the portable PostgreSQL (port 5433) as a Windows service
REM  so it starts at BOOT, before logon. Run this ONCE from an
REM  "Run as administrator" prompt.
REM
REM  Why: postgres currently runs as a manually-launched process with no
REM  parent and no startup entry, so a reboot leaves it dead. The app then
REM  exits 2 (ECONNREFUSED is treated as fatal config) and waits on a
REM  keypress forever - autostart launches it into a dead end.
REM
REM  Service name is deliberately "postgresql-16" because start-local.cmd's
REM  preflight already tries to Start-Service that exact name, so the app
REM  can also revive the database itself.
REM =====================================================================

net session >nul 2>&1
if errorlevel 1 (
  echo [ERROR] This must run as Administrator.
  echo         Right-click the file, choose "Run as administrator".
  pause
  exit /b 1
)

set "PGHOME=D:\01-Coding-Projects\outreachpro-data\postgresql\pgsql"
set "PGDATA=D:\01-Coding-Projects\outreachpro-data\pgdata"
set "SVC=postgresql-16"
set "PGPORT=5433"

if not exist "%PGHOME%\bin\pg_ctl.exe" (
  echo [ERROR] pg_ctl.exe not found under "%PGHOME%\bin".
  echo         Edit PGHOME at the top of this file to match your install.
  pause
  exit /b 1
)
if not exist "%PGDATA%\postgresql.conf" (
  echo [ERROR] postgresql.conf not found under "%PGDATA%".
  pause
  exit /b 1
)

echo ============================================================
echo  About to restart PostgreSQL briefly.
echo  Your poster will lose its database for a few seconds. Any
echo  upload mid-flight may need a retry. Queue rows are safe.
echo ============================================================
echo.
choice /c YN /m "Continue"
if errorlevel 2 exit /b 0

echo.
echo [1/5] Stopping the current manually-started PostgreSQL...
"%PGHOME%\bin\pg_ctl.exe" stop -D "%PGDATA%" -m fast -t 30
if errorlevel 1 echo   (was not running, continuing)

echo.
echo [2/5] Unregistering any previous copy of the service...
sc delete %SVC% >nul 2>&1
timeout /t 2 /nobreak >nul

echo.
echo [3/5] Registering %SVC% to start automatically at boot...
REM Omitting -U/-P makes CreateService run the service as LocalSystem, and the
REM data directory already grants "NT AUTHORITY\SYSTEM" FullControl.
REM The port is NOT passed here - it comes from port = 5433 in postgresql.conf.
"%PGHOME%\bin\pg_ctl.exe" register -N %SVC% -D "%PGDATA%" -S auto
if errorlevel 1 (
  echo [ERROR] Registration failed. See messages above.
  pause
  exit /b 1
)

echo.
echo [4/5] Starting the service...
net start %SVC%
if errorlevel 1 (
  echo [ERROR] Service started but PostgreSQL did not come up.
  echo         Check the Windows Event Log, then run: sc delete %SVC%
  pause
  exit /b 1
)

echo.
echo [5/5] Confirming port %PGPORT% is listening...
timeout /t 3 /nobreak >nul
powershell -NoProfile -Command "if ((Test-NetConnection 127.0.0.1 -Port %PGPORT% -WarningAction SilentlyContinue).TcpTestSucceeded) { '  OK: PostgreSQL is answering on %PGPORT%.' } else { '  WARNING: port %PGPORT% is not reachable yet.' }"

echo.
echo ============================================================
echo  Done. PostgreSQL now starts before you log in.
echo  Reboot any time - the DB and the poster both come back.
echo ============================================================
echo.
pause

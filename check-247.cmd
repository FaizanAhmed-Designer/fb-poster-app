@echo off
setlocal
REM =====================================================================
REM  Reads every 24/7-critical setting and reports PASS / FAIL.
REM  Safe: makes NO changes. Run any time, especially after a Windows
REM  update or a new driver/power-plan profile.
REM =====================================================================
cd /d "%~dp0"
echo ============================================================
echo  FB Poster - 24/7 readiness check
echo ============================================================
echo.

echo [1] Power plan / sleep on AC
for /f "tokens=2 delims=:" %%a in ('powercfg -query -scheme_current SUB_SLEEP STANDBYIDLE ^| findstr /C:"Current AC"') do set "AC_SLEEP=%%a"
echo     sleep-on-AC index:%AC_SLEEP%   (want 0x00000000 = Never)

echo.
echo [2] PostgreSQL service registered
sc query postgresql-16 >nul 2>&1
if errorlevel 1 (echo     FAIL - no "postgresql-16" service. Run setup-postgres-service.cmd as admin.) else (echo     PASS - service exists)

echo.
echo [3] Port 5433 listening
powershell -NoProfile -Command "if((Test-NetConnection 127.0.0.1 -Port 5433 -WarningAction SilentlyContinue).TcpTestSucceeded){'    PASS - database reachable'}else{'    FAIL - nothing on 5433'}"

echo.
echo [4] App listening on 8081
powershell -NoProfile -Command "if((Test-NetConnection 127.0.0.1 -Port 8081 -WarningAction SilentlyContinue).TcpTestSucceeded){'    PASS - poster is up'}else{'    FAIL - poster not running'}"

echo.
echo [5] Autostart shortcut present
if exist "%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\FB-Poster.lnk" (echo     PASS - starts at logon) else (echo     FAIL - run install-autostart.cmd)

echo.
echo [6] Unattended reboot caveat
reg query "HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon" /v AutoAdminLogon 2>nul | findstr /C:"0x1" >nul
if errorlevel 1 (echo     NOTE - AutoAdminLogon is OFF. After a reboot Windows sits at the) else (echo     PASS - auto-logon enabled)
if errorlevel 1 (echo            lock screen until someone signs in, and the Startup-folder)
if errorlevel 1 (echo            shortcut only runs AFTER logon. Test with: shutdown /r /t 60)

echo.
echo [7] Drafts waiting to be scheduled
node -e "require('dotenv').config();const{Pool}=require('pg');const p=new Pool({host:process.env.PG_HOST||'127.0.0.1',port:Number(process.env.PG_PORT||5433),user:process.env.PG_USER||'outreachpro',password:process.env.PG_PASSWORD||'outreachpro',database:process.env.PG_DATABASE||'fb_poster'});p.query(\"select count(*)::int n from queue where status='queued' and scheduled_for is null\").then(async r=>{const n=r.rows[0].n;console.log(n>0?'    NOTE - '+n+' row(s) are DRAFTS with no time set. The scheduler only    \n           posts rows where scheduled_for <= now(), so these will NEVER post\n           on their own. Open the app and schedule them, or enable auto-schedule.':'    PASS - no unscheduled drafts');return p.end();}).catch(e=>console.log('    (db not reachable)'));"

echo.
echo ============================================================
echo  Reminder: keep the charger connected. Sleep-on-battery is
echo  still 30 minutes, and posting must never pause mid-upload.
echo ============================================================
pause

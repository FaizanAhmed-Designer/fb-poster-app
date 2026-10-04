@echo off
setlocal enabledelayedexpansion
REM =====================================================================
REM  Optional 24/7: register a Scheduled Task that keeps FB Poster running.
REM  Needs ONE UAC elevation.
REM
REM    [1] At STARTUP - runs even before you log on (asks your password once)
REM    [2] At LOGON   - runs after you sign in
REM
REM  Then it asks whether Windows may WAKE the machine for the periodic
REM  check. That question is the whole point of using an XML task instead
REM  of the plain schtasks command: the command line cannot express it.
REM  The actual work is done by Install-247Task.ps1.
REM =====================================================================

REM --- Self-elevate ---
powershell -NoProfile -Command "if (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { exit 1 } else { exit 0 }" >nul 2>&1
if errorlevel 1 (
  echo [24/7] Requesting administrator privileges...
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b 0
)

set "TASK=FBPoster247"
set "HERE=%~dp0"
set "PS1=%HERE%Install-247Task.ps1"
set "HIDDEN=%HERE%start-hidden.vbs"
set "TPL=%HERE%FBPoster247.xml.tpl"

if not exist "%HIDDEN%" (
  echo [24/7] ERROR: cannot find "%HIDDEN%".
  pause & exit /b 1
)
if not exist "%PS1%" (
  echo [24/7] ERROR: cannot find "%PS1%".
  pause & exit /b 1
)
if not exist "%TPL%" (
  echo [24/7] ERROR: cannot find "%TPL%".
  pause & exit /b 1
)

echo.
echo  How should FB Poster stay running?
echo    [1] At STARTUP - runs even before you log on (asks for your password once)
echo    [2] At LOGON   - runs after you sign in
echo.
choice /c 12 /m "Select 1 or 2"
set "MODE=Startup"
if errorlevel 2 set "MODE=Logon"

echo.
echo  Windows can wake this computer on a schedule so a video is not missed
echo  while the PC sleeps. It checks every hour; if the machine is already
echo  running the check costs about one second and nothing restarts.
echo  Without it, a sleeping or hibernated PC simply will not post on time.
echo.
choice /c YN /m "Allow Windows to wake the PC for posts"
REM PowerShell binds a [bool] parameter from 1/0 only - the words "true"/"false"
REM arrive as strings and the script aborts before creating anything.
set "WAKE=1"
if errorlevel 2 set "WAKE=0"

echo.
powershell -NoProfile -ExecutionPolicy Bypass -File "%PS1%" -Mode %MODE% -Wake %WAKE% -Task "%TASK%" -Hidden "%HIDDEN%"
set "RC=!errorlevel!"
if not "!RC!"=="0" (
  echo.
  echo [24/7] The task was NOT registered. See the message above.
  pause
  exit /b 1
)

echo.
echo [24/7] Done. FB Poster will start automatically from now on.
echo [24/7] To undo, run: Uninstall-247.cmd
echo [24/7] Note: waking works for Sleep and Hibernate only if your hardware
echo [24/7] supports it, and never for a machine that is fully powered off.
pause
endlocal

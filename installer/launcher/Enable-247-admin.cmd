@echo off
setlocal enabledelayedexpansion
REM =====================================================================
REM  Optional 24/7: register a Scheduled Task that starts FB Poster as the
REM  current user. Needs ONE UAC elevation. Two modes:
REM    [1] At startup, runs whether or not you are logged on (Windows will
REM        ask for your password once and store it, protected by the OS).
REM    [2] At logon, no password stored (only runs after you sign in).
REM =====================================================================

REM --- Self-elevate ---
powershell -NoProfile -Command "if (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { exit 1 } else { exit 0 }" >nul 2>&1
if errorlevel 1 (
  echo [24/7] Requesting administrator privileges...
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b 0
)

set "TASK=FBPoster247"
set "LAUNCHER=%~dp0Start-FBPoster.cmd"
set "HIDDEN=%~dp0start-hidden.vbs"
if not exist "%LAUNCHER%" (
  echo [24/7] ERROR: cannot find "%LAUNCHER%".
  pause & exit /b 1
)

echo.
echo  Choose how FB Poster should stay running:
echo    [1] At STARTUP - runs even before you log on (asks for your password once)
echo    [2] At LOGON   - runs after you sign in (no password stored)
echo.
choice /c 12 /m "Select 1 or 2"
if errorlevel 2 goto logon

:startup
echo.
echo [24/7] Creating an at-startup task. Windows will prompt for your password.
schtasks /Create /TN "%TASK%" /TR "wscript.exe \"%HIDDEN%\"" /SC ONSTART /RU "%USERDOMAIN%\%USERNAME%" /RP * /RL HIGHEST /F
if errorlevel 1 ( echo [24/7] Failed to create the task. & pause & exit /b 1 )
goto done

:logon
echo.
echo [24/7] Creating an at-logon task (no password stored).
schtasks /Create /TN "%TASK%" /TR "wscript.exe \"%HIDDEN%\"" /SC ONLOGON /RU "%USERDOMAIN%\%USERNAME%" /NP /RL HIGHEST /F
if errorlevel 1 ( echo [24/7] Failed to create the task. & pause & exit /b 1 )

:done
echo.
echo [24/7] Done. FB Poster will now start automatically.
echo [24/7] To undo, run: Uninstall-247.cmd
pause
endlocal

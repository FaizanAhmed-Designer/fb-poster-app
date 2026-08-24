@echo off
REM ============================================================
REM  Install FB Poster to start automatically when Windows logs in.
REM  Creates a shortcut to start-hidden.vbs in the user Startup folder.
REM  Run this ONCE (double-click). To undo, run uninstall-autostart.cmd.
REM ============================================================
setlocal
cd /d "%~dp0"

set "TARGET=%~dp0start-hidden.vbs"
set "STARTUP=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup"
set "SHORTCUT=%STARTUP%\FB-Poster.lnk"

echo Creating autostart shortcut...
powershell -NoProfile -Command ^
  "$s=(New-Object -ComObject WScript.Shell).CreateShortcut('%SHORTCUT%');" ^
  "$s.TargetPath='wscript.exe';" ^
  "$s.Arguments='\"%TARGET%\"';" ^
  "$s.WorkingDirectory='%~dp0';" ^
  "$s.WindowStyle=7;" ^
  "$s.Description='FB Poster (always-on)';" ^
  "$s.Save()"

if exist "%SHORTCUT%" (
  echo.
  echo [OK] Installed. FB Poster will now start automatically on login.
  echo      It runs hidden in the background and restarts itself if it crashes.
  echo      Open http://127.0.0.1:8081 in your browser to use it.
  echo.
  echo Starting it now...
  wscript "%TARGET%"
) else (
  echo [ERROR] Could not create the startup shortcut.
)
pause

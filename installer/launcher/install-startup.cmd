@echo off
setlocal
REM Create a Startup-folder shortcut to the hidden watchdog (per-user, no admin).
set "TARGET=%~dp0start-hidden.vbs"
set "STARTUP=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup"
set "SHORTCUT=%STARTUP%\FB-Poster.lnk"
powershell -NoProfile -Command ^
  "$s=(New-Object -ComObject WScript.Shell).CreateShortcut('%SHORTCUT%');" ^
  "$s.TargetPath='wscript.exe';" ^
  "$s.Arguments='\"%TARGET%\"';" ^
  "$s.WorkingDirectory='%~dp0..';" ^
  "$s.WindowStyle=7;" ^
  "$s.Description='FB Poster (always-on)';" ^
  "$s.Save()"
endlocal
exit /b 0

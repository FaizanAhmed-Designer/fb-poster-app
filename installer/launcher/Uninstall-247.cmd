@echo off
setlocal
REM Remove the 24/7 scheduled task. Needs elevation.
powershell -NoProfile -Command "if (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { exit 1 } else { exit 0 }" >nul 2>&1
if errorlevel 1 (
  echo [24/7] Requesting administrator privileges...
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b 0
)
set "TASK=FBPoster247"
schtasks /Query /TN "%TASK%" >nul 2>&1
if errorlevel 1 (
  echo [24/7] No "%TASK%" task found - nothing to remove.
) else (
  schtasks /Delete /TN "%TASK%" /F
  echo [24/7] Removed "%TASK%".
)
pause
endlocal

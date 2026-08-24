@echo off
setlocal

set APP_DIR=%~dp0
set SHORTCUT=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\FB-Poster.lnk
set TARGET=%APP_DIR%start-hidden.vbs

echo ============================================================
echo  FB Poster - Windows Auto-Start Setup
echo ============================================================
echo.
echo This will add FB Poster to your Windows Startup folder.
echo The app will start automatically when you log in to Windows.
echo.
echo Shortcut: %SHORTCUT%
echo Target:   %TARGET%
echo.

if exist "%SHORTCUT%" (
  echo [INFO] Auto-start shortcut already exists.
  echo Do you want to replace it?
  choice /C YN /M "Replace existing auto-start shortcut"
  if errorlevel 2 goto :end
)

powershell -NoProfile -Command ^
  "$s = (New-Object -ComObject WScript.Shell).CreateShortcut('%SHORTCUT%');" ^
  "$s.TargetPath = '%TARGET%';" ^
  "$s.WorkingDirectory = '%APP_DIR%';" ^
  "$s.WindowStyle = 7;" ^
  "$s.Description = 'FB Poster - Auto Start';" ^
  "$s.Save()"

if exist "%SHORTCUT%" (
  echo.
  echo [OK] Auto-start enabled successfully.
  echo FB Poster will start automatically when you log in to Windows.
) else (
  echo.
  echo [ERROR] Failed to create auto-start shortcut.
)

:end
echo.
pause

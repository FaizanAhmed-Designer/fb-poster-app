@echo off
REM Always-on watchdog: keeps the FB Poster server running.
REM If node exits for any reason (crash, error), it waits 5s and restarts.
cd /d "%~dp0"
set PORT=8081
set "NODE=%ProgramFiles%\nodejs\node.exe"
if not exist "%NODE%" set "NODE=node"

REM --- Make project-local ffprobe visible for Reel duration/resolution checks ---
set "PATH=%~dp0tools\bin;%PATH%"

:loop
echo [WATCHDOG] Starting FB Poster server at %date% %time%
"%NODE%" server.cjs
echo [WATCHDOG] Server exited (code %errorlevel%). Restarting in 5 seconds...
timeout /t 5 /nobreak >nul
goto loop

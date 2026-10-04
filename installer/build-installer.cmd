@echo off
setlocal enabledelayedexpansion
REM =====================================================================
REM  Build the FB Poster per-user installer. Run from anywhere; resolves
REM  paths relative to this file. Binaries are STAGED here, never committed.
REM
REM  Build-machine prerequisites (dev only, NOT the end user):
REM    - Node.js on PATH (for prune + npm)
REM    - A portable PostgreSQL 16 tree at %PGHOME%
REM    - ffprobe at ..\tools\bin\ffprobe.exe
REM    - Inno Setup 6 (auto-detected; else downloaded per-user)
REM
REM  Overridable env:
REM    PGHOME      (default D:\01-Coding-Projects\outreachpro-data\postgresql\pgsql)
REM    NODE_VERSION (default: latest LTS from nodejs.org)
REM    RELEASE_URL  (default empty -> in-app update link stays inert)
REM =====================================================================
cd /d "%~dp0"
set "HERE=%CD%"
set "REPO=%HERE%\.."
for %%I in ("%REPO%") do set "REPO=%%~fI"
set "BUILD=%HERE%\build"
set "APP=%BUILD%\app"
set "DIST=%HERE%\dist"

if not defined PGHOME set "PGHOME=D:\01-Coding-Projects\outreachpro-data\postgresql\pgsql"
if not defined RELEASE_URL set "RELEASE_URL="

echo [build] Repo:    %REPO%
echo [build] Staging: %APP%
echo [build] PGHOME:  %PGHOME%

REM --- 0) Sanity + disk space ---
where node >nul 2>&1 || ( echo [build] ERROR: node not on PATH & exit /b 1 )
if not exist "%PGHOME%\bin\initdb.exe" ( echo [build] ERROR: PGHOME invalid: %PGHOME% & exit /b 1 )
if not exist "%REPO%\tools\bin\ffprobe.exe" ( echo [build] ERROR: ffprobe not found & exit /b 1 )
where git >nul 2>&1 || ( echo [build] ERROR: git not on PATH - needed to enumerate app modules & exit /b 1 )

REM --- 1) Read app version from package.json ---
for /f "delims=" %%v in ('node -p "require('%REPO:\=/%/package.json').version"') do set "APPVER=%%v"
if not defined APPVER set "APPVER=1.1.0"
echo [build] Version: %APPVER%

REM --- 2) Clean staging ---
if exist "%BUILD%" rmdir /s /q "%BUILD%"
mkdir "%APP%"
mkdir "%APP%\runtime\node"
mkdir "%APP%\runtime\ffprobe"

REM --- 3) Stage Node (official Windows x64). Only node.exe is needed at runtime. ---
if not defined NODE_VERSION (
  echo [build] Resolving latest Node LTS...
  for /f "delims=" %%v in ('node "%HERE%\resolve-node.cjs"') do set "NODE_VERSION=%%v"
)
if not defined NODE_VERSION ( echo [build] ERROR: could not resolve NODE_VERSION & exit /b 1 )
echo [build] Node %NODE_VERSION%
set "NODE_ZIP=%BUILD%\node-%NODE_VERSION%-win-x64.zip"
set "NODE_URL=https://nodejs.org/dist/%NODE_VERSION%/node-%NODE_VERSION%-win-x64.zip"
curl -L --fail -o "%NODE_ZIP%" "%NODE_URL%" || ( echo [build] ERROR: node download failed & exit /b 1 )
powershell -NoProfile -Command "Expand-Archive -LiteralPath '%NODE_ZIP%' -DestinationPath '%BUILD%\nodex' -Force"
copy /y "%BUILD%\nodex\node-%NODE_VERSION%-win-x64\node.exe" "%APP%\runtime\node\node.exe" >nul || ( echo [build] ERROR: node.exe missing & exit /b 1 )

REM --- 4) Stage PostgreSQL (prune, then VERIFY it can initdb+start; else full copy) ---
echo [build] Pruning PostgreSQL...
node "%HERE%\prune-pgsql.cjs" "%PGHOME%" "%APP%\runtime\pgsql"
call :verify_pg "%APP%\runtime\pgsql"
if errorlevel 1 (
  echo [build] Pruned tree failed verification - falling back to FULL copy.
  rmdir /s /q "%APP%\runtime\pgsql"
  xcopy "%PGHOME%" "%APP%\runtime\pgsql\" /e /i /q /y >nul
  call :verify_pg "%APP%\runtime\pgsql"
  if errorlevel 1 ( echo [build] ERROR: even the full tree failed verification & exit /b 1 )
)
if exist "%APP%\runtime\pgsql\PG_VERSION" ( echo [build] ERROR: staged pgsql contains a live cluster PG_VERSION - refusing to ship & exit /b 1 )

REM --- 5) Stage ffprobe ---
copy /y "%REPO%\tools\bin\ffprobe.exe" "%APP%\runtime\ffprobe\ffprobe.exe" >nul

REM --- 6) Copy app files (STRICT exclusions) ---
echo [build] Copying app files...
REM Copy exactly the git-TRACKED root-level *.cjs modules: server.cjs plus its
REM whole require graph (localdb, logger, monitor, scheduler, scheduling, limits,
REM aicaption, accounts, licenseClient, notify, queueHealth, queueCleanup, fb,
REM publisher, backoff, singleflight, validateVideo). Using git ls-files makes the
REM list COMPLETE and automatically excludes gitignored secrets (poster-jwt.cjs,
REM test-publish*.cjs) and every subdir module (license-server\, test\).
REM Copy ONLY git-tracked root-level *.cjs. git prints paths with forward slashes;
REM any path containing "/" is a subdirectory module (test/, license-server/, or
REM the installer/ dev helpers) and must NOT ship. Gitignored secrets never appear
REM in ls-files at all. Stripping "/" and comparing is deterministic and locale-
REM independent (findstr /r "/" spams "Bad command line" and is not reliable here).
for /f "delims=" %%F in ('git -C "%REPO%" ls-files "*.cjs"') do (
  set "CF=%%F"
  if "!CF:/=!"=="!CF!" copy /y "%REPO%\!CF!" "%APP%\" >nul
)
xcopy "%REPO%\public" "%APP%\public\" /e /i /q /y >nul
copy /y "%REPO%\latest.json" "%APP%\latest.json" >nul
if exist "%REPO%\privacy-policy.html" copy /y "%REPO%\privacy-policy.html" "%APP%\" >nul
if exist "%REPO%\terms.html" copy /y "%REPO%\terms.html" "%APP%\" >nul
REM toast.ps1 is required by notify.cjs (tools\toast.ps1). tools\bin is NOT copied.
mkdir "%APP%\tools"
if exist "%REPO%\tools\toast.ps1" copy /y "%REPO%\tools\toast.ps1" "%APP%\tools\toast.ps1" >nul
REM Launchers
xcopy "%HERE%\launcher" "%APP%\launcher\" /e /i /q /y >nul
node "%HERE%\crlf.cjs" "%APP%\launcher"
if not exist "%APP%\server.cjs" ( echo [build] ERROR: server.cjs was not staged - git missing or no tracked .cjs - aborting & exit /b 1 )
if exist "%APP%\.env" ( echo [build] ERROR: refusing to ship a .env into the installer & exit /b 1 )
if exist "%APP%\license-server" ( echo [build] ERROR: refusing to ship license-server into the installer & exit /b 1 )
REM EXCLUDED on purpose: license-server\, test\, _archive\, node_modules (dev),
REM   .env, backups\, uploads\, logs\, *.log, any pgdata, all dev *.cmd/*.bat/*.vbs.

REM --- 7) Production deps into the staged app ---
echo [build] Installing production dependencies...
copy /y "%REPO%\package.json" "%APP%\package.json" >nul
if exist "%REPO%\package-lock.json" copy /y "%REPO%\package-lock.json" "%APP%\package-lock.json" >nul
pushd "%APP%"
if exist package-lock.json ( call npm ci --omit=dev --no-audit --no-fund ) else ( call npm install --omit=dev --no-audit --no-fund )
set "NPMRC=!errorlevel!"
popd
if not "!NPMRC!"=="0" ( echo [build] ERROR: npm dependency install failed & exit /b 1 )

REM --- 8) Stamp latest.json (version + release url) ---
node "%HERE%\stamp-latest.cjs" "%APP%\latest.json" "%APPVER%"
if "%RELEASE_URL%"=="" echo [build] WARNING: RELEASE_URL empty - in-app update link will be inert.

REM --- 9) Locate or fetch Inno Setup (build-machine only) ---
set "ISCC="
where ISCC >nul 2>&1 && set "ISCC=ISCC"
for %%P in ("%ProgramFiles(x86)%\Inno Setup 6\ISCC.exe" "%ProgramFiles%\Inno Setup 6\ISCC.exe" "%LOCALAPPDATA%\Programs\Inno Setup 6\ISCC.exe" "%BUILD%\inno\ISCC.exe") do if not defined ISCC if exist %%P set "ISCC=%%~P"
if not defined ISCC (
  echo [build] Inno Setup not found. Trying a non-interactive install via winget...
  where winget >nul 2>&1 && winget install --id JRSoftware.InnoSetup --exact --silent --accept-source-agreements --accept-package-agreements --disable-interactivity
  for %%P in ("%ProgramFiles(x86)%\Inno Setup 6\ISCC.exe" "%ProgramFiles%\Inno Setup 6\ISCC.exe" "%LOCALAPPDATA%\Programs\Inno Setup 6\ISCC.exe") do if not defined ISCC if exist %%P set "ISCC=%%~P"
)
if not defined ISCC (
  echo [build] ERROR: Inno Setup 6 is required to compile the installer.
  echo [build] Install it once and re-run:  winget install JRSoftware.InnoSetup
  echo [build] or download from https://jrsoftware.org/isdl.php  ^(recommended^).
  exit /b 1
)
echo [build] Using ISCC: %ISCC%

REM --- 10) Compile ---
if not exist "%DIST%" mkdir "%DIST%"
"%ISCC%" /Qp /O"%DIST%" /DAppVersion="%APPVER%" /DReleaseUrl="%RELEASE_URL%" "%HERE%\FBPoster.iss"
if errorlevel 1 ( echo [build] ERROR: ISCC compile failed & exit /b 1 )

echo.
echo [build] SUCCESS. Installer:
dir /b "%DIST%\FBPoster-Setup-*.exe"
for %%F in ("%DIST%\FBPoster-Setup-%APPVER%.exe") do echo [build] Size: %%~zF bytes

REM --- 11) Publish feed: the exe cannot hash itself, so this is written AFTER compiling.
REM Upload this file next to the release (or host it on Pages as UPDATE_FEED_URL). The
REM copy inside the app carries only version + url, so an install always has an answer
REM even before the first live check.
copy /y "%REPO%\latest.json" "%DIST%\latest.json" >nul
node "%HERE%\stamp-latest.cjs" "%DIST%\latest.json" "%APPVER%" "%DIST%\FBPoster-Setup-%APPVER%.exe"
if errorlevel 1 ( echo [build] ERROR: could not stamp the publish feed & exit /b 1 )
echo [build] Publish feed: %DIST%\latest.json  (upload this with the release)
endlocal
exit /b 0

:verify_pg
REM %1 = pgsql root. Prove the pruned tree can initdb + start + answer, on a
REM throwaway port/dir, then tear it down. Returns errorlevel 1 on any failure.
set "VP=%~1"
set "VROOT=%BUILD%\_verify"
set "VDATA=%VROOT%\data"
set "VPORT=5499"
if exist "%VROOT%" rmdir /s /q "%VROOT%"
mkdir "%VDATA%"
set "VPWFILE=%VROOT%\pw"
powershell -NoProfile -Command "[IO.File]::WriteAllText('%VPWFILE%','Verify1234567890Verify1234567890')"
"%VP%\bin\initdb.exe" -D "%VDATA%" -U outreachpro --auth-host=scram-sha-256 --auth-local=scram-sha-256 --pwfile="%VPWFILE%" -E UTF8 --locale=C >"%VROOT%\initdb.log" 2>&1
if errorlevel 1 ( echo [verify] initdb FAILED & type "%VROOT%\initdb.log" & exit /b 1 )
>>"%VDATA%\postgresql.conf" echo port=%VPORT%
>>"%VDATA%\postgresql.conf" echo listen_addresses='127.0.0.1'
"%VP%\bin\pg_ctl.exe" -D "%VDATA%" -l "%VROOT%\pg.log" -w start
if errorlevel 1 ( echo [verify] start FAILED & type "%VROOT%\pg.log" & "%VP%\bin\pg_ctl.exe" -D "%VDATA%" stop -m immediate >nul 2>&1 & exit /b 1 )
set "PGPASSWORD=Verify1234567890Verify1234567890"
"%VP%\bin\psql.exe" -h 127.0.0.1 -p %VPORT% -U outreachpro -d postgres -c "select 1" >"%VROOT%\q.log" 2>&1
set "VQ=!errorlevel!"
set "PGPASSWORD="
"%VP%\bin\pg_ctl.exe" -D "%VDATA%" stop -m immediate >nul 2>&1
rmdir /s /q "%VROOT%" >nul 2>&1
if not "%VQ%"=="0" ( echo [verify] query FAILED & exit /b 1 )
echo [verify] pruned PostgreSQL OK ^(initdb+start+query^)
exit /b 0

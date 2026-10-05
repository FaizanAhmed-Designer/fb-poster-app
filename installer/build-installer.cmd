@echo off
setlocal enabledelayedexpansion
REM =====================================================================
REM  Build the FB Poster per-user installer. Run from anywhere; resolves
REM  paths relative to this file. Binaries are STAGED here, never committed.
REM
REM  Build-machine prerequisites (dev only, NOT the end user):
REM    - Node.js on PATH (for prune + npm)
REM    - A portable PostgreSQL 16 tree at %PGHOME%
REM    - ffmpeg + ffprobe: FETCHED by fetch-ffmpeg.cmd into ..\tools\bin
REM      (verified against pinned digests, never committed - see SOURCES.md)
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
where git >nul 2>&1 || ( echo [build] ERROR: git not on PATH - needed to enumerate app modules & exit /b 1 )
REM ffprobe is NOT checked here any more: a fresh clone has an empty, git-ignored
REM tools\bin, and refusing to run before the fetcher gets a chance to fill it in
REM would make the fetcher unreachable. Step 1a fetches and verifies it.

REM --- 1) Read app version from package.json ---
for /f "delims=" %%v in ('node -p "require('%REPO:\=/%/package.json').version"') do set "APPVER=%%v"
if not defined APPVER set "APPVER=1.1.0"
echo [build] Version: %APPVER%

REM --- 1a) Frame decoding needs ffmpeg: fetch and verify it BEFORE staging ---
REM Never committed, so the build is the only thing that puts it here. If this
REM fails, frame decoding would silently be absent from the installer, so the
REM build stops instead.
call "%HERE%\fetch-ffmpeg.cmd"
set "FFRC=!errorlevel!"
if not "!FFRC!"=="0" ( echo [build] ERROR: ffmpeg could not be fetched or verified - refusing to build, exit !FFRC! & exit /b 1 )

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
REM toast.ps1 is required by notify.cjs (tools\toast.ps1).
mkdir "%APP%\tools"
if exist "%REPO%\tools\toast.ps1" copy /y "%REPO%\tools\toast.ps1" "%APP%\tools\toast.ps1" >nul
REM tools\bin carries the ffmpeg pair that step 1a fetched and verified. It ships INSIDE
REM the app because frameExtract.cjs looks for the binaries there before it looks on
REM PATH, and an installed app may not download or install anything on a user's machine.
REM The copy is deliberately not guarded by "if exist": a missing binary must fail the
REM build here, not quietly produce an installer without frame decoding.
if not exist "%APP%\tools\bin" mkdir "%APP%\tools\bin"
copy /y "%REPO%\tools\bin\ffmpeg.exe" "%APP%\tools\bin\ffmpeg.exe" >nul
set "CPFF=!errorlevel!"
copy /y "%REPO%\tools\bin\ffprobe.exe" "%APP%\tools\bin\ffprobe.exe" >nul
set "CPFP=!errorlevel!"
if not "!CPFF!"=="0" ( echo [build] ERROR: ffmpeg.exe was verified but never reached the payload & exit /b 1 )
if not "!CPFP!"=="0" ( echo [build] ERROR: ffprobe.exe was verified but never reached the payload & exit /b 1 )
if not exist "%APP%\tools\bin\ffmpeg.exe" ( echo [build] ERROR: the staged payload has no ffmpeg.exe - no frame decoding & exit /b 1 )
if not exist "%APP%\tools\bin\ffprobe.exe" ( echo [build] ERROR: the staged payload has no ffprobe.exe - no duration probing & exit /b 1 )
REM Existence is not identity. `copy /y` leaves an exit code, and the two gates above only ask that
REM A FILE IS THERE, which is the one hop in this chain that still trusted a status: a copy that was
REM cut short (disk full, a reader holding the source, a robocopy-style partial) lands a smaller file
REM at the destination and reports success. fetch-ffmpeg.cmd proved the SOURCE bytes against a pinned
REM digest, so what is left to prove is that the staged file is that file - same byte length. Sizes
REM recorded in tools\bin\SOURCES.md: ffmpeg.exe 105423872, ffprobe.exe 105221120. Compared here
REM against the source rather than against a hardcoded number, so re-pinning a build cannot silently
REM out-date this check. `x` prefixes so an unset size compares unequal instead of breaking the parse.
for %%F in ("%REPO%\tools\bin\ffmpeg.exe") do set "SRC_FF_BYTES=%%~zF"
for %%F in ("%APP%\tools\bin\ffmpeg.exe") do set "STG_FF_BYTES=%%~zF"
if not "x!SRC_FF_BYTES!"=="x!STG_FF_BYTES!" ( echo [build] ERROR: staged ffmpeg.exe is !STG_FF_BYTES! bytes but the verified source holds !SRC_FF_BYTES! - the payload is not the binary we verified, refusing to build & exit /b 1 )
echo [build] staged ffmpeg.exe: !STG_FF_BYTES! bytes, identical in length to the verified source
for %%F in ("%REPO%\tools\bin\ffprobe.exe") do set "SRC_PB_BYTES=%%~zF"
for %%F in ("%APP%\tools\bin\ffprobe.exe") do set "STG_PB_BYTES=%%~zF"
if not "x!SRC_PB_BYTES!"=="x!STG_PB_BYTES!" ( echo [build] ERROR: staged ffprobe.exe is !STG_PB_BYTES! bytes but the verified source holds !SRC_PB_BYTES! - the payload is not the binary we verified, refusing to build & exit /b 1 )
echo [build] staged ffprobe.exe: !STG_PB_BYTES! bytes, identical in length to the verified source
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

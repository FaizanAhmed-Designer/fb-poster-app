@echo off
REM =====================================================================
REM  installer/fetch-ffmpeg.cmd
REM
REM  Frame decoding (frameExtract.cjs) needs ffmpeg.exe, and the app cannot
REM  install it at runtime, so the installer SHIPS it. tools\bin is
REM  git-ignored: the binary is fetched at build time and never committed.
REM
REM  This script exists because an earlier download on this machine was
REM  TRUNCATED and still reported success - curl was piped into another
REM  command, so that command's exit status stood in for curl's, and the
REM  half-file left no central directory at all. The pair that produced
REM  (one ffmpeg.exe carved out of it, next to an ffprobe.exe from a
REM  different toolchain) is exactly what an installer must not ship.
REM
REM  So nothing here trusts an exit status alone. Six gates, each of which
REM  leaves this script NON-ZERO, which makes build-installer.cmd refuse to
REM  build. A missing frame decoder is a missing feature: never a warning.
REM
REM    1. curl's own exit code, captured with no pipeline between the two
REM    2. bytes on disk vs the size the server declares (Content-Length), plus the
REM       byte count curl itself reports - so a resumed or partial file is caught
REM       by arithmetic, not by a clock: there is no --max-time cutting a slow but
REM       honest download short, and -C - means a stall resumes where it stopped
REM    3. the archive SHA-256 vs the digest PINNED IN THIS REPO, and vs the
REM       digest the publisher publishes next to the file
REM    4. the zip's central directory must parse, and BOTH binaries must
REM       come out of that one verified archive
REM    5. each extracted binary is hashed against its own pinned digest
REM    6. both binaries must actually run and report the SAME build tag
REM
REM  User-space only: no installer, no PATH change, no registry, no service,
REM  no admin. The download lands in %TEMP% and is deleted; what stays in
REM  tools\bin is ffmpeg.exe, ffprobe.exe and a .sha256 sidecar for each.
REM
REM  Re-running is cheap: if tools\bin already holds the PINNED pair nothing
REM  is downloaded, but the pair is still hashed and still executed, so a
REM  cached file can never pass on reputation.
REM =====================================================================
setlocal enabledelayedexpansion
set "HERE=%~dp0"
set "BIN=%HERE%..\tools\bin"
set "URL=https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip"
set "SHA_URL=https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip.sha256"
set "ZIP=%TEMP%\ffmpeg-release-essentials.zip"
set "WOUT=%TEMP%\ffmpeg-fetch-curl-report.txt"
set "PUBSHA=%TEMP%\ffmpeg-release-essentials.zip.published-sha256"

REM --- digests pinned in the repo, so the build never trusts whatever arrives ---
REM "ffmpeg-release-essentials.zip" is a MOVING alias: the host redirects it to a
REM versioned artifact (today ffmpeg-9.0.2-essentials_build.zip). If an archive
REM digest below stops matching, the artifact CHANGED under the alias. Then:
REM fetch https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip.sha256
REM by hand, confirm it against the publisher's own build page, decide whether
REM that is the build you intend to ship, and only then update all three pins
REM here AND tools\bin\SOURCES.md together. Never update a pin to make a build
REM go green.
REM Pinned artifact at the time of writing: ffmpeg-9.0.2-essentials_build.zip
REM (114768076 bytes), whose bin\ffmpeg.exe and bin\ffprobe.exe are the two
REM digests below - one archive, one matched pair, both verified on this machine
REM by certutil and cross-checked with a second SHA-256 implementation.
set "ARCHIVE_SHA256_PIN=60f467265b1e312373dbcd92200c2618a74850f98d3d078e94296bb3fa2047ba"
set "FFMPEG_SHA256_PIN=3256173f3f8bffd7df12227c68adf68025edb1832273a9530688a7bb1ed8edec"
set "FFPROBE_SHA256_PIN=f0d36ecbbdd3bcfac3efa078c96c7271c2e68b3810595552ac3b7f17e9a65c52"

where curl >nul 2>&1 || ( echo [ffmpeg] ERROR: curl is not on PATH & exit /b 1 )
where certutil >nul 2>&1 || ( echo [ffmpeg] ERROR: certutil is not on PATH & exit /b 1 )
if not exist "%BIN%" mkdir "%BIN%"

if exist "%BIN%\ffmpeg.exe" if exist "%BIN%\ffprobe.exe" goto :checkpair
goto :fetch

REM ---------------------------------------------------------------------
REM  :checkpair - a machine that already has the pinned pair is not
REM  re-downloaded. "Already has it" is NOT the same as "is the right it",
REM  so this proves it by digest before believing it.
REM ---------------------------------------------------------------------
:checkpair
call :hash "%BIN%\ffmpeg.exe" FFMPEGASH
call :hash "%BIN%\ffprobe.exe" FFPROBEASH
if not "!FFMPEGASH!"=="!FFMPEG_SHA256_PIN!" goto :refetch
if not "!FFPROBEASH!"=="!FFPROBE_SHA256_PIN!" goto :refetch
echo [ffmpeg] tools\bin already holds the pinned pair, nothing re-downloaded
goto :verify

:refetch
echo [ffmpeg] the binaries in tools\bin are not the pinned pair - either a
echo [ffmpeg] truncated artifact or two different publishers. Re-fetching
echo [ffmpeg] BOTH out of one verified archive.

REM ---------------------------------------------------------------------
REM  :fetch - download, then size-check, hash-check and parse-check it
REM ---------------------------------------------------------------------
:fetch
REM What the server itself says the archive weighs, asked for BEFORE the bytes
REM are trusted. A truncated download is invisible to curl's exit code only
REM when nobody compares the length; here somebody always does.
set "SERVER_BYTES="
for /f "tokens=1,* delims= " %%A in ('curl -sSIL --max-time 120 "%URL%" 2^>^&1 ^| findstr /i /c:"Content-Length"') do set "SERVER_BYTES=%%B"
if not defined SERVER_BYTES ( echo [ffmpeg] ERROR: the server reported no Content-Length for the archive - refusing to guess what complete looks like & exit /b 1 )
echo [ffmpeg] the server says %SERVER_BYTES% bytes

REM A stalled connection is normal on this network, so the transfer RESUMES
REM instead of starting over: -C - continues from the bytes already on disk and
REM curl's retries do the same. That is safe precisely because nothing is trusted
REM for having been resumed - the declared size and the pinned digest decide,
REM below. A partial left by an interrupted run is continued, never mistaken for
REM a finished one. (Needs curl 7.71+ for --retry-all-errors.)
set "EXIST_BYTES=0"
if exist "%ZIP%" for %%F in ("%ZIP%") do set "EXIST_BYTES=%%~zF"
REM UNQUOTED on purpose: `if "30000000" GTR "114768076"` is a STRING comparison in
REM cmd and answers yes, which would throw away a perfectly good partial resume.
if exist "%ZIP%" if !EXIST_BYTES! GTR !SERVER_BYTES! ( echo [ffmpeg] ERROR: the leftover archive holds !EXIST_BYTES! bytes, MORE than the server declares - that is not an interrupted download & exit /b 1 )
if not "!EXIST_BYTES!"=="0" if not "!EXIST_BYTES!"=="!SERVER_BYTES!" echo [ffmpeg] resuming a partial archive: !EXIST_BYTES! of %SERVER_BYTES% bytes already on disk
if exist "%WOUT%" del /q "%WOUT%" >nul 2>&1
if exist "%PUBSHA%" del /q "%PUBSHA%" >nul 2>&1
if "!EXIST_BYTES!"=="!SERVER_BYTES!" goto :skipdownload
echo [ffmpeg] downloading %URL%
REM curl alone on this line with its stdout redirected to a file: no pipeline can
REM stand in for its exit status again. --speed-limit/--speed-time notice a
REM connection that stopped carrying data; --retry-all-errors and -C - then make
REM it resume rather than throw the received bytes away. There is deliberately no
REM fixed --max-time: on a thin link one would cut a legitimate download short,
REM and completeness is decided by the size and digest gates, not by a clock.
curl -L --fail -sS --connect-timeout 30 --speed-limit 1024 --speed-time 60 --retry 20 --retry-delay 5 --retry-all-errors -C - -o "%ZIP%" -w "%%{size_download} %%{num_retries}" "%URL%" >"%WOUT%" 2>&1
set "DLRC=!errorlevel!"
if not "!DLRC!"=="0" ( echo [ffmpeg] ERROR: the download failed, curl exit code !DLRC! - see !WOUT! & echo [ffmpeg] the partial is left in place: re-running continues from it & exit /b 1 )
set "CURL_BYTES="
set "CURL_RETRIES="
for /f "usebackq tokens=1,2" %%B in ("%WOUT%") do ( set "CURL_BYTES=%%B" & set "CURL_RETRIES=%%C" )
if not defined CURL_BYTES ( echo [ffmpeg] ERROR: curl reported no byte count for the archive & exit /b 1 )
echo [ffmpeg] curl received !CURL_BYTES! bytes over !CURL_RETRIES! retries

:skipdownload
set "GOT_BYTES="
for %%F in ("%ZIP%") do set "GOT_BYTES=%%~zF"
REM The declared length is the truncation gate, and it is checked whether the bytes
REM arrived now or were resumed across three interrupted runs. curl's own count may
REM legitimately be smaller than the file when a resume happened, so only the
REM impossible direction is rejected here; the pinned digest decides the bytes.
if not "!GOT_BYTES!"=="!SERVER_BYTES!" ( echo [ffmpeg] ERROR: the archive is !GOT_BYTES! bytes but the server says !SERVER_BYTES! - truncated download, refusing to build & exit /b 1 )
echo [ffmpeg] archive on disk: !GOT_BYTES! bytes, exactly what the server reported
if defined CURL_BYTES if !CURL_BYTES! GTR !GOT_BYTES! ( echo [ffmpeg] ERROR: curl says it received !CURL_BYTES! bytes but the file holds only !GOT_BYTES! - refusing to build & exit /b 1 )

REM The publisher's own digest, when it offers one. This is an EXTERNAL anchor:
REM a value the host publishes next to the file rather than one this machine
REM computed about itself.
set "SRCRC=0"
curl -sS -L --fail --connect-timeout 30 --max-time 120 -o "%PUBSHA%" "%SHA_URL%" >nul 2>&1
set "SRCRC=!errorlevel!"
if not "!SRCRC!"=="0" goto :nopubhash
set "PUBASH="
for /f "usebackq tokens=1 delims= " %%H in ("%PUBSHA%") do if not defined PUBASH set "PUBASH=%%H"

:nopubhash
call :hash "%ZIP%" ARCHASH
powershell -NoProfile -Command "if ('!ARCHASH!' -notmatch '^[0-9a-f]{64}$') { Write-Output '[ffmpeg] ERROR: certutil produced no sha256 line for the archive'; exit 1 }"
if errorlevel 1 exit /b 1
if not "!ARCHASH!"=="!ARCHIVE_SHA256_PIN!" ( echo [ffmpeg] ERROR: archive sha256 !ARCHASH! is not the digest pinned in this repo - refusing to build & echo [ffmpeg] if the publisher moved the alias to a new build, re-verify it and update the pins. If a partial was resumed across such a move, delete !ZIP! and re-run. & exit /b 1 )
echo [ffmpeg] archive sha256 matches the digest pinned in the repo
if not defined PUBASH goto :nopubcompare
REM /i because a hex digest is case-insensitive by definition: the publisher's file
REM being upper-case must not abort a build whose archive is byte-identical.
if /i not "!PUBASH!"=="!ARCHASH!" ( echo [ffmpeg] ERROR: the archive does not match the digest the publisher publishes at !SHA_URL! & exit /b 1 )
echo [ffmpeg] and matches the digest the publisher itself publishes
goto :extract

:nopubcompare
echo [ffmpeg] NOTE: no published .sha256 from the host, curl exit !SRCRC!. The repo pin
echo [ffmpeg] is the only anchor for this archive. Record that honestly in SOURCES.md.

:extract
REM Open the archive, walk the CENTRAL DIRECTORY (a truncated zip has none, which
REM is what the last one did), then take BOTH binaries out of that one archive.
echo [ffmpeg] parsing the central directory and extracting ffmpeg.exe + ffprobe.exe
powershell -NoProfile -ExecutionPolicy Bypass -Command "Add-Type -AssemblyName System.IO.Compression.FileSystem; try { $z=[IO.Compression.ZipFile]::OpenRead('%ZIP%'); $e=@($z.Entries); if ($e.Count -lt 1) { throw 'the archive has no entries at all' }; $f=@($e | Where-Object { $_.Name -eq 'ffmpeg.exe' }); $p=@($e | Where-Object { $_.Name -eq 'ffprobe.exe' }); if ($f.Count -lt 1) { throw 'ffmpeg.exe is not a member of this archive' }; if ($p.Count -lt 1) { throw 'ffprobe.exe is not a member of this archive' }; [IO.Compression.ZipFileExtensions]::ExtractToFile($f[0], '%BIN%\ffmpeg.exe', $true); [IO.Compression.ZipFileExtensions]::ExtractToFile($p[0], '%BIN%\ffprobe.exe', $true); $z.Dispose(); Write-Output ('[ffmpeg] extracted one matched pair out of an archive of ' + $e.Count + ' members') } catch { Write-Output ('[ffmpeg] ERROR: the central directory would not parse, or a member would not inflate: ' + $_.Exception.Message); exit 1 }"
set "XRC=!errorlevel!"
if not "!XRC!"=="0" ( echo [ffmpeg] ERROR: the archive is not a complete readable zip, exit !XRC! - refusing to build & exit /b 1 )
del /q "%ZIP%" >nul 2>&1
del /q "%WOUT%" >nul 2>&1
del /q "%PUBSHA%" >nul 2>&1

REM ---------------------------------------------------------------------
REM  :verify - who is actually standing in tools\bin right now
REM ---------------------------------------------------------------------
:verify
call :hash "%BIN%\ffmpeg.exe" FFMPEGASH
call :hash "%BIN%\ffprobe.exe" FFPROBEASH
powershell -NoProfile -Command "$h=@('!FFMPEGASH!','!FFPROBEASH!'); foreach ($x in $h) { if ($x -notmatch '^[0-9a-f]{64}$') { Write-Output ('[ffmpeg] ERROR: certutil produced no sha256 line for [' + $x + ']'); exit 1 } }"
if errorlevel 1 exit /b 1
echo !FFMPEGASH!>"%BIN%\ffmpeg-win64.sha256"
echo !FFPROBEASH!>"%BIN%\ffprobe-win64.sha256"
if not "!FFMPEGASH!"=="!FFMPEG_SHA256_PIN!" ( echo [ffmpeg] ERROR: ffmpeg.exe sha256 !FFMPEGASH! is not the pinned one - refusing to build & exit /b 1 )
if not "!FFPROBEASH!"=="!FFPROBE_SHA256_PIN!" ( echo [ffmpeg] ERROR: ffprobe.exe sha256 !FFPROBEASH! is not the pinned one - refusing to build & exit /b 1 )
echo [ffmpeg] ffmpeg.exe sha256: !FFMPEGASH!
echo [ffmpeg] ffprobe.exe sha256: !FFPROBEASH!

for %%F in ("%BIN%\ffmpeg.exe" "%BIN%\ffprobe.exe") do if %%~zF LSS 10000000 ( echo [ffmpeg] ERROR: %%~nxF is only %%~zF bytes - an undersized executable is not a build & exit /b 1 )

REM A digest proves the bytes; only running them proves the bytes are an
REM executable on THIS machine. Both are asked, neither is implied.
"%BIN%\ffmpeg.exe" -version >nul 2>&1
set "FRRC=!errorlevel!"
if not "!FRRC!"=="0" ( echo [ffmpeg] ERROR: ffmpeg.exe would not run, exit !FRRC! & exit /b 1 )
"%BIN%\ffprobe.exe" -version >nul 2>&1
set "PRRC=!errorlevel!"
if not "!PRRC!"=="0" ( echo [ffmpeg] ERROR: ffprobe.exe would not run, exit !PRRC! & exit /b 1 )

set "FVER="
for /f "usebackq delims=" %%V in (`"%BIN%\ffmpeg.exe" -version 2^>^&1`) do if not defined FVER set "FVER=%%V"
set "PVER="
for /f "usebackq delims=" %%V in (`"%BIN%\ffprobe.exe" -version 2^>^&1`) do if not defined PVER set "PVER=%%V"
set "FTAG="
for /f "tokens=3 delims= " %%T in ("!FVER!") do set "FTAG=%%T"
set "PTAG="
for /f "tokens=3 delims= " %%T in ("!PVER!") do set "PTAG=%%T"
if not defined FTAG ( echo [ffmpeg] ERROR: ffmpeg.exe -version printed no version to read & exit /b 1 )
if not defined PTAG ( echo [ffmpeg] ERROR: ffprobe.exe -version printed no version to read & exit /b 1 )
REM The pair must be one build. Duration probes and pixel measurements come from
REM different binaries, and two toolchains is how this machine ended up lying.
if not "!FTAG!"=="!PTAG!" ( echo [ffmpeg] ERROR: mixed publishers - ffmpeg reports !FTAG! but ffprobe reports !PTAG! & exit /b 1 )
echo !FTAG!| findstr /i /c:"gyan.dev" >nul || ( echo [ffmpeg] ERROR: the build does not name its publisher: !FTAG! & exit /b 1 )
echo [ffmpeg] ffmpeg:  !FVER!
echo [ffmpeg] ffprobe: !PVER!
echo [ffmpeg] one matched pair, both runnable, both pinned: !FTAG!
endlocal
exit /b 0

REM ---------------------------------------------------------------------
REM  :hash %1 = file, %2 = name of the variable to receive its SHA-256.
REM  certutil prints the hash on its own line between a header and a
REM  success note, so line 1 is skipped and the first token after it wins.
REM ---------------------------------------------------------------------
:hash
set "%~2="
for /f "skip=1 tokens=1 delims=" %%H in ('certutil -hashfile "%~1" SHA256 2^>^&1') do if not defined %~2 set "%~2=%%H"
exit /b 0

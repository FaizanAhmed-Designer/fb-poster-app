<#
  Builds the FB Poster 24/7 scheduled task from FBPoster247.xml.tpl and registers it.

  Split out of Enable-247-admin.cmd on purpose: cmd cannot emit multi-line XML
  without quoting hazards, and this is the part that has to be right.

  What the template buys over `schtasks /Create /SC ONSTART`:
    WakeToRun            - Windows wakes the machine for the trigger, so a scheduled
                           post is not lost because the laptop fell asleep.
    StartWhenAvailable   - a wake that was missed runs late instead of being dropped.
    ExecutionTimeLimit   - PT0S, so nothing kills an upload in progress.
    AllowStartIfOnBatteries / StopIfGoingOnBatteries=false - a laptop on battery
                           still posts.
    MultipleInstancesPolicy=IgnoreNew - the hourly check cannot stack app instances.
#>
[CmdletBinding()]
param(
    [ValidateSet('Startup', 'Logon')]
    [string]$Mode = 'Logon',
    # Deliberately a string, not [bool]: `powershell -File script.ps1 -Wake 1` passes
    # every argument as a System.String, and a typed [bool] parameter then refuses to
    # bind and aborts before anything is created.
    [string]$Wake = '1',
    [string]$Task = 'FBPoster247',
    [string]$Hidden,
    [string]$WorkDir,
    [string]$Template,
    # Hourly keep-awake check. Also the trigger that performs the wake.
    [int]$CheckMinutes = 60,
    [switch]$WhatIfOnly
)

$ErrorActionPreference = 'Stop'
$wakeOn = @('1', 'true', 'yes', 'y') -contains $Wake.Trim().ToLower()

if (-not $Hidden)   { $Hidden   = Join-Path $PSScriptRoot 'start-hidden.vbs' }
if (-not $WorkDir)  { $WorkDir  = Split-Path -Parent $Hidden }
if (-not $Template) { $Template = Join-Path $PSScriptRoot 'FBPoster247.xml.tpl' }
if (-not (Test-Path -LiteralPath $Template)) { throw "task template not found: $Template" }
if (-not (Test-Path -LiteralPath $Hidden))   { throw "launcher not found: $Hidden" }

$CheckMinutes = [Math]::Max(5, [Math]::Min(1440, $CheckMinutes))
$wakeText = if ($wakeOn) { 'true' } else { 'false' }

# A start boundary in the past is what makes the repetition anchor to "now" and run
# indefinitely; a future one would silently delay the first occurrence.
$boundary = (Get-Date).Date.ToString('yyyy-MM-ddTHH:mm:ss')

$startupTrigger = @"
    <BootTrigger>
      <Enabled>true</Enabled>
      <Delay>PT30S</Delay>
    </BootTrigger>
"@
$logonTrigger = @"
    <LogonTrigger>
      <Enabled>true</Enabled>
      <Delay>PT30S</Delay>
    </LogonTrigger>
"@
# Repetition with no Duration is indefinite, which is what /SC HOURLY means on the CLI.
# No WakeToRun here: in schema 1.2 that element is not valid inside a trigger
# ("unexpected node"), and the task-level <Settings><WakeToRun> is what wakes the
# machine for every trigger anyway.
$checkTrigger = @"
    <TimeTrigger>
      <StartBoundary>$boundary</StartBoundary>
      <Enabled>true</Enabled>
      <Repetition>
        <Interval>PT$($CheckMinutes)M</Interval>
      </Repetition>
    </TimeTrigger>
"@

$baseTrigger = if ($Mode -eq 'Startup') { $startupTrigger } else { $logonTrigger }
$triggers = "$baseTrigger`n$checkTrigger"

$logonType = if ($Mode -eq 'Startup') { 'Password' } else { 'InteractiveToken' }
# Task Scheduler's XML vocabulary is LeastPrivilege / HighestAvailable. The word
# "Limited" belongs to `schtasks /RL` and is rejected here as out of range.
$runLevel = if ($Mode -eq 'Startup') { 'HighestAvailable' } else { 'LeastPrivilege' }
# InteractiveToken is what the old `schtasks /SC ONLOGON /NP` produced: it runs after
# you sign in and stores no password. S4U/`run whether or not logged on` needs extra
# user rights that a normal account may not have, and it would fail at logon time
# rather than here - so it is not offered.

$ru = "$env:USERDOMAIN\$env:USERNAME"
# Task Scheduler's own exports carry a SID in <UserId>, not DOMAIN\name. Resolving it
# keeps the registered task identical to one Windows would have written itself, and
# avoids a name-format dependency that would only fail at logon time.
try {
    $sid = (New-Object System.Security.Principal.NTAccount($ru)).Translate([System.Security.Principal.SecurityIdentifier]).Value
} catch {
    $sid = $ru
}

$xml = Get-Content -LiteralPath $Template -Raw
$xml = $xml.Replace('__AUTHOR__', $ru)
$xml = $xml.Replace('__TASK__', $Task)
$xml = $xml.Replace('__USER__', $sid)
$xml = $xml.Replace('__LOGONTYPE__', $logonType)
$xml = $xml.Replace('__RUNLEVEL__', $runLevel)
$xml = $xml.Replace('__WAKE__', $wakeText)
$xml = $xml.Replace('__WAKENOTE__', $(if ($wakeOn) { "Windows is allowed to wake for the $CheckMinutes-minute check." } else { "Waking is off: posts are missed while the PC sleeps." }))
$xml = $xml.Replace('__TRIGGERS__', $triggers)
$xml = $xml.Replace('__HIDDEN__', $Hidden)
$xml = $xml.Replace('__WORKDIR__', $WorkDir)

if ($xml -match '__[A-Z]+__') { throw "template placeholder left unsubstituted: $($Matches[0])" }

# Validate before handing it to schtasks. Its own errors ("incorrect document
# syntax", line numbers that count from the declaration) cost three rounds of
# guessing here; .NET names the exact problem, locally, before anything is written.
$check = New-Object System.Xml.XmlDocument
try { $check.LoadXml($xml) } catch { throw "generated task XML is not valid: $($_.Exception.Message)" }
if ($check.DocumentElement.Name -ne 'Task') { throw "generated XML root is '$($check.DocumentElement.Name)', expected Task" }
if ($check.DocumentElement.NamespaceURI -ne 'http://schemas.microsoft.com/windows/2004/02/mit/task') {
    throw 'task XML is missing the Task Scheduler namespace'
}

$outFile = Join-Path $env:TEMP "$Task.xml"
# UTF-16LE, with the BOM .NET writes for this encoding - byte-for-byte the shape of a
# file produced by `schtasks /Query /XML`. Two failures this replaces were both
# observed: a UTF-8 BOM gives "malformed (1,2)", and UTF-8 bytes with a UTF-8
# declaration give "unable to switch the encodings (1,40)".
[System.IO.File]::WriteAllText($outFile, $xml, [System.Text.Encoding]::Unicode)

if ($WhatIfOnly) {
    Write-Output "WROULD_WRITE: $outFile"
    Write-Output "WROULD_RUN: schtasks /Create /TN $Task /XML `"$outFile`" /F"
    return
}

$createArgs = @('/Create', '/TN', $Task, '/XML', $outFile, '/F')
if ($Mode -eq 'Startup') {
    # /RU alone means "run whether or not the user is logged on", which makes schtasks
    # demand a password; that is exactly what a startup task needs, and '*' hands the
    # prompt to schtasks so the credential is stored by the OS, never by this script.
    $createArgs += @('/RU', $ru, '/RP', '*')
}

Write-Host "[24/7] Registering '$Task' ($Mode, wake $wakeText, check every $CheckMinutes min)..."
& schtasks.exe @createArgs
$code = $LASTEXITCODE

# Prove the important part actually took, instead of trusting that schtasks said OK.
if ($code -eq 0) {
    $roundtrip = & schtasks.exe /Query /TN $Task /XML
    $text = ($roundtrip | Out-String)
    if ($wakeOn -and $text -notmatch '<WakeToRun>true</WakeToRun>') {
        Write-Warning "[24/7] Task created, but Windows did not keep the wake setting. A sleep would still miss posts."
    } elseif ($wakeOn) {
        Write-Host "[24/7] Verified: Windows will wake this machine for the $CheckMinutes-minute check."
    } else {
        Write-Host "[24/7] Waking is off, as chosen. The PC must stay awake for posts to be on time."
    }
}
Remove-Item -LiteralPath $outFile -ErrorAction SilentlyContinue
if ($code -ne 0) { throw "schtasks failed with code $code" }

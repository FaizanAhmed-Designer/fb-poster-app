' FB Poster one-click launcher (hidden).
'
' Double-clicking this (or the "FB Poster" desktop / Start Menu shortcut) does the
' whole launch: it starts PostgreSQL if the cluster is down, starts the server, opens
' the app in a chromeless browser window, and then supervises it. No terminal, no npm.
'
' It also applies an update the user asked for in the app. The button in the UI only
' writes a request file: this script is the one that stops node, runs tools/update.cjs
' and brings it back, because a server must never be the thing that kills the process
' serving the button that asked it to die.
'
' If the server is ALREADY running this raises the existing window and exits -- without
' that guard a second double-click spawned a node that died on the per-database advisory
' lock and then restart-looped every 5 seconds forever.
Set WshShell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
WshShell.CurrentDirectory = scriptDir
q = Chr(34)

' The window Edge gives an --app tab is named after the page title (index.html), and
' AppActivate matches the start of the window title. "FB Poster" would never match.
APP_WINDOW_TITLE = "Easy FB Poster"

' --- settings from .env, with the same defaults the app itself uses ----------
port = 8081
pgPort = 5433
pgDump = ""
pgData = ""
If fso.FileExists(fso.BuildPath(scriptDir, ".env")) Then
  Set tf = fso.OpenTextFile(fso.BuildPath(scriptDir, ".env"), 1, False)
  Do While Not tf.AtEndOfStream
    line = Trim(tf.ReadLine)
    If Left(line, 1) <> "#" Then
      eq = InStr(line, "=")
      If eq > 1 Then
        key = UCase(Trim(Left(line, eq - 1)))
        val = Trim(Mid(line, eq + 1))
        If key = "PORT" And IsNumeric(val) Then port = CInt(val)
        If key = "PG_PORT" And IsNumeric(val) Then pgPort = CInt(val)
        If key = "PG_DUMP" Then pgDump = val
        If key = "PGDATA" Then pgData = val
      End If
    End If
  Loop
  tf.Close
End If

' Absolute node path so it works even when PATH is not ready at Windows login.
nodeExe = "C:\Program Files\nodejs\node.exe"
If Not fso.FileExists(nodeExe) Then nodeExe = "node"

' The portable cluster lives outside the app; PG_DUMP (when set) tells us which
' pgsql build owns it, so pg_ctl comes from the same bin folder.
If pgData = "" Then pgData = "D:\01-Coding-Projects\outreachpro-data\pgdata"
If pgDump <> "" Then
  pgCtl = fso.BuildPath(fso.GetParentFolderName(pgDump), "pg_ctl.exe")
Else
  pgCtl = "D:\01-Coding-Projects\outreachpro-data\postgresql\pgsql\bin\pg_ctl.exe"
End If

' Three logs, on purpose. server.log is owned by cmd's redirect for node; update.log by
' cmd's redirect for the updater; launcher.log is written by this script with FSO. Two
' appenders on ONE path is not theoretical here: tonight a pg_ctl -l sharing a file with
' a cmd >> produced no file at all, so a silent failure of the logging itself.
logFile = fso.BuildPath(scriptDir, "server.log")
pgLogFile = fso.BuildPath(scriptDir, "pg-startup.log")
launcherLog = fso.BuildPath(scriptDir, "launcher.log")
updateLog = fso.BuildPath(scriptDir, "update.log")

requestFile = fso.BuildPath(scriptDir, ".update-request.json")
runningFile = requestFile & ".running"
statusFile = fso.BuildPath(scriptDir, ".update-status.json")
' The app's own "stop, and do not start me again". Same folder and same shape as an update
' request, because it is the same kind of thing: the app asks, this script performs.
quitFile = fso.BuildPath(scriptDir, ".quit-request.json")
windowProbe = fso.BuildPath(scriptDir, "installer\launcher\Test-AppWindow.ps1")

' Make project-local ffprobe available so Reel duration/resolution checks run.
WshShell.Environment("Process")("PATH") = fso.BuildPath(scriptDir, "tools\bin") & ";" & WshShell.Environment("Process")("PATH")

Sub Log(msg)
  On Error Resume Next
  Set ts = fso.OpenTextFile(launcherLog, 8, True)
  ts.WriteLine Now() & "  " & msg
  ts.Close
  On Error Goto 0
End Sub

' Every way this launcher can fail, told once, in words, with the file to read.
' The dialog is deliberately only available BEFORE the first successful boot: after
' that the supervisor keeps running and keeps a log, because a MsgBox every five
' seconds on a crash-loop is worse than the silence it replaced.
Sub Fail(title, detail)
  Log "FAIL: " & title & " - " & detail
  MsgBox title & vbCrLf & vbCrLf & detail & vbCrLf & vbCrLf & _
    "Logs:" & vbCrLf & "  " & launcherLog & vbCrLf & "  " & logFile & vbCrLf & "  " & pgLogFile, _
    vbCritical, "FB Poster"
  WScript.Quit 1
End Sub

' --- is the server already answering? ---------------------------------------
Function ServerUp()
  ServerUp = False
  On Error Resume Next
  Set http = CreateObject("MSXML2.ServerXMLHTTP.6.0")
  http.setTimeouts 1000, 1000, 1500, 2500
  http.open "GET", "http://127.0.0.1:" & port & "/api/health", False
  http.send
  If Err.Number = 0 Then ServerUp = (http.status = 200)
  Set http = Nothing
  On Error Goto 0
End Function

' Is OUR node still there? The server is started with an absolute path to server.cjs
' so this can tell prod apart from a dev run on 8099 in the same folder, which would
' otherwise look identical ("node server.cjs") and stop us restarting a dead prod.
Function NodeAlive()
  NodeAlive = False
  On Error Resume Next
  Set wmi = GetObject("winmgmts:\\.\root\cimv2")
  Set items = wmi.ExecQuery("Select * from Win32_Process Where Name = 'node.exe'")
  For Each it In items
    cl = LCase(it.CommandLine & "")
    If InStr(cl, "server.cjs") > 0 And InStr(cl, LCase(scriptDir)) > 0 Then NodeAlive = True
  Next
  Set items = Nothing
  On Error Goto 0
End Function

Function WaitForHealth(seconds)
  For i = 1 To seconds
    If ServerUp() Then WaitForHealth = True : Exit Function
    WScript.Sleep 1000
  Next
  WaitForHealth = False
End Function

' --- bring the database up if it is down ------------------------------------
' pg_ctl is run directly, not through "cmd /c": the wrapped form reported a stale-lock
' exit code and rc=1 even when the server came up fine, and its redirect never produced
' a log file. The plain form returns real exit codes, and readiness is re-checked with
' status instead of trusting what start claims.
Sub EnsurePg()
  If Not fso.FileExists(pgCtl) Then
    Fail "PostgreSQL was not found", "Expected pg_ctl at:" & vbCrLf & "  " & pgCtl & vbCrLf & vbCrLf & _
      "Fix PG_DUMP in " & fso.BuildPath(scriptDir, ".env") & " and try again."
  End If
  statusLine = q & pgCtl & q & " status -D " & q & pgData & q
  startLine = q & pgCtl & q & " -D " & q & pgData & q & " -l " & q & pgLogFile & q & " -w -t 60 start"

  rc = WshShell.Run(statusLine, 0, True)
  If rc = 0 Then Exit Sub
  Log "postgres not running (status rc=" & rc & "), starting it"

  ' status exits 4 when postmaster.pid outlived the server it belonged to (a killed or
  ' crashed cluster). postgres then refuses to start until that stale lock file is gone.
  ' It is a lock, not data: rc=4 has already proven no postmaster owns it.
  pidFile = fso.BuildPath(pgData, "postmaster.pid")
  If rc = 4 And fso.FileExists(pidFile) Then
    Log "removing stale postmaster.pid"
    fso.DeleteFile pidFile, True
  End If

  For attempt = 1 To 3
    WshShell.Run startLine, 0, True
    If WshShell.Run(statusLine, 0, True) = 0 Then
      Log "postgres up (attempt " & attempt & ")"
      Exit Sub
    End If
    Log "postgres start attempt " & attempt & " did not bring the cluster up"
    WScript.Sleep 3000
  Next

  Fail "PostgreSQL did not start", "Tried three times and the cluster on port " & pgPort & _
    " is still down, so FB Poster was not started - nothing was posted." & vbCrLf & vbCrLf & _
    "Read:" & vbCrLf & "  " & pgLogFile & vbCrLf & "Data folder:" & vbCrLf & "  " & pgData
End Sub

' --- start the server, once, without blocking -------------------------------
' Blocking here would make the 15 second health gate impossible, and launching a
' second supervised copy would put two processes on one database advisory lock.
Sub StartServer()
  inner = q & nodeExe & q & " " & q & fso.BuildPath(scriptDir, "server.cjs") & q & " >> " & q & logFile & q & " 2>&1"
  WshShell.Run "cmd /c " & q & inner & q, 0, False
  Log "started node server.cjs"
End Sub

' --- raise the app window, or open one if there is none ---------------------
Sub FocusOrOpen()
  If WshShell.AppActivate(APP_WINDOW_TITLE) Then
    Log "raised the existing app window"
    Exit Sub
  End If
  ' open-app.cjs waits for health and retries the activation itself before it opens
  ' anything, because a page still loading has no title to match yet.
  WshShell.Run "cmd /c " & q & q & nodeExe & q & " " & q & fso.BuildPath(scriptDir, "tools\open-app.cjs") & q & q, 0, False
  Log "no window to raise; asked open-app.cjs for one"
End Sub

' --- the tiny bit of JSON the launcher needs --------------------------------
' Only string fields are read, from the file the app wrote. Nothing here is a second
' opinion about whether an update is available: the request file is the whole ask, and
' tools/update.cjs re-checks the package before it swaps anything.
Function JsonStringField(text, key)
  JsonStringField = ""
  marker = "" & q & key & q & ":"
  p = InStr(text, marker)
  If p = 0 Then Exit Function
  rest = Mid(text, p + Len(marker))
  a = InStr(rest, q)
  If a = 0 Then Exit Function
  rest2 = Mid(rest, a + 1)
  b = InStr(rest2, q)
  If b = 0 Then Exit Function
  JsonStringField = Left(rest2, b - 1)
End Function

' --- apply an update the app asked for --------------------------------------
' Claiming the request (renaming it) happens first: if this script dies halfway, the
' next boot sees the claim and does NOT start the same update again.
Sub ApplyPendingUpdate()
  If Not fso.FileExists(requestFile) Then Exit Sub
  text = ""
  On Error Resume Next
  Set rf = fso.OpenTextFile(requestFile, 1, False)
  text = rf.ReadAll
  rf.Close
  On Error Goto 0
  fso.MoveFile requestFile, runningFile

  zip = JsonStringField(text, "zip")
  toVersion = JsonStringField(text, "to")
  If zip = "" Or Not fso.FileExists(zip) Then
    Log "update request named no readable package: [" & zip & "]"
    WriteAbandoned("the update package named by the request is not on disk: " & zip)
    fso.DeleteFile runningFile, True
    Exit Sub
  End If

  Log "applying requested update to v" & toVersion & " from " & zip
  inner = q & nodeExe & q & " " & q & fso.BuildPath(scriptDir, "tools\update.cjs") & q & _
    " --zip " & q & zip & q & " --status " & q & statusFile & q & _
    " --no-restart --require-newer >> " & q & updateLog & q & " 2>&1"
  rc = WshShell.Run("cmd /c " & q & inner & q, 0, True)
  fso.DeleteFile runningFile, True
  Log "updater finished with code " & rc
  If rc <> 0 Then Log "update failed; the old code was restored - see update.log"
End Sub

' A request left claimed by a run that never finished. Reported, then cleared: retrying
' an interrupted swap automatically is how a bad package becomes a boot loop.
Sub WriteAbandoned(reason)
  On Error Resume Next
  Set ts = fso.OpenTextFile(statusFile, 2, True)
  ts.WriteLine "{""phase"":""abandoned"",""error"":" & q & Replace(reason, q, "'") & q & _
    ",""at"":""" & Now() & """}"
  ts.Close
  On Error Goto 0
End Sub

' --- stop the app for good ---------------------------------------------------
' The app can stop itself (POST /api/app/quit calls gracefulShutdown after answering), so
' this is the backstop for the two cases where it cannot: a quit asked for by the close
' question below, and a node that is wedged and never wrote anything.
'
' taskkill without /T: /T would take the whole process tree, and node's children here are
' ffmpeg, pg_dump and PowerShell helpers mid-work. Killing the tree is how an upload loses
' bytes it had already committed.
Sub StopOurNode()
  On Error Resume Next
  Set wmi = GetObject("winmgmts:\\.\root\cimv2")
  Set items = wmi.ExecQuery("Select * from Win32_Process Where Name = 'node.exe'")
  For Each it In items
    cl = LCase(it.CommandLine & "")
    If InStr(cl, "server.cjs") > 0 And InStr(cl, LCase(scriptDir)) > 0 Then
      WshShell.Run "taskkill /PID " & it.ProcessId & " /F", 0, True
      Log "stopped node pid " & it.ProcessId & " (quit)"
    End If
  Next
  Set items = Nothing
  On Error Goto 0
End Sub

' True when the request asks for the cluster to come down too. Defaults to false: PostgreSQL
' is shared with the development copy, and "Quit FB Poster" must not take that with it.
Function QuitWantsDatabaseStopped(text)
  QuitWantsDatabaseStopped = (InStr(text, q & "stopDatabase" & q & ": true") > 0)
End Function

Sub StopDatabase()
  If Not fso.FileExists(pgCtl) Then Exit Sub
  WshShell.Run q & pgCtl & q & " -D " & q & pgData & q & " -m fast stop", 0, True
  Log "postgres stopped (quit asked for it)"
End Sub

' Performs a quit. Returns True, meaning "this supervisor is done; stop watching".
Sub PerformQuit(source, stopDb)
  Log "quit performed (" & source & ")"
  StopOurNode
  If stopDb Then StopDatabase()
  If fso.FileExists(quitFile) Then fso.DeleteFile quitFile, True
End Sub

' Does the app window exist? Deliberately NOT AppActivate, which answers the question by
' raising the window - a five-second poll on that would steal the owner's focus all day,
' which is worse than the reminder this replaced.
'
' Costs ~250-770 ms per call (a PowerShell process), so the loop asks it once a minute and
' only while the server is answering. Fails OPEN: if the probe cannot run, assume the window
' is there, because the wrong answer here would be an unasked question.
Function AppWindowOpen()
  AppWindowOpen = True
  If Not fso.FileExists(windowProbe) Then Exit Function
  On Error Resume Next
  rc = WshShell.Run("powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File " & q & windowProbe & q, 0, True)
  If Err.Number = 0 Then AppWindowOpen = (rc = 0)
  On Error Goto 0
End Function

' The one question this script is still allowed to ask, and the only time it asks it: the
' moment the app window goes from present to absent. Answering "keep posting" is remembered,
' so a session that was told once is never told twice.
Function AskQuitOnClose()
  AskQuitOnClose = False
  answer = MsgBox("FB Poster keeps posting videos after this window is closed." & vbCrLf & vbCrLf & _
    "Do you want to stop it completely?" & vbCrLf & vbCrLf & _
    "Yes - stop FB Poster. No more videos will post until you open it again." & vbCrLf & _
    "No  - leave it running and keep posting.", _
    vbYesNo + vbQuestion, "Easy FB Poster")
  If answer = vbYes Then
    PerformQuit "window closed", False
    AskQuitOnClose = True
  Else
    Log "close question answered: keep posting"
  End If
End Function

If fso.FileExists(runningFile) Then
  Log "found an update claim left behind by a run that did not finish"
  WriteAbandoned("a previous update was interrupted; it was not retried automatically")
  fso.DeleteFile runningFile, True
  Fail "An update did not finish", "The last FB Poster update was interrupted part way through." & vbCrLf & vbCrLf & _
    "It has not been retried automatically. Read:" & vbCrLf & "  " & updateLog & vbCrLf & vbCrLf & _
    "FB Poster will now start the version that is on disk."
End If

ApplyPendingUpdate

' Already serving? Raise its window and leave. Do not start a second server.
If ServerUp() Then
  FocusOrOpen
  WScript.Quit 0
End If

EnsurePg
StartServer
If Not WaitForHealth(15) Then
  Fail "FB Poster did not start", "The server did not answer on port " & port & " within 15 seconds," & vbCrLf & _
    "so PostgreSQL came up but the app did not." & vbCrLf & vbCrLf & "Read:" & vbCrLf & "  " & logFile
End If
Log "first boot healthy on port " & port
FocusOrOpen

' Supervise. From here on failures are logged, never dialogged: one dialog per session,
' as agreed, because a modal every five seconds is not an error report. The one question
' this loop is still allowed to ask is the close question below, and it is asked at most once.
restarts = 0
' The window starts from "present", because FocusOrOpen above just raised or opened it.
' Starting from "absent" would make the first probe look like a close and pop the question
' at an owner who has done nothing.
windowWasOpen = True
windowTicks = 0
closeQuestionAsked = False
Do
  WScript.Sleep 5000

  ' Quit is checked FIRST, before anything below can decide the server has died. Node exits
  ' itself a fraction of a second after it answers /api/app/quit, so on the very next tick it
  ' looks indistinguishable from a crash - and relaunching here would restart an app the owner
  ' just deliberately stopped, which is the one outcome that makes a Quit button a lie.
  If fso.FileExists(quitFile) Then
    qt = ""
    On Error Resume Next
    Set qf = fso.OpenTextFile(quitFile, 1, False)
    qt = qf.ReadAll
    qf.Close
    On Error Goto 0
    PerformQuit "app request", QuitWantsDatabaseStopped(qt)
    Exit Do
  End If

  If fso.FileExists(requestFile) Then ApplyPendingUpdate
  If Not ServerUp() Then
    If NodeAlive() Then
      Log "port " & port & " is not answering but node is running (booting or busy); waiting"
    Else
      restarts = restarts + 1
      Log "server gone; relaunch (" & restarts & ")"
      StartServer
    End If
  Else
    ' Healthy: this is the only state where a window question is worth asking, and the only
    ' place the probe is affordable. Once a minute, not every tick.
    windowTicks = windowTicks + 1
    If windowTicks >= 12 Then
      windowTicks = 0
      openNow = AppWindowOpen()
      If (Not openNow) And windowWasOpen And (Not closeQuestionAsked) Then
        closeQuestionAsked = True
        If AskQuitOnClose() Then Exit Do
      End If
      windowWasOpen = openNow
    End If
  End If
Loop
Log "supervisor ended (quit); not watching this copy any more"

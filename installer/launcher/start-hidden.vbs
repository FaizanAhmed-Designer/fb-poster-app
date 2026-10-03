' FB Poster - hidden always-on watchdog (Startup-folder target).
' Runs the bundled node with no window; restarts it if it exits.
Set WshShell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

launcherDir = fso.GetParentFolderName(WScript.ScriptFullName)
installDir  = fso.GetParentFolderName(launcherDir)
WshShell.CurrentDirectory = installDir

dataDir = WshShell.ExpandEnvironmentStrings("%LOCALAPPDATA%") & "\FBPoster"
override = WshShell.ExpandEnvironmentStrings("%FBPOSTER_DATA_DIR%")
If override <> "%FBPOSTER_DATA_DIR%" And Len(override) > 0 Then dataDir = override

WshShell.Environment("Process")("DOTENV_CONFIG_PATH") = dataDir & "\.env"
WshShell.Environment("Process")("FBPOSTER_DATA_DIR") = dataDir
WshShell.Environment("Process")("PATH") = installDir & "\runtime\node;" & installDir & "\runtime\ffprobe;" & WshShell.Environment("Process")("PATH")

If Not fso.FolderExists(dataDir & "\logs") Then fso.CreateFolder(dataDir & "\logs")
logFile = dataDir & "\logs\server.log"
nodeExe = installDir & "\runtime\node\node.exe"
q = Chr(34)

' Ensure the bundled cluster is up before starting node (hidden).
WshShell.Run "cmd /c " & q & installDir & "\launcher\ensure-pg.cmd" & q, 0, True

Do
  inner = q & nodeExe & q & " server.cjs >> " & q & logFile & q & " 2>&1"
  WshShell.Run "cmd /c " & q & inner & q, 0, True
  WScript.Sleep 5000
Loop

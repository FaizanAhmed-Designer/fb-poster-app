; FB Poster - per-user installer (local mode). Compiled by build-installer.cmd.
#ifndef AppVersion
  #define AppVersion "1.1.0"
#endif
#ifndef ReleaseUrl
  #define ReleaseUrl ""
#endif
#ifndef BuildDir
  #define BuildDir "build\app"
#endif

#define DataDirName "FBPoster"

[Setup]
AppId=EasyFBPoster-Local
AppName=FB Poster
AppVersion={#AppVersion}
AppPublisher=FB Poster
DefaultDirName={autopf}\FBPoster
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
DisableDirPage=yes
OutputDir=dist
OutputBaseFilename=FBPoster-Setup-{#AppVersion}
Compression=lzma2/max
SolidCompression=yes
ArchitecturesInstallIn64BitMode=x64
UninstallDisplayIcon={app}\runtime\node\node.exe
SetupLogging=yes

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "Create a &desktop shortcut"; GroupDescription: "Additional icons:"
Name: "autostart"; Description: "Start FB Poster when I sign in"; GroupDescription: "Startup:"; Flags: unchecked
Name: "launchapp"; Description: "Launch FB Poster when setup finishes"; Flags: checkedonce

[Files]
; Program files only. The data dir (%LOCALAPPDATA%\FBPoster) is created at runtime
; by provision.cmd and is NEVER listed here, so upgrades/uninstall leave it intact.
Source: "{#BuildDir}\*"; DestDir: "{app}"; Flags: recursesubdirs createallsubdirs ignoreversion

[Icons]
Name: "{autoprograms}\FB Poster"; Filename: "{app}\launcher\Start-FBPoster.cmd"; IconFilename: "{app}\runtime\node\node.exe"
Name: "{autoprograms}\FB Poster Status"; Filename: "{app}\launcher\Check-status.cmd"
Name: "{autoprograms}\FB Poster (Enable 24-7)"; Filename: "{app}\launcher\Enable-247-admin.cmd"; IconFilename: "{app}\runtime\node\node.exe"
Name: "{autoprograms}\FB Poster (Remove 24-7)"; Filename: "{app}\launcher\Uninstall-247.cmd"
Name: "{autodesktop}\FB Poster"; Filename: "{app}\launcher\Start-FBPoster.cmd"; Tasks: desktopicon

[Run]
; Provision the private cluster + .env as the current user. Runs after files land.
Filename: "{app}\launcher\provision.cmd"; StatusMsg: "Setting up your private database (first run)..."; Flags: runhidden waituntilterminated
; Optional Startup-folder shortcut (hidden watchdog).
Filename: "{app}\launcher\install-startup.cmd"; Parameters: ""; StatusMsg: "Adding startup shortcut..."; Flags: runhidden waituntilterminated skipifsilent; Tasks: autostart
; Optionally launch the app.
Filename: "{app}\launcher\Start-FBPoster.cmd"; Description: "Launch FB Poster"; Flags: postinstall nowait skipifsilent; Tasks: launchapp

[UninstallDelete]
; Clean only program files and the shortcut. The data dir is handled in [Code].
Type: filesandordirs; Name: "{app}"
Type: files; Name: "{autostartup}\FB-Poster.lnk"

[UninstallRun]
; Remove the optional 24/7 scheduled task so it doesn't keep firing against a deleted path.
Filename: "schtasks.exe"; Parameters: "/Delete /TN FBPoster247 /F"; Flags: runhidden; RunOnceId: "DelFBPoster247"

[Code]
// Resolve the data root the same way the launchers do (honors FBPOSTER_DATA_DIR).
function DataRoot: String;
begin
  Result := GetEnv('FBPOSTER_DATA_DIR');
  if Result = '' then Result := ExpandConstant('{localappdata}\{#DataDirName}');
end;

// After install, if provisioning never produced the data-dir .env, tell the user
// plainly instead of silently claiming success (Inno [Run] ignores provision.cmd's
// exit code, so this is the surfacing step).
procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssDone then
  begin
    if not FileExists(DataRoot + '\.env') then
      MsgBox('FB Poster was installed, but its private database was not set up.' + #13#10#13#10 +
             'Open "FB Poster" from the Start Menu to see the error, or check:' + #13#10 +
             DataRoot + '\logs', mbError, MB_OK);
  end;
end;

// Ask before deleting user data. Default = KEEP. Data lives in
// %LOCALAPPDATA%\FBPoster, outside {app}, so a normal uninstall never touches it.
procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  DataDir: String;
begin
  if CurUninstallStep = usPostUninstall then
  begin
    DataDir := DataRoot;
    if DirExists(DataDir) then
    begin
      if MsgBox('Delete your FB Poster data too?' #13#10#13#10 +
                'This permanently removes your database, connected pages/tokens, ' +
                'queued and uploaded videos, and backups in:' #13#10 + DataDir + #13#10#13#10 +
                'Choose NO to keep your data (recommended).',
                mbConfirmation, MB_YESNO or MB_DEFBUTTON2) = IDYES then
      begin
        DelTree(DataDir, True, True, True);
      end;
    end;
  end;
end;

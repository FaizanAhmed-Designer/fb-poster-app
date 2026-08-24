$ErrorActionPreference = 'Stop'
$appDir = Split-Path -Parent $MyInvocation.MyCommand.Definition
$vbs = Join-Path $appDir 'start-hidden.vbs'

if (-not (Test-Path $vbs)) { Write-Host "start-hidden.vbs not found next to this script." -ForegroundColor Red; exit 1 }

$startup = [Environment]::GetFolderPath('Startup')
$shortcut = Join-Path $startup 'FB-Poster.lnk'

$ws = New-Object -ComObject WScript.Shell
$sc = $ws.CreateShortcut($shortcut)
$sc.TargetPath = 'wscript.exe'
$sc.Arguments = '"' + $vbs + '"'
$sc.WorkingDirectory = $appDir
$sc.WindowStyle = 7
$sc.Description = 'FB Poster - auto start'
$sc.Save()

Write-Host "Installed. FB Poster will now start automatically every time you log in." -ForegroundColor Green
Write-Host "Startup shortcut: $shortcut"

Start-Process wscript.exe -ArgumentList ('"' + $vbs + '"') -WorkingDirectory $appDir
Start-Sleep -Seconds 3
try {
  Invoke-RestMethod -Uri 'http://127.0.0.1:8081/api/accounts' -Method GET -TimeoutSec 5 | Out-Null
  Write-Host "Server is running now at http://127.0.0.1:8081" -ForegroundColor Green
} catch {
  Write-Host "Server started in background. Open http://127.0.0.1:8081 in your browser." -ForegroundColor Yellow
}

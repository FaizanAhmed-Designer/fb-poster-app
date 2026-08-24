$startup = [Environment]::GetFolderPath('Startup')
$shortcut = Join-Path $startup 'FB-Poster.lnk'
if (Test-Path $shortcut) { Remove-Item $shortcut -Force; Write-Host "Auto-start removed." -ForegroundColor Green }
else { Write-Host "Auto-start was not installed." -ForegroundColor Yellow }

Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
  Where-Object { $_.CommandLine -like '*server.cjs*' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force; Write-Host ("Stopped server PID " + $_.ProcessId) }

 param(
  [int]$Seconds = 8
)
# Shows a tray balloon notification. Reads FB_TOAST_TITLE / FB_TOAST_BODY from
# the environment rather than arguments: notifications carry user-controlled
# file names and API error text, so nothing is ever interpolated into a shell
# command.

if (-not [Environment]::UserInteractive) { exit 0 }

Add-Type -AssemblyName System.Windows.Forms

$title = [Environment]::GetEnvironmentVariable('FB_TOAST_TITLE')
if ([string]::IsNullOrWhiteSpace($title)) { $title = 'Easy FB Poster' }
$body  = [Environment]::GetEnvironmentVariable('FB_TOAST_BODY')
if ([string]::IsNullOrWhiteSpace($body)) { exit 0 }

# Balloon tips have a hard length cap; clip well inside it.
if ($title.Length -gt 120) { $title = $title.Substring(0, 120) }
if ($body.Length  -gt 400) { $body  = $body.Substring(0, 400) }

$icon = New-Object System.Windows.Forms.NotifyIcon
$icon.Icon = [System.Drawing.SystemIcons]::Information
$icon.Visible = $true
$icon.BalloonTipTitle = $title
$icon.BalloonTipText  = $body
$icon.BalloonTipIcon  = [System.Windows.Forms.ToolTipIcon]::Info
$icon.ShowBalloonTip(($Seconds * 1000))

Start-Sleep -Seconds $Seconds
$icon.Visible = $false
$icon.Dispose()
exit 0

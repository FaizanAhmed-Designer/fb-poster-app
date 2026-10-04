# FB Poster power watcher.
#
# Runs hidden and listens for Windows trying to close the session (shutdown,
# restart, sign out) or go to sleep. If FB Poster is mid-upload, it tells the user
# and offers to hold off, because losing a 2GB upload at 80% costs the whole post.
#
# Honest limits: Windows decides when the session ends. A normal app can object for
# a few seconds, and the user can cancel from the dialog, but this cannot
# permanently block a shutdown and will not run if the machine is already off.
# Screen-off is never a problem: FB Poster only ever asks Windows not to *sleep*.

$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Windows.Forms | Out-Null
Add-Type -AssemblyName System.Drawing | Out-Null

$port = if ($env:PORT) { $env:PORT } else { '8081' }
$statusUrl = "http://127.0.0.1:$port/api/power"

function Get-PosterStatus {
  try {
    $r = Invoke-RestMethod -Uri $statusUrl -TimeoutSec 2
    return $r
  } catch { return $null }
}

# A hidden window is how a message-only listener receives the close broadcast.
$form = New-Object System.Windows.Forms.Form
$form.Text = 'FB Poster power watcher'
$form.ShowInTaskbar = $false
$form.Size = New-Object System.Drawing.Size(0, 0)
$form.WindowState = 'Minimized'
$form.FormBorderStyle = 'None'

$form.Add_FormClosing({
  param($sender, $e)
  $reason = [string]$e.CloseReason
  if ($reason -ne 'WindowsShutDown' -and $reason -ne 'TaskManagerClosing' -and $reason -ne 'UserClosing') { return }

  $s = Get-PosterStatus
  if (-not $s) { return }                       # app not answering: nothing to protect
  if (-not $s.posting) {
    # Not uploading. If the next post is imminent, say so once, then let go.
    if ($s.nextDue -and $s.nextDue.minutesAway -le 5) {
      [void][System.Windows.Forms.MessageBox]::Show(
        "FB Poster: your next video is scheduled for " + $s.nextDue.fileName + " at " +
        ([datetime]$s.nextDue.scheduledFor).ToString('HH:mm') + ". Shutting down now will delay it.",
        'Easy FB Poster',
        [System.Windows.Forms.MessageBoxButtons]::OK,
        [System.Windows.Forms.MessageBoxIcon]::Information)
    }
    return
  }

  $answer = [void][System.Windows.Forms.MessageBox]::Show(
    "FB Poster is uploading a video RIGHT NOW." + [Environment]::NewLine + [Environment]::NewLine +
    "Closing Windows now will interrupt the upload. The video will resume from" + [Environment]::NewLine +
    "where it stopped next time, but this post will be late." + [Environment]::NewLine + [Environment]::NewLine +
    "Choose Retry to stay open a little longer (Windows may still close after a" + [Environment]::NewLine +
    "short warning), or Close to shut down anyway.",
    'Easy FB Poster - upload in progress',
    [System.Windows.Forms.MessageBoxButtons]::RetryCancel,
    [System.Windows.Forms.MessageBoxIcon]::Warning)

  $retry = [System.Windows.Forms.DialogResult]::Retry
  if ($answer -eq $retry) { $sender.Cancel = $true }
})

# Sleep/resume notifications: warn only when a post was due while asleep.
[Microsoft.Win32.SystemEvents]::add_PowerModeChanged({
  param($sender, $e)
  if ($e.Mode -eq 'Suspend') {
    $s = Get-PosterStatus
    if ($s -and $s.posting) {
      [void][System.Windows.Forms.MessageBox]::Show(
        'Windows is going to sleep while FB Poster is uploading. Cancel the sleep to finish this post.',
        'Easy FB Poster', [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Warning)
    }
  }
})

[void][System.Windows.Forms.Application]::Run($form)

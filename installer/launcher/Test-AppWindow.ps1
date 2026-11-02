$ErrorActionPreference = 'SilentlyContinue'
$sw = [Diagnostics.Stopwatch]::StartNew()
$title = if ($env:FBPOSTER_WINDOW_TITLE) { $env:FBPOSTER_WINDOW_TITLE } else { 'Easy FB Poster' }

# Why this does not use Get-Process ... MainWindowTitle
#
# MainWindowTitle is a process's MAIN window, and for a multiprocess browser that is whichever
# window the process currently owns. The FB Poster --app window is not it, so the old probe answered
# found=0 while the window was plainly on screen, and only answered found=1 during the moments after
# open-app.cjs had just activated it. A per-minute existence poll on top of that reports a close
# every time the owner clicks anything else - which is how the supervisor came to ask "Do you want
# to stop FB Poster?" about a minute after boot, with a Yes button that silently ends posting.
#
# Enumerating visible top-level windows by title asks the real question, and reads nothing but
# titles: no AppActivate, no SetForegroundWindow, no CloseMainWindow, so it cannot raise, steal
# focus from, or close the window it is checking.
if (-not ('FbPosterProbe.Win32' -as [type])) {
  Add-Type -Namespace 'FbPosterProbe' -Name 'Win32' -MemberDefinition @'
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [System.Runtime.InteropServices.DllImport("user32.dll")]
    public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

    [System.Runtime.InteropServices.DllImport("user32.dll")]
    public static extern bool IsWindowVisible(IntPtr hWnd);

    [System.Runtime.InteropServices.DllImport("user32.dll", CharSet=System.Runtime.InteropServices.CharSet.Unicode)]
    public static extern int GetWindowTextLength(IntPtr hWnd);

    [System.Runtime.InteropServices.DllImport("user32.dll", CharSet=System.Runtime.InteropServices.CharSet.Unicode)]
    public static extern int GetWindowText(IntPtr hWnd, System.Text.StringBuilder lpString, int nMaxCount);
'@
}

$script:hits = 0
$matcher = "*$title*"
$callback = [FbPosterProbe.Win32+EnumWindowsProc] {
  param([IntPtr] $hWnd, [IntPtr] $lParam)
  if ([FbPosterProbe.Win32]::IsWindowVisible($hWnd)) {
    $len = [FbPosterProbe.Win32]::GetWindowTextLength($hWnd)
    if ($len -gt 0) {
      $sb = New-Object System.Text.StringBuilder ($len + 2)
      [void][FbPosterProbe.Win32]::GetWindowText($hWnd, $sb, $sb.Capacity)
      if ($sb.ToString() -like $matcher) { $script:hits = $script:hits + 1 }
    }
  }
  return $true
}
[void][FbPosterProbe.Win32]::EnumWindows($callback, [IntPtr]::Zero)

$found = $script:hits
$sw.Stop()
Write-Output ("found=" + $found + " elapsed_ms=" + [int]$sw.Elapsed.TotalMilliseconds)
if ($found -gt 0) { exit 0 } else { exit 1 }

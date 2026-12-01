# Reads the text that is burned INTO a video frame, using the OCR engine Windows 10 already ships.
#
# Why this exists as a script file rather than inside FB Poster: Windows' OCR is a WinRT API, and the
# app is Node. The alternative was a native npm binding (a compiled dependency) or a downloaded model
# (gigabytes, on a machine with 0.2 GB free on its system drive). This uses what the operating system
# already has, downloads nothing, and writes one line of JSON.
#
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File Read-FrameText.ps1 -Frames "a.jpg;b.jpg"
# Output: {"language":"en-US","frames":[{"path":"a.jpg","text":"Greater Sage Grouse."},...]}
#
# A missing file, an unreadable image or a frame with no text in it is an empty string for that frame
# - never an error that hides the fact that the other frames were read fine.
param(
  [Parameter(Mandatory = $true)]
  [string]$Frames,
  [int]$TimeoutSeconds = 45
)

$ErrorActionPreference = 'Stop'
$out = @{ language = ''; frames = @() }

function Write-Result($obj) {
  $obj | ConvertTo-Json -Compress -Depth 4
}

try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime

  # The async -> Task bridge WinRT callers need. Reflection, because the generic overload is not
  # resolvable without a type parameter at runtime.
  $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 `
      -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
  })[0]
  if ($null -eq $asTaskGeneric) { throw 'no AsTask overload for IAsyncOperation<T>' }

  function Await-WinRt($operation, $resultType) {
    $asTask = $asTaskGeneric.MakeGenericMethod($resultType)
    $task = $asTask.Invoke($null, @($operation))
    if (-not $task.Wait($TimeoutSeconds * 1000)) { throw 'timed out waiting on the OCR engine' }
    $task.Result
  }

  [void][Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
  [void][Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
  [void][Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]

  # Which language was asked for is part of the answer: "no text in this frame" and "this machine
  # has no recognizer installed" look identical otherwise, and they need different fixes.
  $langs = [Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages
  if ($null -eq $langs -or $langs.Count -eq 0) {
    $out.language = 'none-installed'
    Write-Result $out
    exit 0
  }
  $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
  if ($null -eq $engine) {
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($langs.Item(0))
  }
  if ($null -eq $engine) {
    $out.language = 'no-engine'
    Write-Result $out
    exit 0
  }
  $out.language = $engine.RecognizerLanguage.LanguageTag

  foreach ($frame in ($Frames -split ';' | Where-Object { $_ -ne '' })) {
    $text = ''
    try {
      if (-not (Test-Path -LiteralPath $frame)) { throw 'file not found' }
      $file = Await-WinRt ([Windows.Storage.StorageFile]::GetFileFromPathAsync($frame)) ([Windows.Storage.StorageFile])
      $stream = Await-WinRt ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
      $decoder = Await-WinRt ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
      $bitmap = Await-WinRt ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
      $result = Await-WinRt ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
      if ($null -ne $result) { $text = ($result.Text -replace '\s+', ' ').Trim() }
      $stream.Dispose()
    } catch {
      $text = ''
    }
    $out.frames += [ordered]@{ path = $frame; text = $text }
  }
  Write-Result $out
  exit 0
} catch {
  $out.error = $_.Exception.Message
  Write-Result $out
  exit 1
}

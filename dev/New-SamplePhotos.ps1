<#
.SYNOPSIS
  Makes a folder of test photos (with EXIF, odd names, nesting) for trying the gallery.

.EXAMPLE
  .\dev\New-SamplePhotos.ps1
  .\tools\Start-Preview.ps1 -PhotoFolder .\dev\sample-photos
#>
[CmdletBinding()]
param(
  [string]$Out,
  [int]$Lots = 300
)

$ErrorActionPreference = 'Stop'
if (-not $Out) { $Out = Join-Path (Split-Path -Parent $MyInvocation.MyCommand.Path) 'sample-photos' }
Add-Type -AssemblyName System.Drawing

if (Test-Path -LiteralPath $Out) { Remove-Item -LiteralPath $Out -Recurse -Force }
New-Item -ItemType Directory -Force -Path $Out | Out-Null

# ---- EXIF ---------------------------------------------------------------------

function ConvertTo-Ifd {
  param([object[]]$Entries, [int]$Start)
  # Entries: @{ Tag; Type; Count; Bytes }. Returns the IFD bytes placed at $Start.
  $n = $Entries.Count
  $dataStart = $Start + 2 + 12 * $n + 4
  $head = New-Object IO.MemoryStream
  $data = New-Object IO.MemoryStream
  $hw = New-Object IO.BinaryWriter $head
  $dw = New-Object IO.BinaryWriter $data
  $hw.Write([uint16]$n)
  foreach ($e in ($Entries | Sort-Object { $_.Tag })) {
    $hw.Write([uint16]$e.Tag)
    $hw.Write([uint16]$e.Type)
    $hw.Write([uint32]$e.Count)
    [byte[]]$b = $e.Bytes
    if ($b.Length -le 4) {
      $pad = New-Object byte[] 4
      [Array]::Copy($b, $pad, $b.Length)
      $hw.Write($pad)
    } else {
      $hw.Write([uint32]($dataStart + $data.Length))
      $dw.Write($b)
      if ($data.Length % 2) { $dw.Write([byte]0) }
    }
  }
  $hw.Write([uint32]0)
  $hw.Flush(); $dw.Flush()
  return [byte[]]($head.ToArray() + $data.ToArray())
}

function New-Ascii([int]$tag, [string]$s) {
  $b = [Text.Encoding]::ASCII.GetBytes($s + [char]0)
  @{ Tag = $tag; Type = 2; Count = $b.Length; Bytes = $b }
}
function New-Short([int]$tag, [int]$v) { @{ Tag = $tag; Type = 3; Count = 1; Bytes = [BitConverter]::GetBytes([uint16]$v) } }
function New-Long([int]$tag, [long]$v) { @{ Tag = $tag; Type = 4; Count = 1; Bytes = [BitConverter]::GetBytes([uint32]$v) } }
function New-Rational([int]$tag, [double[]]$vals) {
  $bytes = @()
  foreach ($v in $vals) {
    $den = 10000
    $bytes += [BitConverter]::GetBytes([uint32][Math]::Round($v * $den))
    $bytes += [BitConverter]::GetBytes([uint32]$den)
  }
  @{ Tag = $tag; Type = 5; Count = $vals.Count; Bytes = [byte[]]$bytes }
}

function New-ExifBlock {
  param([datetime]$Taken, [int]$Orientation = 1, [double[]]$Gps)
  $exif = @(
    (New-Ascii 0x9003 $Taken.ToString('yyyy:MM:dd HH:mm:ss')),
    (New-Rational 0x829D @(2.8)),
    (New-Rational 0x829A @(1 / 250)),
    (New-Short 0x8827 200),
    (New-Rational 0x920A @(4.2)),
    (New-Short 0xA405 26),
    (New-Short 0x9209 16),
    (New-Ascii 0xA434 'Sample Lens 26mm f/2.8')
  )
  $ifd0 = @(
    (New-Ascii 0x010F 'SampleCam'),
    (New-Ascii 0x0110 'SampleCam Model X'),
    (New-Short 0x0112 $Orientation),
    (New-Ascii 0x0131 'New-SamplePhotos.ps1'),
    (New-Long 0x8769 0)
  )
  if ($Gps) { $ifd0 += (New-Long 0x8825 0) }
  # Size of IFD0 does not depend on the pointer values, so build once to measure.
  $ifd0Len = (ConvertTo-Ifd $ifd0 8).Length
  $exifStart = 8 + $ifd0Len
  $exifBytes = ConvertTo-Ifd $exif $exifStart
  $gpsBytes = @()
  if ($Gps) {
    $gpsStart = $exifStart + $exifBytes.Length
    $dms = { param($d) $a = [Math]::Abs($d); $deg = [Math]::Floor($a); $min = [Math]::Floor(($a - $deg) * 60); $sec = (($a - $deg) * 60 - $min) * 60; @($deg, $min, $sec) }
    $gpsIfd = @(
      (New-Ascii 1 $(if ($Gps[0] -ge 0) { 'N' } else { 'S' })),
      (New-Rational 2 (& $dms $Gps[0])),
      (New-Ascii 3 $(if ($Gps[1] -ge 0) { 'E' } else { 'W' })),
      (New-Rational 4 (& $dms $Gps[1]))
    )
    $gpsBytes = ConvertTo-Ifd $gpsIfd $gpsStart
    $ifd0 = $ifd0 | Where-Object { $_.Tag -ne 0x8825 }
    $ifd0 += (New-Long 0x8825 $gpsStart)
  }
  $ifd0 = @($ifd0 | Where-Object { $_.Tag -ne 0x8769 }) + (New-Long 0x8769 $exifStart)
  $tiff = [byte[]](@(0x49, 0x49, 0x2A, 0x00, 0x08, 0x00, 0x00, 0x00) + (ConvertTo-Ifd $ifd0 8) + $exifBytes + $gpsBytes)
  $payload = [byte[]]([Text.Encoding]::ASCII.GetBytes("Exif") + @(0, 0) + $tiff)
  $len = $payload.Length + 2
  return [byte[]](@(0xFF, 0xE1, [byte]($len -shr 8), [byte]($len -band 0xFF)) + $payload)
}

function Add-Exif([string]$path, [byte[]]$app1) {
  $b = [IO.File]::ReadAllBytes($path)
  # Insert after SOI + APP0 (JFIF) when present.
  $at = 2
  if ($b[2] -eq 0xFF -and $b[3] -eq 0xE0) { $at = 4 + ($b[4] * 256 + $b[5]) }
  $out = New-Object byte[] ($b.Length + $app1.Length)
  [Array]::Copy($b, 0, $out, 0, $at)
  [Array]::Copy($app1, 0, $out, $at, $app1.Length)
  [Array]::Copy($b, $at, $out, $at + $app1.Length, $b.Length - $at)
  [IO.File]::WriteAllBytes($path, $out)
}

# ---- Drawing --------------------------------------------------------------------

$jpeg = [Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
$ep = New-Object Drawing.Imaging.EncoderParameters 1
$ep.Param[0] = New-Object Drawing.Imaging.EncoderParameter([Drawing.Imaging.Encoder]::Quality, [long]85)
$script:n = 0

function New-Photo {
  param(
    [string]$Path, [int]$W = 1600, [int]$H = 1200, [string]$Label,
    [datetime]$Taken, [int]$Orientation = 1, [double[]]$Gps, [switch]$Png
  )
  $script:n++
  $hue = ($script:n * 47) % 360
  $c1 = [Drawing.Color]::FromArgb(255, [int](128 + 127 * [Math]::Sin($hue * 0.0174)), [int](128 + 127 * [Math]::Sin(($hue + 120) * 0.0174)), [int](128 + 127 * [Math]::Sin(($hue + 240) * 0.0174)))
  $c2 = [Drawing.Color]::FromArgb(255, [int]($c1.R / 3), [int]($c1.G / 3), [int]($c1.B / 3))
  # For orientation 6 draw upright portrait art, then store it rotated.
  $dw = $W; $dh = $H
  if ($Orientation -eq 6) { $dw = $H; $dh = $W }
  $fmt = if ($Png) { [Drawing.Imaging.PixelFormat]::Format32bppArgb } else { [Drawing.Imaging.PixelFormat]::Format24bppRgb }
  $bmp = New-Object Drawing.Bitmap($dw, $dh, $fmt)
  $g = [Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = 'AntiAlias'
  $g.TextRenderingHint = 'AntiAlias'
  if ($Png) { $g.Clear([Drawing.Color]::Transparent) }
  $rect = New-Object Drawing.Rectangle 0, 0, $dw, $dh
  $brush = New-Object Drawing.Drawing2D.LinearGradientBrush($rect, $c1, $c2, 45.0)
  if ($Png) { $g.FillEllipse($brush, $rect) } else { $g.FillRectangle($brush, $rect) }
  $white = New-Object Drawing.SolidBrush([Drawing.Color]::FromArgb(200, 255, 255, 255))
  for ($i = 0; $i -lt 6; $i++) {
    $r = [int]([Math]::Min($dw, $dh) * (0.05 + 0.03 * $i))
    $g.FillEllipse($white, [int]($dw * (0.1 + 0.15 * $i)), [int]($dh * 0.7 - $i * 10), $r, $r)
  }
  $fontSize = [Math]::Max(10, [Math]::Min($dw, $dh) / 9)
  $font = New-Object Drawing.Font('Segoe UI', [float]$fontSize, [Drawing.FontStyle]::Bold, [Drawing.GraphicsUnit]::Pixel)
  $small = New-Object Drawing.Font('Segoe UI', [float]($fontSize / 2.6), [Drawing.FontStyle]::Regular, [Drawing.GraphicsUnit]::Pixel)
  $sf = New-Object Drawing.StringFormat
  $sf.Alignment = 'Center'; $sf.LineAlignment = 'Center'
  $g.DrawString($Label, $font, [Drawing.Brushes]::White, (New-Object Drawing.RectangleF 0, 0, $dw, ($dh * 0.8)), $sf)
  $g.DrawString("$dw x $dh  #$($script:n)", $small, [Drawing.Brushes]::White, (New-Object Drawing.RectangleF 0, ($dh * 0.25), $dw, ($dh * 0.8)), $sf)
  $g.Dispose()
  if ($Orientation -eq 6) { $bmp.RotateFlip([Drawing.RotateFlipType]::Rotate270FlipNone) }
  New-Item -ItemType Directory -Force -Path (Split-Path $Path) | Out-Null
  if ($Png) {
    $bmp.Save($Path, [Drawing.Imaging.ImageFormat]::Png)
  } else {
    $bmp.Save($Path, $jpeg, $ep)
    if ($Taken) { Add-Exif $Path (New-ExifBlock -Taken $Taken -Orientation $Orientation -Gps $Gps) }
  }
  $bmp.Dispose()
  # File dates follow the photo date so "Newest" sort works without thumbnails too.
  if ($Taken) { (Get-Item -LiteralPath $Path).LastWriteTime = $Taken }
}

$base = Get-Date '2026-11-20 14:30'
$rand = New-Object Random 42

Write-Host 'Top folder...'
for ($i = 1; $i -le 8; $i++) {
  New-Photo (Join-Path $Out ("IMG_{0:0000}.jpg" -f $i)) -Label "Photo $i" -Taken $base.AddDays(-$i * 23)
}
New-Photo (Join-Path $Out 'Portrait rotated by EXIF.jpg') -W 1600 -H 1200 -Orientation 6 -Label 'UPRIGHT?' -Taken $base.AddDays(-3)
New-Photo (Join-Path $Out 'Beach day #1.jpg') -Label '# in name' -Taken $base.AddDays(-40) -Gps @(43.0896, -79.0849)
New-Photo (Join-Path $Out '50% off + sale.jpg') -Label '% and +' -Taken $base.AddDays(-60)
New-Photo (Join-Path $Out ("Caf{0} {1}.jpg" -f [char]0xE9, [char]0xF1)) -Label 'Unicode' -Taken $base.AddDays(-75)
New-Photo (Join-Path $Out 'tiny.jpg') -W 160 -H 120 -Label 'tiny' -Taken $base.AddDays(-80)
New-Photo (Join-Path $Out 'panorama.jpg') -W 4800 -H 900 -Label 'Panorama' -Taken $base.AddDays(-90)
New-Photo (Join-Path $Out 'transparent.png') -W 900 -H 900 -Label 'PNG' -Png
[IO.File]::WriteAllBytes((Join-Path $Out 'not-really.heic'), [byte[]](1..64))
'ignore me' | Set-Content (Join-Path $Out 'notes.txt')

Write-Host 'Albums...'
for ($i = 1; $i -le 30; $i++) { New-Photo (Join-Path $Out "2024 Summer Trip\Beach\Beach $i.jpg") -Label "Beach $i" -Taken (Get-Date '2024-07-01').AddHours($i * 7) }
for ($i = 1; $i -le 5; $i++) { New-Photo (Join-Path $Out "2024 Summer Trip\Hiking\Trail $i.jpg") -W 1200 -H 1600 -Label "Trail $i" -Taken (Get-Date '2024-07-12').AddHours($i) }
for ($i = 1; $i -le 12; $i++) { New-Photo (Join-Path $Out "Family\Family $i.jpg") -Label "Family $i" -Taken (Get-Date '2025-12-25').AddMinutes($i * 13) }
for ($i = 1; $i -le 6; $i++) { New-Photo (Join-Path $Out "Pets\Pet $i.jpg") -W 1200 -H 1200 -Label "Pet $i" -Taken (Get-Date '2026-03-01').AddDays($i) }
New-Photo (Join-Path $Out 'Nested Only\Level 2\Level 3\Deep.jpg') -Label 'Deep' -Taken (Get-Date '2023-05-05')
New-Item -ItemType Directory -Force -Path (Join-Path $Out 'Empty Album') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $Out '.hidden-folder') | Out-Null

Write-Host "Lots ($Lots small photos)..."
for ($i = 1; $i -le $Lots; $i++) {
  New-Photo (Join-Path $Out ("Lots\Lot {0}.jpg" -f $i)) -W 640 -H 480 -Label "$i" -Taken (Get-Date '2025-01-01').AddHours($i * 17 + $rand.Next(0, 10))
}

$ffmpeg = Get-Command ffmpeg -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source
if ($ffmpeg) {
  Write-Host 'Videos...'
  $vdir = Join-Path $Out 'Videos'
  New-Item -ItemType Directory -Force -Path $vdir | Out-Null
  & $ffmpeg -nostdin -loglevel error -f lavfi -i 'testsrc=size=1280x720:rate=30' -f lavfi -i 'sine=frequency=440' -t 6 -c:v libx264 -pix_fmt yuv420p -c:a aac -shortest -y (Join-Path $vdir 'Test clip.mp4')
  & $ffmpeg -nostdin -loglevel error -f lavfi -i 'smptebars=size=720x1280:rate=30' -t 4 -c:v libx264 -pix_fmt yuv420p -y (Join-Path $vdir 'Vertical clip.mp4')
  New-Photo (Join-Path $vdir 'Still.jpg') -Label 'Still' -Taken (Get-Date '2026-06-01')
} else {
  Write-Host 'ffmpeg not found: skipping sample videos.'
}

$count = (Get-ChildItem -LiteralPath $Out -Recurse -File).Count
Write-Host "Made $count files in $Out"

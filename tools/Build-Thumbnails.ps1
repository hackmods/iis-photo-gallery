<#
.SYNOPSIS
  Makes small preview images for the gallery so the grid loads fast on phones.

.DESCRIPTION
  Walks the photo folder, writes a JPEG thumbnail for every photo into the
  thumbs folder (same sub-folder layout), and writes thumbs\manifest.json with
  each photo's size, dimensions and date taken (from EXIF).

  Safe to run again and again: only new or changed photos are processed, and
  thumbnails of deleted photos are removed. The gallery works without
  thumbnails; it just loads full-size photos in the grid.

  Videos get a thumbnail too when ffmpeg is on the PATH.

.PARAMETER PhotoFolder
  Folder with your photos. Default: the "photos" folder next to index.html.
  Use the same folder your IIS "photos" virtual directory points at.

.PARAMETER ThumbFolder
  Where thumbnails go. Default: the "thumbs" folder next to index.html.

.PARAMETER Size
  Short side of each thumbnail in pixels. Default 400 (sharp on phones).

.PARAMETER Quality
  JPEG quality 1-100. Default 80.

.PARAMETER Threads
  How many photos to process at once. Default: number of CPU cores.

.PARAMETER Force
  Rebuild every thumbnail, not just new or changed ones.

.EXAMPLE
  .\tools\Build-Thumbnails.ps1

.EXAMPLE
  .\tools\Build-Thumbnails.ps1 -PhotoFolder D:\Pictures -Threads 2
#>
[CmdletBinding()]
param(
  [string]$PhotoFolder,
  [string]$ThumbFolder,
  [ValidateRange(64, 2000)][int]$Size = 400,
  [ValidateRange(1, 100)][int]$Quality = 80,
  [ValidateRange(1, 64)][int]$Threads = [Environment]::ProcessorCount,
  [switch]$Force
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2

$siteRoot = Split-Path -Parent $PSScriptRoot
if (-not $PhotoFolder) { $PhotoFolder = Join-Path $siteRoot 'photos' }
if (-not $ThumbFolder) { $ThumbFolder = Join-Path $siteRoot 'thumbs' }
if (-not (Test-Path -LiteralPath $PhotoFolder -PathType Container)) {
  throw "Photo folder not found: $PhotoFolder"
}
$PhotoFolder = (Resolve-Path -LiteralPath $PhotoFolder).ProviderPath.TrimEnd('\')
New-Item -ItemType Directory -Force -Path $ThumbFolder | Out-Null
$ThumbFolder = (Resolve-Path -LiteralPath $ThumbFolder).ProviderPath.TrimEnd('\')
if ($ThumbFolder.StartsWith($PhotoFolder + '\', [StringComparison]::OrdinalIgnoreCase)) {
  Write-Warning "The thumbs folder is inside the photo folder. Keep 'thumbs' in hiddenFolders in config.js so it does not show up as an album."
}

# Same lists as config.js (types System.Drawing can read / ffmpeg can read).
$imageExt = @('.jpg', '.jpeg', '.jfif', '.png', '.gif', '.bmp', '.tif', '.tiff')
$videoExt = @('.mp4', '.m4v', '.webm', '.mov', '.ogv')
$skipDirs = @('@eaDir', '$RECYCLE.BIN', 'System Volume Information', '.thumbnails')
$ffmpeg = Get-Command ffmpeg -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source

$manifestPath = Join-Path $ThumbFolder 'manifest.json'
$old = @{}
if ((Test-Path -LiteralPath $manifestPath) -and -not $Force) {
  try {
    $json = [IO.File]::ReadAllText($manifestPath) | ConvertFrom-Json
    foreach ($p in $json.photos.PSObject.Properties) {
      # Rebuild each entry with plain types (PowerShell 7 turns date strings into dates).
      $o = $p.Value
      $e = [ordered]@{ s = [long]$o.s; m = [long]$o.m }
      foreach ($k in "w", "h") { if ($o.PSObject.Properties[$k]) { $e[$k] = [int]$o.$k } }
      $e.th = [string]$o.th
      $e.v = [string]$o.v
      if ($o.PSObject.Properties["t"] -and $o.t) {
        $e.t = if ($o.t -is [datetime]) { $o.t.ToString("yyyy-MM-ddTHH:mm:ss") } else { [string]$o.t }
      }
      $old[$p.Name] = $e
    }
  } catch {
    Write-Warning "Could not read the old manifest, rebuilding everything: $_"
  }
}

# ---- Find files -----------------------------------------------------------

Write-Host "Scanning $PhotoFolder ..."
$files = New-Object System.Collections.Generic.List[object]
$stack = New-Object System.Collections.Generic.Stack[string]
$stack.Push($PhotoFolder)
while ($stack.Count) {
  $dir = $stack.Pop()
  try {
    $entries = [IO.Directory]::EnumerateFileSystemEntries($dir)
    foreach ($e in $entries) {
      $name = [IO.Path]::GetFileName($e)
      $attr = [IO.File]::GetAttributes($e)
      if ($attr -band [IO.FileAttributes]::Hidden) { continue }
      if ($attr -band [IO.FileAttributes]::Directory) {
        if ($name.StartsWith('.') -or $skipDirs -contains $name) { continue }
        if ($e.TrimEnd('\') -ieq $ThumbFolder) { continue }
        $stack.Push($e)
        continue
      }
      $ext = [IO.Path]::GetExtension($name).ToLowerInvariant()
      $kind = $null
      if ($imageExt -contains $ext) { $kind = 'image' }
      elseif ($ffmpeg -and $videoExt -contains $ext) { $kind = 'video' }
      if (-not $kind) { continue }
      $info = New-Object IO.FileInfo $e
      $rel = $e.Substring($PhotoFolder.Length + 1).Replace('\', '/')
      $files.Add([pscustomobject]@{
          Path  = $e
          Rel   = $rel
          Kind  = $kind
          Size  = $info.Length
          MTime = [long]($info.LastWriteTimeUtc - [datetime]'1970-01-01').TotalMilliseconds
        })
    }
  } catch {
    Write-Warning "Skipping $dir : $($_.Exception.Message)"
  }
}
Write-Host ("Found {0} photo(s){1}." -f $files.Count, $(if ($ffmpeg) { ' and videos' } else { ' (videos skipped: ffmpeg not on PATH)' }))

# ---- Decide what needs work -----------------------------------------------

$entries = [ordered]@{}
$todo = New-Object System.Collections.Generic.List[object]
foreach ($f in $files) {
  $thumbRel = $f.Rel + '.jpg'
  $thumbPath = Join-Path $ThumbFolder ($thumbRel.Replace('/', '\'))
  $prev = $old[$f.Rel]
  if ($prev -and $prev.s -eq $f.Size -and $prev.m -eq $f.MTime -and (Test-Path -LiteralPath $thumbPath)) {
    $entries[$f.Rel] = $prev
  } else {
    $f | Add-Member -NotePropertyName ThumbPath -NotePropertyValue $thumbPath
    $f | Add-Member -NotePropertyName ThumbRel -NotePropertyValue $thumbRel
    $todo.Add($f)
  }
}
Write-Host ("{0} up to date, {1} to build." -f $entries.Count, $todo.Count)

# ---- Worker (runs in parallel runspaces) ----------------------------------

$worker = {
  param($f, $Size, $Quality, $ffmpeg)
  $ErrorActionPreference = 'Stop'
  Add-Type -AssemblyName System.Drawing
  $result = @{ rel = $f.Rel; ok = $false; err = $null; entry = $null }
  $src = $null; $img = $null; $thumb = $null; $g = $null; $tmpFrame = $null
  try {
    [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($f.ThumbPath)) | Out-Null
    $taken = $null
    $orientation = 1
    if ($f.Kind -eq 'video') {
      $tmpFrame = [IO.Path]::Combine([IO.Path]::GetTempPath(), [Guid]::NewGuid().ToString() + '.png')
      $null = & $ffmpeg -nostdin -loglevel error -ss 1 -i $f.Path -frames:v 1 -y $tmpFrame 2>&1
      if (-not (Test-Path -LiteralPath $tmpFrame)) {
        $null = & $ffmpeg -nostdin -loglevel error -i $f.Path -frames:v 1 -y $tmpFrame 2>&1
      }
      if (-not (Test-Path -LiteralPath $tmpFrame)) { throw 'ffmpeg could not read a frame' }
      $src = [IO.File]::OpenRead($tmpFrame)
    } else {
      $src = New-Object IO.FileStream($f.Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)
    }
    $img = [Drawing.Image]::FromStream($src, $false, $false)

    if ($img.PropertyIdList -contains 0x0112) {
      $orientation = [BitConverter]::ToUInt16($img.GetPropertyItem(0x0112).Value, 0)
    }
    foreach ($tag in 0x9003, 0x9004, 0x0132) {
      if ($img.PropertyIdList -contains $tag) {
        $raw = [Text.Encoding]::ASCII.GetString($img.GetPropertyItem($tag).Value).Trim([char]0, ' ')
        $dt = [datetime]::MinValue
        if ([datetime]::TryParseExact($raw, 'yyyy:MM:dd HH:mm:ss', [Globalization.CultureInfo]::InvariantCulture, 'None', [ref]$dt) -and $dt.Year -gt 1900) {
          $taken = $dt.ToString('yyyy-MM-ddTHH:mm:ss')
          break
        }
      }
    }

    $w = $img.Width; $h = $img.Height
    $rotated = $orientation -ge 5 -and $orientation -le 8
    $ow = $w; $oh = $h
    if ($rotated) { $ow = $h; $oh = $w }

    # Short side = $Size, long side at most 3x that (panoramas), never upscale.
    $scale = [Math]::Min(1.0, $Size / [Math]::Min($w, $h))
    $scale = [Math]::Min($scale, ($Size * 3) / [Math]::Max($w, $h))
    $tw = [Math]::Max(1, [int][Math]::Round($w * $scale))
    $th = [Math]::Max(1, [int][Math]::Round($h * $scale))

    $thumb = New-Object Drawing.Bitmap($tw, $th, [Drawing.Imaging.PixelFormat]::Format24bppRgb)
    $g = [Drawing.Graphics]::FromImage($thumb)
    $g.Clear([Drawing.Color]::White) # transparent PNG/GIF areas become white
    $g.InterpolationMode = [Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.SmoothingMode = [Drawing.Drawing2D.SmoothingMode]::HighQuality
    $g.PixelOffsetMode = [Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $g.CompositingQuality = [Drawing.Drawing2D.CompositingQuality]::HighQuality
    $attrs = New-Object Drawing.Imaging.ImageAttributes
    $attrs.SetWrapMode([Drawing.Drawing2D.WrapMode]::TileFlipXY) # no dark edge
    $g.DrawImage($img, (New-Object Drawing.Rectangle 0, 0, $tw, $th), 0, 0, $w, $h, [Drawing.GraphicsUnit]::Pixel, $attrs)
    $attrs.Dispose()

    switch ($orientation) {
      2 { $thumb.RotateFlip([Drawing.RotateFlipType]::RotateNoneFlipX) }
      3 { $thumb.RotateFlip([Drawing.RotateFlipType]::Rotate180FlipNone) }
      4 { $thumb.RotateFlip([Drawing.RotateFlipType]::Rotate180FlipX) }
      5 { $thumb.RotateFlip([Drawing.RotateFlipType]::Rotate90FlipX) }
      6 { $thumb.RotateFlip([Drawing.RotateFlipType]::Rotate90FlipNone) }
      7 { $thumb.RotateFlip([Drawing.RotateFlipType]::Rotate270FlipX) }
      8 { $thumb.RotateFlip([Drawing.RotateFlipType]::Rotate270FlipNone) }
    }

    $codec = [Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
    $ep = New-Object Drawing.Imaging.EncoderParameters 1
    $ep.Param[0] = New-Object Drawing.Imaging.EncoderParameter([Drawing.Imaging.Encoder]::Quality, [long]$Quality)
    $tmp = $f.ThumbPath + '.tmp'
    $thumb.Save($tmp, $codec, $ep)
    $ep.Dispose()
    Move-Item -LiteralPath $tmp -Destination $f.ThumbPath -Force

    # Short version tag so browsers fetch a new thumbnail when the photo changes.
    $md5 = [Security.Cryptography.MD5]::Create()
    $hash = $md5.ComputeHash([Text.Encoding]::UTF8.GetBytes("$($f.Size)|$($f.MTime)"))
    $md5.Dispose()
    $v = -join ($hash[0..3] | ForEach-Object { $_.ToString('x2') })

    $entry = [ordered]@{ s = $f.Size; m = $f.MTime; w = $ow; h = $oh; th = $f.ThumbRel; v = $v }
    if ($taken) { $entry.t = $taken }
    if ($f.Kind -eq 'video') { $entry.remove('w'); $entry.remove('h') }
    $result.entry = $entry
    $result.ok = $true
  } catch {
    $result.err = $_.Exception.Message
  } finally {
    if ($g) { $g.Dispose() }
    if ($thumb) { $thumb.Dispose() }
    if ($img) { $img.Dispose() }
    if ($src) { $src.Dispose() }
    if ($tmpFrame -and (Test-Path -LiteralPath $tmpFrame)) { Remove-Item -LiteralPath $tmpFrame -Force }
  }
  $result
}

# ---- Run ------------------------------------------------------------------

$failed = 0
if ($todo.Count) {
  $pool = [RunspaceFactory]::CreateRunspacePool(1, [Math]::Max(1, $Threads))
  $pool.Open()
  # Keep a small window of queued jobs so huge libraries do not use lots of memory.
  $window = New-Object System.Collections.Generic.Queue[object]
  $next = 0
  $done = 0
  $total = $todo.Count
  $sw = [Diagnostics.Stopwatch]::StartNew()
  while ($done -lt $total) {
    while ($next -lt $total -and $window.Count -lt ($Threads * 3)) {
      $f = $todo[$next++]
      $ps = [PowerShell]::Create()
      $ps.RunspacePool = $pool
      [void]$ps.AddScript($worker).AddArgument($f).AddArgument($Size).AddArgument($Quality).AddArgument($ffmpeg)
      $window.Enqueue([pscustomobject]@{ PS = $ps; Handle = $ps.BeginInvoke(); File = $f })
    }
    $j = $window.Dequeue()
    $out = $j.PS.EndInvoke($j.Handle)
    $j.PS.Dispose()
    $done++
    $r = $out | Select-Object -Last 1
    if ($r -and $r.ok) {
      $entries[$r.rel] = $r.entry
    } else {
      $failed++
      $msg = if ($r) { $r.err } else { 'no result' }
      Write-Warning "Skipped $($j.File.Rel): $msg"
    }
    if ($done % 25 -eq 0 -or $done -eq $total) {
      $rate = $done / [Math]::Max(0.001, $sw.Elapsed.TotalSeconds)
      Write-Progress -Activity 'Building thumbnails' -Status ("{0} / {1}  ({2:N1} per second)" -f $done, $total, $rate) -PercentComplete ($done * 100 / $total)
    }
  }
  Write-Progress -Activity 'Building thumbnails' -Completed
  $pool.Close()
  $pool.Dispose()
}

# ---- Remove thumbnails of photos that are gone ----------------------------

$keep = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
foreach ($k in $entries.Keys) { [void]$keep.Add((Join-Path $ThumbFolder ($entries[$k].th.Replace('/', '\')))) }
$removed = 0
Get-ChildItem -LiteralPath $ThumbFolder -Recurse -File -Filter '*.jpg' | ForEach-Object {
  if (-not $keep.Contains($_.FullName)) {
    Remove-Item -LiteralPath $_.FullName -Force
    $removed++
  }
}
Get-ChildItem -LiteralPath $ThumbFolder -Recurse -File -Filter '*.jpg.tmp' | Remove-Item -Force
# Drop empty folders left behind (deepest first).
Get-ChildItem -LiteralPath $ThumbFolder -Recurse -Directory | Sort-Object { $_.FullName.Length } -Descending | ForEach-Object {
  if (-not (Get-ChildItem -LiteralPath $_.FullName -Force | Select-Object -First 1)) { Remove-Item -LiteralPath $_.FullName -Force }
}

# ---- Write the manifest ---------------------------------------------------

$sorted = [ordered]@{}
foreach ($k in ($entries.Keys | Sort-Object)) { $sorted[$k] = $entries[$k] }
$manifest = [ordered]@{
  version   = 1
  generated = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
  size      = $Size
  photos    = $sorted
}
$json = $manifest | ConvertTo-Json -Depth 5 -Compress
$tmpManifest = $manifestPath + '.tmp'
[IO.File]::WriteAllText($tmpManifest, $json, (New-Object Text.UTF8Encoding $false))
Move-Item -LiteralPath $tmpManifest -Destination $manifestPath -Force

Write-Host ("Done: {0} thumbnail(s) in {1}. Built {2}, removed {3}, failed {4}." -f $entries.Count, $ThumbFolder, ($todo.Count - $failed), $removed, $failed)
if ($failed) { exit 2 }

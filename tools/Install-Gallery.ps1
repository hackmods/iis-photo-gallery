<#
.SYNOPSIS
  Sets up the photo gallery in IIS in one go.

.DESCRIPTION
  Run from an elevated (Run as administrator) PowerShell. It:
    1. Turns on the IIS features the gallery needs (Static Content, Default
       Document, Directory Browsing, Request Filtering, Static Compression).
    2. Copies the gallery files to -SitePath (your config.js is kept).
    3. Creates an app pool and either a new site on -Port, or an application
       at -AppPath under an existing site.
    4. Adds a "photos" virtual directory pointing at -PhotoFolder.
    5. Gives IIS read access to both folders.
    6. Optionally opens the firewall port, builds thumbnails, and schedules
       thumbnail updates.

  Use -WhatIf to see every step without changing anything.
  Run it again any time: it updates what already exists.

.EXAMPLE
  .\tools\Install-Gallery.ps1 -PhotoFolder D:\Pictures -Port 8080 -OpenFirewall -BuildThumbnails -ThumbnailSchedule Daily

.EXAMPLE
  .\tools\Install-Gallery.ps1 -PhotoFolder D:\Pictures -AppPath /photos-gallery

.EXAMPLE
  .\tools\Install-Gallery.ps1 -Uninstall
#>
[CmdletBinding(SupportsShouldProcess = $true, DefaultParameterSetName = 'Site')]
param(
  [Parameter(Mandatory = $true, ParameterSetName = 'Site')]
  [Parameter(Mandatory = $true, ParameterSetName = 'App')]
  [string]$PhotoFolder,

  # Name for the IIS site (or app) and its app pool.
  [string]$SiteName = 'PhotoGallery',

  # Where the gallery files are copied to and served from.
  [string]$SitePath = (Join-Path $env:SystemDrive 'inetpub\photo-gallery'),

  # New site mode: the port to listen on.
  [Parameter(ParameterSetName = 'Site')]
  [ValidateRange(1, 65535)][int]$Port = 8080,

  # Optional host name for the new site's binding (e.g. photos.home.lan).
  [Parameter(ParameterSetName = 'Site')]
  [string]$HostName = '',

  # App mode: add the gallery under an existing site at this path instead.
  [Parameter(Mandatory = $true, ParameterSetName = 'App')]
  [ValidatePattern('^/[^/]+')][string]$AppPath,

  [Parameter(ParameterSetName = 'App')]
  [string]$ParentSite = 'Default Web Site',

  # Title shown in the gallery (only used when creating config.js the first time).
  [string]$Title = 'Photos',

  # Allow other devices on a Private/Domain network (phones on Wi-Fi) to connect.
  [switch]$OpenFirewall,

  # Build thumbnails right after setup.
  [switch]$BuildThumbnails,

  # Keep thumbnails up to date with a scheduled task.
  [ValidateSet('None', 'Hourly', 'Daily')][string]$ThumbnailSchedule = 'None',

  # Do not try to turn on Windows features (if you manage IIS some other way).
  [switch]$SkipFeatures,

  # Remove the site/app, app pool, scheduled task and firewall rule. Files are kept.
  [Parameter(Mandatory = $true, ParameterSetName = 'Remove')]
  [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2

$source = Split-Path -Parent $PSScriptRoot
$appcmd = Join-Path $env:windir 'System32\inetsrv\appcmd.exe'
$taskName = "$SiteName thumbnails"
$ruleName = "$SiteName (HTTP)"

function Write-Step([string]$text) { Write-Host "==> $text" -ForegroundColor Cyan }

function Invoke-AppCmd {
  param([Parameter(ValueFromRemainingArguments = $true)][string[]]$Arguments)
  $out = & $appcmd @Arguments 2>&1
  if ($LASTEXITCODE -ne 0) { throw "appcmd $($Arguments -join ' ') failed: $out" }
  $out
}

function Test-AppCmd {
  param([Parameter(ValueFromRemainingArguments = $true)][string[]]$Arguments)
  $out = & $appcmd @Arguments 2>&1
  return ($LASTEXITCODE -eq 0 -and $out)
}

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin -and -not $WhatIfPreference) {
  throw 'Run this from an elevated PowerShell (right-click PowerShell > Run as administrator), or add -WhatIf to preview.'
}

# ---- Uninstall --------------------------------------------------------------

if ($Uninstall) {
  if (-not (Test-Path $appcmd)) { throw 'IIS is not installed.' }
  if (Test-AppCmd list site "/name:$SiteName") {
    if ($PSCmdlet.ShouldProcess("site $SiteName", 'Delete')) { Invoke-AppCmd delete site $SiteName | Out-Null }
  }
  foreach ($app in @(& $appcmd list app /text:app.name 2>$null)) {
    $pool = & $appcmd list app $app /text:applicationPool 2>$null
    if ($pool -eq $SiteName -and $PSCmdlet.ShouldProcess("app $app", 'Delete')) { Invoke-AppCmd delete app $app | Out-Null }
  }
  if (Test-AppCmd list apppool "/name:$SiteName") {
    if ($PSCmdlet.ShouldProcess("app pool $SiteName", 'Delete')) { Invoke-AppCmd delete apppool $SiteName | Out-Null }
  }
  if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) {
    if ($PSCmdlet.ShouldProcess("scheduled task $taskName", 'Delete')) { Unregister-ScheduledTask -TaskName $taskName -Confirm:$false }
  }
  if (Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue) {
    if ($PSCmdlet.ShouldProcess("firewall rule $ruleName", 'Delete')) { Remove-NetFirewallRule -DisplayName $ruleName }
  }
  if ($WhatIfPreference) { Write-Host 'Preview only (-WhatIf): nothing was removed.' -ForegroundColor Yellow }
  else { Write-Host "Removed. Gallery files in $SitePath and your photos were not touched." -ForegroundColor Green }
  return
}

if (-not (Test-Path -LiteralPath $PhotoFolder -PathType Container)) { throw "Photo folder not found: $PhotoFolder" }
$PhotoFolder = (Resolve-Path -LiteralPath $PhotoFolder).ProviderPath.TrimEnd('\')
if ($PhotoFolder -match '^\\\\') {
  Write-Warning 'The photo folder is a network share. IIS will need an account that can read it: in IIS Manager open the "photos" virtual directory > Basic Settings > Connect as.'
}

# ---- 1. IIS features --------------------------------------------------------

if (-not $SkipFeatures) {
  Write-Step 'Checking IIS features'
  if (-not $isAdmin) {
    Write-Host '    Skipped: reading Windows features needs admin rights (this is a -WhatIf preview).'
  } else {
    $serverOs = [bool](Get-Command Install-WindowsFeature -ErrorAction SilentlyContinue)
    # Reading features is not a change: do not let -WhatIf turn it into noise.
    $wi = $WhatIfPreference
    $WhatIfPreference = $false
    try {
      if ($serverOs) {
        $names = 'Web-Server', 'Web-Static-Content', 'Web-Default-Doc', 'Web-Dir-Browsing', 'Web-Http-Errors', 'Web-Filtering', 'Web-Stat-Compression', 'Web-Mgmt-Console'
        $missing = @(Get-WindowsFeature -Name $names | Where-Object { -not $_.Installed } | ForEach-Object Name)
      } else {
        $names = 'IIS-WebServerRole', 'IIS-WebServer', 'IIS-CommonHttpFeatures', 'IIS-StaticContent', 'IIS-DefaultDocument', 'IIS-DirectoryBrowsing', 'IIS-HttpErrors', 'IIS-Security', 'IIS-RequestFiltering', 'IIS-Performance', 'IIS-HttpCompressionStatic', 'IIS-WebServerManagementTools', 'IIS-ManagementConsole'
        $missing = @($names | Where-Object { (Get-WindowsOptionalFeature -Online -FeatureName $_).State -ne 'Enabled' })
      }
    } finally {
      $WhatIfPreference = $wi
    }
    if (-not $missing.Count) {
      Write-Host '    All needed features are on.'
    } elseif ($PSCmdlet.ShouldProcess(($missing -join ', '), 'Turn on Windows features')) {
      if ($serverOs) { Install-WindowsFeature -Name $missing -IncludeManagementTools | Out-Null }
      else { Enable-WindowsOptionalFeature -Online -FeatureName $missing -All -NoRestart | Out-Null }
    }
  }
}
if (-not (Test-Path $appcmd) -and -not $WhatIfPreference) { throw "IIS is not installed ($appcmd is missing)." }

# ---- 2. Copy the gallery files ----------------------------------------------

Write-Step "Copying gallery files to $SitePath"
$sameFolder = (Test-Path -LiteralPath $SitePath) -and ((Resolve-Path -LiteralPath $SitePath).ProviderPath.TrimEnd('\') -ieq $source.TrimEnd('\'))
if (-not $sameFolder -and $PSCmdlet.ShouldProcess($SitePath, 'Copy gallery files')) {
  New-Item -ItemType Directory -Force -Path $SitePath, (Join-Path $SitePath 'thumbs'), (Join-Path $SitePath 'photos'), (Join-Path $SitePath 'tools') | Out-Null
  foreach ($f in 'index.html', 'web.config', 'manifest.webmanifest') {
    Copy-Item -LiteralPath (Join-Path $source $f) -Destination $SitePath -Force
  }
  Copy-Item -Path (Join-Path $source 'assets') -Destination $SitePath -Recurse -Force
  Copy-Item -Path (Join-Path $source 'tools\*.ps1') -Destination (Join-Path $SitePath 'tools') -Force
  Copy-Item -LiteralPath (Join-Path $source 'thumbs\README.txt') -Destination (Join-Path $SitePath 'thumbs') -Force
  Copy-Item -LiteralPath (Join-Path $source 'photos\README.txt') -Destination (Join-Path $SitePath 'photos') -Force
  $cfg = Join-Path $SitePath 'config.js'
  if (-not (Test-Path -LiteralPath $cfg)) {
    $text = [IO.File]::ReadAllText((Join-Path $source 'config.js'))
    $safeTitle = $Title.Replace('\', '\\').Replace("'", "\'")
    $text = $text -replace "title: 'Photos'", "title: '$safeTitle'"
    [IO.File]::WriteAllText($cfg, $text, (New-Object Text.UTF8Encoding $false))
  } else {
    Write-Host "    Kept your existing config.js"
  }
  $man = Join-Path $SitePath 'manifest.webmanifest'
  $mtext = [IO.File]::ReadAllText($man) -replace '"(short_)?name": "Photos"', ('"$1name": ' + (ConvertTo-Json $Title))
  [IO.File]::WriteAllText($man, $mtext, (New-Object Text.UTF8Encoding $false))
}

# ---- 3. App pool, site or app, photos virtual directory ---------------------

Write-Step "Setting up IIS ($($PSCmdlet.ParameterSetName) mode)"
if (-not (Test-AppCmd list apppool "/name:$SiteName")) {
  if ($PSCmdlet.ShouldProcess("app pool $SiteName", 'Create')) {
    Invoke-AppCmd add apppool "/name:$SiteName" '/managedRuntimeVersion:' '/managedPipelineMode:Integrated' | Out-Null
  }
}

if ($PSCmdlet.ParameterSetName -eq 'Site') {
  $binding = "http/*:${Port}:$HostName"
  $appName = "$SiteName/"
  if (Test-AppCmd list site "/name:$SiteName") {
    if ($PSCmdlet.ShouldProcess("site $SiteName", "Update binding to $binding and path to $SitePath")) {
      Invoke-AppCmd set site "/site.name:$SiteName" "/bindings:$binding" | Out-Null
      Invoke-AppCmd set vdir "$SiteName/" "/physicalPath:$SitePath" | Out-Null
    }
  } else {
    $taken = @(& $appcmd list site /text:bindings 2>$null) -match "[:]$Port[:]$([regex]::Escape($HostName))(,|$)"
    if ($taken) { Write-Warning "Another IIS site already uses port $Port. Pick another -Port or set -HostName." }
    if ($PSCmdlet.ShouldProcess("site $SiteName on port $Port", 'Create')) {
      Invoke-AppCmd add site "/name:$SiteName" "/physicalPath:$SitePath" "/bindings:$binding" | Out-Null
    }
  }
  if ($PSCmdlet.ShouldProcess("site $SiteName", "Use app pool $SiteName")) {
    Invoke-AppCmd set app $appName "/applicationPool:$SiteName" | Out-Null
  }
} else {
  $appName = "$ParentSite$AppPath"
  if (-not (Test-AppCmd list site "/name:$ParentSite")) {
    if ($isAdmin) { throw "IIS site '$ParentSite' was not found. Use -ParentSite." }
    Write-Host "    Could not check that site '$ParentSite' exists (needs admin rights)."
  }
  if (Test-AppCmd list app $appName) {
    if ($PSCmdlet.ShouldProcess("app $appName", "Point at $SitePath")) {
      Invoke-AppCmd set vdir "$appName/" "/physicalPath:$SitePath" | Out-Null
      Invoke-AppCmd set app $appName "/applicationPool:$SiteName" | Out-Null
    }
  } elseif ($PSCmdlet.ShouldProcess("app $appName", 'Create')) {
    Invoke-AppCmd add app "/site.name:$ParentSite" "/path:$AppPath" "/physicalPath:$SitePath" "/applicationPool:$SiteName" | Out-Null
  }
}

$vdir = "$($appName.TrimEnd('/'))/photos"
if (Test-AppCmd list vdir $vdir) {
  if ($PSCmdlet.ShouldProcess("virtual directory $vdir", "Point at $PhotoFolder")) {
    Invoke-AppCmd set vdir $vdir "/physicalPath:$PhotoFolder" | Out-Null
  }
} elseif ($PSCmdlet.ShouldProcess("virtual directory $vdir -> $PhotoFolder", 'Create')) {
  Invoke-AppCmd add vdir "/app.name:$appName" '/path:/photos' "/physicalPath:$PhotoFolder" | Out-Null
}

# ---- 4. Folder permissions --------------------------------------------------

Write-Step 'Granting IIS read access'
foreach ($folder in $SitePath, $PhotoFolder) {
  if ($folder -match '^\\\\') { continue }
  foreach ($who in "IIS AppPool\$SiteName", 'IUSR') {
    if ($PSCmdlet.ShouldProcess($folder, "Allow $who to read")) {
      $null = & icacls $folder /grant "${who}:(OI)(CI)RX" /T /C /Q 2>&1
      if ($LASTEXITCODE -ne 0) { Write-Warning "Could not give $who read access to $folder" }
    }
  }
}

# ---- 5. Firewall ------------------------------------------------------------

if ($OpenFirewall) {
  $p = if ($PSCmdlet.ParameterSetName -eq 'Site') { $Port } else { 80 }
  if (-not (Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue)) {
    if ($PSCmdlet.ShouldProcess("TCP $p on Private and Domain networks", 'Open firewall')) {
      New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Protocol TCP -LocalPort $p -Action Allow -Profile Private, Domain | Out-Null
    }
  }
}

# ---- 6. Thumbnails ----------------------------------------------------------

$thumbScript = Join-Path $SitePath 'tools\Build-Thumbnails.ps1'
$thumbArgs = "-NoProfile -ExecutionPolicy Bypass -File `"$thumbScript`" -PhotoFolder `"$PhotoFolder`" -ThumbFolder `"$(Join-Path $SitePath 'thumbs')`""
if ($BuildThumbnails -and $PSCmdlet.ShouldProcess($PhotoFolder, 'Build thumbnails now')) {
  Write-Step 'Building thumbnails (first run can take a while)'
  & $thumbScript -PhotoFolder $PhotoFolder -ThumbFolder (Join-Path $SitePath 'thumbs')
}
if ($ThumbnailSchedule -ne 'None' -and $PSCmdlet.ShouldProcess($taskName, "Schedule $ThumbnailSchedule")) {
  Write-Step "Scheduling thumbnail updates ($ThumbnailSchedule)"
  $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $thumbArgs
  $trigger = if ($ThumbnailSchedule -eq 'Hourly') {
    New-ScheduledTaskTrigger -Once -At (Get-Date).Date.AddMinutes(5) -RepetitionInterval (New-TimeSpan -Hours 1)
  } else {
    New-ScheduledTaskTrigger -Daily -At '3:00'
  }
  $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Hours 12) -MultipleInstances IgnoreNew
  Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -User 'SYSTEM' -RunLevel Highest -Force | Out-Null
}

# ---- Done -------------------------------------------------------------------

$path = if ($PSCmdlet.ParameterSetName -eq 'Site') { '/' } else { "$AppPath/" }
$portPart = if ($PSCmdlet.ParameterSetName -eq 'Site' -and $Port -ne 80) { ":$Port" } else { '' }
$hostPart = if ($HostName) { $HostName } else { 'localhost' }
$preview = [bool]$WhatIfPreference
$WhatIfPreference = $false # only reading from here on
Write-Host ''
if ($preview) { Write-Host 'Preview only (-WhatIf): nothing was changed. The gallery would be at:' -ForegroundColor Yellow }
else { Write-Host 'Gallery is ready:' -ForegroundColor Green }
Write-Host "  http://$hostPart$portPart$path"
if (-not $HostName) {
  $ips = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
    Where-Object { $_.IPAddress -notmatch '^(127\.|169\.254\.)' -and $_.PrefixOrigin -ne 'WellKnown' } |
    Select-Object -ExpandProperty IPAddress
  foreach ($ip in $ips) { Write-Host "  http://$ip$portPart$path   (from phones on the same network)" }
  if (-not $OpenFirewall -and -not (Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue)) { Write-Host '  Phones cannot connect until the port is open: run again with -OpenFirewall.' -ForegroundColor Yellow }
}
Write-Host "Settings: $(Join-Path $SitePath 'config.js')"

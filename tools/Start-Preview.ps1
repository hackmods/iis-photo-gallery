<#
.SYNOPSIS
  Runs the gallery in IIS Express for a quick look, no full IIS setup needed.

.DESCRIPTION
  Starts IIS Express with this folder as the site and -PhotoFolder mounted at
  /photos (the same layout Install-Gallery.ps1 builds in real IIS), using a
  private config file in .iisexpress\. Press Ctrl+C to stop.

  IIS Express ships with Visual Studio, or download it from Microsoft.

.PARAMETER PhotoFolder
  Folder with your photos. Default: the "photos" folder next to index.html.

.PARAMETER Port
  Port to listen on. Default 8080.

.PARAMETER Lan
  Also listen on this PC's network addresses so phones can connect. Needs a
  one-time URL reservation from an elevated prompt:
    netsh http add urlacl url=http://*:8080/ user=Everyone
  and the firewall port open.

.EXAMPLE
  .\tools\Start-Preview.ps1 -PhotoFolder D:\Pictures
#>
[CmdletBinding()]
param(
  [string]$PhotoFolder,
  [ValidateRange(1, 65535)][int]$Port = 8080,
  [switch]$Lan
)

$ErrorActionPreference = 'Stop'
$siteRoot = Split-Path -Parent $PSScriptRoot
if (-not $PhotoFolder) { $PhotoFolder = Join-Path $siteRoot 'photos' }
if (-not (Test-Path -LiteralPath $PhotoFolder -PathType Container)) { throw "Photo folder not found: $PhotoFolder" }
$PhotoFolder = (Resolve-Path -LiteralPath $PhotoFolder).ProviderPath

$exe = @(
  (Join-Path $env:ProgramFiles 'IIS Express\iisexpress.exe'),
  (Join-Path ${env:ProgramFiles(x86)} 'IIS Express\iisexpress.exe')
) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
if (-not $exe) { throw 'IIS Express is not installed. Get it from https://www.microsoft.com/download/details.aspx?id=48264 or use Install-Gallery.ps1 for full IIS.' }

$template = Join-Path (Split-Path $exe) 'config\templates\PersonalWebServer\applicationhost.config'
$work = Join-Path $siteRoot '.iisexpress'
New-Item -ItemType Directory -Force -Path $work | Out-Null
$configPath = Join-Path $work 'applicationhost.config'

[xml]$xml = Get-Content -LiteralPath $template -Raw
$sites = $xml.configuration.'system.applicationHost'.sites
foreach ($s in @($sites.site)) { if ($s) { [void]$sites.RemoveChild($s) } }

$site = $xml.CreateElement('site')
$site.SetAttribute('name', 'PhotoGallery')
$site.SetAttribute('id', '1')
$app = $xml.CreateElement('application')
$app.SetAttribute('path', '/')
$app.SetAttribute('applicationPool', 'Clr4IntegratedAppPool')
foreach ($pair in @(@('/', $siteRoot), @('/photos', $PhotoFolder))) {
  $vd = $xml.CreateElement('virtualDirectory')
  $vd.SetAttribute('path', $pair[0])
  $vd.SetAttribute('physicalPath', $pair[1])
  [void]$app.AppendChild($vd)
}
[void]$site.AppendChild($app)
$bindings = $xml.CreateElement('bindings')
$hosts = @('localhost')
if ($Lan) { $hosts = @('*') }
foreach ($h in $hosts) {
  $b = $xml.CreateElement('binding')
  $b.SetAttribute('protocol', 'http')
  $b.SetAttribute('bindingInformation', "*:${Port}:$(if ($h -eq '*') { '' } else { $h })")
  [void]$bindings.AppendChild($b)
}
[void]$site.AppendChild($bindings)
# Put the site first so <siteDefaults> etc. stay after it.
[void]$sites.PrependChild($site)

# Logs and trace files stay inside .iisexpress\ instead of Documents.
$sd = $sites.siteDefaults
if ($sd) {
  if ($sd.logFile) { $sd.logFile.SetAttribute('directory', (Join-Path $work 'logs')) }
  if ($sd.traceFailedRequestsLogging) { $sd.traceFailedRequestsLogging.SetAttribute('directory', (Join-Path $work 'trace')) }
}
$xml.Save($configPath)

Write-Host "Gallery:  http://localhost:$Port/"
Write-Host "Photos:   $PhotoFolder"
if ($Lan) {
  Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
    Where-Object { $_.IPAddress -notmatch '^(127\.|169\.254\.)' } |
    ForEach-Object { Write-Host "Phones:   http://$($_.IPAddress):$Port/" }
}
Write-Host 'Press Ctrl+C to stop.'
& $exe "/config:$configPath" '/site:PhotoGallery' '/systray:false'

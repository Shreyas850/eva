# Eva installer for Windows.
#   curl.exe -fsSL https://raw.githubusercontent.com/Shreyas850/eva/main/get.ps1 | powershell -NoProfile -ExecutionPolicy Bypass -Command -
$ErrorActionPreference = 'Stop'

$repo = 'Shreyas850/eva'
Write-Host 'Installing Eva...'

$release = Invoke-RestMethod -Uri "https://api.github.com/repos/$repo/releases/latest" -Headers @{ 'User-Agent' = 'eva-installer' }
$asset = $release.assets | Where-Object { $_.name -like '*setup.exe' -or $_.name -like '*_x64_en-US.msi' } | Select-Object -First 1
if (-not $asset) {
  Write-Error 'Could not find a Windows installer (setup.exe) in the latest release.'
  exit 1
}

$out = Join-Path $env:TEMP $asset.name
Write-Host "Downloading $($asset.browser_download_url)"
Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $out -UseBasicParsing

Write-Host 'Running installer...'
if ($asset.name -like '*.msi') {
  Start-Process msiexec.exe -ArgumentList "/i `"$out`" /passive" -Wait
} else {
  Start-Process $out -ArgumentList '/S' -Wait
}
Remove-Item $out -ErrorAction SilentlyContinue

Write-Host 'Eva installed. Launch it from the Start menu, then hold Ctrl+Shift+Space and talk.'

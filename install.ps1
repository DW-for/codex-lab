param(
  [string]$Proxy = ""
)
$ErrorActionPreference = "Stop"
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  Write-Error "Node.js (>= 22.13 recommended) is required but was not found on PATH."
  exit 1
}
$argsList = @((Join-Path $scriptDir "scripts\install.mjs"))
if ($Proxy) {
  $argsList += @("--proxy", $Proxy)
}
& $nodeCmd.Source @argsList
exit $LASTEXITCODE

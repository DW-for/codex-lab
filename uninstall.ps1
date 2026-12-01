param(
  [switch]$PurgeData
)
$ErrorActionPreference = "Stop"
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  Write-Error "Node.js was not found on PATH."
  exit 1
}
$argsList = @((Join-Path $scriptDir "scripts\uninstall.mjs"))
if ($PurgeData) { $argsList += "--purge-data" }
& $nodeCmd.Source @argsList
exit $LASTEXITCODE

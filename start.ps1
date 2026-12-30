$ErrorActionPreference = 'Stop'
& node.exe (Join-Path $PSScriptRoot 'start.mjs') @args
exit $LASTEXITCODE

@echo off
setlocal EnableExtensions DisableDelayedExpansion
pushd "%~dp0" || exit /b 1
node.exe start.mjs %*
set "result=%errorlevel%"
popd
exit /b %result%

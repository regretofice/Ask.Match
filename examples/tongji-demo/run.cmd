@echo off
setlocal
set "runtime=%USERPROFILE%\.cache\codex-runtimes\codex-primary-runtime\dependencies\node"
set "NODE_EXE=node.exe"
if exist "%runtime%\bin\node.exe" (
    set "NODE_EXE=%runtime%\bin\node.exe"
    set "NODE_PATH=%runtime%\node_modules"
)
if /i "%~1"=="--test" (
    "%NODE_EXE%" --test "%~dp0tongji.test.cjs"
    exit /b
)
"%NODE_EXE%" "%~dp0tongji.cjs"
if errorlevel 1 (
    echo Please install Node.js 20+ and run npm install in tongji-demo. 1>&2
    exit /b 1
)

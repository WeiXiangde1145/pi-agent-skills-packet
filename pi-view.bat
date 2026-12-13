@echo off
chcp 65001 >nul 2>nul
setlocal

REM ===========================================================================
REM  pi-view.bat -- 用 pi-view 界面启动 Pi
REM
REM  这不是给 Pi 打的补丁，而是一个**替代客户端**：
REM  pi-view 通过 pi --mode rpc 驱动 Pi，自己画界面，所以能看到思考过程、
REM  工具调用和停止原因。敲原来的 pi 永远不会变样 -- 必须走这个入口。
REM ===========================================================================

set "HERE=%~dp0"
if "%HERE:~-1%"=="\" set "HERE=%HERE:~0,-1%"

REM pi-view.mjs 可能和本脚本同级，也可能在 pi-view\ 子目录里
set "PV="
if exist "%HERE%\pi-view.mjs" set "PV=%HERE%\pi-view.mjs"
if not defined PV if exist "%HERE%\pi-view\pi-view.mjs" set "PV=%HERE%\pi-view\pi-view.mjs"
if not defined PV if exist "%HERE%\..\pi-view\pi-view.mjs" set "PV=%HERE%\..\pi-view\pi-view.mjs"

if not defined PV (
    echo.
    echo   [X] 找不到 pi-view.mjs
    echo       本脚本要和 pi-view 目录放在一起。
    echo       当前目录: %HERE%
    echo.
    pause
    exit /b 1
)

where node >nul 2>nul
if errorlevel 1 (
    echo   [X] 没装 Node.js
    pause
    exit /b 1
)

REM 全部参数透传给 pi-view（--cwd / --cmd / --mock 之类）
node "%PV%" %*
exit /b %errorlevel%

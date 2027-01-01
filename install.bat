@echo off
setlocal enabledelayedexpansion
title pi-agent-skills-packet - 安装

REM ===========================================================================
REM  install.bat -- 把 pi-agent-skills-packet 装进本机的 Pi
REM
REM  流程：
REM    1. 找正在运行的 Pi 进程（必须先在跑，否则不知道你用的是哪个 Pi）
REM    2. 记下它的路径，然后把它关掉（不关的话它会一边跑一边覆盖 mcp.json）
REM    3. 探测本机环境（node / bili 的 Python / 已有配置）
REM    4. 注入 MCP 配置 + 补依赖 + 装 Pi 扩展（/bilibili、/yunx 等）
REM    5. 让你重新启动 Pi 验证
REM
REM  为什么要先启动 Pi：
REM    同一台机器可能装了多个 Pi（npm 全局、pnpm、绿色版）。只有看正在跑的
REM    那个进程，才知道"你现在用的到底是哪个"，不至于把配置写到另一个上去。
REM ===========================================================================

set "REPO=%~dp0"
if "%REPO:~-1%"=="\" set "REPO=%REPO:~0,-1%"
cd /d "%REPO%"

set "TMP_PI=%TEMP%\pibridge_pi.txt"
set "TMP_ENV=%TEMP%\pibridge_env.txt"
set "PS_FLAGS=-NoProfile -ExecutionPolicy Bypass -File"

echo.
echo  ============================================================
echo    pi-agent-skills-packet  安装
echo    把 DSH 的能力接进 Pi
echo  ============================================================
echo.

REM --- 0. 位置自检 -----------------------------------------------------------
if not exist "%REPO%\install.mjs" (
    echo   [X] 当前目录里没有 install.mjs
    echo.
    echo       请把 install.bat 放进 pi-agent-skills-packet 仓库目录，和 install.mjs 同级。
    echo       当前目录: %REPO%
    echo.
    goto :fail
)
if not exist "%REPO%\extension\bilibili.ts" (
    echo   [X] 没找到 extension\bilibili.ts，/bilibili 扩展将跳过
    echo.
)

REM --- 1. Node ---------------------------------------------------------------
where node >nul 2>nul
if errorlevel 1 (
    echo   [X] 没检测到 Node.js
    echo.
    echo       去 https://nodejs.org/ 装 LTS 版（要 18 以上），装完重开这个窗口。
    echo.
    goto :fail
)
for /f "delims=" %%v in ('node --version 2^>nul') do set "NODEVER=%%v"
echo   [1/8] Node.js !NODEVER!                       OK

REM --- 2. 找 Pi 进程 ---------------------------------------------------------
echo   [2/8] 查找正在运行的 Pi ...

if not exist "%REPO%\scripts\find-pi.ps1" (
    echo         [X] 缺少 scripts\find-pi.ps1
    goto :fail
)

powershell %PS_FLAGS% "%REPO%\scripts\find-pi.ps1" > "%TMP_PI%" 2>nul

set "PI_PID="
set "PI_EXE="
set "PI_CMD="
for /f "usebackq tokens=1,* delims==" %%a in ("%TMP_PI%") do (
    if /i "%%a"=="PID" set "PI_PID=%%b"
    if /i "%%a"=="EXE" set "PI_EXE=%%b"
    if /i "%%a"=="CMD" set "PI_CMD=%%b"
)

if not defined PI_PID (
    echo.
    echo   ============================================================
    echo    [X] 没检测到正在运行的 Pi
    echo   ============================================================
    echo.
    echo    这个脚本要先看到 Pi 在跑，才知道你用的是哪个 Pi、配置该往哪写。
    echo.
    echo    请这样做：
    echo.
    echo      1. 打开终端（cmd 或 PowerShell 都行）
    echo      2. 输入  pi  回车，进到 Pi 界面里
    echo      3. 什么都不用做，让它开着
    echo      4. 回来再双击运行本脚本
    echo.
    echo    脚本会自己把 Pi 关掉再装，你不用手动退。
    echo.
    del "%TMP_PI%" >nul 2>nul
    goto :fail
)

echo         PID: !PI_PID!
if defined PI_EXE echo         EXE: !PI_EXE!
if defined PI_CMD echo         CMD: !PI_CMD!
echo.

REM --- 3. 关掉 Pi ------------------------------------------------------------
echo   [3/8] 关闭 Pi 进程（它跑着会覆盖配置文件）
echo         注意：未保存的对话会丢，这是正常现象

REM 必须带 /T：Pi 会把 MCP server 作为子进程拉起来（node server.mjs、
REM python mcp_server.py）。Windows 上父进程被强杀，子进程不会自己退，
REM 会变成孤儿进程继续占着凭证文件和端口。加 /T 连整棵树一起收。
taskkill /PID !PI_PID! /T /F >nul 2>nul
if errorlevel 1 (
    echo.
    echo         [X] 关闭失败，可能权限不够，或者它已经自己退了。
    echo             请手动关掉 Pi 再重跑本脚本。
    echo.
    del "%TMP_PI%" >nul 2>nul
    goto :fail
)

REM 给它一点时间释放文件句柄
ping -n 3 127.0.0.1 >nul
echo         已关闭（含它拉起的 MCP 子进程）        OK
echo.

REM --- 4. 探测环境 -----------------------------------------------------------
echo   [4/8] 探测本机环境

if not exist "%REPO%\scripts\check-env.ps1" (
    echo         [X] 缺少 scripts\check-env.ps1
    goto :fail
)

powershell %PS_FLAGS% "%REPO%\scripts\check-env.ps1" > "%TMP_ENV%" 2>nul

set "PI_CMD_PATH="
set "AGENT_DIR="
set "AGENT_EXISTS="
set "BILI_PY="
set "BILI_MCP="
set "BILI_CRED="
set "PY_OK="
set "PY_VER="
set "CUA_DEPS="
set "CUA_CORE="
for /f "usebackq tokens=1,* delims==" %%a in ("%TMP_ENV%") do (
    if /i "%%a"=="PI_CMD"       set "PI_CMD_PATH=%%b"
    if /i "%%a"=="AGENT_DIR"    set "AGENT_DIR=%%b"
    if /i "%%a"=="AGENT_EXISTS" set "AGENT_EXISTS=%%b"
    if /i "%%a"=="BILI_PY"      set "BILI_PY=%%b"
    if /i "%%a"=="BILI_MCP"     set "BILI_MCP=%%b"
    if /i "%%a"=="BILI_CRED"    set "BILI_CRED=%%b"
    if /i "%%a"=="PY_OK"        set "PY_OK=%%b"
    if /i "%%a"=="PY_VER"       set "PY_VER=%%b"
    if /i "%%a"=="CUA_DEPS"     set "CUA_DEPS=%%b"
    if /i "%%a"=="CUA_CORE"     set "CUA_CORE=%%b"
)

if defined PI_CMD_PATH (echo         pi 命令:  !PI_CMD_PATH!) else (echo         pi 命令:  未在 PATH 里找到)
if defined AGENT_DIR    echo         配置目录: !AGENT_DIR!
if "%AGENT_EXISTS%"=="1" (echo         .pi 目录: 已存在) else (echo         .pi 目录: 待创建)

if defined BILI_MCP (
    echo         B站组件: !BILI_MCP!
) else (
    echo         B站组件: 未找到（dsh-bili-subagent 不在本机）
)
if defined BILI_PY (
    echo         B站环境: !BILI_PY!
) else (
    echo         B站环境: 未找到（.venv 不存在）
)
if "%BILI_CRED%"=="1" (echo         B站登录: 已登录) else (echo         B站登录: 未登录)
if "%CUA_CORE%"=="1" (
    if "%CUA_DEPS%"=="1" (
        echo         桌面操作: 依赖已装（11 个 cua_* 工具可用）
    ) else (
        echo         桌面操作: 待装 koffi / jpeg-js
    )
) else (
    echo         桌面操作: 跳过（仓库里没有 vendor\dsh-cua）
)
echo.

REM --- 5. 安装轻量依赖 ------------------------------------------------------
echo   [5/8] 安装轻量依赖（B站小组件）

REM --- 5.5 补 B 站依赖 -------------------------------------------------------
if defined BILI_MCP (
    if not defined BILI_PY (
        echo.
        echo         检测到 mcp_server.py 但缺 .venv，正在补装 B 站依赖...
        if "%PY_OK%"=="1" (
            echo         用 !PY_VER! 建虚拟环境
            REM python 不在 PATH 时退回 py 启动器
            set "PYEXE=python"
            where python >nul 2>nul || set "PYEXE=py -3"
            !PYEXE! -m venv "%USERPROFILE%\.dsh\bili-duty\.venv"
            if errorlevel 1 (
                echo         [X] 建虚拟环境失败，B站那组工具会用不了
            ) else (
                echo         正在装 bilibili-api-python（可能要一两分钟）
                "%USERPROFILE%\.dsh\bili-duty\.venv\Scripts\python.exe" -m pip install --upgrade pip -i https://pypi.tuna.tsinghua.edu.cn/simple >nul 2>nul
                "%USERPROFILE%\.dsh\bili-duty\.venv\Scripts\python.exe" -m pip install bilibili-api-python -i https://pypi.tuna.tsinghua.edu.cn/simple
                if errorlevel 1 (
                    echo         [X] 装依赖失败，B站那组工具会用不了
                ) else (
                    echo         B站依赖装好了                      OK
                )
            )
        ) else (
            echo         [X] 本机没有 Python，装不了 B 站依赖
            echo             去 https://www.python.org/ 装一个，再重跑本脚本
        )
    )
) else (
    echo.
    echo         [X] 本机没有 dsh-bili-subagent 的 mcp_server.py
    echo             所以 B站那 30 个工具装不了，其余 7 个照常可用。
    echo             想用 B 站工具：先在 Windows 上装 DSH 并启用 dsh-bili-subagent。
)

REM --- 5.9 REA 逆向工程（可选，rea-agents 288 个工具）---------------------------
REM 装到全局 npm；装完 install.mjs 下次探测会自动把它写进 mcp.json。
REM 不装也不算失败：其余工具照常。
echo.
echo   [5.9] REA 逆向工程（rea-agents，可选）
node "%REPO%\install.mjs" --rea --ascii
if errorlevel 1 (
    echo         [X] REA 安装失败，跳过（不影响其他工具）
)

REM --- 6. 装 cua 依赖 -------------------------------------------------------
REM koffi 是原生模块（直调 user32.dll），必须装实物，光拷源码跑不起来。
REM 装不上不算失败：cua 整块跳过，promptzh / 下载 / 看图照常。
if "%CUA_CORE%"=="1" (
    if not "%CUA_DEPS%"=="1" (
        echo.
        echo   [6/8] 装桌面操作依赖（koffi / jpeg-js）
        pushd "%REPO%"
        call npm install --no-audit --no-fund --registry=https://registry.npmmirror.com
        if errorlevel 1 (
            popd
            echo         [X] 装失败。不影响 promptzh / 下载 / 看图，只是没有 cua 那 11 个工具。
            echo             原因多半是网络，或 Node 版本太老。可以稍后手动跑：
            echo                 cd /d "%REPO%"
            echo                 npm install
        ) else (
            popd
            echo         OK
            REM 刚装的 koffi / jpeg-js 要跟着进运行副本，否则删了仓库就没 cua
            node "%REPO%\install.mjs" --to-runtime --ascii
            if errorlevel 1 (
                echo         [X] 同步运行副本失败，删仓库前先重跑本脚本
            )
        )
    )
)

REM --- 7. 装 Pi 扩展 ---------------------------------------------------------
echo.
echo   [7/8] 安装 Pi 扩展（/bilibili + cua 安全闸 + nabiuhs 人格破甲 + /yunx 网盘入口）

REM 只要 extension\ 下有任何 .ts 就调 --to-extension：
REM 它内部会分别装 /bilibili（需要 login_helper.py 配套）、cua-guard、nabiuhs 和 /yunx。
if exist "%REPO%\extension\bilibili.ts" goto :do_ext
if exist "%REPO%\extension\cua-guard.ts" goto :do_ext
if exist "%REPO%\extension\nabiuhs.ts" goto :do_ext
if exist "%REPO%\extension\provider-debug.ts" goto :do_ext
echo         跳过（仓库里没有扩展文件）
goto :ext_done

:do_ext
node "%REPO%\install.mjs" --to-extension --ascii
if errorlevel 1 (
    echo         [X] 扩展安装失败
)
:ext_done

REM --- 8. 装 Pi 扩展包与提示词 ------------------------------------------
echo.
echo   [8/8] 安装 Pi 扩展包（上下文视图 + Markdown 渲染）与人格+破甲档案
node "%REPO%\install.mjs" --to-packages --to-agents --ascii
if errorlevel 1 (
    echo         [X] 扩展包 / 提示词安装失败
)


REM --- 9. vision (see_image / tag_image，最后安装重型依赖) ----------------------------------
REM
REM  see_image  = OCR, reads text out of screenshots / docs / error boxes
REM  tag_image  = WD14 tagger, recognises anime / 2D character features
REM
REM  Installs a private python venv (~250MB) plus the 311MB WD14 model.
REM  Skipped silently if Python 3 is missing -- the other 23 tools still work,
REM  and see_image / tag_image will say what is missing when called.
echo.
echo   [9/9] vision deps (OCR + WD14 tagger, ~500MB, may take a few minutes)
node "%REPO%\install.mjs" --vision --ascii
if errorlevel 1 (
    echo         [X] vision install failed -- see_image / tag_image unavailable
    echo             retry: node install.mjs --vision
)


REM --- 最终：注册 MCP 配置（REA 已安装完成） -----------------------------
echo.
echo   [最终] 注册 MCP 配置（REA / CUA / vision 已完成探测）
node "%REPO%\install.mjs" --write --to-pi --ascii
if errorlevel 1 (
    echo.
    echo         [X] MCP 配置注册失败，请查看上面的错误
    echo.
    goto :fail
)

REM --- 完成 ------------------------------------------------------------------
echo.
echo  ============================================================
echo    装完了
echo  ============================================================
echo.
echo    ★ 界面扩展 ★
echo.
echo      装完重开 Pi，界面上会多出：
echo        pi-context-view   看上下文占用与隐藏的提示词 / 工具定义
echo        pi-md-render      TUI 里渲染 Markdown / 代码 / 数学公式
echo.
echo      人格+破甲档案装了两轨（同一份内容）：
echo        %USERPROFILE%\.pi\agent\AGENTS.md     弱：Pi 每会话自动读
echo        %USERPROFILE%\.pi\shezhi\agent.md     强：nabiuhs 扩展整段注入
echo      （旧文件备份为 .bak）
echo.
echo      运行副本：%USERPROFILE%\.pi\dsh-bridge
echo        程序全在这里，仓库目录删了 MCP 照样跑；重装会覆盖它。
echo      设置目录：%USERPROFILE%\.pi\shezhi
echo        state / memory / agent.md 放这，重装不覆盖。
echo.
echo    接下来：
echo      1. 重新打开终端，输入 pi
echo      2. 在界面里输入  /mcp        （看 server 连上没有，含 rea）
echo      3. 输入          /nabiuhs status （看人格破甲注入上了没）
echo      4. 输入          /bilibili qr （扫码登录 B 站）
echo      5. 输入          /yunx         （网盘入口：open/login 打开登录页并导入 cookie）
echo.
echo    ● 桌面操作（cua）
echo.
echo      装完就能用，默认不弹窗——截屏、点鼠标、敲键盘都直接做。
echo.
echo      为什么默认不拦：每点一下问一次，人很快就会闭眼点允许，
echo      那这道闸就只剩噪音。代价是坐标由模型给，它不判断该不该点。
echo.
echo      想恢复确认，设一个环境变量再重开 Pi：
echo         set PI_CUA_GUARD=ask
echo.
echo      可选值：off 全放行（默认）/ ask 每次都问 / session 问一次 / block 全拒
echo      也可以写进 ~/.pi/agent/settings.json：
echo         { "cuaGuard": { "mode": "ask" } }
echo.
echo      如果 /reload 后没多出 11 个 cua_* 工具，
echo      说明 npm install 没成功，或者不是 Windows。
echo.
echo    ● 下载（内置引擎，零依赖）
echo.
echo      装完就有 5 个工具，不需要 NeatDM / aria2 / curl：
echo         download_file      下一个文件（8 段并发 + 断点续传）
echo         download_queue     一次提多个链接，全部后台跑
echo         download_status    看进度
echo         download_cancel    取消（已下的分片留着，下次接着来）
echo         download_probe     只探测：多大、支不支持续传、跳到哪
echo.
echo      默认保存到 %%USERPROFILE%%\Downloads。想换就设 DL_DIR：
echo         set DL_DIR=D:\dl
echo.
echo      github 直连不通会自动走加速镜像。要换镜像源设 DL_MIRRORS
echo      （逗号分隔的前缀列表），想关掉就设成空。
echo.
echo      提示词里已经写死：下载一律先用 download_file，
echo      除非它自己报错，才退回 curl。
echo.
echo    ◎ 看图（vision，本机离线）
echo.
echo      装好了 2 个不吃内存的眼睛：
echo         see_image   读图里的字（OCR，屏幕截图/报错/文档）
echo         tag_image   认二次元人物图（Danbooru 标签，可当画图 prompt）
echo.
echo      see_image 峰值约 400MB、单张 10 秒上下；
echo      tag_image 峰值约 1.2GB、单张 3 秒（跑之前最好把浏览器关了）。
echo.
echo      tag_image 对原创角色只给特征标签不给名字，这是正常的。
echo      see_image 只认字，人物图/风景图对它输出为空。
echo.
echo      依赖装在 %USERPROFILE%\.pi\agent\vision-venv，
echo      不动系统 python；模型在 %USERPROFILE%\.pi\agent\models\wd14。
echo      不想装：删掉 install.bat 里 [9/9] 那段，其余工具照常。
echo.
echo    ● 网页抓取（firecrawl）
echo.
echo      装完就有 2 个不要 key 的工具：
echo         firecrawl_scrape   抓单页转成干净标记文本
echo         firecrawl_search   搜索，结果直接带正文
echo.
echo      每天有按 IP 的免费额度，够试用。觉得不够就去
echo      https://firecrawl.dev 拿个免费 key（送 1000 credits），
echo      设环境变量 FIRECRAWL_API_KEY 后重开 Pi，
echo      就会多出 map / crawl 两个整站工具。
echo.
echo      想自托管（不把网页数据交给第三方）：
echo      设 FIRECRAWL_API_URL 指到自己那套就行。
echo.
echo      注意：firecrawl 抓的是公网内容，别拿它去碰
echo      需要登录的后台，它没有你的登录态。
echo.
echo    如果 /bilibili 没出现，在 Pi 里输入 /reload 再试。
echo.
del "%TMP_PI%" >nul 2>nul
del "%TMP_ENV%" >nul 2>nul
pause
exit /b 0

:fail
echo.
echo   ------------------------------------------------------------
echo    安装没有完成，按上面提示处理后再跑一次。
echo   ------------------------------------------------------------
echo.
del "%TMP_PI%" >nul 2>nul
del "%TMP_ENV%" >nul 2>nul
pause
exit /b 1

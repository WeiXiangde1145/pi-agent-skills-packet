# check-env.ps1 -- report what this machine has, for install.bat.
#
# Prints key=value lines:
#   PI_CMD=       where the pi launcher is (empty if not on PATH)
#   AGENT_DIR=    %USERPROFILE%\.pi\agent
#   AGENT_EXISTS= 1 / 0
#   BILI_PY=      bili-duty venv python (empty if missing)
#   BILI_MCP=     bili-duty mcp_server.py (empty if missing)
#   BILI_CRED=    1 / 0  (already logged in?)
#   NODE_OK=      1 / 0
#   PY_OK=        1 / 0  (system python, needed to build the venv)
#   PY_VER=       version string

$ErrorActionPreference = 'SilentlyContinue'

function Emit($key, $value) { Write-Output ($key + '=' + $value) }

$piCmd = Get-Command pi -ErrorAction SilentlyContinue
if ($piCmd) { Emit 'PI_CMD' $piCmd.Source } else { Emit 'PI_CMD' '' }

$agent = Join-Path $env:USERPROFILE '.pi\agent'
Emit 'AGENT_DIR' $agent
if (Test-Path $agent) { Emit 'AGENT_EXISTS' '1' } else { Emit 'AGENT_EXISTS' '0' }

$biliDir = Join-Path $env:USERPROFILE '.dsh\bili-duty'
$py = Join-Path $biliDir '.venv\Scripts\python.exe'
if (Test-Path $py) { Emit 'BILI_PY' $py } else { Emit 'BILI_PY' '' }

$mcp = Join-Path $biliDir 'mcp_server.py'
if (Test-Path $mcp) { Emit 'BILI_MCP' $mcp } else { Emit 'BILI_MCP' '' }

$cred = Join-Path $biliDir 'bili_credential.json'
if (Test-Path $cred) { Emit 'BILI_CRED' '1' } else { Emit 'BILI_CRED' '0' }

$node = Get-Command node -ErrorAction SilentlyContinue
if ($node) { Emit 'NODE_OK' '1' } else { Emit 'NODE_OK' '0' }

# cua 依赖：koffi 是原生模块，装没装得看 node_modules 里有没有实物。
# 只看包目录不够，koffi 还要有编译好的 .node 才算真能跑。
# $PSScriptRoot 在某些调用方式下是空的，用脚本路径兜一层。
$selfPath = if ($PSScriptRoot) { $PSScriptRoot } else { Split-Path -Parent $MyInvocation.MyCommand.Path }
$repo = Split-Path -Parent $selfPath
if (-not $repo) { $repo = (Get-Location).Path }
$koffi = Join-Path $repo 'node_modules\koffi'
$jpeg  = Join-Path $repo 'node_modules\jpeg-js'
if ((Test-Path $koffi) -and (Test-Path $jpeg)) {
    $native = Get-ChildItem -Path $koffi -Filter '*.node' -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($native) { Emit 'CUA_DEPS' '1' } else { Emit 'CUA_DEPS' '0' }
} else {
    Emit 'CUA_DEPS' '0'
}
$cuaCore = Join-Path $repo 'vendor\dsh-cua\core.cjs'
if (Test-Path $cuaCore) { Emit 'CUA_CORE' '1' } else { Emit 'CUA_CORE' '0' }

$pySys = Get-Command python -ErrorAction SilentlyContinue
if (-not $pySys) { $pySys = Get-Command py -ErrorAction SilentlyContinue }
if ($pySys) {
    Emit 'PY_OK' '1'
    $ver = & $pySys.Source --version 2>&1
    Emit 'PY_VER' ([string]$ver).Trim()
} else {
    Emit 'PY_OK' '0'
    Emit 'PY_VER' ''
}

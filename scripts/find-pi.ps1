# find-pi.ps1 -- locate a running Pi process and print key=value lines.
#
# Called by install.bat. Output goes to a temp file so the batch side never has
# to deal with pipes or quoting -- that is where batch escaping bugs live.
#
# Why look for a *running* process instead of searching the filesystem:
#   Pi can be installed per-user, via npm/pnpm global, or from a portable
#   folder. The live process command line is the one source of truth for
#   "which Pi is actually being used right now". Once we have it, the batch
#   side stops that process (so it will not rewrite mcp.json while we edit it)
#   and then injects the config.

$ErrorActionPreference = 'SilentlyContinue'

$proc = Get-CimInstance Win32_Process | Where-Object {
    $_.Name -eq 'pi.exe' -or
    ($_.CommandLine -and $_.CommandLine -match 'pi-coding-agent') -or
    ($_.CommandLine -and $_.CommandLine -match '[\\/]pi\.cmd')
} | Select-Object -First 1

if ($proc) {
    Write-Output ('PID=' + $proc.ProcessId)
    Write-Output ('EXE=' + $proc.ExecutablePath)
    # Strip pipes and newlines: this text travels through a batch parser.
    $cmd = $proc.CommandLine
    if ($cmd) { $cmd = $cmd -replace '[|\r\n]', ' ' }
    Write-Output ('CMD=' + $cmd)
} else {
    Write-Output 'PID='
}

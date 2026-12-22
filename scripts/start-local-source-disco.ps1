[CmdletBinding()]
param([switch]$Recovery)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$discoRoot = 'E:\Disco'
$repoRoot = Join-Path $discoRoot 'source'
$common = Join-Path $discoRoot 'ops\Disco.Common.ps1'
$node = Join-Path $discoRoot 'runtime\node-v24.19.0-win-x64\node.exe'
$main = Join-Path $repoRoot 'apps\disco-daemon\dist\main.js'
$uiServe = Join-Path $repoRoot 'apps\disco-daemon\ui'
$stdout = Join-Path $discoRoot 'logs\disco-source.stdout.log'
$stderr = Join-Path $discoRoot 'logs\disco-source.stderr.log'

. $common
Initialize-DiscoRuntimeEnvironment
$maintenanceToken = Enter-DiscoStackMaintenance `
    -Reason $(if ($Recovery) { 'watchdog-recovery' } else { 'controlled-daemon-switch' }) `
    -TtlMinutes 10

try {

# A restart must use the already published release. Copying a local build
# here used to silently downgrade the live UI during watchdog recovery.
# Publish explicitly with E:\Disco\ops\Publish-DiscoUi.ps1; it validates and
# synchronizes both build/staging and served directories before publication.
if (-not (Test-Path -LiteralPath (Join-Path $uiServe 'index.html') -PathType Leaf)) {
    throw 'No published Disco UI exists. Run ops\Publish-DiscoUi.ps1 before starting the daemon.'
}

$psql = Join-Path $script:PostgresRoot 'bin\psql.exe'
$listener = Get-NetTCPConnection -LocalPort 3030 -State Listen -ErrorAction SilentlyContinue |
    Select-Object -First 1
$activeTaskCount = & $psql $env:DATABASE_URL -X -A -t -c `
    "SELECT count(*) FROM tasks WHERE status IN ('queued','pending','starting','dispatching','running','stopping');"
if ($LASTEXITCODE -ne 0) {
    throw 'Unable to inspect active tasks before switching the local daemon.'
}
if ([int]$activeTaskCount.Trim() -ne 0) {
    if ($Recovery -and $null -eq $listener) {
        Write-Warning "Recovering an absent daemon while $($activeTaskCount.Trim()) task record(s) remain active; startup reconciliation will resolve them."
    }
    else {
        throw "Refusing to switch while $($activeTaskCount.Trim()) task(s) are active."
    }
}

if ($listener) {
    $listenerProcess = Get-CimInstance Win32_Process -Filter "ProcessId = $($listener.OwningProcess)"
    $sourceMainPattern = [Regex]::Escape($main)
    if ($listenerProcess.CommandLine -match $sourceMainPattern) {
        Stop-Process -Id $listener.OwningProcess -Force
    }
    else {
        throw "Port 3030 is owned by an unexpected process (PID $($listener.OwningProcess)); refusing to stop it."
    }
}
for ($attempt = 0; $attempt -lt 30; $attempt += 1) {
    if (-not (Get-NetTCPConnection -LocalPort 3030 -State Listen -ErrorAction SilentlyContinue)) {
        break
    }
    Start-Sleep -Milliseconds 200
}

$env:DISCO_MANAGED_AGENTIC_TOOLS = '0'

$process = Start-Process `
    -FilePath $node `
    -ArgumentList @($main) `
    -WorkingDirectory $repoRoot `
    -WindowStyle Hidden `
    -RedirectStandardOutput $stdout `
    -RedirectStandardError $stderr `
    -PassThru

$healthy = $false
for ($attempt = 0; $attempt -lt 60; $attempt += 1) {
    try {
        $health = Get-DiscoLocalHealth
        if ($health.status -eq 'ok' -and $health.db.ok) {
            $healthy = $true
            break
        }
    }
    catch {
        # The daemon may still be initializing.
    }
    Start-Sleep -Milliseconds 500
}

if (-not $healthy) {
    if ($null -ne $process -and -not $process.HasExited) {
        Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue
    }
    Get-Content -LiteralPath $stderr -Tail 80 -ErrorAction SilentlyContinue
    throw 'The Disco source daemon did not become healthy.'
}

[pscustomobject]@{
    Pid = $process.Id
    Status = $health.status
    Database = $health.db.ok
    Version = $health.version
    StandardOutput = $stdout
    StandardError = $stderr
}
}
finally {
    Exit-DiscoStackMaintenance -Token $maintenanceToken
}

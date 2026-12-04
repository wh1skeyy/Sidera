#Requires -Version 5.1
<#
.SYNOPSIS
    Monthly Sidera crawl + rebuild, driven by Task Scheduler.

.DESCRIPTION
    Runs the two pipeline stages in order and only publishes when both succeed:

      1. stage 1  -- python -m sidera.collector   (network, long: ~8 h)
      2. stage 2  -- python -m sidera.graph       (local, ~3 min)

    Stage 2 is only attempted if stage 1 exits 0, so a failed or interrupted
    crawl can never overwrite the published payload with a half-built graph.
    The collector's SQLite cache is a resume journal: if a run is killed
    part-way, the next run continues from the surviving queue instead of
    starting over.  That is why this script does NOT pass --restart by
    default -- restarting would discard up to 8 hours of completed work.

    Every run appends a dated log under data/logs/ and the newest manifest is
    copied to data/last-run.json for a quick "did it run?" check.

.PARAMETER MinTopicRepos
    Topic cutoff for stage 2.  Lower = more nodes, sparser evidence per node.

.PARAMETER Restart
    Delete the collector cache first and crawl from scratch.  Costs a full
    crawl; only use it when the cache itself is suspect.

.PARAMETER SkipCollect
    Rebuild the graph from the existing repos.jsonl without touching the
    network.  Useful for re-running stage 2 after a threshold change.

.PARAMETER Python
    Interpreter to use.  Defaults to SIDERA_PYTHON, then "python" on PATH.

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\monthly-crawl.ps1

.EXAMPLE
    # Rebuild only, no crawl:
    .\scripts\monthly-crawl.ps1 -SkipCollect -MinTopicRepos 30

.NOTES
    Register the schedule with scripts\register-monthly-crawl.ps1 (run once).
#>
[CmdletBinding()]
param(
    [int] $MinTopicRepos = 30,
    [int] $MinStars = 100,
    [switch] $Restart,
    [switch] $SkipCollect,
    [string] $Python = $env:SIDERA_PYTHON
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$logDir = Join-Path $repoRoot 'data\logs'
$stamp = Get-Date -Format 'yyyy-MM-dd_HHmmss'
$logPath = Join-Path $logDir "crawl-$stamp.log"

New-Item -ItemType Directory -Force -Path $logDir | Out-Null

function Write-Log {
    param([string] $Message)
    $line = "[{0}] {1}" -f (Get-Date -Format 'HH:mm:ss'), $Message
    Write-Host $line
    Add-Content -Path $logPath -Value $line -Encoding UTF8
}

function Resolve-Python {
    param([string] $Requested)
    $candidates = @()
    if ($Requested) { $candidates += $Requested }
    if ($env:SIDERA_PYTHON) { $candidates += $env:SIDERA_PYTHON }
    $candidates += 'python'

    foreach ($candidate in $candidates) {
        $cmd = Get-Command $candidate -ErrorAction SilentlyContinue
        if ($cmd) {
            $version = & $cmd.Source -c "import sys; print('%d.%d' % sys.version_info[:2])" 2>$null
            if ($LASTEXITCODE -eq 0 -and [version]$version -ge [version]'3.11') {
                return $cmd.Source
            }
        }
    }
    throw "No Python >= 3.11 found. Set SIDERA_PYTHON or pass -Python <path>."
}

function Invoke-Stage {
    param(
        [string] $Name,
        [string[]] $StageArgs
    )
    Write-Log "stage: $Name"
    Write-Log "  python $($StageArgs -join ' ')"

    $started = Get-Date
    # Tee keeps the console and the dated log in sync.
    & $script:pythonExe @StageArgs 2>&1 | ForEach-Object {
        $text = [string]$_
        Write-Host $text
        Add-Content -Path $logPath -Value $text -Encoding UTF8
    }
    $code = $LASTEXITCODE
    $elapsed = [int]((Get-Date) - $started).TotalSeconds

    if ($code -ne 0) {
        throw "stage '$Name' failed with exit code $code after ${elapsed}s"
    }
    Write-Log "stage '$Name' ok (${elapsed}s)"
    return $elapsed
}

$script:pythonExe = Resolve-Python -Requested $Python

Write-Log "Sidera monthly run starting"
Write-Log "  repo:     $repoRoot"
Write-Log "  python:   $script:pythonExe"
Write-Log "  log:      $logPath"
Write-Log "  stage 2:  min_topic_repos=$MinTopicRepos min_stars=$MinStars"

# Fail fast on an unauthenticated run: 10 req/min would take ~3x as long.
if (-not $SkipCollect -and -not $env:GITHUB_TOKEN) {
    Write-Log "WARNING: GITHUB_TOKEN is not set - the crawl will run unauthenticated"
    Write-Log "         (10 search requests/min instead of 30, roughly 3x longer)."
}

$exitCode = 0
try {
    if (-not $SkipCollect) {
        $collectArgs = @('-m', 'sidera.collector', '--min-stars', "$MinStars")
        if ($Restart) { $collectArgs += '--restart' }
        Invoke-Stage -Name 'collect' -StageArgs $collectArgs | Out-Null
    }
    else {
        Write-Log "skipping stage 1 (-SkipCollect); reusing existing data\repos.jsonl"
    }

    # Stage 2 is only reached when stage 1 succeeded: publishing is the
    # commit point, so a broken crawl never lands on the site.
    Invoke-Stage -Name 'build' -StageArgs @(
        '-m', 'sidera.graph',
        '--input', (Join-Path $repoRoot 'data\repos.jsonl'),
        '--out-dir', (Join-Path $repoRoot 'web\public\data'),
        '--report', (Join-Path $repoRoot 'data\graph-report.json'),
        '--min-topic-repos', "$MinTopicRepos",
        '--min-stars', "$MinStars",
        '--min-shared', '2',
        '--top-edges', '15',
        '--layout-iterations', '160',
        '--layout-gravity', '0.10',
        '--seed', '42'
    ) | Out-Null

    $manifest = Join-Path $repoRoot 'data\manifest.json'
    if (Test-Path $manifest) {
        Copy-Item $manifest (Join-Path $repoRoot 'data\last-run.json') -Force
    }
    Write-Log "DONE - payload published to web\public\data"
}
catch {
    $exitCode = 1
    Write-Log "FAILED: $($_.Exception.Message)"
}
finally {
    # Keep the last 24 dated logs (two years of monthly runs) and drop the rest.
    Get-ChildItem $logDir -Filter 'crawl-*.log' -File |
        Sort-Object LastWriteTime -Descending |
        Select-Object -Skip 24 |
        ForEach-Object {
            Write-Host "pruning old log $($_.Name)"
            Remove-Item $_.FullName -Force
        }
}

exit $exitCode

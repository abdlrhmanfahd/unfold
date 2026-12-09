<#
.SYNOPSIS
    Registers (or removes) Windows Scheduled Tasks so the Unfold 3D World Worker and
    Free AI Extractor Worker start automatically when the lab computer boots/logs on.
#>
param(
    [string]$SiteUrl = 'http://localhost:8881',
    [string]$Provider = '',
    [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$TaskNames = @('Unfold-Ollama', 'Unfold-WorldWorker', 'Unfold-ExtractorWorker')

if ($SiteUrl -notmatch '^https?://[A-Za-z0-9.\-:\[\]]+(?:/[^\s"&|^%<>]*)?$') {
    throw "Invalid SiteUrl: $SiteUrl"
}
if ($Provider -and $Provider -notin @('gemini', 'ollama', 'openai_compat', 'local_rules', 'anthropic')) {
    throw "Invalid Provider: $Provider"
}
if ($RepoRoot -match '["&|^%<>]') {
    throw "Unsafe characters in RepoRoot path: $RepoRoot"
}

if ($Uninstall) {
    foreach ($name in $TaskNames) {
        if (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) {
            Unregister-ScheduledTask -TaskName $name -Confirm:$false
            Write-Host "Removed scheduled task: $name"
        }
    }
    return
}

function Find-Python([string[]]$Candidates) {
    foreach ($p in $Candidates) {
        if ($p -and (Test-Path $p)) { return $p }
    }
    $cmd = Get-Command python -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    throw "Python executable not found (checked $($Candidates -join ', ') and PATH)."
}

$WorldPy = Find-Python @(
    (Join-Path $RepoRoot 'workers\world\.venv\Scripts\python.exe')
)
$ExtractPy = Find-Python @(
    (Join-Path $RepoRoot 'workers\extractor\.venv\Scripts\python.exe'),
    "$env:LOCALAPPDATA\unfold-extractor\venv\Scripts\python.exe"
)

$WorldScript   = Join-Path $RepoRoot 'workers\world\world_worker.py'
$ExtractScript = Join-Path $RepoRoot 'workers\extractor\unfold_worker.py'

$Trigger  = New-ScheduledTaskTrigger -AtLogOn
$Settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 5 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit (New-TimeSpan -Days 365)

$ollamaExe = (Get-Command ollama -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -ErrorAction SilentlyContinue)
if (-not $ollamaExe) {
    $localOllama = Join-Path $env:LOCALAPPDATA 'Programs\Ollama\ollama.exe'
    if (Test-Path $localOllama) { $ollamaExe = $localOllama }
}
if ($ollamaExe) {
    Register-ScheduledTask -TaskName 'Unfold-Ollama' `
        -Action (New-ScheduledTaskAction -Execute $ollamaExe -Argument 'serve') `
        -Trigger $Trigger -Settings $Settings -Force | Out-Null
}

$worldCmd = "set `"UNFOLD_SITE=$SiteUrl`" && `"$WorldPy`" -u `"$WorldScript`""
Register-ScheduledTask -TaskName 'Unfold-WorldWorker' `
    -Action (New-ScheduledTaskAction -Execute 'cmd.exe' -Argument "/c $worldCmd" -WorkingDirectory $RepoRoot) `
    -Trigger $Trigger -Settings $Settings -Force | Out-Null

$provPart = if ($Provider) { "set `"UNFOLD_AI_PROVIDER=$Provider`" && " } else { '' }
$extCmd   = "${provPart}set `"UNFOLD_SITE=$SiteUrl`" && `"$ExtractPy`" -u `"$ExtractScript`""
Register-ScheduledTask -TaskName 'Unfold-ExtractorWorker' `
    -Action (New-ScheduledTaskAction -Execute 'cmd.exe' -Argument "/c $extCmd" -WorkingDirectory $RepoRoot) `
    -Trigger $Trigger -Settings $Settings -Force | Out-Null

Write-Host "Registered scheduled tasks: $($TaskNames -join ', ') (Site: $SiteUrl)"
Write-Host "Start them now with: Start-ScheduledTask -TaskName Unfold-WorldWorker; Start-ScheduledTask -TaskName Unfold-ExtractorWorker"

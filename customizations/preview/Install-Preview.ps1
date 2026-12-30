#Requires -Version 7.0
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('Install','Restore')][string]$Action,
    [Parameter(Mandatory)][string]$InstallRoot,
    [string]$ModelConfig,
    [string]$DeploymentId,
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$install = (Resolve-Path -LiteralPath $InstallRoot).ProviderPath
$backups = Join-Path $install '.custom-strata/preview'
$features = @('Context','Browser','Api')

function Read-Json($Path) { Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json -AsHashtable }
function Hash($Path) { (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant() }
function Write-Atomic($Path, [byte[]]$Bytes) {
    $temp = "$Path.$([guid]::NewGuid().ToString('N')).tmp"
    try {
        [IO.File]::WriteAllBytes($temp, $Bytes)
        [IO.File]::Move($temp, $Path, $true)
    } finally { if ([IO.File]::Exists($temp)) { [IO.File]::Delete($temp) } }
}
function Write-Json($Path, $Value) {
    Write-Atomic $Path ([Text.Encoding]::UTF8.GetBytes(($Value | ConvertTo-Json -Depth 100)))
}
function Assert-Closed($ModelExe = $null) {
    $prefix = $install.TrimEnd('\') + '\'
    $active = Get-Process -ErrorAction SilentlyContinue | Where-Object {
        $_.Path -and ($_.Path.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) -or $_.Path -eq $ModelExe)
    }
    if ($active) { throw 'Close this Strata installation and unload the selected model first.' }
}
function Check-Payload {
    $checksums = Join-Path $PSScriptRoot 'payload.sha256'
    $prefix = $PSScriptRoot.TrimEnd('\') + '\'
    foreach ($line in Get-Content -LiteralPath $checksums) {
        if ($line -notmatch '^([a-f0-9]{64})  (.+)$') { throw 'Invalid payload checksum manifest.' }
        $digest = $Matches[1]
        $relative = $Matches[2]
        $target = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot $relative))
        if (!$target.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) -or (Hash $target) -ne $digest) {
            throw "Payload verification failed for $relative."
        }
    }
}
function Restore-Preview($Backup, $Record) {
    $journal = Join-Path $Backup 'deployment.json'
    $original = Join-Path $Backup 'model-original.json'
    if ((Hash $original) -ne $Record.originalHash) { throw 'The settings backup failed checksum verification.' }
    $before = Read-Json $original
    $currentHash = Hash $Record.config
    $current = Read-Json $Record.config
    if ($currentHash -ne $Record.originalHash -and
        ($current.exe -ne $Record.engine -or $current.vision.exe -ne $Record.reader)) {
        throw 'The model executables changed after installation. Review the saved settings backup.'
    }
    if ($Record.hostDeployment) {
        $hostTool = Join-Path $Backup 'customizations/CustomStrata.ps1'
        & $hostTool -Action Restore -InstallRoot $install -DeploymentId $Record.hostDeployment -DryRun
    }
    if ($DryRun) { 'Rollback verified.'; return }
    Assert-Closed $Record.engine
    if ($Record.hostDeployment) {
        & $hostTool -Action Restore -InstallRoot $install -DeploymentId $Record.hostDeployment
    }
    if ($currentHash -ne $Record.originalHash) {
        if ($currentHash -eq $Record.appliedHash) {
            Write-Atomic $Record.config ([IO.File]::ReadAllBytes($original))
        } else {
            $current.exe = $before.exe
            $current.vision.exe = $before.vision.exe
            if ($before.vision.Contains('video')) { $current.vision.video = $before.vision.video }
            else { $current.vision.Remove('video') }
            Write-Json $Record.config $current
        }
    }
    $restored = Read-Json $Record.config
    if ($restored.exe -ne $before.exe -or $restored.vision.exe -ne $before.vision.exe) { throw 'Model settings restoration failed.' }
    $Record.status = 'Restored'
    Write-Json $journal $Record
    'Previous Strata files and model settings restored.'
}

if ($Action -eq 'Restore') {
    if ($DeploymentId -notmatch '^[a-f0-9]{32}$') { throw 'Supply the preview deployment ID printed at installation.' }
    $backup = Join-Path $backups $DeploymentId
    $record = Read-Json (Join-Path $backup 'deployment.json')
    if ($record.status -eq 'Restored') { 'Already restored.'; return }
    Restore-Preview $backup $record
    return
}

if (!$ModelConfig) { throw 'Supply -ModelConfig with your prepared Qwen4 GGUF model settings file.' }
if (!(Get-Command git, ffmpeg, ffprobe, nvidia-smi -ErrorAction Stop)) { throw 'Git, FFmpeg and NVIDIA tools must be on PATH.' }
Check-Payload
$config = (Resolve-Path -LiteralPath $ModelConfig).ProviderPath
$cfg = Read-Json $config
$nativeAt = [array]::IndexOf($cfg.args, '--native')
if ($cfg.arch -ne 'qwen4exp_q4_lite' -or $nativeAt -lt 0 -or $cfg.args[$nativeAt + 1] -notlike '*.gguf' -or
    !$cfg.vision.exe -or !$cfg.vision.mmproj) {
    throw 'Select a prepared CUDA Qwen4 GGUF model with picture reading configured.'
}
$cards = if ($null -eq $cfg.gpu) { @(0) } else { @($cfg.gpu) }
if (@($cards).Count -ne 1 -or $cards[0] -notmatch '^\d+$' -or $cfg.gpu_none -or $cfg.backend -in 'hip','sycl','metal') {
    throw 'This preview requires a single compatible NVIDIA GPU.'
}
$card = [regex]::Escape([string]$cards[0])
$gpu = nvidia-smi --query-gpu=index,compute_cap --format=csv,noheader,nounits
if ($LASTEXITCODE -ne 0 -or !($gpu -match "^\s*$card,\s*8\.6\s*$")) { throw 'This binary preview requires NVIDIA compute capability 8.6.' }
Assert-Closed $cfg.exe

$id = [guid]::NewGuid().ToString('N')
$backup = Join-Path $backups $id
$engineDir = Join-Path $backup 'engine/0.1.96-crc-preview.1'
$engine = Join-Path $engineDir 'strata.exe'
$reader = Join-Path $engineDir 'strata-vision.exe'
$hostTool = Join-Path $PSScriptRoot 'customizations/CustomStrata.ps1'
$manifest = Read-Json (Join-Path $PSScriptRoot 'customizations/manifest.json')
$patch = Join-Path $PSScriptRoot ('customizations/' + $manifest.context.patch)
$tempRoot = [IO.Path]::GetTempPath()
$stage = Join-Path $tempRoot "strata-crc-preview-$id"
New-Item -ItemType Directory -Path $stage | Out-Null
try {
    foreach ($name in 'host','control','build.json') {
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot "payload/$name") -Destination $stage -Recurse
    }
    $harness = Join-Path $stage 'harness'
    $needed = @('BUNDLE.json') + @($manifest.context.files.path) + @($manifest.context.files.packageFile)
    foreach ($relative in $needed) {
        $target = Join-Path $harness $relative
        New-Item -ItemType Directory -Path (Split-Path -Parent $target) -Force | Out-Null
        Copy-Item -LiteralPath (Join-Path (Join-Path $install 'harness') $relative) -Destination $target
    }
    & git -c core.autocrlf=false -c core.eol=lf -C $harness apply --check -- $patch
    if ($LASTEXITCODE -ne 0) { throw 'The installed Harness differs from the supported stock bundle.' }
    & git -c core.autocrlf=false -c core.eol=lf -C $harness apply -- $patch
    if ($LASTEXITCODE -ne 0) { throw 'Could not stage the Harness patch.' }
    $apply = @{InstallRoot=$install; StageRoot=$stage; Feature=$features}
    & $hostTool -Action Apply @apply -DryRun
    if ($DryRun) { return }

    $originalHash = Hash $config
    New-Item -ItemType Directory -Path $engineDir -Force | Out-Null
    Copy-Item -Path (Join-Path $PSScriptRoot 'engine/*') -Destination $engineDir -Recurse
    foreach ($file in Get-ChildItem -LiteralPath $engineDir -File) {
        if ((Hash $file.FullName) -ne (Hash (Join-Path $PSScriptRoot "engine/$($file.Name)"))) { throw 'Copied engine files failed verification.' }
    }
    $geometry = & $engine --geometry
    if ($LASTEXITCODE -ne 0 -or $geometry -ne 'q4_lite') { throw 'The preview engine could not start.' }
    & $reader --version | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'The preview vision executable could not start.' }
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'customizations') -Destination $backup -Recurse
    Copy-Item -LiteralPath $PSCommandPath -Destination $backup
    Copy-Item -LiteralPath $config -Destination (Join-Path $backup 'model-original.json')
    if ((Hash (Join-Path $backup 'model-original.json')) -ne $originalHash) { throw 'The model settings backup failed verification.' }
    $cfg = Read-Json (Join-Path $backup 'model-original.json')
    $cfg.exe = $engine
    $cfg.vision.exe = $reader
    $cfg.vision.video = $true
    $configBytes = [Text.Encoding]::UTF8.GetBytes(($cfg | ConvertTo-Json -Depth 100))
    $record = [ordered]@{
        status='Prepared'; config=$config; originalHash=$originalHash; engine=$engine; reader=$reader
        appliedHash=[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($configBytes)).ToLowerInvariant()
        hostDeployment=$null
    }
    $journal = Join-Path $backup 'deployment.json'
    Write-Json $journal $record
    "Preview deployment ID $id"
    try {
        & $hostTool -Action Apply @apply | ForEach-Object {
            if ($_ -match '^Deployment ID ([a-f0-9]{32})$') {
                $record.hostDeployment = $Matches[1]
                Write-Json $journal $record
            }
        }
        if (!$record.hostDeployment) { throw 'The host deployment did not record an ID.' }
        if ((Hash $config) -ne $originalHash) { throw 'The model settings changed during installation.' }
        Write-Atomic $config $configBytes
        if ((Hash $config) -ne $record.appliedHash) { throw 'Model settings activation failed checksum verification.' }
        $record.status = 'Applied'
        Write-Json $journal $record
    } catch {
        if ($record.hostDeployment) {
            & $hostTool -Action Restore -InstallRoot $install -DeploymentId $record.hostDeployment
        }
        if ((Hash $config) -eq $record.appliedHash) {
            Write-Atomic $config ([IO.File]::ReadAllBytes((Join-Path $backup 'model-original.json')))
        }
        throw
    }
    'Preview installed. Start Strata and load the selected model.'
} finally {
    $resolved = (Resolve-Path -LiteralPath $stage).ProviderPath
    if ($resolved -ceq (Join-Path $tempRoot "strata-crc-preview-$id")) { Remove-Item -LiteralPath $resolved -Recurse -Force }
}

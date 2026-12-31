#Requires -Version 7.0
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('Test','Build','Apply','Restore')][string]$Action,
    [Parameter(Mandatory)][string]$InstallRoot,
    [ValidateSet('Context','Browser','Api')][string[]]$Feature,
    [string]$StageRoot,
    [string]$DeploymentId,
    [switch]$DryRun,
    [switch]$SkipTypecheck
)

$ErrorActionPreference = 'Stop'
$manifest = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'manifest.json') -Raw | ConvertFrom-Json
$repo = Split-Path -Parent $PSScriptRoot
$install = (Resolve-Path -LiteralPath $InstallRoot).ProviderPath
$harness = Join-Path $install 'harness'
$hostDir = Join-Path $install 'host'
$patch = Join-Path $PSScriptRoot $manifest.context.patch

function Read-Json($Path) { Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json }
function Hash($Path) { (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant() }
function Existing-Hash($Path) {
    if (!(Test-Path -LiteralPath $Path)) { return $null }
    if (!(Test-Path -LiteralPath $Path -PathType Leaf)) { throw "Expected a file at $Path." }
    Hash $Path
}
function Write-Json($Value, $Path) {
    $temp = "$Path.$([guid]::NewGuid()).tmp"
    try {
        $Value | ConvertTo-Json -Depth 16 | Set-Content -LiteralPath $temp -Encoding utf8
        [IO.File]::Move($temp, $Path, $true)
    } finally { if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp } }
}
function Move-Directory($From, $To) {
    $fromPath = (Resolve-Path -LiteralPath $From).ProviderPath
    foreach ($path in @($fromPath, [IO.Path]::GetFullPath($To))) {
        if (!$path.StartsWith($install.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)) { throw "Unsafe deployment move $path" }
    }
    [IO.Directory]::Move($fromPath, $To)
}
function Assert-Closed {
    $active = Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith($install.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase) }
    if ($active) { throw 'Close Strata and its bundled processes before applying or restoring.' }
}
function Get-TreeHashes($Directory) {
    $base = (Resolve-Path -LiteralPath $Directory).ProviderPath
    $list = Get-ChildItem -LiteralPath $base -File -Recurse -Force | Sort-Object FullName
    foreach ($file in $list) { "$($file.FullName.Substring($base.Length + 1)) $(Hash $file.FullName)" }
}
function Check-Tree($Directory, $Expected) {
    if (!(Test-Path -LiteralPath $Directory -PathType Container)) { return $false }
    return ((Get-TreeHashes $Directory) -join "`n") -ceq ($Expected -join "`n")
}
function Replace-File($From, $To) {
    $temp = "$To.$([guid]::NewGuid()).tmp"
    try {
        Copy-Item -LiteralPath $From -Destination $temp
        [IO.File]::Move($temp, $To, $true)
    } finally { if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp } }
}
function Set-HostFiles($Source, $Current, $Desired) {
    # The entries are relative paths and SHA-256 digests from verified host trees.
    foreach ($entry in $Desired) {
        if ($entry -cin $Current) { continue }
        $relative = $entry.Substring(0, $entry.Length - 65)
        $target = Join-Path $hostDir $relative
        $null = New-Item -Path (Split-Path -Parent $target) -ItemType Directory -Force
        Replace-File (Join-Path $Source $relative) $target
    }
    $desiredPaths = @($Desired | ForEach-Object { $_.Substring(0, $_.Length - 65) })
    foreach ($entry in $Current) {
        $relative = $entry.Substring(0, $entry.Length - 65)
        if ($relative -notin $desiredPaths) { Remove-Item -LiteralPath (Join-Path $hostDir $relative) -Force }
    }
}
function Assert-RegularHostTree {
    $items = @(Get-Item -LiteralPath $hostDir -Force) + @(Get-ChildItem -LiteralPath $hostDir -Recurse -Force)
    if ($items | Where-Object { $_.Attributes -band [IO.FileAttributes]::ReparsePoint }) {
        throw 'Cannot replace host files through a symbolic link or junction.'
    }
}
function Check-Harness($Directory) {
    $bundle = Join-Path $Directory 'BUNDLE.json'
    if (!(Test-Path -LiteralPath $bundle)) { return 'Target missing' }
    if ((Read-Json $bundle).commit -ne $manifest.harnessCommit) { return 'Unsupported version' }
    $states = @()
    foreach ($file in $manifest.context.files) {
        $target = Join-Path $Directory $file.path
        $meta = Join-Path $Directory $file.packageFile
        if (!(Test-Path -LiteralPath $target) -or !(Test-Path -LiteralPath $meta)) { return 'Target missing' }
        if ((Read-Json $meta).version -ne $file.version) { return 'Unsupported version' }
        $digest = Hash $target
        if ($digest -eq $file.beforeSha256) { $states += 'Compatible' }
        elseif ($digest -eq $file.afterSha256) { $states += 'Already applied' }
        else { return 'Conflict' }
    }
    if (@($states | Select-Object -Unique).Count -ne 1) { return 'Conflict' }
    $argsForGit = @('--check')
    if ($states[0] -eq 'Already applied') { $argsForGit += '--reverse' }
    $diagnostic = & git -c core.autocrlf=false -c core.eol=lf -C $Directory apply @argsForGit -- $patch 2>&1
    if ($diagnostic) { Write-Verbose ($diagnostic -join "`n") }
    if ($LASTEXITCODE -ne 0) { return 'Conflict' }
    return $states[0]
}

# A recorded file names its directory in the installation. Records from before the Api feature are Harness files.
function Get-Target($File, $Base = $install) { Join-Path (Join-Path $Base $(if ($File.root) { $File.root } else { 'harness' })) $File.path }
# The installer ships these files with LF endings; a Windows checkout has CRLF.
function Get-SourceBytes($File) {
    $latin = [Text.Encoding]::Latin1
    , $latin.GetBytes($latin.GetString([IO.File]::ReadAllBytes((Join-Path $repo $File.source))).Replace("`r`n", "`n"))
}
function Check-Api {
    $states = @()
    foreach ($file in $manifest.api.files) {
        $target = Get-Target $file
        $digest = Existing-Hash $target
        if ($null -eq $digest -and $null -ne $file.beforeSha256) { return 'Target missing' }
        if ($digest -eq $file.beforeSha256) { $states += 'Compatible' }
        elseif ($digest -eq [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData((Get-SourceBytes $file)))) {
            # The official updater can leave an added CRC module beside the restored stock files.
            if ($null -ne $file.beforeSha256) { $states += 'Already applied' }
        }
        else { return 'Conflict' }
    }
    if (@($states | Select-Object -Unique).Count -ne 1) { return 'Conflict' }
    return @($states)[0]
}

$hostPackage = Join-Path $hostDir 'package.json'
$version = if (Test-Path -LiteralPath $hostPackage) { (Read-Json $hostPackage).version } else { 'unknown' }
$exe = Join-Path $install 'strata-desktop.exe'
$harnessStatus = Check-Harness $harness
$versionStatus = if ($version -eq $manifest.strataVersion -and (Test-Path -LiteralPath $exe)) { 'Compatible' } else { 'Unsupported version' }
if ($Action -eq 'Test') {
    $browser = if ($versionStatus -eq 'Compatible' -and (Test-Path -LiteralPath (Join-Path $hostDir '.strata-detachable-browser'))) { 'Already applied' } else { $versionStatus }
    [pscustomobject]@{ StrataVersion = $version; RequiredVersion = $manifest.strataVersion; Browser = $browser; Context = $(if ($versionStatus -eq 'Compatible') { $harnessStatus } else { $versionStatus }); HarnessPatch = $harnessStatus; Api = $(if ($versionStatus -eq 'Compatible') { Check-Api } else { $versionStatus }) }
    return
}

if ($Action -in 'Build','Apply' -and !$Feature) { throw 'Select Context, Browser, Api, or several with -Feature.' }
if ($Action -in 'Build','Apply' -and !$StageRoot) { throw 'Supply -StageRoot.' }
if ($Action -eq 'Build') {
    if (Test-Path -LiteralPath $StageRoot) { throw 'Choose a new stage directory.' }
    if ($Feature -contains 'Context' -and $harnessStatus -ne 'Compatible') { throw "Harness patch: $harnessStatus" }
    if ($Feature -contains 'Api' -and (Check-Api) -ne 'Compatible') { throw "Server files: $(Check-Api)" }
    $stage = [IO.Path]::GetFullPath($StageRoot)
    if ($stage.StartsWith($install.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Stage outside the Strata installation.' }
    if ($DryRun) { return }
    $sources = @('app/host', 'customizations') + $(if ($Feature -contains 'Api') { @($manifest.api.files.source) })
    $changes = git -C $repo status --porcelain -- @sources
    if ($LASTEXITCODE -ne 0 -or $changes) { throw 'Commit the host, server and customization sources before building a deployable stage.' }
    $commit = git -C $repo rev-parse HEAD
    if ($LASTEXITCODE -ne 0) { throw 'Could not identify the source commit.' }
    fnm env --shell powershell | Out-String | Invoke-Expression
    fnm use 24
    if ($LASTEXITCODE -ne 0) { throw 'Install and select Node 24 using fnm.' }
    $source = Join-Path $repo 'app/host'
    Push-Location -LiteralPath $source
    try {
        npm.cmd ci
        if ($LASTEXITCODE -ne 0) { throw 'Dependency installation failed.' }
        if (!$SkipTypecheck) {
            npm.cmd run typecheck
            if ($LASTEXITCODE -ne 0) { throw 'Typecheck failed.' }
        }
        $previousBuildSuffix = $env:VITE_STRATA_APP_BUILD_SUFFIX
        try {
            $env:VITE_STRATA_APP_BUILD_SUFFIX = '-crc'
            npm.cmd run build
            if ($LASTEXITCODE -ne 0) { throw 'Host build failed.' }
        } finally { $env:VITE_STRATA_APP_BUILD_SUFFIX = $previousBuildSuffix }
    } finally { Pop-Location }
    $stageHost = Join-Path $stage 'host'
    $null = New-Item -Path $stageHost -ItemType Directory -Force
    foreach ($item in 'dist','server','package.json') { Copy-Item -LiteralPath (Join-Path $source $item) -Destination $stageHost -Recurse }
    if ($Feature -contains 'Browser') { New-Item -Path (Join-Path $stageHost '.strata-detachable-browser') -ItemType File | Out-Null }
    if ($Feature -contains 'Context') {
        $stageHarness = Join-Path $stage 'harness'
        & robocopy $harness $stageHarness /E /XJ /NFL /NDL /NJH /NJS /NP
        if ($LASTEXITCODE -ge 8) { throw 'Could not copy the Harness into staging.' }
        if ((Check-Harness $stageHarness) -ne 'Compatible') { throw 'The staged Harness originals failed verification.' }
        & git -c core.autocrlf=false -c core.eol=lf -C $stageHarness apply -- $patch
        if ($LASTEXITCODE -ne 0 -or (Check-Harness $stageHarness) -ne 'Already applied') { throw 'Staged dependency patch verification failed.' }
    }
    $apiFiles = @()
    if ($Feature -contains 'Api') {
        # These files are the repository's own, so the branch is their source and the manifest only pins the official original.
        $apiFiles = @(foreach ($file in $manifest.api.files) {
            $staged = Get-Target $file $stage
            $null = New-Item -Path (Split-Path -Parent $staged) -ItemType Directory -Force
            [IO.File]::WriteAllBytes($staged, (Get-SourceBytes $file))
            [pscustomobject]@{ root = $file.root; path = $file.path; beforeSha256 = $file.beforeSha256; afterSha256 = Hash $staged }
        })
    }
    Write-Json @{ version = $manifest.strataVersion; commit = $commit; features = $Feature; patchHash = Hash $patch; host = @(Get-TreeHashes $stageHost); api = $apiFiles } (Join-Path $stage 'build.json')
    return
}

if ($version -ne 'unknown' -and $versionStatus -ne 'Compatible') { throw "Installed Strata $version is incompatible. Expected $($manifest.strataVersion)." }
if (!(Test-Path -LiteralPath $exe)) { throw 'The installed desktop executable is missing.' }
$backupRoot = Join-Path $install ".custom-strata\$($manifest.strataVersion)"

function Restore-Deployment($Backup, $Journal) {
    if ((Hash $exe) -ne $Journal.desktopHash) { throw 'The desktop executable changed since deployment.' }
    $originalHost = Join-Path $Backup 'host-original'
    if ($Journal.hostInPlace) {
        $originalHost = Join-Path $Backup 'host-original-in-place'
        Assert-RegularHostTree
        if (!(Check-Tree $originalHost $Journal.beforeHost)) { throw 'Original host backup failed verification.' }
        $currentHost = @(Get-TreeHashes $hostDir)
        if ($Journal.status -eq 'Prepared') {
            if ($currentHost | Where-Object { $_ -cnotin $Journal.beforeHost -and $_ -cnotin $Journal.afterHost }) { throw 'The current host contains files outside the recorded deployment.' }
        } elseif (!(Check-Tree $hostDir $(if ($Journal.status -eq 'Restored') { $Journal.beforeHost } else { $Journal.afterHost }))) {
            throw 'The current host differs from the recorded deployment.'
        }
    } elseif (Test-Path -LiteralPath $originalHost) {
        if (!(Check-Tree $originalHost $Journal.beforeHost)) { throw 'Original host backup failed verification.' }
        if ((Test-Path -LiteralPath $hostDir) -and !(Check-Tree $hostDir $Journal.afterHost)) { throw 'The current host differs from the deployed host.' }
    } elseif (!(Check-Tree $hostDir $Journal.beforeHost)) { throw 'The original host is missing.' }
    foreach ($file in $Journal.files) {
        $saved = Join-Path (Join-Path $Backup 'files') $file.path
        if ((Existing-Hash $saved) -ne $file.beforeSha256) { throw "Backup failed verification for $($file.path)." }
        if ((Existing-Hash (Get-Target $file)) -notin @($file.beforeSha256, $file.afterSha256)) { throw "The current dependency differs from the recorded files: $($file.path)." }
    }
    if ($DryRun) { return }
    if ($Journal.hostInPlace -and $Journal.status -eq 'Applied') {
        $Journal.status = 'Prepared'
        Write-Json $Journal (Join-Path $Backup 'deployment.json')
    }
    foreach ($file in $Journal.files) {
        $target = Get-Target $file
        if ((Existing-Hash $target) -eq $file.beforeSha256) { continue }
        if ($null -eq $file.beforeSha256) { Remove-Item -LiteralPath $target -Force }
        else { Replace-File (Join-Path (Join-Path $Backup 'files') $file.path) $target }
    }
    if ($Journal.hostInPlace) {
        Set-HostFiles $originalHost $currentHost $Journal.beforeHost
    } elseif (Test-Path -LiteralPath $originalHost) {
        if (Test-Path -LiteralPath $hostDir) { Move-Directory $hostDir (Join-Path $Backup ('host-removed-' + [guid]::NewGuid())) }
        Move-Directory $originalHost $hostDir
    }
    if (!(Check-Tree $hostDir $Journal.beforeHost)) { throw 'Host restoration failed verification.' }
    foreach ($file in $Journal.files) { if ((Existing-Hash (Get-Target $file)) -ne $file.beforeSha256) { throw "Restored file failed verification: $($file.path)." } }
    $Journal.status = 'Restored'
    Write-Json $Journal (Join-Path $Backup 'deployment.json')
}

if ($Action -eq 'Restore') {
    if ($DeploymentId -notmatch '^[0-9a-f]{32}$') { throw 'Supply a recorded deployment ID.' }
    $backup = Join-Path $backupRoot $DeploymentId
    $journal = Read-Json (Join-Path $backup 'deployment.json')
    if ($journal.version -ne $manifest.strataVersion) { throw 'This backup is from a different application version.' }
    if (!$DryRun) { Assert-Closed }
    Restore-Deployment $backup $journal
    return
}

if ($versionStatus -ne 'Compatible') { throw 'The installation is incomplete or unsupported.' }
$stage = (Resolve-Path -LiteralPath $StageRoot).ProviderPath
$build = Read-Json (Join-Path $stage 'build.json')
$stageHost = Join-Path $stage 'host'
if ($build.version -ne $version -or (($build.features | Sort-Object) -join ',') -ne (($Feature | Sort-Object) -join ',')) { throw 'Build this version with exactly the features selected for deployment.' }
if (!(Check-Tree $stageHost $build.host) -or $build.patchHash -ne (Hash $patch)) { throw 'The staged build failed verification.' }
$files = @()
$retainedApi = @()
if ($Feature -contains 'Context') {
    if ($harnessStatus -notin 'Compatible','Already applied' -or (Check-Harness (Join-Path $stage 'harness')) -ne 'Already applied') { throw "Harness patch verification failed: $harnessStatus" }
    $files = @($manifest.context.files)
}
if ($Feature -contains 'Api') {
    $expectedApi = @($manifest.api.files | ForEach-Object { "$($_.root)/$($_.path) $($_.beforeSha256)" } | Sort-Object)
    $stagedApi = @($build.api | ForEach-Object { "$($_.root)/$($_.path) $($_.beforeSha256)" } | Sort-Object)
    if (($expectedApi -join "`n") -cne ($stagedApi -join "`n")) { throw 'The staged API file list does not match the manifest.' }
    foreach ($file in $build.api) {
        if ((Hash (Get-Target $file $stage)) -ne $file.afterSha256) { throw 'The staged server files failed verification.' }
        $installedHash = Existing-Hash (Get-Target $file)
        if ($installedHash -notin @($file.beforeSha256, $file.afterSha256)) { throw "The installed file differs from the supported version: $($file.path)." }
        # Keep an exact-match, pre-existing added file out of the transaction so rollback preserves it.
        if ($null -ne $file.beforeSha256 -or $installedHash -ne $file.afterSha256) { $files += $file }
        else { $retainedApi += $file }
    }
}
$pending = @($files | Where-Object { (Existing-Hash (Get-Target $_)) -ne $_.afterSha256 })
if ((Check-Tree $hostDir $build.host) -and !$pending.Count) { Write-Output 'Already applied'; return }
if ($pending.Count -ne $files.Count) { throw 'Restore or finish the existing deployment first.' }
if (Test-Path -LiteralPath $backupRoot -PathType Container) {
    $active = Get-ChildItem -LiteralPath $backupRoot -Directory | ForEach-Object {
        $record = Join-Path $_.FullName 'deployment.json'
        if ((Test-Path -LiteralPath $record) -and (Read-Json $record).status -in 'Prepared','Applied') { $_.Name }
    }
    if ($active) { throw "Restore the existing deployment before changing features: $($active -join ', ')" }
}
if ($DryRun) { Write-Output 'Compatible'; return }
Assert-Closed
$id = [guid]::NewGuid().ToString('N')
$backup = Join-Path $backupRoot $id
$null = New-Item -Path $backup -ItemType Directory -Force
$incoming = Join-Path $backup 'host-incoming'
Copy-Item -LiteralPath $stageHost -Destination $incoming -Recurse
if (!(Check-Tree $incoming $build.host)) { throw 'Host copy failed verification.' }
foreach ($file in $files) {
    if ($null -eq $file.beforeSha256) { continue }
    $saved = Join-Path (Join-Path $backup 'files') $file.path
    $null = New-Item -Path (Split-Path -Parent $saved) -ItemType Directory -Force
    Copy-Item -LiteralPath (Get-Target $file) -Destination $saved
    if ((Hash $saved) -ne $file.beforeSha256) { throw 'Dependency backup failed verification.' }
}
$journal = [pscustomobject]@{ version = $version; desktopHash = Hash $exe; commit = $build.commit; patchHash = $build.patchHash; features = $Feature; files = $files; time = (Get-Date).ToUniversalTime().ToString('o'); status = 'Prepared'; beforeHost = @(Get-TreeHashes $hostDir); afterHost = @($build.host); hostInPlace = $false }
$journalPath = Join-Path $backup 'deployment.json'
Write-Json $journal $journalPath
Write-Output "Deployment ID $id"
try {
    foreach ($file in $files) { Replace-File (Get-Target $file $stage) (Get-Target $file) }
    $originalHost = Join-Path $backup 'host-original'
    try { Move-Directory $hostDir $originalHost }
    catch {
        # A Windows directory handle can deny renaming the root while allowing file replacements.
        if ($_.Exception.InnerException.HResult -ne -2147024864) { throw }
        Assert-RegularHostTree
        $copy = Join-Path $backup 'host-original-in-place'
        Copy-Item -LiteralPath $hostDir -Destination $copy -Recurse
        if (!(Check-Tree $copy $journal.beforeHost)) { throw 'Original host backup failed verification.' }
        $journal.hostInPlace = $true
        Write-Json $journal $journalPath
        Set-HostFiles $incoming $journal.beforeHost $journal.afterHost
    }
    if (!$journal.hostInPlace) { Move-Directory $incoming $hostDir }
    $verifiedFiles = $files + $retainedApi
    if (!(Check-Tree $hostDir $journal.afterHost) -or ($Feature -contains 'Context' -and (Check-Harness $harness) -ne 'Already applied') -or ($verifiedFiles | Where-Object { (Existing-Hash (Get-Target $_)) -ne $_.afterSha256 })) { throw 'Deployed files failed verification.' }
    $journal.status = 'Applied'
    Write-Json $journal $journalPath
} catch {
    $failure = $_
    Restore-Deployment $backup $journal
    throw $failure
}

[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$OriginalHarness,
    [Parameter(Mandatory)][string]$OriginalControl,
    [Parameter(Mandatory)][string]$StageRoot
)
$ErrorActionPreference = 'Stop'
$script = Join-Path $PSScriptRoot 'CustomStrata.ps1'
$manifest = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'manifest.json') -Raw | ConvertFrom-Json
$root = Join-Path ([IO.Path]::GetTempPath()) ('strata-deployment-test-' + [guid]::NewGuid())
$install = Join-Path $root 'install'
$harness = Join-Path $install 'harness'
$null = New-Item -Path (Join-Path $install 'host'), $harness -ItemType Directory -Force
$hostPackage = Join-Path $install 'host/package.json'
Set-Content -LiteralPath $hostPackage -Value "{`"version`":`"$($manifest.strataVersion)`"}" -Encoding utf8
Set-Content -LiteralPath (Join-Path $install 'strata-desktop.exe') -Value 'Deployment test sentinel' -Encoding utf8
foreach ($file in @('BUNDLE.json') + @($manifest.context.files.path) + @($manifest.context.files.packageFile)) {
    $destination = Join-Path $harness $file
    $null = New-Item -Path (Split-Path -Parent $destination) -ItemType Directory -Force
    Copy-Item -LiteralPath (Join-Path $OriginalHarness $file) -Destination $destination
}
foreach ($file in $manifest.api.files) {
    if ($null -eq $file.beforeSha256) { continue }
    $destination = Join-Path (Join-Path $install $file.root) $file.path
    $null = New-Item -Path (Split-Path -Parent $destination) -ItemType Directory -Force
    Copy-Item -LiteralPath (Join-Path $OriginalControl $file.path) -Destination $destination
}
function Verify($Expected) {
    $report = & $script -Action Test -InstallRoot $install
    if ($report.HarnessPatch -ne $Expected) { throw "Expected $Expected, got $($report.HarnessPatch)" }
    if ($Expected -in 'Compatible','Already applied' -and $report.Api -ne $Expected) { throw "Expected server files $Expected, got $($report.Api)" }
}
function Deploy {
    $result = & $script -Action Apply -InstallRoot $install -StageRoot $StageRoot -Feature Context,Browser,Api
    if ($result -notmatch '^Deployment ID ([0-9a-f]{32})$') { throw "Unexpected deploy result $result" }
    return $result.Substring('Deployment ID '.Length)
}
try {
    Verify 'Compatible'
    $id = Deploy
    Verify 'Already applied'
    $again = & $script -Action Apply -InstallRoot $install -StageRoot $StageRoot -Feature Context,Browser,Api
    if ($again -ne 'Already applied') { throw 'Application is not idempotent.' }
    & $script -Action Restore -InstallRoot $install -DeploymentId $id -DryRun
    & $script -Action Restore -InstallRoot $install -DeploymentId $id
    Verify 'Compatible'
    $id = Deploy
    Verify 'Already applied'
    # Recreate the on-disk state left by interruption between the two host moves.
    $backup = Join-Path $install ".custom-strata/$($manifest.strataVersion)/$id"
    $hostPath = (Resolve-Path -LiteralPath (Join-Path $install 'host')).ProviderPath
    if (!$hostPath.StartsWith($root + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Unsafe test fixture path.' }
    [IO.Directory]::Move($hostPath, (Join-Path $backup 'host-incoming'))
    & $script -Action Restore -InstallRoot $install -DeploymentId $id
    Verify 'Compatible'
    # Deny replacement of the second dependency after the first has been written.
    $blockedTarget = Join-Path $harness $manifest.context.files[1].path
    $blocked = [IO.File]::Open($blockedTarget, 'Open', 'Read', 'Read')
    $failed = $false
    try { $null = Deploy }
    catch { $failed = $true }
    finally { $blocked.Dispose() }
    if (!$failed) { throw 'The deliberate deployment failure did not occur.' }
    Verify 'Compatible'
    if (!(Test-Path -LiteralPath $hostPackage)) { throw 'Rollback did not preserve the host.' }
    $previousDirectory = [Environment]::CurrentDirectory
    [Environment]::CurrentDirectory = $hostPath
    try {
        $id = Deploy
        Verify 'Already applied'
        $journalPath = Join-Path $install ".custom-strata/$($manifest.strataVersion)/$id/deployment.json"
        $journal = Get-Content -LiteralPath $journalPath -Raw | ConvertFrom-Json
        if (!$journal.hostInPlace) { throw 'The deployment did not handle the locked host directory in place.' }
        & $script -Action Restore -InstallRoot $install -DeploymentId $id -DryRun
        & $script -Action Restore -InstallRoot $install -DeploymentId $id
        Verify 'Compatible'
        $id = Deploy
        # Recreate an interrupted in-place deployment with a mix of old and new files.
        $journalPath = Join-Path $install ".custom-strata/$($manifest.strataVersion)/$id/deployment.json"
        $journal = Get-Content -LiteralPath $journalPath -Raw | ConvertFrom-Json
        $journal.status = 'Prepared'
        $journal | ConvertTo-Json -Depth 16 | Set-Content -LiteralPath $journalPath
        Remove-Item -LiteralPath (Join-Path $hostPath '.strata-detachable-browser')
        & $script -Action Restore -InstallRoot $install -DeploymentId $id
        Verify 'Compatible'
    } finally { [Environment]::CurrentDirectory = $previousDirectory }
    $server = Join-Path (Join-Path $install $manifest.api.files[0].root) $manifest.api.files[0].path
    $original = [IO.File]::ReadAllBytes($server)
    Add-Content -LiteralPath $server -Value '# changed file'
    if ((& $script -Action Test -InstallRoot $install).Api -ne 'Conflict') { throw 'A changed server file was not reported.' }
    $failed = $false
    try { $null = Deploy } catch { $failed = $true }
    if (!$failed) { throw 'A changed server file was replaced.' }
    [IO.File]::WriteAllBytes($server, $original)
    Verify 'Compatible'
    $added = $manifest.api.files | Where-Object { $null -eq $_.beforeSha256 } | Select-Object -First 1
    $addedFile = Join-Path (Join-Path $install $added.root) $added.path
    Copy-Item -LiteralPath (Join-Path (Join-Path $StageRoot $added.root) $added.path) -Destination $addedFile
    $addedHash = (Get-FileHash -LiteralPath $addedFile).Hash
    Verify 'Compatible'
    $id = Deploy
    Verify 'Already applied'
    & $script -Action Restore -InstallRoot $install -DeploymentId $id
    Verify 'Compatible'
    if ((Get-FileHash -LiteralPath $addedFile).Hash -ne $addedHash) { throw 'Restore changed a pre-existing CRC module.' }
    Add-Content -LiteralPath $addedFile -Value '# unexpected leftover'
    if ((& $script -Action Test -InstallRoot $install).Api -ne 'Conflict') { throw 'An unexpected leftover module was not reported.' }
    $blocked = $false
    try { $null = Deploy } catch { $blocked = $true }
    if (!$blocked) { throw 'An unexpected leftover module was replaced.' }
    Remove-Item -LiteralPath $addedFile
    $lastPackage = $manifest.context.files[-1]
    $target = Join-Path $harness $lastPackage.path
    Add-Content -LiteralPath $target -Value '// changed file'
    Verify 'Conflict'
    Remove-Item -LiteralPath $target
    Verify 'Target missing'
    Copy-Item -LiteralPath (Join-Path $OriginalHarness $lastPackage.path) -Destination $target
    Set-Content -LiteralPath (Join-Path $harness $lastPackage.packageFile) -Value '{"version":"0.0.0"}'
    Verify 'Unsupported version'
    Write-Output 'Deployment compatibility, application, idempotence, restore, interrupted deployment, rollback, and conflict checks passed.'
} finally {
    $absoluteRoot = (Resolve-Path -LiteralPath $root).ProviderPath
    $tempPrefix = [IO.Path]::GetTempPath().TrimEnd('\') + '\strata-deployment-test-'
    if ($absoluteRoot.StartsWith($tempPrefix, [StringComparison]::OrdinalIgnoreCase)) { Remove-Item -LiteralPath $absoluteRoot -Recurse -Force }
}

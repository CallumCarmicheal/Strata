#Requires -Version 7.0
param(
    [Parameter(Mandatory)][string]$StageRoot,
    [Parameter(Mandatory)][string]$EngineRoot,
    [Parameter(Mandatory)][string]$OutputDirectory
)

$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).ProviderPath
$stage = (Resolve-Path -LiteralPath $StageRoot).ProviderPath
$engine = (Resolve-Path -LiteralPath $EngineRoot).ProviderPath
$output = [IO.Path]::GetFullPath($OutputDirectory)
$customizations = Join-Path $repo 'customizations'
$manifest = Get-Content -LiteralPath (Join-Path $customizations 'manifest.json') -Raw | ConvertFrom-Json -AsHashtable
$name = "Strata-$($manifest.strataVersion)-crc-preview.1-windows-x64-cuda-sm86"
$bundle = Join-Path $output $name
$zip = "$bundle.zip"
if ((Test-Path -LiteralPath $bundle) -or (Test-Path -LiteralPath $zip) -or
    (Test-Path -LiteralPath (Join-Path $output 'SHA256SUMS.txt'))) { throw 'Choose a new output directory.' }

function Hash($Path) { (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant() }
function Read-Json($Path) { Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json -AsHashtable }
function Host-Hashes($Directory) {
    foreach ($file in Get-ChildItem -LiteralPath $Directory -Recurse -File -Force | Sort-Object FullName) {
        "$($file.FullName.Substring($Directory.Length + 1)) $(Hash $file.FullName)"
    }
}

$build = Read-Json (Join-Path $stage 'build.json')
$engineBuild = Read-Json (Join-Path $engine 'BUILD.json')
$stageHost = Join-Path $stage 'host'
$patch = Join-Path $customizations $manifest.context.patch
if ($build.version -ne $manifest.strataVersion -or (($build.features | Sort-Object) -join ',') -ne 'Api,Browser,Context' -or
    (Hash $patch) -ne $build.patchHash -or ((Host-Hashes $stageHost) -join "`n") -cne ($build.host -join "`n")) {
    throw 'The staged host or build manifest failed verification.'
}
if ($engineBuild.Arch -ne '86-real' -or $engineBuild.Geometry -ne 'q4_lite') { throw 'Expected an SM 8.6 Qwen4 engine bundle.' }
$engineFiles = @('strata.exe','strata-vision.exe','cublas64_13.dll','cublasLt64_13.dll','cudart64_13.dll','NVIDIA-CUDA-EULA.txt')
foreach ($file in $engineFiles) {
    $receipt = $engineBuild.Files | Where-Object Path -eq $file | Select-Object -First 1
    if (!$receipt -or (Hash (Join-Path $engine $file)) -ne $receipt.Sha256) { throw "Engine verification failed for $file." }
}

$payload = Join-Path $bundle 'payload'
$outHost = Join-Path $payload 'host'
$outEngine = Join-Path $bundle 'engine'
$outCustomizations = Join-Path $bundle 'customizations'
$licenses = Join-Path $bundle 'licenses'
New-Item -ItemType Directory -Force $payload,$outEngine,$outCustomizations,$licenses | Out-Null
Copy-Item -LiteralPath $stageHost -Destination $outHost -Recurse

# Public previews use the existing system-font fallback. The upstream desktop
# font files do not come with a redistribution grant in this checkout.
$fonts = Join-Path $outHost 'dist/fonts'
Get-ChildItem -LiteralPath $fonts -Filter 'GTWalsheimPro-*.woff2' -File | Remove-Item -Force
foreach ($stylesheet in Get-ChildItem -LiteralPath (Join-Path $outHost 'dist/assets') -Filter '*.css' -File) {
    $before = [IO.File]::ReadAllText($stylesheet.FullName)
    $after = [regex]::Replace($before, '@font-face\s*\{[^{}]*GTWalsheimPro-[^{}]*\}', '')
    if ($after -cne $before) { [IO.File]::WriteAllText($stylesheet.FullName, $after) }
}
$build.host = @(Host-Hashes $outHost)

foreach ($file in $manifest.api.files) {
    $entry = $build.api | Where-Object { $_.path -eq $file.path -and $_.root -eq $file.root } | Select-Object -First 1
    $relative = Join-Path $file.root $file.path
    $source = Join-Path $stage $relative
    if (!$entry -or (Hash $source) -ne $entry.afterSha256) { throw "Staged API file verification failed for $relative." }
    $target = Join-Path $payload $relative
    New-Item -ItemType Directory -Force (Split-Path -Parent $target) | Out-Null
    Copy-Item -LiteralPath $source -Destination $target
}
$build | ConvertTo-Json -Depth 20 | Set-Content -LiteralPath (Join-Path $payload 'build.json') -Encoding utf8

foreach ($file in $engineFiles + 'BUILD.json') { Copy-Item -LiteralPath (Join-Path $engine $file) -Destination $outEngine }
Copy-Item -LiteralPath (Join-Path $repo 'LICENSE') -Destination $bundle
Copy-Item -LiteralPath (Join-Path $repo 'tools/packaging/notices/strata-static-components.txt') -Destination $licenses
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'Install-Preview.ps1'),(Join-Path $PSScriptRoot 'README.md') -Destination $bundle
Copy-Item -LiteralPath (Join-Path $customizations 'CustomStrata.ps1'),(Join-Path $customizations 'manifest.json') -Destination $outCustomizations
$outPatch = Join-Path $outCustomizations $manifest.context.patch
New-Item -ItemType Directory -Force (Split-Path -Parent $outPatch) | Out-Null
Copy-Item -LiteralPath $patch -Destination $outPatch

$hostSource = Join-Path $repo 'app/host'
$lock = Read-Json (Join-Path $hostSource 'package-lock.json')
foreach ($relative in $lock.packages.Keys | Where-Object { $_ }) {
    $pkg = Join-Path $hostSource $relative
    if (!(Test-Path -LiteralPath $pkg)) { continue }
    foreach ($notice in Get-ChildItem -LiteralPath $pkg -File | Where-Object Name -Match '^(license|licence|notice|copying)([.-]|$)') {
        $dest = Join-Path $licenses (Join-Path "web/$relative" $notice.Name)
        New-Item -ItemType Directory -Force (Split-Path -Parent $dest) | Out-Null
        Copy-Item -LiteralPath $notice.FullName -Destination $dest
    }
}

$sourceCommit = git -C $repo rev-parse HEAD
if ($LASTEXITCODE -ne 0) { throw 'Could not identify release source.' }
@{releaseSource=$sourceCommit;hostSource=$build.commit;engineSource=$engineBuild.EngineCommit;visionSource=$engineBuild.ReaderCommit} |
    ConvertTo-Json | Set-Content -LiteralPath (Join-Path $bundle 'SOURCE.json') -Encoding utf8
$digests = foreach ($file in Get-ChildItem -LiteralPath $bundle -Recurse -File -Force | Sort-Object FullName) {
    "$(Hash $file.FullName)  $([IO.Path]::GetRelativePath($bundle, $file.FullName).Replace('\','/'))"
}
$digests | Set-Content -LiteralPath (Join-Path $bundle 'payload.sha256') -Encoding utf8
& tar -a -cf $zip -C $output $name
if ($LASTEXITCODE -ne 0) { throw 'Could not create the ZIP.' }
"$(Hash $zip)  $name.zip" | Set-Content -LiteralPath (Join-Path $output 'SHA256SUMS.txt') -Encoding ascii
Get-Item -LiteralPath $zip,(Join-Path $output 'SHA256SUMS.txt')

[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$BuildDirectory,
    [Parameter(Mandatory = $true)][string]$RecoveryDirectory,
    [string]$SourceCommit,
    [string]$RuntimeSourceRoot = 'E:\Disco\source'
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Get-PublishedFileHash {
    param([string]$Path)
    $stream = [IO.File]::OpenRead($Path)
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '') }
    finally { $sha.Dispose(); $stream.Dispose() }
}

$buildRoot = (Resolve-Path -LiteralPath $BuildDirectory).ProviderPath.TrimEnd('\')
$runtimeRoot = (Resolve-Path -LiteralPath $RuntimeSourceRoot).ProviderPath.TrimEnd('\')
$backupRoot = [IO.Path]::GetFullPath($RecoveryDirectory).TrimEnd('\')
$indexPath = Join-Path $buildRoot 'index.html'
if (-not (Test-Path -LiteralPath $indexPath -PathType Leaf)) { throw 'The build has no index.html.' }
if (Test-Path -LiteralPath $backupRoot) { throw 'Use a new recovery directory for each publication.' }

$destinations = @(
    @{ name = 'staged'; root = [IO.Path]::GetFullPath((Join-Path $runtimeRoot 'apps\disco-ui\dist')) },
    @{ name = 'served'; root = [IO.Path]::GetFullPath((Join-Path $runtimeRoot 'apps\disco-daemon\ui')) }
)
foreach ($destination in $destinations) {
    if ($buildRoot -eq $destination.root -or $buildRoot.StartsWith($destination.root + '\', [StringComparison]::OrdinalIgnoreCase)) {
        throw 'Publish from a separate, validated build directory.'
    }
    if (-not $destination.root.StartsWith($runtimeRoot + '\', [StringComparison]::OrdinalIgnoreCase)) {
        throw 'Destination escaped the runtime source root.'
    }
}

# Check all entry-point dependencies before replacing either installed entry.
$indexText = [IO.File]::ReadAllText($indexPath)
foreach ($match in [regex]::Matches($indexText, '(?:src|href)="(/ui/[^"?#]+)"')) {
    $asset = [IO.Path]::GetFullPath((Join-Path $buildRoot $match.Groups[1].Value.Substring(4)))
    if (-not $asset.StartsWith($buildRoot + '\', [StringComparison]::OrdinalIgnoreCase) -or -not (Test-Path -LiteralPath $asset -PathType Leaf)) {
        throw "Missing or invalid entry-point dependency: $($match.Groups[1].Value)"
    }
}
$gzipPath = $indexPath + '.gz'
if (Test-Path -LiteralPath $gzipPath) {
    $stream = [IO.File]::OpenRead($gzipPath)
    $gzip = [IO.Compression.GZipStream]::new($stream, [IO.Compression.CompressionMode]::Decompress)
    $reader = [IO.StreamReader]::new($gzip)
    try {
        if ($reader.ReadToEnd() -cne $indexText) { throw 'Compressed index.html does not match the uncompressed entry.' }
    }
    finally { $reader.Dispose(); $gzip.Dispose(); $stream.Dispose() }
}

function Set-PublishedFile {
    param([string]$Source, [string]$Target)
    $parent = [IO.Path]::GetDirectoryName($Target)
    New-Item -ItemType Directory -Path $parent -Force | Out-Null
    $temporary = Join-Path $parent ('.disco-publish-' + [guid]::NewGuid().ToString('N') + '.tmp')
    try {
        Copy-Item -LiteralPath $Source -Destination $temporary
        if (Test-Path -LiteralPath $Target) { [IO.File]::Replace($temporary, $Target, [NullString]::Value) }
        else { [IO.File]::Move($temporary, $Target) }
    }
    finally {
        if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Force }
    }
}

$files = @(Get-ChildItem -LiteralPath $buildRoot -File -Recurse -Force)
if ($files | Where-Object { $_.Attributes -band [IO.FileAttributes]::ReparsePoint }) {
    throw 'Linked files are not valid release artifacts.'
}
$changes = @()
$expected = @{}
foreach ($file in $files) {
    $relative = $file.FullName.Substring($buildRoot.Length + 1)
    $hash = Get-PublishedFileHash $file.FullName
    if ($expected.ContainsKey($relative)) { throw 'Duplicate file path in the release.' }
    $expected[$relative] = $hash
    foreach ($destination in $destinations) {
        $target = [IO.Path]::GetFullPath((Join-Path $destination.root $relative))
        if (-not $target.StartsWith($destination.root + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Asset escaped destination root.' }
        $before = if (Test-Path -LiteralPath $target) { Get-PublishedFileHash $target } else { $null }
        if ($before -eq $hash) { continue }
        $backup = Join-Path (Join-Path $backupRoot $destination.name) $relative
        $changes += [pscustomobject]@{ relative = $relative; source = $file.FullName; target = $target; backup = $backup; before = $before; after = $hash }
    }
}
New-Item -ItemType Directory -Path $backupRoot -Force | Out-Null
$manifest = [ordered]@{
    version = 1
    createdAt = [datetime]::UtcNow.ToString('o')
    commit = $SourceCommit
    previousIndex = @($destinations | ForEach-Object {
        $installed = Join-Path $_.root 'index.html'
        if (Test-Path -LiteralPath $installed) { Get-PublishedFileHash $installed }
    })
    files = @($files | Sort-Object FullName | ForEach-Object {
        $relative = $_.FullName.Substring($buildRoot.Length + 1)
        [ordered]@{
            path = $relative.Replace('\', '/')
            bytes = $_.Length
            sha256 = $expected[$relative]
        }
    })
}
$manifestPath = Join-Path $backupRoot 'manifest.json'
$manifest | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $manifestPath -Encoding UTF8
foreach ($change in $changes) {
    if ($null -eq $change.before) { continue }
    New-Item -ItemType Directory -Path ([IO.Path]::GetDirectoryName($change.backup)) -Force | Out-Null
    Copy-Item -LiteralPath $change.target -Destination $change.backup
    if ((Get-PublishedFileHash $change.backup) -ne $change.before) { throw 'Recovery copy verification failed.' }
}

# Keep previous hashed assets available. Publish all new assets first, and
# replace both HTML entry representations only after their dependencies exist.
$orderedChanges = @($changes | Sort-Object @{ Expression = { if ($_.relative -eq 'index.html') { 2 } elseif ($_.relative -eq 'index.html.gz') { 1 } else { 0 } } })
try {
    foreach ($change in $orderedChanges) {
        Set-PublishedFile -Source $change.source -Target $change.target
        if ((Get-PublishedFileHash $change.target) -ne $change.after) { throw 'Published asset verification failed.' }
    }
    foreach ($destination in $destinations) {
        foreach ($relative in $expected.Keys) {
            if ((Get-PublishedFileHash (Join-Path $destination.root $relative)) -ne $expected[$relative]) {
                throw 'Installed UI differs from the validated build.'
            }
        }
    }
}
catch {
    # Restore overwritten files. New hashed assets can safely remain unreferenced.
    foreach ($change in $orderedChanges) {
        if ($null -ne $change.before) { Set-PublishedFile -Source $change.backup -Target $change.target }
    }
    throw
}
$result = [ordered]@{
    publishedAt = [datetime]::UtcNow.ToString('o')
    buildDirectory = $buildRoot
    filesPerDestination = $files.Count
    changedFiles = $changes.Count
    indexSha256 = $expected['index.html']
    manifestSha256 = Get-PublishedFileHash $manifestPath
    destinations = @($destinations | ForEach-Object { $_.root })
    changes = $changes
}
$result | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $backupRoot 'publication.json') -Encoding UTF8
[pscustomobject]@{ PublishedAt = $result.publishedAt; FilesPerDestination = $files.Count; ChangedFiles = $changes.Count; IndexSha256 = $result.indexSha256; RecoveryDirectory = $backupRoot }

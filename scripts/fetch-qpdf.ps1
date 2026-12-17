# SPDX-License-Identifier: GPL-3.0-or-later
# Official qpdf release, Windows x64. Update the notices and all pins together.
$ErrorActionPreference = 'Stop'
$version = '12.4.3'
$package = "qpdf-$version-mingw64"
$archiveHash = 'A57BCFB65B55586401A53A70A723C5AB831CBFCD88333ED230E401BA10B885FB'
$licenseHash = 'CFC7749B96F63BD31C3C42B5C471BF756814053E847C10F3EB003417BC523D30'
$files = @{
    'qpdf.exe' = 'FEDC6F78066959F7C3D14E455A4A65D28B37EE0E9F193D5C22C630DEE2AFD22B'
    'qpdf30.dll' = '967E654B9EABB5CBCB5FF1BAB17836ABA1DDD45266CD283890800903FA6CBDD0'
    'libgcc_s_seh-1.dll' = '3776DAE2A0A196651BC9A5F3E79CFDEBCF7A63C7AC522A9B2F9B1604996E1E1B'
    'libstdc++-6.dll' = 'D5F362B6956185E24AF7C710AE9ED794AF92FFA325E50A165C26A1A31F35D694'
    'libwinpthread-1.dll' = '7FFFD270273B0E21B3B3D503D4FCCE89D9417893FF5A21B13B99284C138B4646'
}
$dir = Join-Path $PSScriptRoot '../src-tauri/vendor/qpdf'
$license = Join-Path $dir 'LICENSE.txt'
function Get-QpdfSha256([string] $Path) {
    $sha = [Security.Cryptography.SHA256]::Create()
    $stream = [IO.File]::OpenRead($Path)
    try {
        return [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '')
    } finally {
        $stream.Dispose()
        $sha.Dispose()
    }
}

function Test-QpdfFiles {
    foreach ($file in $files.Keys) {
        $path = Join-Path $dir $file
        if (!(Test-Path -LiteralPath $path) -or (Get-QpdfSha256 $path) -ne $files[$file]) { return $false }
    }
    return (Test-Path -LiteralPath $license) -and (Get-QpdfSha256 $license) -eq $licenseHash
}
if (Test-QpdfFiles) {
    Write-Host "qpdf $version already installed."
    exit 0
}
function Get-VerifiedDownload([string] $url, [string] $path, [string] $hash) {
    curl.exe --fail --silent --show-error --location --retry 2 --output $path $url
    if ($LASTEXITCODE -ne 0 -or (Get-QpdfSha256 $path) -ne $hash) {
        throw "qpdf download or SHA-256 verification failed for $url"
    }
}
$archive = [IO.Path]::GetTempFileName()
try {
    Get-VerifiedDownload "https://github.com/qpdf/qpdf/releases/download/v$version/$package.zip" $archive $archiveHash
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    $entries = $files.Keys | ForEach-Object { "$package/bin/$_" }
    & (Join-Path $env:SystemRoot 'System32\tar.exe') -xf $archive -C $dir --strip-components 2 @entries
    if ($LASTEXITCODE -ne 0) { throw 'qpdf extraction failed.' }
    Get-VerifiedDownload "https://raw.githubusercontent.com/qpdf/qpdf/v$version/LICENSE.txt" $archive $licenseHash
    Copy-Item -LiteralPath $archive -Destination $license -Force
    if (!(Test-QpdfFiles)) { throw 'qpdf verification failed.' }
    Write-Host "Installed qpdf $version in $dir"
} finally {
    Remove-Item -LiteralPath $archive -Force
}

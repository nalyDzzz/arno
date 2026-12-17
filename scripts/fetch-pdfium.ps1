# SPDX-License-Identifier: GPL-3.0-or-later
# bblanchon/pdfium-binaries 160.0.8179.0, matching pdfium-render's pdfium_8179.
# Trust on first use. Review and update both hashes and THIRD_PARTY_NOTICES on upgrade.
$ErrorActionPreference = 'Stop'
$url = 'https://github.com/bblanchon/pdfium-binaries/releases/download/chromium%2F8179/pdfium-win-x64.tgz'
$archiveHash = '836A77C9053F624839C66010CDDEA7B675628A36B8831D2330178BB169D241B6'
$dllHash = 'B9324FE77556753E24443B8FF1D03B39A3AA01CCD6E56E7DEBB82922438E8965'
$dir = Join-Path $PSScriptRoot '../src-tauri/vendor/pdfium'
$dll = Join-Path $dir 'bin/pdfium.dll'

function Get-PdfiumSha256([string] $Path) {
    $sha = [Security.Cryptography.SHA256]::Create()
    $stream = [IO.File]::OpenRead($Path)
    try {
        return [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '')
    } finally {
        $stream.Dispose()
        $sha.Dispose()
    }
}

if ((Test-Path -LiteralPath $dll) -and
    (Get-PdfiumSha256 $dll) -eq $dllHash -and
    (Test-Path -LiteralPath (Join-Path $dir 'LICENSE')) -and
    @(Get-ChildItem (Join-Path $dir 'licenses') -File -ErrorAction SilentlyContinue).Count -eq 18) {
    Write-Host 'PDFium 8179 already installed.'
    exit 0
}

$archive = [IO.Path]::GetTempFileName()
try {
    curl.exe --fail --silent --show-error --location --retry 2 --output $archive $url
    if ($LASTEXITCODE -ne 0) { throw 'Could not download PDFium.' }
    if ((Get-PdfiumSha256 $archive) -ne $archiveHash) {
        throw 'PDFium archive SHA-256 mismatch. Refusing to extract.'
    }

    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    tar.exe -xf $archive -C $dir bin/pdfium.dll LICENSE licenses VERSION
    if ($LASTEXITCODE -ne 0 -or (Get-PdfiumSha256 $dll) -ne $dllHash) {
        throw 'PDFium extraction or verification failed.'
    }
    Write-Host "Installed PDFium 8179 in $dir"
} finally {
    Remove-Item -LiteralPath $archive -Force
}

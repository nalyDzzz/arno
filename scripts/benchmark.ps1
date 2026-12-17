# SPDX-License-Identifier: GPL-3.0-or-later
$ErrorActionPreference = 'Stop'
$priorFixture = $env:VITE_RECTO_BENCH
Push-Location (Join-Path $PSScriptRoot '..')
try {
    $env:VITE_RECTO_BENCH = (Resolve-Path fixtures/text.pdf).Path
    pnpm tauri build --no-bundle --features transport-bench
    if ($LASTEXITCODE) { throw 'Benchmark build failed.' }
    $started = [DateTime]::UtcNow
    $process = Start-Process -FilePath src-tauri/target/release/recto.exe -WindowStyle Hidden -PassThru
    if (-not $process.WaitForExit(60000)) { throw 'Benchmark timed out.' }
    if ((Get-Item src-tauri/target/transport.json).LastWriteTimeUtc -lt $started) {
        throw "No new samples were recorded."
    }
    $report = Get-Content src-tauri/target/transport.json -Raw | ConvertFrom-Json
    if ($report.error) { throw ($report | ConvertTo-Json) }
    $report.userAgent
    function Get-SampleMedian($Values) {
        $sorted = @($Values | Sort-Object)
        if ($sorted.Count -ne 20) { throw "Expected 20 samples per case" }
        return [Math]::Round(($sorted[9] + $sorted[10]) / 2, 2)
    }
    $report.samples | Group-Object scale,format | ForEach-Object {
        $samples = $_.Group
        [PSCustomObject]@{
            Scale = $samples[0].scale
            Format = $samples[0].format
            Bytes = $samples[0].bytes
            RenderMs = Get-SampleMedian $samples.render
            EncodeMs = Get-SampleMedian $samples.encode
            ClientMs = Get-SampleMedian $samples.client
            TotalMs = Get-SampleMedian $samples.total
        }
    } | Format-Table
    if ($process.ExitCode) { throw 'Benchmark failed.' }
} finally {
    $env:VITE_RECTO_BENCH = $priorFixture
    Pop-Location
}

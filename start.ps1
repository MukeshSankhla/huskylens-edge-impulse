# Starts the HuskyLens helper. The first run installs its Python packages (about 300 MB).
$ErrorActionPreference = 'Stop'
if (-not $env:HS_DATA) { $env:HS_DATA = Join-Path $HOME 'HuskyLensEI' }
$python = Join-Path $env:HS_DATA 'env\Scripts\python.exe'
$ready = Join-Path $env:HS_DATA 'env\ready'
if (-not (Test-Path $ready)) {
    Write-Host 'First run: installing the converter...'
    py -3.13 -m venv (Join-Path $env:HS_DATA 'env')
    if ($LASTEXITCODE) { throw 'Python 3.13 is needed. Install it from python.org or the Microsoft Store.' }
    $wheel = (Get-ChildItem "$PSScriptRoot\helper\nncase_kpu-*.whl").FullName
    & $python -m pip install -q --disable-pip-version-check -r "$PSScriptRoot\helper\requirements.txt" $wheel
    if ($LASTEXITCODE) { throw 'Installing the converter failed.' }
    New-Item $ready -ItemType File | Out-Null
}
& $python -u "$PSScriptRoot\helper\server.py"

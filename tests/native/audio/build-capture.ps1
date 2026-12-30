$ErrorActionPreference = 'Stop'
# Test-only; build outside tracked source in this checkout, never launch it.
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..\..')).Path
$out = Join-Path $root '.tmp\real-audio\capture-build'
New-Item -ItemType Directory -Path $out -Force | Out-Null
$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
$installation = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if ($LASTEXITCODE -ne 0 -or -not $installation) { throw 'MSVC build tools unavailable' }
$vars = Join-Path $installation 'VC\Auxiliary\Build\vcvars64.bat'
$sdk = '10.0.26100.0'
$command = 'call "' + $vars + '" ' + $sdk + ' && set'
$settings = & $env:ComSpec /d /c $command
if ($LASTEXITCODE -ne 0) { throw 'MSVC/SDK environment setup failed' }
foreach ($line in $settings) {
  if ($line -match '^([^=]+)=(.*)$') { [Environment]::SetEnvironmentVariable($Matches[1],$Matches[2],'Process') }
}
$source = Join-Path $PSScriptRoot 'capture.cpp'
$exe = Join-Path $out 'zone-process-capture.exe'
$obj = Join-Path $out 'capture.obj'
& cl.exe /nologo /std:c++17 /EHsc /O2 /W4 /DWINVER=0x0A00 /D_WIN32_WINNT=0x0A00 /DNTDDI_VERSION=NTDDI_WIN10_FE "/Fo:$obj" "/Fe:$exe" $source /link ole32.lib mmdevapi.lib bcrypt.lib user32.lib
if ($LASTEXITCODE -ne 0) { throw 'Capture utility build failed' }
$sha = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLowerInvariant()
[ordered]@{ executable=$exe; sha256=$sha; sourceSha256=(Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash.ToLowerInvariant(); sdk=$sdk; compiler=$env:VCToolsVersion } | ConvertTo-Json

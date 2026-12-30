# Offline regression: exercise only the device-free verify command. The
# dummy target's only child is itself in sleep mode, never a media process.
$ErrorActionPreference='Stop'
$root=(Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..\..')).Path
$capture=Join-Path $root '.tmp\real-audio\capture-build\zone-process-capture.exe'
$path=Join-Path $root ('.tmp\real-audio\verify-refusal-'+[guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $path | Out-Null
$source=Join-Path $path 'fixture.cs'
$exe=Join-Path $path 'zone-player.exe'
$ready=Join-Path $path 'ready.txt'
$identity='com.zone.player.ci.run-diagnostic-refusal'
@'
using System;
using System.Diagnostics;
using System.IO;
using System.Threading;
public class TestFixture {
    public static void Main(string[] args) {
        if(args.Length==0) return;
        if(args[0]=="child"){Thread.Sleep(10000);return;}
        var p=Process.Start(new ProcessStartInfo(Process.GetCurrentProcess().MainModule.FileName,"child"){
            UseShellExecute=false,CreateNoWindow=true});
        File.WriteAllText(args[0],p.Id.ToString());
        p.WaitForExit(12000);
    }
}
'@|Set-Content -Encoding utf8 -LiteralPath $source
$compiler=Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
& $compiler /nologo /target:winexe "/out:$exe" $source
if($LASTEXITCODE -ne 0){throw 'Dummy verify-only fixture compile failed'}
$file=[IO.File]::Open($exe,[IO.FileMode]::Append,[IO.FileAccess]::Write)
try{$bytes=[Text.Encoding]::ASCII.GetBytes($identity);$file.Write($bytes,0,$bytes.Length)}finally{$file.Dispose()}
$hash=(Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLowerInvariant()
$p=Start-Process -FilePath $exe -ArgumentList @('"' + $ready + '"') -PassThru -WindowStyle Hidden
try{
    $null=$p.Handle
    $deadline=[DateTime]::UtcNow.AddSeconds(5)
    while(!(Test-Path -LiteralPath $ready) -and [DateTime]::UtcNow -lt $deadline -and !$p.HasExited){Start-Sleep -Milliseconds 50}
    if($p.HasExited -or !(Test-Path -LiteralPath $ready)){throw 'Dummy child not created'}
    $child=[int](Get-Content -LiteralPath $ready -Raw)
    $proc=Get-CimInstance Win32_Process -Filter "ProcessId=$child"
    if(!$proc -or $proc.ParentProcessId -ne $p.Id -or $proc.ExecutablePath -ine $exe){throw 'Dummy child ownership mismatch'}
    $output=Join-Path $path 'verify.stdout'
    $errorOutput=Join-Path $path 'verify.stderr'
    $verify=Start-Process -FilePath $capture -ArgumentList @('verify',$p.Id,('"' + $exe + '"'),$hash,$identity) -WindowStyle Hidden -PassThru -Wait -RedirectStandardOutput $output -RedirectStandardError $errorOutput
    $stderr=Get-Content -LiteralPath $errorOutput -Raw
    if($verify.ExitCode -eq 0 -or !$stderr.Contains("parent=$($p.Id), pid=$child, created=") -or !$stderr.Contains("image=$exe")){throw "Expected exact descendant refusal: $stderr"}
    [ordered]@{ok=$true;audioCaptured=$false;classification='unexpected-descendant-refused';exitCode=$verify.ExitCode;source=$exe;target=$p.Id;child=$child;report=$path;diagnostic=$stderr}|ConvertTo-Json
}finally{
    if(!$p.HasExited){$p.Kill($true);$null=$p.WaitForExit(10000)}
}

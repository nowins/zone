param([Parameter(Mandatory=$true)][int]$ProcessId, [switch]$Counters, [switch]$Observe)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new()
$hostProcess = Get-Process -Id $ProcessId -ErrorAction Stop
if ($hostProcess.ProcessName -ne 'zone-background-qa') { throw 'Invalid QA host' }
if ($Observe) {
  while (-not $hostProcess.HasExited) {
    & $PSCommandPath -ProcessId $ProcessId -Counters
    Start-Sleep -Milliseconds 300
  }
  return
}
# Restrict the tree to this binary and its WebView2 descendants. An unrelated
# developer browser, console host or desktop application is never a sample.
$parents = @($ProcessId)
$ids = @($ProcessId)
while ($parents.Count -gt 0) {
  $clause = ($parents | ForEach-Object { "ParentProcessId=$_" }) -join ' OR '
  $parents = @(Get-CimInstance -ClassName Win32_Process -Filter "Name='msedgewebview2.exe' AND ($clause)" |
    Where-Object { $_.ProcessId -notin $ids } | Select-Object -ExpandProperty ProcessId)
  $ids += $parents
}
$committed = 0L
$cpu = 0.0
$at = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
foreach ($item in $ids) {
  $process = Get-Process -Id $item -ErrorAction SilentlyContinue
  if ($null -ne $process) {
    $committed += $process.PrivateMemorySize64
    $cpu += $process.TotalProcessorTime.TotalSeconds
  }
}
$result = [ordered]@{
  host=$ProcessId
  webviews=$ids.Length-1
  privateBytes=$committed
  handles=$hostProcess.HandleCount
  threads=$hostProcess.Threads.Count
}
if ($Counters) {
  $filter = ($ids | ForEach-Object { "IDProcess=$_" }) -join ' OR '
  $ram = @(Get-CimInstance -ClassName Win32_PerfRawData_PerfProc_Process -Filter $filter |
    Where-Object { $_.IDProcess -in $ids })
  if ($ram.Count -ne $ids.Length) { throw 'Incomplete working set counters' }
  $filter = ($ids | ForEach-Object { "Name LIKE 'pid_${_}_%'" }) -join ' OR '
  $gpu = @(Get-CimInstance -ClassName Win32_PerfRawData_GPUPerformanceCounters_GPUProcessMemory -Filter $filter |
    Where-Object { $_.Name -match '^pid_([0-9]+)_' -and [int]$Matches[1] -in $ids })
  $result.time = $at
  $result.pids = @($ids | Sort-Object)
  $result.cpuSeconds = $cpu
  $result.workingSetPrivate = [long](($ram | Measure-Object WorkingSetPrivate -Sum).Sum)
  $result.dedicatedBytes = [long](($gpu | Measure-Object DedicatedUsage -Sum).Sum)
  $result.gpuInstances = $gpu.Count
}
$result | ConvertTo-Json -Compress

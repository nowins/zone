param(
  [Parameter(Mandatory=$true)][ValidatePattern('^com\.zone\.player\.ci\.run-bg-[0-9a-f]{12}-[0-9a-f]{12}$')][string]$Id,
  [Parameter(Mandatory=$true)][int]$ProcessId,
  [ValidateSet('read','pause','play','next','previous','seek')][string]$Action = 'read',
  [double]$Seconds=0
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new()
# Never target the current global session or send system-wide media keys.
$hostProcess = Get-Process -Id $ProcessId -ErrorAction Stop
if ($hostProcess.ProcessName -ne 'zone-background-qa') { throw 'Invalid QA host' }
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTask=([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetGenericArguments().Count -eq 1 -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' } | Select-Object -First 1)
function Wait-ZoneMediaOperation($Op,[type]$ResultType){
  $task=$asTask.MakeGenericMethod($ResultType).Invoke($null,@($Op))
  if(!$task.Wait(5000)){throw 'SMTC query timed out'}
  $task.Result
}
$type=[Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager,Windows.Media.Control,ContentType=WindowsRuntime]
$mgr=Wait-ZoneMediaOperation ($type::RequestAsync()) $type
$mine=@($mgr.GetSessions() | Where-Object {$_.SourceAppUserModelId -eq $Id})
if($mine.Length -ne 1){throw "expected one Zone QA session, found $($mine.Length)"}
$session=$mine[0]
$ran=$false
if ($Action -ne 'read') {
  $request=switch ($Action) {
    'play' {$session.TryPlayAsync()}
    'pause' {$session.TryPauseAsync()}
    'next' {$session.TrySkipNextAsync()}
    'previous' {$session.TrySkipPreviousAsync()}
    'seek' {$session.TryChangePlaybackPositionAsync([long]($Seconds * 10000000))}
  }
  $ran=Wait-ZoneMediaOperation $request ([bool])
}
$props=Wait-ZoneMediaOperation ($session.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties,Windows.Media.Control,ContentType=WindowsRuntime])
$clock=$session.GetTimelineProperties()
$state=$session.GetPlaybackInfo()
[ordered]@{ID=$session.SourceAppUserModelId;Requested=$Action;Accepted=$ran;Title=$props.Title;Artist=$props.Artist;Cover=$null -ne $props.Thumbnail;Status=$state.PlaybackStatus.ToString();Previous=$state.Controls.IsPreviousEnabled;Next=$state.Controls.IsNextEnabled;Duration=$clock.EndTime.TotalSeconds;Position=$clock.Position.TotalSeconds}|ConvertTo-Json -Compress

param(
  [Parameter(Mandatory=$true)][ValidateSet('Capture','Restore')][string]$Action,
  [Parameter(Mandatory=$true)][int]$RootPid,
  [Parameter(Mandatory=$true)][string]$ExpectedExecutable,
  [Parameter(Mandatory=$true)][ValidatePattern('^com\.zone\.player\.ci\.run-[a-z0-9-]+$')][string]$Identifier,
  [string]$Handle,
  [string]$StartTicks
)
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$exe=[IO.Path]::GetFullPath($ExpectedExecutable)
$p=Get-Process -Id $RootPid
if($p.Path -ne $exe){throw 'Expected exact isolated executable'}
if(-not [Text.Encoding]::UTF8.GetString([IO.File]::ReadAllBytes($exe)).Contains($Identifier)){throw 'Missing embedded CI identity'}
$ticks=$p.StartTime.ToUniversalTime().Ticks.ToString()
Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class ZoneOwnedWindow {
 [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left,Top,Right,Bottom; }
 public delegate bool Visitor(IntPtr h,IntPtr data);
 [DllImport("user32.dll")] static extern bool EnumWindows(Visitor callback,IntPtr data);
 [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
 [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
 [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
 [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h,int command);
 [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr h,out int pid);
 [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h,out Rect rect);
 [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h,int command);
 public static int Owner(IntPtr h) { int pid; GetWindowThreadProcessId(h,out pid); return pid; }
 public static IntPtr[] Hosts(int pid) {
  var result=new List<IntPtr>();
  EnumWindows(delegate(IntPtr h,IntPtr data) {
   Rect bounds;
   if(Owner(h)==pid && IsWindowVisible(h) && !IsIconic(h) && GetWindow(h,5)!=IntPtr.Zero
      && GetWindow(h,4)==IntPtr.Zero && GetClientRect(h,out bounds)
      && bounds.Right-bounds.Left>=920 && bounds.Bottom-bounds.Top>=620) result.Add(h);
   return true;
  },IntPtr.Zero);
  return result.ToArray();
 }
}
"@
function AssertOwned([IntPtr]$h) {
  $current=Get-Process -Id $RootPid
  if($current.Path -ne $exe -or $current.StartTime.ToUniversalTime().Ticks.ToString() -ne $ticks -or
     -not [ZoneOwnedWindow]::IsWindow($h) -or [ZoneOwnedWindow]::Owner($h) -ne $RootPid){throw 'Owned window changed'}
}
function State([IntPtr]$h){
  AssertOwned $h
  $rect=New-Object ZoneOwnedWindow+Rect
  if(-not [ZoneOwnedWindow]::GetClientRect($h,[ref]$rect)){throw 'Cannot inspect owned bounds'}
  return @{visible=[ZoneOwnedWindow]::IsWindowVisible($h);iconic=[ZoneOwnedWindow]::IsIconic($h);
     width=$rect.Right-$rect.Left;height=$rect.Bottom-$rect.Top}
}
if($Action -eq 'Capture'){
  $hosts=@([ZoneOwnedWindow]::Hosts($RootPid))
  if($hosts.Count -ne 1){throw "Expected one visible owned WebView host, found $($hosts.Count)"}
  $h=$hosts[0]
  @{pid=$RootPid;startTicks=$ticks;handle=$h.ToInt64().ToString();state=(State $h);
    legacyMainWindowHandle=$p.MainWindowHandle.ToInt64().ToString()}|ConvertTo-Json -Depth 4 -Compress
} else {
  if($StartTicks -ne $ticks -or $Handle -notmatch '^[0-9]+$'){throw 'Captured identity invalid'}
  $h=[IntPtr]([int64]$Handle)
  $before=State $h
  if(-not $before.iconic){throw 'Captured host was not minimized'}
  $legacy=$p.MainWindowHandle
  $legacyBefore=$null
  if($legacy -ne [IntPtr]::Zero -and [ZoneOwnedWindow]::Owner($legacy) -eq $RootPid){$legacyBefore=State $legacy}
  if(-not [ZoneOwnedWindow]::ShowWindowAsync($h,9)){throw 'Owned host restore failed'}
  $deadline=[DateTime]::UtcNow.AddSeconds(5)
  do {
    $after=State $h
    if($after.visible -and -not $after.iconic){break}
    Start-Sleep -Milliseconds 100
  } while ([DateTime]::UtcNow -lt $deadline)
  if(-not $after.visible -or $after.iconic -or $after.width -lt 920 -or $after.height -lt 620){throw 'Owned host did not restore'}
  @{pid=$RootPid;startTicks=$ticks;handle=$Handle;legacyMainWindowHandle=$legacy.ToInt64().ToString();
    legacyBefore=$legacyBefore;legacySelectedHelper=($legacy -ne [IntPtr]::Zero -and $legacy -ne $h);
    before=$before;after=$after}|ConvertTo-Json -Depth 4 -Compress
}

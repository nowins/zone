// Test-only adapter for the existing native runner. Does not start Zone,
// issue playback commands, change output endpoints, or use system loopback.
import { spawn, spawnSync } from 'node:child_process';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { hash, validateArtifact, within } from '../artifactSupport.mjs';

const root = resolve(import.meta.dirname, '../../..');
const captureExe = resolve(root, '.tmp/real-audio/capture-build/zone-process-capture.exe');
const privateProfileQuery = `
$ErrorActionPreference='Stop'
$pidValue=[uint32]$env:ZONE_CAPTURE_PID
$target=Get-CimInstance Win32_Process -Filter "ProcessId=$pidValue"
if(!$target -or $target.Name -ne 'zone-player.exe' -or $target.ExecutablePath -ne $env:ZONE_CAPTURE_EXE){throw 'Target PID/path differs'}
$profile=$env:ZONE_CAPTURE_WEBVIEW_PROFILE
$queue=[Collections.Generic.Queue[uint32]]::new();$queue.Enqueue($pidValue)
$seen=[Collections.Generic.HashSet[uint32]]::new();[void]$seen.Add($pidValue)
$children=[Collections.Generic.List[object]]::new();$privateRoots=0
while($queue.Count){
  $parent=$queue.Dequeue()
  foreach($child in @(Get-CimInstance Win32_Process -Filter "ParentProcessId=$parent")){
    if(!$seen.Add([uint32]$child.ProcessId)){continue}
    if($child.Name -ne 'msedgewebview2.exe' -or $child.ExecutablePath -notmatch '\\\\Microsoft\\\\EdgeWebView\\\\Application\\\\'){throw 'Unexpected target descendant'}
    if($child.CreationDate -lt $target.CreationDate){throw 'Unexpected process ancestry'}
    $isPrivate=$child.CommandLine -and $child.CommandLine.IndexOf($profile,[StringComparison]::OrdinalIgnoreCase) -ge 0
    if($parent -eq $pidValue){if(!$isPrivate){throw 'WebView root does not use this isolated test profile'};$privateRoots++}
    $children.Add([ordered]@{pid=$child.ProcessId;parent=$parent;name=$child.Name;created=$child.CreationDate.ToUniversalTime().ToString('o');explicitProfile=[bool]$isPrivate})
    $queue.Enqueue([uint32]$child.ProcessId)
  }
}
if($privateRoots -lt 1){throw 'No auditable private WebView root; capture is not authorized'}
[ordered]@{target=$target.ProcessId;privateRoots=$privateRoots;descendants=$children.ToArray()}|ConvertTo-Json -Depth 4 -Compress
`;

function auditProfile(pid, executable, profile) {
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', privateProfileQuery], {
    windowsHide: true, timeout: 15_000, encoding: 'utf8', env: {...process.env,
      ZONE_CAPTURE_PID: String(pid), ZONE_CAPTURE_EXE: executable, ZONE_CAPTURE_WEBVIEW_PROFILE: profile},
  });
  if (result.status !== 0) throw Error(`Private WebView process audit refused: ${result.stderr || result.error}`);
  return JSON.parse(result.stdout);
}

function probe(pid, executable, manifest) {
  const result = spawnSync(captureExe, ['verify', String(pid), executable, manifest.executableSha256, manifest.identifier], {
    windowsHide: true, timeout: 15_000, encoding: 'utf8',
  });
  if (result.status !== 0) throw Error(`Exact capture owner check refused: ${result.stderr || result.error}`);
  const owner = JSON.parse(result.stdout);
  if (owner.pid !== pid || !/^\d{10,}$/.test(owner.creationFileTime)) throw Error('Invalid owner receipt');
  return owner;
}

// QPC observation bracketed by Node monotonic time. No device or target is accessed.
export function observeClock() {
  const before=process.hrtime.bigint();
  const result=spawnSync(captureExe,['clock'],{windowsHide:true,timeout:2000,encoding:'utf8'});
  const after=process.hrtime.bigint();
  if(result.status!==0)throw Error('Clock probe failed: '+result.stderr);
  return {...JSON.parse(result.stdout),beforeNs:String(before),afterNs:String(after)};
}
export async function inspectOwnedTarget({manifestPath, pid, profilePath}) {
  if (process.platform !== 'win32' || !Number.isSafeInteger(pid) || pid <= 0) throw Error('Expected exact Windows Zone PID');
  const {manifest, executable} = await validateArtifact(resolve(manifestPath));
  const profile = await realpath(resolve(profilePath));
  if (basename(profile) !== 'webview-profile') throw Error('Expected native runner isolated WebView profile');
  const owner = probe(pid, executable, manifest);
  return {...owner, manifest, executable, profile, tree: auditProfile(pid, executable, profile)};
}

export async function startOwnedCapture({manifestPath, pid, creationFileTime, profilePath, outputPrefix, sampleFormat, durationMs}) {
  if (!['s16le','f32le'].includes(sampleFormat) || !Number.isInteger(durationMs) || durationMs < 100 || durationMs > 120000) {
    throw Error('Explicit s16le/f32le and bounded 100..120000ms capture required');
  }
  const owner = await inspectOwnedTarget({manifestPath,pid,profilePath});
  if (owner.creationFileTime !== creationFileTime) throw Error('Owned process creation time no longer matches');
  const prefix = resolve(await realpath(dirname(outputPrefix)), basename(outputPrefix));
  if (!within(dirname(owner.profile),prefix) || within(owner.profile,prefix)) throw Error('Capture outputs must be inside this native QA report, not user/profile files');
  const toolSha = hash(await readFile(captureExe));
  const start = {...owner, captureExeSha256: toolSha, sampleFormat, durationMs, startedAt: new Date().toISOString()};
  await writeFile(prefix+'.owner-start.json', JSON.stringify(start,null,2), {flag:'wx'});
  const child = spawn(captureExe, ['capture',String(pid),creationFileTime,owner.executable,owner.manifest.executableSha256,owner.manifest.identifier,
    sampleFormat,String(durationMs),prefix], {windowsHide:true,stdio:['ignore','pipe','pipe']});
  // The native runner can cancel on user activity or resource limits; kill
  // only this helper, never the Zone target, browser, or audio services.
  const cancel=()=>{if(child.exitCode===null&&child.signalCode===null)child.kill();};
  const watchdog=setTimeout(cancel,durationMs+20_000);watchdog.unref();
  let readyResolve,readyReject,readySettled=false,stdout='';
  const ready=new Promise((yes,no)=>{readyResolve=yes;readyReject=no;});
  ready.catch(()=>{}); // caller may wait for done only
  child.stdout.on('data',chunk=>{
    if(readySettled)return;
    stdout+=chunk.toString('utf8');
    if(stdout.length>4096){readySettled=true;readyReject(Error('Invalid capture ready output'));cancel();return;}
    if(!stdout.includes('\n'))return;
    try {
      const value=JSON.parse(stdout.split('\n')[0]);
      if(!value.ready||!/^\d+$/.test(value.startQpc)||!/^\d+$/.test(value.qpcFrequency))throw Error('Malformed capture ready');
      readySettled=true;readyResolve({...value,observedNs:String(process.hrtime.bigint())});
    }catch(error){readySettled=true;readyReject(error);cancel();}
  });
  const done = (async()=>{
    let diagnostic='';const collect=chunk=>{if(diagnostic.length<8192)diagnostic+=chunk.toString('utf8').slice(0,8192-diagnostic.length);};
    child.stdout.on('data',collect);child.stderr.on('data',collect);
    let verdict={ok:false,creationFileTime,diagnostic:''};
    try {
      const code=await new Promise((yes,no)=>{child.once('error',no);child.once('exit',yes);});
      if(code!==0||!readySettled)throw Error(`Safe process capture failed or omitted readiness ${code}: ${diagnostic}`);
      const final=await inspectOwnedTarget({manifestPath,pid,profilePath});
      if(final.creationFileTime!==creationFileTime)throw Error('Target changed during capture');
      const evidence={};for(const ext of ['.pcm','.packets.csv','.capture.json'])evidence[ext]=hash(await readFile(prefix+ext));
      const capture=JSON.parse(await readFile(prefix+'.capture.json','utf8'));
      if(capture.format!=='ZoneProcessLoopbackV1'||!capture.completed||capture.mode!=='include_target_process_tree'||capture.pid!==pid
        ||capture.creationFileTime!==creationFileTime||capture.identifier!==owner.manifest.identifier||capture.executableSha256!==owner.manifest.executableSha256)throw Error('Capture receipt differs from audited owner');
      verdict={ok:true,creationFileTime,tree:final.tree,captureExeSha256:toolSha,evidence,diagnostic};
      return verdict;
    } catch(error){verdict.diagnostic=String(error);if(!readySettled){readySettled=true;readyReject(error);}throw error;}
    finally{clearTimeout(watchdog);await writeFile(prefix+'.owner-end.json',JSON.stringify({...verdict,finishedAt:new Date().toISOString()},null,2),{flag:'wx'});}
  })();
  done.catch(()=>{});
  return {owner,ready,done,cancel};
}

if (process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  const [command,manifestPath,pidText,profilePath,creationFileTime,sampleFormat,durationText,outputPrefix]=process.argv.slice(2);
  if(command==='inspect'&&manifestPath&&profilePath)console.log(JSON.stringify(await inspectOwnedTarget({manifestPath,pid:Number(pidText),profilePath}),null,2));
  else if(command==='capture'&&manifestPath&&profilePath&&creationFileTime&&outputPrefix) {
    const running=await startOwnedCapture({manifestPath,pid:Number(pidText),profilePath,creationFileTime,sampleFormat,durationMs:Number(durationText),outputPrefix});
    console.log(JSON.stringify(await running.done,null,2));
  }else throw Error('Usage: inspect MANIFEST PID PRIVATE_PROFILE | capture MANIFEST PID PRIVATE_PROFILE CREATION_FILETIME s16le|f32le DURATION_MS OUTPUT_PREFIX');
}

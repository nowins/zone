import assert from 'node:assert/strict';
import { spawn,spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { readFile,writeFile,realpath } from 'node:fs/promises';
import { join,resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { hash } from '../artifactSupport.mjs';
import { inspectOwnedTarget,startOwnedCapture,observeClock } from './capture-owned.mjs';

const pythonEnv={...process.env,OPENBLAS_NUM_THREADS:'1',OMP_NUM_THREADS:'1',MKL_NUM_THREADS:'1'};
function python(file,args) {
  const r=spawnSync('python',[join(import.meta.dirname,file),...args],{windowsHide:true,encoding:'utf8',env:pythonEnv,timeout:60000,maxBuffer:1024*1024});
  if(r.status!==0)throw Error(file+': '+(r.stderr||r.error));
  return JSON.parse(r.stdout);
}
export async function makeRealAudioFixture(report) {
  const manifest=python('generate.py',[report]);
  return {paths:manifest.tracks.map(t=>join(report,'media',t.source)),originalHashes:manifest.tracks.map(t=>t.sha256),manifest};
}
const now=()=>String(process.hrtime.bigint());
function clockSample() {
  return [observeClock(),observeClock(),observeClock()].sort((a,b)=>Number(BigInt(a.afterNs)-BigInt(a.beforeNs)-BigInt(b.afterNs)+BigInt(b.beforeNs)))[0];
}
const availableMinimum=12*1024**3;
export function summarizeCalibrationRuns(runs,stoppedForError=false) {
  const completedCaptures=runs.filter(r=>r.actualCaptureCompleted===true).length;
  const strictVerified=runs.filter(r=>r.actualCaptureCompleted===true&&r.classification==='calibration-observed').length;
  const exactPairs=['native:0','native:1','compatible:0','compatible:1'];
  const actualPairs=runs.map(r=>r.route+':'+r.repeat);
  const uniqueComplete=actualPairs.length===4&&exactPairs.every(p=>actualPairs.includes(p));
  const ok=!stoppedForError&&uniqueComplete&&completedCaptures===4&&strictVerified===4;
  return {completedCaptures,strictVerified,ok,classification:ok?'calibration-observed':'unverified'};
}
export async function checkRealAudio({report,dataDirectory,media,fixture,manifestPath,script,asynchronous,invoke,click,launch,closeNormally,assertOfflineFixture,until,ownedProcesses}) {
  const result={format:'ZoneActualDigitalQA1',ok:false,classification:'unverified',fixture:fixture.manifest,runs:[],
    boundaries:['Digital selected process only; no physical audio, endpoint switch, sleep, or source precision claim.',
      'Fixed capture format and low fixture application volume. No OS audio/device settings.', 'Calibrating only: no product fidelity thresholds.']};
  const save=()=>writeFile(join(report,'real-audio.json'),JSON.stringify(result,null,2));
  const sessionInputTick=observeClock().lastInputTick;
  function preflight(){
    const c=observeClock();
    if(c.lastInputTick!==sessionInputTick)throw Error('User input resumed; audio QA must stop');
    if(c.availableBytes<18*1024**3)throw Error('Insufficient memory to start next audio journey');
  }
  preflight();
  const scanned=await asynchronous(async folder=>{
    const api=window.__TAURI_INTERNALS__,cb=api.transformCallback(()=>{});
    try{return await api.invoke('music_scan_library',{folders:[{path:folder,name:'Synthetic Real Audio QA'}],progress:'__CHANNEL__:'+cb});}
    finally{api.unregisterCallback(cb);}
  },media);
  assert.deepEqual(scanned.tracks.map(t=>t.path).sort(),[...fixture.paths].sort());
  const ids=fixture.paths.map(p=>scanned.tracks.find(t=>t.path===p).id);
  assert.equal(new Set(ids).size,4);
  const status=()=>invoke('music_transport_status');
  const element=()=>script(()=>{const a=document.querySelector('audio');return {paused:a?.paused,position:a?.currentTime,source:a?.currentSrc,error:a?.error?.code};});
  const control=title=>click('css selector','.zune-controls button[title="'+title+'"]');
  async function seed(index) {
    await closeNormally();await assertOfflineFixture();
    const db=new DatabaseSync(join(dataDirectory,'zone.sqlite'));
    try {
      db.exec('PRAGMA busy_timeout=2000; PRAGMA foreign_keys=ON; BEGIN IMMEDIATE');
      assert.deepEqual(db.prepare('SELECT path FROM music_tracks').all().map(r=>r.path).sort(),[...fixture.paths].sort());
      assert.equal(db.prepare('SELECT count(*) AS n FROM music_play_sessions WHERE ended_at IS NULL').get().n,0);
      db.exec('DELETE FROM music_queue_items; DELETE FROM music_play_history;');
      const stamp=Date.now(),add=db.prepare('INSERT INTO music_queue_items(position,track_id,added_at) VALUES(?,?,?)');
      add.run(0,ids[index],stamp);add.run(1,ids[index+1],stamp);
      db.prepare(`INSERT INTO music_playback_state(id,active_track_id,position_ms,shuffle,repeat_mode,volume,updated_at)
        VALUES(1,?,3000,0,'off',?,?) ON CONFLICT(id) DO UPDATE SET active_track_id=excluded.active_track_id,
        position_ms=3000,shuffle=0,repeat_mode='off',volume=excluded.volume,updated_at=excluded.updated_at`).run(ids[index],fixture.manifest.appVolume,stamp);
      if(db.prepare('PRAGMA table_info(music_playback_state)').all().some(r=>r.name==='active_queue_entry_id')) {
        const row=db.prepare('SELECT entry_id FROM music_queue_items WHERE track_id=?').get(ids[index]);
        db.prepare('UPDATE music_playback_state SET active_queue_entry_id=? WHERE id=1').run(row.entry_id);
      }
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);db.exec('COMMIT');
    }finally{db.close();}
    await launch();
    const snapshot=await invoke('music_get_library_snapshot');
    assert.equal(snapshot.playback.activeTrackId,ids[index]);assert.deepEqual(snapshot.playback.queue,[ids[index],ids[index+1]]);
    assert.equal(snapshot.playback.volume,fixture.manifest.appVolume);
  }
  const profilePath=join(report,'webview-profile');
  async function run(index,repeat) {
    const route=index===0?'native':'compatible',prefix=join(report,route+'-'+repeat);
    const rec={route,repeat,actions:[],segments:[],classification:'unverified',actualCaptureCompleted:false};result.runs.push(rec);
    let capture,outside,guard,aborted;
    // Preserve the earliest failure rather than overwriting a fixture
    // process error with a subsequent wait timeout.
    const halt=error=>{if(!aborted)aborted=String(error);capture?.cancel();if(outside?.exitCode===null)outside.kill();};
    const ensure=()=>{if(aborted)throw Error(aborted);};
    const wait=async(ms)=>{await delay(ms);ensure();};
    async function sample(name,label,playing,positionMin,positionMax) {
      return until(async()=>{
        ensure();const beforeNs=now(),native=await status(),compat=await element(),afterNs=now();
        const observed=route==='native'&&native?.id===ids[name]?{position:native.position,playing:native.playing}:route==='compatible'&&!native&&compat.source?{position:compat.position,playing:!compat.paused}:null;
        if(!observed||observed.playing!==playing||observed.position<positionMin||observed.position>positionMax)return false;
        // Compat actual selected identity independent of HTML URL.
        if(route==='compatible'&&(await invoke('music_get_library_snapshot')).playback.activeTrackId!==ids[name])return false;
        const row={label,name:fixture.manifest.tracks[name].stem,beforeNs,afterNs,position:observed.position,playing,native,compat};
        rec.actions.push(row);return row;
      },label,5000);
    }
    const act=async(label,fn)=>{ensure();const row={label,beforeNs:now()};rec.actions.push(row);await fn();row.afterNs=now();ensure();};
    try{
      preflight();
      await seed(index);
      await sample(index,'initial-paused',false,2.75,3.25);
      preflight();
      const ownerPids=ownedProcesses();assert.equal(ownerPids.length,1);
      const owned=await inspectOwnedTarget({manifestPath,pid:ownerPids[0],profilePath});
      rec.clocks=[clockSample()];
      const initialInput=rec.clocks[0].lastInputTick;
      if(rec.clocks[0].availableBytes<18*1024**3)throw Error('Insufficient memory for audio QA');
      capture=await startOwnedCapture({manifestPath,pid:ownerPids[0],creationFileTime:owned.creationFileTime,profilePath,
        outputPrefix:prefix,sampleFormat:'f32le',durationMs:34000});
      guard=setInterval(()=>{try {const c=observeClock();if(c.lastInputTick!==initialInput)halt('User input resumed; audio gate canceled');if(c.availableBytes<availableMinimum)halt('Resources below safe bound');}catch(error){halt(error);}},700);
      rec.ready=await capture.ready;ensure();const startedClock=observeClock();if(startedClock.lastInputTick!==initialInput)throw Error('User input resumed during capture setup');await save();
      if(repeat===1) {
        const external=join(report,'audio-reference',fixture.manifest.outside.name);
        assert.equal(hash(await readFile(external)),fixture.manifest.outside.sha256);
        rec.outside={beforeNs:now(),events:[]};
        outside=spawn('powershell.exe',['-NoProfile','-NonInteractive','-File',join(import.meta.dirname,'outside-fixture.ps1'),'-Fixture',external,'-Sha256',fixture.manifest.outside.sha256],{windowsHide:true,stdio:['ignore','pipe','pipe']});
        rec.outside.pid=outside.pid;
        if(!outside.pid||ownerPids.includes(outside.pid))throw Error('Invalid non-target PID');
        let pending='';outside.stdout.on('data',chunk=>{pending+=chunk;let i;while((i=pending.indexOf('\n'))>=0){const event=pending.slice(0,i).trim();pending=pending.slice(i+1);rec.outside.events.push({event,ns:now()});}});
        rec.outside.stderr='';outside.stderr.on('data',chunk=>{if(rec.outside.stderr.length<8192)rec.outside.stderr+=chunk.toString('utf8').slice(0,8192-rec.outside.stderr.length);});
        outside.once('error',error=>halt(error));outside.once('exit',code=>{rec.outside.exitCode=code;rec.outside.exitNs=now();if(code!==0)halt('Outside fixture failed: '+rec.outside.stderr);});
        await until(()=>aborted||rec.outside.events.some(e=>e.event==='start'),'controlled non-target source started',4000);
        ensure();
      }
      // Each measurement is bracketed by an independent real transport sample.
      // Margins exclude the command transition; exact boundary analysis can
      // use the raw packets and timestamps after calibration.
      const begin=await sample(index,'paused-before-play',false,2.75,3.25);
      await wait(1700);
      const end=await sample(index,'paused-before-play-end',false,2.75,3.25);
      rec.segments.push({kind:'silence',begin,end});
      await act('play',()=>control('播放'));
      let first=await sample(index,'playing-first',true,2.75,5.5);await wait(3000);
      let last=await sample(index,'playing-first-end',true,4.5,10);
      rec.segments.push({kind:'signal',begin:first,end:last});
      if(index===0&&repeat===0){
        // An additional steady interval within the first fixed 34 s
        // capture, no new app/endpoint/volume/stream change or fifth run.
        const continuousStart=last;
        await wait(6000);
        const continuousEnd=await sample(index,'continuous-control-end',true,
          continuousStart.position+4,continuousStart.position+9);
        rec.continuousControl={kind:'signal',begin:continuousStart,end:continuousEnd};
      }
      await act('seek-18',()=>script(value=>{const bar=document.querySelector('.zune-progress input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(bar,String(value));bar.dispatchEvent(new Event('input',{bubbles:true}));},18));
      first=await sample(index,'playing-after-seek',true,17.8,20);await wait(2200);last=await sample(index,'seek-end',true,19,25);rec.segments.push({kind:'signal',begin:first,end:last});
      await act('next',()=>control('下一首'));
      first=await sample(index+1,'playing-next',true,0,2);await wait(2200);last=await sample(index+1,'next-end',true,1.5,6);rec.segments.push({kind:'signal',begin:first,end:last});
      await act('pause',()=>control('暂停'));
      first=await sample(index+1,'paused-after-next',false,1.5,7);await wait(1700);last=await sample(index+1,'paused-after-next-end',false,first.position-.15,first.position+.15);rec.segments.push({kind:'silence',begin:first,end:last});
      await act('resume',()=>control('播放'));first=await sample(index+1,'resumed',true,last.position-.15,last.position+2);await wait(1800);
      last=await sample(index+1,'resumed-end',true,first.position+1,first.position+4);rec.segments.push({kind:'signal',begin:first,end:last});
      await act('final-pause',()=>control('暂停'));await sample(index+1,'final-paused',false,2,15);
      await capture.done;ensure();rec.clocks.push(clockSample());
      if(repeat===1){assert.equal(rec.outside.exitCode,0);assert.ok(rec.outside.events.some(e=>e.event==='finished'));}
      // A successful capture receipt and complete transport journey are
      // necessary before taking later independent evidence. A measurement
      // rejection is retained, but does not itself mean the device or
      // fixture is unsafe to capture the other planned repetitions.
      rec.actualCaptureCompleted=true;
      await writeFile(prefix+'.timeline.json',JSON.stringify(rec,null,2),{flag:'wx'});
      try{
        rec.analysis=python('journey.py',[report,prefix]);
        rec.classification=rec.analysis.classification;
      }catch(error){
        rec.analysisError=String(error);rec.classification='unverified-analysis';
      }
      try{
        rec.interiorDiagnostic=python('clock_interiors.py',[report,prefix,prefix+'.interiors.json']);
      }catch(error){
        rec.interiorDiagnosticError=String(error);
      }
      ensure();
    }catch(error){halt(error);rec.error=aborted||String(error);rec.classification='invalid-capture-or-scenario';}
    finally{clearInterval(guard);if(capture)await capture.done.catch(()=>{});if(outside?.exitCode===null)outside.kill();await save();}
    // Ownership, resource/user-input guard, failed actual controls or a
    // failed capture abort the remaining runs. Never continue on a safety
    // error merely because an earlier receipt is valid.
    if(!rec.actualCaptureCompleted||aborted||rec.error){
      throw Error(route+' '+repeat+' '+rec.classification+': '+(rec.error||aborted||'capture not completed'));
    }
    preflight();
  }
  try{
    // Repeated actual target controls, once with an independent known signal.
    for(const index of [0,2])for(const repeat of [0,1])await run(index,repeat);
    result.repeatSummary=['native','compatible'].map(route=>{
      const observations=result.runs.filter(r=>r.route===route).map(r=>({
        repeat:r.repeat,classification:r.classification,
        signalMinRms:r.analysis?.signalMinRms??null,pausedMaxRms:r.analysis?.pausedMaxRms??null,
        worstClockUncertaintyMs:r.analysis?.clockBracketUncertaintyMs?Math.max(...r.analysis.clockBracketUncertaintyMs):null,
        anchors:(r.analysis?.segments??[]).filter(s=>s.kind==='signal').flatMap(s=>s.anchors.map(a=>a.observedOffsetMs)),
        diagnosticClassification:r.interiorDiagnostic?.classification??null,
      }));
      const all=observations.flatMap(o=>o.anchors);
      return {route,observations,observedOffsetRangeMs:all.length?[Math.min(...all),Math.max(...all)]:null};
    });
  }catch(error){result.error=String(error);result.classification='unverified';}
  finally{Object.assign(result,summarizeCalibrationRuns(result.runs,Boolean(result.error)));await save();}
  return result;
}

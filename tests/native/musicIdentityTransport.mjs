import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { open, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { hash } from './artifactSupport.mjs';

// Complement the existing identity asset (paused native) and resource (lease
// expiry) gates. The test seed is offline synthetic data; playback, pause,
// rename detection and rescan all exercise the actual release application.
export async function checkMusicIdentityTransport({report,dataDirectory,media,paths,originalHashes,script,asynchronous,invoke,click,clickText,launch,closeNormally,assertOfflineFixture,until,screenshot}) {
  const result={ok:false,fixture:{paths,hashes:originalHashes,durations:[85,85,8],channels:[1,4,1]},cases:[],
    boundaries:['No system volume change; fixture app volume 0.0001. No audible-output claim.',
      'Generated fixture; actual UI rescan after physical same-volume rename. Only initial bookmarks seeded via offline verified isolated DB.',
      'Native clock/Listen ID and compatibility media clock/authorized token are independently checked.']};
  const save=()=>writeFile(join(report,'music-identity-transport.json'),JSON.stringify(result,null,2));
  const scanned=await asynchronous(async folder=>{
    const api=window.__TAURI_INTERNALS__,cb=api.transformCallback(()=>{});
    try{return await api.invoke('music_scan_library',{folders:[{path:folder,name:'Identity transport fixture'}],progress:'__CHANNEL__:'+cb});}
    finally{api.unregisterCallback(cb);}
  },media);
  assert.deepEqual(scanned.tracks.map(t=>t.path).sort(),[...paths].sort());
  const ids=paths.map(path=>scanned.tracks.find(t=>t.path===path).id);
  assert.equal(new Set(ids).size,3);result.fixture.ids=ids;
  const snapshot=()=>invoke('music_get_library_snapshot');
  const status=()=>invoke('music_transport_status');
  const element=()=>script(()=>{const a=document.querySelector('audio');return {source:a.currentSrc,paused:a.paused,position:a.currentTime,duration:a.duration};});
  const css=value=>click('css selector',value);
  const button=title=>css('.zune-controls button[title="'+title+'"]');
  const read=()=>{
    const db=new DatabaseSync(join(dataDirectory,'zone.sqlite'),{readOnly:true});
    try{
      db.exec('PRAGMA busy_timeout=2000; BEGIN');
      const hasOccurrence=db.prepare("PRAGMA table_info(music_playback_state)").all().some(row=>row.name==='active_queue_entry_id');
      return {clock:db.prepare('SELECT active_track_id,position_ms,volume'+(hasOccurrence?',active_queue_entry_id':'')+' FROM music_playback_state WHERE id=1').get(),
        tracks:db.prepare('SELECT id,path,missing,unavailable FROM music_tracks').all(),
        sessions:db.prepare('SELECT id,track_id,started_at,ended_at,listened_ms,outcome FROM music_play_sessions ORDER BY started_at,id').all()};
    }finally{db.close();}
  };
  async function seed(index) {
    await closeNormally();await assertOfflineFixture();
    const db=new DatabaseSync(join(dataDirectory,'zone.sqlite'));
    try {
      db.exec('PRAGMA busy_timeout=2000; PRAGMA foreign_keys=ON; BEGIN IMMEDIATE');
      const rows=db.prepare('SELECT id,path FROM music_tracks').all();
      assert.deepEqual(rows.map(r=>r.id).sort(),[...ids].sort());
      assert.deepEqual(rows.map(r=>r.path).sort(),[...paths].sort());
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM music_play_sessions WHERE ended_at IS NULL').get().n,0);
      const now=Date.now();
      db.exec('DELETE FROM music_queue_items; DELETE FROM music_play_history;');
      const add=db.prepare('INSERT INTO music_queue_items(position,track_id,added_at) VALUES(?,?,?)');
      add.run(0,ids[index],now);add.run(1,ids[2],now);
      db.prepare(`INSERT INTO music_playback_state(id,active_track_id,position_ms,shuffle,repeat_mode,volume,updated_at)
        VALUES(1,?,6000,0,'off',0.0001,?) ON CONFLICT(id) DO UPDATE SET active_track_id=excluded.active_track_id,
        position_ms=6000,shuffle=0,repeat_mode='off',volume=0.0001,updated_at=excluded.updated_at`).run(ids[index],now);
      // The isolated current-format fixture explicitly chooses the unique row.
      // Old products have no occurrence field; do not manufacture one there.
      if(db.prepare("PRAGMA table_info(music_playback_state)").all().some(row=>row.name==='active_queue_entry_id')) {
        const selected=db.prepare('SELECT entry_id FROM music_queue_items WHERE track_id=?').all(ids[index]);
        assert.equal(selected.length,1);db.prepare('UPDATE music_playback_state SET active_queue_entry_id=? WHERE id=1').run(selected[0].entry_id);
      }
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
      db.exec('COMMIT');
    }finally{db.close();}
    await launch();
    const live=await snapshot();
    assert.deepEqual(live.playback.queue,[ids[index],ids[2]]);assert.equal(live.playback.activeTrackId,ids[index]);
    assert.ok(live.playback.volume<=.001);assert.equal(live.playback.shuffle,false);
    if(live.playback.queueEntries){assert.equal(live.playback.activeQueueEntryId,live.playback.queueEntries[0].entryId);assert.equal(read().clock.active_queue_entry_id,live.playback.activeQueueEntryId);}
  }
  async function manualScan(index,path) {
    if(!await script(()=>document.querySelector('.titlebar-settings')?.classList.contains('active')))await css('.titlebar-settings');
    await clickText('//nav[@aria-label="设置分区"]','音乐');
    await until(()=>script(()=>!!document.querySelector('.scan-state')),'real scanner ready');
    await until(()=>script(()=>{
      const b=[...document.querySelectorAll('button')].find(e=>e.textContent.trim()==='重新扫描资料库');
      if(!b||b.disabled)return false;b.click();return true;
    }),'actual manual scan');
    await until(async()=>!await script(()=>!!document.querySelector('.scan-state.scanning'))&&(await snapshot()).tracks.some(t=>t.id===ids[index]&&t.path===path),
      'same-volume rename detected with original Track ID');
  }
  const openListen=(db,id)=>db.sessions.filter(s=>s.track_id===id && s.ended_at==null);
  const assertSameListen=(before,after,id)=>{
    const a=openListen(before,id),b=openListen(after,id);
    assert.equal(a.length,1);assert.equal(b.length,1);
    assert.equal(b[0].id,a[0].id,'same physical recording keeps the open Listen');
    assert.equal(after.sessions.filter(s=>s.track_id===id).length,before.sessions.filter(s=>s.track_id===id).length,'no new/closed Listen on rename');
  };
  const assertSameCursor=(before,after)=>{
    if(!before.api.queueEntries) return; // Actual legacy artifact cannot expose this field.
    assert.ok(before.api.activeQueueEntryId,"unique fixture occurrence must be bound");
    assert.equal(before.db.clock.active_queue_entry_id,before.api.activeQueueEntryId);
    assert.equal(after.api.activeQueueEntryId,before.api.activeQueueEntryId);
    assert.equal(after.db.clock.active_queue_entry_id,before.api.activeQueueEntryId);
    assert.deepEqual(after.api.queueEntries,before.api.queueEntries);
    if(before.native){assert.equal(before.native.activeQueueEntryId,before.api.activeQueueEntryId);assert.equal(after.native?.activeQueueEntryId,before.api.activeQueueEntryId);}
  };
  const sample=async()=>({at:Date.now(),native:await status(),element:await element(),db:read(),api:(await snapshot()).playback});
  const movedPath=[join(media,'Native moved.wav'),join(media,'Compatible moved.wav')];
  const token=src=>src?.match(/music-([0-9a-f]{32})/i)?.[1]??null;
  const renameEvidence=async(label,index,source,destination,mode,playing)=>{
    const before=await sample(),id=ids[index],start=mode==='native'?before.native.position:before.element.position;
    const record={label,mode,playing,source,destination,before};result.cases.push(record);await save();
    try{
      assert.equal(before.api.activeTrackId,id);
      assert.equal(mode==='native'?before.native.playing:!before.element.paused,playing);
      assert.equal(hash(await readFile(source)),originalHashes[index]);assert.equal(existsSync(destination),false);
      await rename(source,destination);await manualScan(index,destination);
      await until(async()=>{
        const s=await status(),e=await element();
        if(mode==='native') return s?.id===id&&s.key===before.native.key&&s.playing===playing&&
          (playing?s.position>=start-.1:Math.abs(s.position-start)<.15);
        return s===null&&e.paused===!playing&&token(e.source)&&token(e.source)!==token(before.element.source)&&
          (playing?e.position>=start-.15:Math.abs(e.position-start)<.25);
      },label+' preserved live intent and clock',30000);
      record.after=await sample();
      if(mode==='compatible'){
        await until(async()=>!(await invoke('music_media_touch',{token:token(record.before.element.source)})), 'old location token released after reauthorization');
        assert.equal(await invoke('music_media_touch',{token:token(record.after.element.source)}),true,'new token authorizes current source');
      }
      assert.equal(record.after.api.activeTrackId,id);
      assert.ok(record.after.db.tracks.some(t=>t.id===id&&t.path===destination&&!t.missing&&!t.unavailable));
      assertSameListen(before.db,record.after.db,id);
      assertSameCursor(before,record.after);
      const end=mode==='native'?record.after.native.position:record.after.element.position;
      if(playing)assert.ok(end>=start-.15&&end<=start+(record.after.at-before.at)/1000+1,'clock cannot jump beyond elapsed media');
      assert.ok(hash(await readFile(destination))===originalHashes[index]);
      record.ok=true;
    }catch(error){
      record.ok=false;record.failure=String(error);record.after=await sample().catch(()=>null);await save();await screenshot('identity-'+label+'-failure').catch(()=>{});
      throw error;
    }
    await save();await screenshot('identity-'+label);return record;
  };
  try{
    await seed(0);
    await until(async()=>{const s=await status();return s?.id===ids[0]&&!s.playing&&Math.abs(s.position-6)<.15;},'native bookmarked at 6');
    await button('播放');
    await until(async()=>{const s=await status();return s?.id===ids[0]&&s.playing&&s.position>=8;},'native live at 8');
    await renameEvidence('native-playing-rename',0,paths[0],movedPath[0],'native',true);
    await button('暂停');await until(async()=>!(await status())?.playing,'native paused');
    await renameEvidence('native-paused-return',0,movedPath[0],paths[0],'native',false);
    // The native paused idle releases only the checked source handle after
    // 30 seconds; the controller, bookmark and Listen remain valid.
    const nativeIdle={label:'native-idle-release-resume',before:await sample()};result.cases.push(nativeIdle);await save();
    const canOpenWriter=async()=>{try{const writer=await open(paths[0],'r+');await writer.close();return true;}catch(e){
      if(['EPERM','EACCES','EBUSY','UNKNOWN'].includes(e.code))return false;throw e;
    }};
    try{
      assert.equal(await canOpenWriter(),false,'live checked native source initially denies a competing writer');
      await until(canOpenWriter,'paused native source releases after idle window',45000);
      nativeIdle.idle=await sample();
      assert.equal(nativeIdle.idle.native?.id,ids[0]);assert.equal(nativeIdle.idle.native?.key,nativeIdle.before.native.key);
      assert.equal(nativeIdle.idle.native?.playing,false);assert.ok(Math.abs(nativeIdle.idle.native.position-nativeIdle.before.native.position)<.15);
      assert.equal(nativeIdle.idle.db.clock.active_track_id,ids[0]);assert.ok(Math.abs(nativeIdle.idle.db.clock.position_ms-nativeIdle.before.native.position*1000)<150);
      assertSameListen(nativeIdle.before.db,nativeIdle.idle.db,ids[0]);assertSameCursor(nativeIdle.before,nativeIdle.idle);
      assert.equal(hash(await readFile(paths[0])),originalHashes[0]);
      await button('播放');
      await until(async()=>{const now=await status();return now?.id===ids[0]&&now.key===nativeIdle.before.native.key&&now.playing&&now.position>nativeIdle.before.native.position+.25;},'native resumes after authorized idle reacquisition');
      nativeIdle.after=await sample();assertSameListen(nativeIdle.before.db,nativeIdle.after.db,ids[0]);assertSameCursor(nativeIdle.before,nativeIdle.after);
      await button('暂停');await until(async()=>!(await status())?.playing,'native paused after reacquisition');
      nativeIdle.ok=true;
    }catch(error){nativeIdle.ok=false;nativeIdle.failure=String(error);nativeIdle.after=await sample().catch(()=>null);await save();await screenshot('identity-native-idle-failure').catch(()=>{});throw error;}
    await save();await screenshot('identity-native-idle-release-resume');
    await seed(1);
    await until(async()=>{const e=await element();return e.paused&&token(e.source)&&Math.abs(e.position-6)<.25;},'compatible bookmarked at 6');
    assert.equal(await status(),null);
    await button('播放');
    await until(async()=>{const e=await element();return !e.paused&&e.position>8;},'compatible live at 8');
    await button('暂停');await until(async()=>(await element()).paused,'compatible paused');
    await renameEvidence('compatible-paused-rename',1,paths[1],movedPath[1],'compatible',false);
    await button('播放');await until(async()=>!(await element()).paused,'compatible resumed');
    await renameEvidence('compatible-playing-return',1,movedPath[1],paths[1],'compatible',true);
    await button('暂停');await until(async()=>(await element()).paused,'compatible paused again');
    result.ok=result.cases.length===5&&result.cases.every(x=>x.ok);await save();return result;
  }catch(error){
    result.setupOrStageFailure=String(error);result.last=await sample().catch(()=>null);await save();throw error;
  }finally{
    for(let i=0;i<movedPath.length;i++){
      if(existsSync(movedPath[i])&&!existsSync(paths[i]))await rename(movedPath[i],paths[i]);
    }
  }
}

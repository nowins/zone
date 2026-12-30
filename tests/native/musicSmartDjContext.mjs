import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { basename, join } from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { hash, writeWave } from './artifactSupport.mjs';

// Use the official RIFF INFO chunk, not guessed file-name metadata. Lofty's
// WAV implementation maps INAM/IART/IPRD/IGNR to title/artist/album/genre.
// Unique artists/albums with a common genre give SmartDJ enough candidates
// without introducing licensed music, downloads or external services.
export async function writeSmartDjWave(path, options = {}) {
  await writeWave(path, options);
  const pcm = await readFile(path);
  const title = basename(path, '.wav');
  function chunk(id, value) {
    const result = Buffer.alloc(8 + value.length + value.length % 2);
    result.write(id, 0, 4, 'ascii');
    result.writeUInt32LE(value.length, 4);
    value.copy(result, 8);
    return result;
  }
  const text = content => Buffer.from(content + '\0', 'ascii');
  const list = Buffer.concat([Buffer.from('INFO'), chunk('INAM', text(title)),
    chunk('IART',text('Artist '+title)),chunk('IPRD',text('Album '+title)),chunk('IGNR',text('Rock'))]);
  const bytes = Buffer.concat([pcm,chunk('LIST',list)]);
  bytes.writeUInt32LE(bytes.length-8, 4);
  await writeFile(path,bytes);
  return hash(bytes);
}

export async function checkMusicSmartDjContext(context) {
  const { report, dataDirectory, media, paths, originalHashes, command, script,
    asynchronous, invoke, click, clickText, launch, closeNormally, assertOfflineFixture, until, screenshot } = context;
  const result = { ok: false, fixture: { hashes: originalHashes }, cases: [], boundaries: [
    'Actual isolated Release process, WebView2 pointer/click actions, native transport, production scan and independent SQLite reads.',
    'Only initial scan and playlist use actual IPC; synthetic starting bookmark seeded offline after proven owned process exit. All tested changes are actual UI actions.',
    'Generated RIFF INFO metadata and PCM tones; no real library, network music, system volume or audible-output claim.',
    'No forced RNG, IPC delays or native process crashes; hostile asynchronous ordering is covered by the deterministic production-hook regression.'
  ] };
  const save = () => writeFile(join(report,'music-smartdj-context.json'),JSON.stringify(result,null,2));
  const snapshot = () => invoke('music_get_library_snapshot');
  const native = () => invoke('music_transport_status');
  const radio = sessionId => invoke('music_get_radio_session',{sessionId:sessionId??null});
  const scan = await asynchronous(async folder => {
    const api=window.__TAURI_INTERNALS__, channel=api.transformCallback(()=>{});
    try{return await api.invoke('music_scan_library',{folders:[{path:folder,name:'SmartDJ fixture'}],progress:'__CHANNEL__:'+channel});}
    finally{api.unregisterCallback(channel);}
  },media);
  assert.equal(scan.tracks.length,8);
  assert.deepEqual(scan.tracks.map(t=>t.path).sort(),[...paths].sort());
  const ids=Object.fromEntries(scan.tracks.map(t=>[t.title,t.id]));
  assert.deepEqual(Object.keys(ids).sort(),[...'ABCDEFGH']);
  for(const t of scan.tracks){
    assert.equal(t.artist,'Artist '+t.title,'real metadata required for recommendation fixture');
    assert.equal(t.album,'Album '+t.title);
    assert.ok(t.genres.some(g=>g.toLowerCase()==='rock'));
  }
  result.fixture.tracks=scan.tracks.map(t=>({id:t.id,title:t.title,artist:t.artist,album:t.album,genres:t.genres}));
  const names=new Map(Object.entries(ids).map(([name,id])=>[id,name]));
  const title=id=>names.get(id)??id;
  const labels=list=>list.map(title);
  const playlist={id:'ci-smartdj-ordinary',name:'CI Ordinary EF',description:'Two-track ordinary source',kind:'manual',trackIds:[ids.E,ids.F]};
  await command('POST','/refresh',{});
  await until(()=>script(()=>Boolean(document.querySelector('.quickplay'))&&!document.querySelector('.startup-loading')),'fixture refresh');
  await delay(1100);
  await invoke('music_save_playlists',{playlists:[playlist],removedIds:[]});
  await closeNormally();await assertOfflineFixture();
  // A final live UI checkpoint can supersede an earlier seed. Write only
  // the isolated, synthetic starting bookmark after all its writers exit.
  const db=new DatabaseSync(join(dataDirectory,'zone.sqlite'));
  try {
    db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=2000; BEGIN IMMEDIATE');
    const registered=db.prepare('SELECT id,path FROM music_tracks').all();
    assert.deepEqual(registered.map(r=>r.id).sort(),Object.values(ids).sort());
    assert.deepEqual(registered.map(r=>r.path).sort(),[...paths].sort());
    assert.deepEqual(db.prepare('SELECT track_id FROM music_playlist_items WHERE playlist_id=? ORDER BY position').all(playlist.id).map(r=>r.track_id),playlist.trackIds);
    const now=Date.now();
    db.exec('DELETE FROM music_queue_items; DELETE FROM music_play_history;');
    const insert=db.prepare('INSERT INTO music_queue_items(position,track_id,added_at) VALUES(?,?,?)');
    [ids.A,ids.B].forEach((id,i)=>insert.run(i,id,now));
    db.prepare(`INSERT INTO music_playback_state(id,active_track_id,position_ms,shuffle,repeat_mode,volume,updated_at)
      VALUES(1,?,1000,0,'off',0.0001,?) ON CONFLICT(id) DO UPDATE SET active_track_id=excluded.active_track_id,
      position_ms=1000,shuffle=0,repeat_mode='off',volume=0.0001,updated_at=excluded.updated_at`).run(ids.A,now);
    if(db.prepare("PRAGMA table_info(music_playback_state)").all().some(r=>r.name==="active_queue_entry_id")){
      const entry=db.prepare('SELECT entry_id FROM music_queue_items WHERE track_id=?').get(ids.A).entry_id;
      db.prepare('UPDATE music_playback_state SET active_queue_entry_id=? WHERE id=1').run(entry);
    }
    db.prepare(`INSERT INTO app_settings(key,value_json,updated_at) VALUES('music.selected_playlist_id',?,?)
       ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at`).run(JSON.stringify(playlist.id),now);
    const seeded={state:db.prepare('SELECT * FROM music_playback_state WHERE id=1').get(),queue:db.prepare('SELECT track_id FROM music_queue_items ORDER BY position').all().map(r=>r.track_id)};
    assert.deepEqual(seeded.queue,[ids.A,ids.B]);assert.equal(seeded.state.position_ms,1000);assert.equal(seeded.state.volume,0.0001);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
    db.exec('COMMIT');await writeFile(join(report,'smartdj-fixture-initialization.json'),JSON.stringify(seeded,null,2));
  } catch(error){try{db.exec('ROLLBACK');}catch{} throw error;}finally{db.close();}
  await launch();
  await until(async()=>{
    const s=await snapshot(),p=await native();
    return s.playlists.some(list=>list.id===playlist.id&&list.trackIds.join()===playlist.trackIds.join()) &&
      s.playback.volume<=0.001 && p?.id===ids.A && !p.playing;
  },'independent ordinary source and silent paused initial session');
  const css=value=>click('css selector',value);
  const stageRows=()=>script(()=>[...document.querySelectorAll('.now-panel-upcoming button strong')].map(n=>n.textContent.trim()));
  async function waitTrack(name,playing){
    await until(async()=>{const s=await native();return s?.id===ids[name]&&s.playing===playing;},'native '+name+' playing='+playing);
  }
  async function songs(){
    if(!await script(()=>Boolean(document.querySelector('.collection-track-row')))){
      await clickText('//nav[@aria-label="主要导航"]','收藏');
    }
    await clickText('//nav[@aria-label="收藏视图"]','歌曲');
    await until(()=>script(()=>document.querySelectorAll('.collection-track-row').length===8),'all source rows');
  }
  async function contextClick(name,label){
    await script(id=>[...document.querySelectorAll('.collection-track-row')]
      .find(row=>row.dataset.collectionAnchor===id).scrollIntoView({block:'center'}),ids[name]);
    const found=await command('POST','/element',{using:'css selector',
      value:`.collection-track-row[data-collection-anchor="${ids[name]}"] .collection-track-main`});
    const id=found['element-6066-11e4-a52e-4f735466cecf'];
    await command('POST','/actions',{actions:[{type:'pointer',id:'radio-mouse',parameters:{pointerType:'mouse'},actions:[
      {type:'pointerMove',duration:100,origin:{'element-6066-11e4-a52e-4f735466cecf':id},x:0,y:0},
      {type:'pointerDown',button:2},{type:'pointerUp',button:2}]}]});
    await until(()=>script(()=>document.querySelector('.context-menu')?.style.visibility==='visible'),'real right click menu');
    await click('xpath',`//*[@role="menu"]//button[normalize-space(.)='${label}']`);
    await until(()=>script(()=>!document.querySelector('.context-menu')),'menu dismissed');
  }
  async function openStage(){
    await css('.player-cover');
    await until(()=>script(()=>Boolean(document.querySelector('.now-playing-stage'))),'now playing opened');
    if(!await script(()=>Boolean(document.querySelector('.now-side-panel[aria-hidden="false"]'))))await css('.now-playing-stage [data-now-playing-trigger="queue"]');
    await until(()=>script(()=>Boolean(document.querySelector('.now-panel-current'))&&Boolean(document.querySelector('.now-side-panel[aria-hidden="false"]'))),'radio queue visible');
  }
  async function back(){
    const stage=await command('POST','/element',{using:'css selector',value:'.now-playing-stage'});
    await command('POST','/actions',{actions:[{type:'pointer',id:'radio-mouse',parameters:{pointerType:'mouse'},actions:[
      {type:'pointerMove',duration:100,origin:{'element-6066-11e4-a52e-4f735466cecf':stage['element-6066-11e4-a52e-4f735466cecf']},x:0,y:0}]}]});
    await until(()=>script(()=>document.querySelector('.now-back')?.getAttribute('aria-hidden')==='false'),'stage controls awake');
    await css('.now-back');await until(()=>script(()=>!document.querySelector('.now-back')),'returned from stage');await delay(500);
  }
  function sqlite(){
    const db=new DatabaseSync(join(dataDirectory,'zone.sqlite'),{readOnly:true});
    try{
      db.exec('PRAGMA busy_timeout=2000; BEGIN');
      const pointer=db.prepare("SELECT value_json FROM app_settings WHERE key='radio.active_session_id'").get();
      return {queue:labels(db.prepare('SELECT track_id FROM music_queue_items ORDER BY position').all().map(r=>r.track_id)),
        active: title(db.prepare('SELECT active_track_id FROM music_playback_state WHERE id=1').get()?.active_track_id),
        radioPointer:pointer?JSON.parse(pointer.value_json):null,
        radios:db.prepare('SELECT id,seed_id,seed_label,status FROM radio_sessions ORDER BY created_at,id').all(),
        radioItems:db.prepare('SELECT session_id,track_id,role FROM radio_session_items ORDER BY session_id,role,track_id').all(),
      };
    }finally{db.close();}
  }
  let oldId;
  async function observe(name,verify){
    await delay(1250);
    const snap=await snapshot(), p=await native(), activeRadio=await radio(), oldRadio=oldId?await radio(oldId):null;
    const r={name,api:{queue:labels(snap.playback.queue),active:title(snap.playback.activeTrackId),
      radio:activeRadio,old:oldRadio},db:sqlite(),transport:p?{id:title(p.id),playing:p.playing,position:p.position}:null,stage:await stageRows()};
    result.cases.push(r);
    try{
      assert.deepEqual(r.db.queue,r.api.queue,'independent SQLite and snapshot queue agree');
      assert.equal(r.db.active,r.api.active,'independent SQLite and snapshot selected recording agree');
      assert.equal(activeRadio?.id??null,r.db.radioPointer,'production active radio matches SQLite pointer');
      verify(r);r.ok=true;
    }catch(error){r.ok=false;r.failure=error.message;}
    console.log(JSON.stringify(r));await save();await screenshot('radio-'+name);return r;
  }
  function ordinary(r,active,playing){
    assert.equal(r.transport?.id,active);assert.equal(r.transport?.playing,playing);
    assert.deepEqual(r.db.queue,['E','F'],'ordinary source must remain exactly two tracks');
    assert.equal(r.db.radioPointer,null,'old active radio pointer must be cleared');
    assert.equal(r.api.radio,null,'no active radio');
    assert.equal(r.api.old?.status,'stopped');
    assert.equal(r.db.radios.find(s=>s.id===oldId)?.status,'stopped');
  }
  await songs();await contextClick('B','开始 SmartDJ');
  await waitTrack('B',true);
  const started=await until(async()=>{const r=await radio();return r?.status==='playing'?r:null;},'native radio persisted');
  oldId=started.id;
  await openStage();
  const initial=await observe('started',r=>{
    assert.equal(r.db.radioPointer,oldId);assert.equal(r.api.old.status,'playing');assert.equal(r.transport.id,'B');
    assert.equal(r.stage[0],'B');
    assert.ok(r.db.queue.length>=3,'tagged fixture must produce recommendations outside ordinary EF');
  });
  // This is a fixture precondition rather than a baseline product failure:
  // a degenerate one-track radio would not demonstrate cursor semantics.
  assert.ok(initial.db.queue.length>=3&&initial.stage.some(n=>!['B','E','F'].includes(n)),'meaningful recommendation horizon required');
  const selected=initial.stage.find(n=>!['B','E','F'].includes(n));
  await click('xpath',`//*[contains(concat(" ",normalize-space(@class)," ")," now-panel-upcoming ")]//button[.//strong[normalize-space(.)='${selected}']]`);
  await waitTrack(selected,true);
  await observe('radio-queue-cursor',r=>{
    assert.equal(r.db.radioPointer,oldId);assert.equal(r.api.old.status,'playing');
    assert.deepEqual(r.db.queue,initial.db.queue,'queue selection must not create a new source');
    assert.equal(r.transport.id,selected);
  });
  await back();
  await clickText('//nav[@aria-label="收藏视图"]','播放列表');
  await css('.playlist-list button[title="CI Ordinary EF"]');
  await until(()=>script(()=>[...document.querySelectorAll('.playlist-content .collection-track-row strong')].map(n=>n.textContent.trim()).join('')==='EF'),'actual ordinary playlist rows');
  await contextClick('E','播放');await waitTrack('E',true);
  await observe('ordinary-source',r=>ordinary(r,'E',true));
  await css('.zune-controls button[title="下一首"]');await waitTrack('F',true);
  await observe('ordinary-next',r=>ordinary(r,'F',true));
  await css('.zune-play');await waitTrack('F',false);
  await closeNormally();await launch();await waitTrack('F',false);
  await observe('ordinary-reopened',r=>ordinary(r,'F',false));
  result.ok=result.cases.every(c=>c.ok);await save();return result;
}

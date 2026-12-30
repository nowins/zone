import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { realpath, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

// Actual release executable, native output clock and independent read-only SQL;
// production media scan and an offline isolated bookmark seed prepare the fixture, with all seek,
// play, pause, next and natural-end operations through the actual transport UI.
export async function checkMusicListenEvidence(context) {
  const { report, dataDirectory, media, paths, originalHashes, command, script,
    asynchronous, invoke, click, launch, closeNormally, until, screenshot, ownedProcesses } = context;
  const result = { ok:false, fixture:{hashes:originalHashes, durations:[85,5,8]}, seeds:[], cases:[],
    boundaries:['Actual application audio volume 0.0001; no hardware-output or audible claim.',
      'Seeded only the isolated generated fixture playback bookmark and queue in offline SQLite after the prior process/writer exited; seek uses actual slider input event, remaining controls use WebDriver clicks.',
      'Playback clock and SQLite independently establish media consumption; low-volume WAV fixtures are synthetic.'] };
  const save = () => writeFile(join(report,'music-listen-evidence.json'),JSON.stringify(result,null,2));
  const scan = await asynchronous(async folder => {
    const api=window.__TAURI_INTERNALS__, cb=api.transformCallback(()=>{});
    try{return await api.invoke('music_scan_library',{folders:[{path:folder,name:'Listen evidence'}],progress:'__CHANNEL__:'+cb});}
    finally{api.unregisterCallback(cb);}
  },media);
  assert.equal(scan.tracks.length,3);
  assert.deepEqual(scan.tracks.map(t=>t.path).sort(),[...paths].sort());
  const ids=Object.fromEntries(scan.tracks.map(t=>[t.title,t.id]));
  assert.deepEqual(Object.keys(ids).sort(),['Long','Short','Successor']);
  result.fixture.ids=ids;
  const status=()=>invoke('music_transport_status');
  const css=value=>click('css selector',value);
  const read=()=>{
    const db=new DatabaseSync(join(dataDirectory,'zone.sqlite'),{readOnly:true});
    try {
      db.exec('PRAGMA busy_timeout=2000; BEGIN');
      return { sessions:db.prepare('SELECT id,track_id,started_at,ended_at,start_position_ms,end_position_ms,duration_ms,listened_ms,outcome,session_kind FROM music_play_sessions ORDER BY started_at,id').all(),
        stats:db.prepare('SELECT track_id,play_count,complete_count,skip_count,total_listen_ms FROM music_track_stats').all() };
    } finally{db.close();}
  };
  const wait= (name,playing,pos=0,timeout=30000) => until(async()=>{
    const s=await status();return s?.id===ids[name] && s.playing===playing && s.position>=pos ? s : null;
  },name+' clock '+playing+' @'+pos,timeout);
  const endedIds=()=>new Set(read().sessions.filter(s=>s.ended_at!=null).map(s=>s.id));
  const terminal=(name,prior)=>until(()=>read().sessions.find(s=>s.track_id===ids[name] && s.ended_at!=null && !prior.has(s.id)),name+' terminal row');
  const start=async(name,queue)=>{
    // Seed only the generated fixture after the native/UI checkpoint writer
    // has exited. Live save-before-close can be overwritten by the preceding
    // source's final native checkpoint (a fixture race, not product behavior).
    await closeNormally();
    assert.equal(ownedProcesses().length,0);
    const profile=await realpath(dataDirectory), parent=await realpath(process.env.APPDATA);
    assert.equal(dirname(profile).toLowerCase(),parent.toLowerCase());
    assert.match(basename(profile),/^com\.zone\.player\.ci\.run-[a-zA-Z0-9-]+$/);
    const dbPath=await realpath(join(profile,'zone.sqlite'));
    assert.equal(dirname(dbPath).toLowerCase(),profile.toLowerCase());
    const fixtureIds=queue.map(n=>ids[n]), trackId=ids[name];
    const db=new DatabaseSync(dbPath);
    let seeded;
    try {
      db.exec('PRAGMA busy_timeout=2000; PRAGMA foreign_keys=ON; BEGIN IMMEDIATE');
      const registered=db.prepare('SELECT id,path FROM music_tracks').all();
      assert.deepEqual(registered.map(r=>r.path).sort(),[...paths].sort());
      assert.deepEqual(registered.map(r=>r.id).sort(),Object.values(ids).sort());
      assert.equal(db.prepare('SELECT count(*) AS n FROM music_play_sessions WHERE ended_at IS NULL').get().n,0,'previous playback writer must be fully settled before new seed');
      const now=Date.now();
      db.prepare(`INSERT INTO music_playback_state(id,active_track_id,position_ms,shuffle,repeat_mode,volume,updated_at)
        VALUES(1,?,0,0,'off',0.0001,?) ON CONFLICT(id) DO UPDATE SET active_track_id=excluded.active_track_id,
        position_ms=0,shuffle=0,repeat_mode='off',volume=0.0001,updated_at=excluded.updated_at`).run(trackId,now);
      db.exec('DELETE FROM music_queue_items; DELETE FROM music_play_history;');
      const insert=db.prepare('INSERT INTO music_queue_items(position,track_id,added_at) VALUES(?,?,?)');
      fixtureIds.forEach((id,i)=>insert.run(i,id,now));
      // Old artifacts had only Track ID. For occurrence-aware builds bind a
      // unique seed cursor after inserting rows, never pick a duplicate.
      if (db.prepare("PRAGMA table_info(music_playback_state)").all().some(row=>row.name==="active_queue_entry_id")) {
        const matches=db.prepare("SELECT entry_id FROM music_queue_items WHERE track_id=?").all(trackId);
        db.prepare("UPDATE music_playback_state SET active_queue_entry_id=? WHERE id=1").run(matches.length===1?matches[0].entry_id:null);
      }
      db.exec('COMMIT');
      seeded={state:db.prepare('SELECT active_track_id,position_ms,shuffle,repeat_mode,volume FROM music_playback_state WHERE id=1').get(),
        queue:db.prepare('SELECT track_id FROM music_queue_items ORDER BY position').all().map(r=>r.track_id)};
      assert.deepEqual({...seeded.state},{active_track_id:trackId,position_ms:0,shuffle:0,repeat_mode:'off',volume:0.0001});
      assert.deepEqual(seeded.queue,fixtureIds);
    } finally{db.close();}
    await launch();
    const restored=await invoke('music_get_library_snapshot'), native=await wait(name,false);
    assert.equal(restored.playback.activeTrackId,trackId);
    assert.deepEqual(restored.playback.queue,fixtureIds);
    assert.equal(restored.playback.shuffle,false);
    assert.equal(restored.playback.repeat,'off');
    assert.ok(native.position<0.1,'fresh paused bookmark is at zero');
    assert.ok(restored.playback.volume<=0.001);
    result.seeds.push({name,seeded,restored:restored.playback,native});await save();
  };
  const button=title=>css('.zune-controls button[title="'+title+'"]');
  const play=()=>button('播放'), pause=()=>button('暂停'), next=()=>button('下一首');
  const seek=async(name,value,playing)=>{
    await script(value=>{
      const bar=document.querySelector('.zune-progress input');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(bar,String(value));
      bar.dispatchEvent(new Event('input',{bubbles:true}));
    },value);
    return until(async()=>{
      const s=await status(); return s?.id===ids[name] && s.playing===playing && Math.abs(s.position-value)<1.5 ? s : null;
    },'actual seek to '+value);
  };
  const stat=(data,name)=>data.stats.find(s=>s.track_id===ids[name])??{play_count:0,complete_count:0,skip_count:0,total_listen_ms:0};
  const caseResult=async(label,name,prior,before,verify)=>{
    const row=await terminal(name,prior), data=read(), active=await status();
    const current=stat(data,name);
    const delta=Object.fromEntries(['play_count','complete_count','skip_count','total_listen_ms'].map(k=>[k,current[k]-before[k]]));
    const record={label,row,delta,active};
    result.cases.push(record);
    try{
      assert.equal(row.session_kind,'music');assert.equal(delta.total_listen_ms,row.listened_ms);
      assert.equal(data.sessions.filter(r=>r.id===row.id).length,1);
      verify(row,delta,active);record.ok=true;
    }catch(error){record.ok=false;record.failure=error.message;}
    console.log(JSON.stringify(record));await save();await screenshot('listen-'+label);
    return record;
  };
  // Original 85 second audit: listen ~3s, seek to 78, explicit next.
  await start('Long',['Long','Successor']);let prior=endedIds(), before=stat(read(),'Long');
  await play();await wait('Long',true,3.2);await seek('Long',78,true);await next();await wait('Successor',true);
  const forward=await caseResult('seek78-next','Long',prior,before,(row,delta)=>{
    assert.ok(row.listened_ms>=3000&&row.listened_ms<7000);assert.ok(row.end_position_ms>=77000);
    assert.equal(delta.complete_count,0,'jumping near the end is not completion');
    assert.equal(delta.skip_count,1,'early user next is a skip despite far position');
  });
  await pause();
  // Forward and backward seek while paused, with a bounded resumed interval.
  await start('Long',['Long','Successor']);prior=endedIds();before=stat(read(),'Long');
  await play();await wait('Long',true,3.1);await pause();await wait('Long',false);
  await seek('Long',78,false);await delay(1600);await seek('Long',12,false);await delay(1200);
  await play();await wait('Long',true,13.1);await next();await wait('Successor',true);
  const backwards=await caseResult('seek-back-next','Long',prior,before,(row,delta)=>{
    assert.ok(row.listened_ms>=3900&&row.listened_ms<7000);
    assert.ok(row.end_position_ms>=13000&&row.end_position_ms<15000,'terminal clock is actual position, not max reached');
    assert.equal(delta.complete_count,0);assert.equal(delta.skip_count,1);
  });
  await pause();
  // A real Ended event after seeking is not an earned completion.
  await start('Long',['Long','Successor']);prior=endedIds();before=stat(read(),'Long');
  await play();await wait('Long',true,.2);await seek('Long',84,true);await wait('Successor',true);
  const eof=await caseResult('seek-eof','Long',prior,before,(row,delta)=>{
    assert.ok(row.listened_ms<3000);assert.ok(row.end_position_ms>=84000);
    assert.equal(delta.complete_count,0);assert.equal(delta.play_count,0);
    assert.equal(delta.skip_count,0,'natural EOF is not a user skip');
  });
  await pause();
  // Uninterrupted actual short song and natural automatic successor.
  await start('Short',['Short','Successor']);prior=endedIds();before=stat(read(),'Short');
  await play();await wait('Short',true,.2);await wait('Successor',true);
  const completed=await caseResult('natural-short','Short',prior,before,(row,delta)=>{
    assert.ok(row.listened_ms>=4500&&row.listened_ms<=5100);assert.equal(row.end_position_ms,5000);
    assert.equal(delta.complete_count,1);assert.equal(delta.play_count,1);assert.equal(delta.skip_count,0);
  });
  await pause();
  // Ordinary long song, continuous actual media through 90% then user Next.
  await start('Long',['Long','Successor']);prior=endedIds();before=stat(read(),'Long');
  await play();await wait('Long',true,77.0,100000);await next();await wait('Successor',true);
  const long=await caseResult('actual-long-90-percent','Long',prior,before,(row,delta)=>{
    assert.ok(row.listened_ms>=76500&&row.listened_ms<85000);
    assert.equal(delta.complete_count,1);assert.equal(delta.play_count,1);assert.equal(delta.skip_count,0);
  });
  await pause();
  const terminalSnapshot=read().sessions.filter(row=>[forward.row.id,backwards.row.id,eof.row.id,completed.row.id,long.row.id].includes(row.id));
  await closeNormally(); await launch();
  const after=read().sessions.filter(row=>terminalSnapshot.some(s=>s.id===row.id));
  const reboot={label:'restart-terminal-idempotence',before:terminalSnapshot,after,ok:true};
  try{assert.deepEqual(after,terminalSnapshot);assert.equal(after.length,5);}
  catch(error){reboot.ok=false;reboot.failure=error.message;}
  result.cases.push(reboot);await screenshot('listen-restart-terminal-idempotence');result.ok=result.cases.every(s=>s.ok);
  await save();return result;
}

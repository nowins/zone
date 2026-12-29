import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { open,readFile,writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { hash } from './artifactSupport.mjs';

// Actual Settings decisions on the synthetic Encoded/Retagged AAC M4A pair.
// The old history/favorite/bookmark data is seeded via production commands;
// stale and damaged candidate rejection is verified at the actual IPC boundary.
export async function checkMusicIdentityConfirmation({root,report,dataDirectory,media,paths,originalHashes,script,asynchronous,invoke,click,clickText,launch,closeNormally,until,screenshot,resizeWindow}) {
  const initial=await readFile(join(root,'tests/fixtures/track-identity/Encoded.m4a'));
  const modified=await readFile(join(root,'tests/fixtures/track-identity/Retagged.m4a'));
  const initialHash=hash(initial),modifiedHash=hash(modified);
  assert.notEqual(initialHash,modifiedHash);assert.deepEqual(originalHashes,[initialHash,initialHash]);
  const result={ok:false,fixture:{paths,initialHash,modifiedHash},cases:[],layouts:[],
    boundaries:['Generated authorized M4A fixture; initial stats seeded through actual production persistence commands.',
      'Both decisions use real Settings controls and confirm dialog. Stale/damaged requests use actual IPC rejection; no mock.',
      'Raw M4A bytes differ; user confirmation is not algorithmic proof of audio equivalence. No audible-output claim.']};
  const save=()=>writeFile(join(report,'music-identity-confirmation.json'),JSON.stringify(result,null,2));
  const snapshot=()=>invoke('music_get_library_snapshot'), pending=()=>invoke('music_list_identity_conflicts');
  const scan=await asynchronous(async folder=>{
    const api=window.__TAURI_INTERNALS__,cb=api.transformCallback(()=>{});
    try{return await api.invoke('music_scan_library',{folders:[{path:folder,name:'M4A identity fixture'}],progress:'__CHANNEL__:'+cb});}
    finally{api.unregisterCallback(cb);}
  },media);
  const ids=paths.map(path=>scan.tracks.find(t=>t.path===path)?.id);
  assert.ok(ids.every(Boolean));assert.equal(new Set(ids).size,2);result.fixture.ids=ids;
  const activity=Object.fromEntries(ids.map((id,i)=>[id,{addedAt:100+i,playCount:8+i,completedCount:5+i,skipCount:2,lastPlayedAt:200+i,lastSkippedAt:null}]));
  const playlist={id:'ci-m4a-identity',name:'M4A identity evidence',description:'Historical fixture relations',kind:'manual',trackIds:ids};
  const pins=ids.map((id,i)=>({id:'track:'+id,kind:'track',targetId:id,createdAt:100+i,size:'medium',tone:'cover',live:false}));
  // Preserve the real existing favorites definition, not a fabricated kind.
  const beforeSeed=await snapshot(), favorite=beforeSeed.playlists.find(p=>p.id==='favorites');assert.ok(favorite);
  await invoke('music_save_playlists',{playlists:[{...favorite,trackIds:ids},playlist],removedIds:[]});
  await invoke('music_save_home_pins',{pins});
  await invoke('music_save_track_activity',{activity});
  await invoke('music_save_playback_state',{playback:{activeTrackId:ids[0],positionSeconds:3,queue:ids,playHistory:ids,volume:.0001,shuffle:false,repeat:'off',selectedPlaylistId:playlist.id}});
  await closeNormally();await launch();
  const read=()=>{
    const db=new DatabaseSync(join(dataDirectory,'zone.sqlite'),{readOnly:true});
    try{
      db.exec('PRAGMA busy_timeout=2000; BEGIN');
      return {tracks:db.prepare('SELECT id,path,title,location_claimed,missing,unavailable,identity_origin FROM music_tracks ORDER BY id').all(),
        pending:db.prepare('SELECT track_id,path,token,whole_sha256 FROM music_identity_pending ORDER BY track_id').all(),
        confirmations:db.prepare('SELECT track_id,whole_sha256 FROM music_identity_confirmations ORDER BY track_id').all(),
        stats:db.prepare('SELECT track_id,play_count,complete_count,skip_count FROM music_track_stats ORDER BY track_id').all(),
        items:db.prepare('SELECT playlist_id,track_id,position FROM music_playlist_items ORDER BY playlist_id,position').all(),
        pins:db.prepare('SELECT target_id FROM music_home_pins ORDER BY position').all(),
        queue:db.prepare('SELECT track_id FROM music_queue_items ORDER BY position').all(),
        history:db.prepare('SELECT track_id FROM music_play_history ORDER BY position').all(),
        state:db.prepare('SELECT active_track_id,position_ms FROM music_playback_state WHERE id=1').get()};
    }finally{db.close();}
  };
  const capture=async(label)=>{
    const row={label,api:await snapshot(),pending:await pending(),db:read()};result.cases.push(row);await save();await screenshot('identity-confirm-'+label);return row;
  };
  const historical=row=>{
    for(let i=0;i<ids.length;i++){
      const id=ids[i],stat=row.db.stats.find(s=>s.track_id===id);
      assert.deepEqual({...stat},{track_id:id,play_count:8+i,complete_count:5+i,skip_count:2});
      assert.ok(row.db.items.some(x=>x.playlist_id==='favorites'&&x.track_id===id));
      assert.ok(row.db.items.some(x=>x.playlist_id===playlist.id&&x.track_id===id));
      assert.ok(row.db.pins.some(x=>x.target_id===id));
    }
    assert.deepEqual(row.db.queue.map(x=>x.track_id),ids);assert.deepEqual(row.db.history.map(x=>x.track_id),ids);
    assert.equal(row.db.state.active_track_id,ids[0]);
  };
  const settings=async()=>{
    if(!await script(()=>document.querySelector('.titlebar-settings')?.classList.contains('active')))await click('css selector','.titlebar-settings');
    await clickText('//nav[@aria-label="设置分区"]','音乐');
    await until(()=>script(()=>!!document.querySelector('.scan-state')),'real Settings music scanner');
  };
  const manualScan=async(predicate,label)=>{
    await settings();
    await until(()=>script(()=>{
      const b=[...document.querySelectorAll('button')].find(e=>e.textContent.trim()==='重新扫描资料库');
      if(!b||b.disabled)return false;b.click();return true;
    }),'actual rescan '+label);
    await until(async()=>!await script(()=>!!document.querySelector('.scan-state.scanning'))&&await predicate(await pending()),label,30000);
  };
  const dialogChoice=async(index,same)=>{
    const p=paths[index], label=same?'确认是同一录音':'作为新曲目接纳';
    await settings();await until(()=>script(path=>[...document.querySelectorAll('section[aria-labelledby="identity-conflicts-heading"] .folder-row')].some(r=>[...r.querySelectorAll('span')].some(s=>s.title===path)),p),'exact pending path in Settings');
    const size=same?[920,620]:[1180,760];
    const nativeWindow=await resizeWindow(...size);
    // Real viewport and visible layout, not a synthetic CSS container. Scroll
    // only the owned app's Settings to the row; then query pointer hit targets.
    await script(path=>{
      const row=[...document.querySelectorAll('section[aria-labelledby="identity-conflicts-heading"] .folder-row')].find(r=>[...r.querySelectorAll('span')].some(s=>s.title===path));
      row.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});
    },p);
    await asynchronous(async()=>{await document.fonts.ready;await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));return true;});
    const layout=await script(path=>{
      const row=[...document.querySelectorAll('section[aria-labelledby="identity-conflicts-heading"] .folder-row')].find(r=>[...r.querySelectorAll('span')].some(s=>s.title===path));
      const copy=row.querySelector('.folder-row-copy'), box=row.getBoundingClientRect();
      const bounds=element=>{const r=element.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height,right:r.right,bottom:r.bottom};};
      const actions=[...row.querySelectorAll('button')].map(button=>{
        const b=bounds(button), hit=document.elementFromPoint(b.x+b.width/2,b.y+b.height/2);
        return {label:button.textContent.trim(),enabled:!button.disabled,insideRow:b.x>=box.x-1&&b.right<=box.right+1&&b.y>=box.y-1&&b.bottom<=box.bottom+1,
          hit:hit===button||button.contains(hit),width:b.width,clientWidth:button.clientWidth,scrollWidth:button.scrollWidth};
      });
      const pathInfo=[...copy.querySelectorAll('span')].find(span=>span.title===path);
      return {width:innerWidth,height:innerHeight,dpr:devicePixelRatio,row:bounds(row),copy:bounds(copy),
        path:{title:pathInfo?.title,width:pathInfo?.clientWidth,scrollWidth:pathInfo?.scrollWidth},actions};
    },p);
    result.layouts.push({nativeWindow,layout});await save();
    await screenshot('identity-confirm-layout-'+size.join('x'));
    assert.deepEqual([layout.width,layout.height],size);
    assert.ok(layout.copy.width>=layout.row.width-20,'identity copy must fill the real row, not the folder icon slot');
    assert.equal(layout.path.title,p,'long path remains inspectable through native title');
    assert.ok(layout.path.width>0&&layout.path.width<=layout.copy.width+1);
    assert.deepEqual(layout.actions.map(a=>a.label),['作为新曲目接纳','确认是同一录音']);
    assert.ok(layout.actions.every(a=>a.enabled&&a.insideRow&&a.hit&&a.width>0&&a.scrollWidth<=a.clientWidth+1),'both visible actions must fit and receive a native pointer');
    await click('xpath',`//section[@aria-labelledby="identity-conflicts-heading"]//div[contains(@class,'folder-row')][.//span[@title='${p}']]//button[normalize-space(.)='${label}']`);
    await until(()=>script(same=>document.querySelector('#confirm-music-identity')?.textContent.includes(same?'确认是同一录音':'把当前文件作为新曲目'),same),'correct identity dialog');
    await screenshot('identity-confirm-dialog-'+(same?'same':'new'));
    await click('css selector','[role="dialog"] button[type="submit"]');
    await until(async()=>!await script(()=>!!document.querySelector('#confirm-music-identity'))&&!(await pending()).some(c=>c.trackId===ids[index]),'decision resolved by real UI',30000);
  };
  // The active paused recording still owns a checked native read handle until
  // its real idle timeout. Mutate only after Windows permits a writer; do not
  // bypass file sharing/authorization or ask the product to release early.
  const waitWritable=async path=>{
    await until(async()=>{
      try {const file=await open(path,'r+');await file.close();return true;}
      catch(error) {if(['EPERM','EACCES','EBUSY','UNKNOWN'].includes(error.code)) return false;throw error;}
    },'actual Windows fixture writer becomes available after real idle',45000);
  };
  const replaceFixture=async(path,bytes)=>{await waitWritable(path);await writeFile(path,bytes);};
  try{
    historical(await capture('baseline'));
    await replaceFixture(paths[0],modified);await replaceFixture(paths[1],modified);
    await manualScan(items=>ids.every(id=>items.some(c=>c.trackId===id)),'both M4A modifications pending');
    const initialPending=await capture('pending-valid');historical(initialPending);
    assert.deepEqual(initialPending.db.pending.map(p=>p.track_id).sort(),[...ids].sort());
    assert.ok(initialPending.db.tracks.filter(t=>ids.includes(t.id)).every(t=>t.location_claimed===1&&t.unavailable===1&&t.missing===0));
    assert.equal(initialPending.api.tracks.length,0,'ambiguous existing recording unavailable, not duplicate');
    assert.equal(initialPending.db.confirmations.length,0);
    const tokenA=initialPending.pending.find(p=>p.trackId===ids[0]).token;
    await replaceFixture(paths[0],initial);
    await assert.rejects(invoke('music_resolve_identity_conflict',{trackId:ids[0],token:tokenA,sameRecording:false}),'old valid token cannot adopt a file changed again');
    historical(await capture('stale-token-rejected'));
    await replaceFixture(paths[0],modified);
    await manualScan(items=>ids.every(id=>items.some(c=>c.trackId===id)),'valid candidates refreshed');
    const tokenB=(await pending()).find(p=>p.trackId===ids[1]).token;
    await replaceFixture(paths[1],Buffer.from('invalid truncated audio'));
    await assert.rejects(invoke('music_resolve_identity_conflict',{trackId:ids[1],token:tokenB,sameRecording:true}),'actual damaged input cannot receive old recording identity');
    await manualScan(items=>!items.some(c=>c.trackId===ids[1]),'invalid candidate not offered for confirmation');
    const damaged=await capture('damaged-rejected');historical(damaged);
    assert.ok(damaged.db.tracks.some(t=>t.id===ids[1]&&t.unavailable===1));assert.equal(damaged.db.confirmations.length,0);
    await replaceFixture(paths[1],modified);
    await manualScan(items=>ids.every(id=>items.some(c=>c.trackId===id)),'restore valid M4A pending');
    await dialogChoice(0,false);
    await until(async()=>(await snapshot()).tracks.some(t=>t.path===paths[0]&&t.id!==ids[0]),'new independent recording appears');
    const accepted=await capture('accepted-new');historical(accepted);
    const newId=accepted.api.tracks.find(t=>t.path===paths[0]).id;
    assert.ok(newId!==ids[0]&&newId!==ids[1]);assert.ok(accepted.db.tracks.some(t=>t.id===ids[0]&&t.location_claimed===0&&t.missing===1));
    assert.ok(accepted.db.tracks.some(t=>t.id===newId&&t.location_claimed===1&&!t.missing&&!t.unavailable));
    assert.ok(!accepted.db.stats.some(s=>s.track_id===newId&&s.play_count>0));
    assert.ok(!accepted.db.items.some(x=>x.track_id===newId));assert.ok(!accepted.db.pins.some(x=>x.target_id===newId));
    assert.ok(!accepted.db.queue.some(x=>x.track_id===newId));assert.equal(accepted.db.confirmations.length,0);
    await dialogChoice(1,true);
    await until(async()=>(await snapshot()).tracks.some(t=>t.path===paths[1]&&t.id===ids[1]),'same confirmed recording visible');
    const confirmed=await capture('confirmed-same');historical(confirmed);
    assert.ok(confirmed.db.tracks.some(t=>t.id===ids[1]&&t.location_claimed===1&&!t.missing&&!t.unavailable&&t.identity_origin==='legacy'));
    assert.deepEqual(confirmed.db.confirmations.map(x=>({...x})),[{track_id:ids[1],whole_sha256:modifiedHash}]);
    assert.deepEqual(confirmed.db.pending,[]);
    await closeNormally();await launch();
    const reopened=await capture('reopened-decisions');historical(reopened);
    assert.ok(reopened.api.tracks.some(t=>t.path===paths[0]&&t.id===newId));
    assert.ok(reopened.api.tracks.some(t=>t.path===paths[1]&&t.id===ids[1]));
    assert.deepEqual(reopened.db.confirmations,confirmed.db.confirmations);
    assert.deepEqual(reopened.db.pending,[]);
    result.ok=true;await save();return result;
  }catch(error){result.failure=String(error);result.last={pending:await pending().catch(()=>null),db:read()};await save();throw error;}
  finally{try{for(const path of paths)await replaceFixture(path,initial);}catch(error){result.cleanupFailure=String(error);await save();if(result.ok)throw error;}}
}

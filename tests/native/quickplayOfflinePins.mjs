import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { resizeNativeWindow } from './surfaceHandoff.mjs';

/** Full native Quickplay lifecycle with real scanned local metadata and a
 * deliberately seeded saved pin wall. No audio playback or external content. */
export async function checkQuickplayOfflinePins(context) {
  const {report,dataDirectory,fixture,invoke,asynchronous,command,script,click,until,screenshot,closeNormally,launch}=context;
  const out={format:'ZoneNativeQuickplayOfflinePinsV1',ok:false,cases:[],
    fixtureManifestSha256:fixture.manifestSha256,
    boundaries:['Real backend scanning, source enable/disable, SQLite pin fixture, native Quickplay controls, cold reopen.',
      'Fixture seeds 12 saved identities derived from the real scan; no production media, external network, or audio playback.',
      'Legacy opaque track IDs have no saved display names; unavailable labels show the actual identity and slot, not guessed metadata.']};
  const save=()=>writeFile(join(report,'quickplay-offline-pins.json'),JSON.stringify(out,null,2));
  async function check(name,actual,expected) {
    const row={name,actual,expected,ok:false};out.cases.push(row);
    try{assert.deepEqual(actual,expected);row.ok=true;}catch(e){row.error=String(e);}
    await save();
  }
  const snapshot=()=>invoke('music_get_library_snapshot');
  const transport=()=>invoke('music_transport_status');
  const ready=()=>until(()=>script(()=>Boolean(document.querySelector('.quickplay'))&&!document.querySelector('.startup-loading')),'Real Quickplay startup');
  const reload=async()=>{await command('POST','/refresh',{});await ready();};
  const ui=()=>script(()=>({
    pins:[...document.querySelectorAll('.quick-pin')].map(el=>{
      const disabled=el.querySelector('.quick-pin-unavailable');
      return {id:el.dataset.pinId,unavailable:!!disabled,label:disabled?.title??null,
        slot:disabled?.querySelector('.quick-pin-unavailable-number')?.textContent??null,
        unavailableTitle:disabled?.querySelector('strong')?.textContent??null,
        unavailableArtist:disabled?.querySelector('small')?.textContent??null,
        tone:el.style.getPropertyValue('--pin-tone'),size:[...el.classList].find(c=>['small','medium','wide','large'].includes(c))};
    }),
    edit:!!document.querySelector('.quick-pins-edit'),editing:document.querySelector('.quick-pins-edit')?.getAttribute('aria-pressed')==='true',
    emptyPin:!!document.querySelector('.quick-pins-empty'),emptyQuickplay:!!document.querySelector('.quickplay-empty-content'),
    selected:document.querySelector('.quick-pin.selected')?.dataset.pinId??null,
    viewport:[innerWidth,innerHeight,devicePixelRatio],
  }));
  const pinsOf=list=>list.map(p=>({id:p.id,kind:p.kind,targetId:p.targetId,createdAt:p.createdAt,
    size:p.size??null,tone:p.tone??null,live:p.live??null}));
  function dbState(){
    const db=new DatabaseSync(join(dataDirectory,'zone.sqlite'),{readOnly:true});
    try{db.exec('PRAGMA busy_timeout=2000');
      return {
        pins:db.prepare('SELECT id,kind,target_id,position,created_at,size,tone,live FROM music_home_pins ORDER BY position').all(),
        history:db.prepare('SELECT COUNT(*) AS n FROM music_play_history').get().n,
        sessions:db.prepare('SELECT COUNT(*) AS n FROM music_play_sessions').get().n,
        tracks:db.prepare('SELECT id,title,artist,album,missing FROM music_tracks ORDER BY id').all()
      };
    }finally{db.close();}
  }
  async function persisted(label,expected){
    const actual=pinsOf((await snapshot()).homePins);
    await check(label,actual,expected);
    const db= dbState();
    await check(label+'-sqlite',db.pins.map(p=>[p.id,p.position,p.created_at,p.size,p.tone,p.live]),expected.map((p,i)=>[p.id,i,p.createdAt,p.size,p.tone,p.live===null?null:Number(p.live)]));
  }
  async function scan(folders){
    const reply=await asynchronous(async folders=>{
      const api=window.__TAURI_INTERNALS__,progress=api.transformCallback(()=>{});
      try{return await api.invoke('music_scan_library',{folders,progress:'__CHANNEL__:'+progress});}
      finally{api.unregisterCallback(progress);}
    },folders);
    assert.ok(Array.isArray(reply.tracks));
    return reply.tracks;
  }
  async function waitOfflineLabels(){
    await until(()=>script(()=>!Array.from(document.querySelectorAll('.quick-pin-unavailable small')).some(el=>el.textContent==='正在读取名称')),'Unavailable pin identity reads settled');
  }
  async function nativeContextMenu(selector){
    await script(value=>document.querySelector(value)?.scrollIntoView({block:'nearest',inline:'center',behavior:'instant'}),selector);
    const element=await command('POST','/element',{using:'css selector',value:selector});
    // Native WebDriver pointer context action, followed by actual context menu button.
    try {
      await command('POST','/actions',{actions:[{type:'pointer',id:'quickplay-mouse',parameters:{pointerType:'mouse'},actions:[
        {type:'pointerMove',duration:0,origin:element,x:0,y:0},{type:'pointerDown',button:2},{type:'pointerUp',button:2}
      ]}]});
    }finally {await command('DELETE','/actions').catch(()=>{});}
  }
  async function pinAvailableAlbum(){
    await nativeContextMenu('.quick-recent .quick-album');
    await click('xpath','//button[@role="menuitem"][normalize-space(.)="固定到 quickplay"]');
  }
  const primary={path:dirname(fixture.paths[0]),name:'Synthetic temporarily disabled'};
  const available={path:dirname(fixture.paths.at(-1)),name:'Synthetic available'};
  const both=[primary,available];
  try{
    assert.equal((await snapshot()).tracks.length,0);
    const providers=await invoke('metadata_list_providers');
    await script(values=>{
      localStorage.setItem('zone-metadata-providers-v1',JSON.stringify(values));
      localStorage.setItem('zone-lyrics-providers-v1',JSON.stringify(
        ['amll-ttml-db','qq','netease','lrclib'].map((id,i)=>({id,enabled:false,priority:(i+1)*10,timeoutMs:10000}))));
    },Object.fromEntries(providers.map(p=>[p.id,false])));
    await reload();
    const tracks=await scan(both);
    assert.equal(tracks.length,fixture.paths.length);
    const ordered=fixture.paths.map((path,i)=>{
      const track=tracks.find(t=>t.path===path);
      assert.ok(track,'Actual fixture scan path absent: '+path);
      const {title,artist,album}=fixture.manifest.tracks[i];
      assert.deepEqual([track.title,track.artist,track.album],[title,artist,album]);
      return track;
    });
    await check('real-tagged-scan',ordered.map(t=>[t.title,t.artist,t.album]),fixture.manifest.tracks.map(t=>[t.title,t.artist,t.album]));
    const sourceTracks=ordered.slice(0,-1), current=ordered.at(-1);
    const albumId=t=>t.album.trim().toLocaleLowerCase()+'\u0000'+(t.album_artist||t.artist).trim().toLocaleLowerCase();
    const unavailableAlbum=albumId(sourceTracks.at(-1));
    const initial=pinsOf([
      ...sourceTracks.map((t,i)=>({id:'track:'+t.id,kind:'track',targetId:t.id,createdAt:100+i,
        size:['medium','small','wide','large','small','medium'][i],tone:'teal',live:false})),
      ...sourceTracks.slice(0,-1).map((t,i)=>({id:'artist:'+t.artist,kind:'artist',targetId:t.artist,createdAt:200+i,
        size:['wide','medium','small','wide','medium'][i],tone:'blue',live:false})),
      {id:'album:'+unavailableAlbum,kind:'album',targetId:unavailableAlbum,createdAt:300,size:'medium',tone:'orange',live:false}
    ]);
    assert.equal(initial.length,12);assert.equal(new Set(initial.map(p=>p.id)).size,12);
    await invoke('music_save_home_pins',{pins:initial});
    await reload();
    await persisted('seeded-twelve-real-entities',initial);
    let state=await ui();
    await check('initial-all-visible',state.pins.map(p=>[p.id,p.unavailable]),initial.map(p=>[p.id,false]));
    out.initial=state;
    const noPlayBefore = await snapshot(), dbBefore=dbState();
    // Native source disable is an actual persisted backend operation, not
    // a mocked missing-entity state. A seventh song remains available.
    const remaining=await scan([available]);
    assert.deepEqual(remaining.map(t=>t.id),[current.id]);
    await reload();
    await waitOfflineLabels();
    await resizeNativeWindow(context,1180,760);
    state=await ui();out.allUnavailable=state;
    await check('all-twelve-still-visible',state.pins.map(p=>[p.id,p.unavailable]),initial.map(p=>[p.id,true]));
    await check('unique-offline-identities',new Set(state.pins.map(p=>p.label)).size,12);
    await check('unique-visible-slot-numbers',state.pins.map(p=>p.slot),initial.map((_,i)=>String(i+1)));
    await check('offline-album-identity-readable',state.pins.some(p=>p.id==='album:'+unavailableAlbum&&p.label?.includes(unavailableAlbum.replace(/\u0000/g,' · '))),true);
    const expectedNames=sourceTracks.map(t=>({id:'track:'+t.id,title:t.title,artist:t.artist}));
    await check('retained-offline-track-titles-and-artists',state.pins.filter(p=>p.id.startsWith('track:')).map(p=>({
      id:p.id,title:p.unavailableTitle,artist:p.unavailableArtist})),expectedNames);
    await check('retained-offline-accessible-real-metadata',expectedNames.map(t=>state.pins.some(p=>p.id===t.id&&p.label?.includes(t.title)&&p.label.includes(t.artist))),expectedNames.map(()=>true));
    await check('retained-track-labels-include-stable-id',state.pins.filter(p=>p.id.startsWith('track:')).every(p=>p.label?.includes(p.id.slice(6))),true);
    await check('edit-available-when-no-pins-resolve',state.edit,true);
    await check('not-misrepresented-as-empty',state.emptyPin,false);
    await persisted('no-availability-induced-delete',initial);
    await screenshot('offline-wall-normal');
    await resizeNativeWindow(context,920,620);
    await screenshot('offline-wall-minimum');
    await resizeNativeWindow(context,1180,760);
    await pinAvailableAlbum();
    await until(()=>script(()=>document.querySelector('.action-toast')?.textContent.includes('最多固定 12')),'full board capacity notice');
    await check('full-board-does-not-overfill',(await snapshot()).homePins.length,12);
    // Old product lacks this control. Keep collecting durable state and real
    // recovery evidence; mark the missing user action as a failed check.
    const chosen=initial[0], selector='.quick-pin[data-pin-id='+JSON.stringify(chosen.id)+'] .quick-pin-unavailable';
    const found=await script(selector=>!!document.querySelector(selector),selector);
    if(found){
      await click('css selector',selector);
      await until(()=>script(()=>document.querySelector('.quick-pins-edit')?.getAttribute('aria-pressed')==='true'),'Offline click enters edit');
    }
    await check('offline-item-enters-existing-editor',(await ui()).selected,chosen.id);
    if(found) {
      await screenshot('offline-remove-selected');
      await click('css selector','.quick-pin.selected .quick-pin-unpin');
      await until(async()=>!(await snapshot()).homePins.some(p=>p.id===chosen.id),'Specific pin removed and persisted');
    }
    const afterRemoval=initial.slice(1);
    await persisted('only-chosen-pin-removed',afterRemoval);
    if((await ui()).editing)await click('css selector','.quick-pins-edit');
    await pinAvailableAlbum();
    const albumKey=albumId(current);
    const newId='album:'+albumKey;
    if(found)await until(async()=>(await snapshot()).homePins.some(p=>p.id===newId),'New pin persisted');
    const finalPins=pinsOf((await snapshot()).homePins);
    const created=finalPins.find(p=>p.id===newId);
    await check('actual-new-pin-created',Boolean(created&&created.createdAt>0),true);
    const expectedFinal=[...afterRemoval,{id:newId,kind:'album',targetId:albumKey,createdAt:created?.createdAt??null,size:null,tone:null,live:null}];
    await persisted('slot-reused-by-actual-context-menu',expectedFinal);
    state=await ui();out.mixed=state;
    await check('mixed-wall-available-and-unavailable',state.pins.map(p=>[p.id,p.unavailable]),expectedFinal.map(p=>[p.id,p.id!==newId]));
    await screenshot('mixed-wall');
    // Cold reopen rather than merely trusting state in the same WebView.
    await closeNormally();await launch();
    // The existing playback controller legitimately initializes an empty
    // queue and a paused selection during startup, then persists on exit.
    // Pin operations must preserve the resulting durable playback state, not
    // force an empty queue or require an unused decoder to stay unloaded.
    const coldPlayback=(await snapshot()).playback;
    out.passivePlaybackSelection={beforeFirstSourceChange:noPlayBefore.playback,afterColdReopen:coldPlayback};
    await persisted('cold-reopen-preserves-edited-wall',expectedFinal);
    state=await ui();
    await check('cold-reopen-visible-wall',state.pins.map(p=>[p.id,p.unavailable]),expectedFinal.map(p=>[p.id,p.id!==newId]));
    await waitOfflineLabels();
    await check('cold-reopen-retained-track-labels',(await ui()).pins.filter(p=>p.id.startsWith('track:')).map(p=>({id:p.id,title:p.unavailableTitle,artist:p.unavailableArtist})),expectedNames.slice(1));
    const returned=await scan(both);
    assert.deepEqual(returned.map(t=>t.id).sort(),ordered.map(t=>t.id).sort());
    await reload();
    state=await ui();out.returned=state;
    await check('real-source-reenabled-no-identity-reset',state.pins.map(p=>[p.id,p.unavailable]),expectedFinal.map(p=>[p.id,false]));
    await check('returned-size-and-order',state.pins.map(p=>[p.id,p.size]),expectedFinal.map(p=>[p.id,p.size??'medium']));
    await persisted('source-reenabled-preserves-all-config',expectedFinal);
    await screenshot('source-reenabled');
    const restored=initial[1];
    await nativeContextMenu('.quick-pin[data-pin-id='+JSON.stringify(restored.id)+']');
    await until(()=>script(()=>Boolean(document.querySelector('.context-menu'))),'Actual restored pin context menu visible');
    await check('real-restored-item-context-menu',await script(()=>({
      unpin:[...document.querySelectorAll('.context-menu [role="menuitem"]')].some(n=>n.textContent.trim()==='从 quickplay 取消固定'),
      play:[...document.querySelectorAll('.context-menu [role="menuitem"]')].some(n=>n.textContent.trim()==='播放'&&!n.disabled)})),{unpin:true,play:true});
    // Close the menu without ever playing or changing the restored media.
    await command('POST','/actions',{actions:[{type:'key',id:'quickplay-key',actions:[{type:'keyDown',value:'\uE00C'},{type:'keyUp',value:'\uE00C'}]}]});
    await command('DELETE','/actions').catch(()=>{});
    const none=await scan([]);assert.deepEqual(none,[]);
    await reload();state=await ui();out.noLibrary=state;
    await check('no-enabled-source-still-editable',state.pins.map(p=>[p.id,p.unavailable]),expectedFinal.map(p=>[p.id,true]));
    await check('not-false-empty-library',state.emptyQuickplay,false);
    await persisted('all-disabled-preserves-edited-wall',expectedFinal);
    await screenshot('no-enabled-source');
    const removed=[];
    if(state.edit){
      // Exercise all remaining explicit single-item removals, including the
      // last item that transitions the completely unavailable library to empty.
      await click('css selector','.quick-pins-edit');
      for(let i=0;i<expectedFinal.length;i++){
        const id=(await ui()).selected;
        assert.ok(id,'Expected one selected unavailable item');
        if(i===expectedFinal.length-1)await screenshot('last-offline-pin-edit');
        await click('css selector','.quick-pin.selected .quick-pin-unpin');
        await until(async()=>!(await snapshot()).homePins.some(p=>p.id===id),'Single unavailable pin persisted as removed');
        removed.push(id);
      }
    }
    await check('all-explicit-removals-including-last',removed,expectedFinal.map(p=>p.id));
    await persisted('last-removal-is-real-empty-state',[]);
    await check('empty-library-after-last-removal',(await ui()).emptyQuickplay,true);
    await screenshot('after-last-offline-pin');
    const restoredAgain=await scan(both);assert.deepEqual(restoredAgain.map(t=>t.id).sort(),ordered.map(t=>t.id).sort());
    await reload();
    await persisted('explicitly-unpinned-items-do-not-resurrect',[]);
    await check('real-library-back-no-pins',(await ui()).emptyPin,true);
    const after=await snapshot(), dbAfter=dbState();
    const endTransport=await transport();
    await check('no-playing-or-clock-advance',endTransport?{playing:endTransport.playing,position:endTransport.position}:{playing:false,position:0},{playing:false,position:0});
    await check('queue-unchanged-after-cold-reopen',after.playback.queue,coldPlayback.queue);
    await check('active-unchanged-after-cold-reopen',after.playback.activeTrackId,coldPlayback.activeTrackId);
    await check('no-listening-history',dbAfter.history,dbBefore.history);
    await check('no-play-sessions',dbAfter.sessions,dbBefore.sessions);
    await check('source-cycling-did-not-delete-track-records',dbAfter.tracks,dbBefore.tracks);
    // Negative control: one truly absent durable row and one retained source
    // from the exact same real scanned fixture. This is not a synthetic label.
    const missingRowId='t-quickplay-no-retained-record';
    assert.ok(!dbAfter.tracks.some(t=>t.id===missingRowId));
    const retained=initial[0], unknown={id:'track:'+missingRowId,kind:'track',targetId:missingRowId,createdAt:400,size:'medium',tone:null,live:null};
    const controlPins=[retained,unknown];
    await invoke('music_save_home_pins',{pins:controlPins});
    await scan([available]);await reload();await waitOfflineLabels();
    const labels=await invoke('music_get_pin_track_labels',{trackIds:[retained.targetId,missingRowId,current.id]});
    await check('label-query-only-saved-track-identities',labels,[{id:retained.targetId,title:sourceTracks[0].title,artist:sourceTracks[0].artist},
      {id:missingRowId,title:null,artist:null}]);
    let bounded=false;try{await invoke('music_get_pin_track_labels',{trackIds:Array(13).fill(retained.targetId)});}catch(error){bounded=String(error).includes('最多 12 项');}
    await check('label-query-hard-limit-12',bounded,true);
    state=await ui();out.unknownControl=state;
    await check('retained-versus-no-retained-record',state.pins.map(p=>({id:p.id,title:p.unavailableTitle,artist:p.unavailableArtist,unavailable:p.unavailable})),[
      {id:retained.id,title:sourceTracks[0].title,artist:sourceTracks[0].artist,unavailable:true},
      {id:unknown.id,title:'未知歌曲',artist:'无保留的曲目记录',unavailable:true}]);
    await screenshot('retained-vs-unknown');
    await click('css selector','.quick-pin[data-pin-id='+JSON.stringify(unknown.id)+'] .quick-pin-unavailable');
    await check('unknown-record-explicitly-selected',(await ui()).selected,unknown.id);
    await click('css selector','.quick-pin.selected .quick-pin-unpin');
    await until(async()=>!(await snapshot()).homePins.some(p=>p.id===unknown.id),'Unknown pin singly removed');
    await persisted('unknown-removal-preserves-real-retained-pin',[retained]);
    await click('css selector','.quick-pin.selected .quick-pin-unpin');
    await until(async()=>(await snapshot()).homePins.length===0,'Retained pin singly removed');
    await persisted('label-negative-control-final-pins',[]);
    await scan(both);await reload();
    await check('label-negative-control-no-playback',(await transport())?.playing??false,false);
    await check('label-negative-control-no-history',dbState().history,dbBefore.history);
    await check('label-negative-control-no-sessions',dbState().sessions,dbBefore.sessions);
    out.ok=out.cases.every(c=>c.ok);
  }catch(e){out.error=String(e);out.ok=false;}
  finally{await save();}
  return out;
}

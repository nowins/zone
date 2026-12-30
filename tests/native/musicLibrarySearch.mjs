import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** Actual UI search, browse and return. No audio, fake IPC or user data. */
export async function checkMusicLibrarySearch({report,dataDirectory,media,fixture,
  invoke,asynchronous,command,script,click,clickText,until,screenshot}){
  const out={format:'ZoneNativeArtistSearchJourneyV1',ok:false,cases:[],
    fixtureManifestSha256:fixture.manifestSha256,
    boundaries:['Real UI/isolated metadata scan. No playback or external metadata provider.',
      'Related detail returns through actual UI. Full library performance and pinyin not established.']};
  const save=()=>writeFile(join(report,'music-library-search.json'),JSON.stringify(out,null,2));
  async function check(name,actual,expected){
    const row={name,actual,expected,ok:false};out.cases.push(row);
    try{assert.deepEqual(actual,expected);row.ok=true;}catch(e){row.error=String(e);}
    await save();
  }
  const transport=()=>invoke('music_transport_status');
  const snapshot=()=>invoke('music_get_library_snapshot');
  function listened(){
    const db=new DatabaseSync(join(dataDirectory,'zone.sqlite'),{readOnly:true});
    try{db.exec('PRAGMA busy_timeout=2000');return db.prepare('SELECT count(*) AS n FROM music_play_history').get().n;}
    finally{db.close();}
  }
  const visibleArtists=()=>script(()=>[...document.querySelectorAll('.collection-artist-entry')].map(n=>n.title));
  const heading=()=>script(()=>document.querySelector('.collection-entity-heading h1')?.textContent??null);
  const filter=()=>script(()=>document.querySelector('.search-filter button[aria-pressed="true"]')?.dataset.collectionFocus??null);
  const currentQuery=()=>script(()=>document.querySelector('#collection-search-input')?.value??null);
  const scroll=()=>script(()=>{const n=document.querySelector('[data-collection-scroll="search"]');return n?{top:n.scrollTop,max:n.scrollHeight-n.clientHeight}:null;});
  const beforeStatus=await transport();
  try{
    // The runner has proved this is an empty, fresh isolated CI profile.
    // Disable its online lookup preferences before importing synthetic media,
    // and reload so automatic artwork/lyrics work can't hit a real provider.
    assert.equal((await snapshot()).tracks.length,0);
    const providers=await invoke('metadata_list_providers');
    const prefs=Object.fromEntries(providers.map(p=>[p.id,false]));
    await script(values=>{
      localStorage.setItem('zone-metadata-providers-v1',JSON.stringify(values));
      localStorage.setItem('zone-lyrics-providers-v1',JSON.stringify(
        ['amll-ttml-db','qq','netease','lrclib'].map((id,i)=>({id,enabled:false,priority:(i+1)*10,timeoutMs:10000}))));
    },prefs);
    await command('POST','/refresh',{});
    await until(()=>script(()=>Boolean(document.querySelector('.quickplay'))&&!document.querySelector('.startup-loading')),'Isolated offline preferences restored');
    const scanned=await asynchronous(async folder=>{
      const api=window.__TAURI_INTERNALS__,cb=api.transformCallback(()=>{});
      try{return await api.invoke('music_scan_library',{folders:[{path:folder,name:'Synthetic artist search'}],progress:'__CHANNEL__:'+cb});}
      finally{api.unregisterCallback(cb);}
    },media);
    // Refuse any unexpected scan content; these are independently tagged
    // immutable synthetic files copied byte-for-byte from one manifest.
    assert.equal(scanned.tracks.length,fixture.paths.length);
    const metadata=fixture.paths.map((path,i)=>{
      const track=scanned.tracks.find(t=>t.path===path);
      assert.ok(track,`Missing fixture path ${path}`);
      return {file:fixture.manifest.tracks[i].file,artist:track.artist,title:track.title,album:track.album};
    });
    const expectedMetadata=fixture.manifest.tracks.map(({file,artist,title,album})=>({file,artist,title,album}));
    await check('real-scan-metadata',metadata,expectedMetadata);
    assert.deepEqual(metadata,expectedMetadata,'Invalid metadata fixture, no meaningful UI comparison');
    await command('POST','/refresh',{});
    await until(()=>script(()=>Boolean(document.querySelector('.quickplay'))&&!document.querySelector('.startup-loading')),'Restored real scanned library');
    await clickText('//nav[@aria-label="主要导航"]','收藏');
    await until(()=>script(()=>Boolean(document.querySelector('#collection-search-input'))),'Collection search input');
    const before=await snapshot(),historyBefore=listened();
    assert.equal(before.tracks.length,fixture.paths.length);
    const input=await command('POST','/element',{using:'css selector',value:'#collection-search-input'});
    await command('POST',`/element/${input['element-6066-11e4-a52e-4f735466cecf']}/value`,{text:fixture.manifest.query});
    await until(async()=>await currentQuery()===fixture.manifest.query&&(await visibleArtists()).length===5,'Grouped results visible');
    await check('query-normalization-raw-input',await currentQuery(),fixture.manifest.query);
    await check('grouped-top-five-relevance',await visibleArtists(),fixture.manifest.expectedAllArtists);
    await screenshot('search-grouped');
    await click('css selector','[data-collection-focus="search-filter:artists"]');
    await until(async()=>await filter()==='search-filter:artists'&&(await visibleArtists()).length===6,'Artist filter visible');
    await check('all-artist-relevance',await visibleArtists(),fixture.manifest.expectedFilteredArtists);
    await check('all-artist-result-set',[...(await visibleArtists())].sort(),[...fixture.manifest.expectedFilteredArtists].sort());
    await screenshot('search-artists');
    // Native scroll is measured, never invented when the viewport fits the
    // short fixture. The CPU component regression covers a forced scroll.
    const scrolled=await script(()=>{
      const n=document.querySelector('[data-collection-scroll="search"]');
      n.scrollTop=Math.min(42,Math.max(0,n.scrollHeight-n.clientHeight));return n.scrollTop;
    });
    await click('css selector','.collection-artist-entry[title="Mix 夜航"]');
    await until(async()=>await heading()==='Mix 夜航','Actual artist detail');
    await check('actual-detail',await heading(),'Mix 夜航');
    await screenshot('search-artist-detail');
    await click('css selector','.collection-back');
    await until(async()=>await filter()==='search-filter:artists'&&(await visibleArtists()).length===6,'Back to actual search results');
    await check('restored-query',await currentQuery(),fixture.manifest.query);
    await check('restored-filter',await filter(),'search-filter:artists');
    await check('restored-target-focus',await script(()=>document.activeElement?.title??null),'Mix 夜航');
    const position=await scroll();
    out.scroll={before:scrolled,after:position?.top,max:position?.max,wasScrollable:scrolled>0};
    if(scrolled>0)await check('restored-real-scroll',position.top,scrolled);
    await check('restored-relevance',await visibleArtists(),fixture.manifest.expectedFilteredArtists);
    await screenshot('search-return');
    const after=await snapshot(),state=await transport();
    await check('immutable-track-ids',after.tracks.map(t=>t.id).sort(),before.tracks.map(t=>t.id).sort());
    await check('unchanged-playback-queue',after.playback.queue,before.playback.queue);
    await check('unchanged-active-track',after.playback.activeTrackId,before.playback.activeTrackId);
    await check('no-listening-history-write',listened(),historyBefore);
    await check('no-playback',Boolean(state?.playing||beforeStatus?.playing),false);
    out.ok=out.cases.every(c=>c.ok);
  }catch(e){out.error=String(e);out.ok=false;}
  finally{await save();}
  return out;
}

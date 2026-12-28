import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { appendFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

// One actual application replay. Seed only the initial session through the same
// persistence command used by the app; all behavior under test uses real
// WebDriver pointer/click actions, never a synthetic React event or queue IPC.
export async function checkMusicQueueIntent(context) {
  const { report, dataDirectory, media, paths, originalHashes, command, script,
    asynchronous, invoke, click, clickText, launch, closeNormally, assertOfflineFixture, until, screenshot } = context;
  const snapshot = () => invoke('music_get_library_snapshot');
  const nativeStatus = () => invoke('music_transport_status');
  const result = { ok: false, fixture: { hashes: originalHashes, durationSeconds: [30,31,32,33,34,35,36,37] },
    cases: [], boundaries: [
      'Music import uses the production scan command. Independent starting sessions are synthetic fixture writes only after actual app/browser exit and exact isolated SQLite ownership proof; every tested operation is an actual UI action.',
      'No system audio-volume change; initial application volume 0.0001. No audible-output claim.',
      'Unseeded production shuffle; assertions use the displayed order observed at runtime, not a debug random seed.',
      'Full duplicate-position identity and cold-restart shuffled permutation are intentionally not claimed; focused hook regression covers unavailable cursor.'
    ] };
  const save = () => writeFile(join(report, 'music-queue-intent.json'), JSON.stringify(result, null, 2));
  const scan = await asynchronous(async folder => {
    const api = window.__TAURI_INTERNALS__, channel = api.transformCallback(() => {});
    try { return await api.invoke('music_scan_library', { folders: [{ path: folder, name: 'Queue intent fixture' }], progress: '__CHANNEL__:' + channel }); }
    finally { api.unregisterCallback(channel); }
  }, media);
  assert.equal(scan.tracks.length, 8);
  assert.deepEqual(scan.tracks.map(t => t.path).sort(), [...paths].sort());
  const ids = Object.fromEntries(scan.tracks.map(t => [t.title,t.id]));
  assert.deepEqual(Object.keys(ids).sort(), [...'ABCDEFGH']);
  result.fixture.ids = ids;
  const names = new Map(Object.entries(ids).map(([name,id]) => [id,name]));
  const title = id => names.get(id) ?? id;
  const labels = list => list.map(title);
  const sql = () => {
    const db = new DatabaseSync(join(dataDirectory, 'zone.sqlite'), { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout=2000; BEGIN');
      return {
        queue: labels(db.prepare('SELECT track_id FROM music_queue_items ORDER BY position').all().map(r => r.track_id)),
        state: db.prepare('SELECT active_track_id,shuffle,volume,repeat_mode,position_ms FROM music_playback_state WHERE id=1').get() ?? null,
      };
    } finally { db.close(); }
  };
  await command('POST','/refresh',{});
  await until(() => script(() => Boolean(document.querySelector('.quickplay')) && !document.querySelector('.startup-loading')), 'restored fixture');
  const css = value => click('css selector', value);
  const stageRows = () => script(() => [...document.querySelectorAll('.now-panel-upcoming button strong')].map(n => n.textContent.trim()));
  const compactRows = () => script(() => [...document.querySelectorAll('.compact-queue .compact-track strong')].map(n => n.textContent.trim()));
  async function currentStatus() { const s = await nativeStatus(); return s ? { id: title(s.id), playing: s.playing, position: s.position } : null; }
  const toast = () => script(() => document.querySelector('.action-toast[role="status"]')?.textContent?.trim() ?? null);
  async function observe(name, verify, extra = {}) {
    // Real persistence has an idle debounce, and transport writes are separate.
    await delay(150);
    const immediateToast = await toast();
    await delay(1100);
    const snap = await snapshot(), db = sql();
    const record = { name, api: { queue: labels(snap.playback.queue), active: title(snap.playback.activeTrackId),
      shuffle: snap.playback.shuffle, repeat: snap.playback.repeat, volume: snap.playback.volume },
      db: { queue: db.queue, active: title(db.state?.active_track_id), shuffle: db.state?.shuffle,
        volume: db.state?.volume, repeat: db.state?.repeat_mode, position: db.state?.position_ms },
      transport: await currentStatus(), toast: immediateToast ?? await toast(), stage: await stageRows(), compact: await compactRows(), ...extra };
    result.cases.push(record);
    try {
      assert.deepEqual(record.db.queue, record.api.queue, 'independent DB and production snapshot agree');
      assert.equal(record.db.active, record.api.active, 'independent active ID agrees');
      verify(record);
      record.ok = true;
    } catch (error) { record.ok = false; record.failure = error.message; }
    console.log(JSON.stringify(record));
    await save();
    await screenshot('queue-' + name);
    return record;
  }
  async function waitActive(name, playing) {
    await until(async () => {
      const s = await nativeStatus();
      return s?.id === ids[name] && s.playing === playing;
    }, name + ' native transport ' + playing);
  }
  async function seed(queue, active) {
    // Close before placing an independent synthetic scenario in the exact
    // test DB. A live UI's final bookmark write could supersede an IPC seed.
    await closeNormally();
    await assertOfflineFixture();
    const db = new DatabaseSync(join(dataDirectory,'zone.sqlite'));
    try {
      db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=2000; BEGIN IMMEDIATE');
      const actual = db.prepare('SELECT id,path FROM music_tracks ORDER BY path').all();
      assert.deepEqual(actual.map(t=>t.path).sort(),[...paths].sort(),'isolated DB contains only generated fixture tracks');
      assert.deepEqual(actual.map(t=>t.id).sort(),Object.values(ids).sort(),'isolated fixture IDs match the production scan');
      const readSeed = () => ({
        queue: labels(db.prepare('SELECT track_id FROM music_queue_items ORDER BY position').all().map(r=>r.track_id)),
        history: labels(db.prepare('SELECT track_id FROM music_play_history ORDER BY position').all().map(r=>r.track_id)),
        state: db.prepare('SELECT active_track_id,position_ms,shuffle,repeat_mode,volume FROM music_playback_state WHERE id=1').get()??null
      });
      const before=readSeed(), now=Date.now();
      db.exec('DELETE FROM music_queue_items; DELETE FROM music_play_history;');
      const insert=db.prepare('INSERT INTO music_queue_items(position,track_id,added_at) VALUES(?,?,?)');
      [...queue].forEach((name,index)=>insert.run(index,ids[name],now));
      db.prepare(`INSERT INTO music_playback_state(id,active_track_id,position_ms,shuffle,repeat_mode,volume,updated_at)
        VALUES(1,?,1000,0,'off',0.0001,?) ON CONFLICT(id) DO UPDATE SET active_track_id=excluded.active_track_id,
        position_ms=excluded.position_ms,shuffle=excluded.shuffle,repeat_mode=excluded.repeat_mode,volume=excluded.volume,updated_at=excluded.updated_at`).run(ids[active],now);
      db.prepare(`INSERT INTO app_settings(key,value_json,updated_at) VALUES('music.selected_playlist_id',?,?)
        ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at`).run(JSON.stringify('favorites'),now);
      const after=readSeed();
      assert.deepEqual(after.queue,[...queue]);assert.equal(after.state.active_track_id,ids[active]);assert.equal(after.state.shuffle,0);
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
      db.exec('COMMIT');
      await appendFile(join(report,'queue-fixture-initialization.jsonl'),JSON.stringify({at:new Date().toISOString(),
        path:join(dataDirectory,'zone.sqlite'),fixturePaths:paths,before,after})+'\n');
    } catch(error) {try{db.exec('ROLLBACK');}catch{} throw error;} finally {db.close();}
    await launch();
    const restored=await until(async()=>{
      const s=await snapshot();return title(s.playback.activeTrackId)===active?s:null;
    },'fixture bookmark restored');
    assert.deepEqual(labels(restored.playback.queue),[...queue],'fixture order must be restored before any user action');
    assert.equal(restored.playback.shuffle,false,'fixture must reopen with shuffle off');
    assert.equal(restored.playback.repeat,'off','fixture must reopen with repeat off');
    assert.equal(sql().state?.shuffle,0,'real SQLite must agree with the fixture shuffle state');
    assert.equal(sql().state?.active_track_id,ids[active]);
    assert.ok(restored.playback.volume<=0.001,'isolated application volume before any transport action');
    await waitActive(active,false);
  }
  async function songs() {
    if (!await script(() => Boolean(document.querySelector('.collection-track-row')))) {
      await clickText('//nav[@aria-label="主要导航"]','收藏');
      await clickText('//nav[@aria-label="收藏视图"]','歌曲');
    }
    await until(() => script(() => document.querySelectorAll('.collection-track-row strong').length === 8), 'all fixture rows in actual collection');
  }
  async function preferenceNext() {
    await css('.titlebar-settings');
    await clickText('//nav[@aria-label="设置分区"]','音乐');
    const pref = '[aria-label="加入队列方式"] button:first-child';
    await css(pref);
    await until(() => script(s => document.querySelector(s)?.getAttribute('aria-pressed') === 'true',pref), 'default next preference UI set');
    await screenshot('queue-default-preference');
    await songs();
  }
  async function menu(name, label) {
    await songs();
    await script(id => [...document.querySelectorAll('.collection-track-row')].find(row => row.dataset.collectionAnchor === id).scrollIntoView({block:'center'}), ids[name]);
    const row = await command('POST','/element',{using:'css selector',value:`.collection-track-row[data-collection-anchor="${ids[name]}"] .collection-track-main`});
    const elementId = row['element-6066-11e4-a52e-4f735466cecf'];
    // WebDriver pointer actions with button 2 produce a real context click.
    await command('POST','/actions',{actions:[{type:'pointer',id:'queue-mouse',parameters:{pointerType:'mouse'},actions:[
      {type:'pointerMove',duration:100,origin:{'element-6066-11e4-a52e-4f735466cecf':elementId},x:0,y:0},
      {type:'pointerDown',button:2},{type:'pointerUp',button:2}]}]});
    await until(() => script(() => document.querySelector('.context-menu')?.style.visibility === 'visible'), 'context menu via pointer button 2');
    await click('xpath',`//*[@role="menu"]//button[normalize-space(.)='${label}']`);
    await until(() => script(() => !document.querySelector('.context-menu')), 'menu dismissed');
  }
  const tail = '添加到队列末尾', next = '下一首播放';
  const shuffle = () => css('.zune-controls button[title="随机播放"]');
  async function openStage() {
    await css('.player-cover');
    await until(() => script(() => Boolean(document.querySelector('.now-playing-stage'))), 'now playing stage opened');
    const open = await script(() => document.querySelector('.now-side-panel[aria-hidden="false"]') !== null);
    if (!open) {
      await css('.now-playing-stage [data-now-playing-trigger="queue"]');
    }
    await until(() => script(() => Boolean(document.querySelector('.now-panel-current')) && !!document.querySelector('.now-side-panel[aria-hidden="false"]')), 'now playing queue visible');
  }
  async function back() {
    const stage = await command('POST','/element',{using:'css selector',value:'.now-playing-stage'});
    await command('POST','/actions',{actions:[{type:'pointer',id:'queue-mouse',parameters:{pointerType:'mouse'},actions:[
      {type:'pointerMove',duration:100,origin:{'element-6066-11e4-a52e-4f735466cecf':stage['element-6066-11e4-a52e-4f735466cecf']},x:0,y:0}]}]});
    await until(() => script(() => document.querySelector('.now-back')?.getAttribute('aria-hidden') === 'false'), 'stage controls awake');
    await css('.now-back');
    await until(() => script(() => !document.querySelector('.now-back')), 'returned from now playing');
    await delay(500);
  }
  async function togglePause(playing) {
    const s = await nativeStatus();
    if (s?.playing !== playing) await css('.zune-play');
    await until(async () => (await nativeStatus())?.playing === playing, 'transport playing ' + playing);
  }
  async function stageSelect(name) {
    await click('xpath',`//*[contains(concat(" ",normalize-space(@class)," ")," now-panel-upcoming ")]//button[.//strong[normalize-space(.)='${name}']]`);
    await waitActive(name,true);
  }

  await seed('ABCDE','B');
  await preferenceNext();
  await observe('seed',r=>assert.deepEqual(r.db.queue,[...'ABCDE']));
  await menu('F',tail);
  const added = await observe('explicit-tail', r=>{
    assert.deepEqual(r.db.queue,[...'ABCDEF'], 'explicit end disregards default next');
    assert.match(r.toast ?? '',/队列末尾|正在播放/, 'added-track notice');
  });
  await menu('A',tail);
  await observe('duplicate-tail',r=>{
    assert.deepEqual(r.db.queue,added.db.queue);
    assert.equal(r.toast,'队列未改变');
  });
  // Independent anchor: the old duplicate operation may already have moved B
  // to the front. Do not let that earlier defect mask the current-item case.
  await seed('ABCDEF','B');
  await menu('B',next);
  await observe('current-next-noop',r=>{
    assert.deepEqual(r.db.queue,[...'ABCDEF'], 'current item must not be moved to queue front');
    assert.equal(r.toast,'队列未改变');
  });
  // Fresh independent fixture prevents the old tail failure cascading into the
  // shuffle tests. Default preference remains next from real Settings UI.
  await seed('ABCDEF','B');
  await songs(); await shuffle(); await openStage();
  const shuffled = await observe('shuffle-before-next',r=>{
    assert.equal(r.api.shuffle,true); assert.deepEqual(r.db.queue,[...'ABCDEF']);
    assert.equal(r.stage[0],'B'); assert.deepEqual([...r.stage].sort(),[...'ABCDEF']);
  });
  await back();
  await menu('G',next); await openStage();
  await observe('shuffle-explicit-next',r=>{
    assert.deepEqual(r.db.queue,[...'ABGCDEF']);
    assert.deepEqual(r.stage,['B','G',...shuffled.stage.slice(1)],'explicit next retains existing random order');
  });
  await back();
  await css('.zune-controls button[title="下一首"]');
  // On RED, allow wrong native ID to be captured rather than timeout masking it.
  await until(async () => (await nativeStatus())?.playing, 'native next started');
  await observe('transport-next',r=>assert.equal(r.transport?.id,'G'));
  await togglePause(false);
  await openStage();
  const beforeSelect = await observe('stage-preselect',r=>assert.equal(r.stage.length,7));
  const newStageTarget = beforeSelect.stage.find(n=>n!==beforeSelect.transport.id);
  assert.ok(newStageTarget, 'distinct stage row');
  await stageSelect(newStageTarget);
  await observe('stage-cursor-only',r=>{
    assert.equal(r.transport.id,newStageTarget);
    assert.deepEqual(r.db.queue,beforeSelect.db.queue, 'stage click keeps durable order');
    assert.deepEqual(r.stage,beforeSelect.stage, 'stage click keeps existing random order');
  });
  await back(); await togglePause(false);
  // Isolate Compact’s path again so a baseline stage click cannot mask it.
  await seed('ABGCDEF','B'); await songs(); await shuffle();
  await css('.titlebar-mode[title="小屏模式"]');
  await until(() => script(() => Boolean(document.querySelector('.compact-player'))), 'compact mode active');
  if (!await script(() => Boolean(document.querySelector('.compact-queue')))) {
    if (await script(() => Boolean(document.querySelector('#compact-tab-queue')))) await css('#compact-tab-queue');
    else { await css('#compact-options-toggle'); await css('.compact-options-navigation button:last-child'); }
  }
  await until(() => script(() => document.querySelectorAll('.compact-queue .compact-track').length === 7), 'compact queue shown');
  const compactBefore = await observe('compact-preselect',r=>{
    assert.equal(r.api.shuffle,true); assert.deepEqual(r.db.queue,[...'ABGCDEF']); assert.equal(r.compact[0],'B');
  });
  const compactTarget = compactBefore.compact.find(n=>n!=='B');
  await click('xpath',`//*[contains(concat(" ",normalize-space(@class)," ")," compact-queue ")]//button[.//strong[normalize-space(.)='${compactTarget}']]`);
  await waitActive(compactTarget,true);
  await observe('compact-cursor-only',r=>{
    assert.equal(r.transport.id,compactTarget);
    assert.deepEqual(r.db.queue,compactBefore.db.queue, 'compact click keeps durable order');
    assert.deepEqual(r.compact,compactBefore.compact,'compact click keeps random order');
  });
  await css('button[title="返回正常模式"]'); await until(() => script(() => !document.querySelector('.compact-player')), 'normal mode restored');
  await togglePause(false);
  await shuffle(); await openStage();
  await observe('unshuffle',r=>{
    assert.equal(r.api.shuffle,false);
    assert.deepEqual(r.db.queue,compactBefore.db.queue);
    assert.deepEqual(r.stage,compactBefore.db.queue, 'turning off shuffle restores original order');
  });
  await back();
  // Persisted duplicate history is valid starting data. This case is only
  // about preservation during unrelated append, never selecting a duplicate
  // occurrence by ID (which is a separate unresolved issue).
  await seed('ABAC','A'); await songs(); await menu('H',tail);
  await observe('append-preserves-duplicates',r=>assert.deepEqual(r.db.queue,[...'ABACH']));
  result.ok = result.cases.every(c=>c.ok);
  await save();
  return result;
}

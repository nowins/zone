import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { appendFile, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { hash, within, writeWave } from './artifactSupport.mjs';

// Reuses the normal artifact runner's verified isolated identity, real WebView2,
// production IPC/UI and generated assets. No real library or user profile access.
export async function checkMusicAssetLifecycle(context) {
  const { report, dataDirectory, media, child, paths, originalHashes, restored, incompleteAudio = false,
    script, asynchronous, invoke, click, clickText, launch, closeNormally, assertOfflineFixture, until, screenshot } = context;
  const [pathA, pathB] = paths;
  assert.ok(paths.every(path => within(media, path)) && within(media, child) && within(report, media));
  assert.equal(restored.tracks.length, 2);
  const a = restored.tracks.find(t => t.path === pathA), b = restored.tracks.find(t => t.path === pathB);
  assert.ok(a && b && a.id !== b.id);
  const list = restored.playlists.find(p => p.id !== 'favorites');
  const favorite = restored.playlists.find(p => p.id === 'favorites');
  assert.ok(list && favorite);
  const ids = [a.id, b.id];
  const parentSource = { path: media, name: 'Parent' }, childSource = { path: child, name: 'Child' };
  const pin = { id: `track:${a.id}`, kind: 'track', targetId: a.id, createdAt: 100, size: 'medium', tone: 'cover', live: false };
  const cases = [];
  const result = { fixture: { ids, hashes: originalHashes, lengthsSeconds: [30, 31], initialPosition: 6, initialPlayCount: 8 },
    cases, ok: false, boundaries: ['Seeded user activity via production persistence IPC (not eight real listens); synthetic bookmark placed offline only after proof of owned process exit.',
      'Directory selection changes use the actual scan command since the current Settings UI does not offer source disable.',
      'No NTFS alias, case-spelling equivalence, symlink/junction behavior, audible-output, or tray-release/reconnect claim.'] };
  const save = () => writeFile(join(report, 'music-asset-lifecycle.json'), JSON.stringify(result, null, 2));
  const snapshot = () => invoke('music_get_library_snapshot');
  const status = () => invoke('music_transport_status');
  const waitPaused = (position, label) => until(async () => {
    const s = await status(); return s?.id === a.id && !s.playing && Math.abs(s.position - position) < .1;
  }, label);
  const waitAbsent = label => until(async () => await status() === null, label);
  const sqlite = () => {
    const db = new DatabaseSync(join(dataDirectory, 'zone.sqlite'), { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout=2000; BEGIN');
      // Old baseline databases do not have the later unavailable column. Capture
      // them too: a missing column is never itself a baseline product failure.
      const hasUnavailable = db.prepare("SELECT 1 FROM pragma_table_info('music_tracks') WHERE name='unavailable'").get() !== undefined;
      return {
        hasUnavailable,
        tracks: db.prepare(`SELECT t.id,t.path,t.folder_path,t.missing,${hasUnavailable ? 't.unavailable' : 'NULL AS unavailable'},
          t.title,t.artist,t.album,t.duration_seconds,t.file_size,t.file_mtime_ms,t.added_at,t.genres_json,t.raw_tags_json,t.cover_path,s.play_count FROM music_tracks t
          LEFT JOIN music_track_stats s ON t.id=s.track_id ORDER BY t.path`).all(),
        folders: db.prepare('SELECT path,enabled FROM music_folders ORDER BY path').all(),
        playback: db.prepare('SELECT active_track_id,position_ms FROM music_playback_state WHERE id=1').get() ?? null,
        queue: db.prepare('SELECT track_id FROM music_queue_items ORDER BY position').all().map(r => r.track_id),
        history: db.prepare('SELECT track_id FROM music_play_history ORDER BY position').all().map(r => r.track_id),
        items: db.prepare('SELECT playlist_id,track_id FROM music_playlist_items ORDER BY playlist_id,position').all(),
        pins: db.prepare('SELECT id,kind,target_id,size,tone,live FROM music_home_pins ORDER BY position').all(),
      };
    } finally { db.close(); }
  };
  const ui = () => script(() => ({ player: document.querySelector('.zune-progress-heading')?.textContent?.trim(),
    bar: Number(document.querySelector('.zune-progress input')?.value),
    barValueAttribute: Number(document.querySelector('.zune-progress input')?.getAttribute('value')),
    barPercent: parseFloat(document.querySelector('.zune-progress input')?.style.getPropertyValue('--range-progress')),
    barMax: Number(document.querySelector('.zune-progress input')?.max),
    playTitle: document.querySelector('.zune-play')?.title,
    element: { paused: document.querySelector('audio')?.paused, source: document.querySelector('audio')?.currentSrc },
    note: document.querySelector('.scan-state')?.textContent,
    pins: [...document.querySelectorAll('[data-pin-id]')].map(node => node.dataset.pinId),
    rows: [...document.querySelectorAll('.collection-track-row')].map(node => ({ title: node.querySelector('strong')?.textContent,
      favorite: node.querySelector('.collection-track-favorite')?.getAttribute('aria-pressed') })) }));
  async function capture(label) {
    // Position/playlist/pin writes are debounced by 250/400ms; allow a full idle interval.
    await delay(1250);
    const s = await snapshot();
    const row = { label, at: new Date().toISOString(), revision: s.libraryRevision, hasLibrary: s.hasLibrary,
      tracks: s.tracks.map(t => ({ id: t.id, path: t.path })), folders: s.folders,
      playback: s.playback, playlists: s.playlists, pins: s.homePins, db: sqlite(), native: await status(), ui: await ui() };
    cases.push(row); await save(); await screenshot(`asset-${label}`); return row;
  }
  const rowFor = (row, id) => row.db.tracks.find(t => t.id === id);
  const enabled = row => row.db.folders.filter(f => f.enabled).map(f => f.path).sort();
  const visibleIds = row => row.tracks.map(t => t.id).sort();
  const visibleTitles = row => row.ui.rows.map(t => t.title).sort();
  function preserve(row, position = 6) {
    assert.equal(row.playback.activeTrackId, a.id, `${row.label}: durable selected ID`);
    assert.equal(row.playback.positionSeconds, position, `${row.label}: bookmark`);
    assert.deepEqual(row.playback.queue, ids);
    assert.deepEqual(row.playback.playHistory, [a.id]);
    assert.deepEqual(row.playlists.find(p => p.id === 'favorites')?.trackIds, [a.id]);
    assert.deepEqual(row.playlists.find(p => p.id === list.id)?.trackIds, ids);
    assert.ok(row.pins.some(p => p.id === pin.id && p.targetId === a.id && p.size === pin.size));
    assert.equal(row.db.playback?.active_track_id, a.id);
    assert.equal(row.db.playback?.position_ms, position * 1000);
    assert.deepEqual(row.db.queue, ids); assert.deepEqual(row.db.history, [a.id]);
    assert.deepEqual(row.db.items.filter(i => i.playlist_id === list.id).map(i => i.track_id), ids);
    assert.deepEqual(row.db.items.filter(i => i.playlist_id === 'favorites').map(i => i.track_id), [a.id]);
    assert.ok(row.db.pins.some(p => p.id === pin.id && p.target_id === a.id && p.size === pin.size && p.live === 0));
    assert.equal(rowFor(row, a.id)?.play_count, 8);
    assert.equal(row.ui.element.paused, true);
    assert.notEqual(row.ui.playTitle, '暂停');
  }
  function pausedA(row, position = 6) {
    preserve(row, position);
    // A range input's DOM value rounds to its default 1s step; its React
    // value attribute and CSS progress preserve the actual fractional clock.
    assert.ok(Math.abs(row.ui.barValueAttribute - position) < .1, `${row.label}: controlled clock`);
    assert.ok(Math.abs(row.ui.barPercent * row.ui.barMax / 100 - position) < .1, `${row.label}: rendered clock`);
    assert.ok(Math.abs(row.ui.bar - Math.round(position)) < .1, `${row.label}: range control step`);
    assert.ok(row.ui.player?.includes(a.title), `${row.label}: original title`);
    assert.ok(row.native?.id === a.id && !row.native.playing && Math.abs(row.native.position - position) < .1,
      `${row.label}: real paused native decoder`);
  }
  function unavailable(row, position = 6) {
    preserve(row, position);
    assert.ok(!row.ui.player?.includes(b.title), `${row.label}: B was not substituted`);
    assert.equal(row.native, null, `${row.label}: no invisible native source`);
    assert.equal(row.ui.element.source ?? '', '', `${row.label}: no element media source`);
  }
  const quickplay = async () => {
    // Existing primary pivot label, same entry users use; if already on Quickplay it is harmless.
    await clickText('//nav[@aria-label="主要导航"]', 'quickplay');
    await until(() => script(() => !!document.querySelector('.quickplay')), 'Quickplay ready');
  };
  const songs = async () => {
    await clickText('//nav[@aria-label="主要导航"]', '收藏');
    await clickText('//nav[@aria-label="收藏视图"]', '歌曲');
  };
  const settings = async () => {
    if (!await script(() => document.querySelector('.titlebar-settings')?.classList.contains('active'))) {
      await click('css selector', '.titlebar-settings');
    }
    await clickText('//nav[@aria-label="设置分区"]', '音乐');
    await until(() => script(() => !!document.querySelector('.scan-state')), 'Settings scan controls');
  };
  async function manualScan(predicate, label) {
    await settings();
    await until(() => script(() => {
      const b = [...document.querySelectorAll('button')].find(e => e.textContent.trim() === '重新扫描资料库');
      if (!b || b.disabled) return false;
      b.click(); return true;
    }), `${label}: manual scan`);
    await until(async () => !await script(() => !!document.querySelector('.scan-state.scanning')) && predicate(await snapshot()), `${label}: applied scan`, 30000);
  }
  async function changeSources(folders) {
    const reply = await asynchronous(async folders => {
      const api = window.__TAURI_INTERNALS__, progress = api.transformCallback(() => {});
      try { return await api.invoke('music_scan_library', { folders, progress: '__CHANNEL__:' + progress }); }
      finally { api.unregisterCallback(progress); }
    }, folders);
    assert.ok(reply && Array.isArray(reply.tracks), 'Real scan result expected');
    await closeNormally(); await launch();
    return reply;
  }
  async function seed(position) {
    await invoke('music_save_playlists', { playlists: [{ ...favorite, trackIds: [a.id] }, { ...list, trackIds: ids }], removedIds: [] });
    await invoke('music_save_home_pins', { pins: [pin] });
    await invoke('music_save_track_activity', { activity: { [a.id]: { addedAt: 100, playCount: 8, completedCount: 5, skipCount: 2, lastPlayedAt: 200 } } });
    await closeNormally(); await assertOfflineFixture();
    const db=new DatabaseSync(join(dataDirectory,'zone.sqlite'));
    try{
      db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=2000; BEGIN IMMEDIATE');
      const registered=db.prepare('SELECT id,path FROM music_tracks').all();
      assert.ok(registered.every(row=>within(media,row.path)),'only generated fixture tracks in isolated SQLite');
      assert.ok(registered.some(row=>row.id===a.id&&row.path===pathA));
      assert.ok(registered.some(row=>row.id===b.id&&row.path===pathB));
      assert.deepEqual(db.prepare('SELECT track_id FROM music_playlist_items WHERE playlist_id=? ORDER BY position').all(list.id).map(r=>r.track_id),ids);
      assert.equal(db.prepare('SELECT play_count FROM music_track_stats WHERE track_id=?').get(a.id).play_count,8);
      assert.ok(db.prepare('SELECT 1 FROM music_home_pins WHERE target_id=?').get(a.id));
      const now=Date.now();
      db.exec('DELETE FROM music_queue_items; DELETE FROM music_play_history;');
      const insert=db.prepare('INSERT INTO music_queue_items(position,track_id,added_at) VALUES(?,?,?)');
      ids.forEach((id,i)=>insert.run(i,id,now));
      db.prepare('INSERT INTO music_play_history(position,track_id,played_at) VALUES(0,?,?)').run(a.id,now);
      db.prepare(`INSERT INTO music_playback_state(id,active_track_id,position_ms,shuffle,repeat_mode,volume,updated_at)
        VALUES(1,?,?,0,'off',?,?) ON CONFLICT(id) DO UPDATE SET active_track_id=excluded.active_track_id,position_ms=excluded.position_ms,
        shuffle=0,repeat_mode='off',volume=excluded.volume,updated_at=excluded.updated_at`).run(a.id,Math.round(position*1000),Math.fround(.0001),now);
      if(db.prepare("PRAGMA table_info(music_playback_state)").all().some(row=>row.name==="active_queue_entry_id")){
        const entry=db.prepare('SELECT entry_id FROM music_queue_items WHERE track_id=?').get(a.id).entry_id;
        db.prepare('UPDATE music_playback_state SET active_queue_entry_id=? WHERE id=1').run(entry);
      }
      db.prepare(`INSERT INTO app_settings(key,value_json,updated_at) VALUES('music.selected_playlist_id',?,?)
        ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at`).run(JSON.stringify(list.id),now);
      const seeded={state:db.prepare('SELECT * FROM music_playback_state WHERE id=1').get(),queue:db.prepare('SELECT track_id FROM music_queue_items ORDER BY position').all().map(r=>r.track_id),
        history:db.prepare('SELECT track_id FROM music_play_history ORDER BY position').all().map(r=>r.track_id)};
      assert.deepEqual(seeded.queue,ids);assert.deepEqual(seeded.history,[a.id]);assert.equal(seeded.state.position_ms,Math.round(position*1000));
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);db.exec('COMMIT');
      await appendFile(join(report,'asset-fixture-initialization.jsonl'),JSON.stringify(seeded)+'\n');
    }catch(error){try{db.exec('ROLLBACK');}catch{}throw error;}finally{db.close();}
    await launch();
    await waitPaused(position, 'Seeded A paused');
  }
  const renamed = join(media, 'Renamed original.wav');
  const shelfB = join(report, 'removed-B.wav');
  const shelfA = join(report, 'original-A-replacement.wav');
  const partialOld = incompleteAudio ? await readFile(pathA) : null;
  const newcomerPaths = [join(media, 'Incomplete newcomer.wav'), join(media, 'Empty newcomer.wav'), join(media, 'Invalid newcomer.mp3'), join(media, 'Valid newcomer.wav')];
  assert.ok(!existsSync(renamed) && !existsSync(shelfB) && newcomerPaths.every(p => !existsSync(p) && within(media,p)));
  try {
    await seed(6);
    const before = await capture('baseline'); pausedA(before);
    assert.ok(before.ui.pins.includes(pin.id));
    await rename(pathA, renamed);
    await manualScan(s => s.tracks.some(t => t.id === a.id && t.path === renamed), 'confirmed same-volume rename');
    await quickplay(); await waitPaused(6, 'A retains its paused original identity');
    const moved = await capture('rename-same-id'); preserve(moved);
    assert.equal(rowFor(moved, a.id).missing, 0);
    assert.equal(rowFor(moved, a.id).path, renamed);
    assert.equal(moved.native?.id, a.id);
    assert.ok(moved.ui.pins.includes(pin.id), 'Confirmed move preserves the pin');
    assert.deepEqual(visibleIds(moved), [...ids].sort());
    assert.equal(hash(await readFile(renamed)), originalHashes[0]);
    await rename(renamed, pathA);
    await manualScan(s => s.tracks.some(t => t.id === a.id && t.path === pathA), 'return-original');
    await quickplay();
    await waitPaused(6, 'A resumed paused');
    const returned = await capture('restored-path'); pausedA(returned);
    assert.ok(returned.ui.pins.includes(pin.id));
    assert.equal(rowFor(returned, a.id).missing, 0);

    // B: real parent and child directory overlap; both contain distinct fixture WAVs.
    await changeSources([parentSource, childSource]); await songs(); await waitPaused(6, 'Overlapping sources reopened A paused');
    const overlap = await capture('overlap-restart'); pausedA(overlap);
    assert.deepEqual(visibleIds(overlap), [...ids].sort()); assert.deepEqual(visibleTitles(overlap), [a.title, b.title].sort());
    assert.deepEqual(enabled(overlap), [media, child].sort());
    assert.equal(overlap.db.tracks.filter(t => t.missing === 0).length, 2);
    await seed(1.25);
    await changeSources([childSource]); await songs(); await waitAbsent('Parent disabled: no native source');
    const disabledParent = await capture('parent-disabled'); unavailable(disabledParent, 1.25);
    assert.deepEqual(visibleIds(disabledParent), [b.id]); assert.deepEqual(visibleTitles(disabledParent), [b.title]);
    assert.deepEqual(enabled(disabledParent), [child]);
    assert.equal(rowFor(disabledParent, a.id).missing, 0, 'Disabled directory is not physical file loss');
    // Prior versions misclassified this healthy library as brand-new and tried
    // importing a residual legacy key. Corrupt test-only legacy must not block
    // recovery or be consumed. Keep it until the explicit library clear.
    const legacy = '{damaged residual legacy';
    await script(value => localStorage.setItem('zone-player-state-v1', value), legacy);
    await changeSources([]); await songs(); await waitAbsent('All disabled: no native source');
    const disabledAll = await capture('all-disabled-restart'); unavailable(disabledAll, 1.25);
    assert.deepEqual(visibleIds(disabledAll), []); assert.deepEqual(visibleTitles(disabledAll), []); assert.deepEqual(enabled(disabledAll), []);
    assert.equal(disabledAll.hasLibrary, true, 'All-disabled still owns durable library');
    assert.equal(await script(() => localStorage.getItem('zone-player-state-v1')), legacy);
    assert.equal(await script(() => localStorage.getItem('zone-player-state-v1-backup')), null);
    disabledAll.residualLegacyPreserved = true; await save();
    assert.equal(rowFor(disabledAll, a.id).missing, 0); assert.equal(rowFor(disabledAll, b.id).missing, 0);
    await changeSources([parentSource]); await songs(); await waitPaused(1.25, 'Parent re-enabled: A paused');
    const reenabled = await capture('parent-enabled'); pausedA(reenabled, 1.25);
    assert.deepEqual(visibleIds(reenabled), [...ids].sort()); assert.deepEqual(visibleTitles(reenabled), [a.title, b.title].sort());
    assert.deepEqual(enabled(reenabled), [media]);
    assert.equal(rowFor(reenabled, b.id).folder_path, media);

    await songs();
    await script(id => {
      const song = document.querySelector(`.collection-track-main[data-collection-focus$=":${id}"]`);
      if (!song) throw Error('Expected B track row');
      song.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    }, b.id);
    await until(async () => { const s = await status(); return s?.id === b.id && s.playing && s.position > .25; }, 'Explicit B selection starts real playback');
    await click('css selector', '.zune-play');
    await until(async () => { const s = await status(); return s?.id === b.id && !s.playing; }, 'Pause B');
    const explicit = await capture('explicit-B');
    assert.equal(explicit.playback.activeTrackId, b.id);
    assert.equal(explicit.db.history[0], b.id);
    assert.ok(explicit.db.history.includes(a.id));
    assert.equal(explicit.native?.id, b.id); assert.equal(explicit.native.playing, false);

    // B's effective owner changed to Parent. A genuine disappearance now sets missing,
    // unlike disabling Child. Return B's bytes even if a test assertion fails.
    await rename(pathB, shelfB);
    await manualScan(s => !s.tracks.some(t => t.id === b.id), 'physical-B-loss');
    await closeNormally(); await launch(); await songs(); await waitAbsent('Physical B missing: no native source');
    const deleted = await capture('physical-B-loss-restart');
    assert.deepEqual(visibleIds(deleted), [a.id]); assert.deepEqual(visibleTitles(deleted), [a.title]);
    assert.equal(rowFor(deleted, b.id).missing, 1);
    assert.equal(deleted.playback.activeTrackId, b.id);
    assert.equal(deleted.playback.positionSeconds, explicit.playback.positionSeconds);
    assert.ok(deleted.db.history.includes(b.id) && deleted.db.history.includes(a.id));
    assert.equal(deleted.native, null);
    await rename(shelfB, pathB);
    await manualScan(s => s.tracks.some(t => t.id === b.id && t.path === pathB), 'return-B');

    if (incompleteAudio) {
      // Same initial user data as the historical failed scan, with known WAV bytes.
      // Prepare the valid file outside the scanning root, then mutate all paths
      // before asking the real UI for a complete reconciliation.
      const [truncatedNew, emptyNew, badNew, validNew] = newcomerPaths;
      const validStaged = join(report, 'staged-valid.wav');
      const stagedHash = await writeWave(validStaged, { seconds: 4 });
      assert.equal(hash(partialOld), originalHashes[0]);
      await seed(6);
      const trusted = await capture('incomplete-baseline'); pausedA(trusted);
      const trustedRow = rowFor(trusted, a.id);
      const trustedFields = ['title','artist','album','duration_seconds','file_size','file_mtime_ms','added_at','genres_json','raw_tags_json','cover_path'];
      const trustedState = row => trustedFields.map(key => row?.[key]);
      assert.equal(trustedRow.duration_seconds, 30);
      await assert.rejects(writeFile(pathA, partialOld.subarray(0, 1024)), "Active native source excludes an external writer");
      assert.equal(hash(await readFile(pathA)), originalHashes[0]);
      await closeNormally();
      await writeFile(pathA, partialOld.subarray(0, 1024));
      await writeFile(truncatedNew, partialOld.subarray(0, 1024));
      await writeFile(emptyNew, Buffer.alloc(0));
      await writeFile(badNew, 'Invalid non-audio bytes, not an MP3.');
      await rename(validStaged, validNew);
      await rename(pathB, shelfB);
      await launch();
      try {
        // Wait only on independently expected successful work, not on new
        // unavailable semantics: the OLD binary should reach capture and fail
        // on actual observed extra/incorrect tracks or overwritten metadata.
        await manualScan(s => !s.tracks.some(t => t.id === b.id) && s.tracks.some(t => t.path === validNew), 'mixed incomplete scan');
      } catch (error) {
        await capture('incomplete-scan-observed-failure').catch(() => {});
        throw error;
      }
      const mixed = await capture('incomplete-mixed');
      assert.equal(mixed.tracks.length, 1, `${mixed.label}: incomplete old/new files must not appear playable`);
      assert.equal(mixed.tracks[0].path, validNew, 'Valid new file is indexed despite incomplete neighbours');
      assert.deepEqual(trustedState(rowFor(mixed, a.id)), trustedState(trustedRow), 'Old trusted metadata is not overwritten by truncated replacement');
      unavailable(mixed);
      assert.equal(rowFor(mixed, a.id).missing, 0); assert.equal(rowFor(mixed, a.id).unavailable, 1);
      assert.equal(rowFor(mixed, b.id).missing, 1); assert.equal(rowFor(mixed, b.id).unavailable, 0);
      assert.ok([truncatedNew, emptyNew, badNew].every(path => !mixed.db.tracks.some(t => t.path === path)), 'Bad new files do not create pseudo-tracks');
      assert.match(mixed.ui.note, /4 个文件暂不可用/);
      assert.equal(hash(await readFile(validNew)), stagedHash);
      await closeNormally(); await launch(); await songs(); await waitAbsent('Incomplete selected A survives restart without sound');
      const restarted = await capture('incomplete-restart');
      assert.deepEqual(restarted.tracks.map(t => t.path), [validNew]); assert.deepEqual(visibleTitles(restarted), ['Valid newcomer']);
      unavailable(restarted); assert.deepEqual(trustedState(rowFor(restarted, a.id)), trustedState(trustedRow));
      assert.equal(rowFor(restarted, a.id).unavailable, 1); assert.equal(rowFor(restarted, b.id).missing, 1);
      // Return the original complete bytes and archive the deliberately malformed
      // fixture files; the original fixture is intact even when the test fails.
      await writeFile(pathA, partialOld); await rename(shelfB, pathB);
      for (const [index, path] of newcomerPaths.entries()) await rename(path, join(report, `incomplete-fixture-${index}-${path.split(/[\\/]/).at(-1)}`));
      await manualScan(s => s.tracks.some(t => t.id === a.id) && s.tracks.some(t => t.id === b.id) && !s.tracks.some(t => t.path === validNew), 'complete files returned');
      await quickplay(); await waitPaused(6, 'Complete restored A paused');
      const recovered = await capture('incomplete-recovered'); pausedA(recovered);
      assert.deepEqual(visibleIds(recovered), [...ids].sort());
      assert.equal(rowFor(recovered, a.id).unavailable, 0); assert.equal(rowFor(recovered, b.id).missing, 0);
      assert.equal(rowFor(recovered, a.id).duration_seconds, 30);
      assert.ok(recovered.ui.pins.includes(pin.id));
      assert.equal(hash(await readFile(pathA)), originalHashes[0]);
      assert.equal(hash(await readFile(pathB)), originalHashes[1]);
      await closeNormally(); await launch(); await waitPaused(6, 'Complete restored A survives restart');
      const finalRecovery = await capture('incomplete-recovered-restart'); pausedA(finalRecovery);
      assert.deepEqual(visibleIds(finalRecovery), [...ids].sort());
    }

    // A real different recording may take A's original name. It must not
    // acquire A's statistics, saved references, compatibility token or decoder.
    await seed(6);
    const oldBytes = await readFile(pathA);
    const oldToken = await invoke('music_media_open', { trackId: a.id });
    await rename(pathA, shelfA);
    const changed = Buffer.from(oldBytes);
    for (let offset = 44; offset + 2 < Math.min(changed.length, 8192); offset += 2) changed.writeInt16LE(7000, offset);
    assert.notEqual(hash(changed), originalHashes[0]);
    await writeFile(pathA, changed);
    await manualScan(s => s.tracks.some(t => t.path === pathA && t.id !== a.id) && !s.tracks.some(t => t.id === a.id), 'same pathname different recording');
    await quickplay(); await waitAbsent('Historical A cannot open replacement');
    const newRecording = await capture('replacement-new-id');
    unavailable(newRecording); assert.equal(rowFor(newRecording, a.id).play_count, 8);
    const newTrack = newRecording.tracks.find(t => t.path === pathA);
    assert.ok(newTrack && newTrack.id !== a.id); assert.equal(rowFor(newRecording, newTrack.id).play_count, null);
    assert.equal(newRecording.db.tracks.filter(t => t.path === pathA).length,2);
    const stale = await asynchronous(async token => {
      const api=window.__TAURI_INTERNALS__;
      const response=await fetch(api.convertFileSrc('music-' + token,'zone-audio'),{headers:{Range:'bytes=0-43'}});
      return response.status;
    }, oldToken);
    assert.equal(stale,404); await assert.rejects(invoke('music_media_open',{trackId:a.id}));
    await invoke('music_media_close',{token:oldToken});
    // Restore original fixture bytes before the explicit library clear. No
    // source transfer is guessed from this intentionally ambiguous return.
    await rename(pathA,join(report,'replacement-A.wav')); await rename(shelfA,pathA);

    await settings(); await click('css selector', '.settings-danger-action');
    assert.ok(await script(() => document.querySelector('[role="dialog"]')?.textContent.includes('确认清空')));
    await click('css selector', '[role="dialog"] button[type="submit"]');
    await until(async () => (await snapshot()).tracks.length === 0 && sqlite().tracks.length === 0, 'Explicit clear persisted');
    await closeNormally(); await launch();
    const cleared = await capture('explicit-clear-restart');
    assert.deepEqual(visibleIds(cleared), []); assert.deepEqual(cleared.db.tracks, []);
    assert.deepEqual(cleared.db.queue, []); assert.deepEqual(cleared.db.history, []);
    assert.deepEqual(cleared.db.items, []); assert.deepEqual(cleared.db.pins, []); assert.deepEqual(cleared.db.folders, []);
    assert.equal(cleared.playback.activeTrackId, null); assert.equal(cleared.native, null);
    assert.equal(cleared.hasLibrary, false, 'Explicit clear removes library existence');
    assert.equal(await script(() => localStorage.getItem('zone-player-state-v1')), null);
    for (const [i, path] of paths.entries()) assert.equal(hash(await readFile(path)), originalHashes[i]);
    result.ok = true;
  } catch (error) {
    result.error = error.stack ?? String(error); throw error;
  } finally {
    if (existsSync(renamed) && !existsSync(pathA)) await rename(renamed, pathA);
    if (existsSync(shelfB) && !existsSync(pathB)) await rename(shelfB, pathB);
    if (existsSync(shelfA)) {
      if (existsSync(pathA)) await rename(pathA,join(report, "replacement-A-on-failure.wav"));
      await rename(shelfA,pathA);
    }
    if (partialOld && existsSync(pathA) && hash(await readFile(pathA)) !== originalHashes[0]) await writeFile(pathA, partialOld);
    await save();
  }
  return result;
}

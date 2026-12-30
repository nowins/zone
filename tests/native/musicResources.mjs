import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { copyFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { hash, writeWave } from "./artifactSupport.mjs";

// Only set up the offline episode in the fresh CI identity between launches.
const feedUrl = "https://example.invalid/ci.xml";
const feedId = hash("feed\0" + feedUrl);
const identity = "guid:ci-handoff";
const episodeId = hash(["episode", feedId, identity].join("\0"));
async function addOfflineEpisode(dataDirectory, withDb, song) {
  const directory = join(dataDirectory, "podcast-downloads");
  const path = join(directory, episodeId + ".wav");
  await mkdir(directory, { recursive: true });
  await copyFile(song, path);
  const size = (await stat(path)).size;
  withDb(db => {
    db.prepare(`INSERT INTO podcast_feeds(id, feed_url, title, last_fetched_at, subscribed)
      VALUES(?, ?, '本地节目', 1, 0)`).run(feedId, feedUrl);
    db.prepare(`INSERT INTO podcast_episodes(id, feed_id, identity_key, title, duration_seconds, enclosure_url, enclosure_type)
      VALUES(?, ?, ?, '离线测试单集', 90, 'https://example.invalid/ci.wav', 'audio/wav')`).run(episodeId, feedId, identity);
    db.prepare(`INSERT INTO podcast_downloads(episode_id, local_path, state, downloaded_bytes, total_bytes, updated_at)
      VALUES(?, ?, 'downloaded', ?, ?, ?)`).run(episodeId, path, size, size, Date.now());
    db.prepare(`INSERT INTO podcast_progress(episode_id, position_seconds, duration_seconds, updated_at)
      VALUES(?, 8, 90, ?)`).run(episodeId, Date.now());
  });
}

// Go through the real IPC boundary, bypassing the UI's sequential command
// queue. Warm up once so every burst races for the same idle decoder.
export async function checkConcurrentLoads(asynchronous, ids, report) {
  const attempts = await asynchronous(async ids => {
    const api = window.__TAURI_INTERNALS__;
    const status = () => api.invoke("music_transport_status");
    if (await status()) throw Error("Unexpected active source before load test");
    const rounds = [];
    for (let i = 0; i <= 18; i++) {
      const jobs = Array.from({ length: i ? 8 : 1 }, (_, n) => ({
        key: `load-${i}-${n}`, trackId: ids[n % ids.length], volume: 0,
        events: "__CHANNEL__:" + api.transformCallback(() => {}, true),
      }));
      const results = await Promise.allSettled(jobs.map(args => api.invoke("music_transport_load", args)));
      const active = await status();
      const loaded = results.filter(r => r.status === "fulfilled").map(r => r.value.key);
      const expected = jobs.find(job => job.key === loaded[0]);
      rounds.push({ loaded, active: active?.key, matched: loaded.length === 1 && !!expected
        && active?.key === expected.key && active.id === expected.trackId && !active.playing });
      if (active) await api.invoke("music_transport", { key: active.key, action: { kind: "close" } });
      if (await status()) throw Error("Unexpected active source after close");
    }
    return rounds;
  }, ids);
  await writeFile(join(report, "simultaneous-loads.json"), JSON.stringify(attempts, null, 2));
  assert.equal(attempts.length, 19);
  assert.ok(attempts.every(r => r.matched), "only the acknowledged key and track can own the decoder");
}

// Called only after the artifact runner verified a fresh, isolated CI identity.
export async function checkMusicResources({
  root, report, dataDirectory, script, asynchronous, invoke, click, clickText,
  launch, closeNormally, assertOfflineFixture, until, screenshot, captureWindow, restoreWindow,
}) {
  const folder = join(report, "music-workload");
  const album = join(folder, "album");
  await mkdir(folder);
  await mkdir(album);
  const song = join(album, "first.wav");
  const next = join(album, "second.wav");
  const cover = join(album, "cover.png");
  await copyFile(join(root, "app-icon.png"), cover);
  const digest = await writeWave(song, { seconds: 90 });
  await copyFile(song, next);
  const surround = join(folder, "surround.wav");
  const surroundHash = await writeWave(surround, { seconds: 12, channels: 4 });
  for (let i = 0; i < 426; i++) {
    await writeWave(join(folder, `track-${i}.wav`), { seconds: 0.25 });
  }
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const css = selector => click("css selector", selector);
  const database = join(dataDirectory, "zone.sqlite");
  const withDb = run => {
    const db = new DatabaseSync(database);
    try { db.exec("PRAGMA busy_timeout=3000"); return run(db); }
    finally { db.close(); }
  };
  const scan = (options = {}) => asynchronous(async (path, options) => {
    const api = window.__TAURI_INTERNALS__;
    const callback = api.transformCallback(() => {});
    try {
      return await api.invoke("music_scan_library", {
        folders: [{ path, name: "CI playback" }], progress: "__CHANNEL__:" + callback, ...options,
      });
    } finally { api.unregisterCallback(callback); }
  }, folder, options);

  await launch();
  const result = await scan();
  assert.equal(result.tracks.length, 429);
  assert.equal(result.parsed, 429);
  const knownRevision = result.libraryRevision;
  const unchanged = await scan({ knownRevision, changedPaths: [] });
  assert.deepEqual(unchanged, { libraryRevision: knownRevision, parsed: 0, ...("unavailable" in unchanged ? { unavailable: 0 } : {}) });
  const edited = join(folder, "track-23.wav");
  const oldTrack = result.tracks.find(track => track.path === edited);
  const identitySchema=withDb(db=>db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='music_identity_pending'").get());
  const identityRow=id=>withDb(db=>db.prepare('SELECT id,path,duration_seconds,file_size,missing,unavailable,location_claimed FROM music_tracks WHERE id=?').get(id));
  const oldIdentity=identitySchema?identityRow(oldTrack.id):null;
  await writeWave(edited, { seconds: 1.25 });
  const changed = await scan({ knownRevision, changedPaths: [edited] });
  assert.equal(changed.parsed, 1);
  assert.equal(changed.libraryRevision, knownRevision + 1);
  let expectedTracks=changed.tracks, expectedRevision=changed.libraryRevision;
  if(identitySchema){
    // Changing the PCM frame count is intentionally ambiguous under the
    // current identity policy. Require pending before explicit new adoption.
    assert.equal(changed.unavailable,1);
    assert.ok(!changed.tracks.some(track=>track.path===edited));
    assert.equal(changed.tracks.length,428);
    const held=identityRow(oldTrack.id);
    assert.deepEqual({...held},{...oldIdentity,unavailable:1,missing:0,location_claimed:1});
    const pending=withDb(db=>db.prepare('SELECT track_id,path,token,whole_sha256 FROM music_identity_pending WHERE track_id=?').get(oldTrack.id));
    assert.equal(pending.path,edited);assert.equal(pending.whole_sha256,hash(await readFile(edited)));
    // This workload exercises the real decision IPC. Separate identity UI
    // gate tests both user confirmation buttons at both window sizes.
    const accepted=await invoke('music_resolve_identity_conflict',{trackId:oldTrack.id,token:pending.token,sameRecording:false});
    assert.notEqual(accepted,oldTrack.id);
    const acceptedSnapshot=await invoke('music_get_library_snapshot');
    expectedTracks=acceptedSnapshot.tracks;expectedRevision=acceptedSnapshot.libraryRevision;
    assert.equal(expectedTracks.find(track=>track.path===edited).id,accepted);
    assert.equal(expectedTracks.find(track=>track.path===edited).duration_seconds,1);
    assert.equal(expectedTracks.length,429);assert.equal(expectedRevision,changed.libraryRevision+1);
    const oldAfter=identityRow(oldTrack.id), fresh=identityRow(accepted);
    assert.deepEqual({...oldAfter},{...oldIdentity,missing:1,unavailable:0,location_claimed:0});
    assert.equal(fresh.duration_seconds,1);assert.equal(fresh.missing,0);assert.equal(fresh.unavailable,0);assert.equal(fresh.location_claimed,1);
    assert.equal(withDb(db=>db.prepare('SELECT COUNT(*) AS n FROM music_identity_pending WHERE track_id=?').get(oldTrack.id).n),0);
    await writeFile(join(report,'incremental-identity-resolution.json'),JSON.stringify({oldIdentity,held,pending,oldAfter,fresh,expectedRevision},null,2));
  }else{
    assert.equal(changed.tracks.find(track => track.path === edited).duration_seconds, 1);
  }
  const reconciled = await scan();
  assert.equal(reconciled.parsed, 429);
  assert.equal(reconciled.libraryRevision, expectedRevision);
  assert.deepEqual(expectedTracks, reconciled.tracks, "incremental/explicit decision and full results must agree");
  const first = result.tracks.find(track => track.path === song);
  const second = result.tracks.find(track => track.path === next);
  assert.equal(first.cover_path, cover);
  const readable = () => asynchronous(async path => {
    const image = new Image();
    image.src = window.__TAURI_INTERNALS__.convertFileSrc(path);
    try { await image.decode(); return image.naturalWidth > 0; } catch { return false; }
  }, cover);
  assert.equal(await readable(), false, "scanning must not grant every cover");
  assert.deepEqual(await invoke("music_allow_covers", { trackIds: [cover] }), []);
  assert.equal(await readable(), false, "paths cannot stand in for track IDs");
  const grants = await invoke("music_allow_covers", { trackIds: [first.id, second.id] });
  assert.deepEqual(grants.map(([path]) => path), [cover]);
  assert.ok(await readable(), "the registered cover loads from the real asset protocol");
  const fallback = result.tracks.find(track => track.path === surround);
  const lead = [first.id, second.id, fallback.id];
  const queue = [...lead, ...reconciled.tracks.map(t => t.id).filter(id => !lead.includes(id))];
  await closeNormally();await assertOfflineFixture();
  withDb(db=>{
    db.exec("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE");
    try{
      const live=identitySchema?db.prepare("SELECT id FROM music_tracks WHERE folder_path=? AND missing=0 AND unavailable=0").all(folder).map(row=>row.id):db.prepare("SELECT id FROM music_tracks WHERE folder_path=? AND missing=0").all(folder).map(row=>row.id);
      assert.deepEqual([...live].sort(),[...queue].sort(),"only available generated fixture tracks form the benchmark queue");
      const now=Date.now();
      db.exec("DELETE FROM music_queue_items; DELETE FROM music_play_history;");
      const insert=db.prepare("INSERT INTO music_queue_items(position,track_id,added_at) VALUES(?,?,?)");
      queue.forEach((id,i)=>insert.run(i,id,now));
      db.prepare("INSERT INTO music_play_history(position,track_id,played_at) VALUES(0,?,?)").run(first.id,now);
      db.prepare(`INSERT INTO music_playback_state(id,active_track_id,position_ms,shuffle,repeat_mode,volume,updated_at)
        VALUES(1,?,5000,0,'off',?,?) ON CONFLICT(id) DO UPDATE SET active_track_id=excluded.active_track_id,position_ms=5000,
        shuffle=0,repeat_mode='off',volume=excluded.volume,updated_at=excluded.updated_at`).run(first.id,Math.fround(0.04),now);
      if(db.prepare("PRAGMA table_info(music_playback_state)").all().some(row=>row.name==="active_queue_entry_id")){
        const entry=db.prepare("SELECT entry_id FROM music_queue_items WHERE track_id=?").get(first.id).entry_id;
        db.prepare("UPDATE music_playback_state SET active_queue_entry_id=? WHERE id=1").run(entry);
      }
      db.prepare(`INSERT INTO app_settings(key,value_json,updated_at) VALUES('music.selected_playlist_id',?,?)
        ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at`).run(JSON.stringify("favorites"),now);
      assert.deepEqual(db.prepare("SELECT track_id FROM music_queue_items ORDER BY position").all().map(row=>row.track_id),queue);
      assert.equal(db.prepare("SELECT position_ms FROM music_playback_state WHERE id=1").get().position_ms,5000);
      assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(),[]);
      db.exec("COMMIT");
    }catch(error){try{db.exec("ROLLBACK");}catch{}throw error;}
  });

  const restoreSeed=()=>withDb(db=>({state:db.prepare("SELECT * FROM music_playback_state WHERE id=1").get(),history:db.prepare("SELECT * FROM music_play_history ORDER BY position").all()}));
  const beforeRestore=restoreSeed();
  assert.equal(beforeRestore.state.volume,Math.fround(0.04),"fixture matches Rust f32 serialization");
  await writeFile(join(report,"restore-before.json"),JSON.stringify(beforeRestore,null,2));
  await addOfflineEpisode(dataDirectory, withDb, song);
  const tables = ["queue_items", "play_history", "playback_state", "track_stats", "tracks", "playlists", "home_pins", "play_sessions"];
  withDb(db => {
    db.exec("CREATE TABLE qa_writes (name TEXT PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0)");
    for (const name of tables) {
      db.prepare("INSERT INTO qa_writes(name) VALUES (?)").run(name);
      for (const op of ["INSERT", "DELETE", "UPDATE"]) {
        db.exec(`CREATE TRIGGER qa_${name}_${op} AFTER ${op} ON music_${name}
          BEGIN UPDATE qa_writes SET n=n+1 WHERE name='${name}'; END;`);
      }
    }
  });
  const writes = () => withDb(db => Object.fromEntries(db.prepare("SELECT name,n FROM qa_writes WHERE n>0").all().map(row => [row.name, row.n])));
  const metrics = { scans: { full: result.parsed, unchanged: unchanged.parsed, single: changed.parsed } };
  const save = () => writeFile(join(report, "music-resources.json"), JSON.stringify(metrics, null, 2));
  await launch();
  const status = () => invoke("music_transport_status");
  const elementState = () => script(() => {
    const audio = document.querySelector("audio");
    return {
      elements: document.querySelectorAll("audio").length, paused: audio.paused, assigned: audio.hasAttribute("src"),
      lastSource: audio.currentSrc.split("/").at(-1).split("%5C").at(-1),
      sourceObject: Boolean(audio.srcObject), networkEmpty: audio.networkState === audio.NETWORK_EMPTY,
      noData: audio.readyState === audio.HAVE_NOTHING, buffered: audio.buffered.length,
      currentTime: audio.currentTime, hasDuration: Number.isFinite(audio.duration), error: audio.error?.code ?? 0,
    };
  });
  const assertExclusive = async () => {
    // currentSrc can retain the last selected URL. Verify actual network, decoder,
    // clock, buffer and source state instead of relying on that string alone.
    const { lastSource, ...state } = await elementState();
    assert.deepEqual(state, {
      elements: 1, paused: true, assigned: false, sourceObject: false, networkEmpty: true,
      noData: true, buffered: 0, currentTime: 0, hasDuration: false, error: 0,
    }, "music uses only the native output");
    if (!metrics.compatibility) assert.equal(lastSource, "");
  };
  await until(async () => {
    const s = await status();
    return s?.id === first.id && !s.playing && Math.abs(s.position - 5) < 0.1 && s.duration > 80;
  }, "Paused native restoration");
  await assertExclusive();
  await delay(900);
  metrics.restore = writes();
  await writeFile(join(report,"restore-after.json"),JSON.stringify(restoreSeed(),null,2));
  await save();
  assert.deepEqual(metrics.restore, {});
  // Sample the real submitted music signal. For a hidden/reduced-motion probe
  // subscribe only inside this measurement, after checking normal capture is off.
  const measureTone = async (hidden = false) => {
    const { key } = await status();
    const read = () => asynchronous(async key => {
      const data = await window.__TAURI_INTERNALS__.invoke("music_transport_spectrum", { key });
      if (!data.byteLength) return null;
      const [rate, position, rms] = new Float32Array(data, 0, 5);
      const bins = new Uint8Array(data, 20, 2048);
      const peak = Math.max(...bins);
      return { peak, hz: bins.indexOf(peak) * rate / 4096, resolution: rate / 4096, rms, position };
    }, key);
    const initial = await read();
    if (hidden) assert.equal(initial, null, "hidden playback releases the analyser");
    if (initial) return initial;
    const capture = value => invoke("music_transport", { key, action: { kind: "analyze", value } });
    await capture(true);
    try { await delay(350); return await read(); }
    finally { await capture(false); }
  };
  const assertTone = tone => {
    assert.ok(tone?.peak > 0, "the actual playback graph must receive non-silent samples");
    assert.ok(Math.abs(tone.hz - 440) <= 1.5 * tone.resolution, "the analyser must receive the generated tone");
  };
  const toggle = async playing => {
    await css(".zune-play");
    await until(async () => (await status())?.playing === playing, "Transport changed");
    await assertExclusive();
  };
  await toggle(true);
  await until(async () => (await status())?.position >= 65, "One minute of playback", 80000);
  metrics.output = await status();
  assert.equal(metrics.output.underruns, 0);
  assert.equal(metrics.output.id, first.id);
  metrics.checkpoints = writes();
  metrics.tone = await measureTone();
  metrics.clock = { audio: metrics.output.position, ...await script(() => ({
    bar: Number(document.querySelector(".zune-progress input").value),
    resume: Number(document.querySelector(".quick-resume-progress").getAttribute("aria-valuenow")),
  })) };
  await save();
  assertTone(metrics.tone);
  for (const position of [metrics.clock.bar, metrics.clock.resume]) {
    assert.ok(Math.abs(position - metrics.clock.audio) < 1, "both progress indicators follow the playing audio");
  }
  const { playback_state: positions, play_sessions: sessions, ...unexpected } = metrics.checkpoints;
  assert.ok(positions >= 11, "five-second checkpoints remain durable");
  assert.equal(sessions, 1);
  assert.deepEqual(unexpected, {});
  const saved = await invoke("music_get_library_snapshot");
  assert.deepEqual(saved.playback.queue, queue);
  assert.ok(saved.playback.positionSeconds >= 59);
  await css('.zune-controls button[title="下一首"]');
  await until(() => writes().track_stats === 1 && writes().play_sessions === 3, "One settled session and one new session");
  const switched = await status();
  assert.equal(switched.id, second.id);
  assert.notEqual(switched.key, metrics.output.key);
  const staleRejected = await asynchronous(async key => {
    try {
      await window.__TAURI_INTERNALS__.invoke("music_transport", { key, action: { kind: "close" } });
      return false;
    } catch { return true; }
  }, metrics.output.key);
  assert.ok(staleRejected, "a late close for the previous source must fail");
  const protectedSource = await status();
  assert.equal(protectedSource.key, switched.key);
  assert.ok(protectedSource.playing);
  metrics.staleCloseRejected = true;
  await toggle(false);
  await delay(800);
  metrics.afterSwitch = writes();
  await save();
  assert.equal(metrics.afterSwitch.track_stats, 1);
  assert.equal(metrics.afterSwitch.tracks, undefined);
  assert.equal(metrics.afterSwitch.queue_items, undefined);
  assert.ok(metrics.afterSwitch.play_history > 0);
  const after = await invoke("music_get_library_snapshot");
  assert.deepEqual(after.playback.playHistory.slice(0, 2), [second.id, first.id]);
  assert.equal(after.playback.activeTrackId, second.id);
  await css(".player-cover");
  await until(() => script(() => !!document.querySelector(".now-panel-current")), "Visible current song");
  await delay(700);
  metrics.queue = await script(() => ({
    rows: document.querySelectorAll(".now-panel-upcoming button").length,
    nodes: document.querySelectorAll("*").length,
    artistPixels: document.querySelector(".now-artist-canvas").width * document.querySelector(".now-artist-canvas").height,
    titleCount: document.querySelector('.now-panel-upcoming [aria-current="true"]').parentElement.getAttribute("aria-setsize"),
  }));
  await save();
  assert.equal(metrics.queue.artistPixels, 0);
  assert.equal(metrics.queue.titleCount, String(queue.length));
  assert.ok(metrics.queue.rows > 1 && metrics.queue.rows < 60, "long queue must remain bounded");
  await screenshot("resources-queue");
  const tail = await asynchronous(async () => {
    const list = document.querySelector(".now-panel-tracks");
    const current = list.querySelector('[aria-current="true"]');
    current.focus();
    list.scrollTop = list.scrollHeight;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const bottom = list.getBoundingClientRect().bottom;
    const last = list.querySelector('[aria-posinset="429"] button');
    const preceding = list.querySelector('[aria-posinset="428"] button');
    return { height: list.clientHeight, rows: list.querySelectorAll("button").length,
      keptFocus: document.activeElement === current, endGap: bottom - last.getBoundingClientRect().bottom,
      rowGap: last.getBoundingClientRect().top - preceding.getBoundingClientRect().bottom };
  });
  metrics.tail = tail;
  await save();
  assert.ok(tail.keptFocus);
  assert.ok(tail.rows < 60 && tail.height > 0 && Math.abs(tail.endGap) < 2 && Math.abs(tail.rowGap - 2) < 1);
  await screenshot("resources-queue-end");
  await script(() => document.querySelector(".now-back").click());
  await until(() => script(() => !!document.querySelector(".quickplay")), "Return from now playing");
  const visible = state => until(() => script(expected =>
    document.documentElement.dataset.zoneWindowVisible === String(expected), state), "Native visibility = " + state, 6000);
  const show = async () => {
    await invoke("plugin:window|show", { label: "main" });
    await invoke("plugin:window|set_focus", { label: "main" });
    await visible(true);
  };
  const windowBeforeMinimize = await captureWindow();
  await css('.window-controls button[title="最小化"]');
  await visible(false);
  metrics.windowRestore = await restoreWindow(windowBeforeMinimize);
  await save();
  await visible(true);
  await invoke("plugin:window|hide", { label: "main" });
  await visible(false);
  await show();
  await css(".titlebar-settings");
  await clickText('//nav[@aria-label="设置分区"]', "常规");
  await css('.settings-general [role="switch"][aria-checked="false"]');
  // Count real passes on this canvas only. The two visible intervals are
  // positive controls for the hidden playback assertion, even in reduced motion.
  await script(() => {
    const ctx = document.querySelector(".audio-glow-canvas").getContext("2d");
    const clear = ctx.clearRect;
    window.zoneGlowPasses = 0;
    ctx.clearRect = function (...args) {
      window.zoneGlowPasses++;
      return clear.apply(this, args);
    };
  });
  const sample = async () => {
    const { position, playing, underruns } = await status();
    return { seconds: position, paused: !playing, underruns, ...await script(() => ({
      passes: window.zoneGlowPasses,
      bar: Number(document.querySelector(".zune-progress input").value),
    })) };
  };
  await toggle(true);
  await until(async () => (await sample()).passes > 0, "Active glow canvas before hiding");
  await css('.window-controls button[title="关闭到托盘"]');
  await visible(false);
  await delay(300);
  const hidden = await sample();
  await delay(2400);
  const playing = await sample();
  const tone = await measureTone(true);
  await show();
  await until(async () => (await sample()).passes > playing.passes, "Glow canvas resumes when shown");
  metrics.tray = { hidden, playing, tone, shown: await sample() };
  await save();
  assertTone(tone);
  assert.equal(playing.paused, false);
  assert.ok(playing.seconds - hidden.seconds >= 1.5, "audio advances in the tray");
  assert.equal(playing.passes, hidden.passes, "a hidden window must not redraw the glow canvas");
  assert.equal(playing.bar, hidden.bar, "hidden playback must not repaint the progress input");
  assert.ok(Math.abs(metrics.tray.shown.bar - metrics.tray.shown.seconds) < 1,
    "showing the window must catch up to the actual audio position");
  await toggle(false);
  assert.equal(playing.underruns, 0);
  metrics.windowRecovery = true;

  // A real four-channel file exercises the original multichannel path.
  await script(() => {
    const create = BaseAudioContext.prototype.createAnalyser;
    BaseAudioContext.prototype.createAnalyser = function (...args) {
      const node = create.apply(this, args);
      window.zoneTestAudioContext = node.context;
      BaseAudioContext.prototype.createAnalyser = create;
      window.zoneTestAnalyser = node;
      return node;
    };
  });
  const measureElement = () => script(() => {
    const analyser = window.zoneTestAnalyser;
    if (!analyser) return null;
    const pcm = new Float32Array(analyser.fftSize);
    analyser.getFloatTimeDomainData(pcm);
    let peak = 0, rises = 0;
    for (let i = 1; i < pcm.length; i++) {
      peak = Math.max(peak, Math.abs(pcm[i]));
      if (pcm[i - 1] <= 0 && pcm[i] > 0) rises++;
    }
    const resolution = analyser.context.sampleRate / pcm.length;
    return { peak, hz: rises * resolution, resolution };
  });
  const seek = value => script(seconds => {
    const bar = document.querySelector(".zune-progress input");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(bar, String(seconds));
    bar.dispatchEvent(new Event("input", { bubbles: true }));
  }, value);
  await seek(1);
  await until(async () => (await status()).position === 1, "Paused native seek");
  await toggle(true);
  await seek(89.5);
  await until(() => script(() => {
    const audio = document.querySelector("audio");
    return !audio.paused && audio.currentSrc.includes("zone-audio") && audio.currentSrc.includes("music-") && audio.currentTime > 0.5;
  }), "Native end hands off to the four-channel WAV");
  assert.equal(await status(), null);
  await until(async () => (await invoke("music_get_library_snapshot")).playback.activeTrackId===fallback.id, "Compatibility selected the four-channel Track ID");
  metrics.compatibility = await measureElement();
  assertTone(metrics.compatibility);
  // The bounded compatibility lease must not break normal pause/resume.
  const elementPlayback = () => script(() => {
    const audio = document.querySelector("audio");
    return { paused: audio.paused, seconds: audio.currentTime, src: audio.currentSrc };
  });
  await css(".zune-play");
  await until(async () => (await elementPlayback()).paused, "Pause compatible music");
  const paused = await elementPlayback();
  const originalToken = paused.src.match(/music-([0-9a-f]{32})/i)?.[1];
  assert.ok(originalToken);
  assert.equal(await invoke("music_media_touch", { token: originalToken }), true);
  await css(".zune-play");
  await until(async () => { const v=await elementPlayback();return !v.paused && v.seconds>paused.seconds+.1 && v.src===paused.src; }, "Resume same compatible token");
  await css(".zune-play");
  await until(async () => (await elementPlayback()).paused, "Pause before leased source expiry");
  const expiredAt = await elementPlayback();
  // Explicit revocation exercises the same actual server rejection as idle
  // expiry without spending five minutes in the resource gate.
  await invoke("music_media_close", { token: originalToken });
  assert.equal(await invoke("music_media_touch", { token: originalToken }), false);
  await css(".zune-play");
  await until(async () => {
    const v=await elementPlayback();
    return !v.paused && v.src!==expiredAt.src && v.src.includes("music-") &&
      v.seconds>=expiredAt.seconds-.2 && v.seconds<expiredAt.seconds+4;
  }, "Expired compatibility lease reacquired at preserved position");
  metrics.compatibilityRenewal = { before: expiredAt, after: await elementPlayback() };
  const renewedToken=metrics.compatibilityRenewal.after.src.match(/music-([0-9a-f]{32})/i)?.[1];
  assert.ok(renewedToken && renewedToken!==originalToken);
  await css('.zune-controls button[title="上一首"]');
  await until(async () => {
    const s = await status();
    return s?.id === second.id && s.playing && s.position > 0.4;
  }, "Music returns to native playback");
  await until(async () => !(await invoke("music_media_touch", { token: renewedToken })), "Switch to native closed compatible media lease");
  metrics.released = await elementState();
  metrics.legacyGraph = await script(() => window.zoneTestAudioContext?.state);
  await save();
  await assertExclusive();
  assert.equal(metrics.legacyGraph, "suspended");

  // The same element must take over for podcasts and release the output on return.
  await clickText('//nav[@aria-label="主要导航"]', "播客");
  await css(`[data-podcast-episode="${episodeId}"] .podcast-play-action`);
  const episode = () => script(id => {
    const audio = document.querySelector("audio");
    return {
      elements: document.querySelectorAll("audio").length,
      local: audio.currentSrc.includes("zone-audio") && audio.currentSrc.endsWith(id + ".wav"),
      playing: !audio.paused && !audio.error, seconds: audio.currentTime, rate: audio.playbackRate,
    };
  }, episodeId);
  await until(async () => {
    const s = await episode();
    return s.playing && s.local && s.seconds > 8.25;
  }, "Offline episode resumes on the one audio element");
  const started = await episode();
  assert.equal(started.elements, 1);
  assert.ok(started.seconds < 13);
  assert.equal(await status(), null);
  await css(".podcast-player .podcast-rate-button");
  await until(async () => (await episode()).rate === 1.25, "Independent podcast speed");
  await css('.window-controls button[title="关闭到托盘"]');
  await visible(false);
  const background = await episode();
  const startTime = performance.now();
  await delay(17_000);
  const endTime = performance.now();
  const advanced = await episode();
  assert.ok(advanced.playing && advanced.local && advanced.rate === 1.25);
  assert.ok(Math.abs(advanced.seconds - background.seconds - 1.25 * (endTime - startTime) / 1000) < 1.5,
    "The low-memory policy must leave podcast playback and speed intact");
  assert.equal(await status(), null);
  await show();
  await clickText('//nav[@aria-label="主要导航"]', "收藏");
  await clickText('//nav[@aria-label="收藏视图"]', "歌曲");
  await until(() => script(() => !!document.querySelector(".collection-track-main")), "Song rows");
  await script(id => {
    const song = document.querySelector(`.collection-track-main[data-collection-focus$=":${id}"]`);
    if (!song) throw Error("First song is missing");
    song.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
  }, first.id);
  await until(async () => {
    const s = await status();
    return s?.playing && s.id === first.id && s.position > 0.5;
  }, "Music reclaims output after the offline episode");
  await assertExclusive();
  const savedPodcast = () => withDb(db => db.prepare("SELECT position_seconds FROM podcast_progress WHERE episode_id=?")
    .get(episodeId).position_seconds);
  await until(() => savedPodcast() >= advanced.seconds - 1, "Podcast progress persisted independently");
  metrics.podcast = { started, background, advanced, saved: savedPodcast(), music: await status() };
  await save();
  await toggle(false);
  await closeNormally();
  assert.equal(hash(await readFile(song)), digest);
  assert.equal(hash(await readFile(next)), digest);
  assert.equal(hash(await readFile(surround)), surroundHash);
  await save();
  return metrics;
}

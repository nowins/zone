import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { hash, writeWave } from "./artifactSupport.mjs";

// Called only after the artifact runner verified a fresh, isolated CI identity.
export async function checkMusicResources({
  root, report, dataDirectory, script, asynchronous, invoke, click, clickText,
  launch, closeNormally, until, screenshot, restoreWindow,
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
  for (let i = 0; i < 427; i++) {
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
  assert.deepEqual(unchanged, { libraryRevision: knownRevision, parsed: 0 });
  const edited = join(folder, "track-23.wav");
  await writeWave(edited, { seconds: 1.25 });
  const changed = await scan({ knownRevision, changedPaths: [edited] });
  assert.equal(changed.parsed, 1);
  assert.equal(changed.libraryRevision, knownRevision + 1);
  assert.equal(changed.tracks.find(track => track.path === edited).duration_seconds, 1);
  const reconciled = await scan();
  assert.equal(reconciled.parsed, 429);
  assert.equal(reconciled.libraryRevision, changed.libraryRevision);
  assert.deepEqual(changed.tracks, reconciled.tracks, "incremental and full results must agree");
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
  const queue = [first.id, second.id, ...result.tracks.map(t => t.id).filter(id => id !== first.id && id !== second.id)];
  await invoke("music_save_playback_state", { playback: {
    activeTrackId: first.id, positionSeconds: 5, queue, playHistory: [first.id],
    volume: 0.04, shuffle: false, repeat: "off", selectedPlaylistId: "favorites",
  }});
  await closeNormally();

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
  await until(() => script(() => {
    const audio = document.querySelector("audio");
    return audio?.paused && Math.abs(audio.currentTime - 5) < 0.1 && audio.duration > 80;
  }), "Paused restoration");
  await delay(900);
  metrics.restore = writes();
  await save();
  assert.deepEqual(metrics.restore, {});
  const toggle = async playing => {
    await css(".zune-play");
    await until(() => script(state => !document.querySelector("audio").paused === state, playing), "Transport changed");
  };
  await toggle(true);
  await until(() => script(() => document.querySelector("audio").currentTime >= 65), "One minute of playback", 80000);
  metrics.checkpoints = writes();
  metrics.clock = await script(() => ({
    audio: document.querySelector("audio").currentTime,
    bar: Number(document.querySelector(".zune-progress input").value),
    resume: Number(document.querySelector(".quick-resume-progress").getAttribute("aria-valuenow")),
  }));
  await save();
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
  await css('.window-controls button[title="最小化"]');
  await visible(false);
  restoreWindow();
  await visible(true);
  await invoke("plugin:window|hide", { label: "main" });
  await visible(false);
  await show();
  await css(".titlebar-settings");
  await clickText('//nav[@aria-label="设置分区"]', "常规");
  await css('.settings-general [role="switch"][aria-checked="false"]');
  await css('.window-controls button[title="关闭到托盘"]');
  await visible(false);
  await show();
  metrics.windowRecovery = true;
  await closeNormally();
  assert.equal(hash(await readFile(song)), digest);
  assert.equal(hash(await readFile(next)), digest);
  await save();
  return metrics;
}

import { occurrenceRows, fixtureEntryId } from "./helpers/queueOccurrenceFixture.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { build } from "esbuild";
import { scheduleBackgroundTask } from "../.tmp/visualizer-tests/utils/backgroundTask.js";

await build({ entryPoints: ["src/App.tsx", "src/components/StartupView.tsx", "src/app/musicPersistence.ts"], outdir: ".tmp/startup-tests",
  bundle: true, packages: "external", format: "esm", platform: "browser", logLevel: "silent",
  define: { "import.meta.env.DEV": "false", __ZONE_BUILD_ID__: '"test"', __ZONE_RELEASE_LINKS__: "{}" },
  plugins: [{ name: "native-host", setup(builder) {
    // Count committed work, including memoized children, inside the real StrictMode tree.
    builder.onLoad({ filter: /[\\/](App|Cover|PlayerBar|QuickplayView|PlaybackProgress)\.tsx$/ }, ({ path }) => {
      const name = path.split(/[\\/]/).at(-1).split(".")[0];
      const code = readFileSync(path, "utf8");
      const start = code.indexOf("function " + name + "(");
      const at = code.indexOf(") {", start) + 3;
      assert.ok(start >= 0 && at >= 3, "missing test probe for " + name);
      const probe = `recordCommit(() => {
        const commits = window.zoneCommits;
        if (commits) commits.${name} = (commits.${name} ?? 0) + 1;
      });`;
      return { loader: "tsx", contents: 'import { useLayoutEffect as recordCommit } from "react";\n'
        + code.slice(0, at) + probe + code.slice(at) };
    });
    builder.onResolve({ filter: /^@tauri-apps\/api\// }, args => ({ path: args.path, namespace: "native-host" }));
    builder.onLoad({ filter: /.*/, namespace: "native-host" }, () => ({ contents: `
      export const invoke = (command, args) => window.zoneInvoke(command, args);
      export const emit = (name, value) => window.zoneInvoke(name, value);
      export const isTauri = () => false;
      export const convertFileSrc = path => "asset://" + path;
      export class Channel {}
      export const listen = async (name, handler) => {
        const subscription = (...args) => handler(...args);
        const unlisten = await window.zoneListen(name, subscription);
        if (!name.startsWith("zone://tray-")) return unlisten;
        const set = window.zoneTray.get(name) ?? new Set();
        window.zoneTray.set(name, set);
        set.add(subscription);
        window.zoneTrayBinds++;
        return () => { set.delete(subscription); unlisten(); };
      };
      export const getCurrentWindow = () => ({
        minimize: async () => window.zoneWindowActions.push("minimize"),
        toggleMaximize: async () => window.zoneWindowActions.push("maximize"),
        hide: async () => window.zoneWindowActions.push("hide"),
        destroy: async () => window.zoneWindowActions.push("destroy"),
        onCloseRequested: async () => () => {},
      });`, loader: "js" }));
  } }],
});
const { default: App } = await import("../.tmp/startup-tests/App.js");
const { StartupShell } = await import("../.tmp/startup-tests/components/StartupView.js");
const { createMusicPersistence } = await import("../.tmp/startup-tests/app/musicPersistence.js");
const h = React.createElement;
function deferred() { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
const track = { id: "startup-track", title: "启动恢复的歌曲", artist: "测试艺术家", album: "测试专辑",
  path: "C:/fixture/song.wav", file_name: "song.wav", extension: "wav", cover_path: null, duration_seconds: 120 };
function snapshot(tracks = [track]) { return { tracks, folders: [], homePins: [], playlists: [], trackActivity: {},
  playback: { activeTrackId: tracks[0]?.id ?? null, queue: tracks.map(item => item.id), queueEntries: occurrenceRows(tracks.map(item=>item.id)), activeQueueEntryId: tracks[0] ? fixtureEntryId(tracks[0].id) : null, shuffleOrder: null, positionSeconds: 42, playHistory: [], volume: 0.6, shuffle: false, repeat: "off" }, hasLibrary: true }; }

function environment(t, overrides = {}) {
  const dom = new JSDOM('<body><div id="root"></div></body>', { url: "http://localhost/", pretendToBeVisual: true });
  for (const key of ["window", "document", "HTMLElement", "HTMLAudioElement", "Element", "Node", "MutationObserver", "Event", "KeyboardEvent", "Image", "localStorage"]) globalThis[key] = dom.window[key];
  globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  globalThis.IntersectionObserver = class { observe() {} disconnect() {} unobserve() {} };
  window.HTMLCanvasElement.prototype.getContext = () => null;
  window.HTMLMediaElement.prototype.load = () => {};
  window.HTMLMediaElement.prototype.pause = () => {};
  window.zoneWindowActions = [];
  window.zoneTray = new Map();
  window.zoneTrayBinds = 0;
  const commands = [];
  const calls = [];
  const mediaLeases=new Set();let mediaSequence=0;
  const eventListeners = new Map(), eventCalls = []; let listenerId = 0;
  window.zoneListen = async (event, handler) => {
    const id = ++listenerId; eventCalls.push(event);eventListeners.set(id, { event, handler });
    return () => eventListeners.delete(id);
  };
  window.zoneInvoke = async (command, args) => {
    commands.push(command);
    calls.push({ command, args });
    if (overrides[command]) return overrides[command](args);
    if (command === "podcast_load_active_episode" || command === "music_get_radio_session") return null;
    if (command === "podcast_get_preferences") return {};
    if (command === "music_list_track_features") return {};
    if (command === "music_get_library_snapshot") return snapshot();
    if (command === "music_media_open") { const token=String(args.trackId)+"-"+(++mediaSequence);mediaLeases.add(token);return token; }
    if (command === "music_media_touch") return mediaLeases.has(args.token);
    if (command === "music_media_close") {mediaLeases.delete(args.token);return;}
    return [];
  };
  const frames = new Map(), idles = new Map(); let clockId = 0;
  window.requestAnimationFrame = fn => { const id = ++clockId; frames.set(id, fn); return id; };
  window.cancelAnimationFrame = id => frames.delete(id);
  globalThis.requestAnimationFrame = window.requestAnimationFrame;
  globalThis.cancelAnimationFrame = window.cancelAnimationFrame;
  window.requestIdleCallback = fn => { const id = ++clockId; idles.set(id, fn); return id; };
  window.cancelIdleCallback = id => idles.delete(id);
  const root = createRoot(document.getElementById("root"));
  t.after(async () => { await act(async () => root.unmount()); dom.window.close(); });
  return { root, commands, calls, frames, idles, eventCalls, eventListeners,
    async emit(event) { await act(async () => {
      for (const listener of [...eventListeners.values()]) if (listener.event === event) listener.handler({ event, payload: null });
    }); },
    async mount(view = h(App)) { await act(async () => root.render(h(React.StrictMode, null, view))); },
    async frame() { const batch = [...frames.values()]; frames.clear(); await act(async () => batch.forEach(fn => fn(0))); },
    async idle() { const batch = [...idles.values()]; idles.clear(); await act(async () => batch.forEach(fn => fn({ timeRemaining: () => 50 }))); },
  };
}

test("startup keeps the empty library and transport hidden until music and podcast recovery complete", async t => {
  const music = deferred(), podcast = deferred();
  const env = environment(t, { music_get_library_snapshot: () => music.promise, podcast_load_active_episode: () => podcast.promise });
  await env.mount();
  const audio = document.querySelector("audio");
  assert.ok(document.querySelector('.startup-view[role="status"]'));
  assert.equal(document.querySelector(".quickplay"), null);
  assert.ok([...document.querySelectorAll(".primary-pivot button")].every(button => button.disabled));
  await act(async () => music.resolve(snapshot()));
  assert.equal(document.querySelector(".quickplay"), null, "music alone must not reveal a stale music session");
  assert.equal(env.commands.includes("music_analyze_features"), false);
  await act(async () => podcast.resolve(null));
  assert.equal(document.querySelector(".startup-view"), null);
  assert.ok(document.querySelector(".quickplay").textContent.includes(track.title));
  assert.equal(document.querySelector("audio"), audio, "the startup hand-off must preserve the unique audio element");
  assert.equal(document.querySelector("main").getAttribute("aria-busy"), "false");
  await env.frame(); await env.frame(); await env.idle();
  assert.equal(env.commands.includes("music_analyze_features"), false, "the native worker already runs on startup");
  assert.equal(env.commands.includes("music_list_track_features"), false, "ordinary playback has no vector consumer");
});

test("only a resumable SmartDJ session loads features and uses them before ranking without autoplay", async t => {
  const a = { ...track, id: "a", title: "A", album: "old", artist: "甲", path: "a.mp3" };
  const b = { ...track, id: "b", title: "B", album: "other", artist: "乙", path: "b.mp3" };
  const env = environment(t, {
    music_get_library_snapshot: () => snapshot([track, a, b]),
    music_get_radio_session: () => ({
      id: "dj", status: "playing", seed: { kind: "track", trackIds: [track.id], id: track.id, label: track.title },
      playedIds: [], bannedIds: [], queuedIds: [track.id], constraints: {},
    }),
    music_list_track_features: () => ({ [track.id]: [1, 0], a: [0, 1], b: [1, 0] }),
  });
  await env.mount();
  await env.frame(); await env.frame(); await env.idle();
  assert.equal(env.commands.filter(c => c === "music_list_track_features").length, 1);
  assert.equal(env.commands.includes("music_analyze_features"), false);
  const update = env.calls.find(c => c.command === "music_upsert_radio_session");
  assert.deepEqual(update.args.session.queuedIds, [track.id, "b", "a"]);
  assert.equal(env.commands.includes("music_session_start"), false);
  assert.ok(document.querySelector("audio").paused);
});

test("no podcast tiles require no feed snapshots on startup", async t => {
  const env = environment(t);
  await env.mount();
  await env.frame(); await env.frame(); await env.idle();
  assert.deepEqual(env.calls.filter(call => call.command === "podcast_list_feeds"), []);
});

test("quickplay requests only pinned previews and ignores a stale missing-feed result after RSS refresh", async t => {
  const old = deferred(), changed = deferred();
  const preview = { id: "preview", title: "未关注节目", subscribed: false, author: "嘉宾", unplayedCount: 3,
    latestEpisodeTitle: "最新单集", newEpisodeCount: 1, feedUrl: "https://example.invalid/preview" };
  let reads = 0;
  const env = environment(t, {
    music_get_library_snapshot: () => ({ ...snapshot(), homePins: [{ kind: "podcastFeed", targetId: preview.id, createdAt: 1 }] }),
    podcast_list_feeds: () => ++reads === 1 ? old.promise : [preview],
    podcast_refresh_feeds: () => changed.promise,
  });
  await env.mount();
  const requests = () => env.calls.filter(call => call.command === "podcast_list_feeds").map(call => call.args);
  assert.deepEqual(requests(), [{ includeUnsubscribed: true, feedIds: [preview.id] }]);
  await act(() => changed.resolve({ inserted: 1, updated: 0 }));
  assert.equal(requests().length, 2);
  assert.ok(document.querySelector(".quickplay").textContent.includes(preview.title));
  await act(() => old.resolve([]));
  assert.ok(document.querySelector(".quickplay").textContent.includes(preview.title));
  assert.ok(!env.commands.includes("music_save_home_pins"));
});

test("a feed read failure never removes a saved podcast tile", async t => {
  const env = environment(t, {
    music_get_library_snapshot: () => ({ ...snapshot(), homePins: [{ kind: "podcastFeed", targetId: "offline", createdAt: 1 }] }),
    podcast_list_feeds: () => { throw Error("offline"); },
  });
  await env.mount();
  await act(() => new Promise(resolve => setTimeout(resolve, 350)));
  assert.equal(env.commands.filter(command => command === "podcast_list_feeds").length, 1);
  assert.ok(!env.commands.includes("music_save_home_pins"));
});

test("unavailable fixed songs read actual durable titles and authors, distinguishing a truly absent record", async t => {
  const current={...track,id:"available-song",title:"当前歌曲"};
  const missing="t-previously-scanned", unknown="t-no-retained-record";
  const pins=[{kind:"track",targetId:missing,createdAt:1},{kind:"track",targetId:unknown,createdAt:2},
    {kind:"track",targetId:current.id,createdAt:3}];
  const env=environment(t,{
    music_get_library_snapshot:()=>({...snapshot([current]),homePins:pins}),
    music_get_pin_track_labels:({trackIds})=>{
      assert.deepEqual(trackIds,[unknown,missing].sort());
      return [{id:missing,title:"真实离线曲名",artist:"真实离线作者"},{id:unknown,title:null,artist:null}];
    },
  });
  await env.mount();
  const requests=env.calls.filter(c=>c.command==="music_get_pin_track_labels");
  assert.deepEqual(requests.map(c=>c.args.trackIds),[[unknown,missing].sort()],"only current unavailable track pin IDs and no available track request");
  const button=id=>document.querySelector('[data-pin-id="track:'+id+'"] .quick-pin-unavailable');
  assert.ok(button(missing).textContent.includes("真实离线曲名"));
  assert.ok(button(missing).textContent.includes("真实离线作者"));
  assert.ok(button(missing).title.includes(missing),"full raw identity remains available for troubleshooting");
  assert.ok(button(unknown).textContent.includes("未知歌曲"));
  assert.ok(button(unknown).title.includes(unknown));
  assert.equal(button(current.id),null);
  assert.ok(!env.calls.some(c=>c.command==="music_media_open"&&[missing,unknown].includes(c.args.trackId)),"missing labels cannot open media");
  await settleSaves();
  assert.equal(env.calls.filter(c=>c.command==="music_get_pin_track_labels").length,1);
  assert.ok(!env.commands.includes("music_save_home_pins"),"read projections must not write stored pin identities");
});

test("cold startup with missing selected media never writes a destructive snapshot and restores it when available", async t => {
  const second = { ...track, id: "second", title: "Second", path: "C:/fixture/second.wav" };
  const record = { ...snapshot([second]), homePins: [{ kind: "track", targetId: track.id, createdAt: 1 }],
    playback: { ...snapshot([track, second]).playback, playHistory: [track.id, second.id] } };
  let available = false;
  const env = environment(t, { music_get_library_snapshot: () => ({ ...record, tracks: available ? [track, second] : [second] }) });
  await env.mount();
  await settleSaves();
  assert.equal(document.querySelector("audio").getAttribute("src"), null, "the missing A is not replaced by B");
  assert.ok(document.querySelector(`[data-pin-id="track:${track.id}"] .quick-pin-unavailable`), "durable pin remains editable while unavailable");
  assert.deepEqual(env.calls.filter(c => ["music_save_home_pins", "music_save_playback_state"].includes(c.command)), []);
  // Simulate a later open of the same SQLite snapshot after the file returns.
  available = true;
  await env.mount(h(App, { key: "reopened" }));
  await settleSaves();
  const audio = document.querySelector("audio");
  Object.defineProperty(audio, "duration", { value: 120, configurable: true });
  await act(async () => audio.dispatchEvent(new window.Event("loadedmetadata")));
  assert.match(audio.getAttribute("src"), /^asset:\/\/music-startup-track-\d+$/);
  assert.ok(env.calls.some(c => c.command === "music_media_open" && c.args.trackId === track.id));
  assert.ok(!env.calls.some(c => c.command === "music_media_open" && c.args.trackId === second.id), "missing selection never opened B");
  assert.equal(audio.currentTime, 42);
  assert.equal(audio.paused, true);
  assert.ok(document.querySelector(`[data-pin-id="track:${track.id}"]`));
  assert.equal(document.querySelector(`[data-pin-id="track:${track.id}"] .quick-pin-unavailable`), null);
  assert.deepEqual(env.calls.filter(c => ["music_save_home_pins", "music_save_playback_state"].includes(c.command)), []);
});

test("disabled but durable music library does not attempt legacy migration", async t => {
  // Native snapshot contract: disabled sources hide all tracks but still own durable data.
  const record = { ...snapshot([]), hasLibrary: true, playback: { ...snapshot().playback, playHistory: [track.id] },
    homePins: [{ id: `track:${track.id}`, kind: "track", targetId: track.id, createdAt: 1 }],
    trackActivity: { [track.id]: { addedAt: 1, playCount: 8, completedCount: 5, skipCount: 2 } } };
  const env = environment(t, { music_get_library_snapshot: () => record });
  const legacy = "{damaged residual legacy";
  localStorage.setItem("zone-player-state-v1", legacy);
  await env.mount(); await settleSaves();
  assert.ok(document.querySelector(".quickplay"), "healthy all-disabled database must open without legacy recovery");
  assert.equal(document.querySelector(".startup-view"), null);
  assert.equal(localStorage.getItem("zone-player-state-v1"), legacy);
  assert.ok(!env.commands.includes("music_import_legacy_player_state"));
  assert.ok(!env.commands.includes("music_save_playback_state"));
});

test("a recovered empty library reveals the real empty state only after recovery", async t => {
  const music = deferred(); const env = environment(t, { music_get_library_snapshot: () => music.promise });
  await env.mount(); assert.equal(document.querySelector(".quickplay"), null);
  await act(async () => music.resolve(snapshot([])));
  assert.ok(document.querySelector(".quickplay"));
  assert.equal(document.querySelector(".startup-view"), null);
});

test("tray subscriptions stay mounted across clock updates and read the latest transport", async t => {
  const tracks = [track, { ...track, id: "second", title: "第二首", path: "C:/fixture/second.wav" },
    { ...track, id: "third", title: "第三首", path: "C:/fixture/third.wav" }];
  const env = environment(t, { music_get_library_snapshot: () => ({ ...snapshot(tracks),
    playback: { ...snapshot(tracks).playback, positionSeconds: 0 } }) });
  window.HTMLMediaElement.prototype.play = async function () { Object.defineProperty(this, "paused", { configurable: true, value: false }); };
  await env.mount();
  const audio = document.querySelector("audio");
  Object.defineProperty(audio, "duration", { configurable: true, value: 120 });
  Object.defineProperty(audio, "readyState", { configurable: true, value: 4 });
  await act(async () => audio.dispatchEvent(new window.Event("loadedmetadata")));
  const trayCalls = () => env.eventCalls.filter(event => event.startsWith("zone://tray-"));
  const before = trayCalls().length;
  for (let time = 1; time <= 10; time++) {
    await act(async () => { audio.currentTime = time;audio.dispatchEvent(new window.Event("timeupdate")); });
  }
  assert.equal(trayCalls().length, before, "progress must not churn native subscriptions");
  await env.emit("zone://tray-next");
  assert.match(document.querySelector(".zune-progress-heading").textContent, /第二首/);
  await env.emit("zone://tray-next");
  assert.match(document.querySelector(".zune-progress-heading").textContent, /第三首/, "the same listener must use the latest queue position");
  assert.equal(trayCalls().length, before);
  assert.equal([...env.eventListeners.values()].filter(value => value.event.startsWith("zone://tray-")).length, 4);
  await act(async () => env.root.unmount());
  assert.equal([...env.eventListeners.values()].filter(value => value.event.startsWith("zone://tray-")).length, 0);
});

test("failed startup offers retry, preserves legacy data and never enables database writes", async t => {
  let fail = true;
  const env = environment(t, { music_get_library_snapshot: () => fail ? Promise.reject(Error("offline")) : Promise.resolve(snapshot()) });
  localStorage.setItem("zone-player-state-v1", "{broken");
  await env.mount();
  assert.ok(document.querySelector('.startup-view[role="alert"]'));
  assert.equal(document.querySelector(".quickplay"), null);
  assert.equal(localStorage.getItem("zone-player-state-v1"), "{broken");
  await act(async () => new Promise(resolve => setTimeout(resolve, 450)));
  assert.equal(env.commands.some(command => command.startsWith("music_save_")), false);
  fail = false;
  await act(async () => document.querySelector(".startup-view button").click());
  assert.ok(document.querySelector(".quickplay"));
  assert.equal(document.querySelector(".startup-view"), null);
});

test("the early shell exposes working native window controls and respects close preferences", async t => {
  const env = environment(t);
  localStorage.setItem("zone-playback-behavior-v1", JSON.stringify({ closeToTray: false }));
  await env.mount(h(StartupShell));
  await act(async () => {
    document.querySelector('[title="最小化"]').click();
    document.querySelector('[title="关闭"]').click();
  });
  assert.deepEqual(window.zoneWindowActions, ["minimize", "destroy"]);
});

test("optional startup work is cancellable at either frame or the idle boundary", async t => {
  const env = environment(t); let ran = 0;
  const first = scheduleBackgroundTask(() => ran++); first();
  await env.frame(); await env.frame(); await env.idle(); assert.equal(ran, 0);
  const second = scheduleBackgroundTask(() => ran++); await env.frame(); second();
  await env.frame(); await env.idle(); assert.equal(ran, 0);
  const third = scheduleBackgroundTask(() => ran++); await env.frame(); await env.frame(); third();
  await env.idle(); assert.equal(ran, 0);
  delete window.requestIdleCallback;
  scheduleBackgroundTask(() => ran++); await env.frame(); await env.frame();
  await new Promise(resolve => setTimeout(resolve, 10)); assert.equal(ran, 1);
});

test("native and document backgrounds are dark before application code loads", () => {
  const config = JSON.parse(readFileSync("src-tauri/tauri.conf.json", "utf8"));
  assert.equal(config.app.windows[0].backgroundColor, "#0b070c");
  assert.match(readFileSync("index.html", "utf8"), /<html[^>]+background: #0b070c/);
  assert.match(readFileSync("src/styles/motion.css", "utf8"), /@media \(prefers-reduced-motion: reduce\)[\s\S]+\.startup-loading/);
});

const legacyKey = "zone-player-state-v1";
function legacyState() { return JSON.stringify({ librarySchemaVersion: 6, tracks: [track],
  folders: [{ path: "C:/fixture", name: "fixture" }], activeTrackId: track.id, queue: [track.id],
  shuffle: false, playlists: [], homePins: [], trackActivity: {} }); }
async function settleSaves() { await act(async () => new Promise(resolve => setTimeout(resolve, 450))); }
async function confirmRecovery() {
  await act(async () => document.querySelector(".library-recovery-notice button").click());
  assert.match(document.querySelector('[role="dialog"]').textContent, /临时修改不会写入数据库/);
  await act(async () => document.querySelector('[role="dialog"] button[type="submit"]').click());
}
const saveCommands = ["music_save_playlists", "music_save_home_pins", "music_save_track_activity", "music_save_playback_state"];

test("one hour of checkpoints only sends the active track and position, even with 100k IDs", async t => {
  const env = environment(t);
  const queue=Array.from({length:100000},(_,i)=>String(i));
  const state = { ...snapshot().playback, queue, queueEntries:occurrenceRows(queue), activeTrackId:"0", activeQueueEntryId:fixtureEntryId("0") };
  const persist = createMusicPersistence(state, [], []);
  await persist.playback({ ...state, queueEntries: [...state.queueEntries] });
  assert.equal(env.calls.length, 0);
  for (let tick = 1; tick <= 720; tick++) await persist.playback({ ...state, positionSeconds: tick * 5 });
  assert.equal(env.calls.length, 720);
  for (const [i, call] of env.calls.entries()) {
    assert.equal(call.command, "music_save_playback_state");
    assert.deepEqual(call.args.playback, { activeTrackId: "0", activeQueueEntryId:fixtureEntryId("0"), positionSeconds: (i + 1) * 5, positionOnly: true });
  }
});

test("native managed cursor does not write from React and compatibility waits for native retirement", async t => {
  const release = deferred();
  const env=environment(t);
  const state={...snapshot().playback,queue:["two","two"],queueEntries:occurrenceRows(["two","two"]),activeTrackId:"two",activeQueueEntryId:fixtureEntryId("two",1)};
  const persist=createMusicPersistence(state,[],[],()=>release.promise);
  const native={...state,nativeManaged:true,activeQueueEntryId:fixtureEntryId("two",2),positionSeconds:17};
  await persist.playback(native);
  assert.equal(env.calls.length,0,"React cannot overwrite a native occurrence bookmark");
  await persist.playback({...native,selectedPlaylistId:"favorites"});
  assert.deepEqual(env.calls[0].args.playback,{selectedPlaylistId:"favorites"});
  await persist.playback({...native,selectedPlaylistId:null});
  assert.deepEqual(env.calls[1].args.playback,{selectedPlaylistId:null});
  let drained=false;
  const compatibility={...native,nativeManaged:false,positionSeconds:18,selectedPlaylistId:"favorites"};
  const pending=persist.playback(compatibility);
  const drain=persist.playback.drain().then(()=>{drained=true;});
  await Promise.resolve();await Promise.resolve();
  assert.equal(env.calls.length,2,"no compatibility save while native final checkpoint remains queued");
  assert.equal(drained,false,"future native acquisition waits on dispatched compatibility persistence");
  release.resolve();await pending;await drain;
  assert.equal(drained,true);assert.equal(env.calls[2].args.playback.activeQueueEntryId,compatibility.activeQueueEntryId);
  assert.deepEqual(env.calls[2].args.playback.queueEntries,compatibility.queueEntries);
});

test("an in-flight edit, failed retry and reversion compare against the last committed version", async t => {
  const wait = deferred();
  let writes = 0;
  const env = environment(t, { music_save_playback_state: () => {
    if (++writes === 1) return wait.promise;
    if (writes === 2) throw Error("database full");
  }});
  const state = snapshot().playback;
  const list = { id: "a", name: "A", trackIds: [] };
  const persist = createMusicPersistence(state, [list, { ...list, id: "b" }], []);
  const edited = { ...state, queue:["two","two"], queueEntries:occurrenceRows(["two","two"]), activeTrackId:"two", activeQueueEntryId:fixtureEntryId("two",2), playHistory:["two"] };
  const first = persist.playback(edited);
  await Promise.resolve();
  const superseded = persist.playback({ ...state, volume: 0.3 });
  const reverted = persist.playback(state);
  assert.equal(env.calls.length, 1);
  wait.resolve(); await first; await superseded;
  await assert.rejects(reverted, /database full/);
  await persist.playback(state);
  assert.equal(writes, 3);
  assert.deepEqual(env.calls[2].args.playback.queueEntries, state.queueEntries);
  assert.deepEqual(env.calls[2].args.playback.playHistory, []);
  await persist.playback({ ...state, playHistory: [track.id] });
  assert.equal("queueEntries" in env.calls.at(-1).args.playback, false);
  await persist.playlists([{ ...list, trackIds: [] }, { ...list, id: "c" }]);
  assert.deepEqual(env.calls.at(-1).args, { playlists: [{ ...list, id: "c" }], removedIds: ["b"] });
  const pins = [{ id: "p", kind: "podcastFeed" }];
  await persist.pins(pins);
  await persist.pins([{ ...pins[0] }]);
  assert.equal(env.commands.filter(c => c === "music_save_home_pins").length, 1);
});

test("tray controls stay attached through real progress events and invoke only the current action", async t => {
  const env = environment(t, {
    music_session_end: ({ session }) => ({
      trackId:session.trackId, activity:{}, outcome:session.outcome, countedPlay:true, countedComplete:false,
    }),
  });
  await env.mount();
  globalThis.requestAnimationFrame = window.requestAnimationFrame;
  globalThis.cancelAnimationFrame = window.cancelAnimationFrame;
  t.after(() => { delete globalThis.requestAnimationFrame; delete globalThis.cancelAnimationFrame; });
  const audio = document.querySelector("audio");
  let plays = 0, paused = true;
  Object.defineProperty(audio, "paused", { get: () => paused });
  Object.defineProperty(audio, "duration", { get: () => 120 });
  audio.play = async () => { plays++; paused = false; };
  audio.pause = () => { paused = true; };
  const fire = () => act(async () => { for (const handler of window.zoneTray.get("zone://tray-toggle")) handler(); });
  assert.deepEqual([...window.zoneTray.values()].map(set => set.size), [1, 1, 1, 1]);
  const initial = window.zoneTrayBinds;
  await act(async () => audio.dispatchEvent(new Event("loadedmetadata")));
  await fire();
  assert.equal(plays, 1);
  await act(() => new Promise(resolve => setTimeout(resolve, 1050)));
  const timelineBefore = env.calls.filter(call => call.command === "update_system_media_timeline").length;
  window.zoneCommits = {};
  for (let i = 0; i < 24; i++) {
    await act(async () => { audio.currentTime = 43 + i / 4; audio.dispatchEvent(new Event("timeupdate")); });
  }
  assert.deepEqual(window.zoneCommits, { PlaybackProgress: 24 });
  const quick = document.querySelector(".quick-resume-progress");
  assert.equal(quick.getAttribute("aria-valuenow"), "48.75");
  assert.equal(document.querySelector('.zune-progress input').value, "48.75");
  const timeline = env.calls.filter(call => call.command === "update_system_media_timeline");
  assert.ok(timeline.length > timelineBefore);
  assert.equal(timeline[timelineBefore].args.positionSeconds, 43);
  await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" })));
  assert.equal(audio.currentTime, 53.75);
  assert.equal(quick.getAttribute("aria-valuenow"), "53.75");
  await fire();
  assert.equal(paused, true);
  assert.equal(plays, 1);
  assert.equal(window.zoneTrayBinds - initial, 0);
  await settleSaves();
  const saved = () => env.calls.filter(call => call.command === "music_save_playback_state");
  const before = saved().length;
  for (const key of ["ArrowLeft", "ArrowLeft", "ArrowRight"]) {
    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key })));
  }
  await settleSaves();
  assert.equal(saved().length, before + 1, "paused seeks are debounced");
  assert.equal(saved().at(-1).args.playback.positionSeconds, 48.75);

  await fire();
  await act(() => new Promise(resolve => setTimeout(resolve, 1050)));
  const setVisible = visible => act(async () => {
    document.documentElement.dataset.zoneWindowVisible = String(visible);
    document.dispatchEvent(new window.Event("zone-window-visibility"));
  });
  await setVisible(false);
  const old = quick.getAttribute("aria-valuenow");
  window.zoneCommits = {};
  for (let i = 0; i < 24; i++) {
    await act(async () => { audio.currentTime = 55 + i / 4; audio.dispatchEvent(new Event("timeupdate")); });
  }
  assert.equal(window.zoneCommits.PlaybackProgress ?? 0, 0, "hidden time updates require no UI commits");
  assert.equal(quick.getAttribute("aria-valuenow"), old);
  assert.equal(env.calls.filter(call => call.command === "update_system_media_timeline").at(-1).args.positionSeconds, 55);
  await setVisible(true);
  assert.equal(window.zoneCommits.PlaybackProgress, 1);
  assert.equal(quick.getAttribute("aria-valuenow"), "60.75");
  assert.equal(document.querySelector(".zune-progress input").value, "60.75");
  const quit = [...window.zoneTray.get("zone://tray-quit")][0];
  await act(async () => { await quit(); await quit(); });
  assert.equal(paused, true);
  assert.deepEqual(env.calls.filter(c => c.command === "music_session_end").map(c => c.args.session.outcome), ["stopped"]);
  const ack = env.commands.indexOf("zone://tray-flushed");
  assert.equal(env.calls[ack].args,true);
  assert.ok(ack > env.commands.indexOf("music_session_end") && ack > env.commands.lastIndexOf("music_save_playback_state"));
});

test("restoration is read-only and a user edit writes only the affected state", async t => {
  const env = environment(t);
  await env.mount(); await settleSaves();
  assert.deepEqual(env.commands.filter(command => saveCommands.includes(command)), []);
  assert.equal(document.querySelector(".library-recovery-notice"), null);
  await act(async () => document.querySelector('[title="随机播放"]').click()); await settleSaves();
  const writes = env.calls.filter(call => saveCommands.includes(call.command));
  assert.deepEqual(writes.map(x => x.command), ["music_save_playback_state"]);
  assert.equal(writes[0].args.playback.shuffle, true);
  assert.equal("queue" in writes[0].args.playback, false);
  assert.equal("playHistory" in writes[0].args.playback, false);
});

test("legacy fallback keeps a persistent warning, pauses music writes and preserves edits on failed retry", async t => {
  const env = environment(t, { music_get_library_snapshot: () => Promise.reject(Error("offline")) });
  const raw = legacyState(); localStorage.setItem(legacyKey, raw);
  await env.mount();
  assert.ok(document.querySelector(".quickplay"));
  await act(async () => document.querySelector('[title="随机播放"]').click());
  await act(async () => new Promise(resolve => setTimeout(resolve, 2500)));
  assert.match(document.querySelector(".library-recovery-notice").textContent, /当前修改未保存/);
  assert.equal(localStorage.getItem(legacyKey), raw);
  assert.equal(env.commands.some(command => saveCommands.includes(command) || ["music_scan_library", "music_session_start", "music_session_end", "music_analyze_features"].includes(command)), false);
  // Cancelling the dialog is a pure UI action.
  const attempts = env.commands.filter(command => command === "music_get_library_snapshot").length;
  await act(async () => document.querySelector(".library-recovery-notice button").click());
  await act(async () => document.querySelector('[role="dialog"] button[type="button"]').click());
  assert.equal(env.commands.filter(command => command === "music_get_library_snapshot").length, attempts);
  await confirmRecovery(); await settleSaves();
  assert.ok(document.querySelector(".quickplay"));
  assert.equal(document.querySelector('[title="随机播放"]').getAttribute("aria-pressed"), "true");
  assert.ok(document.querySelector(".library-recovery-notice"));
  assert.equal(localStorage.getItem(legacyKey), raw);
  assert.equal(env.commands.some(command => saveCommands.includes(command)), false);
});

test("successful degraded recovery reloads database state before restarting persistence", async t => {
  let fail = true;
  const recovery = deferred();
  const dbTrack = { ...track, id: "db-track", title: "数据库中的歌曲" };
  const env = environment(t, { music_get_library_snapshot: () => fail ? Promise.reject(Error("offline")) : recovery.promise });
  const raw = legacyState(); localStorage.setItem(legacyKey, raw);
  await env.mount();
  await act(async () => document.querySelector('[title="随机播放"]').click());
  fail = false; await confirmRecovery();
  assert.equal(document.querySelector(".library-recovery-notice button").disabled, true);
  await settleSaves(); assert.equal(env.commands.some(command => saveCommands.includes(command)), false);
  await act(async () => recovery.resolve(snapshot([dbTrack])));
  await settleSaves();
  assert.equal(document.querySelector(".library-recovery-notice"), null);
  assert.ok(document.querySelector(".quickplay").textContent.includes(dbTrack.title));
  assert.equal(localStorage.getItem(legacyKey), raw, "existing database must not consume or overwrite the legacy source");
  assert.equal(env.commands.includes("music_import_legacy_player_state"), false);
  assert.deepEqual(env.commands.filter(command => saveCommands.includes(command)), []);
  assert.equal(document.querySelector('[title="随机播放"]').getAttribute("aria-pressed"), "false");
  await act(async () => document.querySelector('[title="随机播放"]').click()); await settleSaves();
  const playback = env.calls.filter(call => call.command === "music_save_playback_state").at(-1).args.playback;
  assert.equal(playback.activeTrackId, dbTrack.id);
  assert.equal(playback.shuffle, true);
});

test("degraded recovery migrates only the original legacy source and retains it when migration fails", async t => {
  let offline = true, importFails = true;
  const raw = legacyState();
  const env = environment(t, {
    music_get_library_snapshot: () => offline ? Promise.reject(Error("offline")) : { ...snapshot([]), hasLibrary: false },
    music_import_legacy_player_state: ({ legacy }) => {
      assert.deepEqual(legacy, JSON.parse(raw));
      if (importFails) throw Error("import failed");
      return snapshot();
    },
  });
  localStorage.setItem(legacyKey, raw); await env.mount();
  await act(async () => document.querySelector('[title="随机播放"]').click());
  offline = false; await confirmRecovery(); await settleSaves();
  assert.ok(document.querySelector(".library-recovery-notice"));
  assert.equal(localStorage.getItem(legacyKey), raw);
  assert.equal(env.commands.some(command => saveCommands.includes(command)), false);
  importFails = false; await confirmRecovery(); await settleSaves();
  assert.equal(document.querySelector(".library-recovery-notice"), null);
  assert.equal(localStorage.getItem(legacyKey), null);
  assert.equal(localStorage.getItem(legacyKey + "-backup"), raw);
  assert.deepEqual(env.commands.filter(command => saveCommands.includes(command)), []);
  await act(async () => document.querySelector('[title="随机播放"]').click()); await settleSaves();
  assert.deepEqual(env.commands.filter(command => saveCommands.includes(command)), ["music_save_playback_state"]);
});

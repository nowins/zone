import { useQueueFixture, occurrenceRows, fixtureEntryId } from "./helpers/queueOccurrenceFixture.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { mediaFixture,logicalMedia } from "./helpers/musicMediaFixture.mjs";

await build({ entryPoints: ["src/hooks/usePlaybackControls.ts"], outfile: ".tmp/playback-restore/hook.js", bundle: true,
  packages: "external", format: "esm", platform: "browser", logLevel: "silent", define: { "import.meta.env.DEV": "false" }, plugins: [{ name: "native", setup(builder) {
    builder.onResolve({ filter: /^@tauri-apps\/api\/core$/ }, () => ({ path: "core", namespace: "fixture" }));
    builder.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({ contents: "export class Channel {} export const convertFileSrc = path => path; export const invoke = (...args) => window.__TAURI_INTERNALS__.invoke(...args);", loader: "js" }));
  } }] });
const { usePlaybackControls } = await import("../.tmp/playback-restore/hook.js");
const tracks = ["one", "two"].map(id => ({ id, title: id, artist: "歌手", album: "专辑", path: `${id}.mp3`, duration_seconds: 120 }));

test("restored music stays paused, restores position and explicit actions still play", async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: "https://zone.test" });
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, localStorage: dom.window.localStorage, IS_REACT_ACT_ENVIRONMENT: true });
  const noop = () => {};
  let plays = 0, state, hydrate, history, changeLibrary, durableQueue, durableActive, clearLibrary, seedHistory;
  const starts = [], ends = [], analyses = [], radio = [];
  let loadFeatures = () => ({});
  const media = mediaFixture();
  window.__TAURI_INTERNALS__ = { invoke: async (name, args = {}) => {
    if (name.startsWith("music_media_")) return media(name,args);
    const { session } = args;
    if (name === "music_list_track_features") return loadFeatures();
    if (name === "music_upsert_radio_session") radio.push(session);
    if (name === "music_session_start") starts.push(session);
    if (name === "music_session_end") {
      ends.push(session);
      return {trackId:session.trackId,activity:{addedAt:1,playCount:0,completedCount:0,skipCount:0}};
    }
  } };
  const audio = { currentTime: 0, duration: 120, paused: true, src: "", load: noop, removeAttribute: noop,
    pause() { this.paused = true; }, play() { plays++; this.paused = false; return Promise.resolve(); } };
  const audioRef = { current: audio }, sessionRef = { current: null };
  const engine = { cancelBeatAnalysis: noop, resumeAudioGraph: noop, preAnalyzeBeatGrid: async t => { analyses.push(t.id); }, publishIdleBeatFrame: noop, publishPodcastVisualizerReset: noop,
    visualizerUnavailableRef: {}, realtimeBeatRef: {}, offlineBeatGridRef: {}, beatFrameRef: {} };
  function Fixture() {
    const [activeTrackId, setActiveTrackId] = useState(null), [playHistory, setPlayHistory] = useState([]), [library, setLibrary] = useState([]);
    const {queue,setQueue,queueEntries,setQueueEntries,activeQueueEntryId,setActiveQueueEntryId}=useQueueFixture(activeTrackId,[]);
    history = playHistory; durableQueue = queue; durableActive = activeTrackId; changeLibrary = setLibrary;
    seedHistory = setPlayHistory;
    clearLibrary = () => { state.restoreMusicPosition(null, 0); setLibrary([]); setActiveTrackId(null); setQueue([]); setPlayHistory([]); };
    state = usePlaybackControls({ audioRef, playbackSessionRef: sessionRef, audioEngineRef: { current: engine }, showActionNotice: noop,
      tracks: library, restored: true, setTrackActivity: noop, activeTrackId, setActiveTrackId, queueEntries,setQueueEntries,activeQueueEntryId,setActiveQueueEntryId,playHistory,setPlayHistory,
      podcast: { activePodcastEpisode: null, podcastPlaybackRate: 1, podcastSessionHydrated: true, setPodcastPlaybackStatus: noop,
        cancelPendingQueueConsume: noop, cancelPendingPodcastAutofill: noop, cancelPodcastSessionRestore: noop, clearActivePodcast: noop, flushPodcastProgress: noop,
        persistPodcastProgress: noop, resumePodcastProgressWrites: noop, consumePendingPodcastQueueEpisode: noop, handleEpisodeEnded: noop } });
    hydrate = () => { state.restoreMusicPosition("one", 42); setLibrary(tracks); setQueue(["one", "two"]); setActiveTrackId("one"); };
    return null;
  }
  const root = createRoot(document.getElementById("root"));
  try {
    await act(async () => root.render(React.createElement(React.StrictMode, null, React.createElement(Fixture))));
    await act(async () => hydrate());
    assert.equal(plays, 0); assert.equal(state.progress, 42); assert.equal(state.getMusicPosition(), 42);
    await act(async () => state.handleLoadedMetadata(audio)); assert.equal(audio.currentTime, 42); assert.equal(state.isPlaying, false);
    await act(async () => seedHistory(["one", "two"]));
    await act(async () => changeLibrary([tracks[1]]));
    assert.equal(durableActive, "one", "missing paused track must not be silently replaced");
    assert.deepEqual(durableQueue, ["one", "two"]);
    assert.deepEqual(history, ["one", "two"]);
    assert.deepEqual(state.playbackQueueIds, ["two"]);
    assert.equal(state.canMoveNext, true);
    assert.equal(state.canMovePrevious, true);
    assert.equal(state.activeTrack, null);
    assert.equal(state.getMusicPosition(), 42);
    assert.equal(plays, 0);
    await act(async () => {
      state.togglePlay(); state.handleTimeUpdate(0, 120); state.handleLoadedMetadata(audio); state.seek(0); state.onEnded();
    });
    assert.equal(durableActive, "one");
    assert.equal(state.getMusicPosition(), 42, "stale media events cannot overwrite a missing selected track bookmark");
    assert.equal(plays, 0, "missing selected track cannot play a substitute");
    await act(async () => changeLibrary(tracks));
    await act(async () => state.handleLoadedMetadata(audio));
    assert.equal(durableActive, "one");
    assert.equal(state.getMusicPosition(), 42);
    assert.equal(audio.currentTime, 42);
    assert.equal(plays, 0);
    await act(async () => seedHistory([]));
    assert.deepEqual({starts:starts.length,analyses,history}, {starts:0,analyses:[],history:[]}, "restoring a selection is not listening");
    await act(async () => state.togglePlay()); assert.equal(plays, 1); assert.equal(state.isPlaying, true);
    assert.deepEqual(starts.map(s => [s.trackId,s.startPositionMs]), [["one",42000]]);
    assert.deepEqual(history, ["one"]);
    assert.deepEqual(analyses, ["one"]);
    await act(async () => state.togglePlay()); assert.equal(audio.paused, true);
    await act(async () => state.togglePlay());
    assert.deepEqual([starts.length,analyses.length], [1,1], "resume keeps the same session and analysis");
    await act(async () => state.togglePlay());
    await act(async () => state.playTrack(tracks[1])); assert.equal(plays, 3); assert.equal(state.activeTrack.id, "two"); assert.equal(state.getMusicPosition(), 0);
    await act(async () => state.handleTimeUpdate(25, 120)); assert.equal(state.getMusicPosition(), 25);
    await act(async () => state.playTrack(tracks[1])); assert.equal(plays, 4); assert.equal(state.getMusicPosition(), 0);
    assert.deepEqual(starts.map(s => s.source), ["queue","queue","restart"]);
    assert.deepEqual(ends.map(s => s.sessionId), starts.slice(0,2).map(s => s.sessionId));
    assert.deepEqual(analyses, ["one","two"]);
    let release;
    audio.play = () => new Promise(resolve => { release = resolve; });
    await act(async () => state.playTrack(tracks[0]));
    assert.equal(starts.length, 3);
    audio.play = async () => { throw Error("device unavailable"); };
    await act(async () => state.playTrack(tracks[1]));
    await act(async () => release());
    assert.equal(starts.length, 3, "failed and stale plays do not count");
    assert.deepEqual(history, ["two","one"]);
    const seed = { kind: "track", id: "one", label: "一", tracks: [tracks[0]] };
    let finish;
    loadFeatures = () => new Promise(resolve => { finish = resolve; });
    await act(async () => { void state.startSmartDj(seed); });
    assert.equal(typeof finish, "function", "a requested radio session loads acoustic features");
    await act(async () => state.playTrack(tracks[1]));
    await act(async () => finish({ one: [1, 0] }));
    assert.equal(state.activeTrack.id, "two");
    assert.equal(radio.length, 0, "a late radio response cannot take over a newer play request");
    assert.equal(state.getIsSmartDjActive(), false);
    loadFeatures = () => { throw Error("features unavailable"); };
    await act(async () => { await state.startSmartDj(seed); });
    assert.equal(state.getIsSmartDjActive(), true, "metadata-only recommendations survive feature failures");
    assert.equal(radio.length, 1);
    await act(async () => { state.clearSmartDjSession(); clearLibrary(); });
    assert.deepEqual(durableQueue, []);
    assert.equal(durableActive, null);
    assert.deepEqual(history, []);
    assert.equal(state.getMusicPosition(), 0);
    await act(async () => hydrate());
    await act(async () => changeLibrary([tracks[1]]));
    audio.play = async () => { plays++; audio.paused = false; };
    await act(async () => state.move(1));
    assert.equal(durableActive, "two", "explicit next, unlike a scan, moves to an available track");
    assert.deepEqual(durableQueue, ["one", "two"]);
    assert.equal(state.getMusicPosition(), 0);
  } finally {
    await act(async () => root.unmount()); dom.window.close();
    for (const key of ["window", "document", "localStorage", "IS_REACT_ACT_ENVIRONMENT"]) delete globalThis[key];
  }
});

test("native clock, sessions and exclusive handoff survive slow replies, a podcast and a failed device", async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: "https://zone.test" });
  Object.defineProperty(dom.window.navigator, "platform", { value: "Win32" });
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, localStorage: dom.window.localStorage, IS_REACT_ACT_ENVIRONMENT: true });
  const noop = () => {};
  let controls, selectEpisode, hydrate, live, events, releaseClose, rejectPlay = false, rejectTransfer = false;
  const played = [], starts = [], analyses = [], overlap = [], transfers = [];
  const audio = { currentTime: 0, duration: 120, paused: true, src: "", load: noop, addEventListener: noop, removeEventListener: noop, hasAttribute() { return !!this.src; },
    removeAttribute() { this.src = ""; }, pause() { this.paused = true; },
    async play() { if (live) overlap.push("element"); this.paused = false; played.push(this.src); } };
  const audioRef = { current: audio }, session = { current: null };
  const engine = { cancelBeatAnalysis: noop, resumeAudioGraph: noop, preAnalyzeBeatGrid: async t => { analyses.push(t.id); },
    publishIdleBeatFrame: noop, publishPodcastVisualizerReset: noop, visualizerUnavailableRef: {}, realtimeBeatRef: {}, offlineBeatGridRef: {}, beatFrameRef: {} };
  const finish = async () => act(async () => { await new Promise(resolve => setImmediate(resolve)); });
  const media = mediaFixture();
  window.__TAURI_INTERNALS__ = { invoke: async (name, args = {}) => {
    if (name.startsWith("music_media_")) return media(name,args);
    if (name === "music_session_start") starts.push(args.session.trackId);
    if (name === "music_session_end") return { trackId: args.session.trackId, activity: {} };
    if (name === "music_transport_status") return live;
    if (name === "music_transport_load") {
      if (args.previousKey) {
        if (rejectTransfer) throw Error("transfer interrupted before reaching the host");
        assert.equal(args.previousKey, live?.key);
        transfers.push([live.id, args.trackId]);
        live = null;
      }
      if (live || !audio.paused) overlap.push("native");
      events = args.events;
      live = { key: args.key, id: args.trackId, activeQueueEntryId: args.program?.activeQueueEntryId ?? fixtureEntryId(args.trackId), position: 0, duration: 120, revision: 0, playing: false, volume: args.volume };
      return { ...live };
    }
    if (name !== "music_transport") return;
    if (!live || args.key !== live.key) throw Error("retired source");
    const { kind, value } = args.action;
    if (kind === "close") {
      if (live.id === "one") await new Promise(resolve => { releaseClose = resolve; });
      live = null;
      return null;
    }
    if (kind === "play" && rejectPlay) throw Error("device not available");
    if (kind === "play" || kind === "pause") live.playing = kind === "play";
    if (kind === "seek") live.position = value;
    live.revision++;
    return { ...live };
  } };
  function Fixture() {
    const [activeTrackId, setActiveTrackId] = useState(null);
    const {queue,setQueue,queueEntries,setQueueEntries,activeQueueEntryId,setActiveQueueEntryId}=useQueueFixture(activeTrackId,[]);
    const [library, setLibrary] = useState([]);
    const [playHistory, setPlayHistory] = useState([]), [activePodcastEpisode, setEpisode] = useState(null);
    selectEpisode = setEpisode;
    controls = usePlaybackControls({ audioRef, playbackSessionRef: session, audioEngineRef: { current: engine }, showActionNotice: noop,
      tracks: library, restored: true, setTrackActivity: noop, activeTrackId, setActiveTrackId, queueEntries,setQueueEntries,activeQueueEntryId,setActiveQueueEntryId,playHistory,setPlayHistory,
      podcast: { activePodcastEpisode, podcastPlaybackRate: 1.5, podcastSessionHydrated: true, setPodcastPlaybackStatus: noop,
        cancelPendingQueueConsume: noop, cancelPendingPodcastAutofill: noop, cancelPodcastSessionRestore: noop, clearActivePodcast: () => setEpisode(null), flushPodcastProgress: noop,
        persistPodcastProgress: noop, resumePodcastProgressWrites: noop, consumePendingPodcastQueueEpisode: noop, handleEpisodeEnded: noop } });
    hydrate = () => { controls.restoreMusicPosition("one", 42); setLibrary(tracks); setQueue(["one", "two"]); setActiveTrackId("one"); };
    return null;
  }
  const root = createRoot(document.getElementById("root"));
  try {
    await act(async () => root.render(React.createElement(React.StrictMode, null, React.createElement(Fixture))));
    await act(async () => hydrate());
    assert.equal(live.position, 42);
    assert.equal(controls.isPlaying, false);
    assert.deepEqual(starts, []);
    await act(async () => controls.togglePlay());
    assert.ok(controls.isPlaying && live.playing);
    await act(async () => { controls.handleAudioPause(); controls.handleAudioError(); });
    assert.ok(controls.isPlaying && live.playing, "late events from the old element do not close the new output");
    const old = events, beforeSeek = { ...live };
    await act(async () => { controls.seek(12); controls.seek(17); });
    assert.equal(live.position, 17);
    await act(async () => events.onmessage({ ...beforeSeek, position: 43, event: "position" }));
    assert.equal(controls.progress, 17);
    await act(async () => events.onmessage({ ...beforeSeek, playing: false, event: "error" }));
    assert.ok(controls.isPlaying && live.playing && !audio.src, "an old failure cannot take over a newer timeline");
    await act(async () => events.onmessage({ ...live, position: 18, event: "position" }));
    assert.equal(controls.progress, 18);
    await act(async () => controls.pausePlayback());
    await act(async () => controls.togglePlay());
    assert.deepEqual(starts, ["one"]);
    await act(async () => {
      controls.armPodcastPlay({ episodeId: "p" });
      selectEpisode({ episodeId: "p", playbackLocalPath: "podcast.mp3", durationSeconds: 200 });
    });
    assert.deepEqual(played, [], "wait for native close before HTML play");
    await act(async () => releaseClose());
    assert.deepEqual(played, ["podcast.mp3"]);
    assert.equal(audio.playbackRate, 1.5);
    assert.deepEqual(analyses, ["one"]);
    await act(async () => old.onmessage({ ...beforeSeek, position: 120, event: "ended" }));
    assert.equal(controls.activePlayback.kind, "podcast");
    await act(async () => controls.playTrack(tracks[1]));
    await finish();
    assert.equal(live.id, "two");
    assert.ok(audio.paused && !audio.src && live.playing);
    const beforeSwap = { ...live }, oldChannel = events;
    await act(async () => controls.playTrack(tracks[0]));
    assert.ok(live.playing && live.id === "one");
    await act(async () => controls.playTrack(tracks[1]));
    assert.deepEqual(transfers, [["two", "one"], ["one", "two"]]);
    assert.notEqual(beforeSwap.key, live.key);
    await act(async () => oldChannel.onmessage({ ...beforeSwap, event: "ended" }));
    assert.ok(live.playing && live.id === "two");
    await act(async () => controls.pausePlayback());
    rejectPlay = true;
    await act(async () => controls.togglePlay());
    await finish();
    assert.equal(live, null);
    assert.deepEqual(played.map(logicalMedia), ["podcast.mp3", "music:two"]);
    assert.equal(audio.playbackRate, 1, "actual compatible music resets the preceding 1.5x podcast rate");
    assert.deepEqual(starts, ["one", "two", "one", "two"], "compatibility resume keeps one listening session");
    assert.deepEqual(analyses, ["one", "two", "one", "two"]);
    rejectPlay = false;
    await act(async () => controls.playTrack(tracks[0]));
    assert.equal(live.id, "one");
    releaseClose = undefined;
    rejectTransfer = true;
    await act(async () => controls.playTrack(tracks[1]));
    assert.equal(live.id, "one");
    assert.equal(typeof releaseClose, "function");
    assert.equal(played.length, 2, "an interrupted transfer still owns the old output");
    await act(async () => releaseClose());
    await finish();
    assert.equal(live, null);
    assert.deepEqual(played.map(logicalMedia), ["podcast.mp3", "music:two", "music:two"]);
    assert.deepEqual(overlap, []);
  } finally {
    await act(async () => root.unmount()); dom.window.close();
    for (const key of ["window", "document", "localStorage", "IS_REACT_ACT_ENVIRONMENT"]) delete globalThis[key];
  }
});

test("a managed queue changes source without reloading, double counting or losing the fallback handoff", async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: "https://zone.test" });
  Object.defineProperty(dom.window.navigator, "platform", { value: "Win32" });
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, localStorage: dom.window.localStorage, IS_REACT_ACT_ENVIRONMENT: true });
  const noop = () => {};
  const actions = [], analyses = [], played = [], starts = [];
  let controls, hydrate, live, events, history, finishClose;
  const audio = { paused: true, currentTime: 0, duration: 120, src: "", load: noop,
    hasAttribute() { return !!this.src; }, removeAttribute() { this.src = ""; },
    pause() { this.paused = true; }, async play() { this.paused = false; played.push(this.src); } };
  const session = { current: null };
  const engine = { cancelBeatAnalysis: noop, resumeAudioGraph: noop, preAnalyzeBeatGrid: t => analyses.push(t.id),
    publishIdleBeatFrame: noop, publishPodcastVisualizerReset: noop, visualizerUnavailableRef: {}, realtimeBeatRef: {}, offlineBeatGridRef: {}, beatFrameRef: {} };
  const media = mediaFixture();
  window.__TAURI_INTERNALS__ = { invoke: async (name, args) => {
    if (name.startsWith("music_media_")) return media(name,args);
    if (name === "music_session_start") starts.push(args.session);
    if (name === "music_transport_load") {
      actions.push("load");
      assert.deepEqual(args.program.queueEntries.map(entry=>entry.trackId), ["one", "two"]);
      events = args.events;
      live = { key: args.key, id: "one", activeQueueEntryId: args.program?.activeQueueEntryId ?? fixtureEntryId("one"), revision: 0, position: 0, duration: 120, managed: true, playing: false };
      return { ...live };
    }
    if (name !== "music_transport") return;
    actions.push(args.action.kind);
    if (args.action.kind === "close") {
      await new Promise(resolve => { finishClose = resolve; });
      live = null;
      return null;
    }
    if (args.action.kind === "play") { live.playing = true; live.revision++; }
    return { ...live };
  } };
  function Fixture() {
    const [activeTrackId, setActiveTrackId] = useState(null);
    const {queue,setQueue,queueEntries,setQueueEntries,activeQueueEntryId,setActiveQueueEntryId}=useQueueFixture(activeTrackId,[]);
    const [library, setLibrary] = useState([]);
    const [playHistory, setPlayHistory] = useState([]);
    history = playHistory;
    controls = usePlaybackControls({ audioRef: { current: audio }, playbackSessionRef: session, audioEngineRef: { current: engine }, showActionNotice: noop,
      tracks: library, restored: true, setTrackActivity: noop, activeTrackId, setActiveTrackId, queueEntries,setQueueEntries,activeQueueEntryId,setActiveQueueEntryId,playHistory,setPlayHistory,
      podcast: { activePodcastEpisode: null, podcastSessionHydrated: true, setPodcastPlaybackStatus: noop,
        cancelPendingPodcastAutofill: noop, cancelPodcastSessionRestore: noop, flushPodcastProgress: noop } });
    hydrate = () => { setLibrary(tracks); setQueue(["one", "two"]); setActiveTrackId("one"); };
    return null;
  }
  const root = createRoot(document.getElementById("root"));
  try {
    await act(async () => root.render(React.createElement(React.StrictMode, null, React.createElement(Fixture))));
    await act(async () => hydrate());
    await act(async () => controls.togglePlay());
    assert.deepEqual(history, ["one"]);
    const retired = { ...live };
    await act(async () => controls.move(1));
    live = { ...live, id: "two", activeQueueEntryId: fixtureEntryId("two"), key: "two-key", revision: 1, position: 0.1 };
    await act(async () => events.onmessage({ ...live, event: "track", change: { history: ["two", "one"] } }));
    await act(async () => events.onmessage({ ...retired, event: "ended", playing: false }));
    assert.equal(controls.activeTrack.id, "two");
    assert.equal(controls.isPlaying, true);
    assert.deepEqual(history, ["two", "one"]);
    assert.deepEqual(analyses, ["one", "two"]);
    assert.deepEqual(actions.filter(op=>op!=="configure"), ["load", "play", "next"]);
    await act(async () => events.onmessage({ ...live, event: "transport", sequence: 4, revision: 2,
      playing: false, position: 22, change: { history } }));
    assert.equal(controls.isPlaying, false);
    assert.equal(controls.progress, 22);
    await act(async () => events.onmessage({ ...retired, event: "track", sequence: 3, change: { history: ["one"] } }));
    assert.equal(controls.activeTrack.id, "two", "an older change from another key is ignored");
    live.revision = 3;
    await act(async () => events.onmessage({ ...live, event: "transport", sequence: 5, position: 23, change: { history } }));
    assert.equal(controls.isPlaying, true);
    assert.equal(controls.progress, 23);
    await act(async () => events.onmessage({ ...live, event: "fallback", playing: false, position: 24,
      change: { history, continuing: { sessionId: "native-listen", startPosition: 0, durationHint: 120,
        maxProgress: 24, listenedMs: 18300, source: "queue" } } }));
    assert.deepEqual(played, [], "the element must wait for the native release");
    await act(async () => finishClose());
    assert.deepEqual(played.map(logicalMedia), ["music:two"]);
    assert.equal(session.current.sessionId, "native-listen");
    assert.equal(session.current.listenedMs, 18300);
    assert.deepEqual(starts, [], "the controller already started both listens");
    await act(async () => controls.handleLoadedMetadata(audio));
    assert.equal(audio.currentTime, 24);
  } finally {
    await act(async () => root.unmount()); dom.window.close();
    for (const key of ["window", "document", "localStorage", "IS_REACT_ACT_ENVIRONMENT"]) delete globalThis[key];
  }
});

test("reconnect keeps a shuffled live session, drains in-flight events and rotates the view lease", async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: "https://zone.test" });
  Object.defineProperty(dom.window.navigator, "platform", { value: "Win32" });
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, localStorage: dom.window.localStorage, IS_REACT_ACT_ENVIRONMENT: true });
  const noop = () => {};
  const audio = { paused: true, src: "", load: noop, pause: noop, removeAttribute: noop, hasAttribute: () => false };
  const engine = { cancelBeatAnalysis: noop, resumeAudioGraph: noop, preAnalyzeBeatGrid: noop,
    publishIdleBeatFrame: noop, publishPodcastVisualizerReset: noop, visualizerUnavailableRef: {}, realtimeBeatRef: {}, offlineBeatGridRef: {}, beatFrameRef: {} };
  const events = {}, actions = [], radios = [], programs = [];
  const state = { id: "one", activeQueueEntryId: fixtureEntryId("one"), key: "same-source", playing: true, duration: 140, volume: .4, position: 37, revision: 4,
    managed: true, event: "track", sequence: 20, change: { history: ["one","missing","two"], shuffled: ["two","one","missing"].map(id=>fixtureEntryId(id)), shuffleEnabled:true } };
  const media = mediaFixture();
  window.__TAURI_INTERNALS__ = { invoke: async (name, args) => {
    if (name.startsWith("music_media_")) return media(name,args);
    if (name === "music_upsert_radio_session") radios.push(args.session);
    if (name === "music_transport" && args.action.kind === "configure") programs.push(args.action.value);
    if (name === "music_transport" || name === "music_transport_load") {
      actions.push([args.action?.kind ?? "load", args.lease]);
    }
  } };
  let controls, hydrate, durableQueue, durableHistory;
  function Fixture() {
    const [activeTrackId, setActiveTrackId] = useState(null);
    const {queue,setQueue,queueEntries,setQueueEntries,activeQueueEntryId,setActiveQueueEntryId}=useQueueFixture(activeTrackId,[]);
    const [library, setLibrary] = useState([]), [playHistory, setPlayHistory] = useState([]);
    durableQueue = queue; durableHistory = playHistory;
    controls = usePlaybackControls({ audioRef: { current: audio }, playbackSessionRef: {current: null}, audioEngineRef: { current: engine },
      showActionNotice: noop, tracks: library, restored: true, setTrackActivity: noop, activeTrackId, setActiveTrackId, queueEntries,setQueueEntries,activeQueueEntryId,setActiveQueueEntryId,playHistory,setPlayHistory,
      podcast: { activePodcastEpisode: null, podcastSessionHydrated: true, setPodcastPlaybackStatus: noop, cancelPendingAutofill: noop,
        cancelPendingPodcastAutofill: noop, cancelPodcastSessionRestore: noop, flushPodcastProgress: noop } });
    hydrate = () => {
      setLibrary(tracks);
      controls.restoreNative({ state, events, pending: [
        { ...state, sequence: 19, position: 1, event: "position" },
        { ...state, sequence: 21, position: 37.5, event: "position" },
      ], lease: "new-view", queueEntries: occurrenceRows(["one","missing","two"]), shuffleEnabled:true, adaptivePrevious: true, repeat: "off" }, occurrenceRows(["one", "missing", "two"]));
    };
    return null;
  }
  const root = createRoot(document.getElementById("root"));
  try {
    await act(async () => root.render(React.createElement(React.StrictMode, null, React.createElement(Fixture))));
    await act(async () => hydrate());
    assert.equal(controls.isPlaying, true);
    assert.equal(controls.getMusicPosition(), 37.5);
    assert.equal(controls.volume, .4);
    assert.deepEqual(controls.playbackQueueIds, ["two","one"], "the current song stays second");
    assert.deepEqual(actions, []);
    assert.deepEqual(durableQueue, ["one", "missing", "two"]);
    assert.deepEqual(durableHistory, ["one", "missing", "two"]);
    await act(async () => events.onmessage({ ...state, sequence: 22, playing: false, position: 38, event: "transport" }));
    assert.equal(controls.isPlaying, false);
    await act(async () => controls.move(-1));
    assert.deepEqual(actions, [["previous", "new-view"]]);
    await act(async () => controls.startSmartDj({ kind:"track", id:"one", label:"一", tracks:[tracks[0]] }));
    const sessionId = radios[0].id;
    assert.equal(programs.at(-1).radio, sessionId);
    // The artificial host can advance only to an actual occurrence in its
    // configured program. The original mock invented a future Track ID.
    await act(async () => controls.appendToQueue([tracks[1]],"append_end"));
    await act(async () => controls.move(1));
    assert.equal(actions.at(-1)[0], "next", "the same native cursor advances a recommendation queue");
    const nativeEntry = programs.at(-1).queueEntries.find(entry=>entry.trackId==="two");
    assert.ok(nativeEntry,"radio program contains the next recording occurrence");
    const advanced = { ...state, key:"next", id:"two", activeQueueEntryId: nativeEntry.entryId, position:.2, event:"track" };
    const refill = session => ({ history:["two","one"], refill: {session, departed:"one", skip:true} });
    await act(async () => events.onmessage({ ...advanced, sequence:23, change:refill("expired") }));
    assert.equal(radios.length,1,"a stale provider response must not change the session");
    await act(async () => events.onmessage({ ...advanced, sequence:24, event:"transport", change:refill(sessionId) }));
    assert.equal(radios.length,2);
    assert.deepEqual(radios[1].bannedIds,["one"]);
    assert.equal(radios[1].queuedIds[0],"two");
    assert.equal(controls.activeTrack.id,"two");
    assert.equal(actions.filter(([op])=>op==="load").length,0);
  } finally {
    await act(async () => root.unmount()); dom.window.close();
    for (const key of ["window", "document", "localStorage", "IS_REACT_ACT_ENVIRONMENT"]) delete globalThis[key];
  }
});

test("compatibility music counts media consumed, not seek or wall-clock time", async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: "https://zone.test" });
  Object.assign(globalThis, {window:dom.window, document:dom.window.document, localStorage:dom.window.localStorage, IS_REACT_ACT_ENVIRONMENT:true});
  const noop = () => {};
  const starts = [], ends = [];
  const realNow = Date.now;
  let clock = 100000, controls;
  Date.now = () => clock;
  const media = mediaFixture();
  window.__TAURI_INTERNALS__ = { invoke: async (name, args = {}) => {
    if(name.startsWith("music_media_"))return media(name,args);
    const {session}=args;
    if (name === "music_session_start") starts.push(session);
    if (name === "music_session_end") {
      ends.push(session);
      return { trackId: session.trackId, activity: {addedAt: 1, playCount: 0, completedCount: 0, skipCount: 0} };
    }
  }};
  const audio = {currentTime:0, duration:120, paused:true, seeking:false, readyState:4, src:"",
    load() {this.currentTime=0;if(this.src.startsWith("music-"))controls.handleLoadedMetadata(this);},
    removeAttribute() {this.src="";}, pause() {this.paused = true;}, play() {this.paused = false; return Promise.resolve();}};
  const audioRef = {current:audio}, sessionRef = {current:null};
  const engine = {cancelBeatAnalysis:noop,resumeAudioGraph:noop,preAnalyzeBeatGrid:noop,publishIdleBeatFrame:noop,publishPodcastVisualizerReset:noop,
    visualizerUnavailableRef:{},realtimeBeatRef:{},offlineBeatGridRef:{},beatFrameRef:{}};
  function Fixture() {
    const [activeTrackId,setActiveTrackId] = useState("one"), [playHistory,setPlayHistory] = useState([]);
    const {queue,setQueue,queueEntries,setQueueEntries,activeQueueEntryId,setActiveQueueEntryId}=useQueueFixture(activeTrackId,["one","two"]);
    controls = usePlaybackControls({audioRef,playbackSessionRef:sessionRef,audioEngineRef:{current:engine},showActionNotice:noop,
      tracks,restored:true,setTrackActivity:noop,activeTrackId,setActiveTrackId,queueEntries,setQueueEntries,activeQueueEntryId,setActiveQueueEntryId,playHistory,setPlayHistory,
      podcast:{activePodcastEpisode:null,podcastPlaybackRate:1,podcastSessionHydrated:true,setPodcastPlaybackStatus:noop,cancelPendingQueueConsume:noop,
        cancelPendingPodcastAutofill:noop,cancelPodcastSessionRestore:noop,clearActivePodcast:noop,flushPodcastProgress:noop,
        persistPodcastProgress:noop,resumePodcastProgressWrites:noop,consumePendingPodcastQueueEpisode:noop,handleEpisodeEnded:noop}});
    return null;
  }
  const root = createRoot(document.getElementById("root"));
  const tick = async (position, wall=0) => {
    clock += wall; audio.currentTime = position;
    await act(async () => controls.handleTimeUpdate(position,120));
  };
  try {
    await act(async () => root.render(React.createElement(React.StrictMode,null,React.createElement(Fixture))));
    await act(async () => controls.togglePlay());
    assert.equal(starts.length,1);
    await tick(2,2000);
    // Ten seconds pass in a stalled/buffering media element with no consumed frames.
    await tick(2,10000);
    await act(async () => controls.seek(116));
    await tick(117,1000);
    await act(async () => controls.pausePlayback());
    await tick(117,60000);
    // Native media token expired while the logical track was paused. The
    // next explicit play renews the URI at 117s, not a new listening session.
    const oldSource=audio.src;
    assert.match(oldSource,/^music-one-/);
    media("music_media_close",{token:oldSource.slice(6)});
    await act(async () => controls.togglePlay());
    assert.notEqual(audio.src,oldSource);
    assert.equal(audio.currentTime,117);
    assert.equal(starts.length,1);
    await tick(118,1000);
    await act(async () => controls.seek(10));
    await tick(11,1000);
    await act(async () => controls.playTrack(tracks[1]));
    assert.equal(ends.length,1);
    assert.deepEqual({listened:ends[0].listenedMs, max:ends[0].maxProgressMs, final:ends[0].endPositionMs, reason:ends[0].outcome},
      {listened:5000,max:118000,final:11000,reason:"replaced"});

    // Seeking to the end and a real Ended notification carry raw EOF, not
    // completion credit. The store decides credit from the consumption.
    assert.equal(starts.length,2);
    await act(async () => controls.seek(119));
    await tick(120,1000);
    await act(async () => controls.onEnded());
    await act(async () => controls.onEnded());
    assert.equal(ends.length,2,"duplicate EOF must not open another settlement");
    assert.deepEqual({listened:ends[1].listenedMs,final:ends[1].endPositionMs,reason:ends[1].outcome},
      {listened:1000,final:120000,reason:"completed"});
    await act(async () => controls.playTrack(tracks[0]));
    await tick(3.5,3500);
    await act(async () => controls.seek(116));
    await act(async () => controls.move(1));
    assert.equal(ends.length,3);
    assert.equal(ends[2].outcome,"skipped");
    assert.equal(ends[2].listenedMs,3500);
    await tick(2,2000);
    audio.paused=true;audio.error={code:3};
    await act(async () => controls.handleAudioError());
    await act(async () => controls.handleAudioError());
    assert.equal(ends.length,4);
    assert.equal(ends[3].outcome,"error");
    assert.equal(ends[3].listenedMs,2000);
    await act(async () => controls.togglePlay());
    await tick(4,2000);
    await act(async () => controls.finishWindowPlayback());
    assert.equal(ends.length,5);
    assert.equal(ends[4].outcome,"stopped");
    assert.equal(ends[4].listenedMs,2000);
    assert.equal(new Set(ends.map(s=>s.sessionId)).size,5);
    assert.deepEqual(ends.map(s=>s.sessionId),starts.map(s=>s.sessionId));
  } finally {
    Date.now=realNow;
    await act(async () => root.unmount());dom.window.close();
    for(const key of ["window","document","localStorage","IS_REACT_ACT_ENVIRONMENT"]) delete globalThis[key];
  }
});

test("confirmed compatibility relocation keeps the bookmark and listen, including a delayed superseded lease", async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: "https://zone.test" });
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, localStorage: dom.window.localStorage, IS_REACT_ACT_ENVIRONMENT: true });
  const noop = () => {};
  const starts = [], ends = [], leaseCalls = [];
  let controls, changeLibrary, delayedOpen, delayNext = false;
  const media = mediaFixture();
  window.__TAURI_INTERNALS__ = { invoke: async (name, args = {}) => {
    if (name.startsWith("music_media_")) {
      const reply = media(name, args);
      leaseCalls.push([name, args, reply]);
      if (name === "music_media_open" && delayNext) {
        delayNext = false;
        await new Promise(resolve => { delayedOpen = resolve; });
      }
      return reply;
    }
    if (name === "music_session_start") starts.push(args.session);
    if (name === "music_session_end") {
      ends.push(args.session);
      return {trackId: args.session.trackId, activity: {addedAt:1, playCount:0, completedCount:0, skipCount:0}};
    }
  }};
  const audio = { currentTime:0, duration:120, paused:true, readyState:4, seeking:false, src:"",
    load() { this.currentTime=0; if(this.src.startsWith("music-"))controls.handleLoadedMetadata(this); },
    removeAttribute() { this.src=""; }, pause() { this.paused=true; }, play() {this.paused=false;return Promise.resolve();} };
  const audioRef={current:audio}, playbackSessionRef={current:null};
  const engine={cancelBeatAnalysis:noop,resumeAudioGraph:noop,preAnalyzeBeatGrid:noop,publishIdleBeatFrame:noop,publishPodcastVisualizerReset:noop,
    visualizerUnavailableRef:{},realtimeBeatRef:{},offlineBeatGridRef:{},beatFrameRef:{}};
  function Fixture() {
    const [activeTrackId,setActiveTrackId]=useState("one"), [playHistory,setPlayHistory]=useState([]), [library,setLibrary]=useState(tracks);
    const {queue,setQueue,queueEntries,setQueueEntries,activeQueueEntryId,setActiveQueueEntryId}=useQueueFixture(activeTrackId,["one","two"]);
    changeLibrary=setLibrary;
    controls=usePlaybackControls({audioRef,playbackSessionRef,audioEngineRef:{current:engine},showActionNotice:noop,
      tracks:library,restored:true,setTrackActivity:noop,activeTrackId,setActiveTrackId,queueEntries,setQueueEntries,activeQueueEntryId,setActiveQueueEntryId,playHistory,setPlayHistory,
      podcast:{activePodcastEpisode:null,podcastPlaybackRate:1,podcastSessionHydrated:true,setPodcastPlaybackStatus:noop,cancelPendingQueueConsume:noop,
        cancelPendingPodcastAutofill:noop,cancelPodcastSessionRestore:noop,clearActivePodcast:noop,flushPodcastProgress:noop,
        persistPodcastProgress:noop,resumePodcastProgressWrites:noop,consumePendingPodcastQueueEpisode:noop,handleEpisodeEnded:noop}});
    return null;
  }
  const root=createRoot(document.getElementById("root"));
  const tick=async position=>{audio.currentTime=position;await act(async()=>controls.handleTimeUpdate(position,120));};
  const move=path=>act(async()=>changeLibrary([{...tracks[0],path},tracks[1]]));
  try {
    await act(async()=>root.render(React.createElement(Fixture)));
    await act(async()=>controls.togglePlay());
    await tick(36);
    await act(async()=>controls.pausePlayback());
    const oldToken=audio.src;
    await move("renamed.wav");
    assert.notEqual(audio.src,oldToken);
    assert.equal(controls.getMusicPosition(),36);
    assert.equal(audio.currentTime,36);
    assert.equal(audio.paused,true);
    assert.equal(starts.length,1);
    assert.equal(ends.length,0);
    await act(async()=>controls.togglePlay());
    await tick(40);
    delayNext=true;
    await move("intermediate.wav");
    const late=leaseCalls.findLast(([op])=>op==="music_media_open")[2];
    assert.equal(typeof delayedOpen,"function");
    // A previously queued metadata event cannot consume the pending bookmark.
    await act(async()=>controls.handleLoadedMetadata(audio));
    assert.equal(controls.getMusicPosition(),40);
    await move("final.wav");
    assert.equal(audio.paused,false);
    assert.equal(audio.currentTime,40);
    const finalSource=audio.src;
    await act(async()=>delayedOpen());
    assert.equal(audio.src,finalSource);
    assert.ok(leaseCalls.some(([op, args])=>op==="music_media_close"&&args.token===late));
    await tick(43);
    // A relocation of an already-selected song is not a cold restart at
    // the end of the file. Preserve a real paused position near EOF.
    await act(async()=>controls.seek(119.5));
    await act(async()=>controls.pausePlayback());
    await move("near-end.wav");
    assert.equal(controls.getMusicPosition(),119.5);
    assert.equal(audio.currentTime,119.5);
    await act(async()=>controls.seek(43));
    // An unverified/missing ID cannot autoplay or inherit a replacement.
    await act(async()=>changeLibrary([{...tracks[1],path:"final.wav"}]));
    assert.equal(controls.activeTrack,null);
    assert.equal(controls.getMusicPosition(),43);
    assert.equal(audio.paused,true);
    await act(async()=>controls.playTrack({...tracks[1],path:"final.wav"}));
    assert.equal(controls.getMusicPosition(),0);
    assert.equal(starts.length,2);
    assert.equal(ends.length,1);
    assert.equal(ends[0].trackId,"one");
    assert.equal(ends[0].listenedMs,43000);
    assert.equal(starts[1].trackId,"two");
    assert.equal(starts[1].startPositionMs,0);
  } finally {
    await act(async()=>root.unmount());dom.window.close();
    for(const key of ["window","document","localStorage","IS_REACT_ACT_ENVIRONMENT"])delete globalThis[key];
  }
});

test("playing compatibility relocation tolerates revoked old lease before catalog publication and stale errors, not genuine decoder failure", async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: "https://zone.test" });
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, localStorage: dom.window.localStorage, IS_REACT_ACT_ENVIRONMENT: true });
  const noop=()=>{}; const starts=[],ends=[]; let controls,changeLibrary,allowOpen=true,delayNext=false,releaseOpen,denied=0;
  const media=mediaFixture();
  window.__TAURI_INTERNALS__={invoke:async(name,args={})=>{
    if(name==="music_media_open"&&!allowOpen){denied++;throw Error("Music source changed since the last scan");}
    if(name.startsWith("music_media_")){
      const value=media(name,args);
      if(name==="music_media_open"&&delayNext){delayNext=false;await new Promise(resolve=>{releaseOpen=resolve;});}
      return value;
    }
    if(name==="music_session_start")starts.push(args.session);
    if(name==="music_session_end"){ends.push(args.session);return{trackId:args.session.trackId,activity:{addedAt:1,playCount:0,completedCount:0,skipCount:0}};}
  }};
  const audio={currentTime:0,duration:120,paused:true,readyState:4,seeking:false,src:"",currentSrc:"",error:null,
    load(){this.currentTime=0;this.error=null;this.currentSrc=this.src;if(this.src.startsWith("music-"))controls.handleLoadedMetadata(this);},
    removeAttribute(){this.src="";},pause(){this.paused=true;},play(){this.paused=false;return Promise.resolve();}};
  const audioRef={current:audio},playbackSessionRef={current:null};
  const engine={cancelBeatAnalysis:noop,resumeAudioGraph:noop,preAnalyzeBeatGrid:noop,publishIdleBeatFrame:noop,publishPodcastVisualizerReset:noop,
    visualizerUnavailableRef:{},realtimeBeatRef:{},offlineBeatGridRef:{},beatFrameRef:{}};
  function Fixture(){
    const [activeTrackId,setActiveTrackId]=useState("one"),[playHistory,setPlayHistory]=useState([]),[library,setLibrary]=useState(tracks);
    const {queueEntries,setQueueEntries,activeQueueEntryId,setActiveQueueEntryId}=useQueueFixture(activeTrackId,["one","one","two"]);
    changeLibrary=setLibrary;
    controls=usePlaybackControls({audioRef,playbackSessionRef,audioEngineRef:{current:engine},showActionNotice:noop,
      tracks:library,restored:true,setTrackActivity:noop,activeTrackId,setActiveTrackId,queueEntries,setQueueEntries,activeQueueEntryId,setActiveQueueEntryId,playHistory,setPlayHistory,
      podcast:{activePodcastEpisode:null,podcastPlaybackRate:1,podcastSessionHydrated:true,setPodcastPlaybackStatus:noop,cancelPendingQueueConsume:noop,
        cancelPendingPodcastAutofill:noop,cancelPodcastSessionRestore:noop,clearActivePodcast:noop,flushPodcastProgress:noop,
        persistPodcastProgress:noop,resumePodcastProgressWrites:noop,consumePendingPodcastQueueEpisode:noop,handleEpisodeEnded:noop}});
    return null;
  }
  const root=createRoot(document.getElementById("root"));
  const tick=async(position)=>{audio.currentTime=position;await act(async()=>controls.handleTimeUpdate(position,120));};
  const move=path=>act(async()=>changeLibrary([{...tracks[0],path},tracks[1]]));
  const fireError=async()=>{audio.error={code:3};await act(async()=>controls.handleAudioError());};
  try{
    await act(async()=>root.render(React.createElement(Fixture)));
    await act(async()=>controls.playQueueTrack(controls.playbackQueueEntries[0]));await tick(8.194);
    const first=starts[0].sessionId,old=audio.src;
    // Actual A event ordering: physically moved file makes the old lease
    // unusable before the authoritative scan publishes its new path.
    media("music_media_close",{token:old.slice(6)});allowOpen=false;audio.paused=true;
    await fireError();await act(async()=>new Promise(resolve=>setTimeout(resolve,20)));
    assert.ok(denied>0,"old authoritative source was not yet usable");
    assert.equal(ends.length,0,"revocation awaiting verified same-ID scan is not an ended Listen");
    allowOpen=true;await move("verified-moved.wav");
    assert.notEqual(audio.src,old);assert.equal(audio.paused,false);assert.equal(audio.currentTime,8.194);
    assert.equal(starts.length,1);assert.equal(playbackSessionRef.current.sessionId,first);
    await tick(9.5);
    // Queued error from the retired element while a later verified relocation
    // has no bound new lease yet must not report failure against that source.
    const retiring=audio.src;delayNext=true;await move("verified-return.wav");
    assert.equal(typeof releaseOpen,"function");audio.currentSrc=retiring;await fireError();
    assert.equal(ends.length,0);await act(async()=>releaseOpen());
    assert.equal(audio.paused,false);assert.equal(audio.currentTime,9.5);assert.equal(starts.length,1);
    await tick(11.5);
    // A genuine error on the current still-authorized decoder is terminal,
    // not a reason to loop or transfer its consumption to a different track.
    await fireError();await fireError();
    assert.equal(ends.length,1);assert.equal(ends[0].sessionId,first);assert.equal(ends[0].outcome,"error");
    assert.equal(ends[0].listenedMs,11500);assert.equal(starts.length,1);
    // Start another listen, then revoke its lease; a new occurrence of the
    // same recording during the in-flight retry is a different selection.
    await act(async()=>controls.playQueueTrack(controls.playbackQueueEntries[0]));assert.equal(starts.length,2);
    await tick(3);const second=starts[1].sessionId;
    media("music_media_close",{token:audio.src.slice(6)});allowOpen=false;audio.paused=true;
    await fireError();await act(async()=>new Promise(resolve=>setTimeout(resolve,20)));
    assert.equal(ends.length,1);
    allowOpen=true;await act(async()=>controls.playQueueTrack(controls.playbackQueueEntries[1]));
    assert.equal(ends[1].sessionId,second);assert.equal(ends[1].outcome,"replaced");
    assert.equal(starts.length,3);assert.equal(starts[2].trackId,"one");assert.equal(starts[2].startPositionMs,0);
    const current=starts[2].sessionId,thirdUrl=audio.src;
    await act(async()=>new Promise(resolve=>setTimeout(resolve,220)));
    assert.equal(audio.src,thirdUrl);assert.equal(playbackSessionRef.current.sessionId,current);

    // A user's pause wins over retry. It must not be converted to a failed
    // Listen or start another media source when the timer wakes.
    await tick(3);media("music_media_close",{token:audio.src.slice(6)});allowOpen=false;audio.paused=true;
    await fireError();await act(async()=>new Promise(resolve=>setTimeout(resolve,20)));
    await act(async()=>controls.pausePlayback());const deniedBeforePause=denied;
    await act(async()=>new Promise(resolve=>setTimeout(resolve,230)));
    assert.equal(denied,deniedBeforePause);assert.equal(ends.length,2);assert.equal(audio.paused,true);
    allowOpen=true;await act(async()=>controls.togglePlay());assert.equal(starts.length,3);assert.equal(audio.currentTime,3);

    // An authorization failure that lasts beyond the bounded retry budget
    // settles the original current Listen once, rather than hiding a real
    // unavailable source or looping forever.
    await tick(4);media("music_media_close",{token:audio.src.slice(6)});allowOpen=false;audio.paused=true;
    const deniedBeforeFailure=denied;await fireError();
    await act(async()=>new Promise(resolve=>setTimeout(resolve,2200)));
    assert.equal(ends.length,3);assert.equal(ends[2].sessionId,current);assert.equal(ends[2].outcome,"error");
    assert.equal(denied-deniedBeforeFailure,10);assert.equal(starts.length,3);
    await fireError();assert.equal(ends.length,3);assert.equal(denied-deniedBeforeFailure,10);
    allowOpen=true;await act(async()=>controls.playTrack(tracks[1]));assert.equal(starts.length,4);assert.equal(starts[3].trackId,"two");
  }finally{
    await act(async()=>root.unmount());dom.window.close();
    for(const key of ["window","document","localStorage","IS_REACT_ACT_ENVIRONMENT"])delete globalThis[key];
  }
});

test("confirmed native relocation retains the checked open source and controller listen, not an extra load", async () => {
  const dom=new JSDOM('<div id="root"></div>', {url:"https://zone.test"});
  Object.defineProperty(dom.window.navigator,"platform",{value:"Win32"});
  Object.assign(globalThis,{window:dom.window,document:dom.window.document,localStorage:dom.window.localStorage,IS_REACT_ACT_ENVIRONMENT:true});
  const noop=()=>{}, actions=[], listenCalls=[];
  let controls, changeLibrary, live, events;
  const audio={currentTime:0,duration:120,paused:true,src:"",load:noop,hasAttribute(){return !!this.src;},removeAttribute(){this.src="";},
    pause(){this.paused=true;},async play(){this.paused=false;}};
  window.__TAURI_INTERNALS__={invoke:async(name,args={})=>{
    if(name.startsWith("music_session_"))listenCalls.push([name,args]);
    if(name==="music_transport_status")return live;
    if(name==="music_transport_load"){
      if(args.previousKey)live=null;
      actions.push(["load",args.trackId]);events=args.events;
      live={key:args.key,id:args.trackId,position:0,duration:120,revision:0,playing:false,managed:true,volume:args.volume};
      return {...live};
    }
    if(name!=="music_transport")return;
    assert.equal(args.key,live?.key);
    actions.push([args.action.kind,live.id]);
    if(args.action.kind==="close"){live=null;return null;}
    if(args.action.kind==="play"||args.action.kind==="pause")live.playing=args.action.kind==="play";
    if(args.action.kind==="seek")live.position=args.action.value;
    live.revision++;
    return {...live};
  }};
  const audioRef={current:audio}, playbackSessionRef={current:null};
  const engine={cancelBeatAnalysis:noop,resumeAudioGraph:noop,preAnalyzeBeatGrid:noop,publishIdleBeatFrame:noop,publishPodcastVisualizerReset:noop,
    visualizerUnavailableRef:{},realtimeBeatRef:{},offlineBeatGridRef:{},beatFrameRef:{}};
  function Fixture(){
    const [activeTrackId,setActiveTrackId]=useState("one"),[playHistory,setPlayHistory]=useState([]),[library,setLibrary]=useState(tracks);
    const {queue,setQueue,queueEntries,setQueueEntries,activeQueueEntryId,setActiveQueueEntryId}=useQueueFixture(activeTrackId,["one","two"]);
    changeLibrary=setLibrary;
    controls=usePlaybackControls({audioRef,playbackSessionRef,audioEngineRef:{current:engine},showActionNotice:noop,
      tracks:library,restored:true,setTrackActivity:noop,activeTrackId,setActiveTrackId,queueEntries,setQueueEntries,activeQueueEntryId,setActiveQueueEntryId,playHistory,setPlayHistory,
      podcast:{activePodcastEpisode:null,podcastPlaybackRate:1,podcastSessionHydrated:true,setPodcastPlaybackStatus:noop,cancelPendingQueueConsume:noop,
        cancelPendingPodcastAutofill:noop,cancelPodcastSessionRestore:noop,clearActivePodcast:noop,flushPodcastProgress:noop,
        persistPodcastProgress:noop,resumePodcastProgressWrites:noop,consumePendingPodcastQueueEpisode:noop,handleEpisodeEnded:noop}});
    return null;
  }
  const root=createRoot(document.getElementById("root"));
  const move=path=>act(async()=>changeLibrary([{...tracks[0],path},tracks[1]]));
  try {
    await act(async()=>root.render(React.createElement(Fixture)));
    await act(async()=>controls.togglePlay());
    live.position=36;live.revision++;
    await act(async()=>events.onmessage({...live,event:"position"}));
    await act(async()=>controls.pausePlayback());
    const key=live.key;
    await move("renamed.wav");
    assert.equal(live.key,key);
    assert.equal(live.position,36);
    assert.equal(controls.getMusicPosition(),36);
    assert.equal(live.playing,false);
    await act(async()=>controls.togglePlay());
    live.position=40;live.revision++;
    await act(async()=>events.onmessage({...live,event:"position"}));
    await move("renamed-again.wav");
    assert.equal(live.key,key);
    assert.equal(controls.getMusicPosition(),40);
    assert.equal(live.playing,true);
    assert.deepEqual(actions.filter(([op])=>op==="load"||op==="close"),[["load","one"]]);
    assert.deepEqual(listenCalls,[],"native controller still owns this one listen");
    await act(async()=>changeLibrary([{...tracks[1],path:"renamed-again.wav"}]));
    assert.equal(controls.activeTrack,null);
    assert.equal(live,null,"unavailable ID must close native object");
    assert.equal(controls.getMusicPosition(),40);
    await act(async()=>controls.playTrack({...tracks[1],path:"renamed-again.wav"}));
    assert.equal(live.id,"two");
    assert.equal(live.position,0,"different logical recording never inherits the bookmark");
  } finally {
    await act(async()=>root.unmount());dom.window.close();
    for(const key of ["window","document","localStorage","IS_REACT_ACT_ENVIRONMENT"])delete globalThis[key];
  }
});

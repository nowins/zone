import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act, useState } from "react";
import { createRoot } from "react-dom/client";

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
  let plays = 0, state, hydrate, history;
  const starts = [], ends = [], analyses = [], radio = [];
  let loadFeatures = () => ({});
  window.__TAURI_INTERNALS__ = { invoke: async (name, {session} = {}) => {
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
    const [activeTrackId, setActiveTrackId] = useState(null), [queue, setQueue] = useState([]), [playHistory, setPlayHistory] = useState([]), [library, setLibrary] = useState([]);
    history = playHistory;
    state = usePlaybackControls({ audioRef, playbackSessionRef: sessionRef, audioEngineRef: { current: engine }, showActionNotice: noop,
      tracks: library, restored: true, setTrackActivity: noop, activeTrackId, setActiveTrackId, queue, setQueue, playHistory, setPlayHistory,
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
  } finally {
    await act(async () => root.unmount()); dom.window.close();
    for (const key of ["window", "document", "localStorage", "IS_REACT_ACT_ENVIRONMENT"]) delete globalThis[key];
  }
});

import { useQueueFixture, occurrenceRows, fixtureEntryId } from "./helpers/queueOccurrenceFixture.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { mediaFixture } from "./helpers/musicMediaFixture.mjs";

await build({ entryPoints: ["src/hooks/usePlaybackControls.ts"], outfile: ".tmp/queue-intent/hook.js",
  bundle: true, packages: "external", format: "esm", platform: "browser", logLevel: "silent",
  define: { "import.meta.env.DEV": "false" }, plugins: [{ name: "native", setup(builder) {
    builder.onResolve({ filter: /^@tauri-apps\/api\/core$/ }, () => ({ path: "core", namespace: "fixture" }));
    builder.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({ contents: "export class Channel {} export const convertFileSrc = path => path; export const invoke = (...args) => window.__TAURI_INTERNALS__.invoke(...args);", loader: "js" }));
  } }] });
const { usePlaybackControls } = await import("../.tmp/queue-intent/hook.js");

test("the explicit queue-tail menu action passes its mode instead of the setting", async () => {
  const app = await readFile("src/App.tsx", "utf8");
  const menu = await readFile("src/components/ContextMenu.tsx", "utf8");
  assert.match(menu, /添加到队列末尾/);
  // The old real release UI observation was ABFCDE rather than ABCDEF.
  // Keep this adapter guard in addition to the real hook calls below.
  assert.ok(/onAddToQueue=\{\(\) => appendToQueue\(contextMenu\.payload\.tracks,\s*"append_end"\)\}/.test(app), "explicit menu must pass append_end");
  assert.match(app, /backLabel=\{nowPlayingBackLabel\}\s+onPlay=\{playQueueTrack\}/);
  assert.match(app, /payload\.playlistId === "now"/);
  assert.match(app, /item\.entryId === payload\.queueEntryId/);
  const compact = await readFile("src/views/CompactPlayerView.tsx", "utf8");
  const playlists = await readFile("src/views/PlaylistBrowser.tsx", "utf8");
  assert.match(compact, /trackRows\(queueTracks, queueTracks, queueEntries\)/);
  assert.match(playlists, /nowEntryByTrack\.get\(track\)/);
});

test("real React hook preserves explicit queue intent across insertion, shuffle, loop and selection", async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: "https://zone.test" });
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, localStorage: dom.window.localStorage, IS_REACT_ACT_ENVIRONMENT: true });
  const noop = () => {};
  let state, hydrate, durableQueue, activeId, setLibrary;
  const notices = [];
  const report = [];
  const errors = [];
  const check = (label, actual, expected) => {
    report.push({ label, actual, expected });
    try { assert.deepEqual(actual, expected, label); } catch (error) { errors.push(error.message); }
  };
  const catalog = [..."ABCDEFGHI"].map(id => ({ id, title:id, artist:"Artist", album:"Album", path:id+".wav", duration_seconds:120 }));
  const track = id => catalog.find(t => t.id === id);
  const media=mediaFixture();
  window.__TAURI_INTERNALS__ = { invoke: async (name,args={}) => {
    if(name.startsWith("music_media_"))return media(name,args);
    const {session}=args;
    if (name === "music_list_track_features") return {};
    if (name === "music_session_end") return { trackId:session?.trackId, activity:{addedAt:1,playCount:0,completedCount:0,skipCount:0} };
  } };
  const audio = {currentTime:0,duration:120,paused:true,src:"",load:noop,removeAttribute:noop,
    pause(){this.paused=true;},play(){this.paused=false;return Promise.resolve();}};
  const audioRef={current:audio}, sessionRef={current:null};
  const engine={cancelBeatAnalysis:noop,resumeAudioGraph:noop,preAnalyzeBeatGrid:async()=>{},publishIdleBeatFrame:noop,
    publishPodcastVisualizerReset:noop,visualizerUnavailableRef:{},realtimeBeatRef:{},offlineBeatGridRef:{},beatFrameRef:{}};
  const engineRef={current:engine};
  const podcast={activePodcastEpisode:null,podcastPlaybackRate:1,podcastSessionHydrated:true,setPodcastPlaybackStatus:noop,
    cancelPendingQueueConsume:noop,cancelPendingPodcastAutofill:noop,cancelPodcastSessionRestore:noop,clearActivePodcast:noop,
    flushPodcastProgress:noop,persistPodcastProgress:noop,resumePodcastProgressWrites:noop,consumePendingPodcastQueueEpisode:noop,handleEpisodeEnded:noop};
  const showActionNotice = note => notices.push(note);
  function Fixture(){
    const [active,setActive]=useState(null),[playHistory,setPlayHistory]=useState([]),[library,changeLibrary]=useState([]);
    const {queue,setQueue,queueEntries,setQueueEntries,activeQueueEntryId,setActiveQueueEntryId}=useQueueFixture(active,[]);
    durableQueue=queue;activeId=active;setLibrary=changeLibrary;
    state=usePlaybackControls({audioRef,playbackSessionRef:sessionRef,audioEngineRef:engineRef,showActionNotice,
      tracks:library,restored:true,setTrackActivity:noop,activeTrackId:active,setActiveTrackId:setActive,
      queueEntries,setQueueEntries,activeQueueEntryId,setActiveQueueEntryId,playHistory,setPlayHistory,podcast});
    hydrate=(order="ABCDE",id="B")=>{changeLibrary(catalog);setQueue([...order]);setActive(id);state.restoreMusicPosition(id,0);};
    return null;
  }
  const root=createRoot(document.getElementById("root"));
  const original=Math.random;
  const current = () => state.playbackQueueIds.join("");
  const queue = () => durableQueue.join("");
  const notice = () => notices.at(-1) ?? "";
  const after = (order, anchor, incoming) => {
    const ids=order.filter(id=>!incoming.includes(id));
    ids.splice(ids.indexOf(anchor)+1,0,...incoming);
    return ids.join("");
  };
  // The original queue-click route called playTrack(track, visibleQueue).
  // Fall back to that exact call for baseline, then use the dedicated action
  // on the corrected hook. The adapter tests check the corrected wiring.
  const playCurrentQueue = item => typeof state.playQueueTrack === "function"
    ? state.playQueueTrack(state.playbackQueueEntries.find(entry=>entry.trackId===item.id)) : state.playTrack(item,state.playbackQueueIds.map(track));
  try{
    await act(async()=>root.render(React.createElement(React.StrictMode,null,React.createElement(Fixture))));
    await act(async()=>{hydrate();state.updatePlaybackBehavior({queueInsertMode:"play_next"});});
    await act(async()=>state.appendToQueue([track("A"),track("F"),track("F")],"append_end"));
    check("explicit tail despite next preference",queue(),"ABCDEF");
    check("partial duplicate append reports just the added song",notice().includes("1 首"),true);
    await act(async()=>state.appendToQueue([track("G")]));
    check("generic addition respects next preference",queue(),"ABGCDEF");
    const snapshot=queue();
    await act(async()=>state.appendToQueue([track("A")],"append_end"));
    check("duplicate append leaves queue unchanged",queue(),snapshot);
    check("duplicate append does not claim success",/已添加|已将/.test(notice()),false);
    await act(async()=>state.playNext([track("B")]));
    check("current track cannot be moved next to itself",queue(),snapshot);
    check("current track no-change notice",/已添加|已将/.test(notice()),false);
    await act(async()=>hydrate("ABAC","A"));
    await act(async()=>state.appendToQueue([track("D"),track("D")],"append_end"));
    check("existing repeated positions are not erased by new deduplicated append",queue(),"ABACD");
    await act(async()=>hydrate());
    await act(async()=>{
      state.appendToQueue([track("F")],"append_end");
      state.appendToQueue([track("G")],"append_end");
    });
    check("two batched additions retain both explicit intents",queue(),"ABCDEFG");
    for(const sample of [0,0.25,0.5,0.75,0.9999]){
      Math.random=()=>sample;
      await act(async()=>{state.setShuffle(false);hydrate();});
      await act(async()=>state.setShuffle(true));
      const before=[...state.playbackQueueIds];
      await act(async()=>state.playNext([track("G")]));
      const nextG=after(before,"B",["G"]);
      check("shuffle next G / "+sample,current(),nextG);
      check("base next G / "+sample,queue(),"ABGCDE");
      await act(async()=>state.playNext([track("G")]));
      check("already-next G is unchanged / "+sample,current(),nextG);
      check("already-next G notice not successful / "+sample,/已添加|已将|已调整/.test(notice()),false);
      await act(async()=>state.move(1));
      check("actual next cursor G / "+sample,activeId,"G");
      const beforeH=[...state.playbackQueueIds];
      await act(async()=>state.playNext([track("H"),track("H"),track("I")]));
      const nextHI=after(beforeH,"G",["H","I"]);
      check("multi-selection next HI / "+sample,current(),nextHI);
      check("base next HI / "+sample,queue(),"ABGHICDE");
      await act(async()=>state.move(1));
      check("actual next cursor H / "+sample,activeId,"H");
      await act(async()=>state.move(1));
      check("actual next cursor I / "+sample,activeId,"I");
      // The queue must retain all prior relative order when explicitly appending.
      const beforeTail=current();
      await act(async()=>state.appendToQueue([track("F")],"append_end"));
      check("shuffle explicit tail F / "+sample,current(),beforeTail+"F");
      const preClick=current(),baseBeforeClick=queue(), selected=state.playbackQueueIds.at(-2);
      await act(async()=>playCurrentQueue(track(selected)));
      check("queue click keeps actual order / "+sample,current(),preClick);
      check("queue click keeps base order / "+sample,queue(),baseBeforeClick);
      check("queue click moves cursor / "+sample,activeId,selected);
      await act(async()=>state.setShuffle(false));
      check("unshuffle restores base / "+sample,current(),baseBeforeClick);
    }
    // Last item in repeat-all can still receive a user-directed next.
    await act(async()=>{state.setShuffle(false);hydrate("ABC","C");state.setRepeat("all");});
    await act(async()=>state.playNext([track("H")]));
    check("repeat-all next after tail",current(),"ABCH");
    await act(async()=>state.move(1));
    check("repeat-all actually moves to explicit next",activeId,"H");
    await act(async()=>{hydrate("ABC","B");setLibrary(catalog.filter(t=>t.id!=="B"));});
    await act(async()=>state.playNext([track("I")]));
    check("unavailable selected track keeps durable record",queue().includes("B"),true);
    await act(async()=>state.move(1));
    check("next intent with unavailable cursor",activeId,"I");
  } finally{
    Math.random=original;
    await act(async()=>root.unmount());dom.window.close();
    for(const key of ["window","document","localStorage","IS_REACT_ACT_ENVIRONMENT"]) delete globalThis[key];
  }
  console.log(JSON.stringify(report));
  assert.deepEqual(errors,[]);
});

import { useQueueFixture, occurrenceRows, fixtureEntryId } from "./helpers/queueOccurrenceFixture.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { mediaFixture } from "./helpers/musicMediaFixture.mjs";
import { setTimeout as delay } from "node:timers/promises";

await build({ entryPoints: ["src/hooks/usePlaybackControls.ts"], outfile: ".tmp/smartdj-context/hook.js",
  bundle: true, packages: "external", format: "esm", platform: "browser", logLevel: "silent",
  define: { "import.meta.env.DEV": "false" }, plugins: [{ name: "native", setup(builder) {
    builder.onResolve({ filter: /^@tauri-apps\/api\/core$/ }, () => ({ path: "core", namespace: "fixture" }));
    builder.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({ contents: "export class Channel {} export const convertFileSrc = path => path; export const invoke = (...args) => window.__TAURI_INTERNALS__.invoke(...args);", loader: "js" }));
  } }] });
const { usePlaybackControls } = await import("../.tmp/smartdj-context/hook.js");

test("ordinary source selection stops SmartDJ while a queue cursor selection keeps the active radio", async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: "https://zone.test", pretendToBeVisual: true });
  Object.assign(globalThis,{window:dom.window,document:dom.window.document,localStorage:dom.window.localStorage,IS_REACT_ACT_ENVIRONMENT:true});
  const noop=()=>{};
  const tracks=[..."ABCDEFGHI"].map(id=>({id,title:id,artist:"Artist "+id,album:"Album "+id,
    genres:["rock"],path:id+".wav",duration_seconds:120}));
  const track=id=>tracks.find(t=>t.id===id);
  let state,hydrate,durableQueue,activeId,changeTracks,storedRadio,persistedActiveId,holdUpsert,holdStop;
  const radioWrites=[], stops=[], report=[], errors=[];
  const check=(label,actual,expected)=>{
    report.push({label,actual,expected});
    try{assert.deepEqual(actual,expected,label);}catch(error){errors.push(error.message);}
  };
  const media=mediaFixture();
  window.__TAURI_INTERNALS__={invoke:async(name,args={})=>{
    if(name.startsWith("music_media_"))return media(name,args);
    switch(name){
      case "music_list_track_features": return {};
      case "music_get_radio_session": return persistedActiveId===storedRadio?.id&&storedRadio?.status==="playing"?storedRadio:null;
      case "music_upsert_radio_session": {
        const pending=holdUpsert;holdUpsert=undefined;if(pending){pending.entered=true;await pending.promise;}
        storedRadio=structuredClone(args.session);radioWrites.push(storedRadio);
        if(storedRadio.status==="playing")persistedActiveId=storedRadio.id;return storedRadio;
      }
      case "music_stop_radio_session": {
        const pending=holdStop;holdStop=undefined;if(pending){pending.entered=true;await pending.promise;}
        stops.push(args.sessionId);
        if(storedRadio&&(!args.sessionId||storedRadio.id===args.sessionId))storedRadio={...storedRadio,status:"stopped"};
        // Mirrors the existing Rust command: targeted stop unconditionally
        // clears the active-session pointer, even if another session won.
        persistedActiveId=null;return;
      }
      case "music_session_end":return {trackId:args.session?.trackId,activity:{addedAt:1,playCount:0,completedCount:0,skipCount:0}};
    }
  }};
  const audio={currentTime:0,duration:120,paused:true,src:"",load:noop,removeAttribute:noop,pause(){this.paused=true;},play(){this.paused=false;return Promise.resolve();}};
  const audioRef={current:audio}, sessionRef={current:null};
  const engineRef={current:{cancelBeatAnalysis:noop,resumeAudioGraph:noop,preAnalyzeBeatGrid:async()=>{},publishIdleBeatFrame:noop,
    publishPodcastVisualizerReset:noop,visualizerUnavailableRef:{},realtimeBeatRef:{},offlineBeatGridRef:{},beatFrameRef:{}}};
  const podcast={activePodcastEpisode:null,podcastPlaybackRate:1,podcastSessionHydrated:true,setPodcastPlaybackStatus:noop,
    cancelPendingQueueConsume:noop,cancelPendingPodcastAutofill:noop,cancelPodcastSessionRestore:noop,clearActivePodcast:noop,
    flushPodcastProgress:noop,persistPodcastProgress:noop,resumePodcastProgressWrites:noop,consumePendingPodcastQueueEpisode:noop,handleEpisodeEnded:noop};
  const context=()=>({tracks,activity:{},favoriteTrackIds:new Set()});
  function Fixture(){
    const [active,setActive]=useState(null),[playHistory,setPlayHistory]=useState([]),[library,changeLibrary]=useState([]);
    const {queue,setQueue,queueEntries,setQueueEntries,activeQueueEntryId,setActiveQueueEntryId}=useQueueFixture(active,[]);
    durableQueue=queue;activeId=active;changeTracks=changeLibrary;
    state=usePlaybackControls({audioRef,playbackSessionRef:sessionRef,audioEngineRef:engineRef,showActionNotice:noop,
      tracks:library,restored:true,setTrackActivity:noop,activeTrackId:active,setActiveTrackId:setActive,
      queueEntries,setQueueEntries,activeQueueEntryId,setActiveQueueEntryId,playHistory,setPlayHistory,podcast,getSmartDjContext:context});
    hydrate=()=>{changeLibrary(tracks);setQueue(["A","B"]);setActive("A");state.restoreMusicPosition("A",0);};
    return null;
  }
  let root=createRoot(document.getElementById("root"));
  const seed=id=>({kind:"track",id,label:id,tracks:[track(id)]});
  const start=async id=>{
    await act(async()=>state.startSmartDj(seed(id)));
    assert.equal(state.getIsSmartDjActive(),true,"real production hook started radio");
    assert.equal(storedRadio.status,"playing");
    assert.ok(durableQueue.length>=3,"actual SmartDJ recommendation fixture has a meaningful horizon");
    return storedRadio.id;
  };
  const settle=()=>act(async()=>{await delay(20);});
  const pending=()=>{const gate={entered:false};gate.promise=new Promise((resolve,reject)=>{gate.release=resolve;gate.reject=reject;});return gate;};
  try{
    await act(async()=>root.render(React.createElement(React.StrictMode,null,React.createElement(Fixture))));
    await act(async()=>hydrate());
    const radioId=await start("A");
    const prior=durableQueue.slice(), cursor=prior[1], stopCount=stops.length;
    await act(async()=>state.playQueueTrack(state.playbackQueueEntries.find(entry=>entry.trackId===cursor)));
    check("queue selection keeps radio",state.getIsSmartDjActive(),true);
    check("queue selection keeps session identity",storedRadio.id,radioId);
    check("queue selection keeps base",durableQueue,prior);
    check("queue selection does not stop persisted radio",stops.length,stopCount);
    check("queue selection moves cursor",activeId,cursor);
    await act(async()=>state.move(1));await settle();
    check("radio is still active after explicit movement",state.getIsSmartDjActive(),true);
    // Re-init radio so ordinary source selection has a well-defined prior
    // persistent identity and does not rely on exactly which candidates won.
    const oldId=await start("A");
    const stopBefore=stops.length,writeBefore=radioWrites.length;
    await act(async()=>state.playTrack(track("E"),[track("E"),track("F")]));
    check("ordinary new source keeps exact requested base",durableQueue,["E","F"]);
    check("ordinary new source selects E",activeId,"E");
    check("ordinary new source exits radio in memory",state.getIsSmartDjActive(),false);
    check("ordinary new source explicitly stops old persistent identity",stops.slice(stopBefore),[oldId]);
    check("persistent status is no longer playing",storedRadio.status,"stopped");
    await act(async()=>state.move(1));await settle();
    check("next in ordinary source selects F",activeId,"F");
    check("radio cannot append old recommendations into ordinary source",durableQueue,["E","F"]);
    check("ordinary playback cannot resurrect persisted radio",radioWrites.length,writeBefore);
    // Explicit selecting the same recording from a new ordinary source still
    // chooses that source, unlike pressing pause/resume in the current queue.
    const sameId=await start("B");
    await act(async()=>state.playTrack(track("B"),[track("B"),track("C")]));
    check("same track from ordinary source exits radio",state.getIsSmartDjActive(),false);
    check("same track from ordinary source stops prior identity",stops.at(-1),sameId);
    check("same track from ordinary source uses requested base",durableQueue,["B","C"]);
    await start("C");
    await act(async()=>state.playTracks([track("D"),track("E")]));
    check("existing Play All exit behavior remains",state.getIsSmartDjActive(),false);
    check("existing Play All source remains exact",durableQueue,["D","E"]);
    // A previous radio write may still be in a native IPC when the user
    // switches ordinary source and then starts a second radio. Out-of-order
    // completions must not revive the first radio or erase the second pointer.
    const pendingOld=await start("A");
    const upsertGate=pending();holdUpsert=upsertGate;
    await act(async()=>state.move(1));await settle();
    assert.ok(upsertGate.entered,"a previous radio refill really reached the delayed IPC");
    await act(async()=>state.playTracks([track("D"),track("E")]));
    await act(async()=>state.startSmartDj(seed("B")));
    await act(async()=>upsertGate.release());await settle();
    check("old delayed upsert cannot replace newer radio seed",storedRadio.seed.id,"B");
    check("old delayed upsert cannot restore previous active pointer",persistedActiveId===pendingOld,false);
    check("new radio persisted active pointer",persistedActiveId,storedRadio.id);
    // Targeted Rust stop currently deletes the active pointer even if another
    // upsert completed meanwhile. The frontend must order these existing writes.
    await start("C");
    const stopGate=pending();holdStop=stopGate;
    await act(async()=>state.playTracks([track("D"),track("E")]));await settle();
    assert.ok(stopGate.entered,"old stop genuinely entered delayed IPC");
    await act(async()=>state.startSmartDj(seed("F")));
    await act(async()=>stopGate.release());await settle();
    check("late previous stop cannot erase newly active persistent radio",persistedActiveId,storedRadio.id);
    check("late previous stop keeps new seed F",storedRadio.seed.id,"F");
    // The HTML media branch defers refill to a timer. A source replacement
    // during that event-loop turn must not apply the departed radio's refill
    // or skipped recording to the newly created radio.
    await start("A");
    await act(async()=>{state.move(1);await state.startSmartDj(seed("G"));});await settle();
    check("previous deferred refill does not mutate new radio seed",storedRadio.seed.id,"G");
    check("previous deferred refill cannot penalize old skipped track in new radio",storedRadio.bannedIds,[]);
    // Library membership changes rerun the real hydration effect. Its read
    // must not race with a pending stop and reload an intentionally ended radio.
    await start("H");
    const hydrateGate=pending();holdStop=hydrateGate;
    await act(async()=>state.playTracks([track("D"),track("E")]));await settle();
    assert.ok(hydrateGate.entered);
    await act(async()=>changeTracks(tracks.slice(0,-1)));await settle();
    check("library refresh cannot reload radio while stop is pending",state.getIsSmartDjActive(),false);
    check("pending stop and refresh preserve ordinary queue",durableQueue,["D","E"]);
    await act(async()=>hydrateGate.release());await settle();
    check("library refresh after stop stays ordinary",state.getIsSmartDjActive(),false);
    check("library refresh after stop preserves ordinary queue",durableQueue,["D","E"]);
    await act(async()=>changeTracks(tracks));
    await start("C");
    const rejected=pending();holdStop=rejected;
    await act(async()=>state.playTracks([track("D"),track("E")]));await settle();
    assert.ok(rejected.entered);
    await act(async()=>state.startSmartDj(seed("F")));
    await act(async()=>rejected.reject(Error("temporary database failure")));await settle();
    check("a failed previous stop does not skip the next valid radio write",storedRadio.seed.id,"F");
    check("a failed previous stop does not poison the chain",persistedActiveId,storedRadio.id);
    // True component remount in the same renderer, not just rerender: the
    // existing App mounts one hook against the same durable pointer. An old
    // unit's pending write cannot complete out of order against its replacement.
    await start("A");
    const remountGate=pending();holdStop=remountGate;
    await act(async()=>state.playTracks([track("D"),track("E")]));await settle();
    assert.ok(remountGate.entered);
    await act(async()=>root.unmount());
    root=createRoot(document.getElementById("root"));
    await act(async()=>root.render(React.createElement(React.StrictMode,null,React.createElement(Fixture))));
    await act(async()=>hydrate());await settle();
    check("same-renderer remount does not hydrate radio before pending stop",state.getIsSmartDjActive(),false);
    await act(async()=>state.startSmartDj(seed("G")));
    await act(async()=>remountGate.release());await settle();
    check("old unmounted hook stop cannot erase replacement radio",persistedActiveId,storedRadio.id);
    check("replacement radio after old stop preserves requested seed",storedRadio.seed.id,"G");
    await start("B");
    const beforeUnmountWrites=radioWrites.length;
    await act(async()=>{state.move(1);root.unmount();});await delay(25);
    check("unmounted hook cannot write a deferred radio refill",radioWrites.length,beforeUnmountWrites);
    root=createRoot(document.getElementById("root"));
    await act(async()=>root.render(React.createElement(React.StrictMode,null,React.createElement(Fixture))));
    await act(async()=>hydrate());await settle();
    check("normal same-renderer remount restores intentionally active radio",state.getIsSmartDjActive(),true);
    check("normal remount preserves original radio seed",storedRadio.seed.id,"B");
    // A failed stop cannot make its former radio authoritative within the
    // same renderer: even if the DB still reports it playing, explicit user
    // ordinary intent must win until another radio is intentionally started.
    const failedStop=pending();holdStop=failedStop;
    await act(async()=>state.playTracks([track("D"),track("E")]));await settle();
    assert.ok(failedStop.entered);
    await act(async()=>failedStop.reject(Error("database temporarily unavailable")));await settle();
    await act(async()=>changeTracks(tracks.slice(0,-1)));await settle();
    check("failed stop cannot rehydrate old radio into ordinary playback",state.getIsSmartDjActive(),false);
    check("failed stop plus library refresh preserves requested source",durableQueue,["D","E"]);
    await act(async()=>changeTracks(tracks));
    await start("I");
    check("explicit new radio can still start after failed stop",storedRadio.seed.id,"I");
  }finally{
    await act(async()=>root.unmount());dom.window.close();
    for(const key of ["window","document","localStorage","IS_REACT_ACT_ENVIRONMENT"])delete globalThis[key];
  }
  console.log(JSON.stringify(report));
  assert.deepEqual(errors,[]);
});

import assert from "node:assert/strict";
import test from "node:test";
import {build} from "esbuild";
import {JSDOM} from "jsdom";
import React,{act,useState} from "react";
import {createRoot} from "react-dom/client";
import {occurrenceRows,fixtureEntryId} from "./helpers/queueOccurrenceFixture.mjs";
import {mediaFixture} from "./helpers/musicMediaFixture.mjs";
import {planQueueEntryInsertion,playableQueueEntries,resolveQueueEntryMove} from "../src/utils/playback.ts";

const out=".tmp/queue-occurrence-runtime";
const plugin={name:"native",setup(builder){
  builder.onResolve({filter:/^@tauri-apps\/api\/core$/},()=>({path:"core",namespace:"fixture"}));
  builder.onLoad({filter:/.*/,namespace:"fixture"},()=>({contents:"export class Channel {} export const convertFileSrc=path=>path; export const invoke=(...args)=>window.__TAURI_INTERNALS__.invoke(...args);",loader:"js"}));
}};
await build({entryPoints:["src/hooks/usePlaybackControls.ts","src/components/NowPlayingQueue.tsx"],outdir:out,bundle:true,packages:"external",format:"esm",platform:"browser",logLevel:"silent",define:{"import.meta.env.DEV":"false"},plugins:[plugin]});
const {usePlaybackControls}=await import("../.tmp/queue-occurrence-runtime/hooks/usePlaybackControls.js");
const {NowPlayingQueue}=await import("../.tmp/queue-occurrence-runtime/components/NowPlayingQueue.js");

test("actual repeated occurrence selections, adjacent next/previous, listening and restoration preserve one exact cursor",async()=>{
  const catalog=[..."ABCD"].map(id=>({id,title:id,artist:"Fixture",album:"Fixture",path:id+".wav",duration_seconds:120}));
  const byId=new Map(catalog.map(track=>[track.id,track]));
  const dom=new JSDOM('<div id="root"></div>',{url:"https://zone.test",pretendToBeVisual:true});
  for(const key of ["window","document","HTMLElement","Element","Node","navigator","localStorage"]){Object.defineProperty(globalThis,key,{value:dom.window[key],configurable:true,writable:true});}
  globalThis.IS_REACT_ACT_ENVIRONMENT=true;
  window.matchMedia=()=>({matches:false,addEventListener(){},removeEventListener(){}});
  const noop=()=>{}, starts=[], ends=[], selected=[],media=mediaFixture();
  let controls,hydrate,queueSnapshot,currentId,currentEntry,setLibrary;
  window.__TAURI_INTERNALS__={invoke:async(name,args={})=>{
    if(name.startsWith("music_media_"))return media(name,args);
    if(name==="music_session_start")starts.push(args.session);
    if(name==="music_session_end"){ends.push(args.session);return {trackId:args.session.trackId,activity:{addedAt:1,playCount:1,completedCount:0,skipCount:0}};}
  }};
  const audio={currentTime:0,duration:120,paused:true,src:"",readyState:4,seeking:false,
    load(){this.currentTime=0;if(this.src.startsWith("music-"))controls.handleLoadedMetadata(this);},removeAttribute(){this.src="";},
    pause(){this.paused=true;},play(){this.paused=false;return Promise.resolve();}};
  const audioRef={current:audio},playbackSessionRef={current:null};
  const engine={cancelBeatAnalysis:noop,resumeAudioGraph:noop,preAnalyzeBeatGrid:noop,publishIdleBeatFrame:noop,publishPodcastVisualizerReset:noop,
    visualizerUnavailableRef:{},realtimeBeatRef:{},offlineBeatGridRef:{},beatFrameRef:{}};
  function Fixture(){
    const [active,setActive]=useState(null),[activeQueueEntryId,setActiveQueueEntryId]=useState(null),
      [queueEntries,setQueueEntries]=useState([]),[playHistory,setPlayHistory]=useState([]),[library,changeLibrary]=useState([]);
    currentId=active;currentEntry=activeQueueEntryId;queueSnapshot=queueEntries;setLibrary=changeLibrary;
    controls=usePlaybackControls({audioRef,playbackSessionRef,audioEngineRef:{current:engine},showActionNotice:noop,tracks:library,
      restored:true,setTrackActivity:noop,activeTrackId:active,setActiveTrackId:setActive,queueEntries,setQueueEntries,activeQueueEntryId,setActiveQueueEntryId,playHistory,setPlayHistory,
      podcast:{activePodcastEpisode:null,podcastPlaybackRate:1,podcastSessionHydrated:true,setPodcastPlaybackStatus:noop,cancelPendingQueueConsume:noop,
        cancelPendingPodcastAutofill:noop,cancelPodcastSessionRestore:noop,clearActivePodcast:noop,flushPodcastProgress:noop,persistPodcastProgress:noop,
        resumePodcastProgressWrites:noop,consumePendingPodcastQueueEpisode:noop,handleEpisodeEnded:noop}});
    hydrate=(ids,trackId,entryId=null,order=null,shuffle=false,position=0)=>{
      controls.pausePlayback();changeLibrary(catalog);setQueueEntries(occurrenceRows([...ids]));setActive(trackId);setActiveQueueEntryId(entryId);
      controls.restoreMusicPosition(trackId,position);controls.restoreQueueOrder(shuffle,order);controls.setRepeat("off");controls.updatePlaybackBehavior({adaptivePrevious:false});
    };
    return React.createElement(NowPlayingQueue,{entries:controls.playbackQueueEntries,activeEntryId:activeQueueEntryId,tracks:byId,open:true,
      onPlay:entry=>{selected.push(entry);controls.playQueueTrack(entry);}});
  }
  const root=createRoot(document.getElementById("root"));
  const rows=()=>[...document.querySelectorAll(".now-panel-upcoming button")];
  const currentRows=()=>rows().map((row,index)=>row.getAttribute("aria-current")==="true"?index:null).filter(i=>i!==null);
  const seed=(...args)=>act(async()=>hydrate(...args));
  const click=index=>act(async()=>rows()[index].click());
  const next=()=>act(async()=>controls.move(1));
  const prev=()=>act(async()=>controls.move(-1));
  const a1=fixtureEntryId("A",1), a2=fixtureEntryId("A",2),b=fixtureEntryId("B"),c=fixtureEntryId("C");
  try{
    await act(async()=>root.render(React.createElement(Fixture)));
    await seed("ABAC","A",null,null,false,1.25);
    assert.equal(currentEntry,null,"legacy ambiguous cursor is not guessed");
    assert.equal(controls.getMusicPosition(),1.25);
    assert.deepEqual(currentRows(),[]);
    assert.equal(audio.paused,true);
    await click(0);assert.equal(currentEntry,a1);assert.deepEqual(currentRows(),[0]);
    await click(2);assert.equal(currentEntry,a2);assert.deepEqual(currentRows(),[2]);
    assert.notEqual(selected.at(-2).entryId,selected.at(-1).entryId);
    await next();assert.equal(currentId,"C");assert.equal(currentEntry,c);
    await click(2);await prev();assert.equal(currentId,"B");assert.equal(currentEntry,b);
    await seed("AAB","A",a1);
    await click(0);
    const listenCount=starts.length;
    await act(async()=>{audio.currentTime=3;controls.handleTimeUpdate(3,120);});
    await next();assert.equal(currentEntry,a2);assert.deepEqual(currentRows(),[1]);
    assert.equal(starts.length,listenCount+1);assert.equal(starts.at(-1).trackId,"A");assert.equal(starts.at(-1).source,"queue");
    assert.equal(ends.at(-1).trackId,"A");assert.equal(ends.at(-1).listenedMs,3000);
    await next();assert.equal(currentId,"B");assert.equal(currentEntry,b);
    await next();assert.equal(currentEntry,b,"repeat off stops at boundary");
    await seed("ABAC","A",a2,[c,a2,a1,b],true,1.25);
    assert.deepEqual(controls.playbackQueueEntries.map(e=>e.entryId),[c,a2,a1,b]);
    assert.deepEqual(currentRows(),[1]);assert.equal(controls.getMusicPosition(),1.25);
    await act(async()=>setLibrary(catalog.filter(t=>t.id!=="B")));
    assert.deepEqual(controls.playbackQueueEntries.map(e=>e.entryId),[c,a2,a1]);
    assert.deepEqual(controls.fullShuffleOrder,[c,a2,a1,b]);
    await act(async()=>setLibrary(catalog));
    assert.deepEqual(controls.playbackQueueEntries.map(e=>e.entryId),[c,a2,a1,b]);
    await act(async()=>controls.setShuffle(false));
    assert.deepEqual(controls.playbackQueueEntries.map(e=>e.entryId),[a1,b,a2,c]);
    assert.equal(currentEntry,a2);
    await act(async()=>controls.appendToQueue([byId.get("D")],"append_end"));
    assert.deepEqual(queueSnapshot.map(e=>e.trackId),[..."ABACD"]);
    assert.equal(new Set(queueSnapshot.map(e=>e.entryId)).size,5);
  }finally{await act(async()=>root.unmount());dom.window.close();for(const key of ["window","document","HTMLElement","Element","Node","navigator","localStorage","IS_REACT_ACT_ENVIRONMENT"])delete globalThis[key];}
});

test("explicit next moves one identical duplicate occurrence in both full orders, preserving unavailable entries",()=>{
  const entries=occurrenceRows([..."ABAC"]),[a1,b,a2,c]=entries.map(e=>e.entryId);
  const plan=planQueueEntryInsertion({entries,order:[b,c,a2,a1],availableTrackIds:[..."ABC"],activeEntryId:b,shuffle:true,trackIds:["A"],mode:"play_next"});
  assert.deepEqual(plan.entries.map(e=>e.entryId),[a1,b,a2,c]);
  assert.deepEqual(plan.order,[b,a2,c,a1]);
  assert.deepEqual(playableQueueEntries(plan.entries,plan.order,["A","B"]).map(e=>e.entryId),[b,a2,a1]);
  assert.deepEqual(resolveQueueEntryMove(playableQueueEntries(plan.entries,plan.order,["A","B"]),a2,1,"off"),{kind:"move",entry:entries[0]});
});

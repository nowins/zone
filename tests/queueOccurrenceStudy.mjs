import assert from "node:assert/strict";
import {readFile,writeFile} from "node:fs/promises";
import {build} from "esbuild";
import {JSDOM} from "jsdom";
import React,{act,useState} from "react";
import {createRoot} from "react-dom/client";
import {DatabaseSync} from "node:sqlite";

const out=".tmp/queue-occurrence";
const plugin={name:"native",setup(builder){
  builder.onResolve({filter:/^@tauri-apps\/api\/core$/},()=>({path:"core",namespace:"fixture"}));
  builder.onLoad({filter:/.*/,namespace:"fixture"},()=>({contents:"export class Channel {} export const convertFileSrc = path => path; export const invoke = (...args) => window.__TAURI_INTERNALS__.invoke(...args);",loader:"js"}));
}};
await build({entryPoints:["src/hooks/usePlaybackControls.ts","src/components/NowPlayingQueue.tsx"],outdir:out,bundle:true,packages:"external",format:"esm",platform:"browser",logLevel:"silent",define:{"import.meta.env.DEV":"false"},plugins:[plugin]});
const {usePlaybackControls}=await import("../.tmp/queue-occurrence/hooks/usePlaybackControls.js");
const {NowPlayingQueue}=await import("../.tmp/queue-occurrence/components/NowPlayingQueue.js");
const {createShuffleOrder}=await import("../src/utils/playback.ts");
const catalog=[..."ABCD"].map(id=>({id,title:id,artist:"Fixture",album:"Fixture",path:id+".wav",duration_seconds:120}));
const byId=new Map(catalog.map(track=>[track.id,track]));
const report=[];
const check=(label,actual,expected)=>report.push({label,actual,expected,pass:JSON.stringify(actual)===JSON.stringify(expected)});
const dom=new JSDOM('<div id="root"></div>',{url:"https://zone.test",pretendToBeVisual:true});
for(const key of ["window","document","HTMLElement","Element","Node","navigator","localStorage"]){Object.defineProperty(globalThis,key,{value:dom.window[key],configurable:true,writable:true});}
globalThis.IS_REACT_ACT_ENVIRONMENT=true;
window.matchMedia=()=>({matches:false,addEventListener(){},removeEventListener(){}});
const noop=()=>{}, starts=[], ends=[], selections=[];
let controls,selectSeed,queueSnapshot,currentId;
window.__TAURI_INTERNALS__={invoke:async(name,args={})=>{
  if(name==="music_session_start")starts.push(args.session);
  if(name==="music_session_end"){ends.push(args.session);return {trackId:args.session.trackId,activity:{addedAt:1,playCount:1,completedCount:0,skipCount:0}};}
}};
const audio={currentTime:0,duration:120,paused:true,src:"",load:noop,removeAttribute:noop,pause(){this.paused=true;},play(){this.paused=false;return Promise.resolve();}};
const audioRef={current:audio},playbackSessionRef={current:null};
const engine={cancelBeatAnalysis:noop,resumeAudioGraph:noop,preAnalyzeBeatGrid:noop,publishIdleBeatFrame:noop,publishPodcastVisualizerReset:noop,
  visualizerUnavailableRef:{},realtimeBeatRef:{},offlineBeatGridRef:{},beatFrameRef:{}};
function Fixture(){
  const [active,setActive]=useState(null),[queue,setQueue]=useState([]),[playHistory,setPlayHistory]=useState([]);
  currentId=active;queueSnapshot=queue;
  controls=usePlaybackControls({audioRef,playbackSessionRef,audioEngineRef:{current:engine},showActionNotice:noop,tracks:catalog,
    restored:true,setTrackActivity:noop,activeTrackId:active,setActiveTrackId:setActive,queue,setQueue,playHistory,setPlayHistory,
    podcast:{activePodcastEpisode:null,podcastPlaybackRate:1,podcastSessionHydrated:true,setPodcastPlaybackStatus:noop,cancelPendingQueueConsume:noop,
      cancelPendingPodcastAutofill:noop,cancelPodcastSessionRestore:noop,clearActivePodcast:noop,flushPodcastProgress:noop,persistPodcastProgress:noop,
      resumePodcastProgressWrites:noop,consumePendingPodcastQueueEpisode:noop,handleEpisodeEnded:noop}});
  selectSeed=(ids,id)=>{setQueue([...ids]);setActive(id);controls.restoreMusicPosition(id,0);controls.setShuffle(false);controls.setRepeat("off");controls.updatePlaybackBehavior({adaptivePrevious:false});};
  return React.createElement(NowPlayingQueue,{ids:controls.playbackQueueIds,tracks:byId,track:controls.activeTrack,open:true,
    onPlay:item=>{selections.push({id:item.id,keys:Object.keys(item).sort()});controls.playQueueTrack(item);}});
}
const root=createRoot(document.getElementById("root"));
const rows=()=>[...document.querySelectorAll(".now-panel-upcoming button")];
const currentRows=()=>rows().map((row,index)=>row.getAttribute("aria-current")==="true"?index:null).filter(i=>i!==null);
const seed=(ids,id)=>act(async()=>selectSeed(ids,id));
const click=index=>act(async()=>rows()[index].click());
try{
  await act(async()=>root.render(React.createElement(Fixture)));
  await seed("ABAC","A");
  await click(0);
  check("first A explicitly selected row",currentRows(),[0]);
  await click(2);
  check("second A explicitly selected row",currentRows(),[2]);
  check("two click payloads must distinguish their occurrence",JSON.stringify(selections.at(-2))!==JSON.stringify(selections.at(-1)),true);
  await act(async()=>controls.move(1));
  check("Next from clicked second A",currentId,"C");
  await click(2);
  await act(async()=>controls.seek(0));
  await act(async()=>controls.move(-1));
  check("Previous from clicked second A",currentId,"B");
  await seed("AAB","A");
  await click(0);
  await act(async()=>controls.move(1));
  check("Adjacent duplicate A1→A2 cursor",currentRows(),[1]);
  await act(async()=>controls.move(1));
  check("Adjacent duplicate A2→B",currentId,"B");
  await seed("ABAC","A");
  await act(async()=>controls.appendToQueue([byId.get("D")],"append_end"));
  check("Existing duplicate-safe append remains",queueSnapshot.join(""),"ABACD");
  // Capability inventory, deliberately separate from the required regression
  // gate. Current product does not offer occurrence move/remove in this
  // queue panel; a real later UI feature must address an actual selected row.
  await act(async()=>rows()[2].dispatchEvent(new dom.window.MouseEvent("contextmenu",{bubbles:true,cancelable:true,button:2})));
  report.push({label:"Queue-row context move/remove capability inventory",
    actual:[...document.querySelectorAll('[role="menuitem"]')].map(node=>node.textContent),scope:"No existing queue move/remove controls. Not a current regression gate.",pass:null});
} finally {await act(async()=>root.unmount());dom.window.close();}

// Exact current schema and production positionOnly UPDATE, no alternative SQL.
const schema=await readFile("src-tauri/src/db/schema.rs","utf8");
const tableNames=["music_queue_items","music_playback_state","music_play_history"];
const ddl=tableNames.map(name=>{const match=schema.match(new RegExp("CREATE TABLE IF NOT EXISTS "+name+" \\([\\s\\S]*?\\n      \\);"));assert.ok(match,name);return match[0];});
const db=new DatabaseSync(":memory:");
db.exec("PRAGMA foreign_keys=ON; CREATE TABLE music_tracks(id TEXT PRIMARY KEY);"+ddl.join("\n"));
for(const id of [..."ABCD"])db.prepare("INSERT INTO music_tracks VALUES(?)").run(id);
for(const [index,id] of [..."ABAC"].entries())db.prepare("INSERT INTO music_queue_items(position,track_id,added_at) VALUES (?,?,1)").run(index,id);
db.prepare("INSERT INTO music_playback_state(id,active_track_id,position_ms,shuffle,repeat_mode,volume,updated_at) VALUES(1,'A',1250,1,'off',0.8,1)").run();
const source=await readFile("src-tauri/src/music/store.rs","utf8");
const positionOnly=source.match(/"UPDATE music_playback_state SET position_ms = \?1, updated_at = \?2\s+WHERE id = 1 AND active_track_id = \?3"/)?.[0].slice(1,-1);
assert.ok(positionOnly);
const before=db.prepare("SELECT position_ms FROM music_playback_state").get().position_ms;
// Delayed checkpoint was issued by old occurrence A1. A2 is now selected;
// schema has no field to represent which A the checkpoint belongs to.
const update=db.prepare(positionOnly).run(73000,2,"A");
const after=db.prepare("SELECT position_ms FROM music_playback_state").get().position_ms;
check("Late A1 checkpoint cannot change A2 bookmark",{changes:update.changes,position:after},{changes:0,position:before});
const orders=[0,0.999].map(r=>createShuffleOrder([..."ABCD"],"C",()=>r));
check("Same durable base/cursor/shuffle must restore the exact observed order",orders[1],orders[0]);
const columns=Object.fromEntries(tableNames.map(name=>[name,db.prepare("PRAGMA table_info("+name+")").all().map(r=>r.name)]));
db.close();
const result={scope:"Actual production UI + React hook with in-process media-host fixture; direct actual schema and exact UPDATE; prior native audit separately; no GUI/device/compiled Rust run",base:"ab3e5ab",report,columns,positionOnly,starts:starts.map(s=>s.trackId),ends:ends.map(s=>({trackId:s.trackId,outcome:s.outcome}))};
await writeFile(out+"/old-red.json",JSON.stringify(result,null,2));
console.log(JSON.stringify(result,null,2));
if(report.some(v=>v.pass===false))process.exitCode=1;

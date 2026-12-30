import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";

await build({ stdin: { contents: `export {QuickplayView} from "./src/views/QuickplayView";
export {ContextMenu} from "./src/components/ContextMenu";
export {usePlaylists} from "./src/hooks/usePlaylists";
export {homePinStateForPayload,normalizeHomePins,customizeHomePin,moveHomePin,shiftHomePin,setHomePinSize} from "./src/utils/homePins";
export {buildCollectionIndex} from "./src/utils/collectionEntities";`, resolveDir: process.cwd(), loader: "tsx" },
  outfile: ".tmp/quickplay-offline-tests/view.js", bundle: true, packages: "external", format: "esm", platform: "browser",
  logLevel: "silent", define: { "import.meta.env.DEV": "false" } });
const { QuickplayView, ContextMenu, usePlaylists, homePinStateForPayload, normalizeHomePins, customizeHomePin,
  moveHomePin, shiftHomePin, setHomePinSize, buildCollectionIndex } = await import("../.tmp/quickplay-offline-tests/view.js");

const h = React.createElement, noop = () => {};
const available = { id: "present", path: "/synthetic/present.flac", file_name: "present.flac", extension:"flac",
  title:"当前可用歌曲", artist:"当前艺术家", album:"当前专辑", album_artist:"当前艺术家", duration_seconds:180, added_at:100 };
const returning = { ...available, id:"gone-0", title:"回归歌曲",artist:"回归艺术家",album:"回归专辑",album_artist:"回归艺术家" };
const initial = normalizeHomePins([
  ...Array.from({length:8},(_,i)=>({kind:"track",targetId:"gone-"+i,createdAt:i+1,
    size:["small","medium","wide","large"][i%4],tone:"teal",live:false})),
  {kind:"album",targetId:"离线专辑\u0000离线艺术家",createdAt:9},
  {kind:"album",targetId:"回归专辑\u0000回归艺术家",createdAt:10},
  {kind:"artist",targetId:"回归艺术家",createdAt:11},
  {kind:"podcastFeed",targetId:"unresolved-show",createdAt:12}
]);

function harness(t, startingPins=initial, startingTracks=[available]) {
  const dom = new JSDOM('<body><div id="root"></div></body>',{pretendToBeVisual:true});
  for (const name of ["window","document","Node","Element","HTMLElement","KeyboardEvent","MouseEvent","getComputedStyle"]) globalThis[name]=dom.window[name];
  globalThis.IS_REACT_ACT_ENVIRONMENT=true;
  globalThis.ResizeObserver=class{observe(){}disconnect(){}};
  window.matchMedia=()=>({matches:true,addEventListener(){},removeEventListener(){}});
  HTMLElement.prototype.scrollIntoView=function(){};
  const root=createRoot(document.getElementById("root")), plays=[],podcasts=[];
  let api, notice="", setTracks, setFeeds;
  function Harness(){
    const [tracks,updateTracks]=React.useState(startingTracks);setTracks=updateTracks;
    const [feeds,updateFeeds]=React.useState([]);setFeeds=updateFeeds;
    const index=React.useMemo(()=>buildCollectionIndex(tracks),[tracks]);
    const [menu,setMenu]=React.useState(null);
    const [msg,setNotice]=React.useState("");
    api=usePlaylists({showActionNotice:n=>{notice=n;setNotice(n)},tracks,restored:true,navigateCollection:noop,
      playbackQueueIds:[],activePodcastEpisode:null,activeTrack:null,setSelectedPlaylistId:noop,playlistDialog:null,
      setPlaylistDialog:noop,smartPlaylistDialog:null,setSmartPlaylistDialog:noop});
    React.useEffect(()=>api.setHomePins(startingPins),[]);
    return h(React.Fragment,null,
      h(QuickplayView,{tracks,albums:index.albums,artists:index.artists,playlists:api.playlists,activeTrack:null,
        historyIds:[],activity:{},favoriteTrackIds:api.favoriteTrackIds,homePins:api.homePins,podcastFeeds:feeds,
        onOpenPodcastFeed:id=>podcasts.push(id),onPlay:track=>plays.push(track.id),onPlayTracks:tracks=>plays.push(tracks.map(t=>t.id)),
        onOpenCollection:noop,onTogglePin:api.toggleHomePin,onRemovePin:(id,title)=>api.removeHomePin(id,title),
        onMovePin:(id,target,after)=>api.setHomePins(p=>moveHomePin(p,id,target,after)),
        onShiftPin:(id,d)=>api.setHomePins(p=>shiftHomePin(p,id,d)),onResizePin:(id,size)=>api.setHomePins(p=>setHomePinSize(p,id,size)),
        onCustomizePin:(id,patch)=>api.setHomePins(p=>customizeHomePin(p,id,patch)),
        onContextMenu:(event,payload)=>{event.preventDefault();setMenu({x:event.clientX,y:event.clientY,payload});}}),
      h("output",{id:"notice"},msg), menu?h(ContextMenu,{menu,onClose:()=>setMenu(null),onPlay:noop,onPlayNext:noop,
        onAddToQueue:noop,onStartSmartDj:noop,onAddToPlaylist:noop,onAddToFavorites:noop,onRenamePlaylist:noop,
        onDeletePlaylist:noop,onExcludeFromSmartPlaylist:noop,onInfo:noop,homePinState:homePinStateForPayload(api.homePins,menu.payload),
        onToggleHomePin:()=>api.toggleHomePin(menu.payload)}):null);
  }
  t.after(async()=>{await act(async()=>root.unmount());dom.window.close();});
  const q=s=>document.querySelector(s), all=s=>[...document.querySelectorAll(s)];
  const tile=id=>all(".quick-pin").find(el=>el.dataset.pinId===id);
  const click=async el=>{assert.ok(el,"control is present");await act(async()=>el.click());};
  const key=async(el,key,altKey=false)=>{assert.ok(el);await act(async()=>el.dispatchEvent(new window.KeyboardEvent("keydown",{bubbles:true,cancelable:true,key,altKey})));};
  return {q,all,tile,click,key,plays,podcasts,pins:()=>api.homePins,notice:()=>notice,
    mount:()=>act(async()=>root.render(h(React.StrictMode,null,h(Harness)))),
    tracks:values=>act(async()=>setTracks(values)),feeds:values=>act(async()=>setFeeds(values)),
    async pinAvailable(){
      await act(async()=>q(".quick-recent .quick-album").dispatchEvent(new window.MouseEvent("contextmenu",{bubbles:true,button:2,clientX:10,clientY:10})));
      await click(all('[role="menuitem"]').find(n=>n.textContent==="固定到 quickplay"));
    }};
}

test("a full unavailable wall exposes every distinct pin, permits explicit removal and repinning without playing",async t=>{
  const env=harness(t);await env.mount();
  assert.deepEqual(env.all(".quick-pin").map(el=>el.dataset.pinId),initial.map(p=>p.id),"no hidden durable slots");
  assert.equal(env.all(".quick-pin-unavailable").length,12);
  assert.ok(env.q(".quick-pins-edit"));
  assert.equal(env.q(".quick-pins-empty"),null);
  const labels=env.all(".quick-pin-unavailable").map(el=>el.title);
  assert.equal(new Set(labels).size,12);
  assert.ok(labels.some(s=>s.includes("离线专辑")&&s.includes("离线艺术家")));
  assert.ok(labels.some(s=>s.includes("gone-0")));
  assert.deepEqual(env.pins(),initial,"render does not remove/rewrite data");
  await env.pinAvailable();
  assert.match(env.notice(),/最多固定 12/);
  assert.deepEqual(env.pins(),initial);
  // Standard unavailable click must enter the existing edit mode, not play or
  // create a false context payload. Remove the specifically selected item.
  const removeId=initial[3].id;
  await env.click(env.tile(removeId).querySelector(".quick-pin-unavailable"));
  assert.equal(env.tile(removeId).classList.contains("selected"),true);
  await env.click(env.tile(removeId).querySelector(".quick-pin-unpin"));
  assert.deepEqual(env.pins(),initial.filter(p=>p.id!==removeId));
  assert.equal(env.tile(removeId),undefined);
  assert.deepEqual(env.plays,[]);
  await env.click(env.q(".quick-pins-edit"));
  await env.pinAvailable();
  const after=env.pins();
  assert.equal(after.length,12);
  assert.deepEqual(after.slice(0,11),initial.filter(p=>p.id!==removeId));
  assert.equal(after[11].kind,"album");
  assert.match(env.notice(),/已固定/);
  assert.equal(env.all(".quick-pin-unavailable").length,11);
  assert.equal(env.all(".quick-pin").length,12);
  assert.deepEqual(env.plays,[]);
});

test("mixed wall retains offline layout and settings while music and podcast identities return",async t=>{
  const env=harness(t,initial,[available,returning]);await env.mount();
  assert.equal(env.all(".quick-pin").length,12);
  assert.equal(env.all(".quick-pin-unavailable").length,9);
  const reappearing=initial[0];
  assert.ok(env.tile(reappearing.id).querySelector('button[title="播放 回归歌曲"]'));
  await env.tracks([available]);
  assert.equal(env.all(".quick-pin-unavailable").length,12);
  assert.deepEqual(env.pins(),initial);
  // Exercise standard keyboard edit on an offline item and resize it.
  await env.key(env.tile(reappearing.id).querySelector(".quick-pin-unavailable"),"F2");
  assert.equal(env.tile(reappearing.id).classList.contains("selected"),true);
  await env.key(env.tile(reappearing.id),"ArrowUp",true);
  assert.equal(env.pins()[0].size,"medium");
  assert.equal(env.pins()[0].tone,"teal");assert.equal(env.pins()[0].live,false);
  await env.key(env.tile(reappearing.id),"ArrowRight",true);
  assert.equal(env.pins()[1].id,reappearing.id);
  await env.click(env.q(".quick-pins-edit"));
  const unchanged=env.pins();
  await env.tracks([available,returning]);
  await env.feeds([{id:"unresolved-show",title:"回归节目",unplayedCount:0}]);
  assert.equal(env.all(".quick-pin").length,12);
  assert.equal(env.all(".quick-pin-unavailable").length,8);
  assert.deepEqual(env.pins(),unchanged,"availability must not reset or recreate pins");
  const visible=env.tile(reappearing.id);
  assert.ok(visible.classList.contains("medium")&&visible.classList.contains("toned"));
  await env.click(visible.querySelector('button[title="播放 回归歌曲"]'));
  await env.click(env.tile(initial[11].id).querySelector('button[title="打开节目 回归节目"]'));
  assert.deepEqual(env.plays,["gone-0"]);assert.deepEqual(env.podcasts,["unresolved-show"]);
  // A valid pin can also be unpinned through the existing edit controls.
  await env.key(visible.querySelector('button[title="播放 回归歌曲"]'),"F2");
  await env.click(visible.querySelector(".quick-pin-unpin"));
  assert.equal(env.pins().some(p=>p.id===reappearing.id),false);
  assert.equal(env.pins().length,11);
});

test("an entirely unavailable library remains editable until its last saved pin is explicitly removed",async t=>{
  const last=initial[7];
  const env=harness(t,[last],[]);await env.mount();
  assert.equal(env.q('.quickplay-empty-content'),null);
  assert.ok(env.tile(last.id).querySelector('.quick-pin-unavailable'));
  await env.key(env.tile(last.id).querySelector('.quick-pin-unavailable'),'F2');
  await env.click(env.tile(last.id).querySelector('.quick-pin-unpin'));
  assert.deepEqual(env.pins(),[]);
  assert.ok(env.q('.quickplay-empty-content'),"empty state reflects absence of saved pins, not transient unavailability");
  assert.deepEqual(env.plays,[]);
});

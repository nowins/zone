import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { isLyricsRemoteCacheFresh, LYRICS_NEGATIVE_CACHE_TTL_MS, LYRICS_POSITIVE_CACHE_TTL_MS } from "../.tmp/visualizer-tests/utils/lyricsCache.js";

await build({ entryPoints: ["src/hooks/useLyrics.ts"], outfile: ".tmp/lyrics-cache-recovery/hook.js", bundle: true,
  packages: "external", format: "esm", platform: "browser", logLevel: "silent", define: { "import.meta.env.DEV": "false" }, plugins: [{ name: "lyrics-stubs", setup(builder) {
    builder.onResolve({ filter: /\/lyrics\/providers$/ }, () => ({ path: "providers", namespace: "fixture" }));
    builder.onResolve({ filter: /useLyricsProviderSettings$/ }, () => ({ path: "settings", namespace: "fixture" }));
    builder.onResolve({ filter: /^@tauri-apps\/api\/core$/ }, () => ({ path: "native", namespace: "fixture" }));
    builder.onLoad({ filter: /.*/, namespace: "fixture" }, args => ({ loader: "js", contents: args.path === "providers"
      ? "export const searchLyricsProviders = async () => globalThis.lyricsFixture.search(); export const getLyricsCandidateSource = async candidate => globalThis.lyricsFixture.source(candidate);"
      : args.path === "settings" ? "export const useLyricsProviderSettings = () => ({configs:[{id:'qq',enabled:true,priority:10,timeoutMs:8000}]});"
      : "export const invoke = async (name, args) => globalThis.lyricsFixture.local?.(name, args) ?? null;" }));
  } }] });
const { useLyrics } = await import("../.tmp/lyrics-cache-recovery/hook.js");
const track = { id: "one", title: "曲目", artist: "歌手", album: "专辑", path: "one.mp3", duration_seconds: 120 };
const candidate = { id: "qq:one", providerId: "qq", providerName: "QQ", title: "曲目", artist: "歌手", score: { total: 100 } };

test("duration changes share only in-flight local lyric reads while retry and track changes replace them", async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: "https://zone.test" });
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, localStorage: dom.window.localStorage, IS_REACT_ACT_ENVIRONMENT: true });
  const root = createRoot(document.getElementById("root"));
  const pending = [];
  let state, searches = 0;
  globalThis.lyricsFixture = {
    local: (name, args) => new Promise((resolve, reject) => pending.push({ name, args, resolve, reject })),
    search: () => { searches++; return { candidates: [], errors: [], outcomes: [] }; },
  };
  function Fixture({ item, duration }) { state = useLyrics(item, duration); return null; }
  const render = (item, duration) => act(async () => root.render(React.createElement(Fixture, { item, duration })));
  const sidecar = { source_id: "two.lrc", origin: "sidecar", format_hint: "lrc", label: "two.lrc", content: "[00:01.00]第二首", is_manual: false };
  try {
    await render(track, 120);
    await render(track, 120.5);
    assert.equal(pending.length, 1, "metadata duration update during load");
    assert.equal(pending[0].name, "load_local_lyrics");
    assert.deepEqual(pending[0].args, { trackId: track.id, manualPath: null });
    await act(async () => state.retry());
    assert.equal(pending.length, 2);
    const second = { ...track, id: "two", path: "two.mp3" };
    await render(second, 121);
    assert.equal(pending[2].args.trackId, second.id);
    await act(async () => pending[0].resolve(null));
    await render(second, 122);
    assert.equal(pending.length, 3);
    await act(async () => pending[2].resolve(sidecar));
    assert.equal(state.document.sourceId, sidecar.source_id);
    assert.equal(JSON.parse(localStorage.getItem("zone-local-lyrics-v1")).cache.two.duration, 122);
    await act(async () => pending[1].resolve({ ...sidecar, source_id: "one.lrc" }));
    assert.equal(state.document.sourceId, sidecar.source_id);
    await render(second, 123);
    assert.equal(pending.length, 4, "completed reads never mask changes on disk");
    await act(async () => pending[3].reject(new Error("read failed")));
    assert.equal(state.status, "error");
    await render(second, 124);
    assert.equal(pending.length, 5, "failed reads must be released");
    await act(async () => pending[4].resolve(sidecar));
    assert.equal(state.status, "ready");
    assert.equal(searches, 0);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const key of ["window", "document", "localStorage", "lyricsFixture", "IS_REACT_ACT_ENVIRONMENT"]) delete globalThis[key];
  }
});

test("remote cache expires genuine misses and rejects invalid clocks", () => {
  const now = 1000000000;
  assert.equal(isLyricsRemoteCacheFresh({ updatedAt: now - LYRICS_NEGATIVE_CACHE_TTL_MS }, now), false);
  assert.equal(isLyricsRemoteCacheFresh({ updatedAt: now - LYRICS_NEGATIVE_CACHE_TTL_MS + 1 }, now), true);
  assert.equal(isLyricsRemoteCacheFresh({ updatedAt: now - LYRICS_POSITIVE_CACHE_TTL_MS, autoSourceId: "source" }, now), false);
  assert.equal(isLyricsRemoteCacheFresh({ updatedAt: now + 1 }, now), false);
  assert.equal(isLyricsRemoteCacheFresh({ updatedAt: NaN }, now), false);
});

test("real lyrics hook retries expired misses, provider errors and broken cached candidates", async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: "https://zone.test" });
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, localStorage: dom.window.localStorage, IS_REACT_ACT_ENVIRONMENT: true });
  let root, state, searches = 0;
  globalThis.lyricsFixture = { search: () => { searches++; return { candidates: [], errors: [], outcomes: [] }; }, source: () => { throw Error("来源暂不可用"); } };
  function Fixture() { state = useLyrics(track, 120); return null; }
  async function mount() { root = createRoot(document.getElementById("root")); await act(async () => { root.render(React.createElement(Fixture)); }); }
  async function unmount() { await act(() => root.unmount()); }
  try {
    await mount(); assert.equal(searches, 1); assert.equal(state.status, "missing"); await unmount();
    await mount(); assert.equal(searches, 1); await unmount();
    let saved = JSON.parse(localStorage.getItem("zone-local-lyrics-v1"));
    saved.remoteCache.one.updatedAt = Date.now() - LYRICS_NEGATIVE_CACHE_TTL_MS;
    localStorage.setItem("zone-local-lyrics-v1", JSON.stringify(saved));
    await mount(); assert.equal(searches, 2); await unmount();
    localStorage.clear();
    globalThis.lyricsFixture.search = () => { searches++; return { candidates: [], errors: [{ providerName: "QQ", message: "服务暂不可用" }], outcomes: [] }; };
    await mount(); assert.equal(state.status, "error"); assert.equal(localStorage.getItem("zone-local-lyrics-v1"), null); await unmount();
    await mount(); assert.equal(searches, 4); await unmount();
    saved.remoteCache.one = { ...saved.remoteCache.one, updatedAt: Date.now(), autoSourceId: "provider:qq:one", candidates: [candidate] };
    localStorage.setItem("zone-local-lyrics-v1", JSON.stringify(saved));
    globalThis.lyricsFixture.search = () => { searches++; return { candidates: [candidate], errors: [], outcomes: [] }; };
    await mount(); assert.equal(searches, 5); assert.equal(state.status, "error");
    assert.equal(JSON.parse(localStorage.getItem("zone-local-lyrics-v1")).remoteCache.one.updatedAt, saved.remoteCache.one.updatedAt);
    await unmount();
  } finally {
    dom.window.close();
    for (const key of ["window", "document", "localStorage", "lyricsFixture", "IS_REACT_ACT_ENVIRONMENT"]) delete globalThis[key];
  }
});

test("a verified same-path media revision refreshes lyrics without transferring a timing override to changed text", async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: "https://zone.test" });
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, localStorage: dom.window.localStorage, IS_REACT_ACT_ENVIRONMENT: true });
  const root = createRoot(document.getElementById("root"));
  let state, calls = 0;
  let source = { source_id: "embedded:one:first", origin: "embedded", format_hint: "lrc", label: "embedded", content: "[00:01.00]Original lyric", is_manual: false };
  globalThis.lyricsFixture = { local: (name, args) => {
    assert.equal(name, "load_local_lyrics");
    assert.deepEqual(args, {trackId: "one", manualPath: null});
    calls++;
    return source;
  }};
  function Fixture({item}) { state = useLyrics(item, 120); return null; }
  const render = item=>act(async()=>root.render(React.createElement(Fixture,{item})));
  try {
    await render({...track, sourceRevision:"rev-one"});
    assert.equal(state.document.sourceId, "embedded:one:first");
    await act(async()=> state.adjustTimingOffset(250));
    assert.equal(state.timingOffsetMs,250);
    // Neither title, artist, album, logical ID nor path changes. An
    // unrelated catalogue refresh returns a new object for this row too.
    await render({...track, sourceRevision:"rev-one"});
    assert.equal(calls,1);
    assert.equal(state.timingOffsetMs,250);
    source={...source,source_id:"embedded:one:changed",content:"[00:02.00]Changed lyric"};
    await render({...track, sourceRevision:"rev-two"});
    assert.equal(calls,2,"a verified local-content change must initiate a fresh lyric read");
    assert.equal(state.document.sourceId, "embedded:one:changed");
    assert.equal(state.timingOffsetMs,0,"different lyrics do not inherit another document's offset");
    // Return to exactly the earlier source: its own user offset remains.
    source={...source,source_id:"embedded:one:first",content:"[00:01.00]Original lyric"};
    await render({...track, sourceRevision:"rev-three"});
    assert.equal(calls,3);
    assert.equal(state.timingOffsetMs,250);
  } finally {
    await act(async()=>root.unmount());dom.window.close();
    for(const key of ["window","document","localStorage","lyricsFixture","IS_REACT_ACT_ENVIRONMENT"])delete globalThis[key];
  }
});

test("revision changes supersede old local reads, but unchanged source metadata shares in-flight reads", async () => {
  const dom=new JSDOM('<div id="root"></div>', {url:"https://zone.test"});
  Object.assign(globalThis,{window:dom.window,document:dom.window.document,localStorage:dom.window.localStorage,IS_REACT_ACT_ENVIRONMENT:true});
  const root=createRoot(document.getElementById("root")), pending=[];
  let state;
  globalThis.lyricsFixture={local:(name,args)=>{
    if(name==="select_lyrics_file")return "manual.lrc";
    assert.equal(name,"load_local_lyrics");
    return new Promise(resolve=>pending.push({args,resolve}));
  }};
  function Fixture({item,duration}) {state=useLyrics(item,duration);return null;}
  const render=(item,duration=120)=>act(async()=>root.render(React.createElement(Fixture,{item,duration})));
  const source=(id,text,manual=false)=>({source_id:id,origin:manual?"manual":"embedded",format_hint:"lrc",label:id,content:"[00:01.00]"+text,is_manual:manual});
  const rev1={...track,sourceRevision:"rev-one"}, rev2={...track,sourceRevision:"rev-two"};
  try{
    await render(rev1);
    await render({...rev1},121);
    assert.equal(pending.length,1,"a new catalogue object at the same revision shares an in-flight read");
    await render(rev2,121);
    assert.equal(pending.length,2,"the changed revision does not share the obsolete read");
    await act(async()=>pending[1].resolve(source("embedded:new","latest")));
    assert.equal(state.document.sourceId,"embedded:new");
    await act(async()=>pending[0].resolve(source("embedded:old","obsolete")));
    assert.equal(state.document.sourceId,"embedded:new");
    await act(async()=>state.selectFile());
    assert.equal(pending[2].args.manualPath,"manual.lrc");
    await act(async()=>pending[2].resolve(source("manual:same","manual lyric",true)));
    await act(async()=>state.adjustTimingOffset(250));
    await render({...rev2,sourceRevision:"rev-three"},121);
    assert.equal(pending[3].args.manualPath,"manual.lrc");
    await act(async()=>pending[3].resolve(source("manual:same","manual lyric",true)));
    assert.equal(state.timingOffsetMs,250,"explicit binding and its unchanged text keep the user offset");
    assert.equal(JSON.parse(localStorage.getItem("zone-local-lyrics-v1")).bindings.one,"manual.lrc");
    await render({...rev2,path:"renamed.mp3",sourceRevision:"rev-four"},121);
    assert.equal(pending[4].args.manualPath,"manual.lrc");
    await act(async()=>pending[4].resolve(source("manual:same","manual lyric",true)));
    assert.equal(state.timingOffsetMs,250);
    // A new recording at the same pathname cannot reuse a binding or read
    // issued under a distinct logical track ID.
    await render({...rev2,id:"two",path:"renamed.mp3",sourceRevision:"rev-four"},121);
    assert.equal(pending[5].args.trackId,"two");
    assert.equal(pending[5].args.manualPath,null);
    await act(async()=>pending[5].resolve(source("embedded:two","different recording")));
    assert.equal(state.document.sourceId,"embedded:two");
    assert.equal(state.timingOffsetMs,0);
  }finally{
    await act(async()=>root.unmount());dom.window.close();
    for(const key of ["window","document","localStorage","lyricsFixture","IS_REACT_ACT_ENVIRONMENT"])delete globalThis[key];
  }
});

import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";

await build({ entryPoints:["src/hooks/useQuickplayPinLabels.ts"], outfile:".tmp/quickplay-label-tests/hook.js",
  bundle:true,packages:"external",format:"esm",platform:"browser",logLevel:"silent" });
const {useQuickplayPinLabels}=await import("../.tmp/quickplay-label-tests/hook.js");

const h=React.createElement;
const pin=id=>({id:"track:"+id,kind:"track",targetId:id,createdAt:1});
const deferred=()=>{let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no});return {promise,resolve,reject}};
function setup(t){
  const dom=new JSDOM('<body><div id="root"></div></body>');
  globalThis.window=dom.window;globalThis.document=dom.window.document;globalThis.IS_REACT_ACT_ENVIRONMENT=true;
  const root=createRoot(document.getElementById("root")), requests=[];
  const read=ids=>{const p=deferred();requests.push({ids,...p});return p.promise};
  let result;
  function Probe({enabled,pins,tracks,saved}){
    result=useQuickplayPinLabels(enabled,pins,tracks,saved,read);return null;
  }
  const render=async(enabled,pins,tracks,saved)=>act(async()=>root.render(h(React.StrictMode,null,h(Probe,{enabled,pins,tracks,saved}))));
  t.after(async()=>{await act(async()=>root.unmount());dom.window.close()});
  return {render,requests,labels:()=>result.labels,loading:()=>result.loading};
}

test("label reads are pinned, unavailable, authorized, deduplicated and ignored when displaced",async t=>{
  const env=setup(t), empty=new Map(), a=pin("a"),b=pin("b"),visible=pin("visible");
  const tracks=new Map([["visible",{id:"visible"}]]);
  // The view uses the existing writer's committed identity marker, not an
  // unsaved optimistic pin or an arbitrary available track.
  await env.render(true,[a,b,visible],tracks,'["a","visible"]');
  assert.equal(env.requests.length,1);
  assert.deepEqual(env.requests[0].ids,["a"]);
  assert.equal(env.loading(),true);
  await env.render(true,[visible,b,a],tracks,'["a","visible"]');
  assert.equal(env.requests.length,1,"reordering and StrictMode must not duplicate same-key pending reads");
  await env.render(true,[a,b,visible],tracks,'["a","b","visible"]');
  assert.deepEqual(env.requests.map(r=>r.ids),[["a"],["a","b"]]);
  // The older response completes after the authorized set changed.
  await act(async()=>env.requests[0].resolve([{id:"a",title:"stale",artist:"old"}]));
  assert.equal(env.labels().size,0);
  await act(async()=>env.requests[1].resolve([{id:"a",title:"fresh",artist:"author"},{id:"b",title:null,artist:null},
    {id:"unauthorized",title:"must not be shown",artist:""}]));
  assert.equal(env.labels().get("a").title,"fresh");
  assert.equal(env.labels().get("b").title,null,"explicitly absent durable row is distinct from no response");
  assert.equal(env.labels().has("unauthorized"),false);
  await env.render(true,[a,b,visible],new Map([...tracks,["a",{id:"a"}],["b",{id:"b"}]]),'["a","b","visible"]');
  assert.equal(env.labels().size,0);assert.equal(env.requests.length,2);
  await env.render(false,[a,b,visible],tracks,'["a","b","visible"]');
  assert.equal(env.requests.length,2,"hidden Quickplay has no reader");
  await env.render(true,[a,b,visible],tracks,'["a","b","visible"]');
  assert.equal(env.requests.length,3,"when unavailable again after returning, read fresh metadata");
  await act(async()=>env.requests[2].reject(Error("unavailable")));
  assert.equal(env.labels().size,0);assert.equal(env.loading(),false,"failure is not a false unknown track row");
});

test("a pending response from a previous outage cannot be reused after a real availability cycle",async t=>{
  const env=setup(t), a=pin("a"), empty=new Map();
  await env.render(true,[a],empty,'["a"]');
  assert.equal(env.requests.length,1);
  await env.render(true,[a],new Map([["a",{id:"a"}]]),'["a"]');
  await env.render(true,[a],empty,'["a"]');
  assert.equal(env.requests.length,2);
  await act(async()=>env.requests[0].resolve([{id:"a",title:"old",artist:"old"}]));
  assert.equal(env.labels().size,0);
  await act(async()=>env.requests[1].resolve([{id:"a",title:"current",artist:"current"}]));
  assert.equal(env.labels().get("a").title,"current");
});

test("an explicit unpin invalidates its outstanding label read before the debounced save completes",async t=>{
  const env=setup(t), a=pin("a"),b=pin("b"),empty=new Map();
  await env.render(true,[a,b],empty,'["a","b"]');
  assert.deepEqual(env.requests[0].ids,["a","b"]);
  // The persisted authorization still contains a, but current pins don't.
  await env.render(true,[b],empty,'["a","b"]');
  assert.deepEqual(env.requests[1].ids,["b"]);
  await act(async()=>env.requests[0].resolve([{id:"a",title:"removed",artist:"old"},{id:"b",title:"stale",artist:"old"}]));
  assert.equal(env.labels().has("a"),false);
  assert.equal(env.labels().has("b"),false);
  await act(async()=>env.requests[1].resolve([{id:"b",title:"retained",artist:"actual"}]));
  await env.render(true,[b],empty,'["b"]');
  assert.equal(env.requests.length,2,"save completion must not re-fetch unchanged current request");
  assert.equal(env.labels().has("a"),false);
  assert.equal(env.labels().get("b").title,"retained");
});

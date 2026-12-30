import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { isDocumentVisible } from '../.tmp/visualizer-tests/utils/visualizerBus.js';

await build({ entryPoints: ['src/hooks/useNativeWindowVisibility.ts'], outfile: '.tmp/native-visibility/hook.js', bundle: true, packages: 'external', format: 'esm', platform: 'browser', logLevel: 'silent', plugins: [{ name: 'native', setup(builder) {
  builder.onResolve({filter:/^@tauri-apps\/api\/core$/},()=>({path:'core',namespace:'fixture'}));
  builder.onResolve({filter:/^@tauri-apps\/api\/event$/},()=>({path:'event',namespace:'fixture'}));
  builder.onLoad({filter:/^event$/,namespace:'fixture'},()=>({contents:'export const listen = (...args) => globalThis.__listen(...args);',loader:'js'}));
  builder.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:'export const isTauri=()=>true; export const invoke=(_cmd,options)=>globalThis.__nativeWindowQuery(options);',loader:'js'}));
} }] });
const { useNativeWindowVisibility } = await import('../.tmp/native-visibility/hook.js');
test('native visibility stops visible WebView activity, avoids overlapping queries and cleans late results', async () => {
  const dom = new JSDOM('<div id="root"></div>', {pretendToBeVisual:true});
  Object.assign(globalThis,{window:dom.window,document:dom.window.document,IS_REACT_ACT_ENVIRONMENT:true});
  const intervals=new Map(), timers=new Map(), listeners=new Set();
  let sequence=0,events=0,queries=0;
  window.setTimeout=(callback, delay)=>{timers.set(++sequence,{callback,delay});return sequence;};
  window.clearTimeout=id=>timers.delete(id);
  globalThis.__listen=async(name, handler)=>{
    assert.ok(['tauri://resize', 'zone://window-show-changed'].includes(name));
    listeners.add(handler);
    return ()=>listeners.delete(handler);
  };
  window.setInterval=callback=>{intervals.set(++sequence,callback);return sequence;};window.clearInterval=id=>intervals.delete(id);
  document.addEventListener('zone-window-visibility',()=>events++);
  globalThis.__nativeWindowQuery=async()=>{queries++;return true;};
  function Fixture(){useNativeWindowVisibility();return null;}
  const root=createRoot(document.getElementById('root'));
  const tick=async()=>act(async()=>window.dispatchEvent(new window.Event("focus")));
  const flush=async()=>act(async()=>{
    const batch=[...timers.values()];timers.clear();for(const {callback} of batch)callback();
  });
  try {
    await act(()=>root.render(React.createElement(React.StrictMode,null,React.createElement(Fixture))));
    assert.equal(intervals.size,0);
    assert.equal(timers.size,0);
    assert.equal(queries,1);
    assert.equal(listeners.size,2);
    assert.equal(isDocumentVisible(),true);
    for(let i=0;i<30;i++) for(const listener of listeners)listener();
    assert.equal(timers.size,1);
    await flush();
    assert.equal(queries,2,"resize bursts collapse into one native query");
    globalThis.__nativeWindowQuery=async()=>{throw Error("not ready");};
    await tick();
    assert.equal(timers.size,1,"temporary host failure is retried");
    globalThis.__nativeWindowQuery=async()=>true;await flush();
    assert.equal(timers.size,0);
    const requests=[];
    let visible=false;
    globalThis.__nativeWindowQuery=({idle})=>{requests.push(idle);return Promise.resolve(visible);};
    await tick();
    assert.deepEqual([...timers.values()].map(t=>t.delay),[15000]);
    visible=true;await tick();
    assert.equal(timers.size,0,'rapid restore cancels the idle request');
    visible=false;await tick();await tick();
    assert.deepEqual(requests,[false,false,false,false]);
    assert.equal(timers.size,1,'repeated hidden notifications keep one deadline');
    const count=events;
    await flush();
    assert.deepEqual(requests,[false,false,false,false,true]);
    assert.equal(events,count,'the delayed recheck never wakes a hidden canvas');
    assert.equal(timers.size,0,'idle policy needs no polling');
    visible=true;await tick();visible=false;await tick();
    assert.equal(requests.at(-1),false,'returning to the foreground resets the grace period');
    assert.equal(document.visibilityState,'visible');assert.equal(isDocumentVisible(),false);
    const previous=events;await tick();assert.equal(events,previous,'unchanged visibility does not trigger rendering');
    let finish,calls=0;globalThis.__nativeWindowQuery=()=>{calls++;return new Promise(resolve=>finish=resolve);};
    await tick();await tick();assert.equal(calls,1,'in-flight native reads are not duplicated');
    globalThis.__nativeWindowQuery=async()=>{calls++;return false;};
    await act(async()=>finish(true));
    assert.equal(calls,2,"a visibility change during the first request is not lost");
    assert.equal(isDocumentVisible(),false);
    globalThis.__nativeWindowQuery=()=>new Promise(resolve=>finish=resolve);
    await tick();
    const finalEvents=events;
    await act(()=>root.unmount());assert.equal(intervals.size,0);
    assert.equal(listeners.size,0);
    assert.equal(timers.size,0);
    finish(true);await Promise.resolve();assert.equal(events,finalEvents);assert.equal(document.documentElement.dataset.zoneWindowVisible,undefined);
  } finally {
    dom.window.close();for(const key of ['window','document','IS_REACT_ACT_ENVIRONMENT','__nativeWindowQuery','__listen'])delete globalThis[key];
  }
});

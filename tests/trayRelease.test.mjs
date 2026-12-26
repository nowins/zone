import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";

await build({
  stdin: { contents: `
    export { useTrayRelease } from "./src/hooks/useTrayRelease";
    export { closedToTray } from "./src/hooks/useNativeWindowVisibility";
    export { bindNative, suspendNativeEvents } from "./src/app/nativeEvents";
    export { invoke, hasViewRequests, suspendViewRequests } from "./src/app/viewRequests";
    export { startLibraryRestore, musicGetLibrarySnapshot } from "./src/app/musicLibraryApi";
    export { WINDOW_VISIBILITY_EVENT } from "./src/utils/visualizerBus";
  `, resolveDir: process.cwd() },
  outfile: ".tmp/tray-tests/view.mjs", bundle: true, format: "esm", platform: "browser", external: ["react"],
});
const { useTrayRelease, closedToTray, WINDOW_VISIBILITY_EVENT, bindNative, suspendNativeEvents,
  invoke, hasViewRequests, suspendViewRequests, startLibraryRestore,
  musicGetLibrarySnapshot } = await import("../.tmp/tray-tests/view.mjs");

test("resume overlaps one snapshot read with app load and retries never see stale results", async () => {
  let calls = 0, finish;
  globalThis.window = { __TAURI_INTERNALS__: {
    invoke: async command => {
      assert.equal(command, "music_get_library_snapshot");
      const revision = ++calls;
      if (revision === 1) await new Promise(resolve => { finish = resolve; });
      if (revision === 3) throw Error("read failed");
      return { libraryRevision: revision };
    },
  } };
  try {
    startLibraryRestore();
    startLibraryRestore();
    assert.equal(calls, 1);
    assert.equal(suspendViewRequests(), null);
    const snapshot = musicGetLibrarySnapshot();
    finish();
    assert.deepEqual(await snapshot, { libraryRevision: 1 });
    assert.equal(hasViewRequests(), false);
    assert.deepEqual(await musicGetLibrarySnapshot(), { libraryRevision: 2 });
    startLibraryRestore();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(hasViewRequests(), false);
    await assert.rejects(musicGetLibrarySnapshot(), /read failed/);
    assert.deepEqual(await musicGetLibrarySnapshot(), { libraryRevision: 4 });
  } finally { delete globalThis.window; }
});

test("a cancelled consumer cannot orphan host data and rollback releases queued requests once", async () => {
  const calls = [];
  let finish;
  globalThis.window = { __TAURI_INTERNALS__: {
    invoke: async command => {
      calls.push(command);
      if (command === "metadata") throw Error("unavailable");
      if (command === "lyrics") await new Promise(resolve => { finish = resolve; });
      return command;
    },
  } };
  try {
    const raw = invoke("lyrics");
    assert.equal(await Promise.race([raw, Promise.resolve("cancelled")]), "cancelled");
    assert.equal(suspendViewRequests(), null);
    finish();
    assert.equal(await raw, "lyrics");
    const resume = suspendViewRequests();
    assert.ok(resume);
    assert.equal(suspendViewRequests(), null);
    const cover = invoke("cover");
    await Promise.resolve();
    assert.deepEqual(calls, ["lyrics"]);
    resume(); resume();
    assert.equal(await cover, "cover");
    await assert.rejects(invoke("metadata"), /unavailable/);
    assert.deepEqual(calls, ["lyrics", "cover", "metadata"]);
    assert.equal(hasViewRequests(), false);
  } finally { delete globalThis.window; }
});

test("the application removes old native listeners and reinstalls only live hooks on rollback", async () => {
  const bound = new Set();
  let listeners = 0;
  const register = () => bindNative(async () => {
    const id = ++listeners;
    bound.add(id);
    return async () => { await Promise.resolve(); bound.delete(id); };
  });
  const first = await register(), second = await register();
  const resume = await suspendNativeEvents();
  assert.equal(bound.size, 0);
  first();
  const third = await register();
  assert.equal(bound.size, 0);
  await resume();
  assert.deepEqual([...bound], [3,4]);
  second(); third();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(bound.size, 0);
});

test("only an uninterrupted explicit tray close can retire a clean, unchanged view", async () => {
  const dom = new JSDOM('<div id="root"></div>', { url:"https://zone.test" });
  const { window } = dom, { document } = window;
  Object.assign(globalThis,{window,document,IS_REACT_ACT_ENVIRONMENT:true});
  const root = createRoot(document.getElementById("root"));
  const timers = new Map(), released=[];
  let ticket=0, clean=true, flush=async()=>{};
  window.setTimeout = (fn,ms) => { timers.set(++ticket,{fn,ms}); return ticket; };
  window.clearTimeout = id => timers.delete(id);
  const source = { key:"a", releaseView: async scene => {released.push(scene);} };
  const latest = () => clean ? { source, flush, snapshot: () => "saved" } : null;
  const previousRelease = { current: null };
  function Fixture() { useTrayRelease(latest, previousRelease); return null; }
  const visible = value => {
    document.documentElement.dataset.zoneWindowVisible = String(value);
    document.dispatchEvent(new window.Event(WINDOW_VISIBILITY_EVENT));
  };
  const run = async () => {
    const jobs = [...timers.values()];
    timers.clear();
    jobs.forEach(job=>job.fn());
    await new Promise(resolve=>setImmediate(resolve));
  };
  try {
    await act(async()=>root.render(React.createElement(React.StrictMode,null,React.createElement(Fixture))));
    visible(false);
    assert.equal(timers.size,0,"minimize and ordinary hidden states leave the view alive");
    closedToTray();
    closedToTray();
    assert.equal(timers.size,1);
    assert.equal([...timers.values()][0].ms,30000);
    // A new document should absorb short return trips, without penalizing a
    // long background session or a system clock that moved backwards.
    for (const [age,delay] of [[5000,60000],[179000,60000],[181000,30000],[-10000,30000]]) {
      previousRelease.current=Date.now()-age;
      closedToTray();
      assert.equal(timers.size,1);
      assert.equal([...timers.values()][0].ms,delay);
    }
    previousRelease.current=null;
    closedToTray();
    visible(true);
    assert.equal(timers.size,0);
    visible(false);
    for (const node of ['<div aria-modal="true"></div>','<div class="quick-pins-grid editing"></div>',
      '<div class="now-fullscreen"></div>','<div role="dialog"></div>','<div class="is-drop-target"></div>']) {
      document.body.insertAdjacentHTML("beforeend",node);
      closedToTray();
      await run();
      document.body.lastElementChild.remove();
    }
    clean=false;
    closedToTray(); await run();
    clean=true;
    for (const during of [
      ()=>{throw Error("writer rejected");},
      ()=>{source.key="b";},
      ()=>{visible(true);visible(false);},
      ()=>{clean=false;},
    ]) {
      flush=async()=>during();
      closedToTray();await run();
    }
    assert.deepEqual(released,[]);
    clean=true;flush=async()=>{};
    let reply;
    window.__TAURI_INTERNALS__ = { invoke: () => new Promise(resolve => { reply = resolve; }) };
    const pending = invoke("request_lyrics_provider");
    closedToTray(); await run();
    assert.deepEqual(released,[]);
    assert.equal(timers.size,1);
    assert.equal([...timers.values()][0].ms,500);
    visible(true);
    reply("index"); await pending;
    await run();
    assert.deepEqual(released,[],"the delayed retry must not destroy a reopened window");
    visible(false);
    const next = invoke("music_allow_covers");
    closedToTray();await run();
    assert.deepEqual(released,[]);
    reply([]); await next;
    await run();
    assert.deepEqual(released,["saved"]);
    closedToTray();
  } finally {
    await act(async()=>root.unmount());
    assert.equal(timers.size,0);
    dom.window.close();
    for (const key of ["window","document","IS_REACT_ACT_ENVIRONMENT"]) delete globalThis[key];
  }
});

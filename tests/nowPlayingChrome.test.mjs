import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { AudioLines } from "lucide-react";

// Let React detect modern input events against a DOM before it is imported.
const bootstrap = new JSDOM('<body></body>');
globalThis.window = bootstrap.window;
globalThis.document = bootstrap.window.document;
const { createRoot } = await import("react-dom/client");
bootstrap.window.close();

// Isolate media/network leaves while exercising the real view, queue and controls.
const leaves = {
  NowPlayingMosaicCanvas: `import React from 'react'; export function NowPlayingMosaicCanvas({isPlaying}) { return React.createElement('canvas', {'data-mosaic-playing':String(isPlaying)}); }`,
  NowPlayingArtistCanvas: `import React,{useEffect} from 'react'; export function NowPlayingArtistCanvas({onOpaqueChange}) { useEffect(()=>{window.artistOpaqueChange=onOpaqueChange;return()=>{delete window.artistOpaqueChange;};},[onOpaqueChange]); return React.createElement('canvas'); }`,
  AudioGlowCanvas: "export function AudioGlowCanvas() { window.countGlowRender?.(); return null; }",
  Cover: `import React from 'react'; export function Cover() { return React.createElement('div', {className:'mini-cover'}); }`,
  LyricsStage: "export function LyricsStage() { return null; }",
  useLyrics: "export function useLyrics() { return {}; }",
  useNowPlayingFullscreen: "export function useNowPlayingFullscreen() { return {active:false, pending:false, toggle(){}}; }",
};
await build({ stdin: { contents: `export { NowPlayingView } from './src/views/NowPlayingView';
export { NOW_PLAYING_MOTION } from './src/motion/tokens';`, loader: "ts", resolveDir: process.cwd() }, outfile: ".tmp/now-chrome-tests/view.js",
  bundle: true, packages: "external", format: "esm", platform: "browser", logLevel: "silent",
  plugins: [{ name: "media-leaves", setup(build) {
    build.onResolve({ filter: /\/(NowPlayingMosaicCanvas|NowPlayingArtistCanvas|AudioGlowCanvas|Cover|LyricsStage|useLyrics|useNowPlayingFullscreen)$/ }, args => ({ path: args.path.split("/").at(-1), namespace: "media-leaf" }));
    build.onLoad({ filter: /.*/, namespace: "media-leaf" }, args => ({ contents: leaves[args.path], resolveDir: process.cwd() }));
  } }],
});
const { NowPlayingView, NOW_PLAYING_MOTION } = await import("../.tmp/now-chrome-tests/view.js");
const tracks = Array.from({ length: 14 }, (_, i) => ({ id: String(i), title: `歌曲 ${i + 1}`, artist: `艺术家 ${i + 1}`, album: "专辑", path: String(i), duration: 300 }));

async function fixture(queue = tracks, { settle = true } = {}) {
  const dom = new JSDOM('<body><div id="root"></div></body>', { pretendToBeVisual: true });
  for (const key of ["window", "document", "HTMLElement", "Element", "Node"]) globalThis[key] = dom.window[key];
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  let time = 0, nextId = 0, hidden = false;
  const timers = new Map();
  const errors = [];
  window.addEventListener("error", event => errors.push(event.error));
  window.setTimeout = (fn, delay) => { const id = ++nextId; timers.set(id, { fn, at: time + delay }); return id; };
  window.clearTimeout = id => timers.delete(id);
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  Object.defineProperty(document, "hidden", { get: () => hidden });
  const root = createRoot(document.getElementById("root"));
  const noop = () => {};
  const played = [];
  let props = { track: tracks[0], tracks: queue, queue, isPlaying: true, playbackClock: () => 10,
    progress: 10, duration: 300, shuffle: false, repeat: "off", isFavorite: false, volume: 0.5,
    onBack: noop, onPlay: entry => played.push(entry.trackId), onPlayPause: noop, onToggleFavorite: noop,
    onPrevious: noop, onNext: noop, onSeek: noop, onShuffle: noop, onRepeat: noop, onVolume: noop, onSaveQueueAsPlaylist: noop };
  let source;
  const render = async patch => {
    props = { ...props, ...patch };
    if (source !== props.queue) {
      source = props.queue;
      props.collectionIndex = { trackById: new Map(source.map(item => [item.id, item])) };
      props.queueEntries = source.map((item,index)=>({entryId:item.id+'-'+index,trackId:item.id}));
    }
    props.activeQueueEntryId=props.queueEntries.find(item=>item.trackId===props.track?.id)?.entryId??null;
    await act(() => root.render(React.createElement(React.StrictMode, null, React.createElement(NowPlayingView, props))));
  };
  const advance = async ms => act(() => {
    const end = time + ms;
    while (true) {
      const next = [...timers].sort((a, b) => a[1].at - b[1].at).find(([, timer]) => timer.at <= end);
      if (!next) break;
      time = next[1].at; timers.delete(next[0]); next[1].fn();
    }
    time = end;
  });
  const event = async (element, type, data = {}) => act(() => element.dispatchEvent(
    type === "keydown" ? new window.KeyboardEvent(type, { bubbles: true, ...data }) : new window.MouseEvent(type, { bubbles: true, ...data })));
  const stage = () => document.querySelector(".now-playing-stage");
  const isIdle = () => stage().classList.contains("chrome-immersive");
  await render({});
  if (settle) await advance(NOW_PLAYING_MOTION.nowStage);
  return { render, advance, event, stage, isIdle, played,
    async visibility(value) { hidden = value; await act(() => document.dispatchEvent(new window.Event("visibilitychange"))); },
    async close() { await act(() => root.unmount()); assert.equal(timers.size, 0, "unmount clears idle and entrance timers"); assert.deepEqual(errors, []); dom.window.close(); },
  };
}

test("an opaque artist photo sleeps the covered mosaic while preserving music and chrome state", async () => {
  const env = await fixture();
  try {
    assert.equal(document.querySelector('[data-mosaic-playing]').dataset.mosaicPlaying, "true");
    await act(() => window.artistOpaqueChange(true));
    assert.equal(document.querySelector('[data-mosaic-playing]').dataset.mosaicPlaying, "false");
    assert.equal(env.stage().classList.contains("wall-playing"), true);
    assert.deepEqual(env.played, []);
    await act(() => window.artistOpaqueChange(false));
    assert.equal(document.querySelector('[data-mosaic-playing]').dataset.mosaicPlaying, "true");
  } finally { await env.close(); }
});

test("the stage stays awake through the last tile even without a canvas callback", async () => {
  const env = await fixture(tracks, { settle: false });
  try {
    await env.advance(1699);
    assert.equal(env.stage().classList.contains("stage-entering"), true);
    assert.equal(env.isIdle(), false);
    await env.advance(1);
    assert.equal(env.stage().classList.contains("stage-entering"), false);
    await env.advance(4999);
    assert.equal(env.isIdle(), false);
    await env.advance(1);
    assert.equal(env.isIdle(), true);
  } finally { await env.close(); }
});

test("idle chrome becomes inert, wakes from document keys and preserves the mounted queue", async () => {
  const env = await fixture();
  try {
    const panel = document.querySelector(".now-side-panel");
    const list = panel.querySelector(".now-panel-tracks");
    list.scrollTop = 120;
    await env.advance(4999); assert.equal(env.isIdle(), false);
    await env.advance(1); assert.equal(env.isIdle(), true);
    for (const selector of [".now-back", ".now-side-panel", ".now-transport"]) assert.equal(document.querySelector(selector).hasAttribute("inert"), true);
    await env.event(document.body, "keydown", { key: "Tab" });
    assert.equal(env.isIdle(), false);
    assert.equal(document.querySelector(".now-side-panel"), panel, "waking must not remount or replay the panel entrance");
    assert.equal(list.scrollTop, 120);
    assert.equal(panel.hasAttribute("inert"), false);
    const rows = [...panel.querySelectorAll(".now-panel-upcoming button")];
    assert.deepEqual(rows.map(row => row.querySelector("strong").textContent), tracks.map(track => track.title));
    await env.event(rows[6], "click"); assert.deepEqual(env.played, ["6"]);
    await env.render({ track: tracks[6] });
    assert.equal(rows[6].getAttribute("aria-current"), "true");
    await env.advance(5000); assert.equal(env.isIdle(), true);
    await env.event(env.stage(), "mousemove"); assert.equal(env.isIdle(), false);
  } finally { await env.close(); }
});

test("large playback queues preserve position, focus and cursor-only actions with bounded DOM", async () => {
  for (const size of [59, 429, 10000, 100000]) {
    const queue = Array.from({ length: size }, (_, i) => ({ ...tracks[0], id: String(i), title: "歌曲 " + i }));
    const start = performance.now();
    const env = await fixture(queue);
    try {
      const list = document.querySelector(".now-panel-tracks");
      const rows = () => [...list.querySelectorAll("button")];
      const button = i => list.querySelector(`[aria-posinset="${i + 1}"] button`);
      const current = Math.floor(size / 2);
      assert.ok(rows().length <= 20);
      console.log(`queue ${size}: ${rows().length} buttons, ${list.querySelectorAll("*").length} nodes, ${(performance.now()-start).toFixed(1)}ms including fixture`);
      assert.equal(button(0).parentElement.getAttribute("aria-setsize"), String(size));
      const focused = button(4);
      await act(() => focused.focus());
      list.scrollTop = current * 56;
      await env.event(list, "scroll");
      assert.equal(document.activeElement, focused);
      assert.ok(button(3) && button(5), "Tab and Shift+Tab can reach adjacent items");
      assert.equal(button(current).querySelector("strong").textContent, queue[current].title);
      const scroll = list.scrollTop;
      await env.render({ track: queue[current] });
      assert.equal(list.scrollTop, scroll);
      assert.equal(button(current).getAttribute("aria-current"), "true");
      await env.render({ track: queue[size - 2] });
      assert.ok(list.scrollTop > scroll);
      assert.equal(button(size - 2).getAttribute("aria-current"), "true");
      assert.equal(document.activeElement, focused, "a source change never steals keyboard focus");
      assert.ok(rows().length <= 24);
      const calls = [];
      await env.render({ onPlay: (...args) => calls.push(args) });
      await env.event(button(size - 1), "click");
      assert.deepEqual(calls[0][0], {entryId:queue[size-1].id+'-'+(size-1),trackId:queue[size-1].id});
      assert.equal(calls[0].length, 1, "queue click sends only the selected item, not a rewritten 100000-item source");
    } finally { await env.close(); }
  }
});

test("music clock notifications update the progress bar without traversing the stage", async () => {
  const env = await fixture();
  let value = 10, renders = 0;
  const observers = new Set();
  const progress = { read: () => value, subscribe: fn => { observers.add(fn); return () => observers.delete(fn); } };
  try {
    await env.render({ progress });
    window.countGlowRender = () => renders++;
    for (value = 11; value <= 15; value++) await act(() => { for (const notify of observers) notify(); });
    assert.match(document.querySelector(".zune-progress").textContent, /0:15/);
    assert.equal(renders, 0);
  } finally { await env.close(); }
  assert.equal(observers.size, 0);
});

test("progress sleeps only after the transport dissolve and wakes on the current position", async () => {
  const env = await fixture();
  const observers = new Set();
  let value = 10;
  const progress = { read: () => value, subscribe: fn => { observers.add(fn); return () => observers.delete(fn); } };
  const finish = async (el, propertyName) => {
    const event = Object.assign(new window.Event("transitionend", { bubbles: true }), { propertyName });
    await act(() => el.dispatchEvent(event));
  };
  try {
    await env.render({ progress });
    const transport = document.querySelector(".now-transport");
    const range = transport.querySelector(".zune-progress input");
    await env.advance(5000);
    await finish(range, "opacity");
    await finish(transport, "transform");
    assert.equal(observers.size, 1, "keep updating through the visible fade");
    await finish(transport, "opacity");
    assert.equal(observers.size, 0);
    value = 85;
    assert.equal(range.value, "10");
    await env.event(document.body, "keydown", { key: "Tab" });
    assert.equal(transport.querySelector(".zune-progress input"), range);
    assert.equal(range.value, "85");
    await finish(transport, "opacity");
    assert.equal(observers.size, 1, "a late end event cannot put an active display to sleep");
  } finally { await env.close(); }
  assert.equal(observers.size, 0);
});

test("progress updates reuse long queue elements while handlers keep current playback behavior", async () => {
  let iconRenders = 0;
  const original = AudioLines.render;
  AudioLines.render = (...args) => { iconRenders++; return original(...args); };
  const queue = Array.from({ length: 300 }, (_, i) => ({ ...tracks[0], id: String(i), title: "歌曲 " + i }));
  const env = await fixture(queue);
  try {
    const rows = [...document.querySelectorAll('.now-panel-upcoming button')];
    assert.ok(rows.length <= 24, `mounted ${rows.length} buttons for a 300-row queue`);
    const calls = [];
    iconRenders = 0;
    for (let progress = 20; progress < 25; progress++) await env.render({ progress,
      onPlay: (...args) => calls.push([progress, args[0].trackId, args.length]), onPlayPause: () => calls.push([progress, "pause"]) });
    assert.equal(iconRenders, 0, "the queue is not reconciled for clock ticks or new callback identities");
    await env.event(rows[6], "click");
    assert.deepEqual(calls[0], [24, "6", 1], "a cached row calls the latest cursor-only playback handler");
    await env.event(rows[0], "click");
    assert.deepEqual(calls[1], [24, "pause"]);
    await env.render({ track: queue[6] });
    assert.equal(rows[6].getAttribute('aria-current'), 'true');
    assert.equal(rows[0].getAttribute('aria-current'), null);
    await env.render({ queue: queue.slice(4, 12) });
    assert.deepEqual([...document.querySelectorAll('.now-panel-upcoming strong')].map(row => row.textContent), queue.slice(4, 12).map(item => item.title));
  } finally { await env.close(); AudioLines.render = original; }
});

test("pause, held pointers, keyboard focus and the save dialog keep controls available", async () => {
  const env = await fixture();
  try {
    await env.render({ isPlaying: false }); await env.advance(20000); assert.equal(env.isIdle(), false);
    await env.render({ isPlaying: true });
    await env.event(document.querySelector('.zune-volume input'), "pointerdown");
    await env.advance(12000); assert.equal(env.isIdle(), false, "a held slider must not disappear");
    await env.event(window, "pointerup");
    await env.advance(4999); assert.equal(env.isIdle(), false);
    await env.event(document.querySelector(".save-queue"), "click");
    await env.advance(20000); assert.equal(env.isIdle(), false);
    assert.ok(document.querySelector('[role="dialog"]'));
    await env.event(document.querySelector('.dialog-actions button[type="button"]'), "click");
    const back = document.querySelector(".now-back");
    await act(() => back.focus());
    await env.advance(10000); assert.equal(env.isIdle(), false, "keyboard focus survives the idle deadline");
    await act(() => back.blur());
    await env.advance(5000); assert.equal(env.isIdle(), true);
    await env.render({ isPlaying: false }); assert.equal(env.isIdle(), false, "external pause reveals controls immediately");
  } finally { await env.close(); }
});

test("visibility suspends the countdown and waking preserves an explicitly hidden queue", async () => {
  const env = await fixture();
  try {
    await env.advance(4000);
    await env.visibility(true); await env.advance(20000); assert.equal(env.isIdle(), false);
    await env.visibility(false); await env.advance(4999); assert.equal(env.isIdle(), false);
    await env.advance(1); assert.equal(env.isIdle(), true);
    await env.event(document.body, "keydown", { key: "Shift" });
    const toggle = document.querySelector('[title="隐藏正在播放列表"]');
    assert.ok(toggle);
    await env.event(toggle, "click");
    const exiting = document.querySelector(".now-side-panel");
    assert.equal(exiting.hasAttribute("inert"), true);
    assert.equal(exiting.getAttribute("aria-hidden"), "true");
    await env.advance(5000); await env.event(env.stage(), "mousemove");
    assert.ok(document.querySelector('[title="显示正在播放列表"]'));
    assert.ok(!document.querySelector('.now-side-panel[aria-hidden="false"]'));
  } finally { await env.close(); }
});

test("artist and album details are independent browsing actions", async () => {
  const env = await fixture();
  try {
    const opened = [];
    await env.render({ onOpenArtist: () => opened.push("artist"), onOpenAlbum: () => opened.push("album") });
    const relations = document.querySelectorAll(".now-entity-link");
    assert.equal(relations.length, 2);
    await env.event(relations[0], "click");
    await env.event(relations[1], "click");
    assert.deepEqual(opened, ["artist", "album"]);
    assert.deepEqual(env.played, []);
    assert.equal(document.querySelector('[aria-current="true"]').textContent.includes(tracks[0].title), true);
  } finally { await env.close(); }
});

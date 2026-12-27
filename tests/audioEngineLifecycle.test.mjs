import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";

// Bundle the hook and bus together so assertions read the sampler's actual slot.
await build({ stdin: { contents: `
  export { useAudioEngine } from "./src/hooks/useAudioEngine";
  export { openSpectrumDisplay, readSpectrum } from "./src/hooks/nativePlayback";
  export { getVisualizerFrame } from "./src/utils/visualizerBus";
`, resolveDir: process.cwd(), loader: "ts" }, outfile: ".tmp/audio-engine-tests/runtime.mjs",
  bundle: true, packages: "external", format: "esm", platform: "browser", logLevel: "silent" });
const { useAudioEngine, getVisualizerFrame, openSpectrumDisplay, readSpectrum } = await import("../.tmp/audio-engine-tests/runtime.mjs");

test("shared music sampler keeps one loop across browsing and sleeps on mute, hide, compact and reduced motion", async () => {
  const dom = new JSDOM('<div id="root"></div>');
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(document.getElementById("root"));
  const frames = new Map();
  const listeners = new Set();
  const commands = [];
  let nextId = 0;
  let hidden = false;
  let signal = true;
  let sourceCount = 0;
  let samples = 0;
  let phaseCancellation = false;
  const connections = [];
  const media = { matches: false, addEventListener: (_, callback) => listeners.add(callback),
    removeEventListener: (_, callback) => listeners.delete(callback) };
  window.matchMedia = () => media;
  window.__TAURI_INTERNALS__ = { invoke: async command => { commands.push(command); } };
  Object.defineProperty(document, "visibilityState", { get: () => hidden ? "hidden" : "visible" });
  Object.defineProperty(document, "hidden", { get: () => hidden });
  globalThis.requestAnimationFrame = window.requestAnimationFrame = callback => { frames.set(++nextId, callback); return nextId; };
  globalThis.cancelAnimationFrame = window.cancelAnimationFrame = id => frames.delete(id);
  window.AudioContext = class {
    state = "running";
    sampleRate = 48000;
    createAnalyser() {
      return { fftSize: 4096, get frequencyBinCount() { return this.fftSize / 2; }, channel: "mixed", connect(target) { connections.push([this, target]); }, disconnect() {},
        getByteFrequencyData(data) { samples++; data.fill(signal ? this.channel === 0 ? 200 : this.channel === 1 ? 90 : 130 : 0); },
        getByteTimeDomainData(data) { for (let i = 0; i < data.length; i++) data[i] = signal && !(phaseCancellation && this.channel === "mixed") ? 128 + Math.round(50 * Math.sin(i * 0.2)) : 128; },
      };
    }
    createMediaElementSource() { sourceCount++; return { kind: "media", connect(target) { connections.push([this, target]); }, disconnect() {} }; }
    createGain() { return { gain: { value: 1 }, connect(target) { connections.push([this, target]); }, disconnect() {} }; }
    createChannelSplitter() { return { connect(target, channel) { target.channel = channel; connections.push([this, target]); }, disconnect() {} }; }
  };
  const audioRef = { current: { currentTime: 1, volume: 0.5 } };
  const initial = { audioRef, volume: 0.5, progress: 1, isPlaying: true, activePlayback: { kind: "music" },
    activePlaybackSourceKey: "music:a", activeTrackId: "a", visualizerVisible: true };
  let engine;
  function Harness(props) { engine = useAudioEngine(props); return null; }
  const render = async (changes = {}) => act(() => root.render(React.createElement(React.StrictMode, null,
    React.createElement(Harness, { ...initial, ...changes }))));
  const step = () => { audioRef.current.currentTime += 0.016; const pending = [...frames.values()]; frames.clear(); pending.forEach(callback => callback()); };
  const assertSilent = () => {
    assert.equal(getVisualizerFrame().energy, 0);
    assert.ok(getVisualizerFrame().samples.every(value => value === 0));
    assert.ok(getVisualizerFrame().transients.every(value => value === 0));
    assert.ok(getVisualizerFrame().glowBands.every(value => value === 0));
  };
  try {
    await render();
    step();
    assert.equal(sourceCount, 1, "StrictMode does not reconnect the primary audio element");
    assert.equal(frames.size, 1);
    assert.ok(getVisualizerFrame().energy > 0, "the live signal reaches the bus outside now playing");
    assert.equal(getVisualizerFrame().glowBands.length, 40);
    assert.equal(getVisualizerFrame().glowBands[19], 200 / 255);
    assert.equal(getVisualizerFrame().glowBands[20], 90 / 255, "right spectrum is independent of left");
    assert.equal(connections.filter(([node]) => node.channelCount === 2).at(-1)[0].channelInterpretation, "speakers", "mono is upmixed before splitting");
    assert.ok(connections.some(([node, target]) => node.kind === "media" && target.channelCount === 2), "podcast output rewiring cannot disconnect the spectrum branch");
    const sampleCount = samples;
    const scheduledFrame = [...frames.keys()][0];
    await render({ page: "collection", progress: 2, volume: 0.6 });
    assert.equal(samples, sampleCount, "browsing, progress and audible volume updates preserve the current sampler");
    assert.equal([...frames.keys()][0], scheduledFrame);
    await render({ volume: 0 });
    assert.equal(frames.size, 0);
    assertSilent();
    await render();
    assert.equal(frames.size, 1, "unmute resumes");
    document.documentElement.dataset.zoneWindowVisible = "false";
    document.dispatchEvent(new window.Event("zone-window-visibility"));
    assert.equal(frames.size, 0, "native hiding stops sampling even with a visible document");
    assertSilent();
    delete document.documentElement.dataset.zoneWindowVisible;
    document.dispatchEvent(new window.Event("zone-window-visibility"));
    assert.equal(frames.size, 1, "native showing restarts the sampler");
    hidden = true;
    document.dispatchEvent(new window.Event("visibilitychange"));
    assert.equal(frames.size, 0);
    assertSilent();
    hidden = false;
    document.dispatchEvent(new window.Event("visibilitychange"));
    assert.equal(frames.size, 1);
    await render({ visualizerVisible: false });
    assert.equal(frames.size, 0, "compact mode stops sampling");
    await render();
    await act(() => { media.matches = true; listeners.forEach(callback => callback()); });
    assert.equal(frames.size, 0, "reduced motion uses the Canvas static substitute");
    assertSilent();
    await act(() => { media.matches = false; listeners.forEach(callback => callback()); });
    assert.equal(frames.size, 1);
    await render({ isPlaying: false });
    assert.equal(frames.size, 0);
    assertSilent();
    await render({ activePlayback: { kind: "podcast" }, activePlaybackSourceKey: "podcast:a" });
    assert.equal(frames.size, 0, "podcasts never run the music sampler");
    assertSilent();
    signal = false;
    await render({ activePlaybackSourceKey: "music:b", activeTrackId: "b" });
    for (let i = 0; i < 10; i++) step();
    assertSilent();
    assert.equal(sourceCount, 1, "source changes reuse the same audio graph");
    signal = true; phaseCancellation = true;
    step();
    assert.equal(getVisualizerFrame().energy, 0, "the legacy downmix may cancel opposite-phase stereo");
    assert.ok(getVisualizerFrame().glowBands.some(value => value > 0), "real stereo channels still light the new glow");
    assert.ok(!commands.includes("music_decode_beat_window"), "opening a visual surface does not start offline analysis");

    const subscriptions = [];
    const stereoRequests = [];
    let resolveFrame;
    const nativeRef = { current: {
      setVolume() {},
      analyze(enable, stereo) { subscriptions.push(enable); if (enable) stereoRequests.push(stereo); },
      spectrum() { return new Promise(resolve => { resolveFrame = resolve; }); },
    } };
    const native = { nativeRef, activePlaybackSourceKey: "music:native" };
    const packet = new ArrayBuffer(4116);
    new Float32Array(packet, 0, 5).set([48000, 2, 0.3, 0.25, 0]);
    new Uint8Array(packet, 20, 2048).fill(155);
    new Uint8Array(packet, 2068).fill(126);
    const reading = readSpectrum(packet);
    assert.equal(readSpectrum(packet.slice(0, 4115)), null);
    await render(native);
    const pending = resolveFrame;
    step(); step();
    assert.equal(resolveFrame, pending, "only one native frame can be in flight");
    await act(async () => pending(reading));
    assert.ok(getVisualizerFrame().energy > 0);
    assert.equal(getVisualizerFrame().glowBands[19], 126 / 255);
    assert.equal(getVisualizerFrame().glowBands[20], 0, "right PCM silence gates the smoothed tail");
    step();
    await render({ ...native, volume: 0 });
    await act(async () => resolveFrame(reading));
    assertSilent();
    assert.deepEqual(subscriptions, [true, false]);
    assert.equal(frames.size, 0);
    assert.equal(sourceCount, 1);
    await render(native);
    hidden = true;
    document.dispatchEvent(new window.Event("visibilitychange"));
    await act(async () => resolveFrame(reading));
    assert.deepEqual(subscriptions, [true, false, true, false]);
    assertSilent();
    hidden = false;
    await render({ ...native, isPlaying: false });

    const compact = new Uint8Array(2064);
    compact.set(new Uint8Array(packet, 0, 8));
    compact.set(new Uint8Array(packet, 12, 8), 8);
    compact.set(new Uint8Array(packet, 2068), 16);
    assert.equal(readSpectrum(compact.buffer), null, "full consumers reject compact frames");
    assert.equal(readSpectrum(packet, true), null);
    assert.equal(readSpectrum(compact.buffer.slice(0, -1), true), null);
    const stereo = readSpectrum(compact.buffer, true);
    assert.equal(stereo.mono, null);
    for (const field of ["rate", "position", "leftRms", "rightRms", "left", "right"])
      assert.deepEqual(stereo[field], reading[field]);
    await render({ ...native, nativeSpectrum: "stereo" });
    assert.equal(stereoRequests.at(-1), true);
    await act(async () => resolveFrame(stereo));
    assert.equal(getVisualizerFrame().glowBands[19], 126 / 255);
    assert.equal(getVisualizerFrame().glowBands[20], 0);
    assert.equal(getVisualizerFrame().energy, 0, "no stale mono energy");
    assert.equal(getVisualizerFrame().sourceKey, "music:native");
    await render(native);
    assert.equal(stereoRequests.at(-1), false);
    await act(async () => resolveFrame(reading));
    assert.ok(getVisualizerFrame().energy > 0);
    await render({ ...native, isPlaying: false });
    assertSilent();

    const payloads = [];
    let workers = 0;
    let revision = 1;
    window.__TAURI_INTERNALS__.invoke = async (command, { trackId, knownVersion } = {}) => {
      if (command !== "music_decode_beat_window") return;
      const version = new Array(16).fill(revision);
      const hit = knownVersion?.every((value, i) => value === version[i]);
      const packet = new Uint8Array(hit ? 24 : 128);
      packet.set([2, 0, 0, 0, 34, 86]);
      packet.set(version, 8);
      payloads.push([trackId, packet.length]);
      return packet.buffer;
    };
    globalThis.Worker = class {
      postMessage() { workers++; this.onmessage({ data: { grid: null } }); }
      terminate() {}
    };
    for (const id of ["a", "b", "a"]) await engine.preAnalyzeBeatGrid({ id });
    revision++;
    await engine.preAnalyzeBeatGrid({ id: "a" });
    assert.deepEqual(payloads, [["a",128], ["b",128], ["a",24], ["a",128]]);
    assert.equal(workers, 3, "cache a completed null result, invalidate it on file change");

    const reconnect = async (id, value) => {
      await render({ ...native, key: ++nextId, isPlaying: false });
      assert.equal(engine.beatCache.snapshot(id), undefined);
      engine.beatCache.restore(id, JSON.parse(JSON.stringify(value)));
      assert.equal(engine.offlineBeatGridRef.current, null, "do not publish before native version validation");
      await engine.preAnalyzeBeatGrid({ id });
      return payloads.at(-1)[1];
    };
    const saved = engine.beatCache.snapshot("a");
    assert.deepEqual(Object.keys(saved).sort(), ["grid","trackId","version"]);
    assert.equal(await reconnect("a", saved), 24);
    assert.equal(workers, 3, "a completed negative result survives a new engine");
    const grid = { bpm:120, interval:.5, firstBeatTime:.1, confidence:.9, source:"offline" };
    assert.equal(await reconnect("a", { ...saved, grid }), 24);
    assert.deepEqual(engine.offlineBeatGridRef.current, grid);
    for (const value of [{...saved,trackId:"b"}, {...saved,version:[]}, {...saved,version:new Array(16).fill(0)},
      {...saved,grid:{...grid,interval:0}}, {...saved,version:new Array(16).fill(256)}]) {
      assert.equal(await reconnect("a", value), 128);
    }
    revision++;
    assert.equal(await reconnect("a", { ...saved, grid }), 128);
    assert.equal(engine.offlineBeatGridRef.current, null, "a replacement file never inherits the old grid");
    assert.equal(workers, 9);
  } finally {
    delete globalThis.Worker;
    await act(() => root.unmount());
    assert.equal(frames.size, 0);
    assert.equal(listeners.size, 0);
    dom.window.close();
  }
});

test("display slots validate their source revision, copy before reuse and release exactly once", () => {
  const dom = new JSDOM("");
  globalThis.window = dom.window;
  const released = [];
  const webview = Object.assign(new window.EventTarget(), { releaseBuffer: value => released.push(value) });
  window.chrome = { webview };
  try {
    const surface = openSpectrumDisplay();
    const send = (id, value) => webview.dispatchEvent(Object.assign(new window.Event("sharedbufferreceived"), {
      additionalData: { zoneSpectrum: id }, getBuffer: () => value,
    }));
    const buffer = new ArrayBuffer(8244), words = new Uint32Array(buffer);
    send("stale", buffer);
    assert.equal(surface.read(5), undefined);
    send(surface.token, buffer);
    assert.equal(surface.read(5), null);
    words[0] = 1;
    words[1031] = 5;
    new Uint8Array(buffer, 4128 + 20).fill(7);
    const first = surface.read(5);
    assert.equal(first.left[0], 7);
    assert.equal(surface.read(6), null);
    words[0] = 2;
    words[1] = 6;
    new Uint8Array(buffer, 8 + 20).fill(9);
    assert.equal(surface.read(6).right[0], 9);
    assert.equal(first.left[0], 7);
    surface.close(); surface.close();
    assert.deepEqual(released, [buffer]);

    const glow = openSpectrumDisplay(true);
    const compact = new ArrayBuffer(4140);
    const compactWords = new Uint32Array(compact);
    send(glow.token, buffer);
    assert.equal(glow.read(6), undefined, "incompatible layout uses IPC fallback");
    send(glow.token, compact);
    for (const sequence of [1, 2]) {
      compactWords[0] = sequence;
      const offset = 4 + (sequence & 1) * 2068;
      compactWords[offset / 4] = 6;
      new Uint8Array(compact, offset + 20, 1024).fill(39);
      new Uint8Array(compact, offset + 1044, 1024).fill(81);
      assert.equal(glow.read(7), null);
      const frame = glow.read(6);
      assert.equal(frame.left[1023], 39);
      assert.equal(frame.right[1023], 81);
      assert.equal(frame.mono, null);
    }
    glow.close();
    assert.deepEqual(released, [buffer, buffer, compact]);
  } finally { dom.window.close(); }
});

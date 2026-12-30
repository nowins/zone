import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { AudioGlowCanvas } from "../../src/components/AudioGlowCanvas";
import { EMPTY_GLOW_BANDS } from "../../src/utils/zuneSpectrumGlow";
import { publishVisualizerFrame } from "../../src/utils/visualizerBus";

// Test two copies of the component on the same bounded clock. The control is
// fully erased before every draw, including shrinking and disappearing peaks.
export function compareGlow() {
  const host = document.createElement("div");
  host.style.cssText = "position:fixed;inset:0;opacity:0;pointer-events:none";
  document.body.append(host);
  const root = createRoot(host);
  const frames = new Map();
  let next = 0;
  const raf = window.requestAnimationFrame, cancel = window.cancelAnimationFrame;
  window.requestAnimationFrame = fn => { frames.set(--next, fn); return next; };
  window.cancelAnimationFrame = id => id < 0 ? frames.delete(id) : cancel(id);
  try {
    flushSync(() => root.render([0, 1].map(key => createElement(AudioGlowCanvas, { key, isPlaying: true, volume: 1 }))));
    const [live, control] = host.querySelectorAll("canvas");
    const full = control.getContext("2d");
    const { width, height } = live;
    // Keep readback away from the live textures so neither renderer changes backend.
    const sampler = new OffscreenCanvas(width, height).getContext("2d", { willReadFrequently: true });
    sampler.globalCompositeOperation = "copy";
    function pixels(canvas) {
      sampler.drawImage(canvas, 0, 0);
      return new Uint32Array(sampler.getImageData(0, 0, width, height).data.buffer);
    }
    const result = { compared: 0, visible: 0, differences: 0, blank: false };
    for (let i = 0; i < 32; i++) {
      const glowBands = i < 3 || i > 24 ? EMPTY_GLOW_BANDS :
        EMPTY_GLOW_BANDS.map((_, k) => ((i + 3 * k) % 10) / (i < 15 ? 9 : 45));
      publishVisualizerFrame({ sourceKey: i < 29 ? "fixture" : "quiet", glowBands });
      full.clearRect(0, 0, width, height);
      const callbacks = [...frames.values()];
      frames.clear();
      for (const draw of callbacks) draw(1000 + i * 33);
      const a = pixels(live), b = pixels(control);
      let visible = false;
      for (let j = 0; j < b.length; j++) {
        if (a[j] !== b[j]) result.differences++;
        if (b[j] !== 0) visible = true;
      }
      if (visible) ++result.visible;
      result.compared += b.length;
      result.blank = !visible && !live.hasAttribute("data-glow-lit");
    }
    return result;
  } finally {
    try { root.unmount(); }
    finally {
      window.requestAnimationFrame = raf;
      window.cancelAnimationFrame = cancel;
      host.remove();
    }
  }
}

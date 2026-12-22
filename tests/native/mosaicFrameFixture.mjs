// Run inside the isolated artifact's WebView. Use identical media, geometry,
// light and animation clocks and compare every RGBA byte before compositing.
import { createIrisGpuRenderer } from "../../src/utils/irisGpuRenderer.ts";
import { createMosaicCamera } from "../../src/utils/mosaicProjection.ts";
import { buildCanvasMosaicTiles } from "../../src/utils/nowPlayingCanvas.ts";
import { drawGpuWall } from "../../src/utils/mosaicGpuWall.ts";

function renderer(version) {
  const canvas = document.createElement("canvas");
  const get = canvas.getContext.bind(canvas);
  if (version === 1) canvas.getContext = (kind, ...rest) => kind === "webgl2" ? null : get(kind, ...rest);
  const gpu = createIrisGpuRenderer({ createElement: () => canvas });
  const gl = get(version === 2 ? "webgl2" : "webgl");
  if (!gl || !gpu) throw Error("WebGL " + version + " unavailable");
  let draws = 0;
  const draw = gl.drawElements.bind(gl);
  gl.drawElements = (...args) => { draws++; draw(...args); };
  return {
    gpu, count() { return draws; },
    pixels(buffer) {
      gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, buffer);
      if (gl.getError() !== gl.NO_ERROR || gl.isContextLost()) throw Error("WebGL read failed");
    },
    close() { gpu.dispose(); gl.getExtension("WEBGL_lose_context")?.loseContext(); },
  };
}

export function compare(width, height, dpiScale, version) {
  const work = renderer(version), reference = renderer(version);
  try {
    const size = { width, height, dpiScale, dpr: Math.min(2, dpiScale) };
    const camera = createMosaicCamera(width, height, 1, 0, 0, dpiScale);
    const tiles = buildCanvasMosaicTiles(width, height, []);
    const images = Array.from({length: 5}, (_, i) => {
      const canvas = document.createElement("canvas");
      canvas.width = 57 + 17 * i; canvas.height = 91 - 7 * i;
      const g = canvas.getContext("2d");
      const gradient = g.createLinearGradient(0, 0, canvas.width, canvas.height);
      gradient.addColorStop(0, "rgb(" + (55 * i) + ", 104, 220)");
      gradient.addColorStop(1, "rgba(201, 243, " + (28 * i) + ", 0.33)");
      g.fillStyle = gradient; g.fillRect(0, 0, canvas.width, canvas.height);
      g.fillStyle = "white"; g.fillRect(i * 8, 8 + i * 2, 15, 11);
      return canvas;
    });
    const cells = tiles.map((tile, i) => ({ tile, flip: null, tileReveal: 1, revealScale: 1,
      frame: { image: images[i % images.length], previous: null, mix: 1 } }));
    const area = Math.floor(width * size.dpr) * Math.floor(height * size.dpr);
    const a = new Uint32Array(area), b = new Uint32Array(area);
    const first = new Uint8Array(a.buffer), second = new Uint8Array(b.buffer);
    const stats = { width, height, dpiScale, version, frames: 0, compared: 0, differences: 0, passes: [], full: [] };
    const palette = [{r:210,g:68,b:123}, {r:68,g:196,b:76}, {r:112,g:221,b:252}];
    function frame() {
      const start = work.count(), base = reference.count();
      const light = { palette, timeSeconds: stats.frames * 1.31, pathIndex: 2, opacity: 1 };
      const next = cells.slice();
      // A new viewport identity forces full clear and redraw for the oracle.
      if (!drawGpuWall(work.gpu, size, camera, next, light)
        || !drawGpuWall(reference.gpu, {...size}, camera, next, light)) throw Error("Renderer fallback");
      work.pixels(first); reference.pixels(second);
      let changed = 0, nonBlack = 0;
      for (let k = 0; k < area; k++) {
        if (a[k] !== b[k]) changed++;
        if ((a[k] & 255) > 16) nonBlack++;
      }
      if (nonBlack < area * .1) throw Error("Blank wall");
      stats.compared += area; stats.differences += changed; stats.frames++;
      stats.passes.push(work.count() - start); stats.full.push(reference.count() - base);
    }
    frame(); frame();
    const onScreen = tiles.map((t,i) => ({...t,i})).filter(t=>t.x>=0 && t.y>=0 && t.x+t.width<=width && t.y+t.height<=height);
    const largest = onScreen.sort((a,b)=>b.width-a.width)[0].i;
    const corner = onScreen.sort((a,b)=>a.x+a.y-b.x-b.y)[0].i;
    for (const [i,direction] of [[largest,1],[corner,-1]]) {
      const face = cells[i];
      for (const progress of [0, .085, .18, .32, .49, .65, .82, .99]) {
        cells[i] = {...face, flip:{direction, progress},
          frame:{...face.frame, image:progress>.32 ? images[(i+2)%images.length] : face.frame.image}};
        frame();
      }
      cells[i] = {...cells[i], flip:null}; frame();
      cells[i] = {...face, frame:{...face.frame, previous:cells[i].frame.image, mix:.43}}; frame();
      cells[i] = face; frame(); frame();
    }
    return stats;
  } finally { work.close(); reference.close(); }
}

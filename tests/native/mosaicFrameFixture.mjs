// Run inside the isolated artifact's WebView. Use identical media, geometry,
// light and animation clocks and compare every RGBA byte before compositing.
import { createIrisGpuRenderer, irisCoverCropUv } from "../../src/utils/irisGpuRenderer.ts";
import { createMosaicCamera, projectMosaicVertex } from "../../src/utils/mosaicProjection.ts";
import { buildCanvasMosaicTiles, mosaicTileRevealAmount, mosaicTileRevealScale } from "../../src/utils/nowPlayingCanvas.ts";
import { mosaicCoverVertexAlpha } from "../../src/utils/mosaicCoverMaterial.ts";
import { WALL_MAX_IMAGE_CACHE } from "../../src/utils/nowPlayingWall.ts";
import { drawGpuWall } from "../../src/utils/mosaicGpuWall.ts";

function renderer(version, scene) {
  const canvas = document.createElement("canvas");
  const get = canvas.getContext.bind(canvas);
  if (version === 1) canvas.getContext = (kind, ...rest) => kind === "webgl2" ? null : get(kind, ...rest);
  const gpu = createIrisGpuRenderer({ createElement: () => canvas, defaultView: window }, WALL_MAX_IMAGE_CACHE, scene);
  const gl = get(version === 2 ? "webgl2" : "webgl");
  if (!gl || !gpu) throw Error("WebGL " + version + " unavailable");
  let draws = 0, wall = null;
  const bind = gl.bindFramebuffer.bind(gl);
  gl.bindFramebuffer = (target, value) => {
    if (value) wall = value;
    bind(target, value);
  };
  const draw = gl.drawElements.bind(gl);
  gl.drawElements = (...args) => { draws++; draw(...args); };
  return {
    gpu, count() { return draws; },
    bits() {
      if (!wall || version !== 2) throw Error("Missing WebGL 2 target");
      bind(gl.FRAMEBUFFER, wall);
      const layout = ["RED", "GREEN", "BLUE", "ALPHA"].map(channel => gl.getFramebufferAttachmentParameter(
        gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl["FRAMEBUFFER_ATTACHMENT_" + channel + "_SIZE"]));
      bind(gl.FRAMEBUFFER, null);
      if (gl.getError() !== gl.NO_ERROR) throw Error("Cannot inspect attachment");
      return layout;
    },
    pixels(buffer, unlit) {
      if (!wall) throw Error("Missing wall texture");
      gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, buffer);
      if (unlit) {
        bind(gl.FRAMEBUFFER, wall);
        gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, unlit);
        bind(gl.FRAMEBUFFER, null);
      }
      if (gl.getError() !== gl.NO_ERROR || gl.isContextLost()) throw Error("WebGL read failed");
    },
    close() { gpu.dispose(); },
  };
}

export async function compare(width, height, dpiScale, version) {
  const work = renderer(version, "opaque-wall");
  let rgba;
  // Use independent damage histories with the very same context and shaders.
  // The reference overwrites the texture only after we have read both layers.
  const reference = Object.create(work.gpu);
  try {
    if (version === 2) rgba = renderer(version, "both");
    const size = { width, height, dpiScale, dpr: Math.min(2, dpiScale) };
    const camera = createMosaicCamera(width, height, 1, 0, 0, dpiScale);
    const tiles = buildCanvasMosaicTiles(width, height, []);
    // Stress eviction on WebGL 1 and reuse on WebGL 2.
    const images = Array.from({length: version === 1 ? WALL_MAX_IMAGE_CACHE + 4 : 5}, (_, index) => {
      const i = index % 5;
      const canvas = document.createElement("canvas");
      canvas.width = 57 + 17 * i; canvas.height = 91 - 7 * i;
      const g = canvas.getContext("2d");
      const gradient = g.createLinearGradient(0, 0, canvas.width, canvas.height);
      gradient.addColorStop(0, "rgb(" + (55 * i + index) + ", 104, 220)");
      gradient.addColorStop(1, "rgba(201, 243, " + (28 * i) + ", 0.33)");
      g.fillStyle = gradient; g.fillRect(0, 0, canvas.width, canvas.height);
      g.fillStyle = "white"; g.fillRect(i * 8, 8 + i * 2, 15, 11);
      return canvas;
    });
    // Compare the actual straight-alpha snapshots with their original canvas
    // sources, including filtered, partially transparent and dissolving faces.
    const snapshots = new Map(await Promise.all(images.map(async source => [source,
      await createImageBitmap(source, { premultiplyAlpha: "none", colorSpaceConversion: "none" })])));
    const cached = cells => cells.map(cell => ({ ...cell, frame: { ...cell.frame,
      image: snapshots.get(cell.frame.image), previous: snapshots.get(cell.frame.previous) ?? null } }));
    const cells = tiles.map((tile, i) => ({ tile, flip: null, tileReveal: 1, revealScale: 1,
      frame: { image: images[i % images.length], previous: null, mix: 1 } }));
    const area = Math.floor(width * size.dpr) * Math.floor(height * size.dpr);
    const a = new Uint32Array(area), b = new Uint32Array(area);
    const first = new Uint8Array(a.buffer), second = new Uint8Array(b.buffer);
    const rawA = new Uint32Array(area), rawB = new Uint32Array(area);
    const unlitA = new Uint8Array(rawA.buffer), unlitB = new Uint8Array(rawB.buffer);
    const calibration = [], movingLights = [];
    const stats = { width, height, dpiScale, version, frames: 0, compared: 0, differences: 0,
      unlitDifferences: 0, calibration, movingLights, passes: [], full: [], relit: [], mismatches: [] };
    // Keep one exact RGBA sample per failed pass and frame. WebGL reads bottom-up.
    function differences(pass, frame, actual, expected) {
      let changed = 0;
      for (let k = 0; k < area; k++) {
        if (actual[k] === expected[k]) continue;
        if (!changed) {
          const stride = work.gpu.canvas.width;
          const rgba = pixels => Array.from(new Uint8Array(pixels.buffer, k * 4, 4));
          stats.mismatches.push({ pass, frame, x: k % stride, yFromBottom: Math.floor(k / stride),
            actual: rgba(actual), expected: rgba(expected) });
        }
        changed++;
      }
      return changed;
    }
    const palette = [{r:210,g:68,b:123}, {r:68,g:196,b:76}, {r:112,g:221,b:252}];
    // Compare to a separate, full-size RGBA8 context as well as to the
    // unconditional redraw in the same context. Only the raw red channel
    // expands to RGB. Never adjust the measured post-lighting bytes.
    function compareFormat(next, light, clock) {
      if (!rgba) return;
      if (!drawGpuWall(rgba.gpu, {...size}, camera, next, light)) throw Error("RGBA8 control failed");
      rgba.pixels(second, unlitB);
      const format = stats.format ??= { bits: work.bits(), reference: rgba.bits(), frames: 0,
        compared: 0, unlit: 0, lit: 0 };
      for (let i = 0; i < unlitA.length; i += 4) {
        const gray = unlitA[i];
        if (gray !== unlitB[i] || gray !== unlitB[i + 1] || gray !== unlitB[i + 2] || unlitB[i + 3] !== 255) {
          if (!format.unlit) format.first = { clock, pixel: i / 4, gray, rgba: Array.from(unlitB.slice(i, i + 4)) };
          ++format.unlit;
        }
      }
      format.lit += differences("format-lit", clock, a, b);
      format.compared += area;
      ++format.frames;
    }
    // Establish repeatability before comparing two algorithms. On a cold
    // WebGL device even identical full draws can differ in the lighting pass.
    // Keep the control samples separate. No measured pair is retried.
    const fixedLight = { palette, timeSeconds: 6.55, pathIndex: 2, opacity: 1 };
    for (let i = 0; i < 16; i++) {
      if (!drawGpuWall(reference, {...size}, camera, cells, fixedLight)) throw Error("Control fallback");
      if (rgba && !drawGpuWall(rgba.gpu, {...size}, camera, cells, fixedLight)) throw Error("RGBA8 warmup fallback");
      work.pixels(second, unlitB);
      if (i > 0) {
        calibration.push({
          lit: differences("control-light", i, a, b),
          wall: differences("control-wall", i, rawA, rawB),
        });
      }
      a.set(b); rawA.set(rawB);
    }
    // Also exercise changing uniforms before testing damage. A stable fixed
    // light alone does not prove that two identical moving lights agree.
    for (let i = 0; i < 6; i++) {
      const light = { ...fixedLight, timeSeconds: (i + 1) * .73 };
      if (!drawGpuWall(reference, {...size}, camera, cells, light)) throw Error("Motion control fallback");
      work.pixels(first, unlitA);
      if (!drawGpuWall(reference, {...size}, camera, cells, light)) throw Error("Motion control fallback");
      work.pixels(second, unlitB);
      movingLights.push({
        lit: differences("motion-light", i, a, b),
        wall: differences("motion-wall", i, rawA, rawB),
      });
    }
    function frame() {
      const start = work.count();
      const light = { palette, timeSeconds: stats.frames * 1.31, pathIndex: 2, opacity: 1 };
      const next = cells.slice();
      if (!drawGpuWall(work.gpu, size, camera, cached(next), light)) throw Error("Renderer fallback");
      work.pixels(first, unlitA);
      compareFormat(next, light, stats.frames);
      const base = work.count();
      // A fresh viewport forces a full clear and redraw for the reference.
      if (!drawGpuWall(reference, {...size}, camera, next, light)) throw Error("Reference fallback");
      work.pixels(second, unlitB);
      let nonBlack = 0;
      for (let k = 0; k < area; k++) if ((a[k] & 255) > 16) nonBlack++;
      if (nonBlack < area * .1) throw Error("Blank wall");
      stats.compared += area;
      stats.differences += differences("light", stats.frames, a, b);
      stats.unlitDifferences += differences("wall", stats.frames, rawA, rawB);
      const end = work.count();
      stats.passes.push(base - start); stats.full.push(end - base);

      // Isolate lighting repeatability at this exact animation time. Reuse the
      // reference texture and the first readback buffer, never replace the pair.
      if (!reference.finishWall(light) || work.count() !== end + 1) throw Error("Lighting control fallback");
      work.pixels(first);
      stats.relit.push(differences("relight", stats.frames, a, b));
      stats.frames++;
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
    // Independent entrance control. Draw every nonzero cover including
    // overscan, without going through the culling or damage code.
    stats.entrance = [];
    for (const elapsed of [100, 270, 462, 722, 794, 939, 1131, 1231, 1410, 1674, 1800]) {
      const next = cells.map(c => ({ ...c, tileReveal: mosaicTileRevealAmount(c.tile.seed, elapsed),
        revealScale: mosaicTileRevealScale(c.tile.seed, elapsed) }));
      const light = { palette, timeSeconds: elapsed / 1000, pathIndex: 2, opacity: 1 };
      const start = work.count();
      if (!drawGpuWall(work.gpu, size, camera, cached(next), light)) throw Error("Entrance fallback");
      work.pixels(first, unlitA);
      compareFormat(next, light, "enter-" + elapsed);
      const base = work.count();
      if (!reference.begin({ width, height, dpiScale, rasterScale: size.dpr })) throw Error("Clear failed");
      for (const { tile, revealScale: scale, tileReveal, frame: { image } } of next) {
        if (!tileReveal) continue;
        const face = { x: tile.x + tile.width / 2 * (1 - scale) + scale, y: tile.y + tile.height / 2 * (1 - scale) + scale,
          width: (tile.width - 2) * scale, height: (tile.height - 2) * scale };
        const vertices = [[0,0],[1,0],[1,1],[0,1]].map(([u,v]) => projectMosaicVertex(face, camera, 0, u, v));
        if (!reference.cover({ image, vertices, uv: irisCoverCropUv(image.width, image.height, tile.width - 2, tile.height - 2),
          opacity: mosaicCoverVertexAlpha(1, tileReveal), backingOpacity: tileReveal })) throw Error("Entrance control failed");
      }
      if (!reference.finishWall(light)) throw Error("Lighting failed");
      work.pixels(second, unlitB);
      stats.entrance.push({ elapsed, draws: base - start, full: work.count() - base, compared: area,
        wall: differences("enter-unlit", elapsed, rawA, rawB), lit: differences("enter-lit", elapsed, a, b) });
    }
    return stats;
  } finally { rgba?.close(); work.close(); }
}

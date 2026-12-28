import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";

await build({ stdin: { contents: `
  export * from "./src/utils/irisGpuRenderer";
  export { createMosaicCamera } from "./src/utils/mosaicProjection";
  export { drawGpuWall } from "./src/utils/mosaicGpuWall";
`, resolveDir: process.cwd() }, outfile: ".tmp/iris-gpu-tests/runtime.js",
  bundle: true, packages: "external", format: "esm", platform: "browser", logLevel: "silent" });
const { irisCoverCropUv, irisQuadClipVertices, irisBoundedRasterSize, irisMediaImageSize,
  createIrisGpuRenderer, createMosaicCamera, drawGpuWall } = await import("../.tmp/iris-gpu-tests/runtime.js");

function near(actual, expected, tolerance = 1e-6) {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} differs from ${expected}`);
}

test("center crop retains aspect ratio and the original texel boundary without a second square raster", () => {
  for (const [sw, sh, tw, th] of [[640, 360, 70, 70], [360, 640, 280, 280], [123, 321, 280, 70],
    [800, 450, 1600, 900], [384, 384, 70, 70]]) {
    const uv = irisCoverCropUv(sw, sh, tw, th);
    const sampledWidth = (uv[1].u - uv[0].u) * sw;
    const sampledHeight = (uv[3].v - uv[0].v) * sh;
    near(sampledWidth / sampledHeight, tw / th);
    near((uv[0].u + uv[2].u) / 2, .5);
    near((uv[0].v + uv[2].v) / 2, .5);
    assert.ok(uv.every(point => point.u >= 0 && point.u <= 1 && point.v >= 0 && point.v <= 1));
    assert.ok(uv[0].u === 0 || uv[0].v === 0, "the uncropped axis keeps its original texture edge");
  }
  assert.deepEqual(irisCoverCropUv(384, 384), [{ u: 0, v: 0 }, { u: 1, v: 0 }, { u: 1, v: 1 }, { u: 0, v: 1 }]);
  for (const invalid of [0, -1, NaN, Infinity]) assert.throws(() => irisCoverCropUv(invalid, 384), RangeError);
});

test("quad upload preserves homogeneous screen positions and independent old/new crop coordinates", () => {
  const points = [{ x: -40, y: 20, w: .8 }, { x: 460, y: 60, w: 1.25 },
    { x: 450, y: 430, w: 1.25 }, { x: -60, y: 440, w: .8 }];
  const uv = irisCoverCropUv(640, 360), previousUv = irisCoverCropUv(360, 640);
  const data = irisQuadClipVertices(points, 500, 450, uv, previousUv);
  assert.equal(data.length, 28);
  for (let index = 0; index < 4; index++) {
    const [cx, cy, w, u, v, oldU, oldV] = data.subarray(index * 7, index * 7 + 7);
    near((cx / w + 1) * 250, points[index].x, 2e-5);
    near((1 - cy / w) * 225, points[index].y, 2e-5);
    near(w, points[index].w);
    near(u, uv[index].u); near(v, uv[index].v);
    near(oldU, previousUv[index].u); near(oldV, previousUv[index].v);
  }
  for (const w of [0, -1, NaN, Infinity, 1e-100]) {
    assert.throws(() => irisQuadClipVertices([{ ...points[0], w }, ...points.slice(1)], 500, 450), RangeError);
  }
  assert.throws(() => irisQuadClipVertices([{ ...points[0], x: 1e100 }, ...points.slice(1)], 500, 450), RangeError);
});

function barycentric(point, vertices) {
  const [a, b, c] = vertices;
  const denominator = (b.y - c.y) * (a.x - c.x) + (c.x - b.x) * (a.y - c.y);
  const first = ((b.y - c.y) * (point.x - c.x) + (c.x - b.x) * (point.y - c.y)) / denominator;
  const second = ((c.y - a.y) * (point.x - c.x) + (a.x - c.x) * (point.y - c.y)) / denominator;
  return [first, second, 1 - first - second];
}

test("two triangle interpolation reconstructs rotated plane UV while affine screen UV is measurably wrong", () => {
  // Independent pinhole geometry, rather than the production projection helper.
  const angle = 1.15, width = 280, height = 210, distance = 400;
  const project = (u, v) => {
    const dx = (u - .5) * width, dy = (v - .5) * height;
    const w = (distance - dx * Math.sin(angle)) / distance;
    return { x: 240 + dx * Math.cos(angle) / w, y: 220 + dy / w, w };
  };
  const sourceUv = [[0, 0], [1, 0], [1, 1], [0, 1]];
  const points = sourceUv.map(([u, v]) => project(u, v));
  const data = irisQuadClipVertices(points, 480, 440);
  const uploaded = points.map((_, index) => {
    const [x, y, w] = data.subarray(index * 7, index * 7 + 3);
    return { x: (x / w + 1) * 240, y: (1 - y / w) * 220, w };
  });
  for (const [u, v, indices] of [[.73, .2, [0, 1, 2]], [.2, .71, [0, 2, 3]]]) {
    const weights = barycentric(project(u, v), indices.map(index => uploaded[index]));
    assert.ok(weights.every(weight => weight >= 0 && weight <= 1));
    const denominator = weights.reduce((sum, weight, index) => sum + weight / uploaded[indices[index]].w, 0);
    const reconstructed = [0, 1].map(channel => weights.reduce((sum, weight, index) =>
      sum + weight * sourceUv[indices[index]][channel] / uploaded[indices[index]].w, 0) / denominator);
    near(reconstructed[0], u); near(reconstructed[1], v);
    const affineU = weights.reduce((sum, weight, index) => sum + weight * sourceUv[indices[index]][0], 0);
    assert.ok(Math.abs(affineU - u) > .05, "using w=1 would lose the intended perspective mapping");
  }
});

test("raster bounds honor the 2x cap, the actual device edge and a fixed pixel budget", () => {
  assert.deepEqual(irisBoundedRasterSize(1180, 760, 3), { width: 2360, height: 1520, rasterScale: 2 });
  assert.deepEqual(irisBoundedRasterSize(920, 620, 1.25), { width: 1150, height: 775, rasterScale: 1.25 });
  for (const [width, height, scale, edge] of [[7680, 4320, 3, 16384], [10000, 10000, 2, 8192],
    [1, 10000, 2, 4096], [9999, 3, 2, 1024], [.1, .2, 1, 2048]]) {
    const raster = irisBoundedRasterSize(width, height, scale, edge);
    assert.ok(raster.width >= 1 && raster.height >= 1 && raster.width <= edge && raster.height <= edge);
    assert.ok(raster.width * raster.height <= 16_777_216);
    assert.ok(raster.rasterScale > 0 && raster.rasterScale <= 2 && raster.rasterScale <= scale);
    if (width > 1 && height > 1) {
      near(raster.width / width, raster.height / height, 1 / Math.min(width, height));
    }
  }
  for (const value of [0, -1, NaN, Infinity]) assert.throws(() => irisBoundedRasterSize(value, 760, 2), RangeError);
});

test("an unavailable or rejected browser context returns null for the existing Canvas fallback", () => {
  const requests = [];
  assert.equal(createIrisGpuRenderer({ createElement() { return { getContext(type) { requests.push(type); return null; } }; } }), null);
  assert.deepEqual(requests, ["webgl2", "webgl"]);
  assert.equal(createIrisGpuRenderer({ createElement() { return { getContext() { throw new Error("GPU policy disabled"); } }; } }), null);
});

test("only an opaque WebGL 2 wall stores its unlit image in a single 8-bit channel", () => {
  const size = { width: 1180, height: 760, rasterScale: 2, dpiScale: 2 };
  for (const [version2, scene, transparent, compact] of [
    [true, "wall", false, true], [true, "wall", true, false], [true, "artist", true, false],
    [true, "both", false, false], [false, "wall", false, false],
  ]) {
    const { document, calls, gl } = recordingGpu(version2);
    const renderer = createIrisGpuRenderer(document, 40, scene);
    const storage = () => calls.filter(c => c.name === "texImage2D" && c.args.length === 9);
    assert.ok(renderer.begin({ ...size, transparent }));
    const format = compact ? gl.R8 : gl.RGBA;
    assert.deepEqual(storage()[0].args.slice(2), [format, 2360, 1520, 0, compact ? gl.RED : gl.RGBA, gl.UNSIGNED_BYTE, null]);
    assert.ok(renderer.begin({ ...size, transparent }));
    assert.equal(storage().length, 1);
    if (compact) {
      assert.ok(!renderer.begin({...size, transparent: true}, { x: 0, y: 0, width: 18, height: 21 }));
      assert.ok(renderer.begin({...size, transparent: true}));
      assert.equal(storage().at(-1).args[2], gl.RGBA);
      assert.ok(renderer.begin(size));
      assert.equal(storage().at(-1).args[2], gl.R8);
    }
    renderer.dispose();
  }
});

test("a driver rejecting R8 retries RGBA once and never relies on an incomplete target", () => {
  const size = { width: 200, height: 100, rasterScale: 2, dpiScale: 2 };
  for (const failure of ["format", "attachment", "both"]) {
    const { document, gl, calls } = recordingGpu(true);
    let errors = 0, checks = 0;
    gl.getError = () => failure === "format" && ++errors === 1 ? gl.INVALID_ENUM : gl.NO_ERROR;
    gl.checkFramebufferStatus = () => failure === "both" || (failure === "attachment" && ++checks === 1)
      ? gl.FRAMEBUFFER_UNSUPPORTED : gl.FRAMEBUFFER_COMPLETE;
    const gpu = createIrisGpuRenderer(document, 40, "wall");
    assert.equal(gpu.begin(size), failure !== "both");
    const storage = () => calls.filter(c => c.name === "texImage2D" && c.args.length === 9).map(c => c.args[2]);
    assert.deepEqual(storage(), [gl.R8, gl.RGBA]);
    if (failure !== "both") {
      assert.ok(gpu.begin(size, undefined, [{ x: 0, y: 0, width: 18, height: 21 }]));
      assert.ok(gpu.begin({ ...size, width: 240 }));
      assert.deepEqual(storage(), [gl.R8, gl.RGBA, gl.RGBA]);
    }
    gpu.dispose();
  }
});

test("wall and artist surfaces link only their own programs on both GL versions", () => {
  for (const version2 of [false, true]) {
    for (const [scene, expected] of [["wall", 2], ["artist", 3]]) {
      const env = recordingGpu(version2);
      const renderer = createIrisGpuRenderer(env.document, 40, scene);
      assert.ok(renderer);
      assert.equal(env.calls.filter(c => c.name === "linkProgram").length, expected);
      assert.ok(renderer.begin({width:64,height:64,rasterScale:1,dpiScale:1,transparent:scene === "artist"}));
      if (scene === "wall") {
        assert.equal(renderer.finishPhoto(), null);
      } else {
        assert.equal(renderer.finishWall({}), null);
      }
      renderer.dispose();
      assert.equal(env.calls.filter(c => c.name === "deleteProgram").length, expected);
      const rejected = recordingGpu(version2);
      rejected.gl.getProgramParameter = () => false;
      assert.equal(createIrisGpuRenderer(rejected.document, 40, scene), null);
      assert.equal(rejected.calls.filter(c => c.name === "deleteProgram").length,
        rejected.calls.filter(c => c.name === "createProgram").length);
    }
  }
});

test("only an opaque Windows Chromium wall requests retained low-latency presentation", () => {
  for (const [scene, windows, supported] of [["opaque-wall", true, true], ["opaque-wall", true, false],
    ["opaque-wall", false, true], ["wall", true, true], ["artist", true, true], ["both", true, true]]) {
    const env = recordingGpu(true);
    const requested = [];
    env.document.defaultView = {navigator:{userAgent: windows ? "Windows NT 10.0 Chrome/159" : "Linux Chrome/159"}};
    const canvas = env.document.createElement("canvas");
    const get = canvas.getContext;
    canvas.getContext = (kind, attributes) => {
      requested.push(attributes);
      if (attributes.desynchronized && !supported) throw new Error("unsupported");
      return get(kind, attributes);
    };
    const renderer = createIrisGpuRenderer(env.document, 40, scene);
    assert.ok(renderer);
    const lowLatency = scene === "opaque-wall" && windows;
    assert.equal(!!requested[0].desynchronized, lowLatency);
    assert.equal(requested.at(-1).alpha, !(lowLatency && supported));
    assert.equal(requested.at(-1).preserveDrawingBuffer, lowLatency && supported);
    renderer.dispose();
  }
});

test("one shared vertex shader per renderer and no synchronous query before the last link", () => {
  for (const webgl2 of [true, false]) {
    for (const [scene, links] of [["wall", 2], ["artist", 3], ["both", 5]]) {
      const { gl, document, calls } = recordingGpu(webgl2);
      const queries = [];
      gl.getShaderParameter = () => { queries.push("shader"); return true; };
      gl.getProgramParameter = () => {
        queries.push(calls.filter(c => c.name === "linkProgram").length);
        return true;
      };
      const renderer = createIrisGpuRenderer(document, 40, scene);
      assert.ok(renderer);
      assert.deepEqual(queries, Array(links).fill(links));
      assert.equal(calls.filter(c => c.name === "compileShader").length, links + 1);
      assert.equal(calls.filter(c => c.name === "deleteShader").length, links + 1);
      renderer.dispose();
    }
    const env = recordingGpu(webgl2);
    let count = 0;
    env.gl.getProgramParameter = () => ++count !== 2;
    assert.equal(createIrisGpuRenderer(env.document, 40, "artist"), null);
    assert.equal(env.calls.filter(c => c.name === "deleteProgram").length, 3);
    assert.equal(env.calls.filter(c => c.name === "deleteShader").length, 4);
  }
});

test("only permanently retired renderers relinquish their GL context, after removing listeners", () => {
  for (const webgl2 of [true,false]) {
    const env = recordingGpu(webgl2);
    const released = [];
    env.gl.getExtension = name => name === "WEBGL_lose_context"
      ? { loseContext() { released.push([env.listeners.size, env.calls.at(-1).name]); } } : null;
    const renderer = createIrisGpuRenderer(env.document);
    assert.ok(renderer.begin({width:640,height:480,rasterScale:2,dpiScale:2}));
    assert.equal(released.length, 0);
    renderer.dispose();
    renderer.dispose();
    assert.deepEqual(released, [[0,"deleteFramebuffer"]]);
    assert.equal(renderer.available, false);
    assert.equal(renderer.begin({width:1,height:1,rasterScale:1,dpiScale:1}), false);
  }
});

test("failed initialization and unavailable loss extensions cannot strand a full-size backing buffer", () => {
  for (const reject of [false,true]) {
    const env = recordingGpu(true);
    env.gl.getExtension = () => { if (reject) throw new Error("unsupported"); return null; };
    const renderer = createIrisGpuRenderer(env.document);
    assert.ok(renderer.begin({width:640,height:480,rasterScale:2,dpiScale:2}));
    renderer.dispose();
    assert.deepEqual([renderer.canvas.width, renderer.canvas.height], [1,1]);
  }
  const env = recordingGpu(false);
  let released = 0;
  env.gl.getExtension = () => ({loseContext() { released++; }});
  env.gl.getProgramParameter = () => false;
  assert.equal(createIrisGpuRenderer(env.document), null);
  assert.equal(released, 1);
});

test("decoded image dimensions are independent of its display size and Canvas keeps its raster size", () => {
  assert.deepEqual(irisMediaImageSize({ naturalWidth: 384, naturalHeight: 192, width: 1, height: 1 }), { width: 384, height: 192 });
  assert.deepEqual(irisMediaImageSize({ width: 1600, height: 900 }), { width: 1600, height: 900 });
});

test("the wall reuses shared covers, redraws only damaged cells and rebuilds after a resize", () => {
  for (const version of [true, false]) {
    const { document, calls } = recordingGpu(version);
    const renderer = createIrisGpuRenderer(document, 40, "opaque-wall");
    const size = { width: 280, height: 140, dpr: 2, dpiScale: 2 };
    const camera = createMosaicCamera(size.width, size.height, 1, 0, 0, size.dpiScale);
    const covers = [{ width: 384, height: 384 }, { width: 384, height: 384 }];
    const cells = Array.from({ length: 8 }, (_, i) => ({
      tile: { id: String(i), albumIndex: i % 2, x: i % 4 * 70, y: Math.floor(i / 4) * 70, width: 70, height: 70, seed: i },
      tileReveal: 1, revealScale: 1, flip: null,
      frame: { image: covers[i % 2], previous: null, mix: 1 },
    }));
    const palette = [80, 90, 120].map(r => ({ r, g: 20, b: 10 }));
    let tick = 0;
    function paint(grid, viewport = size) {
      const start = calls.length;
      assert.equal(drawGpuWall(renderer, viewport, camera, grid, { palette, timeSeconds: ++tick / 60, opacity: 1 }), renderer.canvas);
      const commands = calls.slice(start);
      return name => commands.filter(c => c.name === name);
    }
    try {
      const first = paint(cells);
      // Each cell has a backing and a cover. Lighting is a single final pass.
      const fullDraws = 2 * cells.length + 1;
      assert.equal(first("drawElements").length, fullDraws);
      assert.equal(first("texImage2D").length, 3, "one target and two shared sources");
      for (const grid of [cells, cells.slice(), cells.map(cell => ({ ...cell }))]) {
        const stable = paint(grid);
        assert.equal(stable("drawElements").length, 1, "only lighting can change");
        for (const name of ["texImage2D", "clear", "bufferData", "readPixels", "linkProgram"]) {
          assert.equal(stable(name).length, 0, name);
        }
      }
      const changed = cells.slice();
      changed[1] = { ...cells[1], frame: { ...cells[1].frame, image: covers[0] } };
      const patch = paint(changed);
      assert.equal(patch("drawElements").length, 3, "one backing, one cover and lighting");
      assert.deepEqual(patch("scissor").map(c => c.args), [[142, 142, 136, 136]]);
      assert.equal(patch("texImage2D").length, 0);
      const resized = paint(changed, { ...size, dpr: 1 });
      assert.equal(resized("drawElements").length, fullDraws);
      assert.equal(resized("texImage2D").length, 1, "only the target needs new storage");
    } finally { renderer.dispose(); }
  }
});

test("steady light changes submit only moving positions and one complete draw", () => {
  for (const version of [true, false]) {
    const { document, calls } = recordingGpu(version);
    const renderer = createIrisGpuRenderer(document, 40, "wall");
    const frame = { width: 64, height: 48, rasterScale: 1, dpiScale: 1 };
    const light = { palette: [80, 90, 120].map(r => ({ r, g: 20, b: 10 })), timeSeconds: 0, opacity: 1 };
    try {
      assert.ok(renderer.begin(frame));
      assert.ok(renderer.finishWall(light));
      const start = calls.length;
      for (let i = 1; i <= 60; i++) assert.ok(renderer.finishWall({ ...light, timeSeconds: i / 60 }));
      const steady = calls.slice(start);
      assert.equal(steady.length, 60 * 3);
      assert.equal(steady.filter(c => c.name === "drawElements").length, 60);
      for (const name of ["uLight1","uLight2"]) {
        const path = steady.filter(c => c.name === "uniform2f" && c.args[0].name === name);
        assert.equal(path.length, 60);
        assert.notDeepEqual(path[0].args, path[59].args);
      }
      light.palette[2].g = 200;
      assert.ok(renderer.finishWall({ ...light, opacity: .3 }));
      const last = name => calls.findLast(c => c.args[0]?.name === name).args;
      assert.equal(last("uHighlight2")[2], 200 / 255);
      assert.equal(last("uOpacity")[1], .3);
      assert.ok(renderer.begin({ ...frame, dpiScale: 2, width: 75 }));
      assert.ok(renderer.finishWall(light));
      assert.equal(calls.findLast(c => c.name === "bindFramebuffer").args[1], null);
      assert.deepEqual(last("uLogicalSize").slice(1), [75,48]);
      assert.equal(last("uDpi")[1], 2);
    } finally { renderer.dispose(); }
  }
});

test("steady lighting reuses the output quad until the next material draw", () => {
  for (const version of [true, false]) {
    const { document, calls } = recordingGpu(version);
    const renderer = createIrisGpuRenderer(document, 40, "wall");
    const light = { palette: Array(3).fill({ r: 120, g: 80, b: 90, a: 1 }), timeSeconds: 0, opacity: 1 };
    const uploads = () => calls.filter(c => c.name === "bufferData" && c.args[1] instanceof Float32Array).length;
    try {
      assert.ok(renderer.begin({ width: 64, height: 64, rasterScale: 1, dpiScale: 1 }));
      for (let i = 0; i < 60; i++) assert.ok(renderer.finishWall({ ...light, timeSeconds: i / 60 }));
      assert.equal(calls.filter(c => c.name === "drawElements").length, 60);
      assert.equal(uploads(), 1);
      const image = { width: 8, height: 8 };
      const vertices = [{x:0,y:0,w:1},{x:64,y:0,w:1},{x:64,y:64,w:1},{x:0,y:64,w:1}];
      assert.ok(renderer.cover({ image, vertices, opacity: 1 }));
      assert.ok(renderer.finishWall(light));
      assert.equal(uploads(), 3, "the output quad must be restored after a cover");
    } finally { renderer.dispose(); }
  }
});

test("both GL versions upload the exact decoded image or Canvas once with straight alpha flags", () => {
  for (const webgl2 of [true, false]) {
    const env = recordingGpu(webgl2);
    const renderer = createIrisGpuRenderer(env.document);
    assert.ok(renderer);
    const image = { naturalWidth: 8, naturalHeight: 2, width: 1, height: 1, src: "local-controlled.png" };
    const canvas = { width: 8, height: 2 };
    const vertices = [{x:0,y:0,w:1},{x:64,y:0,w:1},{x:64,y:64,w:1},{x:0,y:64,w:1}];
    const palette = [{r:50,g:40,b:30},{r:30,g:60,b:40},{r:60,g:40,b:30}];
    try {
      for (let frame = 0; frame < 3; frame++) {
        assert.equal(renderer.begin({width:64,height:64,rasterScale:1,dpiScale:2}), true);
        assert.equal(renderer.cover({image,previous:canvas,mix:.5,vertices,opacity:89/255}), true);
        const vertexData = env.calls.findLast(call => call.name === "bufferData"
          && call.args[1] instanceof Float32Array && call.args[1].length === 28).args[1];
        for (const [index, [u, v]] of [[.375,0],[.625,0],[.625,1],[.375,1]].entries()) {
          assert.deepEqual([...vertexData.subarray(index * 7 + 3, index * 7 + 7)], [u, v, u, v],
            "default image and previous Canvas UVs use their decoded 8x2 dimensions");
        }
        assert.equal(renderer.finishWall({palette,timeSeconds:frame,opacity:1}), renderer.canvas);
        assert.equal(renderer.begin({width:64,height:64,rasterScale:1,dpiScale:2,transparent:true}), true);
        assert.equal(renderer.photo({image,vertices,palette,timeSeconds:frame,opacity:1}), true);
        assert.equal(renderer.finishPhoto(), renderer.canvas);
      }
      const uploads = env.calls.filter(call => call.name === "texImage2D" && call.args.length === 6);
      assert.equal(uploads.length, 2, "source textures are immutable and cached across frames and material paths");
      assert.deepEqual(uploads.map(call => call.args[5]), [image, canvas]);
      for (const upload of uploads) {
        const before = env.calls.slice(0, env.calls.indexOf(upload));
        const premul = before.findLast(call => call.name === "pixelStorei" && call.args[0] === env.gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL);
        const colorSpace = before.findLast(call => call.name === "pixelStorei" && call.args[0] === env.gl.UNPACK_COLORSPACE_CONVERSION_WEBGL);
        assert.equal(premul.args[1], false);
        assert.equal(colorSpace.args[1], env.gl.NONE);
      }
      const oversized = { naturalWidth: 5000, naturalHeight: 2, width: 1, height: 1, src: "too-large" };
      renderer.begin({width:64,height:64,rasterScale:1,dpiScale:1});
      assert.equal(renderer.photo({image:oversized,vertices,palette,timeSeconds:0,opacity:1}), false,
        "device bounds use decoded dimensions even when CSS width is small");
      assert.equal(env.calls.filter(call => call.name === "texImage2D" && call.args.length === 6).length, 2);
      assert.equal(image.src, "local-controlled.png", "renderer ownership never clears a source retained by a scene");
    } finally { renderer.dispose(); }
    assert.equal(renderer.available, false);
    assert.equal(env.listeners.size, 0);
  }
});

test("a bounded wall evicts cold textures while preserving shared and dissolving covers", () => {
  for (const webgl2 of [true, false]) {
    const env = recordingGpu(webgl2);
    const gpu = createIrisGpuRenderer(env.document, 40);
    const sources = Array.from({ length: 126 }, () => ({ width: 384, height: 384 }));
    const vertices = [{x:0,y:0,w:1},{x:64,y:0,w:1},{x:64,y:64,w:1},{x:0,y:64,w:1}];
    const uploads = () => env.calls.filter(c => c.name === "texImage2D" && c.args.length === 6).length;
    const deleted = () => env.calls.filter(c => c.name === "deleteTexture").length;
    try {
      assert.ok(gpu.begin({width:64,height:64,rasterScale:1,dpiScale:1}));
      for (let i = 19; i < sources.length; i++) {
        for (const image of sources.slice(0, 19)) assert.ok(gpu.cover({image,vertices,opacity:1}));
        assert.ok(gpu.cover({image:sources[i],previous:sources[i - 1],mix:.5,vertices,opacity:1}));
        assert.equal(uploads() - deleted(), Math.min(i + 1, 40));
      }
      assert.equal(uploads(), sources.length, "the stable pool and previous image were not re-uploaded");
      assert.ok(gpu.cover({image:sources[22],vertices,opacity:1}));
      assert.equal(uploads(), sources.length + 1, "older covers can be restored from the original");
      assert.equal(env.calls.filter(c => c.name === "texImage2D" && c.args.length === 9).length, 1);
    } finally { gpu.dispose(); }
    assert.equal(deleted(), sources.length + 2, "all uploads and one framebuffer texture released exactly once");
  }
});

test("GPU receives native RGBA without gain and the selected clip path", () => {
  const env = recordingGpu(true);
  const renderer = createIrisGpuRenderer(env.document);
  try {
    const palette = [{r:112,g:163,b:200,a:.25},{r:248,g:237,b:68,a:.5},{r:204,g:255,b:204,a:.75}];
    const vertices = [{x:0,y:0,w:1},{x:1180,y:0,w:1},{x:1180,y:760,w:1},{x:0,y:760,w:1}];
    renderer.begin({width:1180,height:760,rasterScale:2,dpiScale:3,transparent:true});
    assert.equal(renderer.photo({image:{width:8,height:8},vertices,palette,timeSeconds:0,pathIndex:2,opacity:1}), true);
    for (const [index,name] of ["uPrimary","uHighlight1","uHighlight2"].entries()) {
      const call = env.calls.findLast(call => call.name === "uniform4f" && call.args[0].name === name);
      const color = palette[index];
      assert.deepEqual(call.args.slice(1), [color.r/255,color.g/255,color.b/255,color.a]);
    }
    assert.deepEqual(env.calls.findLast(call => call.name === "uniform2f" && call.args[0].name === "uLight1").args.slice(1), [3540,456]);
    assert.deepEqual(env.calls.findLast(call => call.name === "uniform2f" && call.args[0].name === "uLight2").args.slice(1), [0,1140]);
  } finally { renderer.dispose(); }
});

test("text Overlay reads the completed photo without FBO feedback, uploads once and bounds its separate cache", () => {
  for (const version2 of [true, false]) {
    const env = recordingGpu(version2), renderer = createIrisGpuRenderer(env.document);
    const vertices = [{x:0,y:0,w:1},{x:64,y:0,w:1},{x:64,y:64,w:1},{x:0,y:64,w:1}];
    const uv = [{u:0,v:0},{u:1,v:0},{u:1,v:1},{u:0,v:1}];
    const image = {width:16,height:16}, atlas = {width:128,height:128};
    const palette = [{r:255,g:255,b:255},{r:0,g:0,b:0},{r:0,g:0,b:0}];
    const render = source => {
      renderer.begin({width:64,height:64,rasterScale:2,dpiScale:1,transparent:true});
      renderer.photo({image,vertices,palette,timeSeconds:10,opacity:1});
      const start = env.calls.length;
      renderer.finishPhoto([{atlas:source,glyphs:[{vertices,uv,opacity:.4}]}]);
      const calls = env.calls.slice(start);
      assert.ok(calls.find(call => call.name === "uniform1i" && call.args[0].name === "uBackground"));
      assert.equal(calls.findLast(call => call.name === "bindFramebuffer").args[1], null);
      assert.deepEqual(calls.findLast(call => call.name === "uniform2f").args.slice(1), [128,128]);
      assert.equal(calls.findLast(call => call.name === "uniform1f").args[1], .4);
    };
    try {
      render(atlas); render(atlas);
      assert.equal(env.calls.filter(call => call.name === "texImage2D" && call.args[5] === atlas).length, 1);
      for (let i = 0; i < 8; i++) render({width:128,height:128});
      assert.equal(env.calls.filter(call => call.name === "deleteTexture").length, 5, "only four text textures remain");
    } finally { renderer.dispose(); }
  }
});

function recordingGpu(webgl2) {
  const calls = [], listeners = new Map();
  let nextConstant = 1, nextHandle = 0;
  const functions = {
    NO_ERROR: 0,
    getShaderPrecisionFormat() { return {precision:23}; },
    getParameter() { return 4096; },
    getShaderParameter() { return true; },
    getProgramParameter() { return true; },
    getAttribLocation(_program,name) { return {aPosition:0,aUv:1,aPreviousUv:2}[name]; },
    getUniformLocation(_program,name) { return {name}; },
    isContextLost() { return false; },
    getError() { return 0; },
    checkFramebufferStatus() { return gl.FRAMEBUFFER_COMPLETE; },
  };
  const gl = new Proxy(functions, { get(target,name) {
    if (name in target) return target[name];
    if (/^[A-Z_0-9]+$/.test(name)) return target[name] = nextConstant++;
    return target[name] = (...args) => {
      calls.push({name,args});
      if (String(name).startsWith("create")) return {handle:++nextHandle};
    };
  } });
  const canvas = { width:0,height:0, getContext(type) { return type === "webgl2" && !webgl2 ? null : gl; },
    addEventListener(type,listener) { listeners.set(type,listener); }, removeEventListener(type) { listeners.delete(type); } };
  return {gl,calls,listeners,document:{createElement() { return canvas; }}};
}

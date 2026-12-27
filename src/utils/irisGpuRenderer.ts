import { createMosaicColorFieldMotion } from "./mosaicLighting.js";
import type { RgbColor } from "./nowPlayingCanvas.js";

export type IrisProjectedVertex = { x: number; y: number; w: number };
export type IrisTextureCoordinate = { u: number; v: number };
/** Clockwise order: top-left, top-right, bottom-right, bottom-left. */
export type IrisQuad<T> = readonly [T, T, T, T];
export type IrisMediaImage = HTMLImageElement | HTMLCanvasElement | ImageBitmap;
/** Decoded dimensions must not depend on an image's optional CSS size. */
export function irisMediaImageSize(image: IrisMediaImage) {
  return "naturalWidth" in image
    ? { width: image.naturalWidth, height: image.naturalHeight }
    : { width: image.width, height: image.height };
}
export type IrisPalette = readonly [RgbColor & { a?: number }, RgbColor & { a?: number }, RgbColor & { a?: number }, ...RgbColor[]];
export type IrisRasterSize = { width: number; height: number; rasterScale: number };
/** Integer framebuffer coordinates, origin at the lower left. */
export type IrisScissor = { x: number; y: number; width: number; height: number };
export type IrisFrame = {
  width: number; height: number; rasterScale: number; dpiScale: number; transparent?: boolean;
};
export type IrisCover = {
  image: IrisMediaImage;
  previous?: IrisMediaImage | null;
  mix?: number;
  vertices: IrisQuad<IrisProjectedVertex>;
  uv?: IrisQuad<IrisTextureCoordinate>;
  previousUv?: IrisQuad<IrisTextureCoordinate>;
  /** Final normalized D3DCOLOR alpha; the caller owns material/keyframe quantization. */
  opacity: number;
  backingOpacity?: number;
};
export type IrisPhoto = {
  image: IrisMediaImage;
  vertices: IrisQuad<IrisProjectedVertex>;
  uv?: IrisQuad<IrisTextureCoordinate>;
  palette: IrisPalette;
  timeSeconds: number;
  pathIndex?: number;
  opacity: number;
};
export type IrisTextGlyph = { vertices: IrisQuad<IrisProjectedVertex>; uv: IrisQuad<IrisTextureCoordinate>; opacity: number };
export type IrisTypography = { atlas: HTMLCanvasElement; glyphs: readonly IrisTextGlyph[] };
export type IrisGpuRenderer = {
  readonly available: boolean;
  readonly canvas: HTMLCanvasElement;
  readonly rasterSize: IrisRasterSize;
  begin(frame: IrisFrame, clip?: IrisScissor, clears?: readonly IrisScissor[]): boolean;
  cover(cover: IrisCover): boolean;
  finishWall(options: { palette: IrisPalette; timeSeconds: number; pathIndex?: number; opacity: number }): HTMLCanvasElement | null;
  photo(photo: IrisPhoto): boolean;
  finishPhoto(typography?: readonly IrisTypography[]): HTMLCanvasElement | null;
  dispose(): void;
};

const MAX_TEXTURES = 96;
const MAX_RASTER_PIXELS = 16_777_216;
const DEFAULT_UV: IrisQuad<IrisTextureCoordinate> = [
  { u: 0, v: 0 }, { u: 1, v: 0 }, { u: 1, v: 1 }, { u: 0, v: 1 },
];
const QUAD_INDICES = new Uint16Array([0, 1, 2, 0, 2, 3]);

/** Center-crop coordinates preserve the source aspect ratio without another raster. */
export function irisCoverCropUv(sourceWidth: number, sourceHeight: number, targetWidth = 1, targetHeight = 1): IrisQuad<IrisTextureCoordinate> {
  const sourceRatio = positive(sourceWidth) / positive(sourceHeight);
  const targetRatio = positive(targetWidth) / positive(targetHeight);
  const cropWidth = sourceRatio > targetRatio ? targetRatio / sourceRatio : 1;
  const cropHeight = sourceRatio > targetRatio ? 1 : sourceRatio / targetRatio;
  const left = (1 - cropWidth) / 2, top = (1 - cropHeight) / 2;
  return [{ u: left, v: top }, { u: left + cropWidth, v: top },
    { u: left + cropWidth, v: top + cropHeight }, { u: left, v: top + cropHeight }];
}

/** Store homogeneous clip XY rather than affine screen coordinates. */
export function irisQuadClipVertices(
  vertices: IrisQuad<IrisProjectedVertex>, width: number, height: number,
  uv: IrisQuad<IrisTextureCoordinate> = DEFAULT_UV,
  previousUv: IrisQuad<IrisTextureCoordinate> = uv,
): Float32Array {
  const values = new Float32Array(28);
  const logicalWidth = positive(width), logicalHeight = positive(height);
  for (let index = 0; index < 4; index += 1) {
    const point = vertices[index], coordinate = uv[index], previous = previousUv[index];
    if (![point.x, point.y, point.w, coordinate.u, coordinate.v, previous.u, previous.v].every(Number.isFinite) || point.w <= 0) {
      throw new RangeError("Iris vertices must contain finite coordinates and positive clip w");
    }
    const offset = index * 7;
    values[offset] = (2 * point.x / logicalWidth - 1) * point.w;
    values[offset + 1] = (1 - 2 * point.y / logicalHeight) * point.w;
    values[offset + 2] = point.w;
    values[offset + 3] = coordinate.u;
    values[offset + 4] = coordinate.v;
    values[offset + 5] = previous.u;
    values[offset + 6] = previous.v;
    if (![...values.subarray(offset, offset + 7)].every(Number.isFinite) || values[offset + 2] <= 0) {
      throw new RangeError("Iris clip coordinates exceed float32 range");
    }
  }
  return values;
}

/** Keep allocation proportional to the viewport and below both device limits. */
export function irisBoundedRasterSize(width: number, height: number, rasterScale: number, maximumEdge = 16_384): IrisRasterSize {
  const logicalWidth = positive(width), logicalHeight = positive(height);
  const scale = Math.min(2, positive(rasterScale), positive(maximumEdge) / Math.max(logicalWidth, logicalHeight),
    Math.sqrt(MAX_RASTER_PIXELS / logicalWidth / logicalHeight));
  if (scale <= 0 || !Number.isFinite(scale)) throw new RangeError("Iris raster scale is not representable");
  return { width: Math.max(1, Math.floor(logicalWidth * scale)),
    height: Math.max(1, Math.floor(logicalHeight * scale)), rasterScale: scale };
}

function positive(value: number) {
  if (!Number.isFinite(value) || value <= 0) throw new RangeError("Iris dimensions must be finite and positive");
  return value;
}

function unit(value: number) { return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0; }

const OUTPUT_QUAD = new Float32Array([-1, 1, 1, 0, 1, 0, 1, 1, 1, 1, 1, 1, 1, 1,
  1, -1, 1, 1, 0, 1, 0, -1, -1, 1, 0, 0, 0, 0]);

type Gl = WebGLRenderingContext | WebGL2RenderingContext;
type Program = { program: WebGLProgram; position: number; uv: number; previousUv: number; uniforms: Map<string, WebGLUniformLocation | null> };

const VERTEX_SHADER = `
attribute vec3 aPosition;
attribute vec2 aUv;
attribute vec2 aPreviousUv;
varying vec2 vUv;
varying vec2 vPreviousUv;
void main() {
  gl_Position = vec4(aPosition.xy, 0.0, aPosition.z);
  vUv = aUv;
  vPreviousUv = aPreviousUv;
}`;

const COVER_SHADER = `
precision highp float;
varying vec2 vUv;
varying vec2 vPreviousUv;
uniform sampler2D uPrevious;
uniform sampler2D uImage;
uniform float uMix;
uniform float uOpacity;
uniform float uBacking;
void main() {
  if (uBacking > 0.5) {
    gl_FragColor = vec4(0.0, 0.0, 0.0, uOpacity);
  } else {
    vec4 previous = texture2D(uPrevious, vPreviousUv);
    vec4 image = texture2D(uImage, vUv);
    float oldMaterial = (dot(previous.rgb, vec3(0.15, 0.55, 0.30)) - 0.5) * 0.85 + 0.5;
    float material = (dot(image.rgb, vec3(0.15, 0.55, 0.30)) - 0.5) * 0.85 + 0.5;
    float alpha = mix(previous.a, image.a, uMix);
    float mixed = mix(oldMaterial * previous.a, material * image.a, uMix);
    gl_FragColor = vec4(vec3(alpha > 0.0 ? mixed / alpha : 0.0), alpha * uOpacity);
  }
}`;

const LIGHTING_FUNCTIONS = `
uniform vec2 uLogicalSize;
uniform vec2 uRasterSize;
uniform float uDpi;
uniform vec4 uPrimary;
uniform vec4 uHighlight1;
uniform vec4 uHighlight2;
uniform vec2 uLight1;
uniform vec2 uLight2;
vec3 overlayColor(vec3 base, vec3 source) {
  return mix(2.0 * base * source, 1.0 - 2.0 * (1.0 - base) * (1.0 - source), step(vec3(0.5), base));
}
vec4 lightField(vec4 image) {
  vec2 pixel = vec2(gl_FragCoord.x / uRasterSize.x, 1.0 - gl_FragCoord.y / uRasterSize.y) * uLogicalSize * uDpi;
  vec2 d1 = pixel - uLight1;
  vec2 d2 = pixel - uLight2;
  float first = clamp(500.0 / (700.0 + dot(d1, d1) * 0.005), 0.0, 1.0);
  float second = clamp(500.0 / (700.0 + dot(d2, d2) * 0.005), 0.0, 1.0);
  vec3 field = overlayColor(vec3(800.0 / 1050.0), uHighlight1.rgb * first);
  field = overlayColor(field, uHighlight2.rgb * second);
  field = overlayColor(field, image.rgb * uPrimary.rgb);
  return vec4(field, 800.0 / 1050.0 + uHighlight1.a * first + uHighlight2.a * second + uPrimary.a);
}`;

const wallShader = (mono: boolean) => `
precision highp float;
varying vec2 vUv;
uniform sampler2D uImage;
uniform float uOpacity;
${LIGHTING_FUNCTIONS}
void main() {
  vec4 destination = texture2D(uImage, vUv)${mono ? ".rrra" : ""};
  vec4 field = lightField(vec4(1.0));
  vec3 lit = overlayColor(destination.rgb, field.rgb);
  gl_FragColor = vec4(mix(destination.rgb, lit, clamp(field.a * uOpacity, 0.0, 1.0)), destination.a);
}`;

const PHOTO_SHADER = `
precision highp float;
varying vec2 vUv;
uniform sampler2D uImage;
uniform float uOpacity;
${LIGHTING_FUNCTIONS}
void main() {
  vec4 image = texture2D(uImage, vUv);
  float gray = dot(image.rgb, vec3(0.15, 0.55, 0.30));
  image.rgb = (mix(image.rgb, vec3(gray), 0.9) - 0.5) * 0.95 + 0.5;
  // BackgroundLighting's Multiply selects Primary alpha, independent of Image.
  image.a = uPrimary.a;
  vec4 field = lightField(image);
  gl_FragColor = vec4(field.rgb, clamp(field.a * uOpacity, 0.0, 1.0));
}`;

const COPY_SHADER = `
precision highp float;
varying vec2 vUv;
uniform sampler2D uImage;
void main() { gl_FragColor = texture2D(uImage, vUv); }
`;

const TEXT_SHADER = `
precision highp float;
varying vec2 vUv;
uniform sampler2D uImage;
uniform sampler2D uBackground;
uniform vec2 uRasterSize;
uniform float uOpacity;
void main() {
  vec4 glyph = texture2D(uImage, vUv);
  vec3 base = texture2D(uBackground, gl_FragCoord.xy / uRasterSize).rgb;
  // The immutable atlas is a white mask; transparent padding must not tint
  // antialiased edges when a straight-alpha texture is linearly sampled.
  vec3 color = min(2.0 * base, vec3(1.0));
  // BlendedLabel uses Overlay color and Source2 (glyph) alpha.
  gl_FragColor = vec4(color, glyph.a * uOpacity);
}`;

type IrisScene = "wall" | "artist" | "both" | "opaque-wall";

/** A bounded media renderer; it has no clock and performs no GPU readback. */
export function createIrisGpuRenderer(ownerDocument: Document, sourceLimit = MAX_TEXTURES, scene: IrisScene = "both"): IrisGpuRenderer | null {
  const canvas = ownerDocument.createElement("canvas");
  let gl: Gl | null = null;
  let version2 = false;
  try {
    const attributes: WebGLContextAttributes = {
      alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false,
      preserveDrawingBuffer: false,
    };
    // Only the stage's opaque, single-pass output can bypass the extra
    // compositor queue. Keep its last frame intact between presentations.
    const agent = ownerDocument.defaultView?.navigator.userAgent ?? "";
    if (scene === "opaque-wall" && /Windows NT/.test(agent) && /Chrome\//.test(agent)) {
      try {
        gl = canvas.getContext("webgl2", {
          ...attributes, alpha: false, desynchronized: true, preserveDrawingBuffer: true,
        });
      } catch { /* Retry with the portable context below. */ }
    }
    gl ??= canvas.getContext("webgl2", attributes);
    version2 = Boolean(gl);
    if (!gl) gl = canvas.getContext("webgl", attributes);
  } catch { return null; }
  if (!gl) return null;
  let renderer: IrisGpuRenderer | null = null;
  try {
    renderer = initializeRenderer(canvas, gl, version2, sourceLimit, scene === "opaque-wall" ? "wall" : scene);
    return renderer;
  } finally {
    if (!renderer) retireContext(canvas, gl);
  }
}

// The renderer owns a private canvas. Deleting its textures alone leaves
// the drawing buffer and the context alive until the browser collects it.
function retireContext(canvas: HTMLCanvasElement, gl: Gl) {
  try {
    if (gl.isContextLost()) return;
    const extension = gl.getExtension("WEBGL_lose_context");
    if (extension) {
      extension.loseContext();
      return;
    }
  } catch { /* Extension access can be restricted by the driver. */ }
  canvas.width = canvas.height = 1;
}

function initializeRenderer(canvas: HTMLCanvasElement, context: Gl, version2: boolean, sourceLimit: number, scene: IrisScene): IrisGpuRenderer | null {
  if (typeof context.getShaderPrecisionFormat !== "function") return null;
  const highp = context.getShaderPrecisionFormat(context.FRAGMENT_SHADER, context.HIGH_FLOAT);
  if (!highp || highp.precision === 0) return null;
  let disposed = false, lost = false, started = false;
  let frame: IrisFrame = { width: 1, height: 1, rasterScale: 1, dpiScale: 1 };
  let raster: IrisRasterSize = { width: 1, height: 1, rasterScale: 1 };
  // Only the opaque unlit wall has three identical channels and constant
  // destination alpha. Decoded artwork and the final light pass stay RGBA.
  let mono = version2 && scene === "wall" ? context as WebGL2RenderingContext : null;
  let storage: "r8" | "rgba" | null = null;
  const maximumEdge = Math.min(context.getParameter(context.MAX_TEXTURE_SIZE) as number,
    context.getParameter(context.MAX_RENDERBUFFER_SIZE) as number);
  const textures = new Map<IrisMediaImage, WebGLTexture>();
  const textTextures = new Map<IrisMediaImage, WebGLTexture>();
  const failedTextures = new WeakSet<IrisMediaImage>();
  const vertexBuffer = context.createBuffer(), indexBuffer = context.createBuffer();
  const targetTexture = context.createTexture(), framebuffer = context.createFramebuffer();
  if (!vertexBuffer || !indexBuffer || !targetTexture || !framebuffer) {
    context.deleteBuffer(vertexBuffer); context.deleteBuffer(indexBuffer);
    context.deleteTexture(targetTexture); context.deleteFramebuffer(framebuffer);
    return null;
  }
  context.bindBuffer(context.ELEMENT_ARRAY_BUFFER, indexBuffer);
  context.bufferData(context.ELEMENT_ARRAY_BUFFER, QUAD_INDICES, context.STATIC_DRAW);

  function compileShader(type: number, source: string) {
    const shader = context.createShader(type);
    if (!shader) return null;
    if (version2) {
      source = "#version 300 es\n" + source.replace(/attribute /g, "in ")
        .replace(/varying /g, type === context.VERTEX_SHADER ? "out " : "in ")
        .replace(/texture2D\(/g, "texture(").replace(/gl_FragColor/g, "irisFragmentColor");
      if (type === context.FRAGMENT_SHADER) source = source.replace("precision highp float;", "precision highp float;\nout vec4 irisFragmentColor;");
    }
    context.shaderSource(shader, source);
    context.compileShader(shader);
    return shader;
  }

  // Submit the entire scene before the first driver round trip. Link status
  // covers compilation failures of either attached shader as well.
  const programs: WebGLProgram[] = [];
  const vertex = compileShader(context.VERTEX_SHADER, VERTEX_SHADER);
  function link(fragmentSource: string) {
    if (!vertex) return null;
    const program = context.createProgram();
    if (!program) return null;
    programs.push(program);
    const fragment = compileShader(context.FRAGMENT_SHADER, fragmentSource);
    if (!fragment) return null;
    context.attachShader(program, vertex);
    context.attachShader(program, fragment);
    context.linkProgram(program);
    context.deleteShader(fragment);
    return program;
  }
  const wall = scene !== "artist", artist = scene !== "wall";
  const cover = wall && link(COVER_SHADER);
  const light = wall && link(wallShader(!!mono));
  const photo = artist && link(PHOTO_SHADER);
  const copy = artist && link(COPY_SHADER);
  const text = artist && link(TEXT_SHADER);
  if (vertex) context.deleteShader(vertex);
  function resolve(program: WebGLProgram | null | false): Program | null {
    if (!program || !context.getProgramParameter(program, context.LINK_STATUS)) return null;
    return { program, position: context.getAttribLocation(program, "aPosition"), uv: context.getAttribLocation(program, "aUv"),
      previousUv: context.getAttribLocation(program, "aPreviousUv"), uniforms: new Map() };
  }
  const coverProgram = resolve(cover), wallProgram = resolve(light);
  const photoProgram = resolve(photo), copyProgram = resolve(copy), textProgram = resolve(text);
  if ((wall && (!coverProgram || !wallProgram)) || (artist && (!photoProgram || !copyProgram || !textProgram))) {
    programs.forEach(program => context.deleteProgram(program));
    context.deleteBuffer(vertexBuffer); context.deleteBuffer(indexBuffer);
    context.deleteTexture(targetTexture); context.deleteFramebuffer(framebuffer);
    return null;
  }

  const contextLost = (event: Event) => { event.preventDefault(); lost = true; started = false; };
  // Restored contexts have lost every resource; the caller recreates this renderer.
  canvas.addEventListener("webglcontextlost", contextLost);
  context.disable(context.DEPTH_TEST); context.disable(context.CULL_FACE); context.disable(context.DITHER);

  function available() { return !disposed && !lost && !context.isContextLost(); }
  function allocateTarget(next: IrisRasterSize, red: WebGL2RenderingContext | null): boolean {
    context.bindTexture(context.TEXTURE_2D, targetTexture);
    setTextureParameters(context);
    context.texImage2D(context.TEXTURE_2D, 0, red?.R8 ?? context.RGBA, next.width, next.height, 0,
      red?.RED ?? context.RGBA, context.UNSIGNED_BYTE, null);
    if (context.getError() !== context.NO_ERROR) return false;
    context.framebufferTexture2D(context.FRAMEBUFFER, context.COLOR_ATTACHMENT0, context.TEXTURE_2D, targetTexture, 0);
    return context.checkFramebufferStatus(context.FRAMEBUFFER) === context.FRAMEBUFFER_COMPLETE;
  }
  function location(program: Program, name: string) {
    if (!program.uniforms.has(name)) program.uniforms.set(name, context.getUniformLocation(program.program, name));
    return program.uniforms.get(name) ?? null;
  }
  function one(program: Program, name: string, value: number) { context.uniform1f(location(program, name), value); }
  function two(program: Program, name: string, x: number, y: number) { context.uniform2f(location(program, name), x, y); }
  function bindTexture(program: Program, name: string, texture: WebGLTexture, unitIndex: number) {
    context.activeTexture(context.TEXTURE0 + unitIndex); context.bindTexture(context.TEXTURE_2D, texture);
    context.uniform1i(location(program, name), unitIndex);
  }
  // This renderer has exclusive use of its context. A lighting-only pass
  // leaves the same program and vertex buffer bound for the next frame.
  let outputProgram: Program | null = null;
  let outputBound = false;
  function geometry(program: Program, data: Float32Array) {
    outputBound = false;
    outputProgram = null;
    context.useProgram(program.program);
    context.bindBuffer(context.ARRAY_BUFFER, vertexBuffer);
    context.bufferData(context.ARRAY_BUFFER, data, context.DYNAMIC_DRAW);
    context.enableVertexAttribArray(program.position);
    context.vertexAttribPointer(program.position, 3, context.FLOAT, false, 28, 0);
    if (program.uv >= 0) {
      context.enableVertexAttribArray(program.uv);
      context.vertexAttribPointer(program.uv, 2, context.FLOAT, false, 28, 12);
    }
    if (program.previousUv >= 0) {
      context.enableVertexAttribArray(program.previousUv);
      context.vertexAttribPointer(program.previousUv, 2, context.FLOAT, false, 28, 20);
    }
    context.bindBuffer(context.ELEMENT_ARRAY_BUFFER, indexBuffer);
  }
  function drawQuad() { context.drawElements(context.TRIANGLES, 6, context.UNSIGNED_SHORT, 0); }
  function blend() {
    context.enable(context.BLEND);
    context.blendEquationSeparate(context.FUNC_ADD, context.FUNC_ADD);
    context.blendFuncSeparate(context.SRC_ALPHA, context.ONE_MINUS_SRC_ALPHA, context.ONE, context.ONE);
  }
  function sourceTexture(source: IrisMediaImage, cache = textures, maximum = sourceLimit): WebGLTexture | null {
    const cached = cache.get(source);
    if (cached) { cache.delete(source); cache.set(source, cached); return cached; }
    const { width, height } = irisMediaImageSize(source);
    if (failedTextures.has(source) || width < 1 || height < 1 || Math.max(width, height) > maximumEdge) return null;
    outputBound = false;
    const texture = context.createTexture();
    if (!texture) return null;
    try {
      context.activeTexture(context.TEXTURE0); context.bindTexture(context.TEXTURE_2D, texture);
      setTextureParameters(context);
      // Source UVs start at the top-left. Keeping DOM row order also avoids a
      // second Y inversion; framebuffer copies use the opposite UV ordering.
      context.pixelStorei(context.UNPACK_FLIP_Y_WEBGL, false);
      context.pixelStorei(context.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      context.pixelStorei(context.UNPACK_COLORSPACE_CONVERSION_WEBGL, context.NONE);
      context.texImage2D(context.TEXTURE_2D, 0, context.RGBA, context.RGBA, context.UNSIGNED_BYTE, source);
      if (context.getError() !== context.NO_ERROR) throw new Error("Iris texture upload failed");
    } catch { context.deleteTexture(texture); failedTextures.add(source); return null; }
    cache.set(source, texture);
    if (cache.size > maximum) {
      const oldest = cache.keys().next().value;
      if (oldest) { context.deleteTexture(cache.get(oldest)!); cache.delete(oldest); }
    }
    return texture;
  }
  const colorNames = ["uPrimary", "uHighlight1", "uHighlight2"];
  const wallColors: (RgbColor & { a?: number })[] = [];
  let wallFrame: IrisFrame | null = null;
  let wallOpacity = -1;
  function lighting(program: Program, palette: IrisPalette, timeSeconds: number, pathIndex = 0) {
    const positions = createMosaicColorFieldMotion(timeSeconds, pathIndex);
    const dpi = Math.max(1, frame.dpiScale);
    // Uniforms belong to the linked program, even across intervening cover draws.
    if (program !== wallProgram || wallFrame !== frame) {
      two(program, "uLogicalSize", frame.width, frame.height); two(program, "uRasterSize", raster.width, raster.height);
      one(program, "uDpi", dpi);
      if (program === wallProgram) wallFrame = frame;
    }
    for (let i = 0; i < colorNames.length; ++i) {
      const color: RgbColor & { a?: number } = palette[i];
      const last = program === wallProgram ? wallColors[i] : undefined;
      if (last && last.r === color.r && last.g === color.g && last.b === color.b && last.a === color.a) continue;
      context.uniform4f(location(program, colorNames[i]), unit(color.r / 255), unit(color.g / 255), unit(color.b / 255), unit(color.a ?? 1));
      if (program === wallProgram) wallColors[i] = { ...color };
    }
    two(program, "uLight1", positions.highlight1[0] * frame.width * dpi, positions.highlight1[1] * frame.height * dpi);
    two(program, "uLight2", positions.highlight2[0] * frame.width * dpi, positions.highlight2[1] * frame.height * dpi);
  }
  function outputGeometry(program: Program) {
    if (outputBound && outputProgram === program) return;
    context.disable(context.SCISSOR_TEST);
    // FBO texture coordinates use GL's lower-left origin.
    if (outputProgram !== program) {
      geometry(program, OUTPUT_QUAD);
      outputProgram = program;
    }
    context.bindFramebuffer(context.FRAMEBUFFER, null); context.viewport(0, 0, raster.width, raster.height);
    context.disable(context.BLEND);
    bindTexture(program, "uImage", targetTexture!, 0);
    outputBound = true;
  }

  return {
    get available() { return available(); }, canvas,
    get rasterSize() { return { ...raster }; },
    begin(nextFrame, clip, clears) {
      started = false;
      outputBound = false;
      if (!available()) return false;
      try {
        positive(nextFrame.dpiScale);
        const nextRaster = irisBoundedRasterSize(nextFrame.width, nextFrame.height, nextFrame.rasterScale, maximumEdge);
        const red = nextFrame.transparent ? null : mono;
        const allocate = storage !== (red ? "r8" : "rgba") || nextRaster.width !== raster.width || nextRaster.height !== raster.height;
        if ((clip || clears) && allocate) return false;
        frame = { ...nextFrame };
        if (canvas.width !== nextRaster.width || canvas.height !== nextRaster.height) {
          canvas.width = nextRaster.width; canvas.height = nextRaster.height;
        }
        context.bindFramebuffer(context.FRAMEBUFFER, framebuffer);
        if (allocate) {
          storage = null;
          if (allocateTarget(nextRaster, red)) storage = red ? "r8" : "rgba";
          else {
            if (!red || !available()) return false;
            mono = null;
            if (!allocateTarget(nextRaster, null)) return false;
            storage = "rgba";
          }
        }
        raster = nextRaster;
        context.viewport(0, 0, raster.width, raster.height); context.disable(context.BLEND);
        if (nextFrame.transparent) context.clearColor(0, 0, 0, 0);
        else context.clearColor(3 / 255, 3 / 255, 3 / 255, 1);
        if (clears) {
          // The unrotated cell faces are disjoint. A partial entrance needs
          // separate erases but no scissor on subsequent cover draws.
          context.enable(context.SCISSOR_TEST);
          for (const area of clears) {
            context.scissor(area.x, area.y, area.width, area.height);
            context.clear(context.COLOR_BUFFER_BIT);
          }
          context.disable(context.SCISSOR_TEST);
        } else {
          if (clip) {
            context.enable(context.SCISSOR_TEST);
            context.scissor(clip.x, clip.y, clip.width, clip.height);
          }
          context.clear(context.COLOR_BUFFER_BIT);
        }
        started = true;
        return true;
      } catch { return false; }
    },
    cover(options) {
      if (!coverProgram || !started || !available()) return false;
      const image = sourceTexture(options.image);
      const previous = options.previous && options.previous !== options.image ? sourceTexture(options.previous) : image;
      if (!image || !previous) return false;
      try {
        let uv = options.uv, previousUv = options.previousUv;
        if (!uv) {
          const size = irisMediaImageSize(options.image);
          uv = irisCoverCropUv(size.width, size.height);
        }
        if (!previousUv) {
          const size = irisMediaImageSize(options.previous ?? options.image);
          previousUv = irisCoverCropUv(size.width, size.height);
        }
        context.bindFramebuffer(context.FRAMEBUFFER, framebuffer);
        geometry(coverProgram, irisQuadClipVertices(options.vertices, frame.width, frame.height,
          uv, previousUv));
        bindTexture(coverProgram, "uImage", image, 0); bindTexture(coverProgram, "uPrevious", previous, 1);
        blend();
        const backingOpacity = unit(options.backingOpacity ?? 1);
        if (backingOpacity > 0) {
          one(coverProgram, "uBacking", 1); one(coverProgram, "uOpacity", backingOpacity); drawQuad();
        }
        one(coverProgram, "uBacking", 0); one(coverProgram, "uMix", unit(options.mix ?? 1));
        one(coverProgram, "uOpacity", unit(options.opacity)); drawQuad();
        return available();
      } catch { return false; }
    },
    finishWall(options) {
      if (!wallProgram || !started || !available()) return null;
      outputGeometry(wallProgram); lighting(wallProgram, options.palette, options.timeSeconds, options.pathIndex);
      const opacity = unit(options.opacity);
      if (opacity !== wallOpacity) {
        one(wallProgram, "uOpacity", opacity);
        wallOpacity = opacity;
      }
      drawQuad();
      return available() ? canvas : null;
    },
    photo(options) {
      if (!photoProgram || !started || !available()) return false;
      const texture = sourceTexture(options.image);
      if (!texture) return false;
      try {
        context.bindFramebuffer(context.FRAMEBUFFER, framebuffer);
        geometry(photoProgram, irisQuadClipVertices(options.vertices, frame.width, frame.height, options.uv));
        bindTexture(photoProgram, "uImage", texture, 0); lighting(photoProgram, options.palette, options.timeSeconds, options.pathIndex);
        one(photoProgram, "uOpacity", unit(options.opacity)); blend(); drawQuad();
        return available();
      } catch { return false; }
    },
    finishPhoto(typography = []) {
      if (!copyProgram || !textProgram || !started || !available()) return null;
      outputGeometry(copyProgram); drawQuad();
      for (const layer of typography) {
        if (!layer.glyphs.length) continue;
        const texture = sourceTexture(layer.atlas, textTextures, 4);
        if (!texture) continue;
        for (const glyph of layer.glyphs) {
          geometry(textProgram, irisQuadClipVertices(glyph.vertices, frame.width, frame.height, glyph.uv));
          bindTexture(textProgram, "uImage", texture, 0);
          // Read the completed photo FBO while writing to the default buffer.
          bindTexture(textProgram, "uBackground", targetTexture!, 1);
          two(textProgram, "uRasterSize", raster.width, raster.height);
          one(textProgram, "uOpacity", unit(glyph.opacity)); blend(); drawQuad();
        }
      }
      return available() ? canvas : null;
    },
    dispose() {
      if (disposed) return;
      disposed = true; started = false;
      canvas.removeEventListener("webglcontextlost", contextLost);
      textures.forEach(texture => context.deleteTexture(texture)); textures.clear();
      textTextures.forEach(texture => context.deleteTexture(texture)); textTextures.clear();
      programs.forEach(program => context.deleteProgram(program));
      context.deleteBuffer(vertexBuffer); context.deleteBuffer(indexBuffer);
      context.deleteTexture(targetTexture); context.deleteFramebuffer(framebuffer);
      retireContext(canvas, context);
    },
  };
}

function setTextureParameters(gl: Gl) {
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
}

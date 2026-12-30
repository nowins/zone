import { NOW_PLAYING_MOTION } from "../motion/tokens";
import { useContext, useEffect, useMemo, useRef } from "react";
import { retireAfterDeparture } from "../motion/surfaceSnapshot";
import { CoverAccessContext, type CoverAccess } from "../app/coverAccess";
import type { CollectionIndex } from "../utils/collectionEntities";
import type { AlbumGroup, Track } from "../types";
import { useReducedMotion } from "../motion/useReducedMotion";
import { buildNowPlayingWall, WALL_MAX_IMAGE_CACHE } from "../utils/nowPlayingWall";
import { isDocumentVisible, WINDOW_VISIBILITY_EVENT } from "../utils/visualizerBus";
import { createMosaicCamera, drawProjectedMosaicImage, projectMosaicPoint, type MosaicCamera } from "../utils/mosaicProjection";
import { applyMosaicCoverMaterial, mosaicCoverVertexAlpha, MOSAIC_COVER_MATERIAL } from "../utils/mosaicCoverMaterial";
import { createIrisGpuRenderer, irisMediaImageSize, type IrisMediaImage, type IrisGpuRenderer } from "../utils/irisGpuRenderer";
import { drawGpuWall } from "../utils/mosaicGpuWall";
import { createMosaicLightingSampler } from "../utils/mosaicLighting";
import { advanceMosaicPalette, createMosaicPaletteClock, randomMosaicLightPath, type LightingPalette, type MosaicPaletteClock } from "../utils/mosaicPalette";
import {
  buildCanvasMosaicTiles,
  advanceMosaicArtwork,
  createMosaicFlipState,
  createMosaicMotion,
  mosaicLightRevealAmount,
  mosaicTileRevealAmount,
  mosaicTileRevealScale,
  mosaicFlipFrame,
  updateMosaicFlipState,
  type MosaicFlipState,
  type MosaicTile,
  type MosaicArtworkState,
} from "../utils/nowPlayingCanvas";

const imageReadyListeners = new Set<() => void>();
type WallCache = {
  access: CoverAccess;
  images: Map<string, IrisMediaImage>;
  pending: Map<string, Promise<IrisMediaImage | null>>;
  takeReturning?: () => IrisGpuRenderer | undefined;
};

const caches = new WeakMap<CoverAccess, WallCache>();
function wallCacheFor(access: CoverAccess): WallCache {
  let cache = caches.get(access);
  if (!cache) {
    cache = { access, images: new Map(), pending: new Map() };
    caches.set(access, cache);
  }
  return cache;
}
// Only a navigation that has already reversed can transfer a renderer. No
// ordinary exit retains a warm context, and an interrupted mount has a deadline.
function returnWall(cache: WallCache, renderer: IrisGpuRenderer) {
  cache.takeReturning?.()?.dispose();
  const take = () => {
    if (cache.takeReturning !== take) return;
    delete cache.takeReturning;
    window.clearTimeout(deadline);
    window.removeEventListener("resize", discard);
    document.removeEventListener("visibilitychange", discard);
    document.removeEventListener(WINDOW_VISIBILITY_EVENT, discard);
    renderer.canvas.removeEventListener("webglcontextlost", discard);
    return renderer;
  };
  const discard = () => take()?.dispose();
  const deadline = window.setTimeout(discard, NOW_PLAYING_MOTION.coverExit);
  cache.takeReturning = take;
  window.addEventListener("resize", discard);
  document.addEventListener("visibilitychange", discard);
  document.addEventListener(WINDOW_VISIBILITY_EVENT, discard);
  renderer.canvas.addEventListener("webglcontextlost", discard);
}

const turnSurfaces = new WeakMap<IrisMediaImage, HTMLCanvasElement>();
const coverMaterials = new WeakMap<IrisMediaImage, HTMLCanvasElement>();
const MAX_WALL_IMAGE_EDGE = 384;
const WALL_IMAGE_LOAD_CONCURRENCY = 4;
const EMPTY_QUEUE: Track[] = [];
const imageLoadWaiters: Array<() => void> = [];
let activeImageLoadCount = 0;
const WALL_PRELOAD_TIMEOUT_MS = 1_600;
const COLOR_FIELD_WIDTH = 112;
const COLOR_FIELD_FRAME_INTERVAL_MS = 42;

type MosaicColorFieldRenderer = {
  canvas: HTMLCanvasElement;
  context: CanvasRenderingContext2D;
  imageData: ImageData;
  aspectRatio: number;
  lastUpdateAt: number;
  sampleWidth: number;
  sampleHeight: number;
  dpiScale: number;
};

type MosaicFlipArtwork = {
  tileIndex: number;
  startedAt: number;
  front: IrisMediaImage;
  back: IrisMediaImage;
};

type MosaicTileArtwork = { image: IrisMediaImage | null; previous: IrisMediaImage | null; mix: number };

type PreparedCell = {
  tile: MosaicTile;
  tileReveal: number;
  revealScale: number;
  flip: TileFlip;
  frame: MosaicTileArtwork;
};
type PreparedGrid = { settled: PreparedCell[] | null };

export function NowPlayingMosaicCanvas({
  collectionIndex,
  tracks,
  queue = EMPTY_QUEUE,
  activeTrack,
  isPlaying,
}: {
  collectionIndex?: CollectionIndex;
  tracks: Track[];
  queue?: Track[];
  activeTrack: Track | null;
  isPlaying: boolean;
}) {
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const sizeRef = useRef({ width: 0, height: 0, dpr: 1, dpiScale: 1 });
  const tilesRef = useRef<MosaicTile[]>([]);
  const artworkRef = useRef<Array<MosaicArtworkState<IrisMediaImage>>>([]);
  const albumsRef = useRef<AlbumGroup[]>([]);
  const pendingAlbumsRef = useRef<AlbumGroup[] | null>(null);
  const isPlayingRef = useRef(isPlaying);
  const paletteClockRef = useRef<MosaicPaletteClock | null>(null);
  const lightPathRef = useRef<number | null>(null);
  if (!paletteClockRef.current) {
    const clock = createMosaicPaletteClock();
    // Prepare the wall's first light colors before covers reveal. Replaying a
    // zero-RGBA entrance here exposes gray covers, then a black field, then color.
    // Subsequent palette changes and individual photo entrances keep their clocks.
    clock.from = clock.target;
    clock.palette = clock.target;
    paletteClockRef.current = clock;
  }
  if (lightPathRef.current === null) lightPathRef.current = randomMosaicLightPath();
  const colorFieldRendererRef = useRef<MosaicColorFieldRenderer | null>(null);
  const flipRef = useRef<MosaicFlipState>(createMosaicFlipState());
  const flipArtworkRef = useRef<MosaicFlipArtwork | null>(null);
  const frameRef = useRef<number | null>(null);
  const lastTimeRef = useRef<number | null>(null);
  const invalidateRef = useRef<() => void>(() => {});
  const settleUntilRef = useRef(0);
  const sceneTimeRef = useRef(0);
  const wallRevealStartedAtRef = useRef(Number.NEGATIVE_INFINITY);
  const wallEntranceStartedRef = useRef(false);
  const motionEnabledRef = useRef(true);
  const reducedMotion = useReducedMotion();
  const wallCache = wallCacheFor(useContext(CoverAccessContext));
  const cacheRef = useRef(wallCache);
  const wallAlbums = useMemo(() => buildNowPlayingWall(tracks, activeTrack, queue, collectionIndex), [tracks, activeTrack, queue, collectionIndex]);
  const wallKey = wallAlbums.map(album => album.coverPath ?? "").join("\0");

  useEffect(() => {
    isPlayingRef.current = isPlaying;
    invalidateRef.current();
  }, [isPlaying]);

  useEffect(() => {
    // Keep the pool's index identities stable until the visible turn lands.
    if (flipRef.current.tileIndex >= 0) pendingAlbumsRef.current = wallAlbums;
    else {
      albumsRef.current = wallAlbums;
      pendingAlbumsRef.current = null;
      flipRef.current = createMosaicFlipState();
    }
    const { width, height } = sizeRef.current;
    if (tilesRef.current.length === 0 && width > 0 && height > 0) {
      tilesRef.current = buildCanvasMosaicTiles(width, height, wallAlbums);
    }
    // StrictMode and metadata updates must not skip or restart an entrance
    // already in flight. Artwork has its own progressive loading/dissolves.
    if (!wallEntranceStartedRef.current) {
      wallEntranceStartedRef.current = true;
      wallRevealStartedAtRef.current = performance.now();
    }
    invalidateRef.current();

    cacheRef.current = wallCache;
    return preloadWallImagesProgressively(wallAlbums, wallCache);
  }, [wallKey, wallCache]);

  useEffect(() => {
    motionEnabledRef.current = !reducedMotion;
    invalidateRef.current();
  }, [reducedMotion]);

  useEffect(() => {
    const surface = surfaceRef.current;
    if (!surface) return;

    let resolutionQuery: MediaQueryList | null = null;
    const resize = () => {
      const rect = surface.getBoundingClientRect();
      const dpiScale = Math.max(1, window.devicePixelRatio || 1);
      if (!resolutionQuery || sizeRef.current.dpiScale !== dpiScale) {
        resolutionQuery?.removeEventListener("change", resize);
        resolutionQuery = window.matchMedia(`(resolution: ${dpiScale}dppx)`);
        resolutionQuery.addEventListener("change", resize);
      }
      const dpr = Math.min(dpiScale, 2);
      const width = Math.max(1, Math.floor(rect.width));
      const height = Math.max(1, Math.floor(rect.height));
      if (sizeRef.current.width === width && sizeRef.current.height === height && sizeRef.current.dpiScale === dpiScale) return;
      const geometryChanged = sizeRef.current.width !== width || sizeRef.current.height !== height;
      sizeRef.current = { width, height, dpr, dpiScale };
      invalidateRef.current();
      if (!geometryChanged) return;
      const previousTiles = tilesRef.current;
      const previousById = new Map(previousTiles.map((tile, index) => [tile.id, { tile, artwork: artworkRef.current[index] }]));
      const turningId = previousTiles[flipRef.current.tileIndex]?.id;
      const lastTurningId = previousTiles[flipRef.current.lastTileIndex]?.id;
      tilesRef.current = albumsRef.current.length > 0
        ? buildCanvasMosaicTiles(width, height, albumsRef.current)
        : [];
      artworkRef.current = tilesRef.current.map(tile => {
        const previous = previousById.get(tile.id);
        if (previous) tile.albumIndex = previous.tile.albumIndex;
        return previous?.artwork ?? { image: null, previous: null, startedAt: 0 };
      });
      const turningIndex = tilesRef.current.findIndex(tile => tile.id === turningId);
      flipRef.current.lastTileIndex = tilesRef.current.findIndex(tile => tile.id === lastTurningId);
      if (turningId && turningIndex < 0) {
        flipRef.current = createMosaicFlipState();
        flipArtworkRef.current = null;
      } else if (turningId) {
        flipRef.current.tileIndex = turningIndex;
        if (flipArtworkRef.current) flipArtworkRef.current.tileIndex = turningIndex;
      }
    };

    const observer = new ResizeObserver(resize);
    observer.observe(surface);
    window.addEventListener("resize", resize);
    resize();
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", resize);
      resolutionQuery?.removeEventListener("change", resize);
    };
  }, []);

  useEffect(() => {
    const surface = surfaceRef.current;
    if (!surface) return;
    // Undefined until the first visible frame, null after a rejected context.
    let gpu: IrisGpuRenderer | null | undefined;
    let fallback: HTMLCanvasElement | null = null;
    const grid: PreparedGrid = { settled: null };
    const releaseGpu = () => {
      gpu?.canvas.removeEventListener("webglcontextlost", invalidate);
      gpu?.dispose();
      gpu = null;
    };
    const getFallback = () => {
      const canvas = fallback ??= surface.ownerDocument.createElement("canvas");
      canvas.className = "now-mosaic-canvas";
      const { width, height, dpr } = sizeRef.current;
      const pixelWidth = Math.floor(width * dpr), pixelHeight = Math.floor(height * dpr);
      if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
      if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
      const context = canvas.getContext("2d");
      return context ? { canvas, context } : null;
    };

    const draw = (time: number) => {
      try {
        if (gpu === undefined) {
          const returning = cacheRef.current.takeReturning?.();
          if (returning?.available && returning.canvas.ownerDocument === surface.ownerDocument) gpu = returning;
          else {
            returning?.dispose();
            try { gpu = createIrisGpuRenderer(surface.ownerDocument, WALL_MAX_IMAGE_CACHE, "opaque-wall"); }
            catch { gpu = null; }
          }
          gpu?.canvas.addEventListener("webglcontextlost", invalidate);
        }
        const previousTime = lastTimeRef.current ?? time;
        const deltaSeconds = Math.min(0.08, Math.max(0, (time - previousTime) / 1000));
        lastTimeRef.current = time;
        const motionEnabled = motionEnabledRef.current;
        sceneTimeRef.current += deltaSeconds * (motionEnabled ? (isPlayingRef.current ? 1 : 0) : 0);
        const palette = advanceMosaicPalette(paletteClockRef.current!, deltaSeconds * 1000, isPlayingRef.current, !motionEnabled);
        const wall = drawMosaic(
          getFallback,
          sizeRef.current,
          tilesRef.current,
          albumsRef.current,
          palette,
          isPlayingRef.current && pendingAlbumsRef.current === null,
          flipRef.current,
          time,
          sceneTimeRef.current,
          lightPathRef.current!,
          wallRevealStartedAtRef.current,
          motionEnabled,
          colorFieldRendererRef,
          artworkRef.current,
          flipArtworkRef,
          gpu,
          cacheRef.current.images,
          grid,
        );
        if (wall) {
          if (gpu && wall !== gpu.canvas) releaseGpu();
          if (surface.firstChild !== wall) {
            wall.className = "now-mosaic-canvas";
            surface.replaceChildren(wall);
          }
        }
        if (flipRef.current.tileIndex < 0 && pendingAlbumsRef.current) {
          grid.settled = null;
          albumsRef.current = pendingAlbumsRef.current;
          pendingAlbumsRef.current = null;
          flipRef.current = createMosaicFlipState();
          // A queued pool can land after playback has paused and the previous
          // settle window expired. Its first draw and dissolves still need time.
          settleUntilRef.current = time + NOW_PLAYING_MOTION.canvasSettle;
        }
      } catch (error) {
        if (import.meta.env.DEV) console.error("[now-playing:mosaic] draw failed", error);
        frameRef.current = null;
        lastTimeRef.current = null;
        return;
      }
      if (isDocumentVisible() && ((isPlayingRef.current && motionEnabledRef.current) || flipRef.current.tileIndex >= 0
        || (!grid.settled && (time < settleUntilRef.current || artworkRef.current.some(state => state.previous)))
        || (motionEnabledRef.current && time < wallRevealStartedAtRef.current + NOW_PLAYING_MOTION.mosaicLightReveal))) {
        frameRef.current = window.requestAnimationFrame(draw);
      } else {
        frameRef.current = null;
        lastTimeRef.current = null;
      }
    };

    const sync = () => {
      if (!isDocumentVisible()) {
        if (frameRef.current) window.cancelAnimationFrame(frameRef.current);
        frameRef.current = null;
        lastTimeRef.current = null;
        return;
      }
      if (!frameRef.current) {
        frameRef.current = window.requestAnimationFrame(draw);
      }
    };
    const invalidate = () => {
      // Decode, album, viewport, motion and visibility changes all arrive here.
      grid.settled = null;
      settleUntilRef.current = performance.now() + NOW_PLAYING_MOTION.canvasSettle;
      sync();
    };
    invalidateRef.current = invalidate;
    // React StrictMode runs mount effects twice in development. The first
    // cleanup cancels its pending frame; never let that cancelled request id
    // make the second setup believe a loop is still alive.
    if (frameRef.current !== null) window.cancelAnimationFrame(frameRef.current);
    frameRef.current = null;
    imageReadyListeners.add(invalidate);
    invalidate();
    document.addEventListener("visibilitychange", invalidate);
    document.addEventListener(WINDOW_VISIBILITY_EVENT, invalidate);
    return () => {
      document.removeEventListener("visibilitychange", invalidate);
      document.removeEventListener(WINDOW_VISIBILITY_EVENT, invalidate);
      invalidateRef.current = () => {};
      imageReadyListeners.delete(invalidate);
      if (frameRef.current) window.cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
      lastTimeRef.current = null;
      gpu?.canvas.removeEventListener("webglcontextlost", invalidate);
      retireAfterDeparture(surface, reversing => {
        if (reversing && gpu?.available && isDocumentVisible()) {
          returnWall(cacheRef.current, gpu);
          gpu = null;
        } else releaseGpu();
        surface.replaceChildren();
        if (fallback) fallback.width = fallback.height = 0;
        fallback = null;
      });
    };
  }, []);

  return <div ref={surfaceRef} className="now-mosaic-surface" aria-hidden="true" />;
}

function drawMosaic(
  getFallback: () => { canvas: HTMLCanvasElement; context: CanvasRenderingContext2D } | null,
  size: { width: number; height: number; dpr: number; dpiScale: number },
  tiles: MosaicTile[],
  albums: AlbumGroup[],
  palette: LightingPalette,
  isPlaying: boolean,
  flipState: MosaicFlipState,
  time: number,
  sceneSeconds: number,
  lightPath: number,
  wallRevealStartedAt: number,
  motionEnabled: boolean,
  colorFieldRendererRef: { current: MosaicColorFieldRenderer | null },
  artwork: Array<MosaicArtworkState<IrisMediaImage>>,
  flipArtworkRef: { current: MosaicFlipArtwork | null },
  gpu: IrisGpuRenderer | null,
  imageCache: Map<string, IrisMediaImage>,
  grid: PreparedGrid,
) {
  const { width, height, dpr } = size;
  if (width <= 1 || height <= 1) return null;

  updateMosaicFlipState(flipState, tiles, {
    isPlaying: isPlaying && motionEnabled,
    albums,
    time: motionEnabled ? time : Math.max(time, flipState.startedAt + flipState.duration + 1),
    canFlipTile: (tile, index) => {
      const path = albums[tile.albumIndex]?.coverPath;
      const state = artwork[index];
      return Boolean(path && state?.image === imageCache.get(path) && !state.previous
        && mosaicTileRevealAmount(tile.seed, time - wallRevealStartedAt, motionEnabled) === 1);
    },
    canUseAlbum: index => Boolean(albums[index]?.coverPath && imageCache.has(albums[index].coverPath!)),
  });
  if (flipArtworkRef.current && (flipState.tileIndex !== flipArtworkRef.current.tileIndex
    || flipState.startedAt !== flipArtworkRef.current.startedAt)) {
    grid.settled = null;
    const completed = flipArtworkRef.current;
    const state = artwork[completed.tileIndex];
    if (state) {
      state.image = completed.back;
      state.previous = null;
    }
    flipArtworkRef.current = null;
  }
  if (flipState.tileIndex >= 0 && !flipArtworkRef.current) {
    const front = artwork[flipState.tileIndex]?.image;
    const path = albums[flipState.toAlbumIndex]?.coverPath;
    const back = path ? imageCache.get(path) : null;
    if (front && back) flipArtworkRef.current = { tileIndex: flipState.tileIndex, startedAt: flipState.startedAt, front, back };
  }
  const motion = createMosaicMotion(motionEnabled ? sceneSeconds : 0);
  const camera = createMosaicCamera(width, height, motion.scale, motion.driftX, motion.driftY, size.dpiScale);
  const revealElapsed = time - wallRevealStartedAt;
  const wallReveal = mosaicLightRevealAmount(revealElapsed, motionEnabled);

  // Advance artwork once before choosing a renderer. A rejected GPU frame can
  // then redraw every tile without retargeting a dissolve or changing a turn.
  const base = grid.settled;
  const fallbackImages = base ? [] : albums.flatMap(album =>
    album.coverPath ? imageCache.get(album.coverPath) ?? [] : []);
  const prepare = (tile: MosaicTile, index: number): PreparedCell => {
    const tileReveal = mosaicTileRevealAmount(tile.seed, revealElapsed, motionEnabled);
    const flip = flipState.tileIndex === index && flipArtworkRef.current
      ? { progress: (time - flipState.startedAt) / flipState.duration, direction: flipState.direction, artwork: flipArtworkRef.current }
      : null;
    const state = artwork[index] ??= { image: null, previous: null, startedAt: 0 };
    const isFlipping = flip !== null && flip.progress >= 0 && flip.progress <= 1;
    const turn = mosaicFlipFrame(isFlipping ? flip.progress * NOW_PLAYING_MOTION.mosaicTurnFade : 0);
    const path = albums[tile.albumIndex]?.coverPath;
    const candidate = path ? imageCache.get(path) ?? null : null;
    const mix = tileReveal <= 0 || isFlipping ? 1 : advanceMosaicArtwork(state, candidate,
      fallbackImages[index % Math.max(1, fallbackImages.length)] ?? null, time,
      motionEnabled ? NOW_PLAYING_MOTION.mosaicReplace : 0,
      motionEnabled ? tile.seed * NOW_PLAYING_MOTION.mosaicReplaceStagger : 0);
    const image = isFlipping ? (turn.back ? flip.artwork.back : flip.artwork.front) : state.image;
    return { tile, tileReveal, revealScale: mosaicTileRevealScale(tile.seed, revealElapsed, motionEnabled),
      flip, frame: { image, previous: isFlipping ? null : state.previous, mix } };
  };

  // A turn changes one face. Keep the unturned inputs immutable for damage
  // comparison and reuse the exact frame if the GPU rejects a presentation.
  let prepared = base;
  if (!prepared) {
    prepared = tiles.map(prepare);
    if (flipState.tileIndex < 0 && prepared.every(c => c.tileReveal === 1 && !c.frame.previous)) {
      grid.settled = prepared;
    }
  } else if (flipState.tileIndex >= 0) {
    const index = flipState.tileIndex;
    prepared = prepared.slice();
    prepared[index] = prepare(tiles[index], index);
  }

  if (gpu) {
    try {
      const wall = drawGpuWall(gpu, size, camera, prepared,
        { palette, timeSeconds: sceneSeconds, pathIndex: lightPath, opacity: wallReveal });
      if (wall) return wall;
    } catch { /* Redraw the same prepared frame on a separate surface. */ }
  }
  const target = getFallback();
  if (!target) return null;
  const { canvas, context } = target;
  context.setTransform(dpr, 0, 0, dpr, 0, 0);
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = "high";
  context.clearRect(0, 0, width, height);
  context.fillStyle = "#030303";
  context.fillRect(0, 0, width, height);
  context.save();
  context.translate(width / 2, height / 2);
  context.scale(motion.scale, motion.scale);
  context.translate(-width / 2 + motion.driftX, -height / 2 + motion.driftY);
  for (const { tile, tileReveal, revealScale, flip, frame } of prepared) {
    if (tileReveal <= 0) continue;
    context.save();
    try {
      context.globalAlpha *= tileReveal;
      context.translate(tile.x + tile.width / 2, tile.y + tile.height / 2);
      context.scale(revealScale, revealScale);
      context.translate(-tile.x - tile.width / 2, -tile.y - tile.height / 2);
      drawTile(context, tile, camera, flip, frame);
    } finally { context.restore(); }
  }
  context.setTransform(dpr, 0, 0, dpr, 0, 0);
  context.globalAlpha = wallReveal;
  drawMosaicColorField(
    context,
    colorFieldRendererRef,
    palette,
    width,
    height,
    size.dpiScale,
    sceneSeconds,
    lightPath,
    time,
  );
  context.restore();
  return canvas;
}

function drawMosaicColorField(
  context: CanvasRenderingContext2D,
  rendererRef: { current: MosaicColorFieldRenderer | null },
  palette: LightingPalette,
  width: number,
  height: number,
  dpiScale: number,
  sceneSeconds: number,
  lightPath: number,
  frameTime: number,
) {
  const aspectRatio = width / Math.max(1, height);
  if (!rendererRef.current || Math.abs(rendererRef.current.aspectRatio - aspectRatio) > 0.04) {
    rendererRef.current = createColorFieldRenderer(aspectRatio);
  }
  const renderer = rendererRef.current;
  if (!renderer) return;

  if (frameTime - renderer.lastUpdateAt >= COLOR_FIELD_FRAME_INTERVAL_MS
      || renderer.sampleWidth !== width || renderer.sampleHeight !== height || renderer.dpiScale !== dpiScale) {
    // Smooth low-resolution point lighting keeps per-frame work bounded.
    const { data } = renderer.imageData;
    const fieldWidth = renderer.canvas.width;
    const fieldHeight = renderer.canvas.height;
    const sampleColor = createMosaicLightingSampler(palette, sceneSeconds, width, height, dpiScale, lightPath);
    for (let row = 0; row < fieldHeight; row += 1) {
      const y = (row + 0.5) / fieldHeight;
      for (let column = 0; column < fieldWidth; column += 1) {
        const x = (column + 0.5) / fieldWidth;
        const color = sampleColor(x, y);
        const index = (row * fieldWidth + column) * 4;
        data[index] = color.r;
        data[index + 1] = color.g;
        data[index + 2] = color.b;
        data[index + 3] = (color.a ?? 1) * 255;
      }
    }
    renderer.context.putImageData(renderer.imageData, 0, 0);
    renderer.lastUpdateAt = frameTime;
    renderer.sampleWidth = width;
    renderer.sampleHeight = height;
    renderer.dpiScale = dpiScale;
  }

  context.save();
  // The shipped BlendedLightGraphic overlays the lit field onto its destination.
  context.globalCompositeOperation = "overlay";
  // Native Fill + light + primary alpha saturates to 1 on the settled wall.
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = "high";
  context.drawImage(renderer.canvas, 0, 0, width, height);
  context.restore();
}

function createColorFieldRenderer(aspectRatio: number): MosaicColorFieldRenderer | null {
  const canvas = document.createElement("canvas");
  canvas.width = COLOR_FIELD_WIDTH;
  canvas.height = Math.max(52, Math.min(88, Math.round(COLOR_FIELD_WIDTH / Math.max(0.8, aspectRatio))));
  const context = canvas.getContext("2d");
  if (!context) return null;
  return {
    canvas,
    context,
    imageData: context.createImageData(canvas.width, canvas.height),
    aspectRatio,
    lastUpdateAt: Number.NEGATIVE_INFINITY,
    sampleWidth: 0,
    sampleHeight: 0,
    dpiScale: 0,
  };
}

type TileFlip = { progress: number; direction: -1 | 1; artwork: MosaicFlipArtwork } | null;

function drawTile(
  context: CanvasRenderingContext2D,
  tile: MosaicTile,
  camera: MosaicCamera,
  flip: TileFlip,
  artwork: MosaicTileArtwork,
) {
  const isFlipping = flip !== null && flip.progress >= 0 && flip.progress <= 1;
  const turn = mosaicFlipFrame(isFlipping ? flip.progress * NOW_PLAYING_MOTION.mosaicTurnFade : 0);
  const { image, mix } = artwork;
  context.save();
  context.beginPath();
  context.rect(tile.x + 1, tile.y + 1, tile.width - 2, tile.height - 2);
  if (isFlipping && Math.abs(turn.angle) > 1e-5) {
    const angle = turn.angle * flip.direction;
    const face = { x: tile.x + 1, y: tile.y + 1, width: tile.width - 2, height: tile.height - 2 };
    const corners = [[0, 0], [1, 0], [1, 1], [0, 1]].map(([u, v]) => {
      return projectMosaicPoint(face, camera, angle, u, v);
    });
    context.beginPath();
    context.moveTo(corners[0].x, corners[0].y);
    corners.slice(1).forEach(point => context.lineTo(point.x, point.y));
    context.closePath();
    context.clip();
    context.fillStyle = "#000";
    context.fill();
    if (image) {
      context.globalAlpha = mosaicCoverVertexAlpha(turn.alpha, context.globalAlpha) / MOSAIC_COVER_MATERIAL.opacity;
      const surface = getTurnSurface(image);
      if (surface) drawProjectedMosaicImage(context, surface, face, camera, angle);
      else drawImageCover(context, getCoverMaterial(image), face.x, face.y, face.width, face.height);
    }
    context.restore();
    return;
  }
  context.clip();
  context.fillStyle = "#000";
  context.fillRect(tile.x, tile.y, tile.width, tile.height);

  if (image) {
    const inheritedAlpha = context.globalAlpha;
    // Both surfaces already contain the same native opacity on black. Mixing
    // opaque materials avoids adding two .35 alphas during a replacement.
    if (!isFlipping && artwork.previous) drawImageCover(context, getCoverMaterial(artwork.previous), tile.x + 1, tile.y + 1, tile.width - 2, tile.height - 2);
    context.globalAlpha = isFlipping
      ? mosaicCoverVertexAlpha(turn.alpha, context.globalAlpha) / MOSAIC_COVER_MATERIAL.opacity
      : context.globalAlpha * mix;
    drawImageCover(context, getCoverMaterial(image), tile.x + 1, tile.y + 1, tile.width - 2, tile.height - 2);
    context.globalAlpha = inheritedAlpha;
  }

  context.restore();
}

function getTurnSurface(image: IrisMediaImage) {
  const cached = turnSurfaces.get(image);
  if (cached) return cached;
  const surface = document.createElement("canvas");
  const size = irisMediaImageSize(image);
  surface.width = surface.height = Math.min(MAX_WALL_IMAGE_EDGE, Math.max(size.width, size.height));
  const context = surface.getContext("2d");
  if (!context) return null;
  drawImageCover(context, getCoverMaterial(image), 0, 0, surface.width, surface.height);
  turnSurfaces.set(image, surface);
  return surface;
}

function getCoverMaterial(image: IrisMediaImage) {
  const cached = coverMaterials.get(image);
  if (cached) return cached;
  const surface = document.createElement("canvas");
  const size = irisMediaImageSize(image);
  surface.width = size.width;
  surface.height = size.height;
  const context = surface.getContext("2d", { willReadFrequently: true });
  if (!context) return image;
  context.drawImage(image, 0, 0);
  try {
    const pixels = context.getImageData(0, 0, surface.width, surface.height);
    applyMosaicCoverMaterial(pixels.data);
    context.putImageData(pixels, 0, 0);
  } catch {
    // Keep restricted/unreadable image sources usable without widening access.
    context.fillStyle = "#000";
    context.fillRect(0, 0, surface.width, surface.height);
    context.filter = "grayscale(1) contrast(0.85)";
    context.globalAlpha = MOSAIC_COVER_MATERIAL.opacity;
    context.drawImage(image, 0, 0);
    context.filter = "none";
    context.globalAlpha = 1;
  }
  coverMaterials.set(image, surface);
  return surface;
}

function drawImageCover(context: CanvasRenderingContext2D, image: IrisMediaImage, x: number, y: number, width: number, height: number) {
  const size = irisMediaImageSize(image);
  const sourceRatio = size.width / size.height;
  const targetRatio = width / height;
  let sourceWidth = size.width;
  let sourceHeight = size.height;
  let sourceX = 0;
  let sourceY = 0;

  if (sourceRatio > targetRatio) {
    sourceWidth = size.height * targetRatio;
    sourceX = (size.width - sourceWidth) / 2;
  } else {
    sourceHeight = size.width / targetRatio;
    sourceY = (size.height - sourceHeight) / 2;
  }

  context.drawImage(image, sourceX, sourceY, sourceWidth, sourceHeight, x, y, width, height);
}

function preloadWallImagesProgressively(albums: AlbumGroup[], cache: WallCache) {
  const coverPaths = [...new Set(albums.map((album) => album.coverPath).filter((path): path is string => Boolean(path)))];
  // Promote the whole pool before any asynchronous loads finish. With FIFO,
  // rotating one album eventually evicts the nineteen covers still on screen.
  const missing = coverPaths.filter(path => {
    const image = cache.images.get(path);
    if (!image) return true;
    cache.images.delete(path);
    cache.images.set(path, image);
    return false;
  });
  const urls = missing.map(path => cache.access.resolve(path));
  let cancelled = false;
  let nextIndex = 0;

  const worker = async () => {
    while (!cancelled && nextIndex < missing.length) {
      const index = nextIndex++;
      const url = await urls[index];
      if (!cancelled && url) await loadWallImage(cache, missing[index], url);
    }
  };

  const workerCount = Math.min(WALL_IMAGE_LOAD_CONCURRENCY, missing.length);
  void Promise.allSettled(Array.from({ length: workerCount }, worker));
  return () => {
    cancelled = true;
  };
}

function waitForImage(image: HTMLImageElement) {
  return new Promise<boolean>((resolve) => {
    let timeoutId: number | undefined;
    let settled = false;
    const finish = (ready: boolean) => {
      if (settled) return;
      settled = true;
      image.removeEventListener("load", handleLoad);
      image.removeEventListener("error", handleError);
      if (timeoutId !== undefined) window.clearTimeout(timeoutId);
      resolve(ready);
    };
    const handleLoad = () => {
      // Oversized sources are immediately drawn once and discarded. Explicit
      // decode() also primes a full-size compositor cache for a never-shown image.
      const resize = Math.max(image.naturalWidth, image.naturalHeight) > MAX_WALL_IMAGE_EDGE;
      if (resize || typeof image.decode !== "function") {
        finish(image.naturalWidth > 0);
        return;
      }
      void image.decode().then(
        () => finish(image.naturalWidth > 0),
        () => finish(false),
      );
    };
    const handleError = () => finish(false);

    timeoutId = window.setTimeout(() => finish(false), WALL_PRELOAD_TIMEOUT_MS);
    if (image.complete) {
      if (image.naturalWidth > 0) handleLoad();
      else finish(false);
      return;
    }

    image.addEventListener("load", handleLoad, { once: true });
    image.addEventListener("error", handleError, { once: true });
  });
}

function loadWallImage({ images: imageCache, pending: pendingImageLoads }: WallCache, path: string, url: string) {
  const cached = imageCache.get(path);
  if (cached) return Promise.resolve(cached);
  const pending = pendingImageLoads.get(path);
  if (pending) return pending;

  const load = withImageLoadSlot(() => loadAndResizeWallImage(url)).then((image) => {
    if (!image) return null;
    if (imageCache.size >= WALL_MAX_IMAGE_CACHE) {
      const oldestPath = imageCache.keys().next().value;
      if (oldestPath) {
        imageCache.delete(oldestPath);
        // A visible tile may still hold this decoded surface during a dissolve.
        // Let GC reclaim it after the final tile releases it; never blank it.
      }
    }
    imageCache.set(path, image);
    imageReadyListeners.forEach(listener => listener());
    return image;
  }).finally(() => {
    pendingImageLoads.delete(path);
  });
  pendingImageLoads.set(path, load);
  return load;
}

async function withImageLoadSlot<T>(load: () => Promise<T>) {
  if (activeImageLoadCount >= WALL_IMAGE_LOAD_CONCURRENCY) {
    await new Promise<void>((resolve) => imageLoadWaiters.push(resolve));
  } else {
    activeImageLoadCount += 1;
  }

  try {
    return await load();
  } finally {
    const next = imageLoadWaiters.shift();
    if (next) next();
    else activeImageLoadCount -= 1;
  }
}

async function loadAndResizeWallImage(url: string) {
  const image = new Image();
  image.crossOrigin = "anonymous";
  image.decoding = "async";
  image.src = url;
  const ready = await waitForImage(image);
  if (!ready || image.naturalWidth <= 0 || image.naturalHeight <= 0) {
    image.src = "";
    return null;
  }

  try {
    // A Canvas round trip loses hidden RGB and rounds partial-alpha colors.
    // Keep bounded decoded originals for direct, straight RGBA GPU upload.
    if (Math.max(image.naturalWidth, image.naturalHeight) <= MAX_WALL_IMAGE_EDGE) return image;
    const scale = Math.min(1, MAX_WALL_IMAGE_EDGE / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext("2d");
    if (!context) { image.src = ""; return null; }
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = "high";
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    image.src = "";
    // Resize once with the original high-quality filter. Keep the immutable
    // result usable by both renderers, without a live canvas per cover.
    if (typeof createImageBitmap === "function") {
      try {
        const bitmap = await createImageBitmap(canvas, { premultiplyAlpha: "none", colorSpaceConversion: "none" });
        canvas.width = canvas.height = 0;
        return bitmap;
      } catch { /* Keep the complete raster if snapshotting is unavailable. */ }
    }
    return canvas;
  } catch {
    image.src = "";
    return null;
  }
}

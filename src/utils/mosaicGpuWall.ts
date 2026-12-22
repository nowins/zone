import { NOW_PLAYING_MOTION } from "../motion/tokens.js";
import { mosaicFlipFrame, type MosaicTile } from "./nowPlayingCanvas.js";
import { projectMosaicVertex, type MosaicCamera } from "./mosaicProjection.js";
import { mosaicCoverVertexAlpha } from "./mosaicCoverMaterial.js";
import { irisCoverCropUv, irisMediaImageSize, type IrisGpuRenderer, type IrisMediaImage, type IrisQuad,
  type IrisProjectedVertex, type IrisScissor } from "./irisGpuRenderer.js";

type Viewport = { width: number; height: number; dpr: number; dpiScale: number };
type Cell = {
  tile: MosaicTile;
  tileReveal: number;
  revealScale: number;
  flip: { progress: number; direction: -1 | 1 } | null;
  frame: { image: IrisMediaImage | null; previous: IrisMediaImage | null; mix: number };
};
type Wall = { size: Viewport; cells: Cell[] };
type Damage = "full" | "light" | { clip: IrisScissor; changed: number; intersects(tile: MosaicTile): boolean };

// The renderer already owns the unlit RGBA8 texture. Keep only the last
// successful inputs, never a second texture or a saved copy of its pixels.
const presented = new WeakMap<IrisGpuRenderer, Wall>();

function project({ tile, flip, revealScale }: Cell, camera: MosaicCamera) {
  const active = flip !== null && flip.progress >= 0 && flip.progress <= 1;
  const turn = mosaicFlipFrame(active ? flip.progress * NOW_PLAYING_MOTION.mosaicTurnFade : 0);
  const width = tile.width - 2, height = tile.height - 2;
  const face = { x: tile.x + tile.width / 2 * (1 - revealScale) + revealScale,
    y: tile.y + tile.height / 2 * (1 - revealScale) + revealScale,
    width: width * revealScale, height: height * revealScale };
  const angle = active ? turn.angle * flip.direction : 0;
  const vertices: IrisQuad<IrisProjectedVertex> = [projectMosaicVertex(face, camera, angle, 0, 0),
    projectMosaicVertex(face, camera, angle, 1, 0), projectMosaicVertex(face, camera, angle, 1, 1),
    projectMosaicVertex(face, camera, angle, 0, 1)];
  return { vertices, alpha: active ? turn.alpha : 1, width, height };
}

function damage(gpu: IrisGpuRenderer, size: Viewport, camera: MosaicCamera, cells: Cell[]): Damage {
  const old = presented.get(gpu);
  if (!old || old.size !== size || old.cells.length !== cells.length) return "full";
  let changed = -1;
  for (let i = 0; i < cells.length; i++) {
    const a = old.cells[i], b = cells[i];
    if (a.tile !== b.tile || a.tileReveal !== 1 || b.tileReveal !== 1 || a.revealScale !== 1 || b.revealScale !== 1) return "full";
    if (a.flip || b.flip || a.frame.image !== b.frame.image || a.frame.previous !== b.frame.previous || a.frame.mix !== b.frame.mix) {
      if (changed !== -1) return "full";
      changed = i;
    }
  }
  if (changed === -1) return "light";

  // A turn can project outside its grid square. Restore both silhouettes,
  // including every neighbouring cover that touches the rounded scissor.
  const { width, height } = gpu.rasterSize;
  const sx = width / size.width, sy = height / size.height;
  const corners = [...project(old.cells[changed], camera).vertices, ...project(cells[changed], camera).vertices];
  const xs = corners.map(v => v.x * sx), ys = corners.map(v => v.y * sy);
  const left = Math.max(0, Math.floor(Math.min(...xs)) - 1), top = Math.max(0, Math.floor(Math.min(...ys)) - 1);
  const right = Math.min(width, Math.ceil(Math.max(...xs)) + 1), bottom = Math.min(height, Math.ceil(Math.max(...ys)) + 1);
  if (left >= right || top >= bottom) return "light";
  return {
    changed,
    clip: { x: left, y: height - bottom, width: right - left, height: bottom - top },
    intersects: t => t.x * sx < right && (t.x + t.width) * sx > left && t.y * sy < bottom && (t.y + t.height) * sy > top,
  };
}

export function drawGpuWall(
  gpu: IrisGpuRenderer,
  size: Viewport,
  camera: MosaicCamera,
  cells: Cell[],
  light: Parameters<IrisGpuRenderer["finishWall"]>[0],
) {
  if (!gpu.available) return null;
  const fixed = camera.scale === 1 && camera.offsetX === 0 && camera.offsetY === 0;
  const update = fixed ? damage(gpu, size, camera, cells) : "full";
  presented.delete(gpu);
  if (update !== "light") {
    const { width, height, dpr, dpiScale } = size;
    if (!gpu.begin({ width, height, rasterScale: dpr, dpiScale }, update === "full" ? undefined : update.clip)) return null;
    for (let i = 0; i < cells.length; i++) {
      const cell = cells[i], { image, previous, mix } = cell.frame;
      if (cell.tileReveal <= 0 || !image) continue;
      if (update !== "full" && i !== update.changed && !update.intersects(cell.tile)) continue;
      const face = project(cell, camera);
      const crop = (source: IrisMediaImage) => {
        const dimensions = irisMediaImageSize(source);
        return irisCoverCropUv(dimensions.width, dimensions.height, face.width, face.height);
      };
      if (!gpu.cover({ image, previous, mix, vertices: face.vertices, uv: crop(image),
        previousUv: previous ? crop(previous) : undefined,
        opacity: mosaicCoverVertexAlpha(face.alpha, cell.tileReveal), backingOpacity: cell.tileReveal })) return null;
    }
  }
  const wall = gpu.finishWall(light);
  if (wall && fixed) presented.set(gpu, { size, cells });
  return wall;
}

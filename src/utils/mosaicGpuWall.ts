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
type Damage = "full" | "light" | {
  clip?: IrisScissor;
  clears?: IrisScissor[];
  needs(index: number, tile: MosaicTile): boolean;
};

// The renderer already owns the unlit texture. Keep only the last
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
  if (old.cells === cells) return "light";
  let dirty: number[] | undefined;
  let turning = false;
  for (let i = 0; i < cells.length; i++) {
    const a = old.cells[i], b = cells[i];
    if (a === b) continue;
    if (a.tile !== b.tile) return "full";
    if (a.flip || b.flip || a.tileReveal !== b.tileReveal || a.revealScale !== b.revealScale ||
        a.frame.image !== b.frame.image || a.frame.previous !== b.frame.previous || a.frame.mix !== b.frame.mix) {
      (dirty ??= []).push(i);
      if (a.flip || b.flip) turning = true;
      if (turning && dirty.length > 1) return "full";
    }
  }
  if (!dirty) return "light";

  const { width, height } = gpu.rasterSize;
  const sx = width / size.width, sy = height / size.height;
  if (!turning) {
    // The native GridShow scale stays within each fixed grid slot. At
    // least one physical pixel of inner padding keeps rounded erases apart.
    if (sx < 1 || sy < 1) return "full";
    const clears: IrisScissor[] = [], visible = new Set<number>();
    for (const i of dirty) {
      const { tile } = cells[i];
      const left = Math.max(0, Math.floor((tile.x + 1) * sx));
      const top = Math.max(0, Math.floor((tile.y + 1) * sy));
      const right = Math.min(width, Math.ceil((tile.x + tile.width - 1) * sx));
      const bottom = Math.min(height, Math.ceil((tile.y + tile.height - 1) * sy));
      if (left >= right || top >= bottom) continue;
      visible.add(i);
      const previous = old.cells[i];
      if (previous.tileReveal > 0 && previous.frame.image) {
        clears.push({ x: left, y: height - bottom, width: right - left, height: bottom - top });
      }
    }
    return visible.size ? { clears, needs: i => visible.has(i) } : "light";
  }

  // A turn can project outside its grid square. Restore both silhouettes,
  // including every neighbouring cover that touches the rounded scissor.
  const changed = dirty[0];
  const corners = [...project(old.cells[changed], camera).vertices, ...project(cells[changed], camera).vertices];
  const xs = corners.map(v => v.x * sx), ys = corners.map(v => v.y * sy);
  const left = Math.max(0, Math.floor(Math.min(...xs)) - 1), top = Math.max(0, Math.floor(Math.min(...ys)) - 1);
  const right = Math.min(width, Math.ceil(Math.max(...xs)) + 1), bottom = Math.min(height, Math.ceil(Math.max(...ys)) + 1);
  if (left >= right || top >= bottom) return "light";
  return {
    clip: { x: left, y: height - bottom, width: right - left, height: bottom - top },
    needs: (i, t) => i === changed || (t.x * sx < right && (t.x + t.width) * sx > left && t.y * sy < bottom && (t.y + t.height) * sy > top),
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
    const partial = update === "full" ? undefined : update;
    if (!gpu.begin({ width, height, rasterScale: dpr, dpiScale }, partial?.clip, partial?.clears)) return null;
    for (let i = 0; i < cells.length; i++) {
      const cell = cells[i], { image, previous, mix } = cell.frame;
      if (cell.tileReveal <= 0 || !image) continue;
      if (partial && !partial.needs(i, cell.tile)) continue;
      const face = project(cell, camera);
      // Project first: a turn can extend onto the screen from an overscan slot.
      if (face.vertices.every(v => v.x <= 0) || face.vertices.every(v => v.x >= width) ||
          face.vertices.every(v => v.y <= 0) || face.vertices.every(v => v.y >= height)) continue;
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

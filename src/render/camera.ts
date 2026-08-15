/**
 * A pannable, zoomable camera over the world.
 *
 * The camera is state; `View` is the derived per-frame transform the renderer
 * consumes. Keeping them separate means the renderer's contract does not change
 * at all -- it still receives a plain `{scale, offsetX, offsetY}` and knows
 * nothing about input, inertia or clamping.
 *
 * The camera position is the world point under the centre of the canvas, not a
 * corner offset, because that is the quantity zoom has to preserve: zooming
 * toward the cursor is "keep this world point pinned to this screen point",
 * which is one line in centre form and an awkward one in corner form.
 *
 * Everything here works in *device* pixels, matching `fitView`, which is handed
 * `canvas.width`/`canvas.height` rather than the CSS size.
 */

import { wrapCoord } from '../core/toroid.ts';
import { fitView } from './renderer.ts';
import type { View } from './renderer.ts';
import type { World } from '../sim/types.ts';

/**
 * How far past "the whole world fits" you may zoom out, and how far in.
 *
 * The ceiling was 12, which put a whole body on screen but left the finest
 * tier of a skin -- shell pitting, skin grain, the per-cell readouts, the
 * caustics in a glass body -- crowded into a few pixels each. It is 24 because
 * that is where a single cell is large enough to be looked at rather than
 * merely seen, and because the cost of going there is nil: at that zoom the
 * view holds one animal and everything else is culled before a path is opened.
 */
export const MIN_ZOOM_FACTOR = 1;
export const MAX_SCALE = 24;

export interface Camera {
  /** World point under the centre of the canvas. */
  x: number;
  y: number;
  /** Device pixels per world unit. */
  scale: number;
}

/** The scale at which the whole world just fits the canvas. */
export function fitScale(w: World, canvasW: number, canvasH: number): number {
  return fitView(w, canvasW, canvasH).scale;
}

export function createCamera(w: World, canvasW: number, canvasH: number): Camera {
  return {
    x: w.cfg.world.width / 2,
    y: w.cfg.world.height / 2,
    scale: fitScale(w, canvasW, canvasH),
  };
}

export function cameraView(cam: Camera, canvasW: number, canvasH: number): View {
  return {
    scale: cam.scale,
    offsetX: canvasW / 2 - cam.x * cam.scale,
    offsetY: canvasH / 2 - cam.y * cam.scale,
  };
}

/** Drag: move the world with the pointer, so the camera moves the other way. */
export function panBy(cam: Camera, dxScreen: number, dyScreen: number): void {
  cam.x -= dxScreen / cam.scale;
  cam.y -= dyScreen / cam.scale;
}

/**
 * Scale by `factor`, keeping the world point currently under (sx, sy) pinned
 * there. Solving `screenToWorld` for the new centre after the scale change is
 * what makes wheel-zoom feel like it is pulling the map rather than the frame.
 */
export function zoomAt(
  cam: Camera,
  sx: number,
  sy: number,
  factor: number,
  canvasW: number,
  canvasH: number,
): void {
  const before = cameraView(cam, canvasW, canvasH);
  const wx = (sx - before.offsetX) / before.scale;
  const wy = (sy - before.offsetY) / before.scale;
  cam.scale *= factor;
  cam.x = wx - (sx - canvasW / 2) / cam.scale;
  cam.y = wy - (sy - canvasH / 2) / cam.scale;
}

/**
 * Hold the camera in a usable range.
 *
 * Scale is clamped; position is *wrapped*, not clamped, because the world is a
 * torus -- panning off the right edge should continue onto the left rather than
 * hit a wall. The renderer draws the wrapped copies that makes visible.
 */
export function clampCamera(cam: Camera, w: World, canvasW: number, canvasH: number): void {
  const min = fitScale(w, canvasW, canvasH) * MIN_ZOOM_FACTOR;
  if (!(cam.scale > 0)) cam.scale = min;
  cam.scale = Math.min(Math.max(cam.scale, min), Math.max(min, MAX_SCALE));
  cam.x = wrapCoord(cam.x, w.cfg.world.width);
  cam.y = wrapCoord(cam.y, w.cfg.world.height);
}

export interface Bounds {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** The world-space rectangle a view shows, optionally grown by a margin. */
export function viewBounds(v: View, canvasW: number, canvasH: number, pad = 0): Bounds {
  return {
    x0: (0 - v.offsetX) / v.scale - pad,
    y0: (0 - v.offsetY) / v.scale - pad,
    x1: (canvasW - v.offsetX) / v.scale + pad,
    y1: (canvasH - v.offsetY) / v.scale + pad,
  };
}

/**
 * The toroidal shifts needed to cover a view rectangle.
 *
 * A view that runs off the right edge of the world also shows the world's left
 * edge, which means drawing everything a second time shifted by +width. Returns
 * the offsets to draw at, always including 0.
 */
export function wrapOffsets(b: Bounds, width: number, height: number): number[][] {
  const xs = [0];
  if (b.x0 < 0) xs.push(-width);
  if (b.x1 > width) xs.push(width);
  const ys = [0];
  if (b.y0 < 0) ys.push(-height);
  if (b.y1 > height) ys.push(height);

  const out: number[][] = [];
  for (const oy of ys) for (const ox of xs) out.push([ox, oy]);
  return out;
}

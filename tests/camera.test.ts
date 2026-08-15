/**
 * Camera math.
 *
 * These are the properties input depends on: that a screen point maps back to
 * the world point it was drawn from, that zooming keeps the thing under the
 * cursor under the cursor, and that panning off an edge continues onto the
 * opposite one rather than stopping.
 */

import { describe, expect, it } from 'vitest';
import { configWith } from '../src/config.ts';
import { Sim } from '../src/sim/world.ts';
import { screenToWorld } from '../src/render/renderer.ts';
import {
  MAX_SCALE,
  cameraView,
  clampCamera,
  createCamera,
  fitScale,
  panBy,
  viewBounds,
  wrapOffsets,
  zoomAt,
} from '../src/render/camera.ts';

const CW = 1200;
const CH = 800;

function world(width = 1600, height = 1000) {
  return new Sim(configWith({ world: { width, height, maxCreatures: 4 } })).world;
}

describe('camera', () => {
  it('starts showing the whole world, centred', () => {
    const w = world();
    const cam = createCamera(w, CW, CH);
    expect(cam.x).toBe(800);
    expect(cam.y).toBe(500);
    expect(cam.scale).toBe(fitScale(w, CW, CH));

    const b = viewBounds(cameraView(cam, CW, CH), CW, CH);
    expect(b.x0).toBeLessThanOrEqual(0);
    expect(b.x1).toBeGreaterThanOrEqual(1600);
    expect(b.y0).toBeLessThanOrEqual(0);
    expect(b.y1).toBeGreaterThanOrEqual(1000);
  });

  it('maps screen coordinates back to the world at any zoom', () => {
    const w = world();
    const cam = createCamera(w, CW, CH);
    zoomAt(cam, 300, 200, 3.5, CW, CH);
    const v = cameraView(cam, CW, CH);
    const [wx, wy] = screenToWorld(v, 742, 391);
    expect(wx * v.scale + v.offsetX).toBeCloseTo(742);
    expect(wy * v.scale + v.offsetY).toBeCloseTo(391);
  });

  it('keeps the world point under the cursor pinned while zooming', () => {
    const w = world();
    const cam = createCamera(w, CW, CH);
    const sx = 940;
    const sy = 210;
    const before = screenToWorld(cameraView(cam, CW, CH), sx, sy);

    for (const factor of [1.2, 1.2, 1.2, 0.5, 2.7]) {
      zoomAt(cam, sx, sy, factor, CW, CH);
      const after = screenToWorld(cameraView(cam, CW, CH), sx, sy);
      expect(after[0]).toBeCloseTo(before[0], 6);
      expect(after[1]).toBeCloseTo(before[1], 6);
    }
  });

  it('pans by whole screen pixels regardless of zoom', () => {
    const w = world();
    const cam = createCamera(w, CW, CH);
    cam.scale = 4;
    const v0 = cameraView(cam, CW, CH);
    const [x0] = screenToWorld(v0, 600, 400);
    panBy(cam, 100, 0);
    const [x1] = screenToWorld(cameraView(cam, CW, CH), 700, 400);
    expect(x1).toBeCloseTo(x0);
  });

  it('wraps position rather than clamping it, because the world is a torus', () => {
    const w = world();
    const cam = createCamera(w, CW, CH);
    cam.scale = 4;
    panBy(cam, -100000, 0);
    clampCamera(cam, w, CW, CH);
    expect(cam.x).toBeGreaterThanOrEqual(0);
    expect(cam.x).toBeLessThan(1600);
  });

  it('never zooms out past the whole world, nor in past the limit', () => {
    const w = world();
    const cam = createCamera(w, CW, CH);
    const fit = fitScale(w, CW, CH);

    cam.scale = 1e-6;
    clampCamera(cam, w, CW, CH);
    expect(cam.scale).toBeCloseTo(fit);

    cam.scale = 1e6;
    clampCamera(cam, w, CW, CH);
    expect(cam.scale).toBe(MAX_SCALE);
  });

  describe('wrapOffsets', () => {
    it('is a single no-op copy for a view inside the world', () => {
      expect(wrapOffsets({ x0: 10, y0: 10, x1: 100, y1: 100 }, 1600, 1000)).toEqual([[0, 0]]);
    });

    it('adds the copy a view straddling the right edge reveals', () => {
      const offs = wrapOffsets({ x0: 1500, y0: 10, x1: 1700, y1: 100 }, 1600, 1000);
      expect(offs).toContainEqual([0, 0]);
      expect(offs).toContainEqual([1600, 0]);
      expect(offs).toHaveLength(2);
    });

    it('covers both axes at a corner', () => {
      const offs = wrapOffsets({ x0: -50, y0: -50, x1: 100, y1: 100 }, 1600, 1000);
      expect(offs).toContainEqual([0, 0]);
      expect(offs).toContainEqual([-1600, 0]);
      expect(offs).toContainEqual([0, -1000]);
      expect(offs).toContainEqual([-1600, -1000]);
      expect(offs).toHaveLength(4);
    });
  });
});

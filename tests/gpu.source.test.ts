/**
 * The page's GPU source: does a frame of the browser's loop actually advance a
 * world on the device and bring it back?
 *
 * `GpuSource` touches no DOM -- it holds a `GpuSim` and a mirror `World`, and
 * `frame()` is called by the page rather than calling the page -- so the whole
 * thing runs here, on Dawn, and the browser is not needed to know whether the
 * wiring is right. What the browser would add is a renderer reading the mirror,
 * and the renderer only ever reads a `World`.
 *
 * Node's readbacks are slow in a way the browser's are not: Dawn's node binding
 * services async callbacks from a 100ms polling timer, so every `settle()` here
 * costs ~100ms no matter how little came back. That is why these tests run a
 * handful of frames rather than a hundred, and it is not a property of the
 * design -- see the note in src/gpu/device.ts.
 *
 * Skipped, not failed, without a GPU.
 */

import { describe, expect, it } from 'vitest';
import { configWith } from '../src/config.ts';
import { GpuSource } from '../src/app/gpuSource.ts';
import { getGpu } from '../src/gpu/device.ts';
import { snapshot } from '../src/sim/stats.ts';

const gpu = await getGpu();

function pageConfig(pop = 48) {
  const side = Math.round(Math.sqrt(pop * 18_000));
  return configWith({
    world: { width: side, height: side, maxCreatures: pop, minPopulation: pop, seed: 5 },
    food: { cap: Math.round((side * side) / 1333), ratePerSecond: (pop * 9.4) / 90 },
  });
}

describe.skipIf(!gpu)('GpuSource drives a device world from the page', () => {
  it('bootstraps a population and advances it a frame at a time', async () => {
    const src = await GpuSource.start(pageConfig(), { bootstrap: true });
    if (!src) throw new Error('no GPU');
    try {
      // The bootstrap happened on the CPU, so there is a world before the
      // device has run a single tick.
      expect(src.world.tick).toBe(0);
      expect(snapshot(src.world).pop).toBeGreaterThan(40);

      src.setSpeed(200);
      for (let f = 0; f < 5; f++) src.frame();
      await src.settle();

      // The device owns the clock: the tick that came back is the device's, not
      // a count the page kept.
      expect(src.world.tick).toBe(1000);
      const snap = snapshot(src.world);
      expect(snap.pop, 'population survived 1000 ticks').toBeGreaterThan(20);
      expect(snap.meanCells, 'bodies grew').toBeGreaterThan(3);
    } finally {
      src.destroy();
    }
  });

  it('stops advancing when paused and resumes when not', async () => {
    const src = await GpuSource.start(pageConfig(), { bootstrap: true });
    if (!src) throw new Error('no GPU');
    try {
      src.setSpeed(50);
      src.frame();
      await src.settle();
      const before = src.world.tick;
      expect(before).toBe(50);

      src.setPaused(true);
      for (let f = 0; f < 4; f++) src.frame();
      await src.settle();
      expect(src.world.tick, 'a paused source encodes nothing').toBe(before);

      src.setPaused(false);
      src.frame();
      await src.settle();
      expect(src.world.tick).toBe(before + 50);
    } finally {
      src.destroy();
    }
  });

  it('feeding the water reaches the device and comes back', async () => {
    // Food rain off, so the only particles in the world are the ones put there
    // by hand -- otherwise the count proves nothing.
    const cfg = configWith({ ...pageConfig(), food: { ...pageConfig().food, ratePerSecond: 0 } });
    const src = await GpuSource.start(cfg, { bootstrap: true });
    if (!src) throw new Error('no GPU');
    try {
      src.setSpeed(20);
      src.frame();
      await src.settle();
      const before = src.world.food.count;

      src.sprinkle(cfg.world.width / 2, cfg.world.height / 2, 40, 30);
      src.frame();
      await src.settle();

      // Some of it may have been eaten in those 20 ticks, which is the point of
      // feeding; what must not happen is the click going nowhere.
      expect(src.world.food.count).toBeGreaterThan(before);
    } finally {
      src.destroy();
    }
  });

  it('offers no playhead, and says so rather than faking one', async () => {
    const src = await GpuSource.start(pageConfig(), { bootstrap: true });
    if (!src) throw new Error('no GPU');
    try {
      // Not a detail: `Rewind` reconstructs the past by replaying it, and this
      // engine does not replay. A source that claimed otherwise would show a
      // past that never happened. See the header of src/app/gpuSource.ts.
      expect(src.canSeek).toBe(false);
      expect(src.replaying).toBe(false);

      src.setSpeed(10);
      src.frame();
      await src.settle();
      const at = src.world.tick;
      src.seek();
      src.goLive();
      src.frame();
      await src.settle();
      expect(src.world.tick, 'seeking neither moves nor breaks the world').toBe(at + 10);
    } finally {
      src.destroy();
    }
  });

  it('runTo jumps forward in one encode rather than a frame at a time', async () => {
    const src = await GpuSource.start(pageConfig(), { bootstrap: true });
    if (!src) throw new Error('no GPU');
    try {
      src.setSpeed(1);
      src.runTo(2000);
      src.frame(); // one frame of the page's loop, not two thousand
      await src.settle();
      expect(src.world.tick).toBe(2000);
    } finally {
      src.destroy();
    }
  });
});

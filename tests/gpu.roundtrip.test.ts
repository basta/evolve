/**
 * Upload a world, download it, get the same world back.
 *
 * `buffers.ts` is the only place that converts between the CPU's
 * struct-of-arrays and the GPU's interleaved records, and it does it by hand,
 * field by field, twice -- once packing and once unpacking. That is 90-odd lines
 * of `f[o + CREATURE_F.targetY] = cr.targetY[s]`, and the failure mode of a typo
 * in it is not a crash. It is a world where every creature's `approach` is its
 * neighbour's, which looks like the simulation having an opinion.
 *
 * A round trip catches every such typo that is not symmetric: pack and unpack
 * would both have to be wrong in the same way to survive this. What it cannot
 * catch is the two of them agreeing on a layout the *shader* does not share --
 * that is `tests/gpu.layout.test.ts`, and the two tests are complementary.
 *
 * Skipped, not failed, without a GPU: a checkout with no adapter is normal.
 */

import { describe, expect, it } from 'vitest';
import { N_SCALARS, N_WEIGHTS } from '../src/config.ts';
import { configWith } from '../src/config.ts';
import { createGpuWorld, downloadWorld, uploadWorld } from '../src/gpu/buffers.ts';
import { getGpu } from '../src/gpu/device.ts';
import { Sim } from '../src/sim/world.ts';
import { createWorld } from '../src/sim/types.ts';
import type { World } from '../src/sim/types.ts';

const gpu = await getGpu();

/** A world with something in every pool: mature bodies, ones still growing,
 *  dead slots on the free list, food eaten and rained since. */
function livedIn(): World {
  const cfg = configWith({
    world: { width: 900, height: 900, maxCreatures: 24, minPopulation: 20, seed: 11 },
    food: { cap: 400, ratePerSecond: 3 },
  });
  const sim = new Sim(cfg);
  sim.bootstrap(20);
  sim.run(900);
  return sim.world;
}

/** Compare two typed arrays elementwise, reporting the first index that differs.
 *  `toEqual` on a 5000-element array produces an unreadable diff. */
function same(a: ArrayLike<number>, b: ArrayLike<number>, label: string): void {
  expect(b.length, `${label}: length`).toBe(a.length);
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      expect.fail(`${label}[${i}]: uploaded ${a[i]}, got back ${b[i]}`);
    }
  }
}

describe.skipIf(!gpu)('uploadWorld / downloadWorld round trip', () => {
  it('returns every pool bit-exact', async () => {
    const src = livedIn();
    // Sanity: a test that round-trips an empty world proves nothing.
    expect(src.population).toBeGreaterThan(5);
    expect(src.food.count).toBeGreaterThan(5);
    expect(src.freeTop, 'some slot should have died and been freed').toBeLessThan(
      src.maxCreatures,
    );

    const gw = createGpuWorld(gpu!.device, src.cfg, src.food.x.length);
    uploadWorld(gw, src);
    const dst = createWorld(src.cfg);
    await downloadWorld(gw, dst);
    gw.destroy();

    for (const k of [
      'x',
      'y',
      'px',
      'py',
      'chemA',
      'chemB',
      'chemC',
      'age',
      'dir',
      'distSeed',
      'type',
      'deg',
      'frozen',
      'fails',
      'alive',
      'nbr',
    ] as const) {
      same(src.cell[k], dst.cell[k], `cell.${k}`);
    }

    for (const k of [
      'a',
      'b',
      'rest0',
      'rest',
      'distSeed',
      'muscle',
      'surface',
      'side',
      'slotA',
      'slotB',
      'alive',
    ] as const) {
      same(src.spring[k], dst.spring[k], `spring.${k}`);
    }

    for (const k of [
      'alive',
      'cellCount',
      'springCount',
      'seedCell',
      'id',
      'gen',
      'parent',
      'offspring',
      'energy',
      'hue',
      'cx',
      'cy',
      'pcx',
      'pcy',
      'stage',
      'growStep',
      'growTimer',
      'settleLeft',
      'turn',
      'radius',
      'nMuscle',
      'nMouth',
      'nSensor',
      'birthTick',
      'eaten',
      'nextEat',
      'targetX',
      'targetY',
      'hasTarget',
      'approach',
      'speed',
      'clade',
    ] as const) {
      same(src.cr[k], dst.cr[k], `cr.${k}`);
    }

    same(src.food.x, dst.food.x, 'food.x');
    same(src.food.y, dst.food.y, 'food.y');
    same(src.food.alive, dst.food.alive, 'food.alive');
    same(src.food.free, dst.food.free, 'food.free');
    same(src.freeSlots, dst.freeSlots, 'freeSlots');

    same(
      src.weights.subarray(0, src.maxCreatures * N_WEIGHTS),
      dst.weights.subarray(0, src.maxCreatures * N_WEIGHTS),
      'weights',
    );
    same(
      src.scalars.subarray(0, src.maxCreatures * N_SCALARS),
      dst.scalars.subarray(0, src.maxCreatures * N_SCALARS),
      'scalars',
    );
  });

  it('returns every scalar', async () => {
    const src = livedIn();
    const gw = createGpuWorld(gpu!.device, src.cfg, src.food.x.length);
    uploadWorld(gw, src);
    const dst = createWorld(src.cfg);
    await downloadWorld(gw, dst);
    gw.destroy();

    for (const k of [
      'tick',
      'freeTop',
      'nextId',
      'population',
      'births',
      'deaths',
      'immigrants',
      'maxGen',
    ] as const) {
      expect(dst[k], k).toBe(src[k]);
    }
    expect(dst.food.freeTop, 'food.freeTop').toBe(src.food.freeTop);
    expect(dst.food.count, 'food.count').toBe(src.food.count);
    expect(dst.rng.counter, 'rng.counter').toBe(src.rng.counter);

    // The one field that is not bit-exact, and the only one: `rainCarry` is a
    // plain JS number on the CPU and an f32 word in the globals block. The
    // narrowing is deliberate -- it is a sub-particle fractional remainder, so
    // f32 is six digits more than it needs -- but it is worth naming here so
    // that nobody later "fixes" a rounding difference that is by design.
    expect(dst.rainCarry).toBeCloseTo(src.rainCarry, 6);

    // The active list has no GPU counterpart at all: every kernel dispatches
    // over all slots and skips the dead. `downloadWorld` rebuilds it from the
    // alive flags, and it has to come back identical or the CPU would tick a
    // different set of creatures than it uploaded.
    expect(dst.activeCount, 'activeCount').toBe(src.activeCount);
    same(
      src.active.subarray(0, src.activeCount),
      dst.active.subarray(0, dst.activeCount),
      'active',
    );
  });
});

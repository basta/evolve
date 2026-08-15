/**
 * A genome must build the same body on the device that it builds on the CPU.
 *
 * This is the one place the GPU engine is held to *exact* agreement rather than
 * statistical agreement, and it is not an accident of the port -- it is the
 * property the whole project rests on. Development takes no RNG; a genome
 * always grows the same body, which is what makes a body plan heritable. If the
 * device grew a different body from the same 238 numbers then the two engines
 * would not be running the same biology, only similar-looking ones, and every
 * statistical comparison downstream would be comparing two different worlds.
 *
 * The comparison is on body *plan* -- cell count, spring count, how many of each
 * cell type, what stage -- rather than on cell coordinates, because the cells
 * are also being pushed around by f32 physics between growth steps and their
 * positions diverge in the last decimal within a few ticks. What must not
 * diverge is the topology those positions carry.
 *
 * # Why this test survived a change that looks like it should have broken it
 *
 * The device does not run a per-creature growth timer. It runs growth steps on a
 * global phase: every creature that is still growing takes its step on the same
 * tick, when `tick % ticksPerGrowthStep == 0`. That was a large speedup (a
 * dispatch costs what its slowest thread costs, so a staggered timer meant
 * roughly one thread was doing a full growth step on *every* tick and everyone
 * paid for it), and the argument that it is free is that between any two
 * consecutive growth steps there are still exactly `ticksPerGrowthStep` ticks of
 * physics. Only the seed-to-first-step interval changes, and a newly seeded
 * creature is one cell with no springs, which physics cannot deform. So the
 * bodies should be identical and only their birthdays shift, by up to seven
 * ticks. This test is the empirical half of that argument; the reasoning is in
 * the note on `growTick` in src/gpu/wgsl/develop.ts.
 *
 * Skipped, not failed, without a GPU.
 */

import { describe, expect, it } from 'vitest';
import { Stage, configWith } from '../src/config.ts';
import { getGpu } from '../src/gpu/device.ts';
import { GpuSim } from '../src/gpu/sim.ts';
import { Sim } from '../src/sim/world.ts';

const gpu = await getGpu();

/**
 * A world where development is the only thing happening.
 *
 * Metabolism, decomposition, food and contact are all off, so nothing dies,
 * nothing eats, nothing is pushed and no slot is ever recycled -- which means
 * slot `s` holds the same genome in both engines and the comparison is
 * slot-by-slot. With ecology running it would not be: the two engines draw
 * immigrants from different sources (a founder bank against a fresh audition)
 * and slot 7 would be a different creature in each within a hundred ticks.
 */
function developmentOnly(seed: number) {
  return configWith({
    world: { width: 1200, height: 1200, maxCreatures: 32, minPopulation: 0, seed },
    food: { cap: 64, ratePerSecond: 0 },
    energy: {
      metabolismBase: 0,
      metabolismPerCell: 0,
      metabolismPerMuscle: 0,
      metabolismPerMouth: 0,
      metabolismPerSensor: 0,
      immigrantEnergy: 1,
      decomposeProb: 0,
    },
    contact: { strength: 0 },
  });
}

describe.skipIf(!gpu)('development on the GPU builds the CPU bodies', () => {
  it.each([7, 21, 44])('seed %i: every slot grows the same body', async (seed) => {
    const cfg = developmentOnly(seed);
    const cpu = new Sim(cfg);
    cpu.bootstrap(32);
    const dev = new Sim(cfg);
    dev.bootstrap(32);

    const sim = await GpuSim.create(cfg, dev.world.food.x.length);
    if (!sim) throw new Error('no GPU');
    sim.upload(dev.world);
    // 400 ticks is well past maturity: ticksPerGrowthStep * maxGrowthSteps plus
    // settleTicks, with room to spare for the phase shift described above.
    sim.run(400);
    await sim.sync(dev.world);
    sim.destroy();
    cpu.run(400);

    const A = cpu.world.cr;
    const B = dev.world.cr;
    const mismatched: string[] = [];
    let mature = 0;
    let totalCells = 0;
    for (let s = 0; s < 32; s++) {
      if (A.alive[s] === 1 && A.stage[s] === Stage.Mature) mature++;
      totalCells += A.cellCount[s];
      const fields = ['alive', 'stage', 'cellCount', 'springCount', 'nMuscle', 'nMouth', 'nSensor'] as const;
      for (const f of fields) {
        if (A[f][s] !== B[f][s]) {
          mismatched.push(`slot ${s} ${f}: cpu ${A[f][s]}, gpu ${B[f][s]}`);
        }
      }
    }

    // The test is worthless if the bodies are all empty, so say so out loud.
    expect(mature, 'slots that reached maturity on the CPU').toBeGreaterThan(20);
    expect(totalCells, 'cells grown across the world').toBeGreaterThan(150);
    expect(mismatched).toEqual([]);
  });

  it('grows the same bodies whether growth is staggered or on a global phase', async () => {
    // The device's growth phase divides the tick counter, so a world whose
    // ticksPerGrowthStep is 1 has no phase to be on: every tick is a growth
    // tick and the batching cannot possibly change anything. If the bodies
    // agree there but not at the default of 8, the phase argument is wrong and
    // this test says which of the two claims failed.
    const cfg = configWith({
      ...developmentOnly(7),
      dev: { ...developmentOnly(7).dev, ticksPerGrowthStep: 1 },
    });
    const cpu = new Sim(cfg);
    cpu.bootstrap(32);
    const dev = new Sim(cfg);
    dev.bootstrap(32);

    const sim = await GpuSim.create(cfg, dev.world.food.x.length);
    if (!sim) throw new Error('no GPU');
    sim.upload(dev.world);
    sim.run(200);
    await sim.sync(dev.world);
    sim.destroy();
    cpu.run(200);

    for (let s = 0; s < 32; s++) {
      expect(dev.world.cr.cellCount[s], `slot ${s} cellCount`).toBe(cpu.world.cr.cellCount[s]);
      expect(dev.world.cr.springCount[s], `slot ${s} springCount`).toBe(
        cpu.world.cr.springCount[s],
      );
    }
  });
});

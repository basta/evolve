/**
 * The founder bank: immigration's seed stock, grown once on the host.
 *
 * The CPU auditions an immigrant by drawing a random genome, growing its body in
 * a private one-creature tank, and keeping it only if the result has four cells,
 * a mouth and a muscle. That is a bootstrap rather than a fitness function -- it
 * says nothing about whether the animal can find food, only that it has the
 * organs to try -- but around a third of random genomes never divide at all, so
 * without it most of a world's population is single cells that die immediately.
 *
 * A kernel cannot do that, because it is a simulation nested inside a tick. So
 * the audition happens here, at upload, and the survivors are appended to the
 * genome pool as slots `maxCreatures .. maxCreatures + FOUNDER_BANK`. Each
 * immigrant is a *mutated* copy of one of them, drawn at random -- which is what
 * keeps a fixed bank from being a founder effect. The honest cost of the
 * deviation: late immigrants in a long run are cousins of early ones instead of
 * strangers, so the immigration channel injects less novelty than the CPU's.
 *
 * This runs the CPU engine, so it is the one part of the GPU path that is not a
 * kernel. It costs a few hundred developments once per world.
 */

import type { Config } from '../config.ts';
import { N_SCALARS, N_WEIGHTS } from '../config.ts';
import { Rng } from '../core/rng.ts';
import { allocCreature, freeCreature } from '../sim/body.ts';
import { growToMaturity, seedCreature } from '../sim/develop.ts';
import { randomGenome } from '../sim/genome.ts';
import { CpuEngine } from '../sim/physics.ts';
import { createWorld, scalarBase, weightBase } from '../sim/types.ts';
import { tankConfig } from '../sim/world.ts';

export interface FounderBank {
  /** `count * N_WEIGHTS` floats, slot-major. */
  weights: Float32Array;
  /** `count * N_SCALARS` floats, slot-major. */
  scalars: Float32Array;
  /** How many of the `count` genomes passed the audition rather than being kept
   *  as the last candidate. Reported so a caller can notice a config in which
   *  nothing ever grows. */
  passed: number;
}

/**
 * Grow `count` candidate genomes and keep the ones with the organs to feed
 * themselves.
 *
 * Each slot gets up to `cfg.energy.immigrantTries` draws; if none passes, the
 * last candidate is kept anyway rather than looping forever. It will probably
 * die, which is allowed -- the same concession `Sim.injectImmigrant` makes.
 */
export function buildFounderBank(cfg: Config, count: number, seed: number): FounderBank {
  const tank = createWorld(tankConfig(cfg));
  const engine = new CpuEngine();
  const rng = new Rng(seed, 0xf0);
  const weights = new Float32Array(count * N_WEIGHTS);
  const scalars = new Float32Array(count * N_SCALARS);
  let passed = 0;

  for (let b = 0; b < count; b++) {
    let ok = false;
    for (let t = 0; t < cfg.energy.immigrantTries; t++) {
      // The tank holds exactly one creature, so its slot is always 0.
      if (tank.cr.alive[0]) freeCreature(tank, 0);
      allocCreature(tank, 1, 0, -1);
      randomGenome(tank, 0, rng);
      seedCreature(tank, 0, tank.cfg.world.width / 2, tank.cfg.world.height / 2, 0);
      growToMaturity(tank, 0, engine);
      ok = tank.cr.cellCount[0] >= 4 && tank.cr.nMouth[0] > 0 && tank.cr.nMuscle[0] > 0;
      if (ok) break;
    }
    if (ok) passed++;
    weights.set(tank.weights.subarray(weightBase(0), weightBase(0) + N_WEIGHTS), b * N_WEIGHTS);
    scalars.set(tank.scalars.subarray(scalarBase(0), scalarBase(0) + N_SCALARS), b * N_SCALARS);
  }

  return { weights, scalars, passed };
}

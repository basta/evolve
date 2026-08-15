/**
 * Record a golden trajectory.
 *
 * Two jobs. Day to day it is a drift guard: if a "harmless" refactor of the
 * solver, the drag pass or development changes what the world does, the fixture
 * stops matching. Later it is the acceptance test for a Rust/wasm port of the
 * hot loop -- the port is correct when it reproduces this file.
 *
 * Caveat worth knowing: Math.tanh/log/sin are implementation-defined, so a
 * different engine can differ in the last bit and chaos amplifies that over a
 * long run. The fixture therefore covers a short window and is compared with a
 * tolerance, while integer counters are compared exactly.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { configWith } from '../config.ts';
import type { Config } from '../config.ts';
import { Sim } from '../sim/world.ts';
import { cellBase } from '../sim/types.ts';
import type { World } from '../sim/types.ts';
import { isEntry } from './entry.ts';

export const FIXTURE_PATH = 'tests/fixtures/trajectory.json';

export interface Sample {
  tick: number;
  pop: number;
  births: number;
  deaths: number;
  maxGen: number;
  food: number;
  /** Sum of all live cell coordinates: one number that moves if any body does. */
  posSum: number;
  /** Sum of squared coordinates, to catch changes that cancel in the plain sum. */
  posSq: number;
}

export interface Fixture {
  ticks: number;
  every: number;
  cfg: Config;
  samples: Sample[];
}

/** Pinned explicitly, including values that happen to match today's defaults,
 *  so retuning the simulation's defaults does not silently invalidate the
 *  fixture. Changing anything here means re-recording on purpose. */
export function fixtureConfig(): Config {
  return configWith({
    world: { width: 1200, height: 800, maxCreatures: 24, minPopulation: 8, seed: 4242 },
    food: { cap: 400, ratePerSecond: 12, energy: 300, areaPerParticle: 1333 },
    // Pinned at the old default on purpose: the golden trajectory stays valid
    // across the change of `decomposeProb`, and the decomposition path in
    // `die()` stays under test now that it is off by default.
    energy: { decomposeProb: 0.45 },
  });
}

export function sampleWorld(w: World): Sample {
  let posSum = 0;
  let posSq = 0;
  for (let s = 0; s < w.maxCreatures; s++) {
    if (!w.cr.alive[s]) continue;
    const base = cellBase(s);
    for (let i = base; i < base + w.cr.cellCount[s]; i++) {
      const x = w.cell.x[i];
      const y = w.cell.y[i];
      posSum += x + y;
      posSq += x * x + y * y;
    }
  }
  return {
    tick: w.tick,
    pop: w.population,
    births: w.births,
    deaths: w.deaths,
    maxGen: w.maxGen,
    food: w.food.count,
    posSum,
    posSq,
  };
}

export function recordTrajectory(ticks = 1500, every = 250): Fixture {
  const cfg = fixtureConfig();
  const sim = new Sim(cfg);
  sim.bootstrap();
  const samples: Sample[] = [sampleWorld(sim.world)];
  for (let t = 0; t < ticks; t += every) {
    sim.run(every);
    samples.push(sampleWorld(sim.world));
  }
  return { ticks, every, cfg, samples };
}

function main(): void {
  const fixture = recordTrajectory();
  const path = resolve(process.cwd(), FIXTURE_PATH);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(fixture, null, 2)}\n`);
  console.log(`wrote ${path} (${fixture.samples.length} samples)`);
  for (const s of fixture.samples) {
    console.log(
      `  t=${String(s.tick).padStart(5)} pop=${String(s.pop).padStart(3)} ` +
        `b/d=${s.births}/${s.deaths} food=${s.food} posSum=${s.posSum.toFixed(3)}`,
    );
  }
}

if (isEntry(import.meta.url)) main();

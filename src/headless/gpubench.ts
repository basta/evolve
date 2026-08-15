/**
 * Simulation throughput, CPU against GPU.
 *
 * ```
 * npm run gpubench                    # full ticks at 90 / 300 / 600 / 2000
 * npm run gpubench -- 5000            # one size
 * npm run gpubench -- --physics       # the physics pass alone
 * npm run gpubench -- 3000 --stages   # what each dispatch of the tick costs
 * ```
 *
 * The default measures a *whole* tick -- physics, growth, sensing, eating,
 * death, reproduction -- because a whole tick is what runs on the device now.
 * `--physics` keeps the older physics-only column, which is the number the
 * kernel is judged on in isolation and the one the `?lab` scene exercises.
 *
 * Each engine is given the same starting world and its own equal time budget,
 * then reports the rate it achieved; the two worlds diverge immediately and are
 * not expected to agree tick-for-tick (see the note in src/gpu/sim.ts). The GPU
 * column is one submit per 1024 ticks and exactly one queue sync at the end,
 * which is the shape a real run has. Timing it per tick would measure Dawn's
 * 100ms poll instead of the kernel; see src/gpu/device.ts.
 *
 * `--stages` answers a different question -- not how fast, but *where* -- using
 * device timestamps rather than the wall clock. See src/gpu/profile.ts.
 */

import { configWith } from '../config.ts';
import { GpuSim } from '../gpu/sim.ts';
import { canProfile, formatProfile, profileTick } from '../gpu/profile.ts';
import { CpuEngine } from '../sim/physics.ts';
import { snapshot } from '../sim/stats.ts';
import { Sim } from '../sim/world.ts';
import { isEntry } from './entry.ts';

export interface GpuBenchResult {
  pop: number;
  livePop: number;
  cells: number;
  cpuTicksPerSec: number;
  gpuTicksPerSec: number;
  speedup: number;
}

export interface GpuBenchOptions {
  /** Time each engine for about this long, in seconds. */
  budgetSecs?: number;
  /** Ceiling on ticks per engine, so a fast machine does not run forever. */
  maxTicks?: number;
  /** Measure the physics pass alone rather than the whole tick. */
  physicsOnly?: boolean;
}

/** A world filled to its cap with mature bodies, driven to a steady state. */
function populated(pop: number, seed = 5): Sim {
  const side = Math.round(Math.sqrt(pop * 18_000));
  const cfg = configWith({
    world: { width: side, height: side, maxCreatures: pop, minPopulation: pop, seed },
    food: { cap: Math.round((side * side) / 1333), ratePerSecond: (pop * 9.4) / 90 },
  });
  const sim = new Sim(cfg);
  sim.bootstrap(pop);
  sim.run(3000);
  return sim;
}

export async function gpuBench(
  pop: number,
  opts: GpuBenchOptions = {},
): Promise<GpuBenchResult | null> {
  const budget = opts.budgetSecs ?? 2;
  const maxTicks = opts.maxTicks ?? 200_000;
  const physicsOnly = opts.physicsOnly ?? false;

  const w = populated(pop).world;
  const gpu = await GpuSim.create(w.cfg, w.food.x.length);
  if (!gpu) return null;

  // Two identical worlds so neither engine is timed on state the other warmed.
  const cpuSim = populated(pop);
  const cpuWorld = cpuSim.world;
  gpu.upload(w);

  // CPU: chunks small enough that the budget is honoured, large enough that the
  // clock read is noise.
  const eng = new CpuEngine();
  const stepCpu = physicsOnly ? () => eng.step(cpuWorld) : () => cpuSim.tick();
  stepCpu(); // warm the JIT on the real shapes
  let cpuTicks = 0;
  const c0 = performance.now();
  while (cpuTicks < maxTicks && (performance.now() - c0) / 1000 < budget) {
    for (let i = 0; i < 25; i++) stepCpu();
    cpuTicks += 25;
  }
  const cpuTps = cpuTicks / ((performance.now() - c0) / 1000);

  // GPU: one calibration batch (which also pays pipeline setup and the first
  // 100ms poll), then one timed run sized from it, so the poll is amortised.
  const run = (n: number): void => (physicsOnly ? gpu.runPhysics(n) : gpu.run(n));
  const sync = async (n: number): Promise<void> =>
    physicsOnly ? gpu.syncPhysics(w, n) : gpu.stats().then(() => undefined);
  const w0 = performance.now();
  run(256);
  await sync(256);
  const warmSecs = (performance.now() - w0) / 1000;
  const gpuTicks = Math.max(256, Math.min(maxTicks, Math.round((256 / warmSecs) * budget)));
  const g0 = performance.now();
  run(gpuTicks);
  await sync(gpuTicks);
  const gpuTps = gpuTicks / ((performance.now() - g0) / 1000);

  const snap = snapshot(cpuWorld);
  gpu.destroy();
  return {
    pop,
    livePop: snap.pop,
    cells: Math.round(snap.pop * snap.meanCells),
    cpuTicksPerSec: cpuTps,
    gpuTicksPerSec: gpuTps,
    speedup: gpuTps / cpuTps,
  };
}

/** `--stages`: run a steady-state world and report per-dispatch device time. */
async function stages(pop: number): Promise<void> {
  const w = populated(pop).world;
  const gpu = await GpuSim.create(w.cfg, w.food.x.length);
  if (!gpu) {
    console.log(`no GPU available: ${GpuSim.unavailable()}`);
    return;
  }
  if (!canProfile(gpu.device)) {
    console.log('this device has no timestamp-query support; cannot profile stages');
    gpu.destroy();
    return;
  }
  gpu.upload(w);
  gpu.run(2000); // let the device's own ecology settle before measuring it
  await gpu.stats();
  const p = await profileTick(gpu, 200);
  console.log(`pop ${pop}: per-dispatch device time over ${p?.ticks} ticks (us)`);
  if (p) console.log(formatProfile(p));
  gpu.destroy();
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const sizes = args.filter((a) => !a.startsWith('--')).map(Number);
  const physicsOnly = args.includes('--physics');
  const list = sizes.length > 0 ? sizes : [90, 300, 600, 2000];

  if (args.includes('--stages')) {
    for (const p of list) await stages(p);
    return;
  }

  console.log(physicsOnly ? 'physics pass only' : 'full ticks');
  console.log('  pop   live   cells    cpu t/s    gpu t/s   speedup');
  for (const p of list) {
    const r = await gpuBench(p, { physicsOnly });
    if (!r) {
      console.log(`no GPU available: ${GpuSim.unavailable()}`);
      return;
    }
    console.log(
      `${String(r.pop).padStart(5)}  ${String(r.livePop).padStart(5)}  ` +
        `${String(r.cells).padStart(6)}  ${r.cpuTicksPerSec.toFixed(0).padStart(9)}  ` +
        `${r.gpuTicksPerSec.toFixed(0).padStart(9)}   ${r.speedup.toFixed(1).padStart(6)}x`,
    );
  }
}

if (isEntry(import.meta.url)) {
  main().then(
    () => process.exit(0),
    (e) => {
      console.error(e);
      process.exit(1);
    },
  );
}

/**
 * Does the GPU engine simulate the same biology as the CPU one?
 *
 * ```
 * npm run gpucompare -- --seeds 1,2,3 --ticks 1e6 --pop 300
 * npm run gpucompare -- --json          # one JSON object, for a harness
 * ```
 *
 * It cannot be asked tick for tick. The two engines diverge on purpose: they
 * draw reproduction, food rain and immigration from addressed RNG streams rather
 * than one sequential cursor, and the immigrant audition is a founder bank
 * rather than a fresh rejection sample. Give them the same seed and they part
 * company within a few thousand ticks, exactly as two CPU runs with different
 * seeds do. `tests/oracle.test.ts` is not a bar this engine can clear, and
 * making it clear that bar would mean giving up everything that makes it fast.
 *
 * So the question has to be statistical, and the honest form of it is: *is the
 * GPU further from the CPU than the CPU is from itself?* A world is a chaotic
 * system with a bistable ecology -- motile swimmers against sessile
 * mouth-covered blobs -- and two CPU runs at different seeds already disagree
 * about mean speed by a lot. The yardstick is therefore the spread across CPU
 * seeds, and the verdict for each statistic is how many of those standard
 * deviations separate the two engines' means. Under ~1 is agreement; a
 * statistic that is three seed-sigmas out is a port bug, not a different world.
 *
 * Both engines are sampled over the same window and only the back half of the
 * run is scored, because the first few hundred thousand ticks are a transient
 * from an immigrant-seeded start that says more about the founder distribution
 * than about the engine.
 *
 * # Use enough seeds
 *
 * The denominator is estimated from the CPU seeds, so too few of them and the
 * yardstick itself is noise. Run at two seeds this reported the GPU's sensor
 * count at 7.2 sigmas -- a number that looks like a smoking gun and was
 * entirely an artefact. Six CPU seeds at pop 120 spread from 0.16 sensors to
 * 4.18, and the same GPU figure was 0.7 sigmas out. Four is the floor and six
 * is better; the CPU side runs one seed per thread, so more seeds cost wall
 * clock only once the pool is full.
 */

import { configWith } from '../config.ts';
import type { Config } from '../config.ts';
import { GpuSim } from '../gpu/sim.ts';
import { snapshot } from '../sim/stats.ts';
import type { Snapshot } from '../sim/stats.ts';
import { Sim } from '../sim/world.ts';
import { isEntry } from './entry.ts';
import { runPool } from './pool.ts';
import type { Job } from './pool.ts';

/** The statistics scored. Population structure, body plan, and behaviour. */
const SCORED = [
  'pop',
  'food',
  'meanCells',
  'meanMuscles',
  'meanMouths',
  'meanSensors',
  'meanEnergy',
  'meanSpeed',
  'fracSensing',
  'meanFreq',
  'meanAmp',
] as const;

type Scored = (typeof SCORED)[number];

export interface EngineRun {
  seed: number;
  engine: 'cpu' | 'gpu';
  /** One snapshot per sample point, in tick order. */
  samples: Snapshot[];
}

export interface Verdict {
  stat: Scored;
  cpu: number;
  gpu: number;
  /** Standard deviation of the per-seed CPU means: how much this statistic
   *  varies between worlds that are all "correct". */
  seedSigma: number;
  /** |gpu - cpu| in units of seedSigma. Under ~1 is agreement. */
  sigmas: number;
}

export interface CompareResult {
  ticks: number;
  pop: number;
  seeds: number[];
  runs: EngineRun[];
  verdicts: Verdict[];
  /** Wall-clock seconds each engine spent simulating. */
  cpuSecs: number;
  gpuSecs: number;
}

function worldConfig(pop: number, seed: number): Config {
  const side = Math.round(Math.sqrt(pop * 18_000));
  return configWith({
    world: { width: side, height: side, maxCreatures: pop, minPopulation: pop, seed },
    food: { cap: Math.round((side * side) / 1333), ratePerSecond: (pop * 9.4) / 90 },
  });
}

function mean(xs: number[]): number {
  return xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length;
}

function sd(xs: number[]): number {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((a, x) => a + (x - m) * (x - m), 0) / (xs.length - 1));
}

/**
 * Every CPU seed at once, one world per thread.
 *
 * The reference side is the slow side -- the GPU runs a seed in a quarter of the
 * time -- and CPU worlds share nothing, so running them sequentially was leaving
 * most of the machine idle for the majority of a validation run. The pool is the
 * same one `npm run evolve` uses.
 */
async function runCpuSeeds(
  seeds: number[],
  pop: number,
  ticks: number,
  samples: number,
): Promise<Map<number, Snapshot[]>> {
  const every = Math.max(1, Math.floor(ticks / samples));
  const jobs: Job[] = seeds.map((seed) => ({
    label: String(seed),
    cfg: worldConfig(pop, seed),
    ticks,
    every,
    record: null,
    checkpoints: 0,
  }));
  const out = new Map<number, Snapshot[]>(seeds.map((s) => [s, []]));
  await runPool(jobs, (row) => out.get(Number(row.world))!.push(row));
  return out;
}

async function runGpu(cfg: Config, ticks: number, samples: number): Promise<Snapshot[] | null> {
  // The world is bootstrapped on the CPU and handed over, which is also how a
  // real run starts. From upload onwards nothing crosses the bus except the
  // samples.
  const sim = new Sim(cfg);
  sim.bootstrap(cfg.world.minPopulation);
  const gpu = await GpuSim.create(cfg, sim.world.food.x.length);
  if (!gpu) return null;
  gpu.upload(sim.world);
  const every = Math.max(1, Math.floor(ticks / samples));
  const out: Snapshot[] = [];
  for (let done = 0; done < ticks; done += every) {
    gpu.run(Math.min(every, ticks - done));
    await gpu.sync(sim.world);
    out.push(snapshot(sim.world));
  }
  gpu.destroy();
  return out;
}

export async function compare(
  seeds: number[],
  ticks: number,
  pop: number,
  samples = 20,
): Promise<CompareResult | null> {
  const runs: EngineRun[] = [];

  const c0 = performance.now();
  const cpuBySeed = await runCpuSeeds(seeds, pop, ticks, samples);
  for (const seed of seeds) runs.push({ seed, engine: 'cpu', samples: cpuBySeed.get(seed)! });
  const cpuSecs = (performance.now() - c0) / 1000;

  const g0 = performance.now();
  for (const seed of seeds) {
    const s = await runGpu(worldConfig(pop, seed), ticks, samples);
    if (!s) return null;
    runs.push({ seed, engine: 'gpu', samples: s });
  }
  const gpuSecs = (performance.now() - g0) / 1000;

  return { ticks, pop, seeds, runs, verdicts: score(runs), cpuSecs, gpuSecs };
}

/** Mean of a statistic over the back half of one run. */
function backHalf(run: EngineRun, stat: Scored): number {
  const half = run.samples.slice(Math.floor(run.samples.length / 2));
  return mean(half.map((s) => s[stat]));
}

export function score(runs: EngineRun[]): Verdict[] {
  return SCORED.map((stat) => {
    const cpuPerSeed = runs.filter((r) => r.engine === 'cpu').map((r) => backHalf(r, stat));
    const gpuPerSeed = runs.filter((r) => r.engine === 'gpu').map((r) => backHalf(r, stat));
    const cpu = mean(cpuPerSeed);
    const gpu = mean(gpuPerSeed);
    const seedSigma = sd(cpuPerSeed);
    // A statistic with no spread across seeds -- and there are some, like a
    // population pinned to its cap -- would divide by zero. Scoring it against
    // 1% of its own magnitude keeps a genuine break visible without
    // manufacturing a scandal out of the last decimal place.
    //
    // The floor is a floor and not just a zero-guard, because *near*-zero is
    // the case that actually bites: food sits on its cap in every world, so six
    // seeds spread it by 0.06 out of 4052, and a 0.13-particle difference
    // between the engines scored 2.2 sigmas and led the table. A yardstick
    // shorter than a hundredth of the thing it measures is not measuring.
    const denom = Math.max(seedSigma, Math.abs(cpu) * 0.01, 1e-9);
    return { stat, cpu, gpu, seedSigma, sigmas: Math.abs(gpu - cpu) / denom };
  });
}

export function formatVerdicts(r: CompareResult): string {
  const rows = [
    `${r.seeds.length} seeds x ${r.ticks.toExponential(1)} ticks at pop ${r.pop}` +
      `  (cpu ${r.cpuSecs.toFixed(0)}s threaded, gpu ${r.gpuSecs.toFixed(0)}s serial)`,
    `  ${'statistic'.padEnd(13)} ${'cpu'.padStart(10)} ${'gpu'.padStart(10)}` +
      ` ${'seed sd'.padStart(10)} ${'sigmas'.padStart(8)}`,
  ];
  for (const v of r.verdicts) {
    rows.push(
      `  ${v.stat.padEnd(13)} ${v.cpu.toFixed(3).padStart(10)} ${v.gpu.toFixed(3).padStart(10)}` +
        ` ${v.seedSigma.toFixed(3).padStart(10)} ${v.sigmas.toFixed(2).padStart(8)}`,
    );
  }
  const worst = r.verdicts.reduce((a, b) => (b.sigmas > a.sigmas ? b : a));
  rows.push(`  worst: ${worst.stat} at ${worst.sigmas.toFixed(2)} seed-sigmas`);
  return rows.join('\n');
}

function flag(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : fallback;
}

async function main(): Promise<void> {
  const seeds = flag('seeds', '1,2,3,4,5,6').split(',').map(Number);
  const ticks = Math.round(Number(flag('ticks', '1e6')));
  const pop = Math.round(Number(flag('pop', '300')));
  const samples = Math.round(Number(flag('samples', '20')));
  const r = await compare(seeds, ticks, pop, samples);
  if (!r) {
    console.log(`no GPU available: ${GpuSim.unavailable()}`);
    return;
  }
  if (process.argv.includes('--json')) console.log(JSON.stringify(r.verdicts));
  else console.log(formatVerdicts(r));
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

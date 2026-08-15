/**
 * Worker pool: one independent world per thread.
 *
 * Worlds share nothing -- own seed, own RNG stream, own pools -- so this scales
 * very nearly linearly with cores and doubles as seed-replicate sweeping. There
 * is no per-tick synchronisation anywhere, which is the whole reason this is
 * the parallelism model rather than sharding one world across threads.
 */

import { appendFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import type { Config } from '../config.ts';
import type { Snapshot } from '../sim/stats.ts';
import { formatSnapshot } from '../sim/stats.ts';
import { USAGE, parseArgs } from './args.ts';
import { isEntry, workerExecArgv } from './entry.ts';
import { closeArchive, openArchive, runWorld } from './run.ts';
import { checkpointTicks } from './archive.ts';
import { saveWorld } from '../sim/persist.ts';

export interface Job {
  label: string;
  cfg: Config;
  ticks: number;
  every: number;
  /** Bundle directory, or null to record nothing. */
  record: string | null;
  checkpoints: number;
}

export type Row = Snapshot & { world: string; ticksPerSec: number };

interface WorkerMessage {
  type: 'row' | 'done';
  row?: Row;
  label: string;
}

/** Run jobs across worker threads, streaming rows back as they are produced. */
export function runPool(
  jobs: Job[],
  onRow: (row: Row) => void,
  concurrency = Math.max(1, Math.min(jobs.length, availableParallelism() - 1)),
): Promise<void> {
  return new Promise((resolve, reject) => {
    const queue = [...jobs];
    let running = 0;
    let finished = 0;

    const launch = (): void => {
      const job = queue.shift();
      if (!job) return;
      running++;
      const worker = new Worker(fileURLToPath(import.meta.url), {
        workerData: job,
        // Workers need the same TypeScript loader the parent was started with,
        // resolved from this module rather than the working directory.
        execArgv: workerExecArgv(),
      });
      worker.on('message', (m: WorkerMessage) => {
        if (m.type === 'row' && m.row) onRow(m.row);
      });
      worker.on('error', reject);
      worker.on('exit', () => {
        running--;
        finished++;
        if (queue.length > 0) launch();
        else if (running === 0 && finished === jobs.length) resolve();
      });
    };

    for (let i = 0; i < concurrency && i < jobs.length; i++) launch();
    if (jobs.length === 0) resolve();
  });
}

function workerMain(): void {
  const job = workerData as Job;
  // Each worker writes its own bundle. Worlds share nothing and synchronise
  // never -- shipping megabyte checkpoints back through postMessage just to
  // write them from one thread would be the first thing to break that.
  const archive = job.record ? openArchive(job.record, job.label, job) : null;
  runWorld({
    cfg: job.cfg,
    ticks: job.ticks,
    every: job.every,
    label: job.label,
    checkpointAt: archive ? checkpointTicks(job.ticks, job.checkpoints) : undefined,
    onCheckpoint: (tick, sim) => archive!.addCheckpoint(tick, saveWorld(sim.world)),
    onRow: (row) => {
      archive?.addRow(row);
      parentPort?.postMessage({ type: 'row', row, label: job.label } satisfies WorkerMessage);
    },
  });
  if (archive) closeArchive(archive, job.record!);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(USAGE);
    return;
  }
  const o = parseArgs(argv);

  const jobs: Job[] = [];
  for (let i = 0; i < o.worlds; i++) {
    const cfg: Config = structuredClone(o.cfg);
    cfg.world.seed = o.seed + i;
    jobs.push({
      label: `w${i}`,
      cfg,
      ticks: o.ticks,
      every: o.every,
      record: o.record,
      checkpoints: o.checkpoints,
    });
  }

  console.error(
    `# ${o.worlds} world(s) x ${o.ticks} ticks | ${o.cfg.world.width}x${o.cfg.world.height} ` +
      `pop<=${o.cfg.world.maxCreatures} food=${o.cfg.food.ratePerSecond.toFixed(2)}/s ` +
      `@${o.cfg.food.energy}e cap=${o.cfg.food.cap} mut=${o.cfg.mutation.rate}x`,
  );

  const started = performance.now();
  let rows = 0;
  const emit = (row: Row): void => {
    rows++;
    if (!o.quiet) console.log(`${row.world} ${formatSnapshot(row)} ${row.ticksPerSec.toFixed(0)}t/s`);
    if (o.out) appendFileSync(o.out, `${JSON.stringify(row)}\n`);
  };

  // `--gpu` is a request, not a fallback chain: a machine without a device is
  // told so and given the CPU pool, because a sweep that silently ran somewhere
  // else than asked would make the timings in the header meaningless.
  let onGpu = false;
  if (o.gpu) {
    // Imported here rather than at the top because every worker thread
    // re-executes this module, and a CPU sweep has no business loading the
    // shader stack sixteen times over.
    const { gpuWorthItBelow, runJobsOnGpu } = await import('./gpurun.ts');
    const { GpuSim } = await import('../gpu/sim.ts');
    const worthIt = gpuWorthItBelow(o.cfg.world.maxCreatures);
    if (o.worlds >= worthIt) {
      console.error(
        `# note: ${o.worlds} worlds of ${o.cfg.world.maxCreatures} on one device is ` +
          `slower than ${o.worlds} cores -- the pool overtakes it past ~${worthIt} worlds ` +
          `at this population. Fewer, bigger worlds is what --gpu is for.`,
      );
    }
    onGpu = await runJobsOnGpu(jobs, emit);
    if (!onGpu) console.error(`# no GPU available (${GpuSim.unavailable()}); running on cores`);
  }
  if (!onGpu) await runPool(jobs, emit);
  const secs = (performance.now() - started) / 1000;
  const totalTicks = o.worlds * o.ticks;
  console.error(
    `# ${rows} rows, ${totalTicks.toLocaleString()} ticks in ${secs.toFixed(1)}s ` +
      `= ${(totalTicks / secs).toFixed(0)} ticks/s aggregate on ${onGpu ? 'the GPU' : 'cores'}`,
  );
}

if (!isMainThread) workerMain();
else if (isEntry(import.meta.url)) void main();

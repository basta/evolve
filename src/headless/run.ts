/**
 * Single-world headless runner.
 *
 * No DOM, no renderer, no frame pacing -- just the simulation as fast as one
 * thread will carry it, emitting a stats row every N ticks. This is how balance
 * gets tuned and how "is anything actually evolving?" gets answered.
 */

import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from '../config.ts';
import { Sim } from '../sim/world.ts';
import { saveWorld } from '../sim/persist.ts';
import { formatSnapshot, snapshot } from '../sim/stats.ts';
import type { Snapshot } from '../sim/stats.ts';
import { USAGE, parseArgs } from './args.ts';
import { ArchiveWriter, checkpointTicks } from './archive.ts';
import { isEntry } from './entry.ts';

export interface RunOptions {
  cfg: Config;
  ticks: number;
  every: number;
  /** Identifies this world in stat rows when several run at once. */
  label?: string;
  onRow?: (row: Snapshot & { world: string; ticksPerSec: number }) => void;
  /** Ticks at which to hand the whole world over, ascending. Consumed in
   *  order; a tick that falls inside a chunk fires at the end of that chunk. */
  checkpointAt?: number[];
  onCheckpoint?: (tick: number, sim: Sim) => void;
}

export function runWorld(opts: RunOptions): Snapshot[] {
  const label = opts.label ?? 'w0';
  const sim = new Sim(opts.cfg);
  sim.bootstrap();

  const rows: Snapshot[] = [];
  const marks = [...(opts.checkpointAt ?? [])].sort((a, b) => a - b);
  let nextMark = 0;
  let done = 0;
  let lastWall = performance.now();
  let lastTick = 0;

  while (done < opts.ticks) {
    // Land exactly on the next checkpoint rather than overshooting it, so a
    // saved world is at the tick the manifest says it is.
    let chunk = Math.min(opts.every, opts.ticks - done);
    if (nextMark < marks.length && marks[nextMark] > done) {
      chunk = Math.min(chunk, marks[nextMark] - done);
    }
    sim.run(chunk);
    done += chunk;

    const now = performance.now();
    const elapsed = (now - lastWall) / 1000;
    const ticksPerSec = elapsed > 0 ? (done - lastTick) / elapsed : 0;
    lastWall = now;
    lastTick = done;

    const snap = snapshot(sim.world);
    rows.push(snap);
    opts.onRow?.({ ...snap, world: label, ticksPerSec });

    while (nextMark < marks.length && marks[nextMark] <= done) {
      opts.onCheckpoint?.(done, sim);
      nextMark++;
    }
  }
  return rows;
}

function main(): void {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(USAGE);
    return;
  }
  const o = parseArgs(argv);
  console.error(
    `# world ${o.cfg.world.width}x${o.cfg.world.height} pop<=${o.cfg.world.maxCreatures} ` +
      `food=${o.cfg.food.ratePerSecond.toFixed(2)}/s mut=${o.cfg.mutation.rate}x seed=${o.seed}`,
  );

  const archive = o.record ? openArchive(o.record, 'w0', o) : null;

  runWorld({
    cfg: o.cfg,
    ticks: o.ticks,
    every: o.every,
    checkpointAt: archive ? checkpointTicks(o.ticks, o.checkpoints) : undefined,
    onCheckpoint: (tick, sim) => archive!.addCheckpoint(tick, saveWorld(sim.world)),
    onRow: (row) => {
      archive?.addRow(row);
      if (!o.quiet) {
        console.log(`${formatSnapshot(row)} ${row.ticksPerSec.toFixed(0)}t/s`);
      }
      if (o.out) appendFileSync(o.out, `${JSON.stringify(row)}\n`);
    },
  });

  if (archive) closeArchive(archive, o.record!);
}

/** Shared by the single-world runner and the pool, so both bundles look alike. */
export function openArchive(
  dir: string,
  label: string,
  o: { cfg: Config; ticks: number; every: number },
): ArchiveWriter {
  return new ArchiveWriter(join(dir, label), label, o.cfg, o.ticks, o.every);
}

export function closeArchive(archive: ArchiveWriter, dir: string): void {
  const m = archive.close();
  console.error(
    `# wrote ${dir}/${m.label}: ${m.checkpoints.length} checkpoints, ` +
      `${(archive.bytesWritten / 1048576).toFixed(1)} MB, ${m.series.tick?.length ?? 0} stat rows`,
  );
}

// Only run when invoked directly, so pool workers can import runWorld cleanly.
if (isEntry(import.meta.url)) main();

/**
 * Single-world headless runner.
 *
 * No DOM, no renderer, no frame pacing -- just the simulation as fast as one
 * thread will carry it, emitting a stats row every N ticks. This is how balance
 * gets tuned and how "is anything actually evolving?" gets answered.
 */

import { appendFileSync } from 'node:fs';
import type { Config } from '../config.ts';
import { Sim } from '../sim/world.ts';
import { formatSnapshot, snapshot } from '../sim/stats.ts';
import type { Snapshot } from '../sim/stats.ts';
import { USAGE, parseArgs } from './args.ts';
import { isEntry } from './entry.ts';

export interface RunOptions {
  cfg: Config;
  ticks: number;
  every: number;
  /** Identifies this world in stat rows when several run at once. */
  label?: string;
  onRow?: (row: Snapshot & { world: string; ticksPerSec: number }) => void;
}

export function runWorld(opts: RunOptions): Snapshot[] {
  const label = opts.label ?? 'w0';
  const sim = new Sim(opts.cfg);
  sim.bootstrap();

  const rows: Snapshot[] = [];
  let done = 0;
  let lastWall = performance.now();
  let lastTick = 0;

  while (done < opts.ticks) {
    const chunk = Math.min(opts.every, opts.ticks - done);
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

  runWorld({
    cfg: o.cfg,
    ticks: o.ticks,
    every: o.every,
    onRow: (row) => {
      if (!o.quiet) {
        console.log(`${formatSnapshot(row)} ${row.ticksPerSec.toFixed(0)}t/s`);
      }
      if (o.out) appendFileSync(o.out, `${JSON.stringify(row)}\n`);
    },
  });
}

// Only run when invoked directly, so pool workers can import runWorld cleanly.
if (isEntry(import.meta.url)) main();

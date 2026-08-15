/**
 * Throughput benchmark.
 *
 * Prints ticks/s at several population sizes so performance is a tracked number
 * rather than an impression. Populations are filled to the cap before timing --
 * benchmarking a world that has starved down to its floor measures nothing.
 */

import { configWith } from '../config.ts';
import { Sim } from '../sim/world.ts';
import { snapshot } from '../sim/stats.ts';
import { isEntry } from './entry.ts';

interface BenchResult {
  pop: number;
  actualPop: number;
  cells: number;
  ticksPerSec: number;
  realtimeX: number;
}

export function bench(pop: number, ticks = 20_000): BenchResult {
  // Area scaled with population so crowding is comparable across sizes.
  const side = Math.round(Math.sqrt(pop * 18_000));
  const cfg = configWith({
    world: { width: side, height: side, maxCreatures: pop, minPopulation: pop, seed: 5 },
    food: { cap: Math.round((side * side) / 1333), ratePerSecond: (pop * 9.4) / 90 },
  });
  const sim = new Sim(cfg);
  sim.bootstrap(pop);
  sim.run(3000); // let bodies finish developing before timing

  const t0 = performance.now();
  sim.run(ticks);
  const secs = (performance.now() - t0) / 1000;

  const snap = snapshot(sim.world);
  const tps = ticks / secs;
  return {
    pop,
    actualPop: snap.pop,
    cells: Math.round(snap.pop * snap.meanCells),
    ticksPerSec: tps,
    realtimeX: tps / cfg.tickRate,
  };
}

function main(): void {
  const sizes = process.argv.slice(2).filter((a) => !a.startsWith('--')).map(Number);
  const list = sizes.length > 0 ? sizes : [90, 300, 600];
  console.log('pop   live  cells   ticks/s   x realtime');
  for (const p of list) {
    const r = bench(p);
    console.log(
      `${String(r.pop).padStart(4)}  ${String(r.actualPop).padStart(4)}  ${String(r.cells).padStart(5)}   ` +
        `${r.ticksPerSec.toFixed(0).padStart(7)}   ${r.realtimeX.toFixed(0).padStart(4)}x`,
    );
  }
}

if (isEntry(import.meta.url)) main();

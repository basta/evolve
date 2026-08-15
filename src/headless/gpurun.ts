/**
 * `npm run evolve -- --gpu`: the headless sweep, on the device.
 *
 * The CPU sweep is a worker pool -- one world per thread, sharing nothing. There
 * is one GPU, so this is not that: every world lives on the same device and
 * their dispatches queue behind one another. What overlaps is the *waiting*, and
 * on this path that is most of the wall clock.
 *
 * # When this is the faster thing to run, and when it is not
 *
 * The device's tick rate is nearly flat in population where a core's falls off
 * linearly, so the comparison is between one device and N cores and it turns on
 * how big each world is (measured on an RTX 4070 SUPER against one core):
 *
 * ```
 *   pop    core t/s   device t/s   worlds at which the CPU pool wins
 *    300      1407         4163    3
 *    600       701         4127    6
 *   2000       230         3248    15
 *   5000        83         2399    29
 * ```
 *
 * So `--gpu` is for a *few big* worlds. Eight worlds of 300 creatures is the
 * pool's shape, not this one, and the runner says so at startup rather than
 * quietly being three times slower than the command it replaced.
 *
 * # Why the loop is written back to front
 *
 * Under node, every readback costs ~100ms of Dawn's polling timer no matter how
 * few bytes it moves (see src/gpu/device.ts). Sampling every 1000 ticks at pop
 * 300 would therefore spend 100ms waiting for each 240ms of simulation -- a
 * third of the run gone to a timer. Two things fix it, both here:
 *
 * - **the next chunk is submitted before the last one is read.** `run` only
 *   encodes, so the device is working on chunk k+1 while the host is parked in
 *   chunk k's poll. The row lands one chunk late, which costs nothing, since the
 *   tick it reports comes back from the device with the world rather than being
 *   counted here.
 * - **worlds wait together.** Every slot is its own async loop, so N maps are
 *   outstanding at once and all resolve on the same 100ms tick.
 *
 * Neither trick is needed in the browser, whose readbacks are prompt; they are
 * here because this is where million-tick runs happen.
 */

import { GpuSim } from '../gpu/sim.ts';
import { resetGpu } from '../gpu/device.ts';
import { saveWorld } from '../sim/persist.ts';
import { snapshot } from '../sim/stats.ts';
import type { World } from '../sim/types.ts';
import { Sim } from '../sim/world.ts';
import { checkpointTicks } from './archive.ts';
import type { ArchiveWriter } from './archive.ts';
import type { Job, Row } from './pool.ts';
import { closeArchive, openArchive } from './run.ts';

interface Slot {
  job: Job;
  gpu: GpuSim;
  /** The host's copy, overwritten wholesale by every `sync`. */
  world: World;
  archive: ArchiveWriter | null;
  marks: number[];
  nextMark: number;
  /** Ticks handed to the device, which runs ahead of what has been read back. */
  encoded: number;
  lastWall: number;
  lastTick: number;
}

/**
 * Run every job on the device, streaming rows as they land.
 *
 * Returns false when there is no device, so the caller can fall back to the
 * worker pool rather than dying with a stack trace.
 */
export async function runJobsOnGpu(jobs: Job[], onRow: (row: Row) => void): Promise<boolean> {
  const slots: Slot[] = [];
  for (const job of jobs) {
    // The world is bootstrapped on the CPU whichever engine carries it: the
    // immigrant audition is a serial rejection sample through a real growth and
    // has no business being a kernel. From `upload` on, nothing crosses the bus
    // except samples.
    const sim = new Sim(job.cfg);
    sim.bootstrap();
    const gpu = await GpuSim.create(job.cfg, sim.world.food.x.length);
    if (!gpu) {
      for (const s of slots) s.gpu.destroy();
      return false;
    }
    gpu.upload(sim.world);
    const archive = job.record ? openArchive(job.record, job.label, job) : null;
    slots.push({
      job,
      gpu,
      world: sim.world,
      archive,
      marks: archive ? checkpointTicks(job.ticks, job.checkpoints) : [],
      nextMark: 0,
      encoded: 0,
      lastWall: performance.now(),
      lastTick: 0,
    });
  }

  await Promise.all(slots.map(runSlot(onRow)));

  for (const s of slots) {
    s.gpu.destroy();
    if (s.archive) closeArchive(s.archive, s.job.record!);
  }
  // Hand the device itself back, not just the buffers. Under node the Dawn
  // instance owns the 100ms poll timer, and a live timer keeps the event loop
  // alive: without this the sweep prints its last row, finishes, and the process
  // then sits there forever looking like a hang.
  resetGpu();
  return true;
}

function runSlot(onRow: (row: Row) => void) {
  return async (s: Slot): Promise<void> => {
    let landing: Promise<void> | null = null;
    while (s.encoded < s.job.ticks) {
      s.gpu.run(nextChunk(s));
      // The previous chunk's copy was encoded before the dispatches just
      // submitted, so what lands here is the world as of that chunk's end --
      // and the device is busy with this one meanwhile.
      if (landing) {
        await landing;
        emit(s, onRow);
      }
      landing = s.gpu.sync(s.world);
    }
    if (landing) {
      await landing;
      emit(s, onRow);
    }
  };
}

/**
 * How far to run before the next sample.
 *
 * Checkpoints are landed on exactly rather than overshot, so a saved world is at
 * the tick the manifest claims -- the same rule the CPU runner follows.
 */
function nextChunk(s: Slot): number {
  let chunk = Math.min(s.job.every, s.job.ticks - s.encoded);
  const mark = s.marks[s.nextMark];
  if (mark !== undefined && mark > s.encoded) chunk = Math.min(chunk, mark - s.encoded);
  s.encoded += chunk;
  return chunk;
}

function emit(s: Slot, onRow: (row: Row) => void): void {
  const now = performance.now();
  const elapsed = (now - s.lastWall) / 1000;
  const tick = s.world.tick;
  const ticksPerSec = elapsed > 0 ? (tick - s.lastTick) / elapsed : 0;
  s.lastWall = now;
  s.lastTick = tick;

  const snap = snapshot(s.world);
  s.archive?.addRow(snap);
  onRow({ ...snap, world: s.job.label, ticksPerSec });

  while (s.nextMark < s.marks.length && s.marks[s.nextMark] <= tick) {
    s.archive?.addCheckpoint(tick, saveWorld(s.world));
    s.nextMark++;
  }
}

/**
 * Roughly how many worlds it takes before the CPU pool out-runs the device.
 *
 * Interpolated from the measured table in this file's header: a core's rate is
 * near enough inversely proportional to population, the device's is near enough
 * flat, so the crossover is (device rate) / (core rate at this population).
 * It is a signpost, not a measurement -- it exists so that `--gpu --worlds 8
 * --pop 300` gets told it is the wrong shape before it burns ten minutes.
 */
export function gpuWorthItBelow(pop: number): number {
  const corePerSec = 430_000 / Math.max(pop, 1);
  const devicePerSec = 4200 - Math.min(1800, pop * 0.36);
  return Math.max(1, Math.round(devicePerSec / corePerSec));
}

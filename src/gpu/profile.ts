/**
 * Where a GPU tick actually goes.
 *
 * A compute dispatch costs what its *slowest thread* costs. Nothing about that
 * is visible in the WGSL: a kernel in which 17 of 600 threads run a serial
 * growth step and the other 583 return immediately bills every tick for the
 * growth step. So the source is not evidence, and neither is the wall clock --
 * in node, Dawn services async callbacks from a 100ms polling timer (see
 * device.ts), which puts a floor of tens of microseconds per tick under any
 * host-side measurement and entangles every stage with its neighbours anyway.
 *
 * The device will simply tell us, if asked. `timestamp-query` writes a GPU
 * counter at the beginning and end of a compute pass, so encoding one pass per
 * dispatch instead of one pass per tick yields a per-stage number that owes
 * nothing to the host. That is the whole of this file.
 *
 * Two caveats worth knowing before believing a row:
 *
 *  - Splitting the tick into one pass per stage inserts a full barrier between
 *    stages that `run` does not have, so the total here is an upper bound on the
 *    fused tick and the cheap stages are slightly overstated. It is the right
 *    tool for *ranking* stages and for before/after on one stage, not for
 *    quoting a throughput number -- `gpuBench` is that.
 *  - The counter is quantised. On the hardware this was developed against
 *    (RTX 4070 SUPER) readings come back in multiples of 65.5us, so a stage
 *    reported at 0.0us mean is "below the quantum most ticks", not "free".
 *    The p50/p90/max columns exist because of this: a stage that is 0 at p50 and
 *    590 at p90 is one that fires occasionally and expensively, which is a
 *    completely different thing to fix than one that is 80 everywhere.
 */

import type { GpuSim } from './sim.ts';

/** Buffer usage flags as numbers: the GPUBufferUsage global does not exist in node. */
const QUERY_RESOLVE = 0x0200;
const COPY_SRC = 0x0004;
const COPY_DST = 0x0008;
const MAP_READ = 0x0001;

export interface StageTiming {
  name: string;
  /** Microseconds on the device, averaged over the measured ticks. */
  mean: number;
  p50: number;
  p90: number;
  max: number;
}

export interface TickProfile {
  ticks: number;
  stages: StageTiming[];
  /** Sum of the means: microseconds of device time per tick. */
  total: number;
}

/** True if the device was created with `timestamp-query`; without it, no profile. */
export function canProfile(device: GPUDevice): boolean {
  return device.features.has('timestamp-query');
}

/**
 * Run `ticks` ticks, one compute pass per dispatch, and report what each cost.
 *
 * The world is advanced for real -- this is the simulation running, not a
 * synthetic replay -- so profile a world that has been driven to a steady state
 * first. An empty world has nothing to grow, eat or kill and every stage in it
 * is free.
 *
 * Returns null when the device has no timestamp support.
 */
export async function profileTick(sim: GpuSim, ticks = 200): Promise<TickProfile | null> {
  const dev = sim.device;
  if (!canProfile(dev)) return null;

  const plan = sim.stagePlan();
  const n = plan.length * ticks * 2; // a beginning and an end per dispatch
  const qs = dev.createQuerySet({ type: 'timestamp', count: n });
  const resolve = dev.createBuffer({ size: n * 8, usage: QUERY_RESOLVE | COPY_SRC });
  const read = dev.createBuffer({ size: n * 8, usage: COPY_DST | MAP_READ });

  const enc = dev.createCommandEncoder({ label: 'profile' });
  let q = 0;
  for (let t = 0; t < ticks; t++) {
    for (const stage of plan) {
      const pass = enc.beginComputePass({
        timestampWrites: {
          querySet: qs,
          beginningOfPassWriteIndex: q,
          endOfPassWriteIndex: q + 1,
        },
      });
      q += 2;
      pass.setBindGroup(0, sim.gw.bindGroup);
      pass.setPipeline(stage.pipeline);
      pass.dispatchWorkgroups(stage.groups[0], stage.groups[1]);
      pass.end();
    }
  }
  enc.resolveQuerySet(qs, 0, n, resolve, 0);
  enc.copyBufferToBuffer(resolve, 0, read, 0, n * 8);
  dev.queue.submit([enc.finish()]);

  await read.mapAsync(MAP_READ);
  const raw = new BigUint64Array(read.getMappedRange().slice(0));
  read.unmap();
  read.destroy();
  resolve.destroy();
  qs.destroy();

  const stages: StageTiming[] = plan.map((stage, i) => {
    const us: number[] = [];
    for (let t = 0; t < ticks; t++) {
      const k = (t * plan.length + i) * 2;
      us.push(Number(raw[k + 1] - raw[k]) / 1000);
    }
    const sorted = [...us].sort((a, b) => a - b);
    const at = (f: number): number => sorted[Math.min(ticks - 1, Math.floor(ticks * f))];
    return {
      name: stage.name,
      mean: us.reduce((a, b) => a + b, 0) / ticks,
      p50: at(0.5),
      p90: at(0.9),
      max: sorted[ticks - 1],
    };
  });

  return { ticks, stages, total: stages.reduce((a, s) => a + s.mean, 0) };
}

/** The profile as a table, for the CLI. */
export function formatProfile(p: TickProfile): string {
  const rows = [
    `  ${'stage'.padEnd(14)} ${'mean'.padStart(8)} ${'p50'.padStart(8)} ${'p90'.padStart(8)} ${'max'.padStart(8)}`,
  ];
  for (const s of p.stages) {
    rows.push(
      `  ${s.name.padEnd(14)} ${s.mean.toFixed(1).padStart(8)} ${s.p50.toFixed(1).padStart(8)} ` +
        `${s.p90.toFixed(1).padStart(8)} ${s.max.toFixed(1).padStart(8)}`,
    );
  }
  rows.push(
    `  ${'TOTAL'.padEnd(14)} ${p.total.toFixed(1).padStart(8)} us/tick` +
      `  -> ${(1e6 / p.total).toFixed(0)} ticks/s ceiling`,
  );
  return rows.join('\n');
}

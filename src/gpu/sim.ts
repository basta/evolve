/**
 * The GPU simulation driver.
 *
 * `GpuSim` is deliberately *not* an `Engine`. The `Engine` seam is synchronous
 * -- `step(w)` returns and the caller reads `w.cell.x` -- and honouring that on a
 * GPU means a queue sync per tick, which is 100ms in node and a pipeline stall in
 * the browser. It would be a correct implementation of an interface and about
 * seventy times slower than the CPU it replaced.
 *
 * So the shape is inverted: ticks are encoded in bulk and the world comes back
 * only when a human asks to see it. `run(n)` never touches the host; `sync(w)` is
 * the one place that waits.
 *
 * # The tick
 *
 * Nine dispatches, all inside one compute pass. WebGPU orders dispatches within
 * a pass and inserts the memory barriers between them, so the whole tick -- and
 * indeed a whole batch of ticks -- crosses no bus and needs no host involvement.
 *
 *   1. `prologue`     clear the bucket counters, advance the clock, publish the
 *                     census, reset the contact-radius reduction
 *   2. `physicsTick`  the fused per-creature solver: Verlet, muscles, N spring
 *                     and gather passes, drag, wrap -- one workgroup per body,
 *                     the body resident in workgroup memory throughout
 *   3. `buildGrids`   food hash + contact grid + max body radius
 *   4. `contact`      per-creature gather into a parked displacement
 *   5. `pushTick`     apply that displacement
 *   6. `developTick`  grow the bodies that are still growing
 *   7. `creatureTick` sense, eat, burn, mark the dead
 *   8. `deathTick`    decompose, free slots, count survivors
 *   9. `birthTick`    reproduce; thread 0 also rains food and immigrates
 *
 * The order is the CPU's `Sim.tick` order with two forced changes: death is
 * deferred one dispatch past the metabolism that decides it (a free list cannot
 * be pushed and popped in the same dispatch), and the food hash is built after
 * physics rather than before, because physics is what moved the bodies that will
 * query it.
 *
 * # What it is not
 *
 * It is not the CPU engine. It cannot pass `tests/oracle.test.ts` and is not
 * meant to: development is a serial transliteration but reproduction, food rain
 * and immigration draw from addressed RNG streams rather than one sequential
 * cursor, and the immigrant audition is a founder bank rather than a fresh
 * rejection sample. Two engines given the same seed diverge within a few
 * thousand ticks. What has to hold is *statistical* agreement -- population,
 * cell counts, mouths, speed, clumping -- over runs long enough to mean
 * something.
 *
 * # It does not replay itself either
 *
 * Worth stating plainly, because the CPU sim does and the README makes a
 * principle of it. The same seed run twice on the device gives the same world at
 * 100 ticks and a different one by 1000 -- the divergence appears exactly when
 * ecology starts, and physics and development are not implicated. Three places
 * in the ecology depend on the order the hardware happens to schedule threads:
 *
 * - **bucket insertion order.** `buildGrids` appends with an `atomicAdd`, so a
 *   bucket holds the same particles in a different sequence from run to run, and
 *   the eat scan returns the first one it finds within reach. This is the one
 *   that fires on every creature on every tick.
 * - **the food claim.** Two mouths reaching one particle are resolved by
 *   `atomicExchange`; the winner is whoever got there first.
 * - **free-list pops.** Which recycled slot a newborn lands in decides which RNG
 *   address it draws from thereafter.
 *
 * All three are fixable -- sort each bucket after building it, resolve claims
 * with an order-independent `atomicMin` on the claimant's slot, assign slots by
 * rank from a prefix sum -- and all three cost dispatches and, in the eat scan's
 * case, possibly the early exit that made it fast. None of it is done, because
 * the engine that has to replay is the CPU one: `npm run record`, the oracle
 * test and `npm run evolve` all run on it, and this engine exists for worlds too
 * big for it. If you need to reproduce a device run, checkpoint it rather than
 * re-seeding it.
 */

import type { Config } from '../config.ts';
import type { World } from '../sim/types.ts';
import type { GpuWorld } from './buffers.ts';
import {
  createGpuWorld,
  downloadGlobals,
  downloadPhysics,
  downloadWorld,
  uploadWorld,
  writeCfg,
} from './buffers.ts';
import { getGpu, gpuError } from './device.ts';
import { FLAT, GLOBAL } from './layout.ts';
import { commonWgsl } from './wgsl/common.ts';
import { DEVELOP_WGSL } from './wgsl/develop.ts';
import { ECOLOGY_WGSL } from './wgsl/ecology.ts';
import { LIFECYCLE_WGSL } from './wgsl/lifecycle.ts';
import { PHYSICS_WGSL } from './wgsl/physics.ts';

/** Dispatch grid width; matches DISPATCH_W in the shader. */
const DISPATCH_W = 65535;

/**
 * Ticks encoded into one command buffer.
 *
 * Two forces pull against each other. Bigger batches amortise the submit and, in
 * node, the 100ms poll behind it. But a command buffer is built eagerly in host
 * memory, so an unbounded batch is an unbounded allocation and an unbounded
 * latency before the first tick runs. A full tick is nine dispatches, so 1024
 * of them is the same ~8k commands per buffer that 4096 physics-only ticks were.
 */
const TICKS_PER_SUBMIT = 1024;

/** Entry points, in tick order. The pipeline for each is built from one module. */
const STAGES = [
  'prologue',
  'physicsTick',
  'buildGrids',
  'contact',
  'pushTick',
  'developTick',
  'creatureTick',
  'deathTick',
  'birthTick',
] as const;

/** Counters the device keeps, read back by `stats()`. */
export interface GpuStats {
  tick: number;
  population: number;
  food: number;
  births: number;
  deaths: number;
  immigrants: number;
  maxGen: number;
  /** Items dropped from a spatial index because their bucket was full. Nonzero
   *  means BUCKET_CAP or CONTACT_CAP is too small for this world's density. */
  bucketOverflow: number;
}

export class GpuSim {
  readonly name = 'gpu';
  readonly device: GPUDevice;
  readonly gw: GpuWorld;

  // Fields assigned in the body, not as constructor parameter properties: those
  // need generated code, and node's type stripping is how the headless worker
  // pool loads anything it can reach. See tests/purity.test.ts.
  private readonly pipelines: Map<string, GPUComputePipeline>;
  private readonly groups: Record<string, [number, number]>;
  private pending = 0;

  private constructor(
    device: GPUDevice,
    gw: GpuWorld,
    pipelines: Map<string, GPUComputePipeline>,
    groups: Record<string, [number, number]>,
  ) {
    this.device = device;
    this.gw = gw;
    this.pipelines = pipelines;
    this.groups = groups;
  }

  /**
   * Build the device, the pools and every pipeline. Returns null when there is
   * no GPU, which is a normal state -- callers fall back to `CpuEngine`.
   */
  static async create(cfg: Config, foodCap: number): Promise<GpuSim | null> {
    const ctx = await getGpu();
    if (!ctx) return null;
    const { device } = ctx;

    const code =
      commonWgsl() + PHYSICS_WGSL + ECOLOGY_WGSL + DEVELOP_WGSL + LIFECYCLE_WGSL;
    device.pushErrorScope('validation');
    const module = device.createShaderModule({ label: 'sim', code });
    const info = await module.getCompilationInfo();
    const fatal = info.messages.filter((m) => m.type === 'error');
    if (fatal.length > 0) {
      await device.popErrorScope();
      throw new Error(
        'WGSL compilation failed:\n' +
          fatal.map((m) => `  ${m.lineNum}:${m.linePos} ${m.message}`).join('\n') +
          '\n' +
          numberedSource(code, fatal[0].lineNum),
      );
    }

    const gw = createGpuWorld(device, cfg, foodCap);
    const layout = device.createPipelineLayout({ bindGroupLayouts: [gw.bindGroupLayout] });
    const pipelines = new Map<string, GPUComputePipeline>();
    for (const entryPoint of STAGES) {
      pipelines.set(
        entryPoint,
        device.createComputePipeline({
          label: entryPoint,
          layout,
          compute: { module, entryPoint },
        }),
      );
    }
    const err = await device.popErrorScope();
    if (err) throw new Error(`GPU pipeline creation failed: ${err.message}`);

    const n = cfg.world.maxCreatures;
    const flat = (items: number): [number, number] => [Math.max(1, Math.ceil(items / FLAT)), 1];
    const groups: Record<string, [number, number]> = {
      // One workgroup per creature, laid out as a 2D grid because the per-
      // dimension limit is 65535 and a large world has more slots than that.
      physicsTick: [Math.min(n, DISPATCH_W), Math.ceil(n / DISPATCH_W)],
      prologue: flat(Math.max(gw.buckets, gw.contactBuckets)),
      buildGrids: flat(gw.foodCap + n),
      contact: flat(n),
      pushTick: flat(n),
      developTick: flat(n),
      creatureTick: flat(n),
      deathTick: flat(n),
      birthTick: flat(n),
    };
    return new GpuSim(device, gw, pipelines, groups);
  }

  /** Why `create` returned null, if it did. */
  static unavailable(): string {
    return gpuError();
  }

  /** Hand a CPU world to the device. Everything after this happens there. */
  upload(w: World): void {
    uploadWorld(this.gw, w);
    this.pending = 0;
  }

  /** Push changed tunables (a slider moved) without re-uploading the world. */
  reconfigure(cfg: Config): void {
    writeCfg(this.gw, cfg);
  }

  /** Advance `ticks` full simulation ticks. Encodes and submits; does not wait. */
  run(ticks: number): void {
    this.encode(ticks, STAGES);
  }

  /**
   * Advance `ticks` of physics and nothing else.
   *
   * The swim tests and the `?lab` scene run a fixed body through the water with
   * no ecology at all, and that is also what the CPU/GPU physics comparison is
   * measured against -- so the physics-only path stays, rather than being
   * emulated by a config with the food rate at zero.
   */
  runPhysics(ticks: number): void {
    this.encode(ticks, ['physicsTick']);
  }

  /**
   * The dispatch list `run` encodes, in tick order.
   *
   * Exposed for `src/gpu/profile.ts`, which re-encodes exactly this work one
   * compute pass per stage so a timestamp query can be written around each. A
   * dispatch's cost is not guessable from its source -- it is the cost of its
   * slowest thread -- so having the device report it is the only honest way to
   * know where a tick goes, and every optimisation in the kernels was chosen
   * from this list rather than from reading the WGSL.
   */
  stagePlan(): { name: string; pipeline: GPUComputePipeline; groups: [number, number] }[] {
    return STAGES.map((name) => ({
      name,
      pipeline: this.pipelines.get(name) as GPUComputePipeline,
      groups: this.groups[name],
    }));
  }

  private encode(ticks: number, stages: readonly string[]): void {
    let left = ticks;
    this.pending += ticks;
    while (left > 0) {
      const batch = Math.min(left, TICKS_PER_SUBMIT);
      const enc = this.device.createCommandEncoder();
      const pass = enc.beginComputePass();
      pass.setBindGroup(0, this.gw.bindGroup);
      for (let i = 0; i < batch; i++) {
        for (const stage of stages) {
          pass.setPipeline(this.pipelines.get(stage) as GPUComputePipeline);
          const [x, y] = this.groups[stage];
          pass.dispatchWorkgroups(x, y);
        }
      }
      pass.end();
      this.device.queue.submit([enc.finish()]);
      left -= batch;
    }
  }

  /**
   * Bring the whole world back into a CPU world. One queue sync per pool.
   *
   * `w.tick` comes back with it, because on this path the device owns the clock
   * -- the prologue is what advances it.
   */
  async sync(w: World): Promise<void> {
    await downloadWorld(this.gw, w);
    this.pending = 0;
  }

  /**
   * Bring back only what physics writes, for the physics-only path where the
   * host still owns the clock.
   */
  async syncPhysics(w: World, ticks: number): Promise<void> {
    await downloadPhysics(this.gw, w);
    w.tick += ticks;
    this.pending = 0;
  }

  /** The device's counters, without pulling the pools back. One queue sync. */
  async stats(): Promise<GpuStats> {
    const g = await downloadGlobals(this.gw);
    return {
      tick: g[GLOBAL.tick],
      population: g[GLOBAL.population],
      food: g[GLOBAL.foodCount],
      births: g[GLOBAL.births],
      deaths: g[GLOBAL.deaths],
      immigrants: g[GLOBAL.immigrants],
      maxGen: g[GLOBAL.maxGen],
      bucketOverflow: g[GLOBAL.bucketOverflow],
    };
  }

  /** Ticks encoded since the last sync. */
  get queued(): number {
    return this.pending;
  }

  destroy(): void {
    this.gw.destroy();
  }
}

/** A few lines of context around a shader error, so the message is actionable. */
function numberedSource(code: string, line: number): string {
  const lines = code.split('\n');
  const lo = Math.max(0, line - 4);
  const hi = Math.min(lines.length, line + 3);
  const out: string[] = [];
  for (let i = lo; i < hi; i++) out.push(`${String(i + 1).padStart(5)} | ${lines[i]}`);
  return out.join('\n');
}

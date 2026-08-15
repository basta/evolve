/**
 * A world that lives on the GPU, mirrored here once a frame.
 *
 * The other two sources tick a `Sim`; this one owns no `Sim` at all. `run(n)`
 * encodes n ticks and returns without touching the host, and the world only
 * comes back when there is a frame to draw -- so the page's cost per frame is
 * one readback and an unpack, not n ticks of simulation. That is the whole
 * point: at 600 creatures a core manages ~700 ticks/s and the device ~4100, and
 * the gap widens from there, because the device's rate is nearly flat in
 * population where a core's is linear in it.
 *
 * # Why there is no rewind
 *
 * `Rewind` does not store the past, it *recomputes* it: a checkpoint plus the
 * ticks since, replayed. That works because the CPU sim is deterministic. The
 * device is not -- the same seed gives the same world at 100 ticks and a
 * different one by 1000, because bucket insertion order, the food claim and
 * free-list pops all resolve in whatever order the hardware scheduled them (the
 * long version is in the header of src/gpu/sim.ts). Replaying a span here would
 * produce a plausible past rather than the one you watched, and it would do it
 * silently, which is the exact failure `Rewind`'s own header calls worse than
 * not having the feature.
 *
 * So this source reports `canSeek: false` and the page hides the playhead. The
 * statistics graph is untouched and still covers the whole run -- those samples
 * were taken from the world as it went past, not reconstructed.
 *
 * # One readback in flight
 *
 * Ticks keep being encoded every frame whether or not a readback is
 * outstanding, so the device never idles waiting for the page. What is bounded
 * is the number of *maps*: a second `sync` is not started until the first has
 * landed. A frame that arrives while one is in flight simply draws the state it
 * already has, which is the same bargain `WorkerSource` makes with its buffer
 * pool.
 */

import type { Config } from '../config.ts';
import { GpuSim } from '../gpu/sim.ts';
import { spawnFood } from '../sim/food.ts';
import { loadIntoWorld } from '../sim/persist.ts';
import type { World } from '../sim/types.ts';
import { Sim } from '../sim/world.ts';
import { applyLive } from './live.ts';
import type { LiveConfig } from './live.ts';
import type { Source } from './source.ts';

export class GpuSource implements Source {
  readonly world: World;
  readonly canSeek = false;
  private paused = false;
  private speed = 1;
  private target = -1;
  private rate = 0;
  /** The readback in flight, or null. At most one at a time. */
  private inFlight: Promise<void> | null = null;
  /** Set while an edit is on its way to the device; see `rewrite`. */
  private blocked = false;
  /** Edits queue behind one another: two clicks must not both upload the
   *  mirror from before either of them landed. */
  private edits: Promise<void> = Promise.resolve();
  /** Ticks encoded but not yet reflected in `world`, for the rate estimate. */
  private sinceSync = 0;
  private lastSyncAt = 0;

  private constructor(
    private readonly gpu: GpuSim,
    world: World,
  ) {
    this.world = world;
  }

  /**
   * Build the device world, seeding it from a CPU bootstrap.
   *
   * A run starts on the CPU whichever engine carries it: `bootstrap` auditions
   * immigrants through a real growth, which is a serial rejection sample and has
   * no business being a kernel. From `upload` onwards nothing crosses the bus
   * except frames.
   *
   * Returns null when there is no WebGPU device, so the caller can fall back
   * rather than the page going blank.
   */
  static async start(
    cfg: Config,
    opts: { bootstrap: boolean; save?: ArrayBuffer },
  ): Promise<GpuSource | null> {
    const seed = new Sim(cfg);
    if (opts.save) loadIntoWorld(opts.save, seed.world);
    else if (opts.bootstrap) seed.bootstrap();

    const gpu = await GpuSim.create(cfg, seed.world.food.x.length);
    if (!gpu) return null;
    gpu.upload(seed.world);
    // The bootstrap's world becomes the mirror. Its `Sim` is dropped here and
    // never ticks again -- from now on the device is the only thing advancing
    // this world, and `sync` overwrites it wholesale.
    return new GpuSource(gpu, seed.world);
  }

  get seeking(): boolean {
    return this.target >= 0;
  }

  get replaying(): boolean {
    return false;
  }

  get liveTick(): number {
    return this.world.tick + this.sinceSync;
  }

  /** No reachable past, but the whole run's statistics are on the graph. */
  get historyStart(): number {
    return 0;
  }

  get ticksPerSec(): number {
    return this.rate;
  }

  frame(): void {
    // An edit is mid-flight and the mirror it will be built from has not landed
    // yet. Encoding now would produce ticks that the upload is about to throw
    // away -- feeding the water would rewind the world by however long the
    // readback took. One frame of stillness is the cheaper mistake.
    if (this.blocked) return;
    if (this.target >= 0) {
      // A jump forward is one encode rather than a frame-by-frame catch-up:
      // the device does not need the page's help to get there.
      const left = this.target - this.liveTick;
      if (left > 0) this.encode(left);
      this.target = -1;
    } else if (!this.paused) {
      this.encode(this.speed);
    }
    if (!this.inFlight) this.inFlight = this.pull();
  }

  private encode(ticks: number): void {
    this.gpu.run(ticks);
    this.sinceSync += ticks;
  }

  /**
   * Bring the world back and turn the round trip into a tick rate.
   *
   * The rate is ticks actually simulated between two landings, which is the
   * number worth showing: it already includes whatever the readback cost.
   */
  private async pull(): Promise<void> {
    const ran = this.sinceSync;
    this.sinceSync = 0;
    try {
      await this.gpu.sync(this.world);
      const now = performance.now();
      const elapsed = now - this.lastSyncAt;
      if (this.lastSyncAt > 0 && elapsed > 0 && ran > 0) {
        const instant = (ran * 1000) / elapsed;
        this.rate = this.rate === 0 ? instant : this.rate + (instant - this.rate) * 0.1;
      }
      this.lastSyncAt = now;
    } finally {
      this.inFlight = null;
    }
  }

  /**
   * Wait for the mirror to catch up with what has been encoded.
   *
   * The page never needs this -- it draws whatever landed last frame -- but
   * anything that reads the world as a value rather than as a moving picture
   * does: saving it, or a test asserting on it.
   */
  async settle(): Promise<void> {
    await this.edits;
    await this.inFlight;
    if (this.sinceSync > 0) await (this.inFlight = this.pull());
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
  }

  setSpeed(speed: number): void {
    this.speed = speed;
  }

  setConfig(live: LiveConfig): void {
    applyLive(this.world.cfg, live);
    this.gpu.reconfigure(this.world.cfg);
  }

  /**
   * Feed the water.
   *
   * Food is spawned into the mirror and the whole world pushed back, because
   * the device owns the food free list and there is no way to hand it two
   * particles without telling it where its stack now stands. A re-upload is a
   * few hundred KB and happens when a human clicks, so it is not on any hot
   * path -- but it does mean an in-flight readback is about to land holding the
   * state from before the click, which `pull` would then write over the top of.
   * Hence the wait.
   */
  sprinkle(x: number, y: number, n: number, spread: number): void {
    this.queue((w) => {
      for (let i = 0; i < n; i++) {
        spawnFood(w, x + (w.rng.next() - 0.5) * spread, y + (w.rng.next() - 0.5) * spread);
      }
    });
  }

  load(save: ArrayBuffer): void {
    this.queue((w) => loadIntoWorld(save, w));
  }

  private queue(edit: (w: World) => void): void {
    this.edits = this.edits.then(() => this.rewrite(edit));
  }

  /**
   * Mutate the mirror and make the device agree.
   *
   * The mirror is a copy of a world the device has since moved on from, so an
   * upload is a rewind to whenever the last readback was taken. Waiting for the
   * readback in flight makes that gap as small as it can be, and `blocked`
   * keeps `frame` from widening it again while we wait.
   */
  private async rewrite(edit: (w: World) => void): Promise<void> {
    this.blocked = true;
    try {
      await this.inFlight;
      edit(this.world);
      this.gpu.upload(this.world);
      this.sinceSync = 0;
    } finally {
      this.blocked = false;
    }
  }

  runTo(tick: number): void {
    this.target = tick;
  }

  /** Both no-ops: there is no past to stand in. See the note above. */
  seek(): void {}
  goLive(): void {}

  destroy(): void {
    this.gpu.destroy();
  }
}

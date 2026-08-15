/**
 * Where the world comes from.
 *
 * The page draws a `World` and does not care whether the ticks that produced it
 * happened on this thread, on another one, or on a graphics card. Four
 * implementations satisfy that: the worker-backed ecosystem, the lab tank (a
 * hand-built creature and a bare engine, no `Sim` at all), a main-thread
 * fallback for when a worker cannot be constructed, and `GpuSource` in
 * gpuSource.ts, which owns no `Sim` at all and mirrors a device world once a
 * frame.
 */

import { CpuEngine } from '../sim/physics.ts';
import { Sim } from '../sim/world.ts';
import { loadIntoWorld } from '../sim/persist.ts';
import type { World } from '../sim/types.ts';
import { Rewind } from './history.ts';
import { applyLive } from './live.ts';
import type { LiveConfig } from './live.ts';

export interface Source {
  readonly world: World;
  /** Advance and pull the latest state. Called once per animation frame. */
  frame(): void;
  setPaused(paused: boolean): void;
  setSpeed(speed: number): void;
  setConfig(live: LiveConfig): void;
  sprinkle(x: number, y: number, n: number, spread: number): void;
  /** Replace the world with a saved one. */
  load(save: ArrayBuffer): void;
  /** Simulate forward to `tick`, however many frames that takes. */
  runTo(tick: number): void;
  /** Stand at `tick` in the rewind buffer and play the past forward from
   *  there. Unlike `runTo` this can go backwards, and needs no checkpoint
   *  fetched from anywhere: the recent past is already in memory. */
  seek(tick: number): void;
  /** Abandon a replay and stand in the present again. */
  goLive(): void;
  /** True while what is on screen is the past being played back. */
  readonly replaying: boolean;
  /** The present, which `world.tick` is behind during a replay. */
  readonly liveTick: number;
  /** The oldest tick the rewind buffer can still reach. */
  readonly historyStart: number;
  /** True while a `runTo` is still catching up. */
  readonly seeking: boolean;
  /** Ticks per second the simulation is actually achieving. */
  readonly ticksPerSec: number;
  /**
   * Whether the past can be stood in.
   *
   * False for the GPU source, whose engine cannot replay a span (see
   * `GpuSource`). The page hides the playhead rather than offering a scrub that
   * would land on a past that never happened; the statistics graph is
   * unaffected, since those samples were observed rather than recomputed.
   */
  readonly canSeek: boolean;
}

/**
 * Everything on one thread.
 *
 * Used for the lab scene, which has no `Sim`, and as the fallback when a worker
 * fails to start. Ticking here competes with rendering for the frame, so both a
 * seek and an unlucky immigration audition are visible as a stutter -- which is
 * the whole reason the worker exists.
 */
export class LocalSource implements Source {
  readonly world: World;
  readonly canSeek = true;
  /** Stays empty for the lab tank, which has no `Sim` to record. */
  private readonly rewind = new Rewind();
  private paused = false;
  private speed = 1;
  private target = -1;
  private rate = 0;

  constructor(
    private readonly sim: Sim | null,
    world: World,
    private readonly engine: CpuEngine | null = null,
  ) {
    this.world = world;
  }

  get seeking(): boolean {
    return this.target >= 0;
  }

  get replaying(): boolean {
    return this.rewind.replaying;
  }

  get liveTick(): number {
    return this.rewind.liveTick;
  }

  get historyStart(): number {
    return this.rewind.startTick;
  }

  get ticksPerSec(): number {
    return this.rate;
  }

  frame(): void {
    const start = performance.now();
    let ran = 0;
    if (this.target >= 0 && this.sim) {
      while (this.world.tick < this.target && performance.now() - start < 10) {
        this.rewind.step(this.sim);
        ran++;
      }
      if (this.world.tick >= this.target) this.target = -1;
    } else if (!this.paused) {
      for (let i = 0; i < this.speed; i++) {
        if (this.sim) this.rewind.step(this.sim);
        else this.engine?.step(this.world);
        ran++;
      }
    }
    const elapsed = performance.now() - start;
    if (ran > 0 && elapsed > 0) {
      const instant = (ran * 1000) / elapsed;
      this.rate = this.rate === 0 ? instant : this.rate + (instant - this.rate) * 0.1;
    }
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
  }

  setSpeed(speed: number): void {
    this.speed = speed;
  }

  // Both of these are inputs the world cannot re-derive, so they go through the
  // rewind buffer rather than straight at the world: it applies them and
  // remembers the tick, which is what makes a replay show what actually
  // happened rather than what would have happened had you sat on your hands.
  setConfig(live: LiveConfig): void {
    if (this.sim) this.rewind.act(this.sim, { t: 'config', live });
    else applyLive(this.world.cfg, live);
  }

  sprinkle(x: number, y: number, n: number, spread: number): void {
    if (this.sim) this.rewind.act(this.sim, { t: 'sprinkle', x, y, n, spread });
  }

  load(save: ArrayBuffer): void {
    loadIntoWorld(save, this.world);
    // A different world: the past in the buffer never led here.
    this.rewind.reset(this.world);
    this.target = -1;
  }

  runTo(tick: number): void {
    this.target = Math.max(tick, this.world.tick);
  }

  // Both leave the catch-up to `frame`, which is bounded by wall time -- see
  // the note in `history.ts` on why a seek must not run to its target in one
  // go.
  seek(tick: number): void {
    if (this.sim) this.target = this.rewind.seek(this.sim, tick);
  }

  goLive(): void {
    if (this.sim) this.target = this.rewind.goLive(this.sim);
  }
}

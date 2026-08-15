/**
 * Where the world comes from.
 *
 * The page draws a `World` and does not care whether the ticks that produced it
 * happened on this thread or another one. Three implementations satisfy that:
 * the worker-backed ecosystem, the lab tank (a hand-built creature and a bare
 * engine, no `Sim` at all), and a main-thread fallback for when a worker cannot
 * be constructed.
 */

import { CpuEngine } from '../sim/physics.ts';
import { Sim } from '../sim/world.ts';
import { loadIntoWorld } from '../sim/persist.ts';
import type { World } from '../sim/types.ts';

/** The handful of tunables the UI can move while a world is running. */
export interface LiveConfig {
  foodRate: number;
  mutationRate: number;
  decomposeProb: number;
  /** Running cost per tick of one cell, and the surcharges for the organs.
   *  These decide which of the two attractors a world falls into, so they are
   *  the knobs most worth having under a finger. */
  cellCost: number;
  muscleCost: number;
  mouthCost: number;
  sensorCost: number;
}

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
  /** True while a `runTo` is still catching up. */
  readonly seeking: boolean;
  /** Ticks per second the simulation is actually achieving. */
  readonly ticksPerSec: number;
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

  get ticksPerSec(): number {
    return this.rate;
  }

  frame(): void {
    const start = performance.now();
    let ran = 0;
    if (this.target >= 0 && this.sim) {
      while (this.world.tick < this.target && performance.now() - start < 10) {
        this.sim.tick();
        ran++;
      }
      if (this.world.tick >= this.target) this.target = -1;
    } else if (!this.paused) {
      for (let i = 0; i < this.speed; i++) {
        if (this.sim) this.sim.tick();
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

  setConfig(live: LiveConfig): void {
    applyLive(this.world.cfg, live);
  }

  sprinkle(x: number, y: number, n: number, spread: number): void {
    this.sim?.sprinkle(x, y, n, spread);
  }

  load(save: ArrayBuffer): void {
    loadIntoWorld(save, this.world);
    this.target = -1;
  }

  runTo(tick: number): void {
    this.target = Math.max(tick, this.world.tick);
  }
}

/** One place that knows which config fields a slider is allowed to touch. */
export function applyLive(
  cfg: {
    food: { ratePerSecond: number };
    mutation: { rate: number };
    energy: {
      decomposeProb: number;
      metabolismPerCell: number;
      metabolismPerMuscle: number;
      metabolismPerMouth: number;
      metabolismPerSensor: number;
    };
  },
  live: LiveConfig,
): void {
  cfg.food.ratePerSecond = live.foodRate;
  cfg.mutation.rate = live.mutationRate;
  cfg.energy.decomposeProb = live.decomposeProb;
  cfg.energy.metabolismPerCell = live.cellCost;
  cfg.energy.metabolismPerMuscle = live.muscleCost;
  cfg.energy.metabolismPerMouth = live.mouthCost;
  cfg.energy.metabolismPerSensor = live.sensorCost;
}

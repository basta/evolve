/**
 * The tunables a slider is allowed to move while a world is running, and the
 * one place that knows which ones those are.
 *
 * It lives apart from `source.ts` because both sides of the worker boundary and
 * the rewind buffer need it, and none of them should have to import a `Source`
 * to say what a slider did.
 *
 * Everything here is a *cost of living*, never a judgement: these change what
 * being alive charges you, not who is scored well for paying it.
 */

/** The subset of a `Config` these fields live in, so both a real `Config` and a
 *  save file's header satisfy it without either importing the other. */
export interface LiveHost {
  food: { ratePerSecond: number };
  mutation: { rate: number };
  energy: {
    decomposeProb: number;
    metabolismPerCell: number;
    metabolismPerMuscle: number;
    metabolismPerMouth: number;
    metabolismPerSensor: number;
  };
}

/** The handful of tunables the UI can move while a world is running. */
export interface LiveConfig {
  foodRate: number;
  mutationRate: number;
  /** Per cell of a dead creature. 0 by default -- see config.ts for why. */
  decomposeProb: number;
  /** Running cost per tick of one cell, and the surcharges for the organs.
   *  These decide which of the two attractors a world falls into, so they are
   *  the knobs most worth having under a finger. */
  cellCost: number;
  muscleCost: number;
  mouthCost: number;
  sensorCost: number;
}

export function applyLive(cfg: LiveHost, live: LiveConfig): void {
  cfg.food.ratePerSecond = live.foodRate;
  cfg.mutation.rate = live.mutationRate;
  cfg.energy.decomposeProb = live.decomposeProb;
  cfg.energy.metabolismPerCell = live.cellCost;
  cfg.energy.metabolismPerMuscle = live.muscleCost;
  cfg.energy.metabolismPerMouth = live.mouthCost;
  cfg.energy.metabolismPerSensor = live.sensorCost;
}

/** The inverse: read the live fields back out of a config. A checkpoint stores
 *  one of these so a rewind can put the sliders back where they were, which
 *  `loadIntoWorld` cannot do -- it restores the pools, but a world's `cfg` is
 *  what its pools were *shaped* from and so cannot be swapped underneath it. */
export function liveOf(cfg: LiveHost): LiveConfig {
  return {
    foodRate: cfg.food.ratePerSecond,
    mutationRate: cfg.mutation.rate,
    decomposeProb: cfg.energy.decomposeProb,
    cellCost: cfg.energy.metabolismPerCell,
    muscleCost: cfg.energy.metabolismPerMuscle,
    mouthCost: cfg.energy.metabolismPerMouth,
    sensorCost: cfg.energy.metabolismPerSensor,
  };
}

/**
 * The world is a set of preallocated typed-array pools. Nothing in the tick
 * loop allocates; nothing in the tick loop touches an object graph.
 *
 * Layout rule: creature slot `s` owns cells [s*MAX_CELLS, s*MAX_CELLS+count)
 * and springs [s*SPRING_STRIDE, s*SPRING_STRIDE+count). Slots are handed out
 * from a free-list stack, so a death frees a block and a birth reuses one with
 * no compaction and no pointer chasing.
 */

import type { Config } from '../config.ts';
import { MAX_CELLS, MAX_NEIGHBORS, N_SCALARS, N_WEIGHTS, SPRING_STRIDE } from '../config.ts';
import { Rng } from '../core/rng.ts';

/** Index of each scalar gene within a creature's scalar block. */
export const G = {
  freq: 0,
  amp: 1,
  phase: 2,
  steer: 3,
  repThreshold: 4,
  maxSteps: 5,
  hue: 6,
} as const;

export interface CellArrays {
  x: Float32Array;
  y: Float32Array;
  px: Float32Array;
  py: Float32Array;
  type: Uint8Array;
  chemA: Float32Array;
  chemB: Float32Array;
  chemC: Float32Array;
  /** Age in growth steps since this cell appeared. */
  age: Float32Array;
  /** The cell's own heading; division directions are relative to it. */
  dir: Float32Array;
  /** Graph distance from the seed cell, in division steps. Drives the muscle
   *  phase gradient, which is what turns pulsing into a traveling wave. */
  distSeed: Float32Array;
  frozen: Uint8Array;
  fails: Uint8Array;
  alive: Uint8Array;
  /** Fixed-stride incident-spring table: nbr[i*MAX_NEIGHBORS + k] = spring idx. */
  nbr: Int32Array;
  deg: Uint8Array;
  /**
   * Per-adjacency-slot scratch, written by the spring pass and read by the
   * gather and drag passes: this cell's share of each incident spring's
   * correction, and that spring's axis.
   *
   * Per slot rather than per spring, so the gather is a contiguous sweep -- a
   * cell reads `deg` consecutive floats instead of chasing scattered spring
   * indices and re-deriving which end of each spring it is. This is also the
   * layout a GPU gather kernel wants. (Interleaving the four values into one
   * 4-float record was tried and measured ~14% slower: it helps the spring
   * pass's scattered writes and hurts the gather's sequential reads more.)
   */
  corrX: Float32Array;
  corrY: Float32Array;
  axisX: Float32Array;
  axisY: Float32Array;
}

export interface SpringArrays {
  a: Int32Array;
  b: Int32Array;
  /** Base rest length (spacing for body springs, actual length for struts). */
  rest0: Float32Array;
  /** Rest length this tick, after muscle oscillation. */
  rest: Float32Array;
  /** Mean distSeed of the endpoints; the phase term of the traveling wave. */
  distSeed: Float32Array;
  muscle: Uint8Array;
  /** 1 if this spring lies on the body outline rather than inside it. Only
   *  outline springs meet the water, so only they generate drag. Computed once
   *  at maturity. */
  surface: Uint8Array;
  /** Sign of the spring's lateral offset from the body axis, set at maturity.
   *  Sensing biases left vs right amplitude through this. */
  side: Int8Array;
  /** Index of this spring within each endpoint's adjacency list, so the spring
   *  pass can write straight into the endpoints' contiguous slot scratch. */
  slotA: Uint8Array;
  slotB: Uint8Array;
  alive: Uint8Array;
}

export interface CreatureArrays {
  alive: Uint8Array;
  /** Globally unique, monotonically increasing. Slot index is reused; id is not. */
  id: Int32Array;
  gen: Int32Array;
  parent: Int32Array;
  offspring: Int32Array;
  cellCount: Int32Array;
  springCount: Int32Array;
  seedCell: Int32Array;
  energy: Float32Array;
  hue: Float32Array;
  cx: Float32Array;
  cy: Float32Array;
  /** Centroid at the start of this tick, for the approach measurement. */
  pcx: Float32Array;
  pcy: Float32Array;
  stage: Uint8Array;
  growStep: Int32Array;
  growTimer: Int32Array;
  /** Ticks of relaxation left before rest lengths are frozen. -1 while still
   *  dividing, 0 once matured. */
  settleLeft: Int32Array;
  /** Steering signal in [-1,1] from the last sense update. */
  turn: Float32Array;
  /** Distance from centroid to the furthest cell, cached at maturity. Used to
   *  size food queries without walking the body first. */
  radius: Float32Array;
  nMuscle: Int32Array;
  nMouth: Int32Array;
  nSensor: Int32Array;
  birthTick: Int32Array;
  eaten: Int32Array;
  /** Earliest tick at which this creature may eat again. */
  nextEat: Int32Array;
  /** Last sensed food target, kept for the approach statistic and the HUD. */
  targetX: Float32Array;
  targetY: Float32Array;
  hasTarget: Uint8Array;
  /** Running mean of px/tick moved toward the sensed target, and of raw speed.
   *  These are *measurements*, never inputs -- there is no fitness function,
   *  and nothing in the simulation reads them except stats and the inspector. */
  approach: Float32Array;
  speed: Float32Array;
  /**
   * The id of the founder this creature descends from: its own id if it is an
   * immigrant, otherwise its parent's clade, unchanged down the whole lineage.
   *
   * Also a *measurement*, and written only at birth. It exists so a human can
   * ask what fraction of the ocean descends from one arrival -- the closest
   * thing to "who is winning" that does not require anyone to define winning.
   * Nothing in the simulation reads it.
   */
  clade: Int32Array;
}

export interface FoodArrays {
  x: Float32Array;
  y: Float32Array;
  alive: Uint8Array;
  /** Free-slot stack. */
  free: Int32Array;
  freeTop: number;
  count: number;
  /** Counting-sort spatial hash, rebuilt in O(n) each tick. */
  cols: number;
  rows: number;
  bucketStart: Int32Array; // nBuckets + 1
  bucketFill: Int32Array; // scratch cursor
  items: Int32Array; // food indices, bucket-major
}

/** Scratch for the contact pass: a spatial index over creature centroids and
 *  the displacement each body has accumulated. All of it is rebuilt from the
 *  pools every pass, so none of it is world state and none of it is saved. */
export interface ContactArrays {
  cols: number;
  rows: number;
  bucketStart: Int32Array; // nBuckets + 1
  bucketFill: Int32Array; // scratch cursor
  items: Int32Array; // creature slots, bucket-major
  /** Accumulated displacement per slot, applied once at the end of the pass. */
  pushX: Float32Array;
  pushY: Float32Array;
}

export interface World {
  cfg: Config;
  tick: number;
  /**
   * The world's event stream: food rain, decomposition, mutation, immigration.
   *
   * It lives on `World` rather than on `Sim` because its counter is simulation
   * state -- a world saved without it replays differently from its very next
   * draw. Development deliberately consumes nothing from here; a genome always
   * builds the same body.
   */
  rng: Rng;

  maxCreatures: number;
  cellCap: number;
  springCap: number;

  cell: CellArrays;
  spring: SpringArrays;
  cr: CreatureArrays;
  food: FoodArrays;
  contact: ContactArrays;

  /** Genome pools, indexed by creature slot. */
  weights: Float32Array;
  scalars: Float32Array;

  /** Dense list of live creature slots; rebuilt only when population changes. */
  active: Int32Array;
  activeCount: number;
  activeDirty: boolean;

  /** Free creature slots, stack. */
  freeSlots: Int32Array;
  freeTop: number;

  nextId: number;
  /** Fractional carry for the food rain rate. */
  rainCarry: number;
  population: number;
  births: number;
  deaths: number;
  maxGen: number;
  immigrants: number;
}

export function createWorld(cfg: Config): World {
  const maxCreatures = cfg.world.maxCreatures;
  const cellCap = maxCreatures * MAX_CELLS;
  const springCap = maxCreatures * SPRING_STRIDE;
  const foodCap = cfg.food.cap;
  const cols = Math.max(1, Math.ceil(cfg.world.width / cfg.food.bucketSize));
  const rows = Math.max(1, Math.ceil(cfg.world.height / cfg.food.bucketSize));

  const cell: CellArrays = {
    x: new Float32Array(cellCap),
    y: new Float32Array(cellCap),
    px: new Float32Array(cellCap),
    py: new Float32Array(cellCap),
    type: new Uint8Array(cellCap),
    chemA: new Float32Array(cellCap),
    chemB: new Float32Array(cellCap),
    chemC: new Float32Array(cellCap),
    age: new Float32Array(cellCap),
    dir: new Float32Array(cellCap),
    distSeed: new Float32Array(cellCap),
    frozen: new Uint8Array(cellCap),
    fails: new Uint8Array(cellCap),
    alive: new Uint8Array(cellCap),
    nbr: new Int32Array(cellCap * MAX_NEIGHBORS),
    deg: new Uint8Array(cellCap),
    corrX: new Float32Array(cellCap * MAX_NEIGHBORS),
    corrY: new Float32Array(cellCap * MAX_NEIGHBORS),
    axisX: new Float32Array(cellCap * MAX_NEIGHBORS),
    axisY: new Float32Array(cellCap * MAX_NEIGHBORS),
  };

  const spring: SpringArrays = {
    a: new Int32Array(springCap),
    b: new Int32Array(springCap),
    rest0: new Float32Array(springCap),
    rest: new Float32Array(springCap),
    distSeed: new Float32Array(springCap),
    muscle: new Uint8Array(springCap),
    surface: new Uint8Array(springCap),
    side: new Int8Array(springCap),
    slotA: new Uint8Array(springCap),
    slotB: new Uint8Array(springCap),
    alive: new Uint8Array(springCap),
  };

  const cr: CreatureArrays = {
    alive: new Uint8Array(maxCreatures),
    id: new Int32Array(maxCreatures),
    gen: new Int32Array(maxCreatures),
    parent: new Int32Array(maxCreatures),
    offspring: new Int32Array(maxCreatures),
    cellCount: new Int32Array(maxCreatures),
    springCount: new Int32Array(maxCreatures),
    seedCell: new Int32Array(maxCreatures),
    energy: new Float32Array(maxCreatures),
    hue: new Float32Array(maxCreatures),
    cx: new Float32Array(maxCreatures),
    cy: new Float32Array(maxCreatures),
    pcx: new Float32Array(maxCreatures),
    pcy: new Float32Array(maxCreatures),
    stage: new Uint8Array(maxCreatures),
    growStep: new Int32Array(maxCreatures),
    growTimer: new Int32Array(maxCreatures),
    settleLeft: new Int32Array(maxCreatures),
    turn: new Float32Array(maxCreatures),
    radius: new Float32Array(maxCreatures),
    nMuscle: new Int32Array(maxCreatures),
    nMouth: new Int32Array(maxCreatures),
    nSensor: new Int32Array(maxCreatures),
    birthTick: new Int32Array(maxCreatures),
    eaten: new Int32Array(maxCreatures),
    nextEat: new Int32Array(maxCreatures),
    targetX: new Float32Array(maxCreatures),
    targetY: new Float32Array(maxCreatures),
    hasTarget: new Uint8Array(maxCreatures),
    approach: new Float32Array(maxCreatures),
    speed: new Float32Array(maxCreatures),
    clade: new Int32Array(maxCreatures),
  };

  const food: FoodArrays = {
    x: new Float32Array(foodCap),
    y: new Float32Array(foodCap),
    alive: new Uint8Array(foodCap),
    free: new Int32Array(foodCap),
    freeTop: foodCap,
    count: 0,
    cols,
    rows,
    bucketStart: new Int32Array(cols * rows + 1),
    bucketFill: new Int32Array(cols * rows),
    items: new Int32Array(foodCap),
  };
  for (let i = 0; i < foodCap; i++) food.free[i] = foodCap - 1 - i;

  const ccols = Math.max(1, Math.ceil(cfg.world.width / cfg.contact.bucketSize));
  const crows = Math.max(1, Math.ceil(cfg.world.height / cfg.contact.bucketSize));
  const contact: ContactArrays = {
    cols: ccols,
    rows: crows,
    bucketStart: new Int32Array(ccols * crows + 1),
    bucketFill: new Int32Array(ccols * crows),
    items: new Int32Array(maxCreatures),
    pushX: new Float32Array(maxCreatures),
    pushY: new Float32Array(maxCreatures),
  };

  const freeSlots = new Int32Array(maxCreatures);
  for (let i = 0; i < maxCreatures; i++) freeSlots[i] = maxCreatures - 1 - i;

  return {
    cfg,
    tick: 0,
    rng: new Rng(cfg.world.seed, 0x5eed, 0),
    maxCreatures,
    cellCap,
    springCap,
    cell,
    spring,
    cr,
    food,
    contact,
    weights: new Float32Array(maxCreatures * N_WEIGHTS),
    scalars: new Float32Array(maxCreatures * N_SCALARS),
    active: new Int32Array(maxCreatures),
    activeCount: 0,
    activeDirty: true,
    freeSlots,
    freeTop: maxCreatures,
    nextId: 1,
    rainCarry: 0,
    population: 0,
    births: 0,
    deaths: 0,
    maxGen: 0,
    immigrants: 0,
  };
}

/** Rebuild the dense active-slot list. Called at most once per tick, and only
 *  when a birth or death has invalidated it. */
export function refreshActive(w: World): void {
  if (!w.activeDirty) return;
  const alive = w.cr.alive;
  const active = w.active;
  let n = 0;
  for (let s = 0; s < w.maxCreatures; s++) if (alive[s]) active[n++] = s;
  w.activeCount = n;
  w.population = n;
  w.activeDirty = false;
}

export const cellBase = (slot: number): number => slot * MAX_CELLS;
export const springBase = (slot: number): number => slot * SPRING_STRIDE;
export const weightBase = (slot: number): number => slot * N_WEIGHTS;
export const scalarBase = (slot: number): number => slot * N_SCALARS;

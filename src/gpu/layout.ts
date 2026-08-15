/**
 * The GPU mirror of the CPU pools.
 *
 * `src/sim/types.ts` lays the world out as struct-of-arrays because that is what
 * a scalar CPU loop wants. The GPU wants something different: one workgroup per
 * creature, with that creature's whole body loaded into workgroup memory once
 * and every physics pass run against it there. For that, array-of-structs is the
 * right shape -- a creature's cells are 22 consecutive records, which is one
 * coalesced block per body rather than twenty scattered streams.
 *
 * So this file is the one place that knows both layouts, and the strides below
 * are duplicated in the WGSL structs in `wgsl/common.ts`. They must agree
 * exactly; `tests/gpu.layout.test.ts` is what holds them to it.
 *
 * Field order within each struct is chosen so the record size is a multiple of
 * 16 bytes. Padding is explicit rather than implied, because WGSL's alignment
 * rules and a hand-written DataView will disagree silently if it is not.
 */

import { MAX_CELLS, MAX_NEIGHBORS, N_SCALARS, N_WEIGHTS, SPRING_STRIDE } from '../config.ts';

/** Threads per workgroup. One workgroup handles one creature.
 *
 *  32 is deliberate: it is exactly one NVIDIA warp and one AMD half-wave, so
 *  the `workgroupBarrier()` between every physics pass costs close to nothing
 *  and no pass ever splits a body across two schedulable units. A body has at
 *  most 22 cells and 88 springs, so 32 threads covers the cells in one sweep and
 *  the springs in three. */
export const WG = 32;

/**
 * Threads per workgroup for the flat kernels -- the ones that run one invocation
 * per food particle or per creature and share nothing.
 *
 * Larger than WG because there is no barrier to pay for and no workgroup memory
 * to divide up; the only thing that matters is occupancy. 64 is two warps, which
 * keeps the tail waste small for a world of a few hundred creatures while still
 * filling a modern SM at a few thousand.
 */
export const FLAT = 64;

/**
 * Cell record: 24 words.
 *
 * The incident-spring table is inlined at `CELL_NBR` rather than living in its
 * own pool the way `CellArrays.nbr` does. Two reasons: a cell then loads in one
 * coalesced 96-byte read instead of two scattered ones, and it frees a binding
 * slot -- this adapter allows 10 storage buffers per stage and the kernels need
 * every one of them.
 */
export const CELL_WORDS = 24;
export const CELL_NBR = 16;
export const CELL_F = {
  x: 0,
  y: 1,
  px: 2,
  py: 3,
  chemA: 4,
  chemB: 5,
  chemC: 6,
  age: 7,
  dir: 8,
  distSeed: 9,
} as const;
export const CELL_U = {
  ty: 10,
  deg: 11,
  frozen: 12,
  fails: 13,
  alive: 14,
  _pad: 15,
} as const;

/** Spring record: 12 words. */
export const SPRING_WORDS = 12;
export const SPRING_U = {
  a: 0,
  b: 1,
  muscle: 5,
  surface: 6,
  slotA: 8,
  slotB: 9,
  alive: 10,
  _pad: 11,
} as const;
export const SPRING_F = {
  rest0: 2,
  rest: 3,
  distSeed: 4,
} as const;
/** Signed: -1, 0 or +1. */
export const SPRING_I = { side: 7 } as const;

/**
 * Creature record: 40 words.
 *
 * Words 0..31 mirror `CreatureArrays` field for field. The rest is GPU-only
 * state that has no CPU counterpart, because the CPU does not need it:
 *
 * `musclePhase` exists because `sin(freq * tick)` is unusable in f32. At tick 1e6
 * and freq 0.3 the argument is 3e5 radians, where an f32 ULP is 0.03 rad -- the
 * phase would be noise within an hour of simulated time, while f64 on the CPU
 * still has 6e-11 there. So the GPU carries the phase itself, wrapped to [0,1)
 * and advanced by `freq/2pi` each tick; rounding then accumulates as a random
 * walk of ~6e-5 of a cycle over a million ticks instead of destroying the signal.
 * The visible difference from the CPU is that phase is no longer a pure function
 * of the clock, so two creatures with equal `freq` are not born in lockstep.
 *
 * `rngCounter` is a per-creature cursor into the RNG stream keyed by the
 * creature's own id, for draws a creature makes repeatedly over its life.
 *
 * `pushX`/`pushY` are the contact pass's accumulator. The CPU keeps it in
 * `ContactArrays` because contact is scratch there; here it has to survive the
 * gap between the dispatch that computes a displacement and the one that applies
 * it, and a creature-sized side buffer would cost a binding slot for two floats.
 *
 * `pendingDeath` is set by the metabolism kernel and consumed by the death
 * kernel one dispatch later. Death frees a slot and reproduction claims one, and
 * a free list cannot be pushed and popped in the same dispatch without a lock --
 * so the two are separated, and this word is what carries the decision across.
 */
export const CREATURE_WORDS = 40;
export const CREATURE_F = {
  cx: 0,
  cy: 1,
  pcx: 2,
  pcy: 3,
  energy: 4,
  hue: 5,
  radius: 6,
  turn: 7,
  targetX: 8,
  targetY: 9,
  approach: 10,
  speed: 11,
  musclePhase: 32,
  pushX: 34,
  pushY: 35,
} as const;
export const CREATURE_U = {
  cellCount: 12,
  springCount: 13,
  stage: 15,
  nMuscle: 19,
  nMouth: 20,
  nSensor: 21,
  hasTarget: 29,
  alive: 30,
  rngCounter: 33,
  pendingDeath: 36,
  _pad0: 37,
  _pad1: 38,
  _pad2: 39,
} as const;
export const CREATURE_I = {
  seedCell: 14,
  growStep: 16,
  growTimer: 17,
  settleLeft: 18,
  id: 22,
  gen: 23,
  parent: 24,
  offspring: 25,
  birthTick: 26,
  eaten: 27,
  nextEat: 28,
  clade: 31,
} as const;

/**
 * Food record: 4 words (x, y, pad, pad).
 *
 * `alive` is *not* here. Two creatures can reach the same particle on the same
 * tick, and the loser has to find out it lost -- which needs an atomic exchange,
 * which needs the flag to live in an `array<atomic<u32>>`. It is a word of the
 * `atomics` buffer instead; see `ATOM` below.
 */
export const FOOD_WORDS = 4;

/**
 * Slots in the globals block, which is the first `GLOBAL_WORDS` of the `atomics`
 * buffer.
 *
 * Everything here is world state that outlives a tick and that some kernel
 * mutates: the clock, the free-list tops, the id counter, the RNG cursor and the
 * running census.
 */
export const GLOBAL = {
  tick: 0,
  /** Stack pointer into `freeSlots`. Deaths push, births pop -- never in the
   *  same dispatch, which is what makes a plain atomic top sufficient. */
  freeTop: 1,
  nextId: 2,
  /** Stack pointer into `foodFree`. Eating pushes; rain and decomposition pop. */
  foodFreeTop: 3,
  foodCount: 4,
  population: 5,
  births: 6,
  deaths: 7,
  immigrants: 8,
  maxGen: 9,
  /** Fractional carry for the food rain rate, as a float bit pattern. */
  rainCarry: 10,
  /** Counter of the world's RNG stream, advanced only by the single-threaded
   *  rain-and-immigration kernel. Everything else derives its stream from data
   *  it already owns (a creature's id, the tick) so that a draw never depends on
   *  the order workgroups happen to run in. */
  rngCounter: 11,
  activeCount: 12,
  /** Set when a kernel needs the CPU to look: currently unused, reserved so a
   *  future kernel can raise a flag without a layout change. */
  flags: 13,
  /** Live creatures counted during *this* tick; copied to `population` by the
   *  next tick's prologue. A census cannot be read in the same dispatch that
   *  writes it, so it is always one tick old, which nothing depends on. */
  popScratch: 14,
  /** Particles dropped from the spatial index because their bucket was full.
   *  A world that ever runs dense enough to hit BUCKET_CAP says so here rather
   *  than quietly losing food. */
  bucketOverflow: 15,
  /**
   * Largest bounding radius among mature bodies, as an f32 bit pattern.
   *
   * The contact scan has to be as wide as the biggest body in the water, which
   * on the CPU is a running maximum taken while the grid is built. Here it is an
   * `atomicMax` over the same u32 the float occupies: IEEE-754 orders
   * non-negative floats identically to their bit patterns as unsigned integers,
   * and a radius is never negative. Zeroed by the prologue, filled while the
   * contact grid is built, read one dispatch later by the contact pass.
   */
  maxRadius: 16,
} as const;
/** 20, not 17: three words spare so a kernel can claim a global without moving
 *  anything, and the block stays a multiple of the 16-byte readback stride. */
export const GLOBAL_WORDS = 20;

/**
 * The `atomics` buffer is four things end to end: the globals block, one alive
 * flag per food particle, one occupancy counter per food bucket, and one per
 * contact bucket.
 *
 * They share a binding because they share a *type*. `atomic<u32>` cannot be
 * mixed with anything else in one storage array, and this adapter allows ten
 * storage buffers per stage -- so four separate atomic pools would spend four of
 * the ten on what is arithmetically one pool with three offsets.
 */
export function atomicRegions(
  foodCap: number,
  foodBuckets: number,
  contactBuckets: number,
): { foodAlive: number; foodBucket: number; contactBucket: number; words: number } {
  const foodAlive = GLOBAL_WORDS;
  const foodBucket = foodAlive + foodCap;
  const contactBucket = foodBucket + foodBuckets;
  return {
    foodAlive,
    foodBucket,
    contactBucket,
    words: contactBucket + contactBuckets,
  };
}

/**
 * Fixed-capacity food buckets.
 *
 * The CPU builds its food index as a counting sort, which needs a prefix sum --
 * on a GPU that is either a multi-dispatch scan or a single-workgroup serial
 * pass, and both cost more than the query they accelerate. A fixed slot count
 * per bucket replaces the whole thing with one atomic increment per particle.
 *
 * 32 is far above what the tuned density asks for: `food.areaPerParticle` is
 * 1333 and the default bucket is 40px square, so the mean occupancy is 1.2 and a
 * bucket would have to be 26x the mean to overflow. Overflow drops the particle
 * from the index for that tick rather than corrupting anything -- it stays
 * edible next tick -- and `gpuStats().bucketOverflow` counts it, so a world that
 * ever runs dense enough to hit this says so instead of quietly losing food.
 */
export const BUCKET_CAP = 32;

/**
 * Slots per contact bucket.
 *
 * Same trade as `BUCKET_CAP` and a much smaller number, because the contact grid
 * indexes whole creatures rather than particles: a 96px bucket in a world sized
 * for its population holds well under one body on average. 16 is ~20x the mean.
 * Overflow means a body is not considered for contact that tick, which shows up
 * as one frame of overlap, and is counted in `GLOBAL.bucketOverflow` with the
 * food case.
 */
export const CONTACT_CAP = 16;

/** Item-list offsets. Food buckets first, then contact buckets. */
export function itemRegions(
  foodBuckets: number,
  contactBuckets: number,
): { food: number; contact: number; words: number } {
  const contact = foodBuckets * BUCKET_CAP;
  return { food: 0, contact, words: contact + contactBuckets * CONTACT_CAP };
}

/**
 * Founder genomes kept resident for immigration.
 *
 * The CPU auditions immigrants by growing candidate genomes in a private tank
 * until one has four cells, a mouth and a muscle -- a bootstrap, not a fitness
 * function, and one that costs a full development per candidate. Doing that on
 * the GPU would mean nesting a simulation inside a kernel.
 *
 * So the audition happens once, on the host, at upload: `FOUNDER_BANK` genomes
 * are grown, filtered and appended to the genome pool. An immigrant is a
 * *mutated* copy of one of them, which is why reuse does not mean a run keeps
 * re-seeding the same animal. The deviation is that founders come from a fixed
 * pool of 64 rather than an unbounded stream of fresh draws; the mutation is what
 * keeps that from being a founder effect, and immigration only fires below the
 * population floor in the first place.
 */
export const FOUNDER_BANK = 64;

export const cellWordBase = (slot: number): number => slot * MAX_CELLS * CELL_WORDS;
export const springWordBase = (slot: number): number => slot * SPRING_STRIDE * SPRING_WORDS;
export const creatureWordBase = (slot: number): number => slot * CREATURE_WORDS;

/** Byte sizes of every pool, given a world's caps. */
export interface PoolSizes {
  maxCreatures: number;
  cellCap: number;
  springCap: number;
  foodCap: number;
  buckets: number;
  cells: number;
  springs: number;
  creatures: number;
  nbr: number;
  food: number;
  items: number;
  genome: number;
  atomics: number;
  lists: number;
  total: number;
}

export function poolSizes(
  maxCreatures: number,
  foodCap: number,
  buckets: number,
  contactBuckets: number,
): PoolSizes {
  const cellCap = maxCreatures * MAX_CELLS;
  const springCap = maxCreatures * SPRING_STRIDE;
  const cells = cellCap * CELL_WORDS * 4;
  const springs = springCap * SPRING_WORDS * 4;
  const creatures = maxCreatures * CREATURE_WORDS * 4;
  // Inlined into the cell record; reported separately only so the memory
  // breakdown stays comparable with the CPU pools.
  const nbr = cellCap * MAX_NEIGHBORS * 4;
  const food = foodCap * FOOD_WORDS * 4;
  const items = itemRegions(buckets, contactBuckets).words * 4;
  const genome = (maxCreatures + FOUNDER_BANK) * (N_WEIGHTS + N_SCALARS) * 4;
  const atomics = atomicRegions(foodCap, buckets, contactBuckets).words * 4;
  // freeSlots, foodFree, active
  const lists = (maxCreatures + foodCap + maxCreatures) * 4;
  return {
    maxCreatures,
    cellCap,
    springCap,
    foodCap,
    buckets,
    cells,
    springs,
    creatures,
    nbr,
    food,
    items,
    genome,
    atomics,
    lists,
    total: cells + springs + creatures + food + items + genome + atomics + lists,
  };
}

/**
 * Word offsets into the genome pool.
 *
 * Layout is: every creature's weights, then the founder bank's, then every
 * creature's scalars, then the bank's. Founders are addressed as slots
 * `maxCreatures .. maxCreatures + FOUNDER_BANK`, so one pair of functions
 * addresses both and mutation does not care which it is copying from -- which is
 * why the scalar base is offset by the bank as well as the population. The WGSL
 * `weightBase`/`scalarBase` in wgsl/common.ts must agree with these.
 */
export const weightWordBase = (slot: number): number => slot * N_WEIGHTS;
export const scalarWordBase = (maxCreatures: number, slot: number): number =>
  (maxCreatures + FOUNDER_BANK) * N_WEIGHTS + slot * N_SCALARS;

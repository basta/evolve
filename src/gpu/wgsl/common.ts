/**
 * The WGSL prelude: record layouts, bindings, and the handful of helpers every
 * kernel needs.
 *
 * The structs here are the other half of `src/gpu/layout.ts`. They are written
 * out longhand rather than generated, because a generated struct is unreadable
 * and this is the file someone debugging a kernel will stare at. What keeps them
 * honest is `tests/gpu.layout.test.ts`, which parses these declarations and
 * checks every field lands on the word index `layout.ts` claims -- so the
 * duplication is load-bearing but not unchecked.
 *
 * Numeric constants are interpolated from `config.ts` for the same reason:
 * MAX_CELLS is a pool stride, and a kernel that disagreed with the host about it
 * would read another creature's body.
 *
 * Two ports deviate from their CPU originals on purpose:
 *
 * - `rand01` takes the top 24 bits of the hash instead of dividing by 2^32. The
 *   CPU divides in f64, which is exact; f32 cannot represent 2^32-1, so the naive
 *   port would occasionally return exactly 1.0 and `gauss` would take log(0).
 *   24 bits is every bit an f32 has.
 * - `sin` is the hardware instruction, not the 4096-entry LUT. The LUT exists
 *   because Math.sin is the hottest transcendental in the CPU tick; a GPU has
 *   sin in silicon, so the table would be a memory access replacing an ALU op.
 */

import {
  MAX_CELLS,
  MAX_NEIGHBORS,
  N_HID,
  N_IN,
  N_OUT,
  N_SCALARS,
  N_WEIGHTS,
  SPRING_STRIDE,
} from '../../config.ts';
import { BUCKET_CAP, CONTACT_CAP, FLAT, GLOBAL, WG } from '../layout.ts';
import { cfgStructWgsl } from '../uniforms.ts';

export const STRUCT_CELL = `
struct Cell {
  x: f32,
  y: f32,
  px: f32,
  py: f32,
  chemA: f32,
  chemB: f32,
  chemC: f32,
  age: f32,
  dir: f32,
  distSeed: f32,
  ty: u32,
  deg: u32,
  frozen: u32,
  fails: u32,
  alive: u32,
  _pad: u32,
  nbr: array<u32, ${MAX_NEIGHBORS}>,
}
`;

export const STRUCT_SPRING = `
struct Spring {
  a: u32,
  b: u32,
  rest0: f32,
  rest: f32,
  distSeed: f32,
  muscle: u32,
  surface: u32,
  side: i32,
  slotA: u32,
  slotB: u32,
  alive: u32,
  _pad: u32,
}
`;

export const STRUCT_CREATURE = `
struct Creature {
  cx: f32,
  cy: f32,
  pcx: f32,
  pcy: f32,
  energy: f32,
  hue: f32,
  radius: f32,
  turn: f32,
  targetX: f32,
  targetY: f32,
  approach: f32,
  speed: f32,
  cellCount: u32,
  springCount: u32,
  seedCell: i32,
  stage: u32,
  growStep: i32,
  growTimer: i32,
  settleLeft: i32,
  nMuscle: u32,
  nMouth: u32,
  nSensor: u32,
  id: i32,
  gen: i32,
  parent: i32,
  offspring: i32,
  birthTick: i32,
  eaten: i32,
  nextEat: i32,
  hasTarget: u32,
  alive: u32,
  clade: i32,
  musclePhase: f32,
  rngCounter: u32,
  pushX: f32,
  pushY: f32,
  pendingDeath: u32,
  _pad0: u32,
  _pad1: u32,
  _pad2: u32,
}
`;

export const STRUCT_FOOD = `
struct Food {
  x: f32,
  y: f32,
  _pad0: u32,
  _pad1: u32,
}
`;

/**
 * Bindings: eight storage buffers and one uniform, against an adapter limit of
 * ten storage buffers per stage. Two things are packed together to stay there,
 * and both packings are the reason, not a tidiness preference:
 *
 * - the incident-spring table lives inside the cell record rather than in a pool
 *   of its own, which also makes a cell one coalesced 96-byte read; and
 * - `atomics` is the globals block, the food alive-flags, the food bucket
 *   counters and the contact bucket counters end to end, because `atomic<u32>`
 *   cannot share an array with anything that is not one, and four pools of it
 *   would have spent four bindings on what is one pool with three offsets.
 */
const BINDINGS = `
@group(0) @binding(0) var<uniform> cfg: Cfg;
@group(0) @binding(1) var<storage, read_write> cells: array<Cell>;
@group(0) @binding(2) var<storage, read_write> springs: array<Spring>;
@group(0) @binding(3) var<storage, read_write> creatures: array<Creature>;
@group(0) @binding(4) var<storage, read_write> food: array<Food>;
@group(0) @binding(5) var<storage, read_write> items: array<u32>;
@group(0) @binding(6) var<storage, read_write> genome: array<f32>;
@group(0) @binding(7) var<storage, read_write> atomics: array<atomic<u32>>;
@group(0) @binding(8) var<storage, read_write> lists: array<i32>;
`;

const CONSTANTS = `
const MAX_CELLS: u32 = ${MAX_CELLS}u;
const MAX_NEIGHBORS: u32 = ${MAX_NEIGHBORS}u;
const SPRING_STRIDE: u32 = ${SPRING_STRIDE}u;
const N_IN: u32 = ${N_IN}u;
const N_HID: u32 = ${N_HID}u;
const N_OUT: u32 = ${N_OUT}u;
const N_WEIGHTS: u32 = ${N_WEIGHTS}u;
const N_SCALARS: u32 = ${N_SCALARS}u;
const WG: u32 = ${WG}u;
const BUCKET_CAP: u32 = ${BUCKET_CAP}u;
const CONTACT_CAP: u32 = ${CONTACT_CAP}u;
const SLOT_CAP: u32 = ${MAX_CELLS * MAX_NEIGHBORS}u;
/// Threads per workgroup for the flat one-thread-per-item kernels. Unrelated to
/// WG, which is a body's worth of threads for the workgroup-resident physics.
const FLAT: u32 = ${FLAT}u;

const CT_STRUCTURE: u32 = 0u;
const CT_MUSCLE: u32 = 1u;
const CT_MOUTH: u32 = 2u;
const CT_SENSOR: u32 = 3u;
const STAGE_GROWING: u32 = 0u;
const STAGE_MATURE: u32 = 1u;

// GRN output slots, mirroring OUT in src/sim/genome.ts.
const O_DIVIDE: u32 = 0u;
const O_DIR_X: u32 = 1u;
const O_DIR_Y: u32 = 2u;
const O_TYPE_STRUCTURE: u32 = 3u;
const O_TYPE_MUSCLE: u32 = 4u;
const O_TYPE_MOUTH: u32 = 5u;
const O_TYPE_SENSOR: u32 = 6u;
const O_CHEM_A: u32 = 7u;
const O_CHEM_B: u32 = 8u;
const O_CHEM_C: u32 = 9u;

// Scalar gene slots, mirroring G in src/sim/types.ts.
const G_FREQ: u32 = 0u;
const G_AMP: u32 = 1u;
const G_PHASE: u32 = 2u;
const G_STEER: u32 = 3u;
const G_REP: u32 = 4u;
const G_MAXSTEPS: u32 = 5u;
const G_HUE: u32 = 6u;

// Slots in the globals buffer, mirroring GLOBAL in src/gpu/layout.ts.
const GL_TICK: u32 = ${GLOBAL.tick}u;
const GL_FREE_TOP: u32 = ${GLOBAL.freeTop}u;
const GL_NEXT_ID: u32 = ${GLOBAL.nextId}u;
const GL_FOOD_FREE_TOP: u32 = ${GLOBAL.foodFreeTop}u;
const GL_FOOD_COUNT: u32 = ${GLOBAL.foodCount}u;
const GL_POPULATION: u32 = ${GLOBAL.population}u;
const GL_BIRTHS: u32 = ${GLOBAL.births}u;
const GL_DEATHS: u32 = ${GLOBAL.deaths}u;
const GL_IMMIGRANTS: u32 = ${GLOBAL.immigrants}u;
const GL_MAX_GEN: u32 = ${GLOBAL.maxGen}u;
const GL_RAIN_CARRY: u32 = ${GLOBAL.rainCarry}u;
const GL_RNG_COUNTER: u32 = ${GLOBAL.rngCounter}u;
const GL_ACTIVE_COUNT: u32 = ${GLOBAL.activeCount}u;
const GL_FLAGS: u32 = ${GLOBAL.flags}u;
const GL_POP_SCRATCH: u32 = ${GLOBAL.popScratch}u;
const GL_OVERFLOW: u32 = ${GLOBAL.bucketOverflow}u;
const GL_MAX_RADIUS: u32 = ${GLOBAL.maxRadius}u;

const TAU: f32 = 6.2831853071795864;

// Offsets into the genome buffer: every creature's weights, then the founder
// bank's, then every creature's scalars, then the bank's. Founders are indexed
// as slots cfg.maxCreatures .. cfg.maxCreatures + cfg.founderBank, so one
// function addresses both and mutation does not care which it is copying from.
fn weightBase(slot: u32) -> u32 { return slot * N_WEIGHTS; }
fn scalarBase(slot: u32) -> u32 {
  return (cfg.maxCreatures + cfg.founderBank) * N_WEIGHTS + slot * N_SCALARS;
}

// Offsets into the lists buffer: freeSlots, then foodFree, then active.
fn listFreeBase() -> u32 { return 0u; }
fn listFoodFreeBase() -> u32 { return cfg.maxCreatures; }
fn listActiveBase() -> u32 { return cfg.maxCreatures + cfg.foodCap; }
`;

/**
 * Free lists and the two spatial indexes.
 *
 * The free lists are stacks with an atomic top. Pushing is a bare `atomicAdd`;
 * popping is a compare-exchange loop, because a naive `atomicSub` that has to be
 * undone when the stack turns out to be empty leaves the top transiently wrong
 * for every other thread reading it. The loop cannot livelock: each iteration
 * either succeeds or observes a smaller top, and the stack is finite.
 *
 * A stack is only safe against itself here because no dispatch both pushes and
 * pops the same list -- deaths push creature slots and births pop them, one
 * dispatch apart, and the same for food between eating and rain. That ordering
 * is the invariant; these functions do not enforce it.
 *
 * The indexes are fixed-capacity buckets rather than the CPU's counting sort. A
 * counting sort needs a prefix sum, which on a GPU is either a multi-dispatch
 * scan or a single-workgroup serial pass, and both cost more than the query they
 * accelerate. This is one atomic increment per item instead. See BUCKET_CAP.
 */
const POOLS = `
fn pushList(base: u32, topSlot: u32, v: i32) {
  let at = atomicAdd(&atomics[topSlot], 1u);
  lists[base + at] = v;
}

fn popList(base: u32, topSlot: u32) -> i32 {
  loop {
    let top = atomicLoad(&atomics[topSlot]);
    if (top == 0u) { return -1; }
    let r = atomicCompareExchangeWeak(&atomics[topSlot], top, top - 1u);
    if (r.exchanged) { return lists[base + top - 1u]; }
  }
}

fn foodAlive(i: u32) -> bool { return atomicLoad(&atomics[cfg.atomFoodAlive + i]) != 0u; }

/// Claim a particle. Exactly one caller can win, however many reach for it in the
/// same dispatch; the losers see false and keep looking.
fn claimFood(i: u32) -> bool {
  return atomicExchange(&atomics[cfg.atomFoodAlive + i], 0u) != 0u;
}

fn foodBucketOf(x: f32, y: f32) -> u32 {
  let bx = wrapIndex(i32(floor(x / cfg.foodBucket)), cfg.foodCols);
  let by = wrapIndex(i32(floor(y / cfg.foodBucket)), cfg.foodRows);
  return by * cfg.foodCols + bx;
}

fn contactBucketOf(x: f32, y: f32) -> u32 {
  let bx = wrapIndex(i32(floor(x / cfg.contactBucket)), cfg.contactCols);
  let by = wrapIndex(i32(floor(y / cfg.contactBucket)), cfg.contactRows);
  return by * cfg.contactCols + bx;
}

fn wrapIndex(v: i32, n: u32) -> u32 {
  let m = v % i32(n);
  if (m < 0) { return u32(m + i32(n)); }
  return u32(m);
}

/// Items actually stored in a bucket: the counter can run past the capacity, and
/// everything above it was dropped rather than written.
fn bucketFill(countSlot: u32, cap: u32) -> u32 {
  return min(atomicLoad(&atomics[countSlot]), cap);
}
`;

/**
 * The clock.
 *
 * `tick` lives in the atomics block because the prologue advances it, so reading
 * it is an `atomicLoad` rather than a field access -- which also means it is
 * *non-uniform* to WGSL's analysis. Nothing here may be used to decide whether a
 * barrier executes; only the flat kernels, which have no barriers, branch on it.
 */
const CLOCK = `
fn simTick() -> u32 { return atomicLoad(&atomics[GL_TICK]); }

/// Does the contact pass run this tick? Mirrors the two early returns at the top
/// of contactPass in src/sim/contact.ts.
fn contactTick() -> bool {
  if (cfg.contactStrength <= 0.0) { return false; }
  return simTick() % max(cfg.contactInterval, 1u) == 0u;
}
`;

/**
 * The counter-based RNG, ported from src/core/rng.ts.
 *
 * Every draw is still a pure hash of (seed, stream, counter), which is the whole
 * reason it survives the move: a thousand workgroups drawing at once get the same
 * numbers they would have got one at a time, in any order.
 */
const RNG = `
fn hashU32(x0: u32) -> u32 {
  var x = x0;
  x = (x ^ (x >> 16u)) * 0x21f0aaadu;
  x = (x ^ (x >> 15u)) * 0x735a2d97u;
  return x ^ (x >> 15u);
}

fn rand01(stream: u32, counter: u32) -> f32 {
  let h = hashU32(cfg.seed ^ (stream * 0x9e3779b1u) ^ (counter * 0x85ebca6bu));
  // Top 24 bits: exactly an f32 mantissa, so this is uniform on [0,1) and can
  // never round up to 1.0 the way h / 2^32 would.
  return f32(h >> 8u) * (1.0 / 16777216.0);
}

fn randRange(stream: u32, counter: u32, lo: f32, hi: f32) -> f32 {
  return lo + (hi - lo) * rand01(stream, counter);
}

// Box-Muller, consuming two draws exactly as Rng.gauss does, so a caller that
// budgets counters per genome lands on the same offsets the CPU would.
fn gauss(stream: u32, counter: u32) -> f32 {
  let u = 1.0 - rand01(stream, counter);
  let v = rand01(stream, counter + 1u);
  return sqrt(-2.0 * log(u)) * cos(TAU * v);
}
`;

const TOROID = `
fn wrapDelta(d: f32, size: f32) -> f32 {
  let half = size * 0.5;
  if (d > half) { return d - size; }
  if (d < -half) { return d + size; }
  return d;
}

fn wrapCoord(v: f32, size: f32) -> f32 {
  if (v >= size || v < 0.0) { return v - size * floor(v / size); }
  return v;
}
`;

/**
 * The gene regulatory network, ported from src/sim/genome.ts.
 *
 * Same 238 numbers, same 8 -> 12 tanh -> 10 shape, raw outputs.
 *
 * It is emitted as straight-line code rather than the CPU's two nested loops,
 * for a reason worth recording. A WGSL `array<f32, N>` in the function address
 * space is only kept in registers if every index into it is a constant; one
 * dynamic index and the whole array spills to scratch memory, which on this
 * hardware is global memory wearing a hat. The looped form indexes `inp` and
 * `hidden` by the loop variable, so all 216 multiply-accumulates became
 * dependent memory round trips, each a serial link in one accumulator chain.
 * Unrolled, the arrays scalarise into registers and the 238 weight reads have
 * constant offsets from one base, so they issue independently and their latency
 * overlaps. The callers already index `outp` only by the O_* constants, which is
 * what lets that array scalarise too -- keep it that way.
 *
 * Be honest about the size of it: measured at 600 creatures this took the
 * development dispatch from 190us to 181us. It is the right shape and it removed
 * a real spill, but it was not what made development cheap -- see the note on
 * `growTick` in develop.ts, which is where the 190us actually went.
 */
const GRN = `
${grnForwardWgsl()}
fn squash01(v: f32) -> f32 { return 0.5 * (tanh(v) + 1.0); }
`;

/** Emit `grnForward` fully unrolled. See the note on GRN for why. */
function grnForwardWgsl(): string {
  const B1 = N_HID * N_IN;
  const W2 = B1 + N_HID;
  const B2 = W2 + N_OUT * N_HID;
  const w = (i: number): string => `genome[base + ${i}u]`;
  const out: string[] = [
    `fn grnForward(slot: u32, inp: ptr<function, array<f32, ${N_IN}>>, outp: ptr<function, array<f32, ${N_OUT}>>) {`,
    `  let base = weightBase(slot);`,
  ];
  for (let i = 0; i < N_IN; i++) out.push(`  let x${i} = (*inp)[${i}];`);
  for (let j = 0; j < N_HID; j++) {
    const terms = Array.from({ length: N_IN }, (_, i) => `${w(j * N_IN + i)} * x${i}`);
    out.push(`  let h${j} = tanh(${w(B1 + j)} + ${terms.join(' + ')});`);
  }
  for (let k = 0; k < N_OUT; k++) {
    const terms = Array.from({ length: N_HID }, (_, j) => `${w(W2 + k * N_HID + j)} * h${j}`);
    out.push(`  (*outp)[${k}] = ${w(B2 + k)} + ${terms.join(' + ')};`);
  }
  out.push('}');
  return out.join('\n');
}

/** The whole prelude, in the order a WGSL module needs it. */
export function commonWgsl(): string {
  return [
    cfgStructWgsl(),
    STRUCT_CELL,
    STRUCT_SPRING,
    STRUCT_CREATURE,
    STRUCT_FOOD,
    BINDINGS,
    CONSTANTS,
    RNG,
    TOROID,
    POOLS,
    CLOCK,
    GRN,
  ].join('\n');
}

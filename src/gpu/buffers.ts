/**
 * Allocation and marshalling: CPU struct-of-arrays <-> GPU array-of-structs.
 *
 * Every field the CPU keeps in its own typed array is packed here into the
 * interleaved records `layout.ts` describes. It is the only place that does, and
 * it is deliberately mechanical -- there is no cleverness to hide a bug in, and
 * a round trip through `uploadWorld` then `downloadWorld` is a bit-exact identity
 * for everything except the GPU-only fields, which `tests/gpu.roundtrip.test.ts`
 * checks.
 *
 * Marshalling cost is real (a 90-creature world is ~1MB of packing) but it
 * happens when a world is handed to the GPU and when a human asks to look at it,
 * not per tick. That is the whole point of the design: see the note on Dawn's
 * 100ms poll in `device.ts`.
 */

import type { Config } from '../config.ts';
import {
  MAX_CELLS,
  MAX_NEIGHBORS,
  N_SCALARS,
  N_WEIGHTS,
  SPRING_STRIDE,
} from '../config.ts';
import { G, refreshActive } from '../sim/types.ts';
import type { World } from '../sim/types.ts';
import { buildFounderBank } from './founders.ts';
import {
  CELL_F,
  CELL_NBR,
  CELL_U,
  CELL_WORDS,
  CREATURE_F,
  CREATURE_I,
  CREATURE_U,
  CREATURE_WORDS,
  FOOD_WORDS,
  FOUNDER_BANK,
  GLOBAL,
  GLOBAL_WORDS,
  SPRING_F,
  SPRING_I,
  SPRING_U,
  SPRING_WORDS,
  atomicRegions,
  itemRegions,
} from './layout.ts';
import { CFG_WORDS, packCfg } from './uniforms.ts';

const TAU = Math.PI * 2;

/** A host-side mirror of one GPU pool, with the three views the packer needs. */
interface Pool {
  buffer: GPUBuffer;
  bytes: ArrayBuffer;
  words: number;
  f: Float32Array;
  u: Uint32Array;
  i: Int32Array;
}

export interface GpuWorld {
  device: GPUDevice;
  cfg: Config;
  maxCreatures: number;
  cellCap: number;
  springCap: number;
  foodCap: number;
  /** Food-hash buckets. */
  buckets: number;
  contactBuckets: number;

  cfgBuf: GPUBuffer;
  cells: Pool;
  springs: Pool;
  creatures: Pool;
  food: Pool;
  items: Pool;
  genome: Pool;
  /** Globals block, food alive-flags, food bucket counters, contact bucket
   *  counters -- one buffer because `atomic<u32>` cannot share an array with
   *  anything that is not one. See atomicRegions. */
  atomics: Pool;
  lists: Pool;

  bindGroupLayout: GPUBindGroupLayout;
  bindGroup: GPUBindGroup;

  destroy(): void;
}

const STORAGE =
  0x0080 /* STORAGE */ | 0x0008 /* COPY_DST */ | 0x0004; /* COPY_SRC */
const UNIFORM = 0x0040 /* UNIFORM */ | 0x0008; /* COPY_DST */
const READBACK = 0x0001 /* MAP_READ */ | 0x0008; /* COPY_DST */

function pool(device: GPUDevice, label: string, words: number): Pool {
  const bytes = new ArrayBuffer(words * 4);
  return {
    buffer: device.createBuffer({ label, size: words * 4, usage: STORAGE }),
    bytes,
    words,
    f: new Float32Array(bytes),
    u: new Uint32Array(bytes),
    i: new Int32Array(bytes),
  };
}

/**
 * Allocate every pool for a world of this shape.
 *
 * `foodCap` is passed rather than read from `cfg.food.cap` because a headless
 * run derives it from world area (`foodCapForWorld`) and the buffer has to match
 * whatever the CPU world was actually built with.
 */
export function createGpuWorld(device: GPUDevice, cfg: Config, foodCap: number): GpuWorld {
  const maxCreatures = cfg.world.maxCreatures;
  const cellCap = maxCreatures * MAX_CELLS;
  const springCap = maxCreatures * SPRING_STRIDE;
  const cols = Math.max(1, Math.ceil(cfg.world.width / cfg.food.bucketSize));
  const rows = Math.max(1, Math.ceil(cfg.world.height / cfg.food.bucketSize));
  const buckets = cols * rows;
  const ccols = Math.max(1, Math.ceil(cfg.world.width / cfg.contact.bucketSize));
  const crows = Math.max(1, Math.ceil(cfg.world.height / cfg.contact.bucketSize));
  const contactBuckets = ccols * crows;

  const cfgBuf = device.createBuffer({ label: 'cfg', size: CFG_WORDS * 4, usage: UNIFORM });
  device.queue.writeBuffer(cfgBuf, 0, packCfg(cfg, foodCap));

  const cells = pool(device, 'cells', cellCap * CELL_WORDS);
  const springs = pool(device, 'springs', springCap * SPRING_WORDS);
  const creatures = pool(device, 'creatures', maxCreatures * CREATURE_WORDS);
  const food = pool(device, 'food', foodCap * FOOD_WORDS);
  const items = pool(device, 'items', itemRegions(buckets, contactBuckets).words);
  const genome = pool(
    device,
    'genome',
    (maxCreatures + FOUNDER_BANK) * (N_WEIGHTS + N_SCALARS),
  );
  const atomics = pool(
    device,
    'atomics',
    atomicRegions(foodCap, buckets, contactBuckets).words,
  );
  const lists = pool(device, 'lists', maxCreatures * 2 + foodCap);

  const storage: GPUBufferBindingLayout = { type: 'storage' };
  const bindGroupLayout = device.createBindGroupLayout({
    label: 'world',
    entries: [
      { binding: 0, visibility: 4 /* COMPUTE */, buffer: { type: 'uniform' } },
      ...[1, 2, 3, 4, 5, 6, 7, 8].map((binding) => ({
        binding,
        visibility: 4,
        buffer: storage,
      })),
    ],
  });

  const resources = [
    cfgBuf,
    cells.buffer,
    springs.buffer,
    creatures.buffer,
    food.buffer,
    items.buffer,
    genome.buffer,
    atomics.buffer,
    lists.buffer,
  ];
  const bindGroup = device.createBindGroup({
    label: 'world',
    layout: bindGroupLayout,
    entries: resources.map((buffer, binding) => ({ binding, resource: { buffer } })),
  });

  return {
    device,
    cfg,
    maxCreatures,
    cellCap,
    springCap,
    foodCap,
    buckets,
    contactBuckets,
    cfgBuf,
    cells,
    springs,
    creatures,
    food,
    items,
    genome,
    atomics,
    lists,
    bindGroupLayout,
    bindGroup,
    destroy() {
      for (const b of resources) b.destroy();
    },
  };
}

/** Re-send the uniform block after a slider moves. Cheap; no reallocation. */
export function writeCfg(gw: GpuWorld, cfg: Config): void {
  gw.device.queue.writeBuffer(gw.cfgBuf, 0, packCfg(cfg, gw.foodCap));
}

/** Pack a CPU world into the host mirrors and send all of it to the device. */
export function uploadWorld(gw: GpuWorld, w: World): void {
  packCells(gw, w);
  packSprings(gw, w);
  packCreatures(gw, w);
  packFood(gw, w);
  packGenome(gw, w);
  packAtomics(gw, w);
  packLists(gw, w);
  gw.items.u.fill(0);

  const q = gw.device.queue;
  q.writeBuffer(gw.cells.buffer, 0, gw.cells.bytes);
  q.writeBuffer(gw.springs.buffer, 0, gw.springs.bytes);
  q.writeBuffer(gw.creatures.buffer, 0, gw.creatures.bytes);
  q.writeBuffer(gw.food.buffer, 0, gw.food.bytes);
  q.writeBuffer(gw.items.buffer, 0, gw.items.bytes);
  q.writeBuffer(gw.genome.buffer, 0, gw.genome.bytes);
  q.writeBuffer(gw.atomics.buffer, 0, gw.atomics.bytes);
  q.writeBuffer(gw.lists.buffer, 0, gw.lists.bytes);
}

function packCells(gw: GpuWorld, w: World): void {
  const { f, u } = gw.cells;
  const c = w.cell;
  for (let i = 0; i < gw.cellCap; i++) {
    const o = i * CELL_WORDS;
    f[o + CELL_F.x] = c.x[i];
    f[o + CELL_F.y] = c.y[i];
    f[o + CELL_F.px] = c.px[i];
    f[o + CELL_F.py] = c.py[i];
    f[o + CELL_F.chemA] = c.chemA[i];
    f[o + CELL_F.chemB] = c.chemB[i];
    f[o + CELL_F.chemC] = c.chemC[i];
    f[o + CELL_F.age] = c.age[i];
    f[o + CELL_F.dir] = c.dir[i];
    f[o + CELL_F.distSeed] = c.distSeed[i];
    u[o + CELL_U.ty] = c.type[i];
    u[o + CELL_U.deg] = c.deg[i];
    u[o + CELL_U.frozen] = c.frozen[i];
    u[o + CELL_U.fails] = c.fails[i];
    u[o + CELL_U.alive] = c.alive[i];
    const nb = i * MAX_NEIGHBORS;
    for (let k = 0; k < MAX_NEIGHBORS; k++) u[o + CELL_NBR + k] = c.nbr[nb + k];
  }
}

function packSprings(gw: GpuWorld, w: World): void {
  const { f, u, i: si } = gw.springs;
  const sp = w.spring;
  for (let k = 0; k < gw.springCap; k++) {
    const o = k * SPRING_WORDS;
    u[o + SPRING_U.a] = sp.a[k];
    u[o + SPRING_U.b] = sp.b[k];
    f[o + SPRING_F.rest0] = sp.rest0[k];
    f[o + SPRING_F.rest] = sp.rest[k];
    f[o + SPRING_F.distSeed] = sp.distSeed[k];
    u[o + SPRING_U.muscle] = sp.muscle[k];
    u[o + SPRING_U.surface] = sp.surface[k];
    si[o + SPRING_I.side] = sp.side[k];
    u[o + SPRING_U.slotA] = sp.slotA[k];
    u[o + SPRING_U.slotB] = sp.slotB[k];
    u[o + SPRING_U.alive] = sp.alive[k];
  }
}

function packCreatures(gw: GpuWorld, w: World): void {
  const { f, u, i: si } = gw.creatures;
  const cr = w.cr;
  for (let s = 0; s < gw.maxCreatures; s++) {
    const o = s * CREATURE_WORDS;
    f[o + CREATURE_F.cx] = cr.cx[s];
    f[o + CREATURE_F.cy] = cr.cy[s];
    f[o + CREATURE_F.pcx] = cr.pcx[s];
    f[o + CREATURE_F.pcy] = cr.pcy[s];
    f[o + CREATURE_F.energy] = cr.energy[s];
    f[o + CREATURE_F.hue] = cr.hue[s];
    f[o + CREATURE_F.radius] = cr.radius[s];
    f[o + CREATURE_F.turn] = cr.turn[s];
    f[o + CREATURE_F.targetX] = cr.targetX[s];
    f[o + CREATURE_F.targetY] = cr.targetY[s];
    f[o + CREATURE_F.approach] = cr.approach[s];
    f[o + CREATURE_F.speed] = cr.speed[s];
    u[o + CREATURE_U.cellCount] = cr.cellCount[s];
    u[o + CREATURE_U.springCount] = cr.springCount[s];
    si[o + CREATURE_I.seedCell] = cr.seedCell[s];
    u[o + CREATURE_U.stage] = cr.stage[s];
    si[o + CREATURE_I.growStep] = cr.growStep[s];
    si[o + CREATURE_I.growTimer] = cr.growTimer[s];
    si[o + CREATURE_I.settleLeft] = cr.settleLeft[s];
    u[o + CREATURE_U.nMuscle] = cr.nMuscle[s];
    u[o + CREATURE_U.nMouth] = cr.nMouth[s];
    u[o + CREATURE_U.nSensor] = cr.nSensor[s];
    si[o + CREATURE_I.id] = cr.id[s];
    si[o + CREATURE_I.gen] = cr.gen[s];
    si[o + CREATURE_I.parent] = cr.parent[s];
    si[o + CREATURE_I.offspring] = cr.offspring[s];
    si[o + CREATURE_I.birthTick] = cr.birthTick[s];
    si[o + CREATURE_I.eaten] = cr.eaten[s];
    si[o + CREATURE_I.nextEat] = cr.nextEat[s];
    u[o + CREATURE_U.hasTarget] = cr.hasTarget[s];
    u[o + CREATURE_U.alive] = cr.alive[s];
    si[o + CREATURE_I.clade] = cr.clade[s];
    // Seed the muscle phase from the clock the CPU would have used, so a world
    // handed over mid-run does not jump. From here the GPU carries it forward
    // itself -- see layout.ts.
    const freq = w.scalars[s * N_SCALARS + G.freq];
    const cycles = (freq * w.tick) / TAU;
    f[o + CREATURE_F.musclePhase] = cycles - Math.floor(cycles);
    u[o + CREATURE_U.rngCounter] = 0;
    f[o + CREATURE_F.pushX] = 0;
    f[o + CREATURE_F.pushY] = 0;
    u[o + CREATURE_U.pendingDeath] = 0;
  }
}

function packFood(gw: GpuWorld, w: World): void {
  const { f } = gw.food;
  const fd = w.food;
  for (let i = 0; i < gw.foodCap; i++) {
    const o = i * FOOD_WORDS;
    f[o] = fd.x[i];
    f[o + 1] = fd.y[i];
  }
}

/**
 * The genome pool: every creature's weights, then the founder bank's, then every
 * creature's scalars, then the bank's.
 *
 * The bank is grown here rather than uploaded from the CPU world because it has
 * no CPU counterpart -- the CPU auditions a fresh genome per immigrant instead
 * of keeping a bank. See founders.ts.
 */
function packGenome(gw: GpuWorld, w: World): void {
  const { f } = gw.genome;
  const n = gw.maxCreatures;
  const bank = buildFounderBank(gw.cfg, FOUNDER_BANK, w.cfg.world.seed ^ 0x5eed);
  f.set(w.weights.subarray(0, n * N_WEIGHTS), 0);
  f.set(bank.weights, n * N_WEIGHTS);
  const scalarBase = (n + FOUNDER_BANK) * N_WEIGHTS;
  f.set(w.scalars.subarray(0, n * N_SCALARS), scalarBase);
  f.set(bank.scalars, scalarBase + n * N_SCALARS);
}

function packAtomics(gw: GpuWorld, w: World): void {
  const { u, f } = gw.atomics;
  u.fill(0);
  u[GLOBAL.tick] = w.tick;
  u[GLOBAL.freeTop] = w.freeTop;
  u[GLOBAL.nextId] = w.nextId;
  u[GLOBAL.foodFreeTop] = w.food.freeTop;
  u[GLOBAL.foodCount] = w.food.count;
  u[GLOBAL.population] = w.population;
  u[GLOBAL.births] = w.births;
  u[GLOBAL.deaths] = w.deaths;
  u[GLOBAL.immigrants] = w.immigrants;
  u[GLOBAL.maxGen] = w.maxGen;
  f[GLOBAL.rainCarry] = w.rainCarry;
  u[GLOBAL.rngCounter] = w.rng.counter >>> 0;
  u[GLOBAL.activeCount] = w.activeCount;
  // The census is one tick old by construction, so hand the GPU a scratch value
  // that already matches -- otherwise the first prologue would publish zero.
  u[GLOBAL.popScratch] = w.population;

  const base = atomicRegions(gw.foodCap, gw.buckets, gw.contactBuckets).foodAlive;
  for (let i = 0; i < gw.foodCap; i++) u[base + i] = w.food.alive[i];
}

function packLists(gw: GpuWorld, w: World): void {
  const { i } = gw.lists;
  i.set(w.freeSlots, 0);
  i.set(w.food.free, gw.maxCreatures);
  i.set(w.active, gw.maxCreatures + gw.foodCap);
}

/**
 * Copy a device buffer back to the host. Costs one queue sync -- in node that is
 * Dawn's 100ms poll no matter how few bytes move, so callers batch.
 */
export async function readBuffer(
  device: GPUDevice,
  src: GPUBuffer,
  size: number,
): Promise<ArrayBuffer> {
  const dst = device.createBuffer({ label: 'readback', size, usage: READBACK });
  const enc = device.createCommandEncoder();
  enc.copyBufferToBuffer(src, 0, dst, 0, size);
  device.queue.submit([enc.finish()]);
  await dst.mapAsync(1 /* GPUMapMode.READ */);
  const copy = dst.getMappedRange().slice(0);
  dst.unmap();
  dst.destroy();
  return copy;
}

/**
 * Pull cells and creatures back into a CPU world.
 *
 * Only the fields physics writes. Reading everything would be correct and four
 * times as slow, and the fields it skips (types, chemistry, adjacency) cannot
 * have changed -- topology belongs to development, and development is not on
 * this path.
 */
export async function downloadPhysics(gw: GpuWorld, w: World): Promise<void> {
  const cellBytes = await readBuffer(
    gw.device,
    gw.cells.buffer,
    gw.cellCap * CELL_WORDS * 4,
  );
  const crBytes = await readBuffer(
    gw.device,
    gw.creatures.buffer,
    gw.maxCreatures * CREATURE_WORDS * 4,
  );
  const cf = new Float32Array(cellBytes);
  const c = w.cell;
  for (let i = 0; i < gw.cellCap; i++) {
    const o = i * CELL_WORDS;
    c.x[i] = cf[o + CELL_F.x];
    c.y[i] = cf[o + CELL_F.y];
    c.px[i] = cf[o + CELL_F.px];
    c.py[i] = cf[o + CELL_F.py];
  }
  const rf = new Float32Array(crBytes);
  for (let s = 0; s < gw.maxCreatures; s++) {
    const o = s * CREATURE_WORDS;
    w.cr.cx[s] = rf[o + CREATURE_F.cx];
    w.cr.cy[s] = rf[o + CREATURE_F.cy];
  }
}

/**
 * Pull the whole world back: the exact inverse of `uploadWorld`.
 *
 * Everything the GPU can change comes back, which now means everything -- once
 * development, reproduction and immigration run on the device, topology and
 * genomes are device state too. Six buffers, one queue sync each, which is why
 * this is a thing a human triggers and not a thing a tick does.
 */
export async function downloadWorld(gw: GpuWorld, w: World): Promise<void> {
  const [cellB, springB, crB, foodB, genB, atomB, listB] = await Promise.all([
    readBuffer(gw.device, gw.cells.buffer, gw.cells.words * 4),
    readBuffer(gw.device, gw.springs.buffer, gw.springs.words * 4),
    readBuffer(gw.device, gw.creatures.buffer, gw.creatures.words * 4),
    readBuffer(gw.device, gw.food.buffer, gw.food.words * 4),
    readBuffer(gw.device, gw.genome.buffer, gw.genome.words * 4),
    readBuffer(gw.device, gw.atomics.buffer, gw.atomics.words * 4),
    readBuffer(gw.device, gw.lists.buffer, gw.lists.words * 4),
  ]);
  unpackCells(gw, w, new Float32Array(cellB), new Uint32Array(cellB));
  unpackSprings(gw, w, new Float32Array(springB), new Uint32Array(springB), new Int32Array(springB));
  unpackCreatures(gw, w, new Float32Array(crB), new Uint32Array(crB), new Int32Array(crB));
  unpackGenome(gw, w, new Float32Array(genB));
  unpackAtomics(gw, w, new Uint32Array(atomB), new Float32Array(atomB), new Float32Array(foodB));
  const li = new Int32Array(listB);
  w.freeSlots.set(li.subarray(0, gw.maxCreatures));
  w.food.free.set(li.subarray(gw.maxCreatures, gw.maxCreatures + gw.foodCap));
  // The GPU keeps no active list -- every kernel dispatches over all slots and
  // skips the dead ones -- so it is rebuilt here from what came back.
  w.activeDirty = true;
  refreshActive(w);
}

function unpackCells(gw: GpuWorld, w: World, f: Float32Array, u: Uint32Array): void {
  const c = w.cell;
  for (let i = 0; i < gw.cellCap; i++) {
    const o = i * CELL_WORDS;
    c.x[i] = f[o + CELL_F.x];
    c.y[i] = f[o + CELL_F.y];
    c.px[i] = f[o + CELL_F.px];
    c.py[i] = f[o + CELL_F.py];
    c.chemA[i] = f[o + CELL_F.chemA];
    c.chemB[i] = f[o + CELL_F.chemB];
    c.chemC[i] = f[o + CELL_F.chemC];
    c.age[i] = f[o + CELL_F.age];
    c.dir[i] = f[o + CELL_F.dir];
    c.distSeed[i] = f[o + CELL_F.distSeed];
    c.type[i] = u[o + CELL_U.ty];
    c.deg[i] = u[o + CELL_U.deg];
    c.frozen[i] = u[o + CELL_U.frozen];
    c.fails[i] = u[o + CELL_U.fails];
    c.alive[i] = u[o + CELL_U.alive];
    const nb = i * MAX_NEIGHBORS;
    for (let k = 0; k < MAX_NEIGHBORS; k++) c.nbr[nb + k] = u[o + CELL_NBR + k];
  }
}

function unpackSprings(
  gw: GpuWorld,
  w: World,
  f: Float32Array,
  u: Uint32Array,
  si: Int32Array,
): void {
  const sp = w.spring;
  for (let k = 0; k < gw.springCap; k++) {
    const o = k * SPRING_WORDS;
    sp.a[k] = u[o + SPRING_U.a];
    sp.b[k] = u[o + SPRING_U.b];
    sp.rest0[k] = f[o + SPRING_F.rest0];
    sp.rest[k] = f[o + SPRING_F.rest];
    sp.distSeed[k] = f[o + SPRING_F.distSeed];
    sp.muscle[k] = u[o + SPRING_U.muscle];
    sp.surface[k] = u[o + SPRING_U.surface];
    sp.side[k] = si[o + SPRING_I.side];
    sp.slotA[k] = u[o + SPRING_U.slotA];
    sp.slotB[k] = u[o + SPRING_U.slotB];
    sp.alive[k] = u[o + SPRING_U.alive];
  }
}

function unpackCreatures(
  gw: GpuWorld,
  w: World,
  f: Float32Array,
  u: Uint32Array,
  si: Int32Array,
): void {
  const cr = w.cr;
  for (let s = 0; s < gw.maxCreatures; s++) {
    const o = s * CREATURE_WORDS;
    cr.cx[s] = f[o + CREATURE_F.cx];
    cr.cy[s] = f[o + CREATURE_F.cy];
    cr.pcx[s] = f[o + CREATURE_F.pcx];
    cr.pcy[s] = f[o + CREATURE_F.pcy];
    cr.energy[s] = f[o + CREATURE_F.energy];
    cr.hue[s] = f[o + CREATURE_F.hue];
    cr.radius[s] = f[o + CREATURE_F.radius];
    cr.turn[s] = f[o + CREATURE_F.turn];
    cr.targetX[s] = f[o + CREATURE_F.targetX];
    cr.targetY[s] = f[o + CREATURE_F.targetY];
    cr.approach[s] = f[o + CREATURE_F.approach];
    cr.speed[s] = f[o + CREATURE_F.speed];
    cr.cellCount[s] = u[o + CREATURE_U.cellCount];
    cr.springCount[s] = u[o + CREATURE_U.springCount];
    cr.seedCell[s] = si[o + CREATURE_I.seedCell];
    cr.stage[s] = u[o + CREATURE_U.stage];
    cr.growStep[s] = si[o + CREATURE_I.growStep];
    cr.growTimer[s] = si[o + CREATURE_I.growTimer];
    cr.settleLeft[s] = si[o + CREATURE_I.settleLeft];
    cr.nMuscle[s] = u[o + CREATURE_U.nMuscle];
    cr.nMouth[s] = u[o + CREATURE_U.nMouth];
    cr.nSensor[s] = u[o + CREATURE_U.nSensor];
    cr.id[s] = si[o + CREATURE_I.id];
    cr.gen[s] = si[o + CREATURE_I.gen];
    cr.parent[s] = si[o + CREATURE_I.parent];
    cr.offspring[s] = si[o + CREATURE_I.offspring];
    cr.birthTick[s] = si[o + CREATURE_I.birthTick];
    cr.eaten[s] = si[o + CREATURE_I.eaten];
    cr.nextEat[s] = si[o + CREATURE_I.nextEat];
    cr.hasTarget[s] = u[o + CREATURE_U.hasTarget];
    cr.alive[s] = u[o + CREATURE_U.alive];
    cr.clade[s] = si[o + CREATURE_I.clade];
  }
}

function unpackGenome(gw: GpuWorld, w: World, f: Float32Array): void {
  const n = gw.maxCreatures;
  // The founder bank sits between the two blocks and has no CPU home; it is
  // regenerated on the next upload.
  w.weights.set(f.subarray(0, n * N_WEIGHTS));
  const sb = (n + FOUNDER_BANK) * N_WEIGHTS;
  w.scalars.set(f.subarray(sb, sb + n * N_SCALARS));
}

function unpackAtomics(
  gw: GpuWorld,
  w: World,
  u: Uint32Array,
  f: Float32Array,
  foodF: Float32Array,
): void {
  w.tick = u[GLOBAL.tick];
  w.freeTop = u[GLOBAL.freeTop];
  w.nextId = u[GLOBAL.nextId];
  w.food.freeTop = u[GLOBAL.foodFreeTop];
  w.food.count = u[GLOBAL.foodCount];
  w.population = u[GLOBAL.population];
  w.births = u[GLOBAL.births];
  w.deaths = u[GLOBAL.deaths];
  w.immigrants = u[GLOBAL.immigrants];
  w.maxGen = u[GLOBAL.maxGen];
  w.rainCarry = f[GLOBAL.rainCarry];
  w.rng.counter = u[GLOBAL.rngCounter];

  const base = atomicRegions(gw.foodCap, gw.buckets, gw.contactBuckets).foodAlive;
  for (let i = 0; i < gw.foodCap; i++) {
    w.food.alive[i] = u[base + i];
    w.food.x[i] = foodF[i * FOOD_WORDS];
    w.food.y[i] = foodF[i * FOOD_WORDS + 1];
  }
}

/** Read the globals block. Small, but still one sync. */
export async function downloadGlobals(gw: GpuWorld): Promise<Uint32Array> {
  return new Uint32Array(
    await readBuffer(gw.device, gw.atomics.buffer, GLOBAL_WORDS * 4),
  );
}

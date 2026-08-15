/**
 * Food particles and their spatial index.
 *
 * The index is a counting-sort hash rebuilt from scratch every tick: two flat
 * Int32Arrays, no Map, no array-of-arrays, no allocation. Rebuilding is O(n)
 * and cheaper than maintaining incremental buckets through the churn of eating
 * and decomposition.
 */

import { CellType } from '../config.ts';
import { wrapCoord, wrapDelta } from '../core/toroid.ts';
import type { Rng } from '../core/rng.ts';
import { cellBase } from './types.ts';
import type { World } from './types.ts';

export function spawnFood(w: World, x: number, y: number): number {
  const f = w.food;
  if (f.freeTop === 0) return -1;
  const i = f.free[--f.freeTop];
  f.x[i] = wrapCoord(x, w.cfg.world.width);
  f.y[i] = wrapCoord(y, w.cfg.world.height);
  f.alive[i] = 1;
  f.count++;
  return i;
}

export function removeFood(w: World, i: number): void {
  const f = w.food;
  if (!f.alive[i]) return;
  f.alive[i] = 0;
  f.free[f.freeTop++] = i;
  f.count--;
}

/** Food rains at a fractional per-tick rate; the carry makes 3.5/s mean exactly
 *  3.5/s rather than 3/s or 4/s. */
export function rainFood(w: World, rng: Rng): void {
  w.rainCarry += w.cfg.food.ratePerSecond / w.cfg.tickRate;
  while (w.rainCarry >= 1) {
    w.rainCarry -= 1;
    if (w.food.count >= w.cfg.food.cap) break;
    spawnFood(w, rng.next() * w.cfg.world.width, rng.next() * w.cfg.world.height);
  }
}

export function bucketOf(w: World, x: number, y: number): number {
  const f = w.food;
  const bs = w.cfg.food.bucketSize;
  let bx = Math.floor(x / bs);
  let by = Math.floor(y / bs);
  bx = ((bx % f.cols) + f.cols) % f.cols;
  by = ((by % f.rows) + f.rows) % f.rows;
  return by * f.cols + bx;
}

/** Rebuild the spatial hash. Called once per tick, before anything queries it. */
export function buildFoodHash(w: World): void {
  const f = w.food;
  const nBuckets = f.cols * f.rows;
  const start = f.bucketStart;
  start.fill(0, 0, nBuckets + 1);

  const cap = f.alive.length;
  for (let i = 0; i < cap; i++) {
    if (!f.alive[i]) continue;
    start[bucketOf(w, f.x[i], f.y[i]) + 1]++;
  }
  for (let b = 0; b < nBuckets; b++) start[b + 1] += start[b];
  f.bucketFill.set(start.subarray(0, nBuckets));
  for (let i = 0; i < cap; i++) {
    if (!f.alive[i]) continue;
    f.items[f.bucketFill[bucketOf(w, f.x[i], f.y[i])]++] = i;
  }
}

/**
 * Nearest food to a point within `maxDist`, or -1.
 *
 * Expands ring by ring from the centre bucket and stops as soon as the next
 * ring cannot contain anything closer than what we already have -- so a mouth
 * scanning 9px costs one bucket, while a well-sensored creature scanning 800px
 * only pays for the rings it actually needs.
 */
export function nearestFood(w: World, x: number, y: number, maxDist: number): number {
  const f = w.food;
  const bs = w.cfg.food.bucketSize;
  const W = w.cfg.world.width;
  const H = w.cfg.world.height;
  const cx = Math.floor(x / bs);
  const cy = Math.floor(y / bs);
  const maxRing = Math.min(
    Math.ceil(maxDist / bs),
    Math.max(f.cols, f.rows) >> 1,
  );

  scanBest = -1;
  scanBest2 = maxDist * maxDist;

  for (let ring = 0; ring <= maxRing; ring++) {
    // Everything in this ring is at least (ring-1)*bs away; if that already
    // exceeds the best hit, no further ring can improve on it.
    if (scanBest >= 0) {
      const floorDist = (ring - 1) * bs;
      if (floorDist > 0 && floorDist * floorDist > scanBest2) break;
    }
    // Walk the ring's perimeter only. Iterating the full (2r+1)^2 square and
    // skipping the interior is equivalent but quadratic in the ring index, so
    // a long-sighted creature scanning a dozen rings spends most of its time
    // on `continue` -- which profiled as the single hottest thing in the sim.
    if (ring === 0) {
      scanBucket(w, cx, cy, x, y, W, H);
      continue;
    }
    for (let dx = -ring; dx <= ring; dx++) {
      scanBucket(w, cx + dx, cy - ring, x, y, W, H);
      scanBucket(w, cx + dx, cy + ring, x, y, W, H);
    }
    for (let dy = -ring + 1; dy <= ring - 1; dy++) {
      scanBucket(w, cx - ring, cy + dy, x, y, W, H);
      scanBucket(w, cx + ring, cy + dy, x, y, W, H);
    }
  }
  return scanBest;
}

/** Scratch for the nearest-food scan. Module-level so the bucket loop does not
 *  allocate a closure or return a tuple per bucket; worlds are single-threaded
 *  and one query never runs inside another. */
let scanBest = -1;
let scanBest2 = 0;

function scanBucket(
  w: World,
  bxRaw: number,
  byRaw: number,
  x: number,
  y: number,
  W: number,
  H: number,
): void {
  const f = w.food;
  let bx = bxRaw % f.cols;
  if (bx < 0) bx += f.cols;
  let by = byRaw % f.rows;
  if (by < 0) by += f.rows;
  const b = by * f.cols + bx;
  const end = f.bucketStart[b + 1];
  for (let p = f.bucketStart[b]; p < end; p++) {
    const i = f.items[p];
    const dx = wrapDelta(f.x[i] - x, W);
    const dy = wrapDelta(f.y[i] - y, H);
    const d2 = dx * dx + dy * dy;
    if (d2 < scanBest2) {
      scanBest2 = d2;
      scanBest = i;
    }
  }
}

/**
 * Find one food particle this creature can actually eat, or -1.
 *
 * One query for the whole body rather than one per mouth. A creature covered in
 * mouths was previously paying a full spatial query for each of them, every
 * tick it went hungry -- which is exactly the state a starving creature is in,
 * so the cost landed hardest on the animals that were about to die anyway.
 */
export function findEdibleFood(w: World, s: number): number {
  const cr = w.cr;
  const c = w.cell;
  const f = w.food;
  const bs = w.cfg.food.bucketSize;
  const eatR = w.cfg.food.eatRadius;
  const W = w.cfg.world.width;
  const H = w.cfg.world.height;
  const reach = cr.radius[s] + eatR;
  const eatR2 = eatR * eatR;

  const base = cellBase(s);
  const end = base + cr.cellCount[s];
  const cx = wrapCoord(cr.cx[s], W);
  const cy = wrapCoord(cr.cy[s], H);
  const b0x = Math.floor((cx - reach) / bs);
  const b1x = Math.floor((cx + reach) / bs);
  const b0y = Math.floor((cy - reach) / bs);
  const b1y = Math.floor((cy + reach) / bs);

  for (let by = b0y; by <= b1y; by++) {
    let wy = by % f.rows;
    if (wy < 0) wy += f.rows;
    for (let bx = b0x; bx <= b1x; bx++) {
      let wx = bx % f.cols;
      if (wx < 0) wx += f.cols;
      const b = wy * f.cols + wx;
      const stop = f.bucketStart[b + 1];
      for (let p = f.bucketStart[b]; p < stop; p++) {
        const fi = f.items[p];
        const fx = f.x[fi];
        const fy = f.y[fi];
        for (let i = base; i < end; i++) {
          if (c.type[i] !== CellType.Mouth) continue;
          const dx = wrapDelta(fx - wrapCoord(c.x[i], W), W);
          const dy = wrapDelta(fy - wrapCoord(c.y[i], H), H);
          if (dx * dx + dy * dy <= eatR2) return fi;
        }
      }
    }
  }
  return -1;
}

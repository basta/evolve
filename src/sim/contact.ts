/**
 * Bodies take up space.
 *
 * Without this, creatures pass straight through one another and pile onto the
 * same food: measured at the defaults, 90 creatures produced 228 overlapping
 * body pairs per tick, every one of them a stack of animals occupying the same
 * water. This pass separates them.
 *
 * Three deliberate choices, each of which is what makes it affordable:
 *
 * 1. Creature-level, not cell-level. Bodies meet as the bounding circles
 *    `cr.radius` already caches at maturity. A cell-level pass over the same
 *    worlds costs 90-260% of a whole tick and spends nearly all of it in the
 *    narrow phase -- 64k cell-pair tests to find ~1800 real contacts -- while
 *    this costs 13% at full rate and about 3% at the default interval. The
 *    approximation shows up as a long thin body keeping a wider berth than its
 *    shape warrants; what it never does is let bodies visibly interpenetrate.
 *
 * 2. Bodies are translated, `x` and `px` together, so contact changes where a
 *    creature is and never how fast it is going. Moving `x` alone would make
 *    every overlap a kick, and at one pass per 4 ticks those kicks are large
 *    next to a swimmer's ~0.2px/tick.
 *
 * 3. Jacobi, like the spring solver: every pair reads the same input state,
 *    displacements accumulate per slot, and nothing moves until the end. Order
 *    of iteration cannot change the result, which is what a wasm/wgpu port
 *    needs and what keeps replays exact.
 *
 * Only mature bodies take part. A developing body is limp -- it unfolds under
 * spring forces alone -- and its bounding radius is not known until maturity,
 * so it neither pushes nor is pushed. Development lasts ~100 ticks.
 */

import { Stage } from '../config.ts';
import { wrapDelta } from '../core/toroid.ts';
import { cellBase } from './types.ts';
import type { World } from './types.ts';

export function contactPass(w: World): void {
  const cfg = w.cfg.contact;
  if (cfg.strength <= 0) return;
  const every = cfg.interval > 1 ? Math.floor(cfg.interval) : 1;
  if (w.tick % every !== 0) return;

  const maxRadius = buildContactGrid(w);
  if (maxRadius <= 0) return; // nothing mature in the water yet
  resolve(w, maxRadius);
  applyPushes(w);
}

/** Counting-sort mature creatures into the centroid grid, and report the
 *  largest bounding radius -- which is what decides how wide the scan below has
 *  to be. Returns 0 if nothing mature is alive. */
function buildContactGrid(w: World): number {
  const g = w.contact;
  const cr = w.cr;
  const nBuckets = g.cols * g.rows;
  const start = g.bucketStart;
  start.fill(0, 0, nBuckets + 1);

  let maxRadius = 0;
  for (let a = 0; a < w.activeCount; a++) {
    const s = w.active[a];
    if (cr.stage[s] !== Stage.Mature) continue;
    start[bucketOf(w, cr.cx[s], cr.cy[s]) + 1]++;
    if (cr.radius[s] > maxRadius) maxRadius = cr.radius[s];
  }
  for (let b = 0; b < nBuckets; b++) start[b + 1] += start[b];
  g.bucketFill.set(start.subarray(0, nBuckets));
  for (let a = 0; a < w.activeCount; a++) {
    const s = w.active[a];
    if (cr.stage[s] !== Stage.Mature) continue;
    g.items[g.bucketFill[bucketOf(w, cr.cx[s], cr.cy[s])]++] = s;
  }
  return maxRadius;
}

function bucketOf(w: World, x: number, y: number): number {
  const g = w.contact;
  const bs = w.cfg.contact.bucketSize;
  let bx = Math.floor(x / bs) % g.cols;
  if (bx < 0) bx += g.cols;
  let by = Math.floor(y / bs) % g.rows;
  if (by < 0) by += g.rows;
  return by * g.cols + bx;
}

/**
 * Find overlapping pairs and accumulate the displacement each one implies.
 *
 * The scan is as wide as the biggest body in the water needs it to be, so a
 * bucket size that is too small for the population costs speed and never
 * correctness. Each span is capped at the grid's own extent, which is what
 * stops a small world from visiting the same bucket twice and counting a pair
 * twice with it.
 */
function resolve(w: World, maxRadius: number): void {
  const g = w.contact;
  const cr = w.cr;
  const cfg = w.cfg.contact;
  const W = w.cfg.world.width;
  const H = w.cfg.world.height;
  const bs = cfg.bucketSize;
  const strength = cfg.strength;
  const pad = cfg.pad;
  const pushX = g.pushX;
  const pushY = g.pushY;
  const start = g.bucketStart;
  const items = g.items;
  const cols = g.cols;
  const rows = g.rows;

  pushX.fill(0);
  pushY.fill(0);

  const ring = Math.max(1, Math.ceil((2 * maxRadius + pad) / bs));
  const spanX = Math.min(2 * ring + 1, cols);
  const spanY = Math.min(2 * ring + 1, rows);

  for (let a = 0; a < w.activeCount; a++) {
    const s = w.active[a];
    if (cr.stage[s] !== Stage.Mature) continue;
    const sx = cr.cx[s];
    const sy = cr.cy[s];
    const sr = cr.radius[s];
    const sm = cr.cellCount[s];
    const bx0 = Math.floor(sx / bs) - ring;
    const by0 = Math.floor(sy / bs) - ring;

    for (let oy = 0; oy < spanY; oy++) {
      let by = (by0 + oy) % rows;
      if (by < 0) by += rows;
      const rowBase = by * cols;
      for (let ox = 0; ox < spanX; ox++) {
        let bx = (bx0 + ox) % cols;
        if (bx < 0) bx += cols;
        const b = rowBase + bx;
        const stop = start[b + 1];
        for (let p = start[b]; p < stop; p++) {
          const t = items[p];
          // Slot order decides who handles the pair, so each is handled once
          // however the grid happens to be ordered -- and self-pairs are gone
          // with it.
          if (t <= s) continue;

          const dx = wrapDelta(cr.cx[t] - sx, W);
          const dy = wrapDelta(cr.cy[t] - sy, H);
          const reach = sr + cr.radius[t] + pad;
          const d2 = dx * dx + dy * dy;
          if (d2 >= reach * reach) continue;

          // Two bodies at the same point have no direction to separate along.
          // Picking +x rather than a random axis keeps the pass deterministic;
          // it is a degenerate case that one pass resolves anyway.
          let nx = 1;
          let ny = 0;
          let d = 0;
          if (d2 > 1e-8) {
            d = Math.sqrt(d2);
            nx = dx / d;
            ny = dy / d;
          }
          const push = (reach - d) * strength;

          // Split by cell count, so a small creature bounces off a large one
          // rather than shoving it aside -- the same mass splitting the spring
          // gather does.
          const tm = cr.cellCount[t];
          const total = sm + tm;
          const shareS = total > 0 ? tm / total : 0.5;
          const shareT = total > 0 ? sm / total : 0.5;
          pushX[s] -= nx * push * shareS;
          pushY[s] -= ny * push * shareS;
          pushX[t] += nx * push * shareT;
          pushY[t] += ny * push * shareT;
        }
      }
    }
  }
}

/** Translate each body by what it accumulated, clamped. Position and previous
 *  position move together: a separated body keeps the velocity it had. */
function applyPushes(w: World): void {
  const g = w.contact;
  const cr = w.cr;
  const c = w.cell;
  const maxPush = w.cfg.contact.maxPush;
  const max2 = maxPush * maxPush;

  for (let a = 0; a < w.activeCount; a++) {
    const s = w.active[a];
    let dx = g.pushX[s];
    let dy = g.pushY[s];
    if (dx === 0 && dy === 0) continue;
    const m2 = dx * dx + dy * dy;
    if (m2 > max2) {
      const k = maxPush / Math.sqrt(m2);
      dx *= k;
      dy *= k;
    }
    const base = cellBase(s);
    const end = base + cr.cellCount[s];
    for (let i = base; i < end; i++) {
      c.x[i] += dx;
      c.y[i] += dy;
      c.px[i] += dx;
      c.py[i] += dy;
    }
    cr.cx[s] += dx;
    cr.cy[s] += dy;
  }
}

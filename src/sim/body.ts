/**
 * Creature allocation and body wiring: the only code allowed to change the
 * shape of the pools. Development, the lab creature, and reproduction all build
 * bodies exclusively through these functions, so there is exactly one place
 * where the topology invariants live.
 *
 * The invariant that matters: a body is always connected. Every cell except the
 * seed is created by a division that immediately springs it to its mother.
 * There is no "is this body valid?" check anywhere in the project -- bad
 * genomes produce bodies that cannot swim or cannot eat, and physics and
 * starvation deal with them.
 */

import { CellType, MAX_CELLS, MAX_NEIGHBORS, SPRING_STRIDE, Stage } from '../config.ts';
import type { World } from './types.ts';
import { cellBase, springBase } from './types.ts';

/** Take a creature slot, or -1 if the world is full. */
export function allocCreature(w: World, id: number, gen: number, parent: number): number {
  if (w.freeTop === 0) return -1;
  const s = w.freeSlots[--w.freeTop];
  const cr = w.cr;
  cr.alive[s] = 1;
  cr.id[s] = id;
  cr.gen[s] = gen;
  cr.parent[s] = parent;
  cr.offspring[s] = 0;
  cr.cellCount[s] = 0;
  cr.springCount[s] = 0;
  cr.seedCell[s] = -1;
  cr.energy[s] = 0;
  cr.stage[s] = Stage.Growing;
  cr.growStep[s] = 0;
  cr.growTimer[s] = 0;
  cr.settleLeft[s] = -1;
  cr.turn[s] = 0;
  cr.nMuscle[s] = 0;
  cr.nMouth[s] = 0;
  cr.nSensor[s] = 0;
  cr.birthTick[s] = w.tick;
  cr.eaten[s] = 0;
  cr.nextEat[s] = w.tick;
  cr.hasTarget[s] = 0;
  cr.approach[s] = 0;
  cr.speed[s] = 0;
  // Founder default: every creature starts its own clade. `reproduce` overwrites
  // this with the parent's, so only immigrants keep it.
  cr.clade[s] = id;
  w.activeDirty = true;
  if (gen > w.maxGen) w.maxGen = gen;
  return s;
}

export function freeCreature(w: World, s: number): void {
  const cr = w.cr;
  if (!cr.alive[s]) return;
  const base = cellBase(s);
  const end = base + cr.cellCount[s];
  const cell = w.cell;
  for (let i = base; i < end; i++) {
    cell.alive[i] = 0;
    cell.deg[i] = 0;
  }
  const sb = springBase(s);
  const se = sb + cr.springCount[s];
  for (let k = sb; k < se; k++) w.spring.alive[k] = 0;
  cr.alive[s] = 0;
  cr.cellCount[s] = 0;
  cr.springCount[s] = 0;
  w.freeSlots[w.freeTop++] = s;
  w.activeDirty = true;
}

/** Append a cell to a creature's block. Returns the global cell index, or -1. */
export function addCell(
  w: World,
  s: number,
  x: number,
  y: number,
  dir: number,
  type: number,
  distSeed: number,
  chemA: number,
  chemB: number,
  chemC: number,
): number {
  const cr = w.cr;
  const n = cr.cellCount[s];
  if (n >= MAX_CELLS) return -1;
  const i = cellBase(s) + n;
  cr.cellCount[s] = n + 1;
  const c = w.cell;
  c.x[i] = x;
  c.y[i] = y;
  c.px[i] = x;
  c.py[i] = y;
  c.dir[i] = dir;
  c.type[i] = type;
  c.distSeed[i] = distSeed;
  c.chemA[i] = chemA;
  c.chemB[i] = chemB;
  c.chemC[i] = chemC;
  c.age[i] = 0;
  c.frozen[i] = 0;
  c.fails[i] = 0;
  c.alive[i] = 1;
  c.deg[i] = 0;
  return i;
}

/** True if these two cells already share a spring. */
export function connected(w: World, i: number, j: number): boolean {
  const { nbr, deg } = w.cell;
  const sp = w.spring;
  const b = i * MAX_NEIGHBORS;
  const d = deg[i];
  for (let k = 0; k < d; k++) {
    const s = nbr[b + k];
    if (sp.a[s] === j || sp.b[s] === j) return true;
  }
  return false;
}

/**
 * Wire two cells together. Refuses (returning -1) when the spring pool or
 * either cell's fixed-degree adjacency slot is full -- a hard cap that keeps
 * the gather loop branch-free and is the same bound a GPU port would need.
 */
export function addSpring(w: World, s: number, i: number, j: number, rest0: number): number {
  if (i === j) return -1;
  const cr = w.cr;
  const n = cr.springCount[s];
  if (n >= SPRING_STRIDE) return -1;
  const c = w.cell;
  if (c.deg[i] >= MAX_NEIGHBORS || c.deg[j] >= MAX_NEIGHBORS) return -1;
  if (connected(w, i, j)) return -1;

  const k = springBase(s) + n;
  cr.springCount[s] = n + 1;
  const sp = w.spring;
  sp.a[k] = i;
  sp.b[k] = j;
  sp.rest0[k] = rest0;
  sp.rest[k] = rest0;
  sp.muscle[k] = 0;
  sp.surface[k] = 1;
  sp.side[k] = 0;
  sp.distSeed[k] = (c.distSeed[i] + c.distSeed[j]) * 0.5;
  sp.alive[k] = 1;
  sp.slotA[k] = c.deg[i];
  sp.slotB[k] = c.deg[j];
  c.nbr[i * MAX_NEIGHBORS + c.deg[i]++] = k;
  c.nbr[j * MAX_NEIGHBORS + c.deg[j]++] = k;
  return k;
}

export function distance(w: World, i: number, j: number): number {
  const dx = w.cell.x[j] - w.cell.x[i];
  const dy = w.cell.y[j] - w.cell.y[i];
  return Math.sqrt(dx * dx + dy * dy);
}

/**
 * Freeze the body plan: lock cell types, mark which springs are muscles, assign
 * each spring a lateral side relative to the body axis, and cache type counts.
 *
 * Called once, when growth ends. Everything downstream (metabolism, sensing,
 * steering, rendering) reads what this computes.
 */
export function mature(w: World, s: number): void {
  const cr = w.cr;
  const c = w.cell;
  const sp = w.spring;
  const base = cellBase(s);
  const n = cr.cellCount[s];
  const end = base + n;

  let sx = 0;
  let sy = 0;
  let muscles = 0;
  let mouths = 0;
  let sensors = 0;
  for (let i = base; i < end; i++) {
    sx += c.x[i];
    sy += c.y[i];
    const t = c.type[i];
    if (t === CellType.Muscle) muscles++;
    else if (t === CellType.Mouth) mouths++;
    else if (t === CellType.Sensor) sensors++;
    c.frozen[i] = 1;
  }
  const cx = n > 0 ? sx / n : 0;
  const cy = n > 0 ? sy / n : 0;
  cr.cx[s] = cx;
  cr.cy[s] = cy;
  cr.nMuscle[s] = muscles;
  cr.nMouth[s] = mouths;
  cr.nSensor[s] = sensors;

  let r2 = 0;
  for (let i = base; i < end; i++) {
    const dx = c.x[i] - cx;
    const dy = c.y[i] - cy;
    const d2 = dx * dx + dy * dy;
    if (d2 > r2) r2 = d2;
  }
  cr.radius[s] = Math.sqrt(r2);

  // Body axis: seed cell is the nose. Degenerate (seed at the centroid) bodies
  // fall back to +x; they are radially symmetric and will not steer well, which
  // is a fact about them, not a bug.
  const seed = cr.seedCell[s];
  let fx = 1;
  let fy = 0;
  if (seed >= 0) {
    const dx = c.x[seed] - cx;
    const dy = c.y[seed] - cy;
    const m = Math.sqrt(dx * dx + dy * dy);
    if (m > 1e-4) {
      fx = dx / m;
      fy = dy / m;
    }
  }

  const sb = springBase(s);
  const se = sb + cr.springCount[s];
  for (let k = sb; k < se; k++) {
    const ia = sp.a[k];
    const ib = sp.b[k];
    sp.muscle[k] =
      c.type[ia] === CellType.Muscle || c.type[ib] === CellType.Muscle ? 1 : 0;
    sp.distSeed[k] = (c.distSeed[ia] + c.distSeed[ib]) * 0.5;
    sp.surface[k] = isSurfaceSpring(w, k) ? 1 : 0;
    const mx = (c.x[ia] + c.x[ib]) * 0.5 - cx;
    const my = (c.y[ia] + c.y[ib]) * 0.5 - cy;
    const cross = fx * my - fy * mx;
    sp.side[k] = cross > 0 ? 1 : cross < 0 ? -1 : 0;
  }

  cr.stage[s] = Stage.Mature;
}

/**
 * Is this spring on the body's outline?
 *
 * An edge with triangles on both sides is buried inside the tissue; an edge
 * with triangles on only one side (or none) faces the water. That distinction
 * is what makes drag anisotropic in practice: summing perpendicular drag over
 * every internal spring of a triangulated body points in every direction at
 * once and degenerates into ordinary isotropic damping, which propels nothing.
 * On the outline, a thin tail's edges run lengthwise, so their normals are
 * lateral -- sideways flapping is resisted, gliding forward is not.
 *
 * O(deg^2) and run once per body at maturity, never in the tick loop.
 */
function isSurfaceSpring(w: World, k: number): boolean {
  const sp = w.spring;
  const c = w.cell;
  const ia = sp.a[k];
  const ib = sp.b[k];
  const ex = c.x[ib] - c.x[ia];
  const ey = c.y[ib] - c.y[ia];

  let left = false;
  let right = false;
  const base = ia * MAX_NEIGHBORS;
  const d = c.deg[ia];
  for (let n = 0; n < d; n++) {
    const s2 = c.nbr[base + n];
    const other = sp.a[s2] === ia ? sp.b[s2] : sp.a[s2];
    if (other === ib) continue;
    if (!connected(w, other, ib)) continue; // not a triangle
    const cross = ex * (c.y[other] - c.y[ia]) - ey * (c.x[other] - c.x[ia]);
    if (cross > 0) left = true;
    else if (cross < 0) right = true;
    if (left && right) return false;
  }
  return true;
}

/** Metabolic cost per tick. Bigger and more muscular bodies cost more to run. */
export function metabolism(w: World, s: number): number {
  const e = w.cfg.energy;
  // Organ terms are surcharges added to the flat per-cell cost, not
  // replacements for it. Written as additions so that leaving the two new ones
  // at 0 is arithmetically the expression this used to be, down to the last
  // bit -- which is what lets the recorded trajectory still match.
  return (
    e.metabolismBase +
    e.metabolismPerCell * w.cr.cellCount[s] +
    e.metabolismPerMuscle * w.cr.nMuscle[s] +
    e.metabolismPerMouth * w.cr.nMouth[s] +
    e.metabolismPerSensor * w.cr.nSensor[s]
  );
}

/** Move an entire body by a delta, preserving velocity. */
export function translateBody(w: World, s: number, dx: number, dy: number): void {
  const c = w.cell;
  const base = cellBase(s);
  const end = base + w.cr.cellCount[s];
  for (let i = base; i < end; i++) {
    c.x[i] += dx;
    c.y[i] += dy;
    c.px[i] += dx;
    c.py[i] += dy;
  }
  w.cr.cx[s] += dx;
  w.cr.cy[s] += dy;
}

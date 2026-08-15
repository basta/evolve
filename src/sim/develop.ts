/**
 * Development: the recursive program that turns 238 numbers into a body.
 *
 * One growth step runs the GRN once inside every unfrozen cell. A cell reads
 * its own chemical state, its age, how many neighbours it has, how far it is
 * from the seed, which flank of the body it is on, and how far development has
 * progressed -- then decides whether to divide, where, what to become, and what
 * chemistry to hand its daughter.
 *
 * Growth steps are spaced several physics ticks apart, so a body visibly
 * unfolds: each daughter appears pressed against its mother and is shoved out
 * to full spacing by the spring between them.
 *
 * There is no validity check. Development *cannot* produce a disconnected body
 * (every cell is born already sprung to its mother), and that is the only
 * structural guarantee in the project. Everything else -- bodies with no mouth,
 * no muscle, bodies that are one useless blob -- is left to starvation.
 */

import { CellType, MAX_CELLS, N_IN, N_OUT, Stage } from '../config.ts';

import { addCell, addSpring, distance, mature } from './body.ts';
import { OUT, forward, squash01 } from './genome.ts';
import { G, cellBase, scalarBase, springBase } from './types.ts';
import type { World } from './types.ts';

const input = new Float32Array(N_IN);
const output = new Float32Array(N_OUT);

/** Seed a freshly allocated creature with its single founder cell. */
export function seedCreature(w: World, s: number, x: number, y: number, dir: number): void {
  const i = addCell(w, s, x, y, dir, CellType.Structure, 0, 1, 0, 0);
  w.cr.seedCell[s] = i;
  w.cr.cx[s] = x;
  w.cr.cy[s] = y;
  w.cr.stage[s] = Stage.Growing;
  w.cr.growStep[s] = 0;
  w.cr.growTimer[s] = 0;
}

/** Growth iterations this genome asks for, clamped to the configured range. */
export function maxStepsOf(w: World, s: number): number {
  const g = w.cfg.genome.maxSteps;
  const v = Math.round(w.scalars[scalarBase(s) + G.maxSteps]);
  return v < g[0] ? g[0] : v > g[1] ? g[1] : v;
}

/**
 * Run one growth step. Returns true when development has finished (and the
 * creature has been matured).
 *
 * Note what is absent: randomness. Given a genome and a starting orientation,
 * development is a deterministic function -- the same genome always builds the
 * same body. All the variation in the population comes from mutation, not from
 * noise during growth, which is what makes a lineage's body plan heritable.
 */
export function growthStep(w: World, s: number): boolean {
  const cr = w.cr;
  const c = w.cell;
  const cfg = w.cfg.dev;
  const spacing = w.cfg.physics.spacing;
  const maxSteps = maxStepsOf(w, s);
  const step = cr.growStep[s];
  const stepNorm = maxSteps > 0 ? step / maxSteps : 1;

  const base = cellBase(s);
  // Snapshot: cells created during this step do not also act during it.
  const n = cr.cellCount[s];
  const end = base + n;

  const seed = cr.seedCell[s];
  const seedX = c.x[seed];
  const seedY = c.y[seed];
  const axis = c.dir[seed];
  const axCos = Math.cos(axis);
  const axSin = Math.sin(axis);
  const lateralScale = 1 / (spacing * 3);

  let allFrozen = true;

  for (let i = base; i < end; i++) {
    if (c.frozen[i]) continue;
    allFrozen = false;

    const ageNorm = maxSteps > 0 ? c.age[i] / maxSteps : 1;
    // Lateral position relative to the body axis, in [-1,1]: which flank the
    // cell is on. This is what lets one genome build a left side and a right
    // side that differ.
    const rx = c.x[i] - seedX;
    const ry = c.y[i] - seedY;
    let lateral = (-rx * axSin + ry * axCos) * lateralScale;
    if (lateral > 1) lateral = 1;
    else if (lateral < -1) lateral = -1;

    input[0] = c.chemA[i];
    input[1] = c.chemB[i];
    input[2] = c.chemC[i];
    input[3] = ageNorm;
    input[4] = c.deg[i] / 6;
    input[5] = maxSteps > 0 ? c.distSeed[i] / maxSteps : 0;
    input[6] = lateral;
    input[7] = stepNorm;

    forward(w, s, input, output);

    // Cell type is plastic while the cell is unfrozen: it is re-decided every
    // step and only locked when the body matures.
    c.type[i] = argmaxType(output);

    // Canalised prior, deliberately outside the GRN. Cells divide when they are
    // young and development is early, and settle down as both clocks run out.
    // Without it, evolution has to discover "stop growing" from scratch and
    // most lineages just tile the plane until they hit the cell cap.
    const gate = Math.tanh(
      output[OUT.divide] +
        cfg.divideBias -
        cfg.divideAgeWeight * ageNorm -
        cfg.divideStepWeight * stepNorm,
    );
    if (gate <= 0) continue;
    if (cr.cellCount[s] >= MAX_CELLS) continue;

    const angle = c.dir[i] + Math.atan2(output[OUT.dirY], output[OUT.dirX]);
    if (!tryDivide(w, s, i, angle, output)) {
      if (++c.fails[i] >= cfg.freezeAfterFailures) c.frozen[i] = 1;
    } else {
      c.fails[i] = 0;
    }
  }

  for (let i = base; i < end; i++) c.age[i] += 1;
  cr.growStep[s] = step + 1;

  const done = allFrozen || cr.growStep[s] > maxSteps || cr.cellCount[s] >= MAX_CELLS;
  // Dividing is over, but the body is not finished: it goes limp for a moment
  // and lets its springs push it into shape before that shape becomes its
  // resting form. See finishGrowth.
  if (done) cr.settleLeft[s] = w.cfg.dev.settleTicks;
  return done;
}

function argmaxType(out: Float32Array): number {
  let best: number = OUT.typeStructure;
  let bestV = out[OUT.typeStructure];
  if (out[OUT.typeMuscle] > bestV) {
    best = OUT.typeMuscle;
    bestV = out[OUT.typeMuscle];
  }
  if (out[OUT.typeMouth] > bestV) {
    best = OUT.typeMouth;
    bestV = out[OUT.typeMouth];
  }
  if (out[OUT.typeSensor] > bestV) best = OUT.typeSensor;
  return best - OUT.typeStructure + CellType.Structure;
}

/**
 * Attempt a division along `angle`, retrying at the configured angular offsets.
 *
 * The placement test runs at full spacing -- where the daughter will settle --
 * but the daughter is *born* pressed against its mother and pushed out by the
 * spring between them. That is what makes growth look like unfolding rather
 * than cells popping into existence at arm's length.
 */
function tryDivide(
  w: World,
  s: number,
  mother: number,
  angle: number,
  out: Float32Array,
): boolean {
  const cfg = w.cfg.dev;
  const spacing = w.cfg.physics.spacing;
  const c = w.cell;
  const base = cellBase(s);
  const n = w.cr.cellCount[s];
  const minDist = cfg.minPlacementFactor * spacing;
  const minDist2 = minDist * minDist;
  const springR = cfg.springRadiusFactor * spacing;

  for (let r = 0; r < cfg.retryAngles.length; r++) {
    const a = angle + cfg.retryAngles[r];
    const ux = Math.cos(a);
    const uy = Math.sin(a);
    const tx = c.x[mother] + ux * spacing;
    const ty = c.y[mother] + uy * spacing;

    let blocked = false;
    for (let k = base; k < base + n; k++) {
      const dx = c.x[k] - tx;
      const dy = c.y[k] - ty;
      if (dx * dx + dy * dy < minDist2) {
        blocked = true;
        break;
      }
    }
    if (blocked) continue;

    const child = addCell(
      w,
      s,
      c.x[mother] + ux * spacing * cfg.birthOffsetFactor,
      c.y[mother] + uy * spacing * cfg.birthOffsetFactor,
      a,
      c.type[mother],
      c.distSeed[mother] + 1,
      squash01(out[OUT.chemA]),
      squash01(out[OUT.chemB]),
      squash01(out[OUT.chemC]),
    );
    if (child < 0) return false;

    if (addSpring(w, s, mother, child, spacing) < 0) {
      // The mother's adjacency is full; the daughter would float free, and a
      // disconnected body is the one thing development may never produce.
      w.cr.cellCount[s] -= 1;
      c.alive[child] = 0;
      return false;
    }

    // Struts to everything else nearby, measured at the settled position so the
    // body is not born pre-strained.
    for (let k = base; k < base + n; k++) {
      if (k === mother) continue;
      const dx = c.x[k] - tx;
      const dy = c.y[k] - ty;
      const d2 = dx * dx + dy * dy;
      if (d2 <= springR * springR) addSpring(w, s, child, k, Math.sqrt(d2));
    }
    return true;
  }
  return false;
}

/**
 * Freeze rest lengths and mature the body.
 *
 * Rest lengths are re-read from the body's actual geometry, so whatever shape
 * development relaxed into is the shape the creature holds at rest. A body
 * frozen mid-shove would spend its whole life fighting itself.
 */
export function finishGrowth(w: World, s: number): void {
  const sp = w.spring;
  const spacing = w.cfg.physics.spacing;
  const lo = spacing * 0.55;
  const hi = spacing * 1.8;
  const sb = springBase(s);
  const se = sb + w.cr.springCount[s];
  for (let k = sb; k < se; k++) {
    let len = distance(w, sp.a[k], sp.b[k]);
    if (len < lo) len = lo;
    else if (len > hi) len = hi;
    sp.rest0[k] = len;
    sp.rest[k] = len;
  }
  mature(w, s);
}

/**
 * Advance one creature's development by one tick. Returns true once it matured.
 *
 * `settleLeft` carries three states and this is the only place that reads all
 * of them: -1 while cells are still dividing, a positive countdown of limp
 * relaxation ticks once they have stopped, and 0 once the shape has been frozen.
 * Anything that wants to watch a body grow -- the tick loop, or a gallery card
 * in the UI -- goes through here rather than reimplementing that, because a
 * second copy of a tri-state invariant is how it acquires a fourth state.
 */
export function growTick(w: World, s: number): boolean {
  const cr = w.cr;
  if (cr.stage[s] === Stage.Mature) return true;

  // Finished dividing: relax, then freeze the shape it relaxed into.
  if (cr.settleLeft[s] >= 0) {
    if (--cr.settleLeft[s] <= 0) {
      cr.settleLeft[s] = 0;
      finishGrowth(w, s);
      return true;
    }
    return false;
  }

  if (++cr.growTimer[s] < w.cfg.dev.ticksPerGrowthStep) return false;
  cr.growTimer[s] = 0;
  growthStep(w, s);
  return false;
}

/**
 * Run development to completion with no animation delay.
 *
 * Used by tests, by the immigrant filter, and by headless runs. It is the same
 * code path the animated version uses -- the only difference is that nobody is
 * watching, so we do not wait between steps.
 */
export function growToMaturity(w: World, s: number, engine: { step(w: World): void }): void {
  const ticks = w.cfg.dev.ticksPerGrowthStep;
  let guard = w.cfg.genome.maxSteps[1] + 2;
  while (guard-- > 0) {
    if (growthStep(w, s)) break;
    for (let t = 0; t < ticks; t++) engine.step(w);
  }
  for (let t = 0; t < w.cfg.dev.settleTicks; t++) engine.step(w);
  finishGrowth(w, s);
  w.cr.settleLeft[s] = 0;
}

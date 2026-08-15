/**
 * Sensing and steering, v0.
 *
 * Deliberately a hack, and marked as one: a global rule finds the nearest food
 * and biases left-vs-right muscle amplitude through the `steer` gene. The
 * intended eventual version grows sensor->muscle wiring through the same
 * developmental process that grows the body, which would make this file
 * disappear. Until then the wiring is hardcoded and only its *gain* is evolved
 * -- including its sign, so a lineage has to discover which way to turn.
 *
 * Cost control: each creature senses once every `interval` ticks, staggered by
 * id, so the food query load is spread evenly instead of spiking.
 */

import { CellType } from '../config.ts';
import { wrapDelta } from '../core/toroid.ts';
import { nearestFood } from './food.ts';
import { G, cellBase, scalarBase } from './types.ts';
import type { World } from './types.ts';

export function senseAll(w: World): void {
  const cr = w.cr;
  const c = w.cell;
  const cfg = w.cfg.sense;
  const W = w.cfg.world.width;
  const H = w.cfg.world.height;
  const interval = cfg.interval;
  const phase = w.tick % interval;

  for (let a = 0; a < w.activeCount; a++) {
    const s = w.active[a];
    if (cr.id[s] % interval !== phase) continue;
    const nSensors = cr.nSensor[s];
    if (nSensors === 0) {
      cr.turn[s] = 0;
      cr.hasTarget[s] = 0;
      continue;
    }

    // Sensors look from their own centroid, not the body's: a creature with all
    // its sensors on one stalk sees from the stalk.
    const base = cellBase(s);
    const end = base + cr.cellCount[s];
    let sx = 0;
    let sy = 0;
    for (let i = base; i < end; i++) {
      if (c.type[i] !== CellType.Sensor) continue;
      sx += c.x[i];
      sy += c.y[i];
    }
    const ex = sx / nSensors;
    const ey = sy / nSensors;

    const range = cfg.rangeBase + cfg.rangePerSensor * nSensors;
    const f = nearestFood(w, ex, ey, range);
    if (f < 0) {
      cr.turn[s] = 0;
      cr.hasTarget[s] = 0;
      continue;
    }

    const tx = w.food.x[f];
    const ty = w.food.y[f];
    cr.targetX[s] = tx;
    cr.targetY[s] = ty;
    cr.hasTarget[s] = 1;

    // Forward is seed-cell-to-centroid, i.e. the body points where its head is.
    const seed = cr.seedCell[s];
    let fx = c.x[seed] - cr.cx[s];
    let fy = c.y[seed] - cr.cy[s];
    const fm = Math.sqrt(fx * fx + fy * fy);
    if (fm < 1e-4) {
      cr.turn[s] = 0;
      continue;
    }
    fx /= fm;
    fy /= fm;

    let dx = wrapDelta(tx - ex, W);
    let dy = wrapDelta(ty - ey, H);
    const dm = Math.sqrt(dx * dx + dy * dy);
    if (dm < 1e-4) {
      cr.turn[s] = 0;
      continue;
    }
    dx /= dm;
    dy /= dm;

    const cross = fx * dy - fy * dx;
    let turn = cross * w.scalars[scalarBase(s) + G.steer];
    if (turn > 1) turn = 1;
    else if (turn < -1) turn = -1;
    cr.turn[s] = turn;
  }
}

/**
 * Update the per-creature "approach" statistic: px per tick moved toward the
 * currently sensed food, exponentially smoothed.
 *
 * This is a *measurement of* the population, never an input to it. Nothing in
 * the simulation reads it. It exists so the headless runner can show whether
 * directed swimming is emerging, which is the whole question the project asks.
 */
export function updateMotion(w: World, s: number, prevCx: number, prevCy: number): void {
  const cr = w.cr;
  const W = w.cfg.world.width;
  const H = w.cfg.world.height;

  const mx = wrapDelta(cr.cx[s] - prevCx, W);
  const my = wrapDelta(cr.cy[s] - prevCy, H);
  cr.speed[s] += (Math.sqrt(mx * mx + my * my) - cr.speed[s]) * 0.01;

  if (!cr.hasTarget[s]) return;
  const tx = cr.targetX[s];
  const ty = cr.targetY[s];
  const before = Math.hypot(wrapDelta(tx - prevCx, W), wrapDelta(ty - prevCy, H));
  const after = Math.hypot(wrapDelta(tx - cr.cx[s], W), wrapDelta(ty - cr.cy[s], H));
  const gained = before - after;
  cr.approach[s] += (gained - cr.approach[s]) * 0.01;
}

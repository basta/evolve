/**
 * CPU physics engine: Verlet integration, a Jacobi spring solver, muscle
 * oscillation, and anisotropic fluid drag.
 *
 * Two structural choices are load-bearing and deliberate:
 *
 * 1. The solver is Jacobi, not Gauss-Seidel. Every correction in a pass is
 *    computed from the same input state and applied together, and cells GATHER
 *    their corrections from an incident-spring table rather than springs
 *    scattering into cells. That is the shape a GPU (or a rayon-parallel Rust
 *    port) can run unchanged -- and doing it now means a port cannot silently
 *    alter the dynamics that every tuned constant depends on.
 *
 * 2. Drag removes only the velocity component PERPENDICULAR to each spring
 *    axis. A body sliding along its own length is barely resisted; a body
 *    flapping sideways is. That asymmetry is the entire reason a traveling
 *    bending wave produces forward thrust instead of just stirring water.
 */

import { MAX_NEIGHBORS } from '../config.ts';
import { fastSin } from '../core/lut.ts';
import { contactPass } from './contact.ts';
import type { Engine } from './engine.ts';
import { G, cellBase, refreshActive, scalarBase, springBase } from './types.ts';
import type { World } from './types.ts';
import { Stage } from '../config.ts';

export class CpuEngine implements Engine {
  readonly name = 'cpu';

  step(w: World): void {
    // Physics owns the clock: `tick` is the phase argument of every muscle, so
    // exactly one place may advance it.
    w.tick++;
    refreshActive(w);
    integrate(w);
    updateMuscles(w);
    const passes = w.cfg.physics.solverPasses;
    for (let p = 0; p < passes; p++) {
      // Only the final pass needs to leave the spring axes behind for drag.
      springPass(w, p === passes - 1);
      gatherPass(w);
    }
    dragPass(w);
    wrapBodies(w);
    // Last, because it works on whole bodies and their centroids, which is what
    // wrapBodies has just finished computing. Its own displacement can leave a
    // body a pixel or so outside the world; the next tick's wrap takes it back.
    contactPass(w);
  }
}

/** Verlet: x' = x + (x - px) * damping. No gravity; this is water seen from above. */
function integrate(w: World): void {
  const { x, y, px, py } = w.cell;
  const active = w.active;
  const n = w.activeCount;
  const count = w.cr.cellCount;
  const damping = w.cfg.physics.damping;

  for (let a = 0; a < n; a++) {
    const s = active[a];
    const base = cellBase(s);
    const end = base + count[s];
    for (let i = base; i < end; i++) {
      const cx = x[i];
      const cy = y[i];
      const vx = (cx - px[i]) * damping;
      const vy = (cy - py[i]) * damping;
      px[i] = cx;
      py[i] = cy;
      x[i] = cx + vx;
      y[i] = cy + vy;
    }
  }
}

/**
 * Muscle rest lengths for this tick.
 *
 *   rest = rest0 * (1 + amp * steerMod * sin(freq*t + distSeed*phase))
 *
 * Note the deviation from the brief, which wrote `SPACING * (1 + ...)`: struts
 * between diagonal neighbours are naturally ~1.4x spacing, and driving their
 * rest length to SPACING would crush every body regardless of its genome. The
 * proportional form is identical for ordinary body springs (rest0 == spacing)
 * and well-behaved for the rest.
 *
 * The traveling wave comes from `distSeed`, the graph distance from the seed
 * cell. In a body whose two flanks sit at different graph distances, the flanks
 * oscillate out of phase and the body bends -- which is exactly what the drag
 * model converts into thrust. Bodies with symmetric graph distance merely pulse,
 * go nowhere, and starve. No fitness function is involved in that; it falls out
 * of the physics.
 */
function updateMuscles(w: World): void {
  const sp = w.spring;
  const cr = w.cr;
  const scalars = w.scalars;
  const active = w.active;
  const n = w.activeCount;
  const t = w.tick;
  const turnClamp = w.cfg.sense.turnClamp;

  for (let a = 0; a < n; a++) {
    const s = active[a];
    const base = springBase(s);
    const end = base + cr.springCount[s];

    if (cr.stage[s] !== Stage.Mature) {
      // A developing body is limp: it unfolds under spring forces alone.
      for (let k = base; k < end; k++) sp.rest[k] = sp.rest0[k];
      continue;
    }

    const gb = scalarBase(s);
    const freq = scalars[gb + G.freq];
    const amp = scalars[gb + G.amp];
    const phase = scalars[gb + G.phase];
    const turn = cr.turn[s];
    const wt = freq * t;
    const curve = w.cfg.sense.steerCurve;

    for (let k = base; k < end; k++) {
      if (!sp.muscle[k]) {
        sp.rest[k] = sp.rest0[k];
        continue;
      }
      let bias = turn * sp.side[k];
      if (bias > turnClamp) bias = turnClamp;
      else if (bias < -turnClamp) bias = -turnClamp;
      const wave = fastSin(wt + sp.distSeed[k] * phase);
      // Traveling wave plus a static bend: one flank held short, the other
      // long, so the body swims along an arc.
      sp.rest[k] = sp.rest0[k] * (1 + amp * wave - curve * bias);
    }
  }
}

/**
 * Per-spring: measure the axis and deposit each endpoint's share of the
 * correction directly into that endpoint's adjacency slot.
 *
 * Writing per slot (rather than per spring, to be looked up again by index)
 * costs one extra store here and turns the gather below into a contiguous
 * sweep. It also removes the "am I endpoint a or b?" branch from the inner
 * loop: the sign is baked in at deposit time.
 */
function springPass(w: World, writeAxis: boolean): void {
  const { x, y, corrX, corrY, axisX, axisY } = w.cell;
  const sp = w.spring;
  const active = w.active;
  const n = w.activeCount;
  const count = w.cr.springCount;

  for (let a = 0; a < n; a++) {
    const s = active[a];
    const base = springBase(s);
    const end = base + count[s];
    for (let k = base; k < end; k++) {
      const ia = sp.a[k];
      const ib = sp.b[k];
      let dx = x[ib] - x[ia];
      let dy = y[ib] - y[ia];
      let len2 = dx * dx + dy * dy;
      if (len2 < 1e-12) {
        // Degenerate overlap: nudge along a fixed axis rather than dividing by ~0.
        dx = 1e-3;
        dy = 0;
        len2 = 1e-6;
      }
      const len = Math.sqrt(len2);
      const inv = 1 / len;
      const nx = dx * inv;
      const ny = dy * inv;
      // Half the error each, before per-cell mass splitting in the gather.
      const err = (len - sp.rest[k]) * 0.5;
      const ex = err * nx;
      const ey = err * ny;

      const sa = ia * MAX_NEIGHBORS + sp.slotA[k];
      const sb = ib * MAX_NEIGHBORS + sp.slotB[k];
      // Endpoint a is pulled along +axis when the spring is stretched.
      corrX[sa] = ex;
      corrY[sa] = ey;
      corrX[sb] = -ex;
      corrY[sb] = -ey;
      if (writeAxis) {
        axisX[sa] = nx;
        axisY[sa] = ny;
        axisX[sb] = nx;
        axisY[sb] = ny;
      }
    }
  }
}

/** Per-cell: gather corrections from incident springs and apply them at once. */
function gatherPass(w: World): void {
  const { x, y, deg, corrX, corrY } = w.cell;
  const active = w.active;
  const n = w.activeCount;
  const count = w.cr.cellCount;
  const stiffness = w.cfg.physics.stiffness;

  for (let a = 0; a < n; a++) {
    const s = active[a];
    const base = cellBase(s);
    const end = base + count[s];
    for (let i = base; i < end; i++) {
      const d = deg[i];
      if (d === 0) continue;
      let sx = 0;
      let sy = 0;
      const nb = i * MAX_NEIGHBORS;
      for (let k = nb; k < nb + d; k++) {
        sx += corrX[k];
        sy += corrY[k];
      }
      // Mass splitting: a cell shared by many springs must not over-apply.
      const scale = stiffness / d;
      x[i] += sx * scale;
      y[i] += sy * scale;
    }
  }
}

/**
 * Anisotropic fluid drag. For each cell, gather over its incident springs and
 * remove a fraction of the velocity component perpendicular to each axis.
 *
 * A cell with several springs accumulates drag from each, matching the brief's
 * "per spring, applied to both endpoints"; the total is clamped so drag can
 * never reverse a cell's motion.
 */
function dragPass(w: World): void {
  const { x, y, px, py, nbr, deg, axisX, axisY } = w.cell;
  const sp = w.spring;
  const active = w.active;
  const n = w.activeCount;
  const count = w.cr.cellCount;
  const drag = w.cfg.physics.perpDrag;
  const maxFrac = w.cfg.physics.maxDragFraction;
  const aniso = w.cfg.physics.anisotropic;

  for (let a = 0; a < n; a++) {
    const s = active[a];
    const base = cellBase(s);
    const end = base + count[s];
    for (let i = base; i < end; i++) {
      const vx = x[i] - px[i];
      const vy = y[i] - py[i];
      const d = deg[i];
      if (d === 0) continue;
      let dvx = 0;
      let dvy = 0;
      let nSurf = 0;
      const nb = i * MAX_NEIGHBORS;
      for (let k = 0; k < d; k++) {
        if (!sp.surface[nbr[nb + k]]) continue; // buried springs never touch water
        nSurf++;
        const nx = axisX[nb + k];
        const ny = axisY[nb + k];
        const dot = vx * nx + vy * ny;
        dvx -= drag * (vx - dot * nx);
        dvy -= drag * (vy - dot * ny);
      }
      if (!aniso) {
        // Control condition: identical total damping, no directional
        // preference. Used by the swim test to show that thrust comes from the
        // anisotropy and not from some other quirk of the integrator.
        dvx = -drag * nSurf * vx;
        dvy = -drag * nSurf * vy;
      }
      const m2 = dvx * dvx + dvy * dvy;
      const v2 = vx * vx + vy * vy;
      const lim2 = maxFrac * maxFrac * v2;
      if (m2 > lim2 && m2 > 0) {
        const k = Math.sqrt(lim2 / m2);
        dvx *= k;
        dvy *= k;
      }
      px[i] = x[i] - (vx + dvx);
      py[i] = y[i] - (vy + dvy);
    }
  }
}

/**
 * Recompute centroids and wrap whole bodies across the torus.
 *
 * Wrapping the body as a unit (rather than each cell) is what lets every
 * intra-body computation ignore the seam entirely.
 */
function wrapBodies(w: World): void {
  const { x, y, px, py } = w.cell;
  const cr = w.cr;
  const active = w.active;
  const n = w.activeCount;
  const W = w.cfg.world.width;
  const H = w.cfg.world.height;

  for (let a = 0; a < n; a++) {
    const s = active[a];
    const base = cellBase(s);
    const cnt = cr.cellCount[s];
    if (cnt === 0) continue;
    const end = base + cnt;
    let sx = 0;
    let sy = 0;
    for (let i = base; i < end; i++) {
      sx += x[i];
      sy += y[i];
    }
    let cx = sx / cnt;
    let cy = sy / cnt;

    let shiftX = 0;
    let shiftY = 0;
    if (cx < 0) shiftX = W * Math.ceil(-cx / W);
    else if (cx >= W) shiftX = -W * Math.floor(cx / W);
    if (cy < 0) shiftY = H * Math.ceil(-cy / H);
    else if (cy >= H) shiftY = -H * Math.floor(cy / H);

    if (shiftX !== 0 || shiftY !== 0) {
      for (let i = base; i < end; i++) {
        x[i] += shiftX;
        y[i] += shiftY;
        px[i] += shiftX;
        py[i] += shiftY;
      }
      cx += shiftX;
      cy += shiftY;
    }
    cr.cx[s] = cx;
    cr.cy[s] = cy;
  }
}

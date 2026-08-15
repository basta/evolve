/**
 * The hand-built swimmer.
 *
 * Milestone 1 exists to validate the drag model before any evolution does, so
 * this creature is built by hand with no genome behind it: a two-row ladder of
 * muscle cells whose flanks sit one graph-step apart from the seed.
 *
 * That one-step offset is the whole trick, and it is the same trick grown
 * bodies use. Muscle phase is `distSeed * phase`, so the top flank and the
 * bottom flank oscillate out of phase, each segment bends, and the bend
 * propagates down the body as a traveling wave. Anisotropic drag turns that
 * wave into forward thrust. Set `phase` to zero and the body merely pulses in
 * place -- which is exactly what most random genomes will do.
 */

import { CellType } from '../config.ts';
import type { World } from './types.ts';
import { G, scalarBase } from './types.ts';
import { addCell, addSpring, allocCreature, mature } from './body.ts';

export interface LabSwimmerOptions {
  columns?: number;
  freq?: number;
  amp?: number;
  phase?: number;
  steer?: number;
  /** Body heading in radians; the ladder is laid out along this axis. */
  heading?: number;
}

/** Gait chosen by sweeping freq x amp x phase for net displacement subject to
 *  swimming straight (net/path > 0.85) and holding shape (max strain < 0.2).
 *  Measured: 227 px in 900 ticks, straightness 0.95. */
export const LAB_DEFAULTS: Required<Omit<LabSwimmerOptions, 'heading'>> = {
  columns: 6,
  freq: 0.26,
  amp: 0.3,
  phase: 2.0,
  steer: 0,
};

/**
 * Build a mature ladder swimmer centred on (cx, cy). Returns its creature slot,
 * or -1 if the world is full.
 */
export function buildLabSwimmer(
  w: World,
  cx: number,
  cy: number,
  opts: LabSwimmerOptions = {},
): number {
  const o = { ...LAB_DEFAULTS, heading: 0, ...opts };
  const spacing = w.cfg.physics.spacing;
  const cols = o.columns;

  const s = allocCreature(w, w.nextId++, 0, -1);
  if (s < 0) return -1;

  const ch = Math.cos(o.heading);
  const sh = Math.sin(o.heading);
  const originX = cx - ((cols - 1) * spacing) / 2;
  const originY = cy;
  // Local (u along the body, v across it) -> world, so the ladder can be laid
  // out at any heading without duplicating the wiring code.
  const place = (u: number, v: number): [number, number] => [
    originX + u * ch - v * sh,
    originY + u * sh + v * ch,
  ];

  const top: number[] = [];
  const bottom: number[] = [];
  for (let j = 0; j < cols; j++) {
    // Column 0 is the head: a mouth on top, structure below. Everything behind
    // it is muscle, so every spring in the tail is an actuator.
    const topType = j === 0 ? CellType.Mouth : CellType.Muscle;
    const botType = j === 0 ? CellType.Structure : CellType.Muscle;
    const [tx, ty] = place(j * spacing, -spacing * 0.5);
    const [bx, by] = place(j * spacing, spacing * 0.5);
    // Lineage distance, as development would assign it: the top row is a chain
    // from the seed, and each bottom cell buds off the top cell beside it.
    top.push(addCell(w, s, tx, ty, o.heading, topType, j, 1, 0, 0));
    bottom.push(addCell(w, s, bx, by, o.heading, botType, j + 1, 0, 1, 0));
  }
  w.cr.seedCell[s] = top[0];

  const diag = spacing * Math.SQRT2;
  for (let j = 0; j < cols; j++) {
    addSpring(w, s, top[j], bottom[j], spacing); // rung
    if (j + 1 < cols) {
      addSpring(w, s, top[j], top[j + 1], spacing);
      addSpring(w, s, bottom[j], bottom[j + 1], spacing);
      addSpring(w, s, top[j], bottom[j + 1], diag);
      addSpring(w, s, bottom[j], top[j + 1], diag);
    }
  }

  const gb = scalarBase(s);
  w.scalars[gb + G.freq] = o.freq;
  w.scalars[gb + G.amp] = o.amp;
  w.scalars[gb + G.phase] = o.phase;
  w.scalars[gb + G.steer] = o.steer;
  w.scalars[gb + G.repThreshold] = 1e9; // the lab creature never reproduces
  w.scalars[gb + G.maxSteps] = 0;
  w.scalars[gb + G.hue] = 190;

  w.cr.hue[s] = 190;
  w.cr.energy[s] = 1e9; // and never starves
  mature(w, s);
  return s;
}

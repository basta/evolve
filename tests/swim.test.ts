/**
 * Milestone 1's gate: the anisotropic drag model, and nothing else, is what
 * turns muscle oscillation into locomotion.
 *
 * If someone "simplifies" the drag pass later -- damping whole velocities,
 * applying drag to internal springs, dropping the surface test -- these
 * assertions fail loudly instead of the ecosystem quietly failing to evolve.
 */

import { describe, expect, it } from 'vitest';
import { configWith } from '../src/config.ts';
import { createWorld, springBase } from '../src/sim/types.ts';
import type { World } from '../src/sim/types.ts';
import { CpuEngine } from '../src/sim/physics.ts';
import { LAB_DEFAULTS, buildLabSwimmer } from '../src/sim/lab.ts';
import type { LabSwimmerOptions } from '../src/sim/lab.ts';

const SETTLE = 120;
const TICKS = 900; // 15 seconds of simulated time

interface Trial {
  net: number;
  path: number;
  straightness: number;
  maxStrain: number;
  world: World;
  slot: number;
}

function swim(opts: LabSwimmerOptions = {}, anisotropic = true, ticks = TICKS): Trial {
  // A big world so nothing wraps mid-trial, and coordinates near the origin so
  // float32 resolution stays far below the displacements we measure.
  const cfg = configWith({
    world: { width: 8000, height: 8000, maxCreatures: 4 },
    physics: { anisotropic },
  });
  const w = createWorld(cfg);
  const s = buildLabSwimmer(w, 4000, 4000, opts);
  const eng = new CpuEngine();
  for (let i = 0; i < SETTLE; i++) eng.step(w);

  const x0 = w.cr.cx[s];
  const y0 = w.cr.cy[s];
  let px = x0;
  let py = y0;
  let path = 0;
  let maxStrain = 0;
  for (let i = 0; i < ticks; i++) {
    eng.step(w);
    path += Math.hypot(w.cr.cx[s] - px, w.cr.cy[s] - py);
    px = w.cr.cx[s];
    py = w.cr.cy[s];
    if (i % 7 === 0) {
      const sb = springBase(s);
      for (let k = sb; k < sb + w.cr.springCount[s]; k++) {
        const a = w.spring.a[k];
        const b = w.spring.b[k];
        const len = Math.hypot(w.cell.x[b] - w.cell.x[a], w.cell.y[b] - w.cell.y[a]);
        const strain = Math.abs(len - w.spring.rest[k]) / w.spring.rest0[k];
        if (strain > maxStrain) maxStrain = strain;
      }
    }
  }
  const net = Math.hypot(px - x0, py - y0);
  return { net, path, straightness: path > 0 ? net / path : 0, maxStrain, world: w, slot: s };
}

describe('hand-built swimmer', () => {
  it('swims a long way in a straight line', () => {
    const r = swim();
    // Tuned gait measures ~227px / straightness 0.95; the margins here are wide
    // enough to survive incidental retuning but not a broken drag model.
    expect(r.net).toBeGreaterThan(120);
    expect(r.straightness).toBeGreaterThan(0.8);
  });

  it('goes nowhere when drag is isotropic, at the identical gait', () => {
    const aniso = swim();
    const iso = swim({}, false);
    // It still wriggles (path > 0) -- it just cannot convert wriggling into
    // travel without a directional preference in the fluid.
    expect(iso.path).toBeGreaterThan(1);
    expect(iso.net).toBeLessThan(aniso.net / 20);
  });

  it('goes nowhere without muscle amplitude', () => {
    const r = swim({ amp: 0 });
    expect(r.net).toBeLessThan(1);
  });

  it('goes nowhere without a phase gradient (pulsing is not swimming)', () => {
    // With phase = 0 every muscle contracts in unison: the body breathes rather
    // than undulating, and a breathing body has no preferred direction.
    const wave = swim();
    const pulse = swim({ phase: 0 });
    expect(pulse.net).toBeLessThan(wave.net / 4);
  });

  it('holds its shape under muscle load', () => {
    const r = swim();
    expect(r.maxStrain).toBeLessThan(0.25);
  });

  it('swims the same distance whatever direction it is pointed', () => {
    const a = swim({ heading: 0 });
    const b = swim({ heading: 1.0 });
    const c = swim({ heading: -2.3 });
    expect(b.net).toBeCloseTo(a.net, 0);
    expect(c.net).toBeCloseTo(a.net, 0);
  });

  it('only puts drag on the body outline', () => {
    const { world, slot } = swim({}, true, 1);
    const sb = springBase(slot);
    const n = world.cr.springCount[slot];
    let surface = 0;
    for (let k = sb; k < sb + n; k++) surface += world.spring.surface[k];
    // A 6-column ladder: 2 rails of 5 springs plus the 2 end rungs.
    expect(surface).toBe(12);
    expect(n).toBe(26);
  });

  it('is reproducible tick for tick', () => {
    const a = swim();
    const b = swim();
    expect(a.net).toBe(b.net);
    expect(a.path).toBe(b.path);
  });

  it('uses a gait inside the range genomes can express', () => {
    const g = configWith({}).genome;
    expect(LAB_DEFAULTS.freq).toBeGreaterThanOrEqual(g.freq[0]);
    expect(LAB_DEFAULTS.freq).toBeLessThanOrEqual(g.freq[1]);
    expect(LAB_DEFAULTS.amp).toBeLessThanOrEqual(g.amp[1]);
    expect(LAB_DEFAULTS.phase).toBeLessThanOrEqual(g.phase[1]);
  });
});

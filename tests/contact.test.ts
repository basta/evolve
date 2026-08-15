/**
 * Bodies take up space.
 *
 * The pass is an approximation on purpose -- bodies meet as bounding circles --
 * so what is worth pinning is not how far anything moves but the properties the
 * approximation must not lose: overlaps shrink, separated bodies are left alone,
 * momentum is not invented, and turning it off restores the old world exactly.
 */

import { describe, expect, it } from 'vitest';
import { CellType, Stage, configWith, defaultConfig } from '../src/config.ts';
import { addCell, addSpring, allocCreature, mature } from '../src/sim/body.ts';
import { CpuEngine } from '../src/sim/physics.ts';
import { Sim } from '../src/sim/world.ts';
import { cellBase, createWorld } from '../src/sim/types.ts';
import type { World } from '../src/sim/types.ts';
import type { DeepPartial } from '../src/config.ts';
import type { Config } from '../src/config.ts';

/** Two four-cell squares, `gap` px apart centre to centre. Each has a bounding
 *  radius of about 9px, so anything under ~19px apart is an overlap. */
function twoBodies(gap: number, over: DeepPartial<Config> = {}): { w: World; a: number; b: number } {
  const w = createWorld(
    configWith({
      world: { width: 4000, height: 4000, maxCreatures: 4 },
      food: { cap: 10 },
      ...over,
    }),
  );
  const a = square(w, 2000, 2000);
  const b = square(w, 2000 + gap, 2000);
  return { w, a, b };
}

function square(w: World, cx: number, cy: number): number {
  const s = allocCreature(w, w.nextId++, 0, -1);
  const d = w.cfg.physics.spacing;
  const c0 = addCell(w, s, cx - d / 2, cy - d / 2, 0, CellType.Structure, 0, 1, 0, 0);
  const c1 = addCell(w, s, cx + d / 2, cy - d / 2, 0, CellType.Structure, 1, 0, 1, 0);
  const c2 = addCell(w, s, cx + d / 2, cy + d / 2, 0, CellType.Structure, 1, 0, 1, 0);
  const c3 = addCell(w, s, cx - d / 2, cy + d / 2, 0, CellType.Structure, 1, 0, 1, 0);
  w.cr.seedCell[s] = c0;
  addSpring(w, s, c0, c1, d);
  addSpring(w, s, c1, c2, d);
  addSpring(w, s, c2, c3, d);
  addSpring(w, s, c3, c0, d);
  addSpring(w, s, c0, c2, d * Math.SQRT2);
  addSpring(w, s, c1, c3, d * Math.SQRT2);
  mature(w, s);
  return s;
}

const sep = (w: World, a: number, b: number): number =>
  Math.hypot(w.cr.cx[b] - w.cr.cx[a], w.cr.cy[b] - w.cr.cy[a]);

describe('contact', () => {
  it('pushes overlapping bodies apart', () => {
    const { w, a, b } = twoBodies(6);
    const engine = new CpuEngine();
    const before = sep(w, a, b);
    for (let i = 0; i < 200; i++) engine.step(w);
    expect(sep(w, a, b)).toBeGreaterThan(before);
  });

  it('separates them to their combined radii and then stops', () => {
    const { w, a, b } = twoBodies(6);
    const engine = new CpuEngine();
    for (let i = 0; i < 600; i++) engine.step(w);
    const want = w.cr.radius[a] + w.cr.radius[b] + w.cfg.contact.pad;
    // Overlap is removed a fraction at a time, so it approaches the contact
    // distance from below and must not shoot past it.
    expect(sep(w, a, b)).toBeGreaterThan(want * 0.95);
    expect(sep(w, a, b)).toBeLessThan(want * 1.05);
  });

  it('leaves bodies that are not touching exactly where they were', () => {
    const { w, a, b } = twoBodies(200);
    const engine = new CpuEngine();
    const ax = w.cr.cx[a];
    const bx = w.cr.cx[b];
    for (let i = 0; i < 100; i++) engine.step(w);
    expect(w.cr.cx[a]).toBeCloseTo(ax, 6);
    expect(w.cr.cx[b]).toBeCloseTo(bx, 6);
  });

  it('separates without injecting velocity', () => {
    const { w, a, b } = twoBodies(6);
    const engine = new CpuEngine();
    engine.step(w);
    // A body at rest that has just been pushed out of an overlap must still be
    // at rest: contact moves x and px together, so it displaces rather than
    // kicks. Anything else would make an overlap a source of energy.
    for (const s of [a, b]) {
      const base = cellBase(s);
      for (let i = base; i < base + w.cr.cellCount[s]; i++) {
        expect(Math.abs(w.cell.x[i] - w.cell.px[i])).toBeLessThan(1e-3);
      }
    }
  });

  it('moves the small body further than the large one', () => {
    const w = createWorld(
      configWith({ world: { width: 4000, height: 4000, maxCreatures: 4 }, food: { cap: 10 } }),
    );
    const small = square(w, 2000, 2000);
    const big = square(w, 2012, 2000);
    const sx = w.cr.cx[small];
    const bx = w.cr.cx[big];
    // Same shape, but one is declared to be four times the mass.
    w.cr.cellCount[small] = 1;
    w.cr.cellCount[big] = 4;
    const engine = new CpuEngine();
    for (let i = 0; i < 40; i++) engine.step(w);
    expect(Math.abs(w.cr.cx[small] - sx)).toBeGreaterThan(Math.abs(w.cr.cx[big] - bx));
  });

  it('does nothing at all at strength 0', () => {
    const { w, a, b } = twoBodies(6, { contact: { strength: 0 } });
    const engine = new CpuEngine();
    const before = sep(w, a, b);
    for (let i = 0; i < 200; i++) engine.step(w);
    // Bodies pass through each other exactly as they did before contact
    // existed, which is what the strength-0 escape hatch is for.
    expect(sep(w, a, b)).toBeCloseTo(before, 6);
  });

  it('survives two bodies at exactly the same point', () => {
    const { w, a, b } = twoBodies(0);
    const engine = new CpuEngine();
    for (let i = 0; i < 200; i++) engine.step(w);
    expect(Number.isFinite(w.cr.cx[a])).toBe(true);
    expect(Number.isFinite(w.cr.cx[b])).toBe(true);
    expect(sep(w, a, b)).toBeGreaterThan(w.cr.radius[a]);
  });

  it('ignores bodies that are still developing', () => {
    const { w, a, b } = twoBodies(6);
    w.cr.stage[b] = Stage.Growing; // limp, and no bounding radius yet
    const engine = new CpuEngine();
    const before = sep(w, a, b);
    for (let i = 0; i < 100; i++) engine.step(w);
    expect(sep(w, a, b)).toBeCloseTo(before, 6);
  });

  it('runs on the configured interval and not otherwise', () => {
    const { w, a, b } = twoBodies(6, { contact: { interval: 10 } });
    const engine = new CpuEngine();
    let moved = 0;
    for (let i = 0; i < 100; i++) {
      const before = sep(w, a, b);
      engine.step(w);
      if (Math.abs(sep(w, a, b) - before) > 1e-4) moved++;
    }
    expect(moved).toBe(10);
  });

  it('keeps a crowded population from stacking up', () => {
    // Bodies keep swimming into each other between passes, and a creature that
    // matured inside a neighbour starts deep in an overlap, so the honest
    // measure is not that overlap reaches zero -- it is how much of it survives
    // compared with a world where nothing pushes at all.
    const loose = meanOverlap(0.5);
    const stacked = meanOverlap(0);
    expect(loose).toBeLessThan(stacked / 4);
    // And in absolute terms: less than half a cell spacing of mean overlap
    // between bodies whose radii are several spacings each.
    expect(loose).toBeLessThan(defaultConfig().physics.spacing / 2);
  });
});

/** Mean overlap between touching mature bodies in a deliberately crowded world,
 *  averaged over the run rather than sampled once: a single instant catches
 *  whatever creature happens to be squeezing out of a neighbour just then. */
function meanOverlap(strength: number): number {
  const sim = new Sim(
    configWith({
      world: { width: 900, height: 900, maxCreatures: 40, minPopulation: 40, seed: 11 },
      food: { cap: 200, ratePerSecond: 20 },
      contact: { strength },
    }),
  );
  sim.bootstrap(40);
  sim.run(1000); // let the founders finish developing
  const w = sim.world;

  let total = 0;
  let samples = 0;
  for (let t = 0; t < 6000; t += 50) {
    sim.run(50);
    let sum = 0;
    let pairs = 0;
    for (let i = 0; i < w.activeCount; i++) {
      for (let j = i + 1; j < w.activeCount; j++) {
        const s = w.active[i];
        const u = w.active[j];
        if (w.cr.stage[s] !== Stage.Mature || w.cr.stage[u] !== Stage.Mature) continue;
        const d = Math.hypot(w.cr.cx[u] - w.cr.cx[s], w.cr.cy[u] - w.cr.cy[s]);
        const over = w.cr.radius[s] + w.cr.radius[u] - d;
        if (over <= 0) continue;
        sum += over;
        pairs++;
      }
    }
    total += pairs > 0 ? sum / pairs : 0;
    samples++;
  }
  return total / samples;
}

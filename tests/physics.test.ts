import { describe, expect, it } from 'vitest';
import { CellType, configWith } from '../src/config.ts';
import { addCell, addSpring, allocCreature, mature } from '../src/sim/body.ts';
import { CpuEngine } from '../src/sim/physics.ts';
import { createWorld, springBase } from '../src/sim/types.ts';
import type { World } from '../src/sim/types.ts';
import { wrapDelta } from '../src/core/toroid.ts';

function twoCellWorld(gap: number): { w: World; a: number; b: number; s: number } {
  const w = createWorld(
    configWith({ world: { width: 4000, height: 4000, maxCreatures: 4 }, food: { cap: 10 } }),
  );
  const s = allocCreature(w, 1, 0, -1);
  const spacing = w.cfg.physics.spacing;
  const a = addCell(w, s, 2000, 2000, 0, CellType.Structure, 0, 1, 0, 0);
  const b = addCell(w, s, 2000 + gap, 2000, 0, CellType.Structure, 1, 0, 1, 0);
  w.cr.seedCell[s] = a;
  addSpring(w, s, a, b, spacing);
  mature(w, s);
  return { w, a, b, s };
}

describe('spring solver', () => {
  it('pulls a stretched spring back to its rest length', () => {
    const { w, a, b } = twoCellWorld(30);
    const engine = new CpuEngine();
    for (let i = 0; i < 400; i++) engine.step(w);
    const len = Math.abs(w.cell.x[b] - w.cell.x[a]);
    expect(len).toBeCloseTo(w.cfg.physics.spacing, 1);
  });

  it('pushes a compressed spring back out to its rest length', () => {
    const { w, a, b } = twoCellWorld(3);
    const engine = new CpuEngine();
    for (let i = 0; i < 400; i++) engine.step(w);
    const len = Math.abs(w.cell.x[b] - w.cell.x[a]);
    expect(len).toBeCloseTo(w.cfg.physics.spacing, 1);
  });

  it('conserves the centre of mass of a free pair', () => {
    const { w, a, b } = twoCellWorld(30);
    const before = (w.cell.x[a] + w.cell.x[b]) / 2;
    const engine = new CpuEngine();
    for (let i = 0; i < 400; i++) engine.step(w);
    const after = (w.cell.x[a] + w.cell.x[b]) / 2;
    // Nothing pushes on the pair from outside, so the midpoint must not drift.
    expect(after).toBeCloseTo(before, 3);
  });

  it('does not blow up when two cells start on top of each other', () => {
    const { w, a, b } = twoCellWorld(0);
    const engine = new CpuEngine();
    for (let i = 0; i < 200; i++) engine.step(w);
    expect(Number.isFinite(w.cell.x[a])).toBe(true);
    expect(Number.isFinite(w.cell.y[b])).toBe(true);
    const len = Math.hypot(w.cell.x[b] - w.cell.x[a], w.cell.y[b] - w.cell.y[a]);
    expect(len).toBeCloseTo(w.cfg.physics.spacing, 0);
  });

  it('advances physics time exactly once per step', () => {
    const { w } = twoCellWorld(13);
    const engine = new CpuEngine();
    const t0 = w.tick;
    for (let i = 0; i < 25; i++) engine.step(w);
    expect(w.tick).toBe(t0 + 25);
  });
});

describe('toroidal world', () => {
  it('wraps a body as a unit, keeping it intact across the seam', () => {
    const w = createWorld(
      configWith({ world: { width: 500, height: 400, maxCreatures: 4 }, food: { cap: 10 } }),
    );
    const s = allocCreature(w, 1, 0, -1);
    const spacing = w.cfg.physics.spacing;
    const a = addCell(w, s, 495, 200, 0, CellType.Structure, 0, 1, 0, 0);
    const b = addCell(w, s, 495 + spacing, 200, 0, CellType.Structure, 1, 0, 1, 0);
    w.cr.seedCell[s] = a;
    addSpring(w, s, a, b, spacing);
    mature(w, s);

    // Give the pair a shove to the right, straight at the seam.
    w.cell.px[a] -= 2;
    w.cell.px[b] -= 2;

    const engine = new CpuEngine();
    for (let i = 0; i < 200; i++) {
      engine.step(w);
      // However often it wraps, the two cells stay one spacing apart -- the
      // body is never split across the boundary.
      const len = Math.hypot(w.cell.x[b] - w.cell.x[a], w.cell.y[b] - w.cell.y[a]);
      expect(len).toBeLessThan(spacing * 1.6);
    }
    expect(w.cr.cx[s]).toBeGreaterThanOrEqual(0);
    expect(w.cr.cx[s]).toBeLessThan(500);
  });

  it('measures the short way round', () => {
    expect(wrapDelta(9, 10)).toBeCloseTo(-1);
    expect(wrapDelta(-9, 10)).toBeCloseTo(1);
    expect(wrapDelta(2, 10)).toBeCloseTo(2);
  });
});

describe('surface detection', () => {
  it('marks a lone spring as surface (nothing is buried in a two-cell body)', () => {
    const { w, s } = twoCellWorld(13);
    expect(w.spring.surface[springBase(s)]).toBe(1);
  });
});

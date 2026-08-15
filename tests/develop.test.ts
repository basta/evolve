/**
 * Milestone 2's gate.
 *
 * The one structural guarantee in the project is that development cannot build
 * a disconnected body. There is no validity check anywhere in the simulation,
 * so if that guarantee ever breaks it breaks silently -- these tests are what
 * stand in for the check we deliberately did not write.
 */

import { describe, expect, it } from 'vitest';
import { CellType, MAX_CELLS, MAX_NEIGHBORS, Stage, configWith } from '../src/config.ts';
import { CpuEngine } from '../src/sim/physics.ts';
import { allocCreature, freeCreature } from '../src/sim/body.ts';
import { growToMaturity, seedCreature } from '../src/sim/develop.ts';
import { randomGenome } from '../src/sim/genome.ts';
import { createWorld, cellBase } from '../src/sim/types.ts';
import type { World } from '../src/sim/types.ts';
import { Rng } from '../src/core/rng.ts';

function testWorld(): World {
  return createWorld(configWith({ world: { width: 20000, height: 20000, maxCreatures: 8 } }));
}

/** Walk the spring graph from the seed and report which cells it reaches. */
function reachableFromSeed(w: World, s: number): number {
  const seed = w.cr.seedCell[s];
  const seen = new Set<number>([seed]);
  const stack = [seed];
  while (stack.length > 0) {
    const i = stack.pop() as number;
    for (let k = 0; k < w.cell.deg[i]; k++) {
      const spr = w.cell.nbr[i * MAX_NEIGHBORS + k];
      const other = w.spring.a[spr] === i ? w.spring.b[spr] : w.spring.a[spr];
      if (!seen.has(other)) {
        seen.add(other);
        stack.push(other);
      }
    }
  }
  return seen.size;
}

function grow(w: World, rng: Rng, engine: CpuEngine, x: number, y: number): number {
  const s = allocCreature(w, w.nextId++, 0, -1);
  randomGenome(w, s, rng);
  seedCreature(w, s, x, y, rng.range(0, Math.PI * 2));
  growToMaturity(w, s, engine);
  return s;
}

describe('development', () => {
  it('never produces a disconnected body, over 500 random genomes', () => {
    const w = testWorld();
    const engine = new CpuEngine();
    const rng = new Rng(1234, 9);
    for (let t = 0; t < 500; t++) {
      const s = grow(w, rng, engine, 2000 + (t % 20) * 700, 2000 + ((t / 20) | 0) * 700);
      expect(reachableFromSeed(w, s)).toBe(w.cr.cellCount[s]);
      freeCreature(w, s);
    }
  });

  it('respects the cell cap and the adjacency cap', () => {
    const w = testWorld();
    const engine = new CpuEngine();
    const rng = new Rng(77, 3);
    for (let t = 0; t < 200; t++) {
      const s = grow(w, rng, engine, 3000 + (t % 10) * 700, 3000);
      expect(w.cr.cellCount[s]).toBeGreaterThanOrEqual(1);
      expect(w.cr.cellCount[s]).toBeLessThanOrEqual(MAX_CELLS);
      const base = cellBase(s);
      for (let i = base; i < base + w.cr.cellCount[s]; i++) {
        expect(w.cell.deg[i]).toBeLessThanOrEqual(MAX_NEIGHBORS);
      }
      freeCreature(w, s);
    }
  });

  it('always terminates and matures', () => {
    const w = testWorld();
    const engine = new CpuEngine();
    const rng = new Rng(31337, 2);
    for (let t = 0; t < 200; t++) {
      const s = grow(w, rng, engine, 4000, 4000);
      expect(w.cr.stage[s]).toBe(Stage.Mature);
      freeCreature(w, s);
    }
  });

  it('is deterministic: one genome always builds the same body', () => {
    const a = testWorld();
    const b = testWorld();
    const engine = new CpuEngine();
    for (let t = 0; t < 40; t++) {
      const sa = grow(a, new Rng(500 + t, 1), engine, 5000, 5000);
      const sb = grow(b, new Rng(500 + t, 1), engine, 5000, 5000);
      expect(a.cr.cellCount[sa]).toBe(b.cr.cellCount[sb]);
      expect(a.cr.springCount[sa]).toBe(b.cr.springCount[sb]);
      expect(a.cr.nMuscle[sa]).toBe(b.cr.nMuscle[sb]);
      const ba = cellBase(sa);
      const bb = cellBase(sb);
      for (let i = 0; i < a.cr.cellCount[sa]; i++) {
        expect(a.cell.x[ba + i]).toBe(b.cell.x[bb + i]);
        expect(a.cell.type[ba + i]).toBe(b.cell.type[bb + i]);
      }
      freeCreature(a, sa);
      freeCreature(b, sb);
    }
  });

  it('produces varied bodies rather than one shape', () => {
    const w = testWorld();
    const engine = new CpuEngine();
    const rng = new Rng(2024, 5);
    const sizes = new Set<number>();
    const types = new Set<number>();
    for (let t = 0; t < 300; t++) {
      const s = grow(w, rng, engine, 6000, 6000);
      sizes.add(w.cr.cellCount[s]);
      const base = cellBase(s);
      for (let i = base; i < base + w.cr.cellCount[s]; i++) types.add(w.cell.type[i]);
      freeCreature(w, s);
    }
    expect(sizes.size).toBeGreaterThan(8);
    // All four cell types must be reachable, or a whole organ is unevolvable.
    expect(types.has(CellType.Structure)).toBe(true);
    expect(types.has(CellType.Muscle)).toBe(true);
    expect(types.has(CellType.Mouth)).toBe(true);
    expect(types.has(CellType.Sensor)).toBe(true);
  });

  it('unfolds: daughters are born pressed against their mothers and pushed out', () => {
    // A daughter is born at a fraction of spacing and shoved out by its spring,
    // so growth reads as unfolding rather than cells popping into place at
    // arm's length. By maturity every sprung pair should sit near its rest
    // length -- if bodies matured mid-shove they would hold that pose for life.
    const w = testWorld();
    const cfg = w.cfg;
    expect(cfg.dev.birthOffsetFactor).toBeLessThan(0.6);

    const engine = new CpuEngine();
    const rng = new Rng(8, 8);
    let checked = 0;
    for (let t = 0; t < 60; t++) {
      const s = grow(w, rng, engine, 7000, 7000);
      for (let k = 0; k < w.cr.springCount[s]; k++) {
        const idx = s * 88 + k;
        const d = Math.hypot(
          w.cell.x[w.spring.b[idx]] - w.cell.x[w.spring.a[idx]],
          w.cell.y[w.spring.b[idx]] - w.cell.y[w.spring.a[idx]],
        );
        // Rest lengths are clamped to a sane band, so a very squeezed pair can
        // sit slightly under its recorded rest -- but nothing should be near
        // collapsed or stretched taut.
        expect(d / w.spring.rest0[idx]).toBeGreaterThan(0.7);
        expect(d / w.spring.rest0[idx]).toBeLessThan(1.3);
        checked++;
      }
      freeCreature(w, s);
    }
    expect(checked).toBeGreaterThan(100);
  });
});

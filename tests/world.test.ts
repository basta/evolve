/**
 * Milestone 3's gate, plus the property that matters most for a long headless
 * run: after hundreds of thousands of births and deaths, every pool must still
 * reconcile. A slow leak here would look like a mysterious population ceiling
 * hours into a run.
 */

import { describe, expect, it } from 'vitest';
import { Stage, configWith } from '../src/config.ts';
import { Sim, auditPools } from '../src/sim/world.ts';
import { snapshot } from '../src/sim/stats.ts';
import { cellBase } from '../src/sim/types.ts';

function smallWorld(seed = 1, over = {}) {
  return configWith({
    world: { width: 1200, height: 800, maxCreatures: 30, minPopulation: 8, seed },
    food: { cap: 500, ratePerSecond: 20, energy: 200 },
    ...over,
  });
}

describe('world', () => {
  it('bootstraps to its population floor', () => {
    const sim = new Sim(smallWorld());
    sim.bootstrap();
    expect(sim.world.population).toBe(sim.world.cfg.world.minPopulation);
  });

  it('keeps every pool reconciled through 25k ticks of churn', () => {
    const sim = new Sim(smallWorld(7));
    sim.bootstrap();
    for (let i = 0; i < 25; i++) {
      sim.run(1000);
      const audit = auditPools(sim.world);
      expect(audit.detail).toBe('');
      expect(audit.ok).toBe(true);
    }
    // The run has to have actually churned, or the test proves nothing.
    expect(sim.world.deaths).toBeGreaterThan(20);
    expect(sim.world.births).toBeGreaterThan(20);
  });

  it('never exceeds its population cap', () => {
    const sim = new Sim(smallWorld(3, { food: { cap: 900, ratePerSecond: 200, energy: 300 } }));
    sim.bootstrap();
    for (let i = 0; i < 20; i++) {
      sim.run(500);
      expect(sim.world.population).toBeLessThanOrEqual(sim.world.cfg.world.maxCreatures);
    }
  });

  it('never falls below its population floor for long', () => {
    // Starvation conditions: no food at all beyond what corpses provide.
    const sim = new Sim(smallWorld(5, { food: { cap: 50, ratePerSecond: 0, energy: 36 } }));
    sim.bootstrap();
    let below = 0;
    for (let i = 0; i < 60; i++) {
      sim.run(200);
      if (sim.world.population < sim.world.cfg.world.minPopulation - 1) below++;
    }
    // Immigration is throttled to one per tick, so brief dips are expected; a
    // permanently empty ocean is not.
    expect(sim.world.population).toBeGreaterThanOrEqual(sim.world.cfg.world.minPopulation - 1);
    expect(below).toBeLessThan(20);
  });

  it('turns corpses into food', () => {
    // Decomposition is off by default, so this test turns it on: it is here to
    // prove the mechanic works, not that it is enabled.
    const cfg = smallWorld(11, {
      food: { cap: 400, ratePerSecond: 0, energy: 36 },
      energy: { decomposeProb: 0.45 },
    });
    const sim = new Sim(cfg);
    sim.bootstrap();
    sim.run(400); // let bodies develop
    const before = sim.world.food.count;
    const deathsBefore = sim.world.deaths;
    sim.run(2500); // starve them
    expect(sim.world.deaths).toBeGreaterThan(deathsBefore);
    // No food rains in this world, so anything in the water came from a corpse.
    expect(sim.world.food.count).toBeGreaterThan(before);
  });

  it('splits energy 42/40 on reproduction, losing the rest', () => {
    // Room to spare in the pool, so the cap cannot mask the split.
    const cfg = smallWorld(13, { world: { width: 1200, height: 800, maxCreatures: 60, minPopulation: 4, seed: 13 } });
    const sim = new Sim(cfg);
    sim.bootstrap();
    sim.run(1500);
    const w = sim.world;
    let parent = -1;
    for (let a = 0; a < w.activeCount; a++) {
      if (w.cr.stage[w.active[a]] === Stage.Mature) {
        parent = w.active[a];
        break;
      }
    }
    expect(parent).toBeGreaterThanOrEqual(0);
    expect(w.freeTop).toBeGreaterThan(0);

    const before = w.births;
    const pot = 1e6;
    w.cr.energy[parent] = pot;
    sim.run(1);
    // At least ours -- other creatures may cross their own thresholds this tick.
    expect(w.births).toBeGreaterThan(before);
    // Parent keeps 40%, child gets 42%, and the missing 18% is simply gone.
    expect(w.cr.energy[parent]).toBeCloseTo(pot * cfg.energy.parentShare, 0);
    // The one born this very tick -- the parent may have older offspring alive.
    const child = w.cr.parent.findIndex(
      (pid, slot) =>
        w.cr.alive[slot] === 1 && pid === w.cr.id[parent] && w.cr.birthTick[slot] === w.tick,
    );
    expect(child).toBeGreaterThanOrEqual(0);
    expect(w.cr.energy[child]).toBeCloseTo(pot * cfg.energy.childShare, 0);
  });

  it('feeds mouths only, and only one meal per digestion period', () => {
    const cfg = smallWorld(17, { food: { cap: 900, ratePerSecond: 400, energy: 200 } });
    const sim = new Sim(cfg);
    sim.bootstrap();
    sim.run(2000);
    const w = sim.world;
    for (let a = 0; a < w.activeCount; a++) {
      const s = w.active[a];
      if (w.cr.stage[s] !== Stage.Mature) continue;
      if (w.cr.nMouth[s] === 0) expect(w.cr.eaten[s]).toBe(0);
      const age = w.tick - w.cr.birthTick[s];
      // Even swimming through solid food, intake is bounded by the gut.
      expect(w.cr.eaten[s]).toBeLessThanOrEqual(age / cfg.energy.digestTicks + 1);
    }
  });

  it('only lets mature creatures reproduce', () => {
    const sim = new Sim(smallWorld(19));
    sim.bootstrap();
    sim.run(500);
    const w = sim.world;
    for (let a = 0; a < w.activeCount; a++) {
      const s = w.active[a];
      if (w.cr.stage[s] !== Stage.Mature) expect(w.cr.offspring[s]).toBe(0);
    }
  });

  it('keeps every live creature inside the world', () => {
    const sim = new Sim(smallWorld(23));
    sim.bootstrap();
    sim.run(8000);
    const w = sim.world;
    for (let a = 0; a < w.activeCount; a++) {
      const s = w.active[a];
      expect(w.cr.cx[s]).toBeGreaterThanOrEqual(0);
      expect(w.cr.cx[s]).toBeLessThan(w.cfg.world.width);
      expect(w.cr.cy[s]).toBeGreaterThanOrEqual(0);
      expect(w.cr.cy[s]).toBeLessThan(w.cfg.world.height);
      const base = cellBase(s);
      for (let i = base; i < base + w.cr.cellCount[s]; i++) {
        expect(Number.isFinite(w.cell.x[i])).toBe(true);
        expect(Number.isFinite(w.cell.y[i])).toBe(true);
      }
    }
  });

  it('runs identically from the same seed', () => {
    const a = new Sim(smallWorld(29));
    const b = new Sim(smallWorld(29));
    a.bootstrap();
    b.bootstrap();
    a.run(3000);
    b.run(3000);
    const sa = snapshot(a.world);
    const sb = snapshot(b.world);
    expect(sa).toEqual(sb);
  });

  it('diverges from a different seed', () => {
    const a = new Sim(smallWorld(31));
    const b = new Sim(smallWorld(32));
    a.bootstrap();
    b.bootstrap();
    a.run(3000);
    b.run(3000);
    expect(snapshot(a.world).births).not.toBe(snapshot(b.world).births);
  });
});

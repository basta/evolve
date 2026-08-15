/**
 * A restored world must have an identical *future*, not merely a similar look.
 *
 * The comparison is exact, unlike `oracle.test.ts`'s 1e-6: both sides here are
 * the same engine in the same process, so any difference at all is a field that
 * was not saved, and a tolerance would hide precisely the bug this file exists
 * to find.
 *
 * Each case targets a class of state that is easy to forget: mid-development
 * counters, the two free-list stacks, and the event RNG's counter -- which only
 * shows up as a divergence once something random happens after the restore.
 */

import { describe, expect, it } from 'vitest';
import { configWith } from '../src/config.ts';
import { Stage } from '../src/config.ts';
import { Sim, auditPools, restoreSim } from '../src/sim/world.ts';
import { loadIntoWorld, readSaveHeader, saveWorld } from '../src/sim/persist.ts';
import { DERIVED, poolFields, saveFields } from '../src/sim/layout.ts';
import { snapshot } from '../src/sim/stats.ts';
import { sampleWorld } from '../src/headless/record.ts';
import { createWorld } from '../src/sim/types.ts';

function liveSim(ticks: number, over: Parameters<typeof configWith>[0] = {}) {
  const sim = new Sim(
    configWith({
      world: { width: 1200, height: 800, maxCreatures: 24, minPopulation: 8, seed: 4242 },
      food: { cap: 400, ratePerSecond: 12, energy: 300 },
      ...over,
    }),
  );
  sim.bootstrap();
  sim.run(ticks);
  return sim;
}

describe('world persistence', () => {
  it('restores a world that is byte-identical where it matters', () => {
    const a = liveSim(700);
    const b = restoreSim(saveWorld(a.world));

    expect(b.world.tick).toBe(a.world.tick);
    expect(b.world.population).toBe(a.world.population);
    expect(b.world.rng.counter).toBe(a.world.rng.counter);
    expect(auditPools(b.world).ok).toBe(true);
    expect(sampleWorld(b.world)).toEqual(sampleWorld(a.world));
    expect(snapshot(b.world)).toEqual(snapshot(a.world));

    for (const f of saveFields(a.world)) {
      expect([...f.get(b.world)], f.name).toEqual([...f.get(a.world)]);
    }
  });

  it('gives the restored world an identical future', () => {
    const a = liveSim(700);
    const b = restoreSim(saveWorld(a.world));
    for (let i = 0; i < 10; i++) {
      a.run(150);
      b.run(150);
      expect(sampleWorld(b.world), `after ${(i + 1) * 150} further ticks`).toEqual(
        sampleWorld(a.world),
      );
    }
    expect(snapshot(b.world)).toEqual(snapshot(a.world));
  });

  it('survives being saved mid-development and mid-settle', () => {
    // Right after bootstrap every creature is still growing, and a few ticks
    // later some have finished dividing and are relaxing. Both carry counters
    // (growStep, growTimer, settleLeft, cell age/fails/frozen, the chemicals)
    // that nothing else would notice going missing.
    const a = liveSim(60);
    const growing = [...a.world.active.slice(0, a.world.activeCount)].filter(
      (s) => a.world.cr.stage[s] !== Stage.Mature,
    );
    expect(growing.length).toBeGreaterThan(0);

    const b = restoreSim(saveWorld(a.world));
    for (let i = 0; i < 8; i++) {
      a.run(120);
      b.run(120);
      expect(sampleWorld(b.world)).toEqual(sampleWorld(a.world));
    }
    // And they really did finish growing on both sides, so the test is not
    // passing by leaving development untouched.
    expect(snapshot(b.world).meanCells).toBeGreaterThan(1);
  });

  it('keeps immigration deterministic across a restore', () => {
    // Starving world: the population collapses to its floor and stays there by
    // immigration, so the audition path -- which draws heavily from the event
    // RNG through a lazily built scratch world -- runs after the restore.
    const a = liveSim(400, { food: { cap: 400, ratePerSecond: 0, energy: 300 } });
    const b = restoreSim(saveWorld(a.world));
    a.run(3000);
    b.run(3000);
    expect(b.world.immigrants).toBe(a.world.immigrants);
    expect(b.world.immigrants).toBeGreaterThan(0);
    expect(sampleWorld(b.world)).toEqual(sampleWorld(a.world));
  });

  it('reuses pools when loading in place, as a scrub does', () => {
    const a = liveSim(700);
    const early = saveWorld(a.world);
    a.run(900);
    const late = saveWorld(a.world);

    const scratch = new Sim(readSaveHeader(early).cfg);
    const pools = scratch.world.cell.x;
    loadIntoWorld(late, scratch.world);
    loadIntoWorld(early, scratch.world);
    expect(scratch.world.cell.x).toBe(pools); // same array object: no realloc
    expect(sampleWorld(scratch.world)).toEqual(sampleWorld(restoreSim(early).world));

    // And seeking back and forth leaves it able to run on correctly.
    const reference = restoreSim(early);
    scratch.run(300);
    reference.run(300);
    expect(sampleWorld(scratch.world)).toEqual(sampleWorld(reference.world));
  });

  it('rejects a file it cannot honestly load', () => {
    const a = liveSim(100);
    const buf = saveWorld(a.world);

    expect(() => readSaveHeader(new ArrayBuffer(64))).toThrow(/not a germline save/);

    // A world whose pools are a different size must not be loaded into.
    const wrong = createWorld(configWith({ world: { maxCreatures: 8 } }));
    expect(() => loadIntoWorld(buf, wrong)).toThrow(/long, world wants/);
  });

  it('classifies every pool array as saved or explicitly derived', () => {
    const w = liveSim(50).world;
    const all = poolFields(w).map((f) => f.name);
    const saved = new Set(saveFields(w).map((f) => f.name));

    // Every derived name must actually exist -- a typo would silently save the
    // array it meant to skip, or worse, skip one it meant to save.
    for (const name of DERIVED) expect(all, `${name} is not a real pool`).toContain(name);
    for (const name of all) expect(saved.has(name) || DERIVED.has(name)).toBe(true);

    // Spot-check that the inventory really did find the whole world.
    for (const name of ['cell.x', 'cell.nbr', 'spring.a', 'cr.energy', 'food.free', 'weights', 'freeSlots']) {
      expect(saved).toContain(name);
    }
    expect(saved.has('spring.rest')).toBe(false);
  });
});

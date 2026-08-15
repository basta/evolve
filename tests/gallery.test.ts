/**
 * The gallery's two halves that do not need a browser: the tank that grows an
 * exhibit, and the roster that decides which exhibits there are.
 *
 * The DOM half -- scrolling, the observer, tab switching -- is not covered
 * here, for the same reason `packet.test.ts` does not cover `postMessage`:
 * stubbing a browser would buy confidence in the stub. What is covered is
 * everything a mistake would be silent in.
 */

import { describe, expect, it } from 'vitest';
import { configWith, N_SCALARS, N_WEIGHTS } from '../src/config.ts';
import { Sim, auditPools, restoreSim } from '../src/sim/world.ts';
import { loadIntoWorld, saveWorld } from '../src/sim/persist.ts';
import { scalarBase, weightBase } from '../src/sim/types.ts';
import type { World } from '../src/sim/types.ts';
import { slotOfId } from '../src/sim/query.ts';
import { render } from '../src/render/renderer.ts';
import { CARD_SCALE, Tank } from '../src/ui/tank.ts';
import { LENSES, Roster } from '../src/ui/roster.ts';

function populated(ticks = 3000, seed = 7): Sim {
  const sim = new Sim(
    configWith({
      world: { width: 1200, height: 800, maxCreatures: 30, minPopulation: 10, seed },
      food: { cap: 400, ratePerSecond: 16 },
    }),
  );
  sim.bootstrap();
  sim.run(ticks);
  return sim;
}

/**
 * A world several tests only read from. Populating one costs seconds, so the
 * ones that do not mutate share a single instance -- the ones that call `run`
 * afterwards must still use `populated` directly.
 */
const shared = new Map<string, Sim>();
function readOnly(ticks: number, seed = 7): Sim {
  const key = `${ticks}:${seed}`;
  let sim = shared.get(key);
  if (!sim) {
    sim = populated(ticks, seed);
    shared.set(key, sim);
  }
  return sim;
}

/** A genome lifted out of a live world, the way the gallery lifts one. */
function genomeOf(w: World, slot: number): [Float32Array, Float32Array] {
  const wb = weightBase(slot);
  const sb = scalarBase(slot);
  return [w.weights.slice(wb, wb + N_WEIGHTS), w.scalars.slice(sb, sb + N_SCALARS)];
}

function stubContext() {
  const calls: string[] = [];
  const rec =
    (name: string) =>
    (...args: unknown[]) => {
      for (const a of args) {
        if (typeof a === 'number' && !Number.isFinite(a)) throw new Error(`${name} got ${a}`);
      }
      calls.push(name);
    };
  const ctx = {
    calls,
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 0,
    lineCap: '',
    globalAlpha: 1,
    fillRect: rec('fillRect'),
    beginPath: rec('beginPath'),
    arc: rec('arc'),
    moveTo: rec('moveTo'),
    lineTo: rec('lineTo'),
    fill: rec('fill'),
    stroke: rec('stroke'),
    save: rec('save'),
    restore: rec('restore'),
    translate: rec('translate'),
    scale: rec('scale'),
    setLineDash: rec('setLineDash'),
  };
  return ctx as unknown as CanvasRenderingContext2D & { calls: string[] };
}

/** Run a tank until it matures, or give up. */
function grow(tank: Tank, limit = 4000): number {
  for (let i = 0; i < limit; i++) {
    tank.step(1000 / 60);
    if (tank.grown) return i;
  }
  return -1;
}

describe('gallery tank', () => {
  it('grows the same body from the same genome, every time', () => {
    const sim = readOnly(3000);
    const slot = sim.world.active[0];
    const [weights, scalars] = genomeOf(sim.world, slot);

    const a = new Tank(sim.world.cfg);
    const b = new Tank(sim.world.cfg);
    a.build(weights, scalars);
    b.build(weights, scalars);
    expect(grow(a)).toBeGreaterThanOrEqual(0);
    expect(grow(b)).toBeGreaterThanOrEqual(0);

    // Deliberately tank against tank, never tank against the live creature:
    // development is only equivariant to the seed heading up to `cos`/`atan2`
    // rounding, and a near-tie at a divide gate may legitimately fall the other
    // way. What must hold is that a card is reproducible.
    const n = a.world.cr.cellCount[0];
    expect(n).toBe(b.world.cr.cellCount[0]);
    expect(n).toBeGreaterThan(1);
    expect(a.world.cell.x.subarray(0, n)).toEqual(b.world.cell.x.subarray(0, n));
    expect(a.world.cell.y.subarray(0, n)).toEqual(b.world.cell.y.subarray(0, n));
    expect(a.world.cell.type.subarray(0, n)).toEqual(b.world.cell.type.subarray(0, n));
    const sp = a.world.cr.springCount[0];
    expect(a.world.spring.a.subarray(0, sp)).toEqual(b.world.spring.a.subarray(0, sp));
  });

  it('replays identically, because rebuilding resets the muscle clock', () => {
    const sim = readOnly(3000);
    const [weights, scalars] = genomeOf(sim.world, sim.world.active[0]);
    const tank = new Tank(sim.world.cfg);

    tank.build(weights, scalars);
    grow(tank);
    for (let i = 0; i < 400; i++) tank.step(1000 / 60);
    const first = tank.world.cell.x.slice(0, tank.world.cr.cellCount[0]);

    // A replay from a stale `tick` would swim off on a different phase of the
    // same gait and never line up again.
    tank.build(weights, scalars);
    grow(tank);
    for (let i = 0; i < 400; i++) tank.step(1000 / 60);
    expect(tank.world.cell.x.slice(0, tank.world.cr.cellCount[0])).toEqual(first);
  });

  it('consumes no randomness, so no number of tanks can perturb a run', () => {
    const sim = readOnly(3000);
    const [weights, scalars] = genomeOf(sim.world, sim.world.active[0]);
    const tank = new Tank(sim.world.cfg);
    tank.build(weights, scalars);
    grow(tank);
    for (let i = 0; i < 1000; i++) tank.step(1000 / 60);
    expect(tank.world.rng.counter).toBe(0);
  });

  it('leaks no slots across many rebuilds', () => {
    const sim = readOnly(3000);
    const tank = new Tank(sim.world.cfg);
    for (let i = 0; i < 50; i++) {
      const slot = sim.world.active[i % sim.world.activeCount];
      const [weights, scalars] = genomeOf(sim.world, slot);
      tank.build(weights, scalars);
      grow(tank, 600);
    }
    expect(auditPools(tank.world)).toEqual({ ok: true, detail: '' });
  });

  it('frames a card showing one body, drawn as a body and not as wire', () => {
    const sim = readOnly(3000);
    const [weights, scalars] = genomeOf(sim.world, sim.world.active[0]);
    const tank = new Tank(sim.world.cfg);
    tank.build(weights, scalars);
    expect(grow(tank)).toBeGreaterThanOrEqual(0);

    // A card at 155 CSS px on a 2x display.
    const cw = 310;
    const ch = 184;
    const ctx = stubContext();
    render(ctx, tank.world, tank.view(cw, ch), -1, cw, ch);

    const count = (name: string): number => ctx.calls.filter((c) => c === name).length;
    // Background, then one water rect per wrapped copy of the world. Two means
    // the view does not straddle the seam, so the body is drawn once -- which is
    // what the tank's size is chosen to guarantee.
    expect(count('fillRect')).toBe(2);
    // Above the renderer's skeleton threshold, cells are drawn as discs. Below
    // it the card would silently degrade to bare springs.
    expect(tank.view(cw, ch).scale).toBe(CARD_SCALE);
    expect(count('arc')).toBeGreaterThan(0);
    expect(count('lineTo')).toBeGreaterThan(0);
  });
});

describe('gallery roster', () => {
  it('never shows more than a couple of siblings from one lineage', () => {
    const sim = readOnly(8000);
    const roster = new Roster();
    roster.sample(sim.world);
    expect(roster.size).toBeGreaterThan(0);

    for (const lens of LENSES.filter((l) => l.kind === 'rank')) {
      const perClade = new Map<number, number>();
      for (const row of roster.rank(lens)) {
        perClade.set(row.entry.clade, (perClade.get(row.entry.clade) ?? 0) + 1);
      }
      for (const [clade, n] of perClade) {
        expect(n, `lens ${lens.key}, clade ${clade}`).toBeLessThanOrEqual(2);
      }
    }
  });

  it('sorts by the lens it was given, and by nothing else', () => {
    const sim = readOnly(8000);
    const roster = new Roster();
    roster.sample(sim.world);
    for (const lens of LENSES.filter((l) => l.kind === 'rank')) {
      const values = roster.rank(lens).map((r) => lens.value(r.entry));
      for (let i = 1; i < values.length; i++) {
        expect(values[i], `lens ${lens.key}`).toBeLessThanOrEqual(values[i - 1]);
      }
    }
  });

  it('keeps the dead, with their numbers frozen at last sight', () => {
    const sim = populated(2000);
    const roster = new Roster();
    roster.mode = 'fame';
    roster.sample(sim.world);
    const before = new Map(roster.all().map((e) => [e.id, e.meals]));
    expect(before.size).toBeGreaterThan(0);

    sim.run(12000);
    roster.sample(sim.world);

    const dead = roster.all().filter((e) => !e.alive);
    expect(dead.length, 'nothing died in 12k ticks, so this proves nothing').toBeGreaterThan(0);
    for (const e of dead) {
      // Frozen: a dead creature cannot have eaten since we last looked.
      if (before.has(e.id)) expect(e.meals).toBe(before.get(e.id));
      // And its genome is still here, which is the whole reason to hold one.
      expect(e.weights.length).toBe(N_WEIGHTS);
      expect(e.weights.some((v) => v !== 0)).toBe(true);
    }
  });

  it('shows only the living in `now` mode', () => {
    const sim = populated(2000);
    const roster = new Roster();
    roster.mode = 'now';
    roster.sample(sim.world);
    sim.run(12000);
    roster.sample(sim.world);

    const shown = roster.rank(LENSES[0]).map((r) => r.entry);
    expect(shown.length).toBeGreaterThan(0);
    for (const e of shown) {
      expect(e.alive).toBe(true);
      expect(slotOfId(sim.world, e.id)).toBeGreaterThanOrEqual(0);
    }
  });

  it('survives a look at the living, because `now` filters and does not delete', () => {
    // The bug this pins down: `now` used to drop the dead from the roster
    // outright, so glancing at the live population burned the hall of fame --
    // and it could never be rebuilt, because a dead creature's genome exists
    // nowhere else. Afterwards the two modes showed the same thing forever.
    const sim = populated(2000);
    const roster = new Roster();
    roster.sample(sim.world);
    sim.run(12000);
    roster.sample(sim.world);

    const fame = roster.rank(LENSES[0]).length;
    expect(roster.all().filter((e) => !e.alive).length).toBeGreaterThan(0);

    roster.mode = 'now';
    const now = roster.rank(LENSES[0]).length;
    expect(now).toBeLessThan(fame);

    roster.mode = 'fame';
    expect(roster.rank(LENSES[0]).length).toBe(fame);
  });

  it('forgets everything when told, which is what a seek needs', () => {
    const sim = readOnly(3000);
    const roster = new Roster();
    roster.sample(sim.world);
    expect(roster.size).toBeGreaterThan(0);
    roster.clear();
    expect(roster.size).toBe(0);
    expect(roster.rank(LENSES[0])).toEqual([]);
  });
});

describe('clades', () => {
  it('descend unchanged from a founder', () => {
    const sim = readOnly(8000);
    const w = sim.world;
    let checked = 0;
    for (let a = 0; a < w.activeCount; a++) {
      const s = w.active[a];
      expect(w.cr.clade[s], 'ids start at 1, so 0 is never a real clade').toBeGreaterThan(0);
      const parent = w.cr.parent[s];
      if (parent < 0) {
        // An immigrant founds its own clade.
        expect(w.cr.clade[s]).toBe(w.cr.id[s]);
        continue;
      }
      const ps = slotOfId(w, parent);
      if (ps < 0) continue; // parent is dead; its clade went with it
      expect(w.cr.clade[s]).toBe(w.cr.clade[ps]);
      checked++;
    }
    expect(checked, 'no living parent-child pair to check').toBeGreaterThan(0);
  });

  it('are never more numerous than the arrivals that founded them', () => {
    const sim = readOnly(8000);
    const w = sim.world;
    const clades = new Set<number>();
    for (let a = 0; a < w.activeCount; a++) clades.add(w.cr.clade[w.active[a]]);
    expect(clades.size).toBeLessThanOrEqual(w.immigrants);
  });

  it('survives a save and restore', () => {
    const sim = readOnly(5000);
    const before: number[] = [];
    for (let a = 0; a < sim.world.activeCount; a++) before.push(sim.world.cr.clade[sim.world.active[a]]);

    const buf = saveWorld(sim.world);
    const restored = restoreSim(buf);
    const after: number[] = [];
    for (let a = 0; a < restored.world.activeCount; a++) {
      after.push(restored.world.cr.clade[restored.world.active[a]]);
    }
    expect(after).toEqual(before);
  });

  it('does not leak across two loads into one world', () => {
    // A bundle written before clades existed has no such section, and the
    // loader must leave the pool empty rather than showing the previous load's
    // lineages as if they belonged to this one.
    const a = populated(4000, 11);
    const b = populated(4000, 12);
    const target = populated(10, 99);

    loadIntoWorld(saveWorld(a.world), target.world);
    const fromA = target.world.cr.clade.slice();
    loadIntoWorld(saveWorld(b.world), target.world);

    const bClades = b.world.cr.clade;
    expect(target.world.cr.clade).toEqual(bClades);
    expect(target.world.cr.clade).not.toEqual(fromA);
  });
});

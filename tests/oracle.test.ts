/**
 * The recorded-trajectory oracle.
 *
 * Day to day this is a drift guard: refactor the solver, the drag pass or
 * development in a way that changes what the world does, and this fails. Later
 * it is the acceptance test for a Rust/wasm port of the hot loop — the port is
 * correct when it reproduces this file.
 *
 * Regenerate deliberately, never reflexively, with `npm run record`. A diff here
 * means the simulation changed; the only question is whether you meant it.
 */

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Sim } from '../src/sim/world.ts';
import { FIXTURE_PATH, fixtureConfig, sampleWorld } from '../src/headless/record.ts';
import type { Fixture } from '../src/headless/record.ts';

const path = resolve(process.cwd(), FIXTURE_PATH);
const fixture: Fixture | null = existsSync(path)
  ? (JSON.parse(readFileSync(path, 'utf8')) as Fixture)
  : null;

describe('recorded trajectory', () => {
  it('has a fixture to compare against', () => {
    expect(fixture, `missing ${FIXTURE_PATH} — run \`npm run record\``).not.toBeNull();
  });

  it('replays to the same world, sample for sample', () => {
    if (!fixture) return;
    const sim = new Sim(fixtureConfig());
    sim.bootstrap();

    const samples = [sampleWorld(sim.world)];
    for (let t = 0; t < fixture.ticks; t += fixture.every) {
      sim.run(fixture.every);
      samples.push(sampleWorld(sim.world));
    }
    expect(samples.length).toBe(fixture.samples.length);

    for (let i = 0; i < samples.length; i++) {
      const got = samples[i];
      const want = fixture.samples[i];
      const where = `sample ${i} (tick ${want.tick})`;

      // Counters are discrete: any difference is a real behavioural change.
      expect(got.tick, where).toBe(want.tick);
      expect(got.pop, where).toBe(want.pop);
      expect(got.births, where).toBe(want.births);
      expect(got.deaths, where).toBe(want.deaths);
      expect(got.maxGen, where).toBe(want.maxGen);
      expect(got.food, where).toBe(want.food);

      // Positions are compared with a tolerance rather than bit-for-bit:
      // Math.tanh/log/sin are implementation-defined, so a different engine can
      // legitimately differ in the last bit. Over this short window that stays
      // far below the threshold; a genuine logic change does not.
      const scale = Math.max(1, Math.abs(want.posSum));
      expect(Math.abs(got.posSum - want.posSum) / scale, `${where} posSum`).toBeLessThan(1e-6);
      const scaleSq = Math.max(1, Math.abs(want.posSq));
      expect(Math.abs(got.posSq - want.posSq) / scaleSq, `${where} posSq`).toBeLessThan(1e-6);
    }
  });

  it('actually exercised births, deaths and growth', () => {
    if (!fixture) return;
    const last = fixture.samples[fixture.samples.length - 1];
    expect(last.births).toBeGreaterThan(0);
    expect(last.deaths).toBeGreaterThan(0);
    expect(last.pop).toBeGreaterThan(0);
  });
});

/**
 * The rewind buffer has exactly one job: the past it shows you has to be the
 * past that happened.
 *
 * Every test here is the same assertion in the end -- replay a span, then
 * compare the whole world, byte for byte, with the world that span originally
 * produced. A save holds the rng counter, so anything that consumed a draw it
 * should not have, or skipped one it should have, moves those bytes. That makes
 * this a much sharper instrument than checking that the population looks about
 * right, which is the sort of test a divergence would sail straight through.
 */

import { describe, expect, it } from 'vitest';
import { configWith } from '../src/config.ts';
import type { Config } from '../src/config.ts';
import { Sim } from '../src/sim/world.ts';
import { saveWorld } from '../src/sim/persist.ts';
import { Rewind } from '../src/app/history.ts';
import { liveOf } from '../src/app/live.ts';

/** Small and busy: enough births, deaths and immigration to have a past worth
 *  reproducing, cheap enough to run several times per test. */
function testConfig(): Config {
  return configWith({
    world: { width: 1200, height: 800, maxCreatures: 24, minPopulation: 8, seed: 4242 },
    food: { cap: 400, ratePerSecond: 12 },
    energy: { decomposeProb: 0.45 },
  });
}

function start(): { sim: Sim; rewind: Rewind } {
  const sim = new Sim(testConfig());
  sim.bootstrap();
  const rewind = new Rewind();
  rewind.reset(sim.world);
  return { sim, rewind };
}

function run(sim: Sim, rewind: Rewind, ticks: number): void {
  for (let i = 0; i < ticks; i++) rewind.step(sim);
}

/**
 * Land on a tick, catch-up included.
 *
 * A seek only loads the checkpoint before its target and says how far there is
 * left to run; the app spreads that over frames so a drag stays a drag. Tests
 * want the finished landing, so they run it out here.
 */
function seekTo(sim: Sim, rewind: Rewind, tick: number): boolean {
  const target = rewind.seek(sim, tick);
  if (target < 0) return false;
  for (let i = 0; i < 100_000 && sim.world.tick < target; i++) rewind.step(sim);
  expect(sim.world.tick).toBe(target);
  return true;
}

/** Jump back `ticks` from the present, the way the `r` key does. */
function back(sim: Sim, rewind: Rewind, ticks: number): boolean {
  return seekTo(sim, rewind, rewind.liveTick - ticks);
}

/** Return to the present, the way the timeline's live button does. */
function goLive(sim: Sim, rewind: Rewind): void {
  const target = rewind.goLive(sim);
  for (let i = 0; i < 100_000 && sim.world.tick < target; i++) rewind.step(sim);
}

/** Play a replay out to its end, with a bound so a bug is a failure and not a
 *  hung suite. */
function catchUp(sim: Sim, rewind: Rewind): void {
  for (let i = 0; i < 100_000 && rewind.replaying; i++) rewind.step(sim);
  expect(rewind.replaying).toBe(false);
}

const bytes = (sim: Sim): Buffer => Buffer.from(saveWorld(sim.world));

describe('rewind buffer', () => {
  it('replays the ticks that actually happened', () => {
    const { sim, rewind } = start();
    run(sim, rewind, 2000);
    const present = bytes(sim);

    expect(back(sim, rewind, 900)).toBe(true);
    expect(rewind.replaying).toBe(true);
    expect(sim.world.tick).toBe(1100);
    expect(rewind.liveTick).toBe(2000);

    catchUp(sim, rewind);
    expect(sim.world.tick).toBe(2000);
    expect(bytes(sim).equals(present)).toBe(true);
  });

  it('reproduces food you dropped in by hand', () => {
    const { sim, rewind } = start();
    run(sim, rewind, 300);
    rewind.act(sim, { t: 'sprinkle', x: 400, y: 300, n: 40, spread: 60 });
    run(sim, rewind, 700);
    const present = bytes(sim);

    // Back past the sprinkle, so the replay has to re-apply it on the same tick
    // to arrive anywhere near the same world -- and byte-identical is far
    // stricter than near.
    expect(back(sim, rewind, 900)).toBe(true);
    expect(sim.world.tick).toBeLessThan(300);

    catchUp(sim, rewind);
    expect(sim.world.tick).toBe(1000);
    expect(bytes(sim).equals(present)).toBe(true);
  });

  it('replays a slider under the value it had at the time', () => {
    const { sim, rewind } = start();
    const before = liveOf(sim.world.cfg);
    run(sim, rewind, 200);
    rewind.act(sim, { t: 'config', live: { ...before, foodRate: 60, muscleCost: 0.001 } });
    run(sim, rewind, 800);
    const present = bytes(sim);
    expect(sim.world.cfg.food.ratePerSecond).toBe(60);

    // `loadIntoWorld` restores the pools but not the config, so this is the
    // checkpoint's own snapshot of the sliders doing its job.
    expect(back(sim, rewind, 900)).toBe(true);
    expect(sim.world.cfg.food.ratePerSecond).toBe(before.foodRate);
    expect(sim.world.cfg.energy.metabolismPerMuscle).toBe(before.muscleCost);

    catchUp(sim, rewind);
    expect(sim.world.cfg.food.ratePerSecond).toBe(60);
    expect(bytes(sim).equals(present)).toBe(true);
  });

  it('mutating a control object after recording it changes nothing', () => {
    const { sim, rewind } = start();
    // The control panel hands over its own state object and keeps mutating it;
    // a log holding that reference would replay every change as the last one.
    const shared = { ...liveOf(sim.world.cfg), foodRate: 40 };
    run(sim, rewind, 200);
    rewind.act(sim, { t: 'config', live: shared });
    run(sim, rewind, 800);
    const present = bytes(sim);

    shared.foodRate = 0;
    expect(back(sim, rewind, 900)).toBe(true);
    catchUp(sim, rewind);
    expect(sim.world.cfg.food.ratePerSecond).toBe(40);
    expect(bytes(sim).equals(present)).toBe(true);
  });

  it('returns to the present on demand', () => {
    const { sim, rewind } = start();
    run(sim, rewind, 2000);
    const present = bytes(sim);

    back(sim, rewind, 900);
    run(sim, rewind, 50);
    goLive(sim, rewind);

    expect(rewind.replaying).toBe(false);
    expect(sim.world.tick).toBe(2000);
    expect(bytes(sim).equals(present)).toBe(true);
  });

  it('forks when you act in the middle of a replay', () => {
    const { sim, rewind } = start();
    run(sim, rewind, 2000);

    back(sim, rewind, 900);
    rewind.act(sim, { t: 'sprinkle', x: 100, y: 100, n: 5, spread: 10 });

    // The recorded future is not the future any more, so it is gone rather than
    // waiting to be replayed over a run it no longer belongs to.
    expect(rewind.replaying).toBe(false);
    expect(rewind.liveTick).toBe(1100);
    expect(sim.world.tick).toBe(1100);

    run(sim, rewind, 800);
    expect(rewind.liveTick).toBe(1900);
    const present = bytes(sim);

    // And the new history is as replayable as the one it replaced.
    expect(back(sim, rewind, 700)).toBe(true);
    catchUp(sim, rewind);
    expect(bytes(sim).equals(present)).toBe(true);
  });

  it('scrubs both ways inside the buffer', () => {
    const { sim, rewind } = start();
    run(sim, rewind, 2400);
    const present = bytes(sim);

    expect(seekTo(sim, rewind, 800)).toBe(true);
    expect(sim.world.tick).toBe(800);

    // Forward while still in the past. The simulation only runs forwards, so
    // this direction costs the ticks between and no reload at all.
    expect(seekTo(sim, rewind, 1700)).toBe(true);
    expect(sim.world.tick).toBe(1700);
    expect(rewind.replaying).toBe(true);

    // And back over ground already covered, which does reload.
    seekTo(sim, rewind, 900);
    expect(sim.world.tick).toBe(900);

    // Dropping the playhead on the present is how you stop watching the past,
    // and it has to land on the same world you left.
    seekTo(sim, rewind, rewind.liveTick);
    expect(rewind.replaying).toBe(false);
    expect(sim.world.tick).toBe(2400);
    expect(bytes(sim).equals(present)).toBe(true);
  });

  it('rewinds as far as it can when asked for more than it has', () => {
    const { sim, rewind } = start();
    run(sim, rewind, 800);
    const present = bytes(sim);

    expect(back(sim, rewind, 1e9)).toBe(true);
    expect(sim.world.tick).toBe(rewind.startTick);
    expect(sim.world.tick).toBeGreaterThan(0);

    catchUp(sim, rewind);
    expect(bytes(sim).equals(present)).toBe(true);
  });

  it('has nothing to replay before it has run', () => {
    const { sim, rewind } = start();
    expect(back(sim, rewind, 600)).toBe(false);
    expect(rewind.replaying).toBe(false);

    // Five ticks in there is a past, and it is five ticks long. Refusing to
    // show it would be the wrong call: a short replay is still the truth.
    run(sim, rewind, 5);
    expect(back(sim, rewind, 600)).toBe(true);
    catchUp(sim, rewind);
    expect(sim.world.tick).toBe(5);
  });

  it('drops the buffer when a different world is loaded into it', () => {
    const { sim, rewind } = start();
    run(sim, rewind, 1400);
    const save = saveWorld(sim.world);
    run(sim, rewind, 600);

    rewind.reset(sim.world);
    expect(back(sim, rewind, 900)).toBe(false);
    expect(rewind.startTick).toBe(2000);
    expect(save.byteLength).toBeGreaterThan(0);
  });
});

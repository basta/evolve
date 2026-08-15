/**
 * The live timeline's data, which is mostly a question of what to *forget*.
 *
 * The window it plots is the rewind buffer's, and that moves at both ends: the
 * old end as checkpoints are dropped, the new end backwards when acting during
 * a replay forks the run. A graph that keeps plotting a future which no longer
 * happens is worse than no graph, because it looks authoritative.
 */

import { describe, expect, it } from 'vitest';
import { configWith } from '../src/config.ts';
import { createWorld } from '../src/sim/types.ts';
import { snapshot } from '../src/sim/stats.ts';
import type { Snapshot } from '../src/sim/stats.ts';
import { LiveModel } from '../src/ui/series.ts';

const empty = snapshot(createWorld(configWith({ world: { maxCreatures: 4 }, food: { cap: 8 } })));
const snap = (tick: number, pop: number): Snapshot => ({ ...empty, tick, pop });

describe('live timeline model', () => {
  it('plots the window the rewind buffer holds', () => {
    const m = new LiveModel();
    for (let t = 100; t <= 500; t += 100) m.sample(snap(t, t / 100), 0, t);
    expect(m.ticks).toEqual([100, 200, 300, 400, 500]);
    expect(m.series.pop).toEqual([1, 2, 3, 4, 5]);
    expect(m.start).toBe(0);
    expect(m.end).toBe(500);
  });

  it('does not plot a replay twice', () => {
    const m = new LiveModel();
    for (let t = 100; t <= 500; t += 100) m.sample(snap(t, 1), 0, t);
    // Watching the past: the world's tick is behind the present, and every one
    // of these ticks is already on the graph.
    for (const t of [220, 260, 300]) m.sample(snap(t, 9), 0, 500);
    expect(m.ticks).toEqual([100, 200, 300, 400, 500]);
    expect(m.series.pop.every((v) => v === 1)).toBe(true);
    // The window still ends at the present, not at the playhead.
    expect(m.end).toBe(500);
  });

  it('forgets what the buffer can no longer reach', () => {
    const m = new LiveModel();
    for (let t = 100; t <= 500; t += 100) m.sample(snap(t, t / 100), 0, t);
    m.sample(snap(600, 6), 250, 600);
    expect(m.ticks).toEqual([300, 400, 500, 600]);
    expect(m.series.pop).toEqual([3, 4, 5, 6]);
    expect(m.start).toBe(250);
  });

  it('drops a future that stopped happening', () => {
    const m = new LiveModel();
    for (let t = 100; t <= 500; t += 100) m.sample(snap(t, t / 100), 0, t);

    // A fork: the present moved back to 250, so 300..500 never happened.
    m.sample(snap(250, 7), 0, 250);
    expect(m.ticks).toEqual([100, 200, 250]);
    expect(m.series.pop).toEqual([1, 2, 7]);
    expect(m.end).toBe(250);

    // And the graph carries on from the fork rather than from the old end.
    m.sample(snap(300, 8), 0, 300);
    expect(m.ticks).toEqual([100, 200, 250, 300]);
  });

  it('thins rather than truncating when it fills up', () => {
    const m = new LiveModel();
    for (let t = 1; t <= 4000; t++) m.sample(snap(t, t), 0, t);
    expect(m.ticks.length).toBeLessThan(4000);
    expect(m.ticks.length).toBeGreaterThan(500);
    // The whole span survives; only the resolution goes.
    expect(m.ticks[0]).toBeLessThan(100);
    expect(m.ticks[m.ticks.length - 1]).toBe(4000);
    expect(m.ticks).toEqual([...m.ticks].sort((a, b) => a - b));
    expect(m.series.pop.length).toBe(m.ticks.length);
  });
});

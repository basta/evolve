/**
 * Run bundles, end to end.
 *
 * The load-bearing claim of the whole recording design is that frames do not
 * have to be stored because they can be regenerated: land on a checkpoint,
 * simulate forward, and you are looking at the ticks the headless run actually
 * produced. That claim is what this file checks, by seeking to a tick the run
 * happened to record a stat row for and demanding the measurements match.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { configWith } from '../src/config.ts';
import { saveWorld } from '../src/sim/persist.ts';
import { restoreSim } from '../src/sim/world.ts';
import { snapshot } from '../src/sim/stats.ts';
import { runWorld } from '../src/headless/run.ts';
import { ArchiveWriter, checkpointTicks, readCheckpoint, readManifest } from '../src/headless/archive.ts';
import type { RunManifest } from '../src/headless/manifest.ts';

const TICKS = 6000;
const EVERY = 250;
const CHECKPOINTS = 6;

let dir: string;
let manifest: RunManifest;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'germline-run-'));
  const cfg = configWith({
    world: { width: 1200, height: 800, maxCreatures: 20, minPopulation: 6, seed: 99 },
    food: { cap: 400, ratePerSecond: 14, energy: 300 },
  });
  const archive = new ArchiveWriter(join(dir, 'w0'), 'w0', cfg, TICKS, EVERY);
  runWorld({
    cfg,
    ticks: TICKS,
    every: EVERY,
    checkpointAt: checkpointTicks(TICKS, CHECKPOINTS),
    onCheckpoint: (tick, sim) => archive.addCheckpoint(tick, saveWorld(sim.world)),
    onRow: (row) => archive.addRow(row),
  });
  archive.close();
  manifest = readManifest(join(dir, 'w0'));
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('run bundles', () => {
  it('records the whole run as a series plus evenly spaced checkpoints', () => {
    expect(manifest.ticks).toBe(TICKS);
    expect(manifest.checkpoints).toHaveLength(CHECKPOINTS);
    expect(manifest.checkpoints.map((c) => c.tick)).toEqual([1000, 2000, 3000, 4000, 5000, 6000]);
    expect(manifest.series.tick).toHaveLength(TICKS / EVERY);
    // Columnar: one array per Snapshot field, all the same length.
    for (const key of ['pop', 'meanSpeed', 'meanApproach', 'maxGen']) {
      expect(manifest.series[key]).toHaveLength(TICKS / EVERY);
    }
  });

  it('checkpoints land exactly on the tick the manifest claims', () => {
    for (const ref of manifest.checkpoints) {
      const sim = restoreSim(readCheckpoint(join(dir, 'w0'), ref));
      expect(sim.world.tick).toBe(ref.tick);
    }
  });

  it('replays the recorded run when simulated forward from a checkpoint', () => {
    // Seek to the middle, then run on to a tick the run recorded a row for.
    const ref = manifest.checkpoints[2]; // tick 3000
    const sim = restoreSim(readCheckpoint(join(dir, 'w0'), ref));

    for (const target of [3250, 3500, 4000, 4750]) {
      sim.run(target - sim.world.tick);
      const row = manifest.series.tick.indexOf(target);
      expect(row, `tick ${target} was recorded`).toBeGreaterThanOrEqual(0);

      const live = snapshot(sim.world);
      for (const key of Object.keys(live) as (keyof typeof live)[]) {
        expect(manifest.series[key][row], `${key} at tick ${target}`).toBe(live[key]);
      }
    }
  });

  it('lands on the same state whichever checkpoint it is reached from', () => {
    // Tick 4000 is both a checkpoint and reachable by running on from 3000.
    const direct = restoreSim(readCheckpoint(join(dir, 'w0'), manifest.checkpoints[3]));
    const walked = restoreSim(readCheckpoint(join(dir, 'w0'), manifest.checkpoints[2]));
    walked.run(1000);
    expect(walked.world.tick).toBe(direct.world.tick);
    expect(snapshot(walked.world)).toEqual(snapshot(direct.world));
    expect([...walked.world.cell.x]).toEqual([...direct.world.cell.x]);
  });
});

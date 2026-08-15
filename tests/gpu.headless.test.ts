/**
 * `npm run evolve -- --gpu`: does the headless sweep on the device produce the
 * same shape of output as the worker pool it stands in for?
 *
 * The loop in src/headless/gpurun.ts is written back to front on purpose -- the
 * next chunk is submitted before the last one is read back, so that node's 100ms
 * readback poll overlaps with simulation rather than adding to it. That is the
 * part worth a test: a row that lands one chunk late must still report the tick
 * it was taken at, and a checkpoint must land on the tick the manifest claims
 * rather than wherever the pipelining happened to leave the world.
 *
 * Skipped, not failed, without a GPU.
 */

import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { configWith } from '../src/config.ts';
import { getGpu } from '../src/gpu/device.ts';
import { runJobsOnGpu } from '../src/headless/gpurun.ts';
import type { Job, Row } from '../src/headless/pool.ts';

const gpu = await getGpu();

function job(label: string, seed: number, over: Partial<Job> = {}): Job {
  return {
    label,
    cfg: configWith({
      world: { width: 1500, height: 1000, maxCreatures: 60, minPopulation: 60, seed },
      food: { cap: 1200, ratePerSecond: 6 },
    }),
    ticks: 4000,
    every: 1000,
    record: null,
    checkpoints: 0,
    ...over,
  };
}

describe.skipIf(!gpu)('the headless sweep runs on the device', () => {
  it('emits a row per chunk, at the ticks the device reached', async () => {
    const rows: Row[] = [];
    expect(await runJobsOnGpu([job('w0', 11)], (r) => rows.push(r))).toBe(true);

    // Four chunks of 1000, and the last row is the end of the run -- not one
    // chunk short, which is what a pipelined loop gets wrong if it forgets to
    // drain the final readback.
    expect(rows.map((r) => r.tick)).toEqual([1000, 2000, 3000, 4000]);
    expect(rows[3].pop, 'a population survived the run').toBeGreaterThan(10);
    expect(rows[3].meanCells, 'bodies grew').toBeGreaterThan(3);
  });

  it('keeps two worlds apart while they share one device', async () => {
    const rows: Row[] = [];
    const onRow = (r: Row): void => void rows.push(r);
    expect(await runJobsOnGpu([job('w0', 21), job('w1', 22)], onRow)).toBe(true);

    const w0 = rows.filter((r) => r.world === 'w0');
    const w1 = rows.filter((r) => r.world === 'w1');
    expect(w0.map((r) => r.tick)).toEqual([1000, 2000, 3000, 4000]);
    expect(w1.map((r) => r.tick)).toEqual([1000, 2000, 3000, 4000]);
    // Different seeds, so different worlds. Sharing a queue must not turn them
    // into one -- and it is the sort of mistake that only shows as two runs
    // that agree far too well.
    expect(w0[3].births).not.toBe(w1[3].births);
  });

  it('lands checkpoints on the ticks the manifest claims', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'germline-gpu-'));
    try {
      // 4000 ticks, 3 checkpoints and a 1000-tick sample interval: the marks do
      // not fall on chunk boundaries, so the runner has to shorten a chunk to
      // land on each one.
      const j = job('w0', 31, { record: dir, checkpoints: 3 });
      expect(await runJobsOnGpu([j], () => {})).toBe(true);

      const manifest = JSON.parse(readFileSync(join(dir, 'w0', 'manifest.json'), 'utf8')) as {
        checkpoints: { tick: number; file: string }[];
      };
      expect(manifest.checkpoints).toHaveLength(3);
      const files = new Set(readdirSync(join(dir, 'w0')));
      for (const c of manifest.checkpoints) {
        expect(files.has(c.file), `${c.file} is on disk`).toBe(true);
        // The name carries the tick, so a world saved at the wrong moment is
        // visible without unpacking it.
        expect(c.file).toContain(String(c.tick).padStart(10, '0'));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

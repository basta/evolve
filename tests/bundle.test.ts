/**
 * Reading a checkpoint over HTTP.
 *
 * The awkward part is not the format, it is that whether the bytes arrive
 * compressed depends on the server. Vite's dev server sees the `.gz` suffix and
 * answers with `Content-Encoding: gzip`, so `fetch` inflates the body before
 * the page ever sees it; a plain file server or an object store may not. Both
 * have to work, and getting it wrong is a page that will not open.
 */

import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { configWith } from '../src/config.ts';
import { Sim, restoreSim } from '../src/sim/world.ts';
import { saveWorld } from '../src/sim/persist.ts';
import { looksGzipped, maybeInflate } from '../src/app/bundle.ts';

function savedWorld(): ArrayBuffer {
  const sim = new Sim(
    configWith({
      world: { width: 900, height: 600, maxCreatures: 12, minPopulation: 5, seed: 17 },
      food: { cap: 200, ratePerSecond: 12, energy: 300 },
    }),
  );
  sim.bootstrap();
  sim.run(400);
  return saveWorld(sim.world);
}

function gzip(buf: ArrayBuffer): ArrayBuffer {
  const out = gzipSync(Buffer.from(buf), { level: 4 });
  return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength) as ArrayBuffer;
}

describe('checkpoint transport', () => {
  it('tells a gzip member from a save file by its first two bytes', () => {
    const raw = savedWorld();
    expect(looksGzipped(raw)).toBe(false);
    expect(looksGzipped(gzip(raw))).toBe(true);
    expect(looksGzipped(new ArrayBuffer(0))).toBe(false);
    expect(looksGzipped(new ArrayBuffer(1))).toBe(false);
  });

  it('loads whether or not the transport already decompressed it', async () => {
    const raw = savedWorld();
    const expected = restoreSim(raw).world;

    // A server that sets Content-Encoding: gzip -- fetch hands us plain bytes.
    const passthrough = await maybeInflate(raw.slice(0));
    // A server that does not -- we get the gzip member and inflate it here.
    const compressed = await maybeInflate(gzip(raw));

    for (const [label, buf] of [
      ['already decompressed', passthrough],
      ['still compressed', compressed],
    ] as const) {
      const world = restoreSim(buf).world;
      expect(world.tick, label).toBe(expected.tick);
      expect(world.population, label).toBe(expected.population);
      expect([...world.cell.x], label).toEqual([...expected.cell.x]);
    }
  });
});

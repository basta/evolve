/**
 * Run bundles: what a headless run leaves behind for the browser to open.
 *
 * A bundle is deliberately two things with different jobs, because they have
 * very different costs. The *series* is a dense record of population
 * measurements -- a few hundred KB for a million ticks, enough to draw the
 * whole run as a graph. The *checkpoints* are full worlds, megabytes each, and
 * exist so you can land somewhere and carry on simulating from there.
 *
 * Storing the run as animation instead was measured and rejected: a million
 * ticks is 4.6 hours of motion at 60Hz, which is 45 GB of cell positions even
 * before you ask for anything watchable. Checkpoints plus a deterministic
 * simulation regenerate the same frames for nothing.
 */

import { gzipSync, gunzipSync } from 'node:zlib';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from '../config.ts';
import type { Snapshot } from '../sim/stats.ts';
import { BUNDLE_FORMAT } from './manifest.ts';
import type { CheckpointRef, RunManifest } from './manifest.ts';

export { BUNDLE_FORMAT, checkpointTicks } from './manifest.ts';
export type { CheckpointRef, RunManifest } from './manifest.ts';

const pad = (tick: number): string => String(tick).padStart(10, '0');

export class ArchiveWriter {
  private readonly series: Record<string, number[]> = {};
  private readonly checkpoints: CheckpointRef[] = [];
  private readonly dir: string;
  private readonly label: string;
  private readonly cfg: Config;
  private readonly ticks: number;
  private readonly every: number;

  // Fields are assigned explicitly rather than declared as constructor
  // parameter properties. Those are the one piece of TypeScript in common use
  // that cannot be *erased* -- they need code generated for them -- so a file
  // using them cannot be loaded by Node's built-in type stripping, which is how
  // the pool's worker threads end up loading this one. See tests/purity.test.ts.
  constructor(dir: string, label: string, cfg: Config, ticks: number, every: number) {
    this.dir = dir;
    this.label = label;
    this.cfg = cfg;
    this.ticks = ticks;
    this.every = every;
    mkdirSync(dir, { recursive: true });
  }

  addRow(snap: Snapshot): void {
    for (const [k, v] of Object.entries(snap)) {
      (this.series[k] ??= []).push(v);
    }
  }

  addCheckpoint(tick: number, world: ArrayBuffer): void {
    const file = `ck-${pad(tick)}.bin.gz`;
    // Level 4 rather than the default 6: measured on a pop-300 world it is
    // within a few percent on size and roughly half the time, and this runs
    // inside the tick loop's wall clock.
    const gz = gzipSync(Buffer.from(world), { level: 4 });
    writeFileSync(join(this.dir, file), gz);
    this.checkpoints.push({ tick, file, bytes: gz.length });
  }

  close(): RunManifest {
    const manifest: RunManifest = {
      format: BUNDLE_FORMAT,
      label: this.label,
      cfg: this.cfg,
      ticks: this.ticks,
      every: this.every,
      series: this.series,
      checkpoints: this.checkpoints,
    };
    writeFileSync(join(this.dir, 'manifest.json'), JSON.stringify(manifest));
    return manifest;
  }

  get bytesWritten(): number {
    return this.checkpoints.reduce((n, c) => n + c.bytes, 0);
  }
}

export function readManifest(dir: string): RunManifest {
  const m = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as RunManifest;
  if (m.format !== BUNDLE_FORMAT) {
    throw new Error(`run bundle format ${m.format}, expected ${BUNDLE_FORMAT}`);
  }
  return m;
}

export function readCheckpoint(dir: string, ref: CheckpointRef): ArrayBuffer {
  const gz = readFileSync(join(dir, ref.file));
  const raw = gunzipSync(gz);
  return raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer;
}

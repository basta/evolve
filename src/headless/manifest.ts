/**
 * The shape of a run bundle, shared by the headless writer and the browser
 * reader.
 *
 * Kept apart from `archive.ts` because that one reaches for `node:fs` and
 * `node:zlib`; this file is pure so the browser can import it without dragging
 * a filesystem into the bundle.
 */

import type { Config } from '../config.ts';

export const BUNDLE_FORMAT = 1;

export interface CheckpointRef {
  tick: number;
  file: string;
  bytes: number;
}

export interface RunManifest {
  format: number;
  label: string;
  cfg: Config;
  /** Ticks the run was asked for, and the sampling interval of `series`. */
  ticks: number;
  every: number;
  /**
   * Column-oriented, one array per `Snapshot` field. Columnar because it is
   * roughly half the size of an array of objects and because it is exactly the
   * shape a plot wants -- no per-frame reshaping in the UI.
   */
  series: Record<string, number[]>;
  checkpoints: CheckpointRef[];
}

/**
 * The ticks to checkpoint at, evenly spaced, always including the last one.
 *
 * The final state is the thing most likely to be looked at, so it is never the
 * one that falls off the end of a rounding error.
 */
export function checkpointTicks(ticks: number, count: number): number[] {
  if (count <= 0) return [];
  if (count === 1) return [ticks];
  const out: number[] = [];
  for (let i = 1; i <= count; i++) out.push(Math.round((ticks * i) / count));
  return out;
}

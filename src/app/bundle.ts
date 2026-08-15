/**
 * Reading a recorded run in the browser.
 *
 * Checkpoints are gzipped on disk and inflated with `DecompressionStream`,
 * which every current browser has -- no dependency, and the compressed form is
 * what crosses the network.
 *
 * The model this supports is deliberately not video playback. A checkpoint is a
 * whole live world, so landing on one and pressing play resumes the *actual*
 * recorded run: the simulation is deterministic and the event RNG's counter is
 * part of the save, so the ticks that follow are the ticks the headless run
 * produced. Frames are recomputed rather than stored, which is the only reason
 * a million-tick run fits in a few hundred megabytes.
 */

import type { CheckpointRef, RunManifest } from '../headless/manifest.ts';
import { BUNDLE_FORMAT } from '../headless/manifest.ts';

export interface LoadedRun {
  base: string;
  manifest: RunManifest;
}

export async function loadRun(base: string): Promise<LoadedRun> {
  const trimmed = base.replace(/\/+$/, '');
  const res = await fetch(`${trimmed}/manifest.json`);
  if (!res.ok) throw new Error(`no run bundle at ${trimmed} (${res.status})`);
  const manifest = (await res.json()) as RunManifest;
  if (manifest.format !== BUNDLE_FORMAT) {
    throw new Error(`run bundle format ${manifest.format}, expected ${BUNDLE_FORMAT}`);
  }
  return { base: trimmed, manifest };
}

export async function fetchCheckpoint(run: LoadedRun, ref: CheckpointRef): Promise<ArrayBuffer> {
  const res = await fetch(`${run.base}/${ref.file}`);
  if (!res.ok) throw new Error(`checkpoint ${ref.file} missing (${res.status})`);
  return maybeInflate(await res.arrayBuffer());
}

/** The two bytes every gzip member starts with. */
const GZIP_MAGIC = [0x1f, 0x8b];

/**
 * True if this still looks like gzip rather than a save file.
 *
 * Checkpoints are gzipped on disk, but whether they arrive that way is not up
 * to us: a server that recognises the `.gz` suffix answers with
 * `Content-Encoding: gzip`, and then the fetch has already inflated the body by
 * the time we see it. Vite's dev server does exactly that. Inflating anyway
 * fails with "incorrect header check", and refusing to inflate fails on any
 * host that serves the bytes untouched -- so decide from the bytes, which is
 * unambiguous either way: a save file starts with its own magic.
 */
export function looksGzipped(buf: ArrayBuffer): boolean {
  if (buf.byteLength < 2) return false;
  const head = new Uint8Array(buf, 0, 2);
  return head[0] === GZIP_MAGIC[0] && head[1] === GZIP_MAGIC[1];
}

export async function maybeInflate(buf: ArrayBuffer): Promise<ArrayBuffer> {
  if (!looksGzipped(buf)) return buf;
  const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).arrayBuffer();
}

/** The checkpoint at or before `tick`, or the first one if `tick` precedes all. */
export function checkpointFor(manifest: RunManifest, tick: number): number {
  const cks = manifest.checkpoints;
  let best = 0;
  for (let i = 0; i < cks.length; i++) if (cks[i].tick <= tick) best = i;
  return best;
}

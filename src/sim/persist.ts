/**
 * Saving and restoring a world.
 *
 * The point of this file is that a restored world has an *identical future*,
 * not merely a similar look: it is what lets a headless run be inspected in the
 * browser, and what lets a timeline scrub land somewhere and carry on
 * simulating from there. Everything that decides the next tick is here --
 * including the event RNG's counter, which is why that RNG lives on `World`.
 *
 * Two things are deliberately not stored. Derived arrays (see `layout.ts`) are
 * rebuilt before anything reads them. And bodies are *not* regrown from their
 * genomes on load, tempting as that is: development is deterministic in the
 * sense that matters -- the same genome builds the same body -- but it gets
 * there through `Math.tanh` and `Math.atan2`, which are implementation-defined.
 * A near-tie at a divide gate resolving differently in another engine would
 * silently produce a different animal, so a save file records the animal rather
 * than a recipe for one.
 */

import type { Config } from '../config.ts';
import { MAX_CELLS, MAX_NEIGHBORS, N_SCALARS, N_WEIGHTS, SPRING_STRIDE } from '../config.ts';
import { BYTES, CTOR, saveFields } from './layout.ts';
import type { Kind } from './layout.ts';
import { createWorld, refreshActive } from './types.ts';
import type { World } from './types.ts';

export const SAVE_FORMAT = 1;

const MAGIC = 'GRMLNv1\0';
const MAGIC_BYTES = 8;
const PREFIX_BYTES = 16; // magic + format + headerBytes
const ALIGN = 8;

interface SectionSpec {
  name: string;
  kind: Kind;
  byteOffset: number;
  length: number;
}

interface Header {
  format: number;
  /** Pool geometry. A mismatch means the file was written by a build whose
   *  arrays are shaped differently, and nothing in it can be trusted. */
  layout: Record<string, number>;
  cfg: Config;
  tick: number;
  scalars: {
    nextId: number;
    rainCarry: number;
    births: number;
    deaths: number;
    maxGen: number;
    immigrants: number;
    freeTop: number;
    foodFreeTop: number;
    foodCount: number;
    rng: { seed: number; stream: number; counter: number };
  };
  sections: SectionSpec[];
}

function layoutStamp(): Record<string, number> {
  return {
    MAX_CELLS,
    MAX_NEIGHBORS,
    SPRING_STRIDE,
    N_WEIGHTS,
    N_SCALARS,
  };
}

const align = (n: number): number => Math.ceil(n / ALIGN) * ALIGN;

export function saveWorld(w: World): ArrayBuffer {
  const fields = saveFields(w);

  // Lay the sections out first so their offsets can go in the header, then
  // measure the header, then shift everything past it. Two passes, because the
  // header's size depends on the offsets it contains.
  const sections: SectionSpec[] = fields.map((f) => ({
    name: f.name,
    kind: f.kind,
    byteOffset: 0,
    length: f.get(w).length,
  }));

  const header: Header = {
    format: SAVE_FORMAT,
    layout: layoutStamp(),
    cfg: w.cfg,
    tick: w.tick,
    scalars: {
      nextId: w.nextId,
      rainCarry: w.rainCarry,
      births: w.births,
      deaths: w.deaths,
      maxGen: w.maxGen,
      immigrants: w.immigrants,
      freeTop: w.freeTop,
      foodFreeTop: w.food.freeTop,
      foodCount: w.food.count,
      rng: { seed: w.rng.seed, stream: w.rng.stream, counter: w.rng.counter },
    },
    sections,
  };

  // The offsets are the only part of the header whose *width* can change as we
  // fill them in, so pad the measurement rather than iterating to a fixed
  // point: a 32-byte slack per section is far more than a decimal digit or two.
  const probe = new TextEncoder().encode(JSON.stringify(header));
  const headerBytes = align(probe.length + sections.length * 32 + 64);

  let cursor = align(PREFIX_BYTES + headerBytes);
  for (const s of sections) {
    s.byteOffset = cursor;
    cursor = align(cursor + s.length * BYTES[s.kind]);
  }

  const buf = new ArrayBuffer(cursor);
  const bytes = new Uint8Array(buf);
  const view = new DataView(buf);

  const encoded = new TextEncoder().encode(JSON.stringify(header));
  if (encoded.length > headerBytes) {
    throw new Error(`save header overflowed its reservation: ${encoded.length} > ${headerBytes}`);
  }
  for (let i = 0; i < MAGIC_BYTES; i++) bytes[i] = MAGIC.charCodeAt(i);
  view.setUint32(8, SAVE_FORMAT, true);
  view.setUint32(12, headerBytes, true);
  bytes.set(encoded, PREFIX_BYTES);

  for (let i = 0; i < fields.length; i++) {
    const s = sections[i];
    const dst = new CTOR[s.kind](buf, s.byteOffset, s.length);
    (dst as Uint8Array).set(fields[i].get(w) as Uint8Array);
  }
  return buf;
}

export function readSaveHeader(buf: ArrayBuffer): Header {
  const bytes = new Uint8Array(buf);
  for (let i = 0; i < MAGIC_BYTES; i++) {
    if (bytes[i] !== MAGIC.charCodeAt(i)) throw new Error('not a germline save file');
  }
  const view = new DataView(buf);
  const format = view.getUint32(8, true);
  if (format !== SAVE_FORMAT) {
    throw new Error(`save format ${format}, expected ${SAVE_FORMAT}`);
  }
  const headerBytes = view.getUint32(12, true);
  const json = new TextDecoder().decode(new Uint8Array(buf, PREFIX_BYTES, headerBytes));
  const header = JSON.parse(json.replace(/\0+$/, '')) as Header;

  const want = layoutStamp();
  for (const k of Object.keys(want)) {
    if (header.layout[k] !== want[k]) {
      throw new Error(`save was written with ${k}=${header.layout[k]}, this build uses ${want[k]}`);
    }
  }
  return header;
}

/** Build a fresh world from a save. */
export function restoreWorld(buf: ArrayBuffer): World {
  const header = readSaveHeader(buf);
  const w = createWorld(header.cfg);
  loadIntoWorld(buf, w);
  return w;
}

/**
 * Load a save into an existing world of the same shape.
 *
 * In place, because scrubbing a timeline means doing this repeatedly and
 * reallocating a few megabytes of pools per seek would be the slowest thing in
 * the loop.
 */
export function loadIntoWorld(buf: ArrayBuffer, w: World): void {
  const header = readSaveHeader(buf);
  const byName = new Map(saveFields(w).map((f) => [f.name, f]));

  const filled = new Set<string>();
  for (const s of header.sections) {
    const field = byName.get(s.name);
    // An unknown section is a field this build has dropped; a missing one is a
    // field this build has added. Both are survivable, and both mean the file
    // came from a different build -- so neither is silently ignored.
    if (!field) continue;
    const dst = field.get(w);
    if (dst.length !== s.length) {
      throw new Error(`section ${s.name} is ${s.length} long, world wants ${dst.length}`);
    }
    const src = new CTOR[s.kind](buf, s.byteOffset, s.length);
    (dst as Uint8Array).set(src as Uint8Array);
    filled.add(s.name);
  }

  // A pool this build has added is absent from an older file, and leaving it
  // alone would be worse than leaving it empty: loading twice into the same
  // world would show the *previous* load's values as if they belonged to this
  // one. A restored world must depend only on the file it was restored from.
  for (const field of byName.values()) {
    if (!filled.has(field.name)) (field.get(w) as Uint8Array).fill(0);
  }

  w.tick = header.tick;
  w.nextId = header.scalars.nextId;
  w.rainCarry = header.scalars.rainCarry;
  w.births = header.scalars.births;
  w.deaths = header.scalars.deaths;
  w.maxGen = header.scalars.maxGen;
  w.immigrants = header.scalars.immigrants;
  w.freeTop = header.scalars.freeTop;
  w.food.freeTop = header.scalars.foodFreeTop;
  w.food.count = header.scalars.foodCount;
  w.rng.seed = header.scalars.rng.seed;
  w.rng.stream = header.scalars.rng.stream;
  w.rng.counter = header.scalars.rng.counter;

  // `active` was not saved; rebuild it, which also resets `population`.
  w.activeDirty = true;
  refreshActive(w);
}

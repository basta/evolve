/**
 * The render packet: everything the main thread needs to draw and inspect a
 * world that lives in a worker.
 *
 * The packet is copied into a *shadow* `World` -- a real one, built by
 * `createWorld` with the same config -- rather than into some parallel
 * scene-graph structure. That is the whole trick: `render`, `snapshot`, the
 * inspector and `pick` keep reading a `World` exactly as they always have, and
 * none of them learn that a worker exists.
 *
 * Sections are capacity-strided, so every index in the shadow world means what
 * it means in the real one and nothing has to be remapped. That also makes each
 * section a flat `set()` -- a memcpy -- rather than a gather over live slots,
 * which is both simpler and faster than packing densely would be.
 *
 * `SharedArrayBuffer` would avoid the copy, but it needs COOP/COEP headers,
 * makes `createWorld` allocator-aware, and lets the renderer read a body
 * halfway through a Jacobi pass. The copy costs a fraction of a millisecond.
 */

import { BYTES, CTOR, poolFields } from '../sim/layout.ts';
import type { Field, Kind } from '../sim/layout.ts';
import { buildFoodHash } from '../sim/food.ts';
import { refreshActive } from '../sim/types.ts';
import type { World } from '../sim/types.ts';

/**
 * Pools the main thread reads, by name. Everything else stays in the worker.
 *
 * The second group exists for the close-up skins, and it is worth being precise
 * about why: a skin is a *reading* of the simulation, so pigment really is the
 * morphogen field, plate orientation really is the direction development gave
 * each cell, and a muscle really does brighten in proportion to how hard it is
 * pulling this tick. None of that data was ever shipped, because the wire
 * renderer never asked for it -- so the skins silently drew from a shadow world
 * full of zeros: every muscle at rest, every plate aligned, every pigment cell
 * empty. It looked plausible, which is exactly what made it worth a test
 * (`packet.test.ts` now renders both worlds through every skin).
 *
 * What is deliberately *not* here is as important. `cell.nbr` and `cell.deg`
 * would be 63 KB a frame on their own, and the only thing skins wanted them for
 * -- which cells sit on the outline -- falls out of the surface springs a body
 * already ships (`surfaceCells`). `spring.distSeed` is the mean of its
 * endpoints' `cell.distSeed`, so it is another 32 KB of something derivable.
 * Together those two omissions are worth more than everything added here.
 */
const RENDER_NAMES = new Set([
  'cell.x',
  'cell.y',
  'cell.type',
  'spring.a',
  'spring.b',
  'spring.muscle',
  'food.x',
  'food.y',
  'food.alive',
  'scalars',
  // For the skins. Chemistry and heading are written once, at development; the
  // spring lengths change every tick and are what makes a body look alive.
  'cell.chemA',
  'cell.chemB',
  'cell.chemC',
  'cell.dir',
  'cell.distSeed',
  'spring.rest',
  'spring.rest0',
  'spring.surface',
  // Not read by the renderer: the gallery grows its exhibits from genomes, and
  // a hall-of-fame entry outlives the creature it came from, so the weights
  // have to be on this side *before* that creature dies. Shipping them every
  // frame is a memcpy of data that only changes at births; the alternative is a
  // request/response protocol this worker deliberately does not have.
  'weights',
]);

/** Scalar slots in the packet header, in order. */
const HEADER = [
  'tick',
  'population',
  'foodCount',
  'births',
  'deaths',
  'maxGen',
  'immigrants',
  'nextId',
  'ticksPerSec',
  'seeking',
  'replaying',
  // The present, and the oldest tick the rewind buffer can still reach. Both
  // are properties of the *recording*, not of the world, which is why they
  // travel in the header rather than being read off the shadow world.
  'liveTick',
  'historyStart',
] as const;

const HEADER_BYTES = 128; // 16 float64 slots, room to grow without a version bump
const ALIGN = 8;

interface Section {
  field: Field;
  kind: Kind;
  byteOffset: number;
  length: number;
}

export interface PacketPlan {
  sections: Section[];
  byteLength: number;
}

/**
 * Compute the layout once, at startup. Both sides derive it from their own
 * world, and because both worlds were built by `createWorld` from the same
 * config, both arrive at the same offsets.
 */
export function planPacket(w: World): PacketPlan {
  const fields = poolFields(w).filter(
    (f) => RENDER_NAMES.has(f.name) || f.name.startsWith('cr.'),
  );
  const sections: Section[] = [];
  let cursor = HEADER_BYTES;
  for (const field of fields) {
    const length = field.get(w).length;
    sections.push({ field, kind: field.kind, byteOffset: cursor, length });
    cursor = Math.ceil((cursor + length * BYTES[field.kind]) / ALIGN) * ALIGN;
  }
  return { sections, byteLength: cursor };
}

export function allocPacket(plan: PacketPlan): ArrayBuffer {
  return new ArrayBuffer(plan.byteLength);
}

export interface PacketMeta {
  ticksPerSec: number;
  seeking: boolean;
  replaying: boolean;
  liveTick: number;
  historyStart: number;
}

export function writePacket(w: World, plan: PacketPlan, buf: ArrayBuffer, meta: PacketMeta): void {
  const head = new Float64Array(buf, 0, HEADER.length);
  const values: Record<(typeof HEADER)[number], number> = {
    tick: w.tick,
    population: w.population,
    foodCount: w.food.count,
    births: w.births,
    deaths: w.deaths,
    maxGen: w.maxGen,
    immigrants: w.immigrants,
    nextId: w.nextId,
    ticksPerSec: meta.ticksPerSec,
    seeking: meta.seeking ? 1 : 0,
    replaying: meta.replaying ? 1 : 0,
    liveTick: meta.liveTick,
    historyStart: meta.historyStart,
  };
  for (let i = 0; i < HEADER.length; i++) head[i] = values[HEADER[i]];

  for (const s of plan.sections) {
    const dst = new CTOR[s.kind](buf, s.byteOffset, s.length);
    (dst as Uint8Array).set(s.field.get(w) as Uint8Array);
  }
}

/**
 * Copy a packet into the shadow world and put back the two derived structures
 * the renderer needs: the dense active list and the food bucket hash. Both are
 * rebuilt rather than shipped -- `buildFoodHash` is one linear pass and costs
 * far less than the 200 KB the index would add to every frame.
 */
export function applyPacket(shadow: World, plan: PacketPlan, buf: ArrayBuffer): PacketMeta {
  const head = new Float64Array(buf, 0, HEADER.length);
  const at = (k: (typeof HEADER)[number]): number => head[HEADER.indexOf(k)];

  for (const s of plan.sections) {
    const src = new CTOR[s.kind](buf, s.byteOffset, s.length);
    (s.field.get(shadow) as Uint8Array).set(src as Uint8Array);
  }

  shadow.tick = at('tick');
  shadow.births = at('births');
  shadow.deaths = at('deaths');
  shadow.maxGen = at('maxGen');
  shadow.immigrants = at('immigrants');
  shadow.nextId = at('nextId');
  shadow.food.count = at('foodCount');

  shadow.activeDirty = true;
  refreshActive(shadow);
  buildFoodHash(shadow);

  return {
    ticksPerSec: at('ticksPerSec'),
    seeking: at('seeking') !== 0,
    replaying: at('replaying') !== 0,
    liveTick: at('liveTick'),
    historyStart: at('historyStart'),
  };
}

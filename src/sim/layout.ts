/**
 * The pool inventory: every typed array in a world, discovered rather than
 * listed.
 *
 * A save format that enumerates its fields by hand fails the same way every
 * time -- somebody adds an array to `types.ts`, nobody adds it here, and worlds
 * written afterwards restore into a subtly different simulation that still
 * looks plausible. So the inventory is taken from the live object, and the only
 * hand-written list is the *opt-out*: arrays that are recomputed from scratch
 * before anything reads them. Forgetting to classify a new array makes it
 * saved, which is the harmless direction.
 */

import type { World } from './types.ts';

export type Kind = 'f32' | 'i32' | 'u8' | 'i8';

export type Pool = Float32Array | Int32Array | Uint8Array | Int8Array;

export interface Field {
  /** Stable identifier written into the file, e.g. `cell.x`. */
  name: string;
  kind: Kind;
  get(w: World): Pool;
}

const KINDS: [new (n: number) => Pool, Kind][] = [
  [Float32Array, 'f32'],
  [Int32Array, 'i32'],
  [Uint8Array, 'u8'],
  [Int8Array, 'i8'],
];

export const CTOR: Record<Kind, new (buf: ArrayBuffer, off: number, len: number) => Pool> = {
  f32: Float32Array,
  i32: Int32Array,
  u8: Uint8Array,
  i8: Int8Array,
};

export const BYTES: Record<Kind, number> = { f32: 4, i32: 4, u8: 1, i8: 1 };

/**
 * Arrays that are *derived*: rewritten in full, from other state, before any
 * reader touches them in a tick. Saving them would be harmless but wasteful;
 * the reason each one qualifies is worth stating, because "it gets recomputed"
 * is true of several arrays that still have to be saved.
 */
export const DERIVED: ReadonlySet<string> = new Set([
  // `springPass` writes every adjacency slot of every live spring before
  // `gatherPass` and `dragPass` read them, every tick.
  'cell.corrX',
  'cell.corrY',
  'cell.axisX',
  'cell.axisY',
  // `updateMuscles` rewrites this for every spring of every active creature, on
  // both the mature and the developing branch, before `springPass` reads it.
  'spring.rest',
  // `buildFoodHash` rebuilds the whole index at the top of every tick.
  'food.bucketStart',
  'food.bucketFill',
  'food.items',
  // `refreshActive` rebuilds this whenever `activeDirty` is set, which a
  // restore sets unconditionally.
  'active',
  // `contactPass` rebuilds its index and zeroes its accumulators at the top of
  // every pass, and reads nothing it did not just write.
  'contact.bucketStart',
  'contact.bucketFill',
  'contact.items',
  'contact.pushX',
  'contact.pushY',
]);

const GROUPS = ['cell', 'spring', 'cr', 'food', 'contact'] as const;

/** Every typed array in the world, in a stable order. */
export function poolFields(w: World): Field[] {
  const out: Field[] = [];
  for (const group of GROUPS) {
    const obj = w[group] as unknown as Record<string, unknown>;
    for (const key of Object.keys(obj).sort()) {
      const kind = kindOf(obj[key]);
      if (!kind) continue; // `food.cols`, `food.count` and friends are scalars
      out.push({
        name: `${group}.${key}`,
        kind,
        get: (ww) => (ww[group] as unknown as Record<string, Pool>)[key],
      });
    }
  }
  // Top-level pools. `freeSlots` looks derived and is not: the order of the
  // free stack decides which slot the next birth reuses, so it is determinism
  // state and has to survive a round trip exactly.
  out.push({ name: 'weights', kind: 'f32', get: (ww) => ww.weights });
  out.push({ name: 'scalars', kind: 'f32', get: (ww) => ww.scalars });
  out.push({ name: 'active', kind: 'i32', get: (ww) => ww.active });
  out.push({ name: 'freeSlots', kind: 'i32', get: (ww) => ww.freeSlots });
  return out;
}

/** Everything a faithful save has to carry. */
export function saveFields(w: World): Field[] {
  return poolFields(w).filter((f) => !DERIVED.has(f.name));
}

function kindOf(v: unknown): Kind | null {
  for (const [ctor, kind] of KINDS) if (v instanceof ctor) return kind;
  return null;
}

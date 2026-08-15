/**
 * The host and the shader must agree about where every field is.
 *
 * `src/gpu/layout.ts` says a creature's `energy` is word 4 of a 40-word record;
 * `src/gpu/wgsl/common.ts` says the same thing again, longhand, as the fifth
 * member of `struct Creature`. Both files' headers point at this test, because
 * the duplication is deliberate -- a generated struct would be unreadable, and
 * this is the file someone debugging a kernel stares at -- but a duplicated
 * layout that nothing checks is a landmine. Insert one field in the WGSL and
 * every subsequent field silently means something else: no compiler complains,
 * no shader fails, the simulation just starts reading a creature's hue as its
 * energy and the bug looks like biology.
 *
 * So: parse the struct declarations, and hold them to what layout.ts claims.
 *
 * This test needs no GPU. It is string parsing on both sides, which is the point
 * -- it must run on the CI machine that has no adapter, and it is exactly the
 * failure a machine with a GPU would have the hardest time diagnosing.
 */

import { describe, expect, it } from 'vitest';
import { MAX_NEIGHBORS } from '../src/config.ts';
import {
  CELL_F,
  CELL_NBR,
  CELL_U,
  CELL_WORDS,
  CREATURE_F,
  CREATURE_I,
  CREATURE_U,
  CREATURE_WORDS,
  FOOD_WORDS,
  SPRING_F,
  SPRING_I,
  SPRING_U,
  SPRING_WORDS,
} from '../src/gpu/layout.ts';
import {
  STRUCT_CELL,
  STRUCT_CREATURE,
  STRUCT_FOOD,
  STRUCT_SPRING,
} from '../src/gpu/wgsl/common.ts';

interface Member {
  name: string;
  /** 'f32' | 'u32' | 'i32', or 'array' for the neighbour table. */
  ty: string;
  /** Word index of the member's first word. */
  word: number;
  /** How many 4-byte words it occupies. */
  size: number;
}

/**
 * Walk a `struct` body and assign each member a word offset.
 *
 * Every member of every one of these structs is a 4-byte scalar or an array of
 * them, which makes the offset rule just "count what came before". That is not
 * an accident: WGSL would otherwise align a vec3 to 16 bytes and put a hole in
 * the record that the host's typed-array view would not know about. If a vector
 * type ever appears here this parser will be wrong, so it refuses to guess.
 */
function members(src: string): Member[] {
  const body = src.slice(src.indexOf('{') + 1, src.lastIndexOf('}'));
  const out: Member[] = [];
  let word = 0;
  for (const raw of body.split(',')) {
    const line = raw.trim();
    if (line === '') continue;
    const scalar = /^(\w+)\s*:\s*(f32|u32|i32)$/.exec(line);
    if (scalar) {
      out.push({ name: scalar[1], ty: scalar[2], word, size: 1 });
      word += 1;
      continue;
    }
    // `nbr: array<u32, 16>` -- the comma inside the type means this arrives as
    // two fragments, so match the head and consume the count from the next one.
    const arr = /^(\w+)\s*:\s*array<(f32|u32|i32)$/.exec(line);
    if (arr) {
      out.push({ name: arr[1], ty: 'array', word, size: NaN });
      continue;
    }
    const count = /^(\d+)>$/.exec(line);
    if (count && out.length > 0 && Number.isNaN(out[out.length - 1].size)) {
      const last = out[out.length - 1];
      last.size = Number(count[1]);
      word += last.size;
      continue;
    }
    throw new Error(`unparsed WGSL struct member: ${JSON.stringify(line)}`);
  }
  return out;
}

/** Every member by name, for asserting one field at a time. */
function byName(src: string): Map<string, Member> {
  return new Map(members(src).map((m) => [m.name, m]));
}

/** Total words the struct occupies, which is the stride the host indexes with. */
function words(src: string): number {
  const m = members(src);
  const last = m[m.length - 1];
  return last.word + last.size;
}

/**
 * Assert a table of host offsets against a parsed struct.
 *
 * `expectTy` is checked too, because a field agreeing on *where* it is while
 * disagreeing on what it is would be just as silent: the host writing an i32 -1
 * where the shader reads a u32 gets 4294967295, and `seedCell` would be a
 * plausible-looking cell index rather than "none".
 */
function expectFields(
  struct: string,
  table: Record<string, number>,
  expectTy: string,
  label: string,
): void {
  const m = byName(struct);
  for (const [name, word] of Object.entries(table)) {
    const found = m.get(name);
    expect(found, `${label}.${name} is missing from the WGSL struct`).toBeDefined();
    expect(found?.word, `${label}.${name} word index`).toBe(word);
    expect(found?.ty, `${label}.${name} type`).toBe(expectTy);
  }
}

describe('WGSL structs match src/gpu/layout.ts', () => {
  it('parses a struct into word offsets', () => {
    // A guard on the parser itself: the assertions below are only worth
    // anything if this does what it claims.
    const m = byName(`struct T { a: f32, b: u32, c: array<u32, 3>, d: i32, }`);
    expect(m.get('a')).toEqual({ name: 'a', ty: 'f32', word: 0, size: 1 });
    expect(m.get('b')?.word).toBe(1);
    expect(m.get('c')).toEqual({ name: 'c', ty: 'array', word: 2, size: 3 });
    expect(m.get('d')?.word).toBe(5);
  });

  it('rejects a member it does not understand rather than guessing', () => {
    expect(() => members(`struct T { a: vec2<f32>, }`)).toThrow(/unparsed/);
  });

  it('Cell', () => {
    expectFields(STRUCT_CELL, CELL_F, 'f32', 'CELL_F');
    expectFields(STRUCT_CELL, CELL_U, 'u32', 'CELL_U');
    const nbr = byName(STRUCT_CELL).get('nbr');
    expect(nbr?.word, 'CELL_NBR').toBe(CELL_NBR);
    expect(nbr?.size, 'the incident-spring table is MAX_NEIGHBORS wide').toBe(MAX_NEIGHBORS);
    expect(words(STRUCT_CELL), 'CELL_WORDS').toBe(CELL_WORDS);
  });

  it('Spring', () => {
    expectFields(STRUCT_SPRING, SPRING_F, 'f32', 'SPRING_F');
    expectFields(STRUCT_SPRING, SPRING_U, 'u32', 'SPRING_U');
    expectFields(STRUCT_SPRING, SPRING_I, 'i32', 'SPRING_I');
    expect(words(STRUCT_SPRING), 'SPRING_WORDS').toBe(SPRING_WORDS);
  });

  it('Creature', () => {
    expectFields(STRUCT_CREATURE, CREATURE_F, 'f32', 'CREATURE_F');
    expectFields(STRUCT_CREATURE, CREATURE_U, 'u32', 'CREATURE_U');
    expectFields(STRUCT_CREATURE, CREATURE_I, 'i32', 'CREATURE_I');
    expect(words(STRUCT_CREATURE), 'CREATURE_WORDS').toBe(CREATURE_WORDS);
  });

  it('Food', () => {
    expect(words(STRUCT_FOOD), 'FOOD_WORDS').toBe(FOOD_WORDS);
  });

  it('every WGSL member is claimed by exactly one host table', () => {
    // The other direction: the tests above prove every *host* offset is right,
    // which a WGSL struct with an extra unclaimed field in the middle of it
    // would also satisfy -- by shifting everything after it, undetectably,
    // if the host table happened not to mention those fields.
    const cases: [string, string, Record<string, number>[]][] = [
      ['Cell', STRUCT_CELL, [CELL_F, CELL_U]],
      ['Spring', STRUCT_SPRING, [SPRING_F, SPRING_U, SPRING_I]],
      ['Creature', STRUCT_CREATURE, [CREATURE_F, CREATURE_U, CREATURE_I]],
    ];
    for (const [label, struct, tables] of cases) {
      const claimed = new Set(tables.flatMap((t) => Object.keys(t)));
      for (const m of members(struct)) {
        // Padding and the neighbour table are addressed by their own constants.
        if (m.name.startsWith('_pad') || m.ty === 'array') continue;
        expect(claimed.has(m.name), `${label}.${m.name} is in the WGSL but no host table`).toBe(
          true,
        );
      }
    }
  });

  it('the records are 16-byte aligned, as the storage layout requires', () => {
    // A storage buffer's array stride must be a multiple of 16. Nothing in the
    // pipeline checks this until a shader module fails to compile with a message
    // about `@stride`, which is a long way from the line that caused it.
    for (const n of [CELL_WORDS, SPRING_WORDS, CREATURE_WORDS, FOOD_WORDS]) {
      expect(n % 4).toBe(0);
    }
  });
});

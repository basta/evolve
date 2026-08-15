/**
 * Sine lookup table.
 *
 * Muscle rest lengths are recomputed for every muscle spring every tick, which
 * makes Math.sin the single hottest transcendental in the loop. A 4096-entry
 * table with linear interpolation is well under a pixel of error at our
 * amplitudes and measurably cheaper.
 */

const BITS = 12;
const SIZE = 1 << BITS; // 4096
const MASK = SIZE - 1;
const TWO_PI = Math.PI * 2;
const SCALE = SIZE / TWO_PI;

const TABLE = new Float32Array(SIZE + 1);
for (let i = 0; i <= SIZE; i++) TABLE[i] = Math.sin((i * TWO_PI) / SIZE);

/** sin(x) for any real x, via table + linear interpolation. */
export function fastSin(x: number): number {
  const t = x * SCALE;
  const i = Math.floor(t);
  const f = t - i;
  const a = i & MASK;
  return TABLE[a] + (TABLE[a + 1] - TABLE[a]) * f;
}

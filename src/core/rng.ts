/**
 * Counter-based RNG.
 *
 * Every draw is a pure hash of (seed, stream, counter) rather than a mutating
 * state word. Two consequences we care about: a run replays exactly from its
 * seed, and the result does not depend on the order threads happen to execute
 * in -- which is what makes the same math portable to a GPU or a worker later.
 */

/** 32-bit integer avalanche (lowbias32). */
export function hashU32(x: number): number {
  x = Math.imul(x ^ (x >>> 16), 0x21f0aaad);
  x = Math.imul(x ^ (x >>> 15), 0x735a2d97);
  return (x ^ (x >>> 15)) >>> 0;
}

/** Uniform [0,1) from three integer coordinates. */
export function rand3(seed: number, stream: number, counter: number): number {
  const h = hashU32(
    (seed ^ Math.imul(stream, 0x9e3779b1) ^ Math.imul(counter, 0x85ebca6b)) | 0,
  );
  return h / 4294967296;
}

/**
 * A cursor over one deterministic stream. Holds a counter rather than a state
 * word, so `at(n)` can jump anywhere in the stream without replaying it.
 */
export class Rng {
  seed: number;
  stream: number;
  counter: number;

  constructor(seed: number, stream = 0, counter = 0) {
    this.seed = seed | 0;
    this.stream = stream | 0;
    this.counter = counter | 0;
  }

  /** Uniform [0,1). */
  next(): number {
    return rand3(this.seed, this.stream, this.counter++);
  }

  /** Uniform [lo,hi). */
  range(lo: number, hi: number): number {
    return lo + (hi - lo) * this.next();
  }

  /** Standard normal, Box-Muller. Both draws are consumed so the counter
   *  advances predictably whether or not the second value is used. */
  gauss(): number {
    const u = 1 - this.next(); // avoid log(0)
    const v = this.next();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }
}

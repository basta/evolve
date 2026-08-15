/**
 * Toroidal world helpers.
 *
 * A body is wrapped as a whole unit when its centroid leaves the world, so a
 * creature's own cells are never split across the seam and intra-body physics
 * needs no wrapping at all. Only cross-body distances -- food queries, sensing,
 * click picking -- go through here.
 */

/** Shortest signed delta from a to b on a circle of circumference `size`. */
export function wrapDelta(d: number, size: number): number {
  const half = size * 0.5;
  if (d > half) return d - size;
  if (d < -half) return d + size;
  return d;
}

/** Fold a coordinate back into [0, size). */
export function wrapCoord(v: number, size: number): number {
  if (v >= size) return v - size * Math.floor(v / size);
  if (v < 0) return v - size * Math.floor(v / size);
  return v;
}

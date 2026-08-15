/**
 * Read-only queries over a world.
 *
 * Separated from `Sim` because they need only the pools, not the machinery that
 * advances them -- which means the page can run them against the shadow world a
 * render packet fills, with no round trip to the worker that owns the real one.
 */

import { wrapDelta } from '../core/toroid.ts';
import { refreshActive } from './types.ts';
import type { World } from './types.ts';

/** Nearest creature to a point, or -1. Toroidal, so the seam is not a wall. */
export function pickCreature(w: World, x: number, y: number, maxDist: number): number {
  refreshActive(w);
  let best = -1;
  let best2 = maxDist * maxDist;
  for (let a = 0; a < w.activeCount; a++) {
    const s = w.active[a];
    const dx = wrapDelta(w.cr.cx[s] - x, w.cfg.world.width);
    const dy = wrapDelta(w.cr.cy[s] - y, w.cfg.world.height);
    const d2 = dx * dx + dy * dy;
    if (d2 < best2) {
      best2 = d2;
      best = s;
    }
  }
  return best;
}

/**
 * The slot currently holding creature `id`, or -1.
 *
 * Slots are recycled the tick after a death, so anything that remembers a
 * selection across frames has to remember the id and look the slot up again --
 * otherwise a birth quietly swaps a different animal in under the same panel.
 */
export function slotOfId(w: World, id: number): number {
  refreshActive(w);
  for (let a = 0; a < w.activeCount; a++) {
    const s = w.active[a];
    if (w.cr.id[s] === id) return s;
  }
  return -1;
}

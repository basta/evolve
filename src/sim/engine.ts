/**
 * The seam between "what the physics means" and "who computes it".
 *
 * v0 ships exactly one implementation (CpuEngine). The interface exists so a
 * WASM/SIMD or wgpu implementation can be dropped in later and held to the
 * recorded-trajectory oracle without touching world.ts, development, or the
 * renderer. No stub, no dead code -- just the boundary.
 */

import type { World } from './types.ts';

export interface Engine {
  readonly name: string;
  /** Advance physics by exactly one tick. Energy, growth, birth and death are
   *  the world's business, not the engine's. */
  step(w: World): void;
}

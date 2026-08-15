/**
 * A private one-creature aquarium, for showing an animal the main view is not
 * currently looking at.
 *
 * The gallery holds genomes rather than bodies, so a card has to *grow* its
 * exhibit before it can show one -- which is the point: what a card animates is
 * development, the indirection the whole project is about, from one seed cell
 * to a swimming body.
 *
 * A tank is deliberately not a `Sim`. It owns a bare `World` and a bare
 * `CpuEngine`, exactly as the `?lab` scene does, so there is no path by which
 * food can rain, a creature can starve or reproduce, or anything can draw from
 * an RNG. Tanks consume no randomness at all -- `growthStep` and `CpuEngine`
 * both take none -- so however many of them are running, they cannot perturb
 * the simulation in the worker.
 */

import type { Config } from '../config.ts';
import { tankConfig } from '../sim/world.ts';
import { setGenome } from '../sim/genome.ts';
import { allocCreature, freeCreature } from '../sim/body.ts';
import { growTick, seedCreature } from '../sim/develop.ts';
import { CpuEngine } from '../sim/physics.ts';
import { G, createWorld, scalarBase } from '../sim/types.ts';
import type { World } from '../sim/types.ts';
import { cameraView } from '../render/camera.ts';
import type { View } from '../render/renderer.ts';
import { Stage } from '../config.ts';

/**
 * Tank size, in world units.
 *
 * Bounded below by the renderer, not by the physics. A view that straddles the
 * world seam draws the wrapped copy of the world too, and `collectVisible` culls
 * a still-developing body by `MAX_CELLS * spacing` (286) rather than its real
 * radius -- so if the tank is small enough for both copies to pass that test,
 * the card shows the same animal twice. Staying above `viewSpan/2 + 286` avoids
 * it; at the card scale below that is ~346, and this is a comfortable margin.
 */
const TANK_SIZE = 600;

/**
 * Device pixels per world unit on a card.
 *
 * Fixed rather than fitted to each body, for two reasons. Cards stay comparable
 * -- a big animal looks bigger than a small one, which is most of what you want
 * from a grid of them -- and it keeps every card above the renderer's
 * `SKELETON_SCALE`, below which cells stop being drawn and a body reads as bare
 * wire. Fitting would also mean reading `cr.radius`, which is stale until the
 * body matures.
 */
export const CARD_SCALE = 2.5;

/** Ticks a single frame may run, however long the frame took. Without a cap, a
 *  backgrounded tab returns and every card fast-forwards through its own life. */
const MAX_CATCHUP = 4;

export class Tank {
  readonly world: World;
  private readonly engine = new CpuEngine();
  /** Wall-clock milliseconds owed to the simulation. */
  private owed = 0;

  /** `cfg` must come from the world being observed, never from `defaultConfig`:
   *  development reads `physics.spacing`, `dev.*` and `genome.maxSteps`, so a
   *  tank built from the wrong config grows a different animal than the one the
   *  main view is showing. */
  constructor(cfg: Config) {
    this.world = createWorld(tankConfig(cfg, TANK_SIZE));
  }

  get grown(): boolean {
    return this.world.cr.stage[0] === Stage.Mature;
  }

  /**
   * Put a genome in the tank and start it growing.
   *
   * Also the replay path. The order matters: `growthStep` asks the genome how
   * many steps it wants, so the genome has to be in place before the seed cell
   * is. Resetting `tick` matters too -- it is the phase argument of every
   * muscle, so without it a replay comes back with a different gait, and two
   * cards showing the same genome would not look alike.
   */
  build(weights: Float32Array, scalars: Float32Array): void {
    const w = this.world;
    freeCreature(w, 0);
    w.tick = 0;
    this.owed = 0;
    allocCreature(w, 1, 0, -1);
    setGenome(w, 0, weights, scalars);
    w.cr.hue[0] = w.scalars[scalarBase(0) + G.hue];
    seedCreature(w, 0, w.cfg.world.width / 2, w.cfg.world.height / 2, 0);
  }

  /**
   * Advance by elapsed wall-clock time rather than by frame, so an exhibit
   * swims at the same speed on a 60Hz and a 144Hz display.
   */
  step(elapsedMs: number): void {
    const w = this.world;
    if (!w.cr.alive[0]) return;
    const perTick = 1000 / w.cfg.tickRate;
    this.owed = Math.min(this.owed + elapsedMs, perTick * MAX_CATCHUP);
    while (this.owed >= perTick) {
      this.owed -= perTick;
      this.engine.step(w);
      growTick(w, 0);
    }
  }

  /**
   * Frame the exhibit. Snapped to the centroid rather than eased toward it:
   * `wrapBodies` moves a body by exactly one world width when it crosses the
   * seam, and a camera easing after that would sweep the whole tank.
   */
  view(canvasW: number, canvasH: number): View {
    const cr = this.world.cr;
    return cameraView({ x: cr.cx[0], y: cr.cy[0], scale: CARD_SCALE }, canvasW, canvasH);
  }
}

/**
 * The tick: everything that is not physics.
 *
 * Food rains, mouths eat, bodies burn energy, empty creatures die and rot into
 * food, full creatures split. That is the entire selective regime. There is no
 * fitness function, no scoring, no ranking, nothing anywhere in this file that
 * evaluates how good a creature is. Genomes that build bodies which cannot
 * reach food run out of energy; genomes that build bodies which can, don't.
 */

import { MAX_CELLS, Stage } from '../config.ts';
import type { Config } from '../config.ts';
import { wrapCoord } from '../core/toroid.ts';
import { allocCreature, freeCreature, metabolism } from './body.ts';
import { growTick, growToMaturity, seedCreature } from './develop.ts';
import { CpuEngine } from './physics.ts';
import type { Engine } from './engine.ts';
import { buildFoodHash, findEdibleFood, rainFood, removeFood, spawnFood } from './food.ts';
import { mutateInto, randomGenome, setGenome } from './genome.ts';
import { loadIntoWorld, readSaveHeader } from './persist.ts';
import { pickCreature } from './query.ts';
import { senseAll, updateMotion } from './sense.ts';
import { G, cellBase, createWorld, refreshActive, scalarBase, weightBase } from './types.ts';
import type { World } from './types.ts';
import { N_SCALARS, N_WEIGHTS } from '../config.ts';

/** A world plus the machinery to run it. Owning the engine here keeps the
 *  pools free of anything that is not simulation state. */
export class Sim {
  readonly world: World;
  readonly engine: Engine;
  /** A private one-creature world used to audition immigrant genomes without
   *  disturbing the real one's clock or physics. Built lazily; most worlds
   *  above their population floor never need it.
   *
   *  It draws from *this* world's rng, never its own, so an audition is part of
   *  the parent's deterministic stream and the scratch world holds no state a
   *  restored save would have to reproduce. */
  private scratch: Sim | null = null;

  constructor(cfg: Config, engine: Engine = new CpuEngine()) {
    this.world = createWorld(cfg);
    this.engine = engine;
  }

  /** Populate an empty world with filtered immigrants. */
  bootstrap(n = this.world.cfg.world.minPopulation): void {
    for (let i = 0; i < n; i++) this.injectImmigrant();
    refreshActive(this.world);
  }

  tick(): void {
    const w = this.world;
    const cr = w.cr;

    refreshActive(w);
    for (let a = 0; a < w.activeCount; a++) {
      const s = w.active[a];
      cr.pcx[s] = cr.cx[s];
      cr.pcy[s] = cr.cy[s];
    }

    this.engine.step(w);
    buildFoodHash(w);
    rainFood(w, this.world.rng);
    this.grow();
    senseAll(w);
    this.eatAndBurn();
    this.reproduce();
    this.topUpPopulation();
  }

  run(ticks: number): void {
    for (let i = 0; i < ticks; i++) this.tick();
  }

  /** Advance development for anything still growing. */
  private grow(): void {
    const w = this.world;
    for (let a = 0; a < w.activeCount; a++) growTick(w, w.active[a]);
  }

  private eatAndBurn(): void {
    const w = this.world;
    const cr = w.cr;
    const e = w.cfg.energy;
    const foodEnergy = w.cfg.food.energy;

    for (let a = 0; a < w.activeCount; a++) {
      const s = w.active[a];
      if (cr.stage[s] === Stage.Mature) {
        // Mouths decide *where* food can be caught; the gut decides how fast it
        // can be processed. One meal per digestion period, however many mouths.
        const full =
          cr.energy[s] >= w.scalars[scalarBase(s) + G.repThreshold] * e.satiationMultiple;
        if (!full && w.tick >= cr.nextEat[s] && cr.nMouth[s] > 0) {
          const f = findEdibleFood(w, s);
          if (f >= 0) {
            removeFood(w, f);
            cr.energy[s] += foodEnergy;
            cr.eaten[s]++;
            cr.nextEat[s] = w.tick + w.cfg.energy.digestTicks;
          }
        }
        updateMotion(w, s, cr.pcx[s], cr.pcy[s]);
      }

      cr.energy[s] -= metabolism(w, s);
      if (cr.energy[s] <= 0) this.die(s);
    }
  }

  /**
   * Death and decomposition. A corpse seeds the water with food, which is what
   * makes scavenging a viable way to live and stops a die-off from being
   * permanent.
   */
  private die(s: number): void {
    const w = this.world;
    const c = w.cell;
    const p = w.cfg.energy.decomposeProb;
    const base = cellBase(s);
    const end = base + w.cr.cellCount[s];
    for (let i = base; i < end; i++) {
      if (this.world.rng.next() < p) spawnFood(w, wrapX(w, c.x[i]), wrapY(w, c.y[i]));
    }
    freeCreature(w, s);
    w.deaths++;
  }

  private reproduce(): void {
    const w = this.world;
    const cr = w.cr;
    const e = w.cfg.energy;
    const count = w.activeCount;

    for (let a = 0; a < count; a++) {
      const s = w.active[a];
      if (!cr.alive[s] || cr.stage[s] !== Stage.Mature) continue;
      if (cr.energy[s] <= w.scalars[scalarBase(s) + G.repThreshold]) continue;
      if (w.freeTop === 0) continue; // population cap: no free slot, no birth

      const total = cr.energy[s];
      const child = allocCreature(w, w.nextId++, cr.gen[s] + 1, cr.id[s]);
      if (child < 0) continue;

      mutateInto(w, s, child, this.world.rng);
      cr.clade[child] = cr.clade[s];
      // 42% to the child, 40% retained: the missing 18% is the cost of
      // reproducing, and it is why unrestrained breeding is not free.
      cr.energy[child] = total * e.childShare;
      cr.energy[s] = total * e.parentShare;
      cr.offspring[s]++;
      cr.hue[child] = w.scalars[scalarBase(child) + G.hue];

      const ang = this.world.rng.next() * Math.PI * 2;
      seedCreature(
        w,
        child,
        wrapX(w, cr.cx[s] + Math.cos(ang) * e.birthDistance),
        wrapY(w, cr.cy[s] + Math.sin(ang) * e.birthDistance),
        this.world.rng.next() * Math.PI * 2,
      );
      w.births++;
    }
  }

  /** Keep the world above its population floor. Without this, one unlucky
   *  die-off ends the run and the window shows an empty ocean forever.
   *
   *  At most one immigrant per tick: auditioning genomes means growing bodies,
   *  and doing a dozen of those inside a single tick would stall the frame. The
   *  population climbs back over a second or so instead, which also looks less
   *  like creatures teleporting in. */
  private topUpPopulation(): void {
    const w = this.world;
    refreshActive(w);
    if (w.population < w.cfg.world.minPopulation && w.freeTop > 0) {
      this.injectImmigrant();
      refreshActive(w);
    }
  }

  /**
   * Add one immigrant with a rejection-sampled genome.
   *
   * Purely random genomes are mostly hopeless -- around a third never divide at
   * all -- so seeding the world with them wastes most of the population on
   * single cells that die immediately. Auditioning candidates for a body that
   * is at least plausible (4+ cells, a mouth, a muscle) is a bootstrap, not a
   * fitness function: it says nothing about whether the creature can find food,
   * only that it has the organs to try.
   */
  injectImmigrant(): boolean {
    const w = this.world;
    if (w.freeTop === 0) return false;
    const scratch = this.getScratch();
    const tries = w.cfg.energy.immigrantTries;

    // If nothing passes within the budget we take the last candidate anyway,
    // rather than stalling the tick. It will probably die; that is allowed.
    for (let t = 0; t < tries; t++) if (this.auditionGenome(scratch)) break;

    const s = allocCreature(w, w.nextId++, 0, -1);
    if (s < 0) return false;
    copyGenome(scratch.world, 0, w, s);
    w.cr.energy[s] = w.cfg.energy.immigrantEnergy;
    w.cr.hue[s] = w.scalars[scalarBase(s) + G.hue];
    seedCreature(
      w,
      s,
      this.world.rng.next() * w.cfg.world.width,
      this.world.rng.next() * w.cfg.world.height,
      this.world.rng.next() * Math.PI * 2,
    );
    w.immigrants++;
    return true;
  }

  /** Grow one random genome in the scratch world and report whether the body
   *  it produced has the organs to feed itself. */
  private auditionGenome(scratch: Sim): boolean {
    const sw = scratch.world;
    // The scratch world holds exactly one creature, so its slot is always 0.
    if (sw.cr.alive[0]) freeCreature(sw, 0);
    allocCreature(sw, 1, 0, -1);
    randomGenome(sw, 0, this.world.rng);
    seedCreature(sw, 0, sw.cfg.world.width / 2, sw.cfg.world.height / 2, 0);
    growToMaturity(sw, 0, scratch.engine);
    return (
      sw.cr.cellCount[0] >= 4 && sw.cr.nMouth[0] > 0 && sw.cr.nMuscle[0] > 0
    );
  }

  private getScratch(): Sim {
    if (!this.scratch) this.scratch = new Sim(tankConfig(this.world.cfg), this.engine);
    return this.scratch;
  }

  /** Sprinkle food, e.g. from a mouse drag. */
  sprinkle(x: number, y: number, n: number, spread: number): void {
    for (let i = 0; i < n; i++) {
      spawnFood(
        this.world,
        x + (this.world.rng.next() - 0.5) * spread,
        y + (this.world.rng.next() - 0.5) * spread,
      );
    }
  }

  /** Nearest creature to a point, for click-to-inspect. */
  pick(x: number, y: number, maxDist: number): number {
    return pickCreature(this.world, x, y, maxDist);
  }
}

/**
 * Rebuild a runnable simulation from a save.
 *
 * To restore into a world that is already running -- scrubbing a timeline, for
 * instance -- call `loadIntoWorld(buf, sim.world)` directly instead; it reuses
 * the pools rather than allocating a fresh set per seek.
 */
export function restoreSim(buf: ArrayBuffer, engine: Engine = new CpuEngine()): Sim {
  const sim = new Sim(readSaveHeader(buf).cfg, engine);
  loadIntoWorld(buf, sim.world);
  return sim;
}

/**
 * A one-creature tank: the config for growing a body somewhere private.
 *
 * Derived from a *live* config rather than the defaults, because development is
 * a deterministic function of the genome and of `physics.spacing`, `dev.*` and
 * `genome.maxSteps`. A tank built from `defaultConfig()` would quietly grow a
 * different animal than the world it was copied from -- which matters the
 * moment a recorded run, whose config comes out of its save header, is opened.
 *
 * `size` is the tank's width and height. It has to be comfortably larger than
 * anything that will be grown in it: a body that reaches the edge starts
 * wrapping, and a wrapped body relaxes into a different shape. The default
 * matches what the immigrant audition has always used.
 */
export function tankConfig(cfg: Config, size = 1200): Config {
  const out: Config = structuredClone(cfg);
  out.world = { ...out.world, width: size, height: size, maxCreatures: 1, minPopulation: 0 };
  // No food ever exists here, so the spatial hash is pure overhead -- at the
  // default bucket size its index is larger than the creature it shares a world
  // with. One bucket is all an empty pool needs. `cap` stays at 1 rather than 0
  // because a zero-length pool is a free-list edge case for no gain.
  out.food = { ...out.food, cap: 1, ratePerSecond: 0, bucketSize: size };
  return out;
}

/** Move a genome between worlds. The only way to write one that is not a
 *  mutation or a fresh draw, and so the only way to clone an animal. */
export function copyGenome(from: World, fromSlot: number, to: World, toSlot: number): void {
  setGenome(
    to,
    toSlot,
    from.weights.subarray(weightBase(fromSlot), weightBase(fromSlot) + N_WEIGHTS),
    from.scalars.subarray(scalarBase(fromSlot), scalarBase(fromSlot) + N_SCALARS),
  );
}

const wrapX = (w: World, x: number): number => wrapCoord(x, w.cfg.world.width);
const wrapY = (w: World, y: number): number => wrapCoord(y, w.cfg.world.height);

/** Structural audit used by tests: every pool must reconcile after churn. */
export function auditPools(w: World): { ok: boolean; detail: string } {
  let alive = 0;
  for (let s = 0; s < w.maxCreatures; s++) if (w.cr.alive[s]) alive++;
  const freeSum = alive + w.freeTop;
  let foodAlive = 0;
  for (let i = 0; i < w.food.alive.length; i++) if (w.food.alive[i]) foodAlive++;

  const problems: string[] = [];
  if (freeSum !== w.maxCreatures) {
    problems.push(`creature slots: ${alive} alive + ${w.freeTop} free != ${w.maxCreatures}`);
  }
  if (foodAlive !== w.food.count) {
    problems.push(`food: ${foodAlive} alive but count says ${w.food.count}`);
  }
  if (foodAlive + w.food.freeTop !== w.food.alive.length) {
    problems.push(`food slots: ${foodAlive} + ${w.food.freeTop} != ${w.food.alive.length}`);
  }
  for (let s = 0; s < w.maxCreatures; s++) {
    if (!w.cr.alive[s]) continue;
    if (w.cr.cellCount[s] > MAX_CELLS) problems.push(`slot ${s} over cell cap`);
    if (w.cr.cellCount[s] === 0) problems.push(`slot ${s} alive with no cells`);
  }
  return { ok: problems.length === 0, detail: problems.join('; ') };
}

/**
 * Who to show in the gallery, and in what order.
 *
 * Everything here is measurement and nothing here is selection. A *lens* is one
 * quantity the simulation already records, and the roster's whole job is to
 * sort by exactly one of them at a time. There is deliberately no combined
 * score: blending speed and meals and offspring into a single number would be a
 * fitness function wearing a hat, and the one thing this project does not have
 * is a fitness function. `tests/purity.test.ts` keeps the arrangement honest --
 * `src/sim` may not import `src/ui`, so nothing in the simulation can read a
 * word of this file.
 *
 * Entries hold their genome and their statistics **by value**. Two reasons: a
 * slot is recycled by the next birth, so a stored slot index silently starts
 * describing a different animal (the trap `Inspector` documents), and a
 * hall-of-fame entry outlives the creature it came from, at which point neither
 * its genome nor its numbers can be recovered from anywhere.
 */

import { N_SCALARS, N_WEIGHTS } from '../config.ts';
import { refreshActive, scalarBase, weightBase } from '../sim/types.ts';
import type { World } from '../sim/types.ts';

export type Mode = 'now' | 'fame';

export interface Entry {
  id: number;
  /** Founder this creature descends from. Falls back to the creature's own id
   *  for worlds restored from a bundle recorded before clades existed, where
   *  the pool reads 0 -- and 0 is never a real clade, since ids start at 1. */
  clade: number;
  gen: number;
  hue: number;
  /** False once the creature has died; its numbers are frozen at last sight. */
  alive: boolean;

  /** Seconds lived. */
  age: number;
  meals: number;
  offspring: number;
  /** px per second. */
  speed: number;
  approach: number;
  cells: number;
  muscles: number;
  mouths: number;
  sensors: number;

  weights: Float32Array;
  scalars: Float32Array;
}

/**
 * A lens is either a ranking of individuals by one measured quantity, or a
 * grouping of the population into families, shown one representative each.
 * The grouping lenses answer a different and often better question -- not "who
 * is best" but "what is this ocean made of".
 */
export interface Lens {
  key: string;
  label: string;
  kind: 'rank' | 'group';
  /** The measured quantity, or for a grouping lens the family key. */
  value(e: Entry): number;
  format(v: number): string;
}

/** Matches the renderer's hue bucketing, so a family here looks like a family
 *  in the main view. */
const HUE_BUCKETS = 12;

const n0 = (v: number): string => v.toFixed(0);

export const LENSES: Lens[] = [
  { key: 'age', label: 'age', kind: 'rank', value: (e) => e.age, format: (v) => `${n0(v)}s` },
  { key: 'meals', label: 'meals', kind: 'rank', value: (e) => e.meals, format: n0 },
  { key: 'offspring', label: 'young', kind: 'rank', value: (e) => e.offspring, format: n0 },
  {
    key: 'speed',
    label: 'speed',
    kind: 'rank',
    value: (e) => e.speed,
    format: (v) => `${v.toFixed(1)}px/s`,
  },
  {
    key: 'approach',
    label: 'approach',
    kind: 'rank',
    value: (e) => e.approach,
    format: (v) => v.toFixed(4),
  },
  { key: 'clade', label: 'lineages', kind: 'group', value: (e) => e.clade, format: n0 },
  {
    key: 'hue',
    label: 'families',
    kind: 'group',
    value: (e) => Math.floor((((e.hue % 360) + 360) % 360) / (360 / HUE_BUCKETS)),
    format: n0,
  },
];

export interface Row {
  entry: Entry;
  /** This lens's reading for this row, formatted for display. */
  reading: string;
}

/**
 * A near-clonal lineage would otherwise fill the whole grid with siblings that
 * differ in nothing a human can see, crowding out every other body plan.
 */
const CLADE_CAP = 2;

/** Entries kept in hall-of-fame mode. 200 genomes is about 200KB. */
const CAP = 250;

/** How deep into each lens counts as worth keeping. An entry survives if it is
 *  this good on *any* lens, so a specialist is never evicted by a generalist. */
const KEEP_PER_LENS = 30;

export class Roster {
  private entries = new Map<number, Entry>();
  mode: Mode = 'fame';

  get size(): number {
    return this.entries.size;
  }

  /** Every entry, unordered and uncapped -- what a lens has to choose from. */
  all(): Entry[] {
    return [...this.entries.values()];
  }

  /**
   * Forget everything.
   *
   * Required whenever a checkpoint is loaded, not merely tidy: a restore puts
   * back the saved `nextId`, so seeking backwards makes the simulation reissue
   * ids this roster already holds from a future that no longer happened. Keying
   * by id is only safe as long as ids are not reused, and a seek reuses them.
   */
  clear(): void {
    this.entries.clear();
  }

  /**
   * Read the live population.
   *
   * Called a few times a second from the frame loop, not every frame. That
   * cadence is also this feature's one real limitation: at high speed, or while
   * a seek is catching up, thousands of ticks pass between two samples and the
   * creatures that lived and died inside that gap are never seen. The hall of
   * fame is therefore the best of what was *watched*, which is what the panel
   * says it is.
   */
  sample(w: World): void {
    refreshActive(w);
    const seen = new Set<number>();
    for (let a = 0; a < w.activeCount; a++) {
      const s = w.active[a];
      const id = w.cr.id[s];
      seen.add(id);
      const existing = this.entries.get(id);
      // Age and meals only grow, so a returning creature updates in place
      // rather than arriving twice.
      if (existing) refresh(existing, w, s);
      else this.entries.set(id, capture(w, s));
    }

    // The roster always accumulates, whatever the mode. `now` is a filter
    // applied when ranking, never a policy applied here: making it drop the
    // dead would mean a single glance at the live population silently threw
    // away a hall of fame that cannot be rebuilt, since the genomes of the dead
    // exist nowhere else.
    for (const [id, e] of this.entries) if (!seen.has(id)) e.alive = false;
    this.evict();
  }

  /** What the current mode is willing to show. */
  private pool(): Entry[] {
    const all = [...this.entries.values()];
    return this.mode === 'now' ? all.filter((e) => e.alive) : all;
  }

  /**
   * The rows a lens asks for, best first.
   *
   * Grouping lenses order families by how much of the roster they account for
   * and show the oldest member of each, which is the closest thing to a
   * portrait of that family.
   */
  rank(lens: Lens, limit = Infinity): Row[] {
    return rankOf(this.pool(), lens, limit);
  }

  /**
   * Drop what no lens would ever show.
   *
   * The keep set is built from the ranking, so the clade cap applies here and
   * not only at drawing time. Capping only on the way out would let one
   * dominant lineage quietly occupy the whole roster with entries that can
   * never appear, evicting the rare body plans that are the reason to look.
   *
   * Ranked over every entry rather than the current mode's pool: what survives
   * must not depend on which tab happens to be open.
   */
  private evict(): void {
    if (this.entries.size <= CAP) return;
    const all = [...this.entries.values()];
    const keep = new Set<number>();
    for (const lens of LENSES) {
      for (const row of rankOf(all, lens, KEEP_PER_LENS)) keep.add(row.entry.id);
    }
    for (const [id, e] of this.entries) {
      if (this.entries.size <= CAP) break;
      // Never evict something still alive: it is still accruing, and dropping
      // it now would only re-admit it on the next sample.
      if (!keep.has(id) && !e.alive) this.entries.delete(id);
    }
  }
}

function rankOf(all: Entry[], lens: Lens, limit: number): Row[] {
  if (all.length === 0) return [];

  if (lens.kind === 'group') {
    const groups = new Map<number, Entry[]>();
    for (const e of all) {
      const k = lens.value(e);
      const g = groups.get(k);
      if (g) g.push(e);
      else groups.set(k, [e]);
    }
    return [...groups.values()]
      .sort((a, b) => b.length - a.length)
      .slice(0, limit === Infinity ? undefined : limit)
      .map((members) => ({
        entry: members.reduce((best, e) => (e.age > best.age ? e : best)),
        reading: `${share(members.length, all.length)} \u00b7 ${members.length}`,
      }));
  }

  const sorted = all.slice().sort((a, b) => lens.value(b) - lens.value(a));
  const perClade = new Map<number, number>();
  const out: Row[] = [];
  for (const e of sorted) {
    if (out.length >= limit) break;
    const used = perClade.get(e.clade) ?? 0;
    if (used >= CLADE_CAP) continue;
    perClade.set(e.clade, used + 1);
    out.push({ entry: e, reading: lens.format(lens.value(e)) });
  }
  return out;
}

/** A family's share of the roster. Kept to a decimal place while it is small,
 *  because a run with one lineage per creature would otherwise report every
 *  family as "0%", which reads as a broken number rather than a rare one. */
function share(n: number, total: number): string {
  const pct = (n / total) * 100;
  return pct < 10 ? `${pct.toFixed(1)}%` : `${pct.toFixed(0)}%`;
}

function capture(w: World, s: number): Entry {
  const cr = w.cr;
  const wb = weightBase(s);
  const sb = scalarBase(s);
  const e: Entry = {
    id: cr.id[s],
    clade: cr.clade[s] || cr.id[s],
    gen: cr.gen[s],
    hue: cr.hue[s],
    alive: true,
    age: 0,
    meals: 0,
    offspring: 0,
    speed: 0,
    approach: 0,
    cells: 0,
    muscles: 0,
    mouths: 0,
    sensors: 0,
    // `slice` copies. The creature this came from may be dead by the next
    // sample, and nothing anywhere can reconstruct its genome afterwards.
    weights: w.weights.slice(wb, wb + N_WEIGHTS),
    scalars: w.scalars.slice(sb, sb + N_SCALARS),
  };
  refresh(e, w, s);
  return e;
}

function refresh(e: Entry, w: World, s: number): void {
  const cr = w.cr;
  e.alive = true;
  e.age = (w.tick - cr.birthTick[s]) / w.cfg.tickRate;
  e.meals = cr.eaten[s];
  e.offspring = cr.offspring[s];
  e.speed = cr.speed[s] * w.cfg.tickRate;
  e.approach = cr.approach[s];
  e.cells = cr.cellCount[s];
  e.muscles = cr.nMuscle[s];
  e.mouths = cr.nMouth[s];
  e.sensors = cr.nSensor[s];
}

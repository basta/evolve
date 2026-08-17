/**
 * The query string, and the only place that knows what is in it.
 *
 * Every key here is spelled exactly like the headless flag that does the same
 * thing -- `?pop=300&repel=0` is `--pop 300 --repel 0` -- so a world you set up
 * by hand in the browser can be handed to `npm run evolve` without a
 * translation table, which matters because the browser is where you *notice*
 * something and a million ticks across several seeds is the only place you can
 * establish it.
 *
 * Each field carries `read` as well as `apply`, and the setup screen shows
 * `read` of a config built from the current URL. That is what lets a knob nobody
 * has touched display the value it would actually run at without the default
 * being written down twice: food rain and food cap are *derived* from world size
 * and population (see `configFromParams`), and the screen shows the derived
 * number until you overrule it.
 *
 * `min` and `max` bound the sliders, not the simulation. A hand-typed URL is
 * honoured as typed -- these are somebody's tunables, not a form to be
 * validated.
 */

import { defaultConfig, foodCapForWorld } from '../config.ts';
import type { Config } from '../config.ts';
import { autoFoodRate } from '../headless/args.ts';

export interface Field {
  /** Query-string key, and the headless flag of the same name. */
  key: string;
  label: string;
  /** One line on what moving it does. These are costs and economics, never
   *  scores: nothing here judges a creature, it only changes what living
   *  charges one. */
  hint: string;
  min: number;
  max: number;
  step: number;
  /** Render as a number box rather than a slider: an identity or a capacity,
   *  not something you sweep while watching. */
  box?: boolean;
  /** Sizes the world or the population. Applied before everything else,
   *  because the food fields are computed from these. */
  shape?: boolean;
  /** Has no default of its own -- it falls out of the shape fields. Shown with
   *  an `auto` tag until somebody overrules it. */
  derived?: boolean;
  format(v: number): string;
  read(cfg: Config): number;
  apply(cfg: Config, v: number): void;
}

export interface Group {
  title: string;
  hint: string;
  fields: Field[];
}

/** Immigration floor as a share of the cap. The default config's 10 against 90
 *  is this ratio, so deriving it changes nothing at the defaults and keeps the
 *  floor sane when `?pop=` moves the cap by two orders of magnitude. */
function floorFor(pop: number): number {
  return Math.max(1, Math.floor(pop / 9));
}

const int = (v: number): string => String(Math.round(v));
const cost = (v: number): string => v.toFixed(3);

export const GROUPS: Group[] = [
  {
    title: 'world',
    hint: 'How much water there is and how many animals it may hold.',
    fields: [
      {
        key: 'pop',
        label: 'population cap',
        hint: 'Births stop here. Standing food density is held constant as this grows, so a bigger number is a bigger world, not a hungrier one.',
        min: 10,
        max: 5000,
        step: 10,
        shape: true,
        format: int,
        read: (cfg) => cfg.world.maxCreatures,
        apply: (cfg, v) => {
          cfg.world.maxCreatures = Math.max(1, Math.round(v));
          cfg.world.minPopulation = floorFor(cfg.world.maxCreatures);
        },
      },
      {
        key: 'floor',
        label: 'immigration floor',
        hint: 'Below this population, fresh random genomes are auditioned in. It is what stops a world dying out for good.',
        min: 0,
        max: 200,
        step: 1,
        shape: true,
        derived: true,
        format: int,
        read: (cfg) => cfg.world.minPopulation,
        apply: (cfg, v) => (cfg.world.minPopulation = Math.max(0, Math.round(v))),
      },
      {
        key: 'seed',
        label: 'seed',
        hint: 'The whole run is a pure function of this on the CPU: same seed, same world, tick for tick.',
        min: 1,
        max: 99999,
        step: 1,
        shape: true,
        box: true,
        format: int,
        read: (cfg) => cfg.world.seed,
        apply: (cfg, v) => (cfg.world.seed = Math.round(v)),
      },
    ],
  },
  {
    title: 'food',
    hint: 'Derived from the world above. Supply at ~1.4x bare metabolic demand is where moving to find food pays; at 1.0x, populations converge on sessile blobs instead.',
    fields: [
      {
        key: 'food',
        label: 'particles/s',
        hint: 'The rain. Auto is 1.4x what a full population burns.',
        min: 0,
        max: 200,
        step: 0.5,
        derived: true,
        format: (v) => v.toFixed(1),
        read: (cfg) => cfg.food.ratePerSecond,
        apply: (cfg, v) => (cfg.food.ratePerSecond = v),
      },
      {
        key: 'foodcap',
        label: 'standing cap',
        hint: 'Most food in the water at once. This, not the rain rate, is the density a swimmer sweeps through.',
        min: 50,
        max: 40000,
        step: 50,
        box: true,
        derived: true,
        format: int,
        read: (cfg) => cfg.food.cap,
        apply: (cfg, v) => (cfg.food.cap = Math.max(1, Math.round(v))),
      },
    ],
  },
  {
    title: 'cost of living',
    hint: 'Per tick, per cell. Every cell pays the first; an organ pays that plus its own surcharge. The ratio between muscle and mouth is the main dial on which of the two attractors -- swimmers, or mouth-covered blobs -- a world falls into.',
    fields: [
      {
        key: 'cellcost',
        label: 'cell',
        hint: 'Paid by every cell whatever kind it is.',
        min: 0,
        max: 0.02,
        step: 0.001,
        format: cost,
        read: (cfg) => cfg.energy.metabolismPerCell,
        apply: (cfg, v) => (cfg.energy.metabolismPerCell = v),
      },
      {
        key: 'musclecost',
        label: '+ muscle',
        hint: 'Surcharge on a muscle. At the default a muscle costs 4x a plain cell, which is why motion is rare; drop it toward 0 to make swimming affordable.',
        min: 0,
        max: 0.05,
        step: 0.001,
        format: cost,
        read: (cfg) => cfg.energy.metabolismPerMuscle,
        apply: (cfg, v) => (cfg.energy.metabolismPerMuscle = v),
      },
      {
        key: 'mouthcost',
        label: '+ mouth',
        hint: 'Free by default, which is what makes covering yourself in mouths and sitting still such a good living. Raising it is the other way to get swimmers.',
        min: 0,
        max: 0.05,
        step: 0.001,
        format: cost,
        read: (cfg) => cfg.energy.metabolismPerMouth,
        apply: (cfg, v) => (cfg.energy.metabolismPerMouth = v),
      },
      {
        key: 'sensorcost',
        label: '+ sensor',
        hint: 'Surcharge on a sensor cell. Also free by default.',
        min: 0,
        max: 0.05,
        step: 0.001,
        format: cost,
        read: (cfg) => cfg.energy.metabolismPerSensor,
        apply: (cfg, v) => (cfg.energy.metabolismPerSensor = v),
      },
      {
        key: 'decompose',
        label: 'decompose',
        hint: 'Chance each cell of a corpse becomes food. Off by default: a corpse is worth about nine meals and nothing was charged for growing it, so this is one half of a ledger with no other half. It is also the shortest route to the sessile blob.',
        min: 0,
        max: 1,
        step: 0.05,
        format: (v) => v.toFixed(2),
        read: (cfg) => cfg.energy.decomposeProb,
        apply: (cfg, v) => (cfg.energy.decomposeProb = v),
      },
    ],
  },
  {
    title: 'contact',
    hint: 'Bodies take up space: overlapping creatures are pushed apart as bounding circles, every few ticks. How crowded a patch of food can get is an ecological question, so it is a knob.',
    fields: [
      {
        key: 'repel',
        label: 'repulsion',
        hint: 'Fraction of an overlap removed per pass. 0 turns contact off entirely and lets bodies pass through each other, as they did before it existed.',
        min: 0,
        max: 1,
        step: 0.05,
        format: (v) => v.toFixed(2),
        read: (cfg) => cfg.contact.strength,
        apply: (cfg, v) => (cfg.contact.strength = v),
      },
      {
        key: 'repelevery',
        label: 'every N ticks',
        hint: 'Bodies drift ~0.2px/tick, so resolving overlap every tick buys resolution nothing can see.',
        min: 1,
        max: 16,
        step: 1,
        format: int,
        read: (cfg) => cfg.contact.interval,
        apply: (cfg, v) => (cfg.contact.interval = Math.max(1, Math.round(v))),
      },
    ],
  },
  {
    title: 'evolution',
    hint: 'The only randomness that touches a genome. Development itself is deterministic -- a genome always builds the same body, which is what makes a body plan heritable.',
    fields: [
      {
        key: 'mut',
        label: 'mutation rate',
        hint: 'Multiplier on every per-genome mutation probability at once.',
        min: 0,
        max: 3,
        step: 0.05,
        format: (v) => `${v.toFixed(2)}x`,
        read: (cfg) => cfg.mutation.rate,
        apply: (cfg, v) => (cfg.mutation.rate = v),
      },
    ],
  },
];

export const FIELDS: Field[] = GROUPS.flatMap((g) => g.fields);

/** `?world=WxH`, or `?world=N` for a square. */
export const SIZE_KEY = 'world';

export function defaultSize(): { width: number; height: number } {
  const { width, height } = defaultConfig().world;
  return { width, height };
}

function parseSize(raw: string | null): { width: number; height: number } | null {
  if (!raw) return null;
  const m = /^(\d+)(?:x(\d+))?$/.exec(raw);
  if (!m) return null;
  return { width: Number(m[1]), height: Number(m[2] ?? m[1]) };
}

function num(params: URLSearchParams, key: string): number | null {
  if (!params.has(key)) return null;
  const v = Number(params.get(key));
  return Number.isFinite(v) ? v : null;
}

/**
 * Build the config a URL asks for.
 *
 * Order is load-bearing. World size and population land first, then food is
 * *derived* from them -- `foodCapForWorld` holds standing density constant as
 * the world grows and `autoFoodRate` holds supply at the measured 1.4x of
 * metabolic demand as the population grows -- and only then do the remaining
 * fields get to overrule anything. Setting food by hand is how you accidentally
 * select for sessile blobs, so it has to be a deliberate act rather than a
 * consequence of having typed `?pop=`.
 */
export function configFromParams(params: URLSearchParams): Config {
  const cfg = defaultConfig();

  const size = parseSize(params.get(SIZE_KEY));
  if (size) {
    cfg.world.width = size.width;
    cfg.world.height = size.height;
  }
  for (const f of FIELDS) {
    if (!f.shape) continue;
    const v = num(params, f.key);
    if (v !== null) f.apply(cfg, v);
  }

  cfg.food.cap = foodCapForWorld(cfg);
  cfg.food.ratePerSecond = autoFoodRate(cfg, cfg.world.maxCreatures);

  for (const f of FIELDS) {
    if (f.shape) continue;
    const v = num(params, f.key);
    if (v !== null) f.apply(cfg, v);
  }
  return cfg;
}

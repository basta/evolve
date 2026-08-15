/**
 * CLI parsing shared by the headless entry points.
 *
 * Every knob that matters for balance tuning is reachable from here, so tuning
 * never means editing source and rebuilding intuitions about what changed.
 */

import { configWith, defaultConfig, foodCapForWorld } from '../config.ts';
import type { Config } from '../config.ts';

export interface CliOptions {
  cfg: Config;
  ticks: number;
  every: number;
  worlds: number;
  seed: number;
  out: string | null;
  quiet: boolean;
  /** Directory to write a browsable run bundle into, or null. */
  record: string | null;
  /** Full world snapshots per run, evenly spaced. */
  checkpoints: number;
  /** Run the worlds on the GPU instead of on a worker per core. */
  gpu: boolean;
}

/** Energy a mid-size creature actually burns per second, measured. */
const ENERGY_PER_CREATURE_PER_SEC = 9.4;
/**
 * How far above bare metabolic demand to set the food rain.
 *
 * Below ~1x nobody banks enough to reproduce and the population lives on its
 * immigration floor. At exactly 1x, populations converge on sessile blobs and
 * mean speed falls to zero. At 1.4x, measured across two seeds over 700k ticks,
 * mean population speed instead rises ~2.7x as swimming starts to pay.
 */
const SUPPLY_MULTIPLE = 1.4;

export function autoFoodRate(cfg: Config, pop: number): number {
  return (pop * ENERGY_PER_CREATURE_PER_SEC * SUPPLY_MULTIPLE) / cfg.food.energy;
}

export function parseArgs(argv: string[]): CliOptions {
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const eq = a.indexOf('=');
    if (eq > 0) flags.set(a.slice(2, eq), a.slice(eq + 1));
    else flags.set(a.slice(2), argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true');
  }

  const num = (k: string, d: number): number => {
    const v = flags.get(k);
    return v === undefined ? d : Number(v);
  };

  const base = defaultConfig();
  const pop = num('pop', 300);
  const seed = num('seed', 1);

  let width = 3000;
  let height = 2000;
  const dim = flags.get('world');
  if (dim) {
    const [wStr, hStr] = dim.split('x');
    width = Number(wStr);
    height = Number(hStr) || Number(wStr);
  }

  const cfg = configWith({
    world: { width, height, maxCreatures: pop, seed, minPopulation: num('floor', 10) },
    food: {
      ratePerSecond: num('food', autoFoodRate(base, pop)),
      cap: num('foodcap', foodCapForWorld(base, width, height)),
    },
    mutation: { rate: num('mut', 1) },
    // Whether bodies take up space is an ecological question -- it decides how
    // many animals can sit on one patch of food -- so it has to be answerable
    // over a million ticks from the command line, not only by reading the code.
    contact: {
      strength: num('repel', base.contact.strength),
      interval: num('repelevery', base.contact.interval),
    },
    // Off by default. It is what produces the sessile mouth-covered blob; the
    // flag is here so the comparison stays one command away.
    //
    // The running costs are here for the same reason. Whether a world evolves
    // swimmers or blobs is decided by what motion costs relative to eating, and
    // that question can only be settled over a million ticks across several
    // seeds -- so it has to be answerable from the command line, not only from
    // a slider.
    energy: {
      decomposeProb: num('decompose', 0),
      metabolismPerCell: num('cellcost', base.energy.metabolismPerCell),
      metabolismPerMuscle: num('musclecost', base.energy.metabolismPerMuscle),
      metabolismPerMouth: num('mouthcost', base.energy.metabolismPerMouth),
      metabolismPerSensor: num('sensorcost', base.energy.metabolismPerSensor),
    },
  });

  const record = flags.get('record') ?? null;
  return {
    cfg,
    ticks: num('ticks', 1_000_000),
    // Recording wants a finer series than reading rows off a terminal does: at
    // 1000 ticks the graph's rate-of-change band is mostly sampling noise.
    every: num('every', record ? 250 : 1000),
    worlds: num('worlds', 1),
    seed,
    out: flags.get('out') ?? null,
    quiet: flags.get('quiet') === 'true',
    record,
    checkpoints: num('checkpoints', 32),
    gpu: flags.get('gpu') === 'true',
  };
}

export const USAGE = `
germline headless

  npm run evolve -- [options]

  --worlds N     independent worlds, one per worker thread   (default 1)
  --ticks N      ticks per world                             (default 1e6)
  --pop N        population cap                              (default 300)
  --floor N      population floor for immigration            (default 10)
  --food N       food particles per second   (default: scaled to --pop)
  --foodcap N    maximum food in the water    (default: 6 per creature)
  --mut N        mutation rate multiplier                    (default 1)
  --decompose N  chance each cell of a corpse becomes food     (default 0)

  Bodies take up space: overlapping creatures are pushed apart, as bounding
  circles, every few ticks. --repel 0 turns it off and lets them pass through
  each other, which is how the world behaved before it existed.

  --repel N      fraction of an overlap removed per pass    (default 0.5)
  --repelevery N ticks between contact passes                 (default 4)

  Running cost per tick. Every cell pays --cellcost; an organ pays that plus
  its own surcharge. A muscle at the defaults costs 4x a plain cell, which is
  why motion is rare and mouth-covered blobs are common. Lower --musclecost or
  raise --mouthcost to shift the balance toward swimmers.

  --cellcost N   per cell, whatever kind it is                (default 0.005)
  --musclecost N surcharge for a muscle cell                  (default 0.016)
  --mouthcost N  surcharge for a mouth cell                       (default 0)
  --sensorcost N surcharge for a sensor cell                      (default 0)

  --world WxH    world size in px                            (default 3000x2000)
  --seed N       base seed; world k uses seed+k              (default 1)
  --every N      ticks between stat rows        (default 1000, 250 recording)
  --out FILE     append JSONL here as well as stdout
  --quiet        JSONL only, no human-readable lines

  --gpu          run the worlds on the GPU instead of one per core

  One device against N cores. The device's tick rate barely moves with
  population where a core's falls off linearly, so --gpu is for a few big
  worlds: at --pop 300 the CPU pool overtakes it by the third world, at
  --pop 5000 not until the twenty-ninth. The runner says which side of that
  line the command is on before it starts.

  Under node each readback also costs ~100ms of Dawn's polling timer, so
  --every below a few thousand spends real time waiting rather than
  simulating. The default 1000 is a CPU default; on the GPU raise it.

  --record DIR       write a run bundle the browser can open, at DIR/<world>
  --checkpoints N    full world snapshots per run, evenly spaced  (default 32)

  A bundle holds the stat series for the whole run plus N full worlds. Open one
  with /?run=<path>: the timeline graph spans the run, and dropping the playhead
  on a checkpoint loads that world and carries on simulating from it.
`;

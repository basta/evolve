/**
 * Every tunable in the simulation lives here. Nothing else hardcodes a magic
 * number. The browser and the headless runner read the same defaults; headless
 * overrides fields from CLI flags, the UI overrides a few from sliders.
 *
 * Values marked [spec] are the starting guesses from the original design brief.
 */

/** Hard structural limits. These size the typed-array pools, so they are not
 *  per-world config — changing them changes the memory layout. */
export const MAX_CELLS = 22; // [spec] growth stops at 22 cells
export const MAX_NEIGHBORS = 8; // fixed-stride adjacency; gather, never scatter
export const SPRING_STRIDE = (MAX_CELLS * MAX_NEIGHBORS) >> 1; // 88, the graph bound

/** MLP shape: 8 inputs -> 12 hidden (tanh) -> 10 outputs (raw). */
export const N_IN = 8;
export const N_HID = 12;
export const N_OUT = 10;
export const N_WEIGHTS = N_HID * N_IN + N_HID + N_OUT * N_HID + N_OUT; // 238
export const N_SCALARS = 8; // freq amp phase steer repThreshold maxSteps hue (+1 pad)

/** Cell types. Index into type arrays and render palettes. */
export const CellType = {
  Structure: 0,
  Muscle: 1,
  Mouth: 2,
  Sensor: 3,
} as const;
export const CELL_TYPE_NAMES = ['structure', 'muscle', 'mouth', 'sensor'] as const;

/** Creature lifecycle stage. */
export const Stage = { Growing: 0, Mature: 1 } as const;

export interface Config {
  world: {
    width: number;
    height: number;
    maxCreatures: number;
    /** Below this population, immigrants are injected. [spec] */
    minPopulation: number;
    seed: number;
  };
  physics: {
    /** Rest length of a body spring, in px. [spec] */
    spacing: number;
    /** Verlet velocity retention per tick. [spec] */
    damping: number;
    /** Jacobi spring stiffness. [spec] said 0.42, for a Gauss-Seidel solver;
     *  measured against the swim test, Jacobi with per-cell mass splitting
     *  needs 1.0 to hold a body's shape to ~3% mean strain under muscle load. */
    stiffness: number;
    /** Jacobi converges slower per pass than Gauss-Seidel, but measured against
     *  the swim test a third pass buys almost nothing at stiffness 1.0 (max
     *  strain 0.131 vs 0.109) while costing ~20% of the whole tick. */
    solverPasses: number;
    /** Fraction of the spring-perpendicular velocity component removed per
     *  spring per tick. This is the whole reason undulation produces thrust. */
    perpDrag: number;
    /** Safety clamp: total drag impulse can never exceed this fraction of |v|. */
    maxDragFraction: number;
    /** When false, drag is applied to the whole velocity instead of only its
     *  spring-perpendicular component. Nothing swims in that mode -- it exists
     *  so the swim test can prove anisotropy is what produces thrust. */
    anisotropic: boolean;
  };
  dev: {
    /** Sim ticks between growth steps, so development is visible. */
    ticksPerGrowthStep: number;
    /** Ticks a finished body relaxes before its rest lengths are frozen.
     *  Without this a creature matures in whatever strained pose its last
     *  division left it in -- cells still overlapping, springs still shoving --
     *  and then spends its whole life holding that pose as its resting shape. */
    settleTicks: number;
    /** Divide gate bias terms, applied outside the GRN. [spec]
     *  effective = tanh(raw + bias - ageWeight*ageNorm - stepWeight*stepNorm) */
    divideBias: number;
    divideAgeWeight: number;
    divideStepWeight: number;
    /** A daughter closer than this * spacing to an existing cell is rejected. */
    minPlacementFactor: number;
    /** Retry offsets in radians when placement is rejected. [spec] */
    retryAngles: number[];
    /** Consecutive division failures before a cell freezes. [spec] */
    freezeAfterFailures: number;
    /** Daughter also springs to any cell within this * spacing. [spec] */
    springRadiusFactor: number;
    /** Daughter is placed this fraction of spacing away, then pushed out by
     *  springs -- bodies visibly unfold rather than popping into shape. */
    birthOffsetFactor: number;
  };
  genome: {
    /** Initial random weight scale. */
    weightScale: number;
    freq: [number, number];
    amp: [number, number];
    phase: [number, number];
    steer: [number, number];
    repThreshold: [number, number];
    maxSteps: [number, number];
  };
  mutation: {
    /** Global multiplier, exposed on a slider (0.2x - 3x). [spec] */
    rate: number;
    weightProb: number; // [spec] 0.14
    weightSigma: number; // [spec] 0.32
    joltProb: number; // [spec] 0.06 -- homeotic jolt
    joltSigma: number; // sigma multiplier for a jolt [spec] 3x
    scalarSigma: number; // relative nudge on scalar genes
    maxStepsProb: number; // [spec] 0.2 chance of +/-1
    hueDrift: number; // [spec] +/- ~7 degrees per generation
  };
  energy: {
    /**
     * Metabolism per tick = base + perCell*n + perMuscle*m + perMouth*o +
     * perSensor*s. [spec] covered the first three.
     *
     * `perCell` is paid by every cell whatever it is; the rest are *surcharges*
     * on top of it for a particular organ. So the running cost of one muscle
     * cell is perCell + perMuscle, and at the defaults that is 0.021 against a
     * plain cell's 0.005 -- a muscle costs four times what it sits next to.
     *
     * That ratio is the main dial on which of the two attractors a world finds.
     * Motion is expensive and mouths, by default, are free beyond the base, so
     * a world left alone drifts toward the sessile mouth-covered blob. Lowering
     * `perMuscle` or raising `perMouth` pushes it back toward swimmers. Both are
     * live sliders for exactly that reason -- and neither is a fitness function:
     * they change what living costs, not who is judged good at it.
     */
    metabolismBase: number;
    metabolismPerCell: number;
    metabolismPerMuscle: number;
    /** Surcharges, 0 by default: at the defaults an eating or sensing cell
     *  costs no more to run than a structural one. */
    metabolismPerMouth: number;
    metabolismPerSensor: number;
    /** Energy a newborn starts with before its first meal is a share of the
     *  parent's: child 42%, parent keeps 40%, 18% is lost. [spec] */
    childShare: number;
    parentShare: number;
    /** Distance from the parent centroid at which a child is placed. [spec] */
    birthDistance: number;
    /**
     * Probability each cell of a dead creature becomes a food particle.
     *
     * [spec] said 0.45. The default here is 0, and decomposition is opt-in,
     * because at 0.45 it is a large net *source* of energy rather than a
     * recycling of it.
     *
     * A creature only dies at zero energy, so its corpse is worth nothing --
     * yet 0.45 x ~19 cells x 300e pays out ~2,660 energy, about nine meals,
     * from nothing. Nothing is charged for growing a body either, so this is
     * one half of a ledger with no other half. It was survivable when [spec]
     * paired 0.45 with `food.energy` 36; raising that to 300 multiplied the
     * payout by 8.3x and nobody re-derived this.
     *
     * Measured over 1M ticks x 4 seeds at pop 200, 2500x1600. The outcome is
     * bimodal, so the seed spread matters more than the mean:
     *
     *   on  (0.45)   13.2 cells, 10.6 mouths, 7.5 px/s, clump 0.82, 1/4 sessile
     *   off (0)       9.9 cells,  7.5 mouths, 10.4 px/s, clump 0.92, 0/4 sessile
     *
     * Read that as a shift in the distribution, not a switch: median speed goes
     * 6.9 -> 11.0 and the fully sessile outcome did not occur in four seeds
     * without decomposition, but four seeds against four is suggestive, not
     * significant. Turning it off does not abolish the mouth-heavy body either
     * -- one seed still reached 17.5 mouths, just drifting at 3 px/s rather
     * than stopped.
     *
     * The arithmetic above is not a statistic, though, and it is the actual
     * reason for the default: a corpse is worth nine meals and was paid for by
     * nothing.
     *
     * Three things that look like fixes and are not. Shrinking it to 0.053 (a
     * corpse worth one meal) barely moves the corpse share of food, 30% -> 21%,
     * because the pool refills to `food.cap` regardless and the constant mostly
     * changes how much decomposition gets *refused*. Scattering corpse food to
     * random positions does nothing. And cutting `food.cap` to a quarter is
     * decisively *worse* -- 4/4 seeds sessile at 0.6 px/s with the tightest
     * clumping measured (0.36), because a smaller pool makes each corpse pulse
     * a larger share of it and the corpse share of all food rises to 66%.
     *
     * Note none of this improves steering: approach/speed is ~3.5% either way,
     * so creatures without decomposition are faster, not better aimed.
     */
    decomposeProb: number;
    /**
     * A creature stops eating above this multiple of its reproduction
     * threshold.
     *
     * Without a ceiling, a creature that is ready to breed while the population
     * is at its cap just keeps eating: observed mean energy reached 42,000
     * against a threshold of 150. Starvation stops applying to anyone
     * established, energy stops being a currency, and the food they hoover up
     * is denied to the creatures that actually needed it. A full animal leaving
     * the food where it is fixes all three.
     */
    satiationMultiple: number;
    /**
     * Minimum ticks between meals, per creature.
     *
     * Without this, eating is per-mouth-per-tick and the runaway winner is a
     * 20-cell blob made almost entirely of mouths: mouth cells cost a quarter
     * of what muscle cells cost, so buying catch-area always beat buying
     * movement, and every sustained population collapsed onto the same
     * motionless strategy with zero sensors. A gut turns extra mouths into
     * diminishing returns -- they widen where you can catch food, not how fast
     * you can process it -- which makes going and finding more the only way to
     * scale.
     */
    digestTicks: number;
    /** Energy an immigrant is seeded with. */
    immigrantEnergy: number;
    /** Rejection-sampling budget for one immigrant before we accept whatever
     *  we have; prevents a pathological config from hanging the tick. */
    immigrantTries: number;
  };
  food: {
    /**
     * Particles per second. The brief's 3.5/s is roughly a fifth of what the
     * default world needs: at that rate an average creature sits exactly at
     * break-even, never banks enough to reproduce, and the population lives on
     * its immigration floor.
     *
     * Supply also decides *which* way of living wins -- see the README table.
     * Around 1.4x bare metabolic demand is where moving to find food pays: at
     * 1.0x, measured across two seeds, populations instead converge on sessile
     * blobs and mean speed falls to zero.
     */
    ratePerSecond: number;
    /** Maximum particles in the water. This, not the rain rate, is what decides
     *  whether a creature can *find* food: it sets the standing density that a
     *  swimmer sweeps through. Derive it from world area via areaPerParticle
     *  rather than setting it blind. [spec] said 400, which in the default
     *  1600x1000 world puts an average creature exactly at break-even -- nobody
     *  ever banks enough to reproduce and the population sits on its floor. */
    cap: number;
    /** Target px^2 per food particle; the intent behind `cap`. */
    areaPerParticle: number;
    energy: number; // [spec] 36
    /** Mouth cells eat within this radius. [spec] */
    eatRadius: number;
    /** Spatial hash bucket size in px. */
    bucketSize: number;
  };
  contact: {
    /**
     * Bodies take up space: overlapping creatures are pushed apart.
     *
     * Creature-level, not cell-level. Two bodies meet as the bounding circles
     * `cr.radius` already caches at maturity, and the whole body is translated
     * out of the overlap. Measured against a cell-level pass on the same worlds,
     * this costs 13% of a tick where cell-level costs 90-260% of one, and the
     * cell-level version spends nearly all of that on the narrow phase rather
     * than on the search -- so the cheap approximation is most of the effect for
     * a twentieth of the price.
     *
     * What the approximation costs: a long thin body keeps a wider berth than
     * its shape warrants, because a circle around it is much bigger than it is.
     * Bodies never visibly interpenetrate, which is the error worth avoiding.
     */
    /** Ticks between contact passes. Bodies drift ~0.2px/tick, so resolving
     *  overlap every tick is buying resolution nothing can see; every 4th tick
     *  is a quarter of the cost and looks identical. */
    interval: number;
    /** Fraction of the remaining overlap removed per pass. 0 disables contact
     *  entirely -- bodies pass through each other, as they did before this
     *  existed. */
    strength: number;
    /** Extra clearance beyond the two bounding radii, px. */
    pad: number;
    /**
     * Ceiling on how far one body may be displaced by a single pass, px.
     *
     * A body is translated, position and previous position together, so contact
     * never injects velocity -- it separates bodies without kicking them. The
     * clamp is what keeps a deep overlap (a newborn placed inside its parent)
     * from teleporting anyone.
     */
    maxPush: number;
    /** Grid bucket size in px. The scan widens automatically when a body is too
     *  big for one ring, so this is a speed knob, not a correctness one. */
    bucketSize: number;
  };
  sense: {
    /** Ticks between sensor updates per creature, staggered by id. [spec] */
    interval: number;
    /** Sight range = base + perSensor * nSensors. [spec] */
    rangeBase: number;
    rangePerSensor: number;
    /** Maximum steering deflection: clamp(turn * side, +/- turnClamp). [spec] */
    turnClamp: number;
    /**
     * Static curvature added to muscle rest lengths on the turning side:
     * one flank is held short and the other long, so the body swims along an
     * arc.
     *
     * The brief steered by amplitude instead (steerMod = 1 + clamp(turn*side)).
     * Measured on the lab swimmer, amplitude modulation turns a body at ~4
     * deg/s with no consistent sign while changing its speed threefold -- it is
     * a throttle, not a rudder, and creatures relying on it never arc toward
     * anything. Curvature gives a clean monotonic +/-13 deg/s for a 20% speed
     * cost, so steering is curvature only and the amplitude term is gone.
     */
    steerCurve: number;
  };
  /** Ticks per simulated second. Fixed timestep; render rate is independent. */
  tickRate: number;
}

export function defaultConfig(): Config {
  return {
    world: {
      width: 1600,
      height: 1000,
      maxCreatures: 90, // [spec] population cap
      minPopulation: 10, // [spec] population floor
      seed: 1,
    },
    physics: {
      spacing: 13,
      damping: 0.985,
      stiffness: 1.0,
      solverPasses: 2,
      perpDrag: 0.16,
      maxDragFraction: 0.9,
      anisotropic: true,
    },
    dev: {
      ticksPerGrowthStep: 8,
      settleTicks: 45,
      divideBias: 1.15,
      divideAgeWeight: 2.3,
      divideStepWeight: 1.5,
      minPlacementFactor: 0.72,
      retryAngles: [0, 0.7, -0.7, 1.4, -1.4],
      freezeAfterFailures: 2,
      springRadiusFactor: 1.65,
      birthOffsetFactor: 0.35,
    },
    genome: {
      weightScale: 1.1,
      freq: [0.03, 0.34],
      amp: [0.05, 0.45],
      phase: [0.0, 3.2],
      // Signed: the correct polarity of sensor->muscle coupling is not obvious
      // a priori, so lineages have to discover it rather than being handed it.
      steer: [-2.5, 2.5],
      repThreshold: [45, 150],
      maxSteps: [4, 15],
    },
    mutation: {
      rate: 1,
      weightProb: 0.14,
      weightSigma: 0.32,
      joltProb: 0.06,
      joltSigma: 3,
      scalarSigma: 0.09,
      maxStepsProb: 0.2,
      hueDrift: 7,
    },
    energy: {
      metabolismBase: 0.01,
      metabolismPerCell: 0.005,
      metabolismPerMuscle: 0.016,
      metabolismPerMouth: 0,
      metabolismPerSensor: 0,
      childShare: 0.42,
      parentShare: 0.4,
      birthDistance: 55,
      decomposeProb: 0, // see the note above; 0.45 was [spec] and produces the blob
      satiationMultiple: 2,
      digestTicks: 90,
      immigrantEnergy: 55,
      immigrantTries: 60,
    },
    food: {
      ratePerSecond: 3.95, // ~1.4x the metabolic demand of a full population
      cap: 1200, // 1600x1000 / 1333
      areaPerParticle: 1333,
      // [spec] said 36. Larger, rarer parcels make a meal worth travelling for;
      // with small ones, standing still in a dense field is the better strategy.
      energy: 300,
      eatRadius: 9,
      bucketSize: 40,
    },
    contact: {
      interval: 4,
      strength: 0.5,
      pad: 0,
      // Measured in a deliberately crowded world (40 creatures in 900x900) over
      // 20k ticks: mean overlap between touching bodies is 26.3px with contact
      // off, 3.0px at maxPush 1.5 and 1.8px at 6. The clamp is what limits how
      // fast a body squeezes out of a deep overlap, and deep overlaps are almost
      // all newly matured creatures that grew inside a neighbour, so a tight
      // clamp leaves them stuck there for a few hundred ticks.
      maxPush: 6,
      bucketSize: 96,
    },
    sense: {
      interval: 7,
      rangeBase: 120,
      rangePerSensor: 70,
      turnClamp: 0.8,
      steerCurve: 0.25,
    },
    tickRate: 60,
  };
}

/** Deep-ish clone with overrides applied. Used by headless CLI and tests. */
export function configWith(overrides: DeepPartial<Config>): Config {
  return merge(defaultConfig(), overrides) as Config;
}

/** Food cap that hits the configured standing density for a world's area. The
 *  cap is a ceiling on standing density; `ratePerSecond` is what actually
 *  controls supply once a population is eating. */
export function foodCapForWorld(cfg: Config, width = cfg.world.width, height = cfg.world.height): number {
  return Math.max(50, Math.round((width * height) / cfg.food.areaPerParticle));
}

export type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K];
};

function merge(base: any, over: any): any {
  if (over === undefined) return base;
  if (Array.isArray(base) || typeof base !== 'object' || base === null) return over;
  const out: any = { ...base };
  for (const k of Object.keys(over)) out[k] = merge(base[k], over[k]);
  return out;
}

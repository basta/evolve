/**
 * The `Cfg` uniform block: every tunable the kernels read, flattened.
 *
 * `Config` is a tree of nested objects, which a uniform buffer cannot be without
 * inheriting WGSL's 16-byte alignment rules for nested structs. So it is
 * flattened here into one run of scalars -- and the flattening is described
 * *once*, by `CFG_FIELDS`, from which both the WGSL struct and the byte packer
 * are generated. A field cannot be added to one side and forgotten on the other,
 * because there is only one side.
 *
 * Layout rule being relied on: in the uniform address space a struct member of
 * scalar type still has 4-byte alignment. Only arrays (16-byte stride) and
 * nested structs (16-byte align) get promoted, and there are none of either
 * here -- `retryAngles` is spelled out as `retry0..retry7` for exactly that
 * reason. The struct as a whole is padded to a multiple of 16.
 */

import type { Config } from '../config.ts';
import { FOUNDER_BANK, atomicRegions, itemRegions } from './layout.ts';

/** Max entries `dev.retryAngles` may have. The default config uses 5. */
export const MAX_RETRY = 8;

type Kind = 'f32' | 'u32' | 'i32';

/** Ordered field list. Order is arbitrary for correctness -- both consumers
 *  derive offsets from it -- so it is grouped for reading. */
export const CFG_FIELDS: readonly (readonly [string, Kind])[] = [
  // world
  ['width', 'f32'],
  ['height', 'f32'],
  ['maxCreatures', 'u32'],
  ['minPopulation', 'u32'],
  ['seed', 'u32'],

  // physics
  ['spacing', 'f32'],
  ['damping', 'f32'],
  ['stiffness', 'f32'],
  ['solverPasses', 'u32'],
  ['perpDrag', 'f32'],
  ['maxDragFraction', 'f32'],
  ['anisotropic', 'u32'],

  // development
  ['ticksPerGrowthStep', 'u32'],
  ['settleTicks', 'i32'],
  ['divideBias', 'f32'],
  ['divideAgeWeight', 'f32'],
  ['divideStepWeight', 'f32'],
  ['minPlacementFactor', 'f32'],
  ['freezeAfterFailures', 'u32'],
  ['springRadiusFactor', 'f32'],
  ['birthOffsetFactor', 'f32'],
  ['retryCount', 'u32'],
  ['retry0', 'f32'],
  ['retry1', 'f32'],
  ['retry2', 'f32'],
  ['retry3', 'f32'],
  ['retry4', 'f32'],
  ['retry5', 'f32'],
  ['retry6', 'f32'],
  ['retry7', 'f32'],

  // genome ranges
  ['weightScale', 'f32'],
  ['freqLo', 'f32'],
  ['freqHi', 'f32'],
  ['ampLo', 'f32'],
  ['ampHi', 'f32'],
  ['phaseLo', 'f32'],
  ['phaseHi', 'f32'],
  ['steerLo', 'f32'],
  ['steerHi', 'f32'],
  ['repLo', 'f32'],
  ['repHi', 'f32'],
  ['stepsLo', 'f32'],
  ['stepsHi', 'f32'],

  // mutation
  ['mutRate', 'f32'],
  ['mutWeightProb', 'f32'],
  ['mutWeightSigma', 'f32'],
  ['mutJoltProb', 'f32'],
  ['mutJoltSigma', 'f32'],
  ['mutScalarSigma', 'f32'],
  ['mutMaxStepsProb', 'f32'],
  ['mutHueDrift', 'f32'],

  // energy
  ['metBase', 'f32'],
  ['metPerCell', 'f32'],
  ['metPerMuscle', 'f32'],
  ['metPerMouth', 'f32'],
  ['metPerSensor', 'f32'],
  ['childShare', 'f32'],
  ['parentShare', 'f32'],
  ['birthDistance', 'f32'],
  ['decomposeProb', 'f32'],
  ['satiationMultiple', 'f32'],
  ['digestTicks', 'i32'],
  ['immigrantEnergy', 'f32'],
  ['immigrantTries', 'u32'],

  // food
  ['foodRatePerTick', 'f32'],
  ['foodCap', 'u32'],
  ['foodEnergy', 'f32'],
  ['eatRadius', 'f32'],
  ['foodBucket', 'f32'],
  ['foodCols', 'u32'],
  ['foodRows', 'u32'],

  // contact
  ['contactInterval', 'u32'],
  ['contactStrength', 'f32'],
  ['contactPad', 'f32'],
  ['contactMaxPush', 'f32'],
  ['contactBucket', 'f32'],
  ['contactCols', 'u32'],
  ['contactRows', 'u32'],

  // Buffer-region bases. Derived, not tunable -- they live here so a kernel
  // reads an offset instead of recomputing a product of two other fields every
  // time it touches the spatial index. See atomicRegions / itemRegions.
  ['foodBuckets', 'u32'],
  ['contactBuckets', 'u32'],
  ['atomFoodAlive', 'u32'],
  ['atomFoodBucket', 'u32'],
  ['atomContactBucket', 'u32'],
  ['itemContact', 'u32'],
  ['founderBank', 'u32'],

  // sensing
  ['senseInterval', 'u32'],
  ['senseRangeBase', 'f32'],
  ['senseRangePerSensor', 'f32'],
  ['turnClamp', 'f32'],
  ['steerCurve', 'f32'],

  ['tickRate', 'f32'],
] as const;

/** Words in the packed block, rounded up to the 16-byte uniform stride. */
export const CFG_WORDS = (CFG_FIELDS.length + 3) & ~3;

/** The WGSL `struct Cfg { ... }` declaration for the field list above. */
export function cfgStructWgsl(): string {
  const lines = CFG_FIELDS.map(([name, kind]) => `  ${name}: ${kind},`);
  for (let i = CFG_FIELDS.length; i < CFG_WORDS; i++) lines.push(`  _cfgPad${i}: u32,`);
  return `struct Cfg {\n${lines.join('\n')}\n}\n`;
}

/**
 * Flatten a `Config` into the packed block.
 *
 * `foodCols`/`foodRows`/`contactCols`/`contactRows` are derived exactly as
 * `createWorld` derives them, because the food hash and the contact grid have to
 * agree with the CPU pools they are allocated against.
 */
export function packCfg(cfg: Config, foodCap: number): ArrayBuffer {
  const g = cfg.genome;
  const cols = Math.max(1, Math.ceil(cfg.world.width / cfg.food.bucketSize));
  const rows = Math.max(1, Math.ceil(cfg.world.height / cfg.food.bucketSize));
  const ccols = Math.max(1, Math.ceil(cfg.world.width / cfg.contact.bucketSize));
  const crows = Math.max(1, Math.ceil(cfg.world.height / cfg.contact.bucketSize));
  const atom = atomicRegions(foodCap, cols * rows, ccols * crows);
  const items = itemRegions(cols * rows, ccols * crows);

  const retry = cfg.dev.retryAngles;
  if (retry.length > MAX_RETRY) {
    throw new Error(
      `dev.retryAngles has ${retry.length} entries; the GPU Cfg block holds ${MAX_RETRY}. ` +
        `Raise MAX_RETRY in src/gpu/uniforms.ts (and the matching struct is generated, so that is the only edit).`,
    );
  }

  const v: Record<string, number> = {
    width: cfg.world.width,
    height: cfg.world.height,
    maxCreatures: cfg.world.maxCreatures,
    minPopulation: cfg.world.minPopulation,
    seed: cfg.world.seed >>> 0,

    spacing: cfg.physics.spacing,
    damping: cfg.physics.damping,
    stiffness: cfg.physics.stiffness,
    solverPasses: cfg.physics.solverPasses,
    perpDrag: cfg.physics.perpDrag,
    maxDragFraction: cfg.physics.maxDragFraction,
    anisotropic: cfg.physics.anisotropic ? 1 : 0,

    ticksPerGrowthStep: cfg.dev.ticksPerGrowthStep,
    settleTicks: cfg.dev.settleTicks,
    divideBias: cfg.dev.divideBias,
    divideAgeWeight: cfg.dev.divideAgeWeight,
    divideStepWeight: cfg.dev.divideStepWeight,
    minPlacementFactor: cfg.dev.minPlacementFactor,
    freezeAfterFailures: cfg.dev.freezeAfterFailures,
    springRadiusFactor: cfg.dev.springRadiusFactor,
    birthOffsetFactor: cfg.dev.birthOffsetFactor,
    retryCount: retry.length,

    weightScale: g.weightScale,
    freqLo: g.freq[0],
    freqHi: g.freq[1],
    ampLo: g.amp[0],
    ampHi: g.amp[1],
    phaseLo: g.phase[0],
    phaseHi: g.phase[1],
    steerLo: g.steer[0],
    steerHi: g.steer[1],
    repLo: g.repThreshold[0],
    repHi: g.repThreshold[1],
    stepsLo: g.maxSteps[0],
    stepsHi: g.maxSteps[1],

    mutRate: cfg.mutation.rate,
    mutWeightProb: cfg.mutation.weightProb,
    mutWeightSigma: cfg.mutation.weightSigma,
    mutJoltProb: cfg.mutation.joltProb,
    mutJoltSigma: cfg.mutation.joltSigma,
    mutScalarSigma: cfg.mutation.scalarSigma,
    mutMaxStepsProb: cfg.mutation.maxStepsProb,
    mutHueDrift: cfg.mutation.hueDrift,

    metBase: cfg.energy.metabolismBase,
    metPerCell: cfg.energy.metabolismPerCell,
    metPerMuscle: cfg.energy.metabolismPerMuscle,
    metPerMouth: cfg.energy.metabolismPerMouth,
    metPerSensor: cfg.energy.metabolismPerSensor,
    childShare: cfg.energy.childShare,
    parentShare: cfg.energy.parentShare,
    birthDistance: cfg.energy.birthDistance,
    decomposeProb: cfg.energy.decomposeProb,
    satiationMultiple: cfg.energy.satiationMultiple,
    digestTicks: cfg.energy.digestTicks,
    immigrantEnergy: cfg.energy.immigrantEnergy,
    immigrantTries: cfg.energy.immigrantTries,

    foodRatePerTick: cfg.food.ratePerSecond / cfg.tickRate,
    foodCap,
    foodEnergy: cfg.food.energy,
    eatRadius: cfg.food.eatRadius,
    foodBucket: cfg.food.bucketSize,
    foodCols: cols,
    foodRows: rows,

    contactInterval: cfg.contact.interval,
    contactStrength: cfg.contact.strength,
    contactPad: cfg.contact.pad,
    contactMaxPush: cfg.contact.maxPush,
    contactBucket: cfg.contact.bucketSize,
    contactCols: ccols,
    contactRows: crows,

    foodBuckets: cols * rows,
    contactBuckets: ccols * crows,
    atomFoodAlive: atom.foodAlive,
    atomFoodBucket: atom.foodBucket,
    atomContactBucket: atom.contactBucket,
    itemContact: items.contact,
    founderBank: FOUNDER_BANK,

    senseInterval: cfg.sense.interval,
    senseRangeBase: cfg.sense.rangeBase,
    senseRangePerSensor: cfg.sense.rangePerSensor,
    turnClamp: cfg.sense.turnClamp,
    steerCurve: cfg.sense.steerCurve,

    tickRate: cfg.tickRate,
  };
  for (let i = 0; i < MAX_RETRY; i++) v[`retry${i}`] = i < retry.length ? retry[i] : 0;

  const buf = new ArrayBuffer(CFG_WORDS * 4);
  const f = new Float32Array(buf);
  const u = new Uint32Array(buf);
  const s = new Int32Array(buf);
  CFG_FIELDS.forEach(([name, kind], i) => {
    const x = v[name];
    if (x === undefined) throw new Error(`packCfg: no value for Cfg field '${name}'`);
    if (kind === 'f32') f[i] = x;
    else if (kind === 'u32') u[i] = x >>> 0;
    else s[i] = x | 0;
  });
  return buf;
}

/**
 * Death, reproduction, rain and immigration -- the selective regime.
 *
 * Nothing in this file scores a creature. Bodies die when their energy reaches
 * zero and split when it passes their own inherited threshold; that is the
 * entire filter, exactly as in src/sim/world.ts, and it stays that way here.
 *
 * Three things are structurally different from the CPU, and each is forced by
 * running a whole population at once rather than one creature at a time:
 *
 * - **Death is deferred by one dispatch.** `creatureTick` marks `pendingDeath`
 *   and `deathTick` acts on it. Freeing a slot from inside the metabolism pass
 *   would let a birth in the same dispatch claim it while another thread was
 *   still reading the corpse's cells.
 *
 * - **Every random draw is addressed, not sequenced.** The CPU pulls from one
 *   counter that advances in creature order, which a thousand simultaneous
 *   births have no way to reproduce. Here a draw is keyed on
 *   `(parent id, tick, which draw)`, so it does not depend on how many other
 *   creatures reproduced this tick or in what order the scheduler ran them --
 *   the same property that makes the counter-based RNG worth having.
 *
 * - **Immigrants come from a founder bank.** The CPU rejection-samples a random
 *   genome by growing candidate bodies in a private one-creature tank until one
 *   has four cells, a mouth and a muscle. That is a simulation nested inside a
 *   tick, which a kernel cannot do. Instead the host auditions FOUNDER_BANK
 *   genomes once, at upload, using the CPU engine, and each immigrant is a
 *   mutated copy of one of them. The bootstrap is the same in kind -- a genome
 *   with the organs to try -- but the bank is fixed for a run rather than drawn
 *   fresh, so late immigrants are cousins of early ones instead of strangers.
 *   See the note on FOUNDER_BANK in src/gpu/layout.ts.
 */

import { N_SCALARS, N_WEIGHTS } from '../../config.ts';

export const LIFECYCLE_WGSL = `
// Random streams. Distinct constants so that two different uses of the same
// counter cannot draw the same number.
const STREAM_DECOMPOSE: u32 = 11u;
const STREAM_MUTATE: u32 = 12u;
const STREAM_BIRTH: u32 = 13u;
const STREAM_RAIN: u32 = 14u;
const STREAM_IMMIGRANT: u32 = 15u;

/// Counter offsets inside one reproduction event. Weights take three each --
/// one draw to decide whether to mutate, two more for the Box-Muller pair --
/// mirroring the order src/sim/genome.ts consumes them in.
const MUT_SCALARS: u32 = N_WEIGHTS * 3u;
const MUT_FREQ: u32 = MUT_SCALARS + 0u;
const MUT_AMP: u32 = MUT_SCALARS + 4u;
const MUT_PHASE: u32 = MUT_SCALARS + 8u;
const MUT_STEER: u32 = MUT_SCALARS + 12u;
const MUT_REP: u32 = MUT_SCALARS + 16u;
const MUT_STEPS_P: u32 = MUT_SCALARS + 20u;
const MUT_STEPS_SIGN: u32 = MUT_SCALARS + 21u;
const MUT_HUE: u32 = MUT_SCALARS + 22u;
/// Well clear of the genome draws, so adding a gene never collides with these.
const DRAW_ANGLE: u32 = 1000u;
const DRAW_HEADING: u32 = 1001u;
const DRAW_PLACE_X: u32 = 1002u;
const DRAW_PLACE_Y: u32 = 1003u;
const DRAW_PICK: u32 = 1004u;

/// The address of one event's block of draws.
///
/// Any function of (who, when) works as long as it does not depend on execution
/// order; this one is the id and the tick run through the same integer hash the
/// RNG itself uses. Two events landing on the same base would share their random
/// numbers, which costs a little independence and nothing else -- there is no
/// pool to corrupt, because a draw is a pure function of its address.
fn drawBase(who: u32, when: u32) -> u32 {
  return hashU32((who * 0x9e3779b1u) ^ hashU32(when));
}

// ---------------------------------------------------------------------------
// Food.
// ---------------------------------------------------------------------------

/// Take a particle off the free list and put it in the water. Returns -1 when
/// the pool is full, which is how the food cap is enforced: the free list is
/// exactly foodCap long, so an empty list *is* the cap.
fn spawnFood(x: f32, y: f32) -> i32 {
  let i = popList(listFoodFreeBase(), GL_FOOD_FREE_TOP);
  if (i < 0) { return -1; }
  let fi = u32(i);
  food[fi].x = wrapCoord(x, cfg.width);
  food[fi].y = wrapCoord(y, cfg.height);
  atomicStore(&atomics[cfg.atomFoodAlive + fi], 1u);
  atomicAdd(&atomics[GL_FOOD_COUNT], 1u);
  return i;
}

// ---------------------------------------------------------------------------
// Slots.
// ---------------------------------------------------------------------------

/// Return a slot to the free list.
///
/// The order of the writes matters, and only for one reason: a free slot must
/// never look like a mature creature with energy to spare, because the birth
/// dispatch reads every slot including the ones being freed. stage and
/// energy are cleared here and alive is raised last in allocCreature, so the
/// worst a stale read can see is a growing creature with no energy -- which
/// fails both reproduction tests.
fn freeCreature(s: u32) {
  let cb = s * MAX_CELLS;
  let n = creatures[s].cellCount;
  for (var i = 0u; i < n; i = i + 1u) {
    cells[cb + i].alive = 0u;
    cells[cb + i].deg = 0u;
  }
  let sb = s * SPRING_STRIDE;
  let ns = creatures[s].springCount;
  for (var k = 0u; k < ns; k = k + 1u) { springs[sb + k].alive = 0u; }
  creatures[s].cellCount = 0u;
  creatures[s].springCount = 0u;
  creatures[s].stage = STAGE_GROWING;
  creatures[s].energy = 0.0;
  creatures[s].pendingDeath = 0u;
  creatures[s].alive = 0u;
  pushList(listFreeBase(), GL_FREE_TOP, i32(s));
}

/// Take a slot off the free list and reset it. Returns -1 when the world is
/// full -- which is the population cap, and the only one there is.
fn allocCreature(id: i32, gen: i32, parent: i32) -> i32 {
  let got = popList(listFreeBase(), GL_FREE_TOP);
  if (got < 0) { return -1; }
  let s = u32(got);
  let t = i32(simTick());
  creatures[s].id = id;
  creatures[s].gen = gen;
  creatures[s].parent = parent;
  creatures[s].offspring = 0;
  creatures[s].cellCount = 0u;
  creatures[s].springCount = 0u;
  creatures[s].seedCell = -1;
  creatures[s].energy = 0.0;
  creatures[s].stage = STAGE_GROWING;
  creatures[s].growStep = 0;
  creatures[s].growTimer = 0;
  creatures[s].settleLeft = -1;
  creatures[s].turn = 0.0;
  creatures[s].nMuscle = 0u;
  creatures[s].nMouth = 0u;
  creatures[s].nSensor = 0u;
  creatures[s].birthTick = t;
  creatures[s].eaten = 0;
  creatures[s].nextEat = t;
  creatures[s].hasTarget = 0u;
  creatures[s].approach = 0.0;
  creatures[s].speed = 0.0;
  creatures[s].radius = 0.0;
  creatures[s].pushX = 0.0;
  creatures[s].pushY = 0.0;
  creatures[s].pendingDeath = 0u;
  // A newborn starts its stroke at the beginning rather than at the world
  // clock's current phase. The absolute offset of an oscillation is not
  // heritable information -- every creature has its own frequency, so their
  // strokes decorrelate within a few ticks either way.
  creatures[s].musclePhase = 0.0;
  // Founder default: every creature starts its own clade. Reproduction
  // overwrites this with the parent's, so only immigrants keep it.
  creatures[s].clade = id;
  atomicMax(&atomics[GL_MAX_GEN], u32(max(gen, 0)));
  creatures[s].alive = 1u;
  return got;
}

// ---------------------------------------------------------------------------
// Mutation.
// ---------------------------------------------------------------------------

fn nudgeGene(rb: u32, ctr: u32, v: f32, lo: f32, hi: f32) -> f32 {
  let span = hi - lo;
  return clamp(v + gauss(STREAM_MUTATE, rb + ctr) * cfg.mutScalarSigma * cfg.mutRate * span, lo, hi);
}

/**
 * Copy a genome from one slot to another with mutation.
 *
 * Most changes are small nudges; a small fraction are homeotic jolts at triple
 * sigma, the kind that reorganises a body plan rather than refining it. Because
 * the network is re-executed by every cell at every growth step, one jolted
 * weight can add an entire limb.
 *
 * src may be a founder-bank slot as well as a live creature: the bank is
 * addressed as slots maxCreatures .. maxCreatures + founderBank, and
 * weightBase/scalarBase do not distinguish them.
 */
fn mutateInto(src: u32, dst: u32, rb: u32) {
  let rate = cfg.mutRate;
  let pJolt = cfg.mutJoltProb * rate;
  let pWeight = pJolt + cfg.mutWeightProb * rate;
  let sw = weightBase(src);
  let dw = weightBase(dst);

  for (var i = 0u; i < N_WEIGHTS; i = i + 1u) {
    let c = rb + i * 3u;
    var v = genome[sw + i];
    let r = rand01(STREAM_MUTATE, c);
    if (r < pJolt) {
      v = v + gauss(STREAM_MUTATE, c + 1u) * cfg.mutWeightSigma * cfg.mutJoltSigma;
    } else if (r < pWeight) {
      v = v + gauss(STREAM_MUTATE, c + 1u) * cfg.mutWeightSigma;
    }
    genome[dw + i] = v;
  }

  let ss = scalarBase(src);
  let ds = scalarBase(dst);
  genome[ds + G_FREQ] = nudgeGene(rb, MUT_FREQ, genome[ss + G_FREQ], cfg.freqLo, cfg.freqHi);
  genome[ds + G_AMP] = nudgeGene(rb, MUT_AMP, genome[ss + G_AMP], cfg.ampLo, cfg.ampHi);
  genome[ds + G_PHASE] = nudgeGene(rb, MUT_PHASE, genome[ss + G_PHASE], cfg.phaseLo, cfg.phaseHi);
  genome[ds + G_STEER] = nudgeGene(rb, MUT_STEER, genome[ss + G_STEER], cfg.steerLo, cfg.steerHi);
  genome[ds + G_REP] = nudgeGene(rb, MUT_REP, genome[ss + G_REP], cfg.repLo, cfg.repHi);

  // maxSteps is an integer count of growth iterations: nudging it continuously
  // would mostly do nothing, so it steps.
  var steps = genome[ss + G_MAXSTEPS];
  if (rand01(STREAM_MUTATE, rb + MUT_STEPS_P) < cfg.mutMaxStepsProb * rate) {
    steps = steps + select(1.0, -1.0, rand01(STREAM_MUTATE, rb + MUT_STEPS_SIGN) < 0.5);
  }
  genome[ds + G_MAXSTEPS] = clamp(round(steps), cfg.stepsLo, cfg.stepsHi);

  // Hue is inert -- nothing reads it but the renderer. It drifts so that clades
  // become visible as colour families on screen.
  var hue = genome[ss + G_HUE] + gauss(STREAM_MUTATE, rb + MUT_HUE) * cfg.mutHueDrift * rate;
  hue = hue - 360.0 * floor(hue / 360.0);
  genome[ds + G_HUE] = hue;
}

// ---------------------------------------------------------------------------
// Death.
// ---------------------------------------------------------------------------

/**
 * Bury the dead and count the living.
 *
 * A corpse seeds the water with food, which is what makes scavenging a viable
 * way to live and stops a die-off from being permanent.
 *
 * The survivor count goes into a scratch global that the *next* tick's prologue
 * moves into population, so the number the host reads is always a whole tick's
 * worth rather than a partial sum being written while it is read. Births add
 * themselves to the same scratch one dispatch later.
 */
@compute @workgroup_size(FLAT)
fn deathTick(@builtin(global_invocation_id) gid: vec3<u32>) {
  let s = gid.x;
  if (s >= cfg.maxCreatures) { return; }
  if (creatures[s].alive == 0u) { return; }

  if (creatures[s].pendingDeath == 0u) {
    atomicAdd(&atomics[GL_POP_SCRATCH], 1u);
    return;
  }

  let rb = drawBase(u32(creatures[s].id), simTick());
  let cb = s * MAX_CELLS;
  let n = creatures[s].cellCount;
  for (var i = 0u; i < n; i = i + 1u) {
    if (rand01(STREAM_DECOMPOSE, rb + i) < cfg.decomposeProb) {
      let _ignored = spawnFood(cells[cb + i].x, cells[cb + i].y);
    }
  }
  freeCreature(s);
  atomicAdd(&atomics[GL_DEATHS], 1u);
}

// ---------------------------------------------------------------------------
// Birth.
// ---------------------------------------------------------------------------

/**
 * Split full creatures, then rain and top up.
 *
 * The race worth naming: a slot claimed here is also a thread in this same
 * dispatch, and it may read its own record either side of the writes below. It
 * cannot reproduce spuriously, because a free slot always carries
 * stage = Growing and energy = 0 -- see freeCreature. That invariant is what
 * makes this safe, not the order of the stores.
 */
@compute @workgroup_size(FLAT)
fn birthTick(@builtin(global_invocation_id) gid: vec3<u32>) {
  let s = gid.x;
  if (s >= cfg.maxCreatures) { return; }

  // One thread carries the world-level chores. They are serial by nature -- a
  // fractional rain rate is an accumulator, and immigration is capped at one per
  // tick -- so they ride along on this dispatch instead of paying for one of
  // their own.
  if (s == 0u) { rainAndImmigrate(); }

  if (creatures[s].alive == 0u) { return; }
  if (creatures[s].stage != STAGE_MATURE) { return; }
  let total = creatures[s].energy;
  if (total <= genome[scalarBase(s) + G_REP]) { return; }

  let child = allocCreature(
    i32(atomicAdd(&atomics[GL_NEXT_ID], 1u)),
    creatures[s].gen + 1,
    creatures[s].id,
  );
  if (child < 0) { return; } // no free slot, no birth
  let c = u32(child);

  let rb = drawBase(u32(creatures[s].id), simTick());
  mutateInto(s, c, rb);
  creatures[c].clade = creatures[s].clade;
  // 42% to the child, 40% retained: the missing 18% is the cost of reproducing,
  // and it is why unrestrained breeding is not free.
  creatures[c].energy = total * cfg.childShare;
  creatures[s].energy = total * cfg.parentShare;
  creatures[s].offspring = creatures[s].offspring + 1;
  creatures[c].hue = genome[scalarBase(c) + G_HUE];

  let ang = rand01(STREAM_BIRTH, rb + DRAW_ANGLE) * TAU;
  seedCreature(
    c,
    wrapCoord(creatures[s].cx + cos(ang) * cfg.birthDistance, cfg.width),
    wrapCoord(creatures[s].cy + sin(ang) * cfg.birthDistance, cfg.height),
    rand01(STREAM_BIRTH, rb + DRAW_HEADING) * TAU,
  );
  atomicAdd(&atomics[GL_BIRTHS], 1u);
  atomicAdd(&atomics[GL_POP_SCRATCH], 1u);
}

/**
 * Food rains at a fractional per-tick rate; the carry makes 3.5/s mean exactly
 * 3.5/s rather than 3/s or 4/s. Then, if the world has fallen below its floor,
 * one immigrant.
 *
 * At most one immigrant per tick on the CPU because auditioning a genome meant
 * growing a body and a dozen of those would stall a frame. The reason is gone
 * here -- the bank is pre-grown -- but the cap stays, because it is also what
 * makes a recovering population climb back over a second rather than materialise
 * all at once, and because the population it reads is one tick stale.
 */
fn rainAndImmigrate() {
  var carry = bitcast<f32>(atomicLoad(&atomics[GL_RAIN_CARRY])) + cfg.foodRatePerTick;
  var drop = 0u;
  loop {
    if (carry < 1.0) { break; }
    carry = carry - 1.0;
    let rb = drawBase(0x5a17u, simTick() * 64u + drop);
    if (spawnFood(
      rand01(STREAM_RAIN, rb) * cfg.width,
      rand01(STREAM_RAIN, rb + 1u) * cfg.height,
    ) < 0) { break; }
    drop = drop + 1u;
  }
  atomicStore(&atomics[GL_RAIN_CARRY], bitcast<u32>(carry));

  if (atomicLoad(&atomics[GL_POPULATION]) >= cfg.minPopulation) { return; }
  if (cfg.founderBank == 0u) { return; }

  let rb = drawBase(0xf005u, simTick());
  let id = i32(atomicAdd(&atomics[GL_NEXT_ID], 1u));
  let got = allocCreature(id, 0, -1);
  if (got < 0) { return; }
  let s = u32(got);

  let pick = min(
    u32(rand01(STREAM_IMMIGRANT, rb + DRAW_PICK) * f32(cfg.founderBank)),
    cfg.founderBank - 1u,
  );
  mutateInto(cfg.maxCreatures + pick, s, rb);
  creatures[s].energy = cfg.immigrantEnergy;
  creatures[s].hue = genome[scalarBase(s) + G_HUE];
  seedCreature(
    s,
    rand01(STREAM_IMMIGRANT, rb + DRAW_PLACE_X) * cfg.width,
    rand01(STREAM_IMMIGRANT, rb + DRAW_PLACE_Y) * cfg.height,
    rand01(STREAM_IMMIGRANT, rb + DRAW_HEADING) * TAU,
  );
  atomicAdd(&atomics[GL_IMMIGRANTS], 1u);
  atomicAdd(&atomics[GL_POP_SCRATCH], 1u);
}
`;

/** Draws consumed by one reproduction event, for the counter-budget comment in
 *  layout.ts and for the test that checks the blocks do not overlap. */
export const MUT_DRAWS = N_WEIGHTS * 3 + N_SCALARS * 4;

/**
 * Development, as one thread per creature.
 *
 * This is the one kernel in the port that is a *serial transliteration* rather
 * than a parallel rewrite, and that is a deliberate trade. Growth is recursive
 * and mutates topology -- a cell divides, the daughter is sprung to its mother
 * and to whatever else it landed near, and the next cell in the same step sees
 * the result. Parallelising within a body would mean either a lock on the
 * adjacency table or a two-phase propose/commit that changes which divisions
 * succeed, and development is the mechanism by which a genome is heritable at
 * all: a body plan that grew differently on the GPU is a different animal.
 *
 * So the cost is paid instead in divergence, and it is affordable because growth
 * is rare. A creature develops for about 150 ticks and then lives for thousands;
 * at steady state a few percent of the population is in this kernel at all, and
 * everyone else returns on the second line. `growTick` also only runs the GRN
 * every `ticksPerGrowthStep`th tick, so the expensive part fires once per eight.
 *
 * The functions below mirror `src/sim/develop.ts` and the topology half of
 * `src/sim/body.ts` statement for statement. Two mechanical differences:
 *
 * - Cell and spring indices are global (`slot * MAX_CELLS + i`) exactly as they
 *   are on the CPU, so `springs[k].a` means the same number in both engines and
 *   the physics kernel's `sp.a - cb` keeps working.
 * - There is no RNG anywhere in here, on either engine. Development is a
 *   deterministic function of the genome and the seed cell's orientation. That
 *   is what makes a body plan inheritable, and it is also why this kernel needs
 *   no counter discipline: there is nothing to draw.
 */

import { N_IN, N_OUT } from '../../config.ts';

export const DEVELOP_WGSL = `
// ---------------------------------------------------------------------------
// Topology. The only code on the GPU permitted to change the shape of a body,
// mirroring the same rule src/sim/body.ts states for the CPU.
// ---------------------------------------------------------------------------

/// Append a cell to a creature's block. Returns the global cell index, or -1.
fn addCell(
  s: u32, x: f32, y: f32, dir: f32, ty: u32, distSeed: f32,
  chemA: f32, chemB: f32, chemC: f32,
) -> i32 {
  let n = creatures[s].cellCount;
  if (n >= MAX_CELLS) { return -1; }
  let i = s * MAX_CELLS + n;
  creatures[s].cellCount = n + 1u;
  cells[i].x = x;
  cells[i].y = y;
  cells[i].px = x;
  cells[i].py = y;
  cells[i].dir = dir;
  cells[i].ty = ty;
  cells[i].distSeed = distSeed;
  cells[i].chemA = chemA;
  cells[i].chemB = chemB;
  cells[i].chemC = chemC;
  cells[i].age = 0.0;
  cells[i].frozen = 0u;
  cells[i].fails = 0u;
  cells[i].alive = 1u;
  cells[i].deg = 0u;
  return i32(i);
}

/// Do these two cells already share a spring?
fn connected(i: u32, j: u32) -> bool {
  let d = cells[i].deg;
  for (var k = 0u; k < d; k = k + 1u) {
    let sp = cells[i].nbr[k];
    if (springs[sp].a == j || springs[sp].b == j) { return true; }
  }
  return false;
}

/// Wire two cells together. Refuses when the spring pool or either cell's
/// fixed-degree adjacency slot is full -- the same hard cap that keeps the
/// physics gather branch-free.
fn addSpring(s: u32, i: u32, j: u32, rest0: f32) -> i32 {
  if (i == j) { return -1; }
  let n = creatures[s].springCount;
  if (n >= SPRING_STRIDE) { return -1; }
  if (cells[i].deg >= MAX_NEIGHBORS || cells[j].deg >= MAX_NEIGHBORS) { return -1; }
  if (connected(i, j)) { return -1; }

  let k = s * SPRING_STRIDE + n;
  creatures[s].springCount = n + 1u;
  springs[k].a = i;
  springs[k].b = j;
  springs[k].rest0 = rest0;
  springs[k].rest = rest0;
  springs[k].muscle = 0u;
  springs[k].surface = 1u;
  springs[k].side = 0;
  springs[k].distSeed = (cells[i].distSeed + cells[j].distSeed) * 0.5;
  springs[k].alive = 1u;
  springs[k].slotA = cells[i].deg;
  springs[k].slotB = cells[j].deg;
  cells[i].nbr[cells[i].deg] = k;
  cells[i].deg = cells[i].deg + 1u;
  cells[j].nbr[cells[j].deg] = k;
  cells[j].deg = cells[j].deg + 1u;
  return i32(k);
}

fn cellDistance(i: u32, j: u32) -> f32 {
  return length(vec2<f32>(cells[j].x - cells[i].x, cells[j].y - cells[i].y));
}

/// Seed a freshly allocated creature with its single founder cell.
fn seedCreature(s: u32, x: f32, y: f32, dir: f32) {
  creatures[s].seedCell = addCell(s, x, y, dir, CT_STRUCTURE, 0.0, 1.0, 0.0, 0.0);
  creatures[s].cx = x;
  creatures[s].cy = y;
  creatures[s].pcx = x;
  creatures[s].pcy = y;
  creatures[s].stage = STAGE_GROWING;
  creatures[s].growStep = 0;
  creatures[s].growTimer = 0;
}

// ---------------------------------------------------------------------------
// Maturation: freeze the body plan.
// ---------------------------------------------------------------------------

/// Is this spring on the body's outline? An edge with triangles on both sides is
/// buried; an edge with triangles on one side or none faces the water. That
/// distinction is the entire reason drag is anisotropic in practice -- see the
/// long note in src/sim/body.ts.
fn isSurfaceSpring(k: u32) -> bool {
  let ia = springs[k].a;
  let ib = springs[k].b;
  let ex = cells[ib].x - cells[ia].x;
  let ey = cells[ib].y - cells[ia].y;

  var left = false;
  var right = false;
  let d = cells[ia].deg;
  for (var n = 0u; n < d; n = n + 1u) {
    let s2 = cells[ia].nbr[n];
    var other = springs[s2].a;
    if (other == ia) { other = springs[s2].b; }
    if (other == ib) { continue; }
    if (!connected(other, ib)) { continue; }
    let cross = ex * (cells[other].y - cells[ia].y) - ey * (cells[other].x - cells[ia].x);
    if (cross > 0.0) { left = true; }
    else if (cross < 0.0) { right = true; }
    if (left && right) { return false; }
  }
  return true;
}

/// Lock cell types, mark muscles, assign each spring its lateral side, cache the
/// type counts and the bounding radius. Everything downstream reads what this
/// computes.
fn mature(s: u32) {
  let cb = s * MAX_CELLS;
  let n = creatures[s].cellCount;

  var sum = vec2<f32>(0.0, 0.0);
  var muscles = 0u;
  var mouths = 0u;
  var sensors = 0u;
  for (var i = 0u; i < n; i = i + 1u) {
    let gi = cb + i;
    sum = sum + vec2<f32>(cells[gi].x, cells[gi].y);
    let t = cells[gi].ty;
    if (t == CT_MUSCLE) { muscles = muscles + 1u; }
    else if (t == CT_MOUTH) { mouths = mouths + 1u; }
    else if (t == CT_SENSOR) { sensors = sensors + 1u; }
    cells[gi].frozen = 1u;
  }
  var c = vec2<f32>(0.0, 0.0);
  if (n > 0u) { c = sum / f32(n); }
  creatures[s].cx = c.x;
  creatures[s].cy = c.y;
  creatures[s].nMuscle = muscles;
  creatures[s].nMouth = mouths;
  creatures[s].nSensor = sensors;

  var r2 = 0.0;
  for (var i = 0u; i < n; i = i + 1u) {
    let gi = cb + i;
    let d2 = (cells[gi].x - c.x) * (cells[gi].x - c.x) + (cells[gi].y - c.y) * (cells[gi].y - c.y);
    if (d2 > r2) { r2 = d2; }
  }
  creatures[s].radius = sqrt(r2);

  // Body axis: the seed cell is the nose. A body whose seed sits at its centroid
  // is radially symmetric and falls back to +x -- a fact about it, not a bug.
  var fwd = vec2<f32>(1.0, 0.0);
  let seed = creatures[s].seedCell;
  if (seed >= 0) {
    let d = vec2<f32>(cells[u32(seed)].x - c.x, cells[u32(seed)].y - c.y);
    let m = length(d);
    if (m > 1e-4) { fwd = d / m; }
  }

  let sb = s * SPRING_STRIDE;
  let ns = creatures[s].springCount;
  for (var k = 0u; k < ns; k = k + 1u) {
    let gk = sb + k;
    let ia = springs[gk].a;
    let ib = springs[gk].b;
    var isMuscle = 0u;
    if (cells[ia].ty == CT_MUSCLE || cells[ib].ty == CT_MUSCLE) { isMuscle = 1u; }
    springs[gk].muscle = isMuscle;
    springs[gk].distSeed = (cells[ia].distSeed + cells[ib].distSeed) * 0.5;
    var surf = 0u;
    if (isSurfaceSpring(gk)) { surf = 1u; }
    springs[gk].surface = surf;
    let mx = (cells[ia].x + cells[ib].x) * 0.5 - c.x;
    let my = (cells[ia].y + cells[ib].y) * 0.5 - c.y;
    let cross = fwd.x * my - fwd.y * mx;
    springs[gk].side = select(select(0, -1, cross < 0.0), 1, cross > 0.0);
  }

  creatures[s].stage = STAGE_MATURE;
}

/// Freeze rest lengths at the body's actual geometry, then mature it. A body
/// frozen mid-shove would spend its whole life fighting itself.
fn finishGrowth(s: u32) {
  let lo = cfg.spacing * 0.55;
  let hi = cfg.spacing * 1.8;
  let sb = s * SPRING_STRIDE;
  let ns = creatures[s].springCount;
  for (var k = 0u; k < ns; k = k + 1u) {
    let gk = sb + k;
    let len = clamp(cellDistance(springs[gk].a, springs[gk].b), lo, hi);
    springs[gk].rest0 = len;
    springs[gk].rest = len;
  }
  mature(s);
}

// ---------------------------------------------------------------------------
// Growth.
// ---------------------------------------------------------------------------

/// Growth iterations this genome asks for, clamped to the configured range.
fn maxStepsOf(s: u32) -> i32 {
  let v = round(genome[scalarBase(s) + G_MAXSTEPS]);
  return i32(clamp(v, cfg.stepsLo, cfg.stepsHi));
}

/// The retry offsets, which live in the uniform block as retry0..retry7 rather
/// than an array -- a uniform-space array would carry a 16-byte stride per f32.
fn retryAngle(r: u32) -> f32 {
  switch (r) {
    case 0u: { return cfg.retry0; }
    case 1u: { return cfg.retry1; }
    case 2u: { return cfg.retry2; }
    case 3u: { return cfg.retry3; }
    case 4u: { return cfg.retry4; }
    case 5u: { return cfg.retry5; }
    case 6u: { return cfg.retry6; }
    default: { return cfg.retry7; }
  }
}

fn argmaxType(o: ptr<function, array<f32, ${N_OUT}>>) -> u32 {
  var best = CT_STRUCTURE;
  var bestV = (*o)[O_TYPE_STRUCTURE];
  if ((*o)[O_TYPE_MUSCLE] > bestV) { best = CT_MUSCLE; bestV = (*o)[O_TYPE_MUSCLE]; }
  if ((*o)[O_TYPE_MOUTH] > bestV) { best = CT_MOUTH; bestV = (*o)[O_TYPE_MOUTH]; }
  if ((*o)[O_TYPE_SENSOR] > bestV) { best = CT_SENSOR; }
  return best;
}

/// Attempt a division along angle, retrying at the configured offsets.
///
/// The placement test runs at full spacing -- where the daughter will settle --
/// but the daughter is *born* pressed against its mother and pushed out by the
/// spring between them, which is what makes growth look like unfolding.
fn tryDivide(s: u32, mother: u32, angle: f32, o: ptr<function, array<f32, ${N_OUT}>>) -> bool {
  let cb = s * MAX_CELLS;
  let spacing = cfg.spacing;
  let n = creatures[s].cellCount;
  let minDist2 = (cfg.minPlacementFactor * spacing) * (cfg.minPlacementFactor * spacing);
  let springR2 = (cfg.springRadiusFactor * spacing) * (cfg.springRadiusFactor * spacing);

  for (var r = 0u; r < cfg.retryCount; r = r + 1u) {
    let a = angle + retryAngle(r);
    let u = vec2<f32>(cos(a), sin(a));
    let tx = cells[mother].x + u.x * spacing;
    let ty = cells[mother].y + u.y * spacing;

    var blocked = false;
    for (var k = 0u; k < n; k = k + 1u) {
      let dx = cells[cb + k].x - tx;
      let dy = cells[cb + k].y - ty;
      if (dx * dx + dy * dy < minDist2) { blocked = true; break; }
    }
    if (blocked) { continue; }

    let child = addCell(
      s,
      cells[mother].x + u.x * spacing * cfg.birthOffsetFactor,
      cells[mother].y + u.y * spacing * cfg.birthOffsetFactor,
      a,
      cells[mother].ty,
      cells[mother].distSeed + 1.0,
      squash01((*o)[O_CHEM_A]),
      squash01((*o)[O_CHEM_B]),
      squash01((*o)[O_CHEM_C]),
    );
    if (child < 0) { return false; }
    let ci = u32(child);

    if (addSpring(s, mother, ci, spacing) < 0) {
      // The mother's adjacency is full; the daughter would float free, and a
      // disconnected body is the one thing development may never produce.
      creatures[s].cellCount = creatures[s].cellCount - 1u;
      cells[ci].alive = 0u;
      return false;
    }

    // Struts to everything else nearby, measured at the settled position so the
    // body is not born pre-strained.
    for (var k = 0u; k < n; k = k + 1u) {
      let gk = cb + k;
      if (gk == mother) { continue; }
      let dx = cells[gk].x - tx;
      let dy = cells[gk].y - ty;
      let d2 = dx * dx + dy * dy;
      if (d2 <= springR2) { let _ignored = addSpring(s, ci, gk, sqrt(d2)); }
    }
    return true;
  }
  return false;
}

/// Run one growth step: the GRN once inside every unfrozen cell.
fn growthStep(s: u32) {
  let cb = s * MAX_CELLS;
  let maxSteps = maxStepsOf(s);
  let step = creatures[s].growStep;
  var stepNorm = 1.0;
  if (maxSteps > 0) { stepNorm = f32(step) / f32(maxSteps); }

  // Snapshot: cells created during this step do not also act during it.
  let n = creatures[s].cellCount;

  let seed = u32(creatures[s].seedCell);
  let seedX = cells[seed].x;
  let seedY = cells[seed].y;
  let axis = cells[seed].dir;
  let axCos = cos(axis);
  let axSin = sin(axis);
  let lateralScale = 1.0 / (cfg.spacing * 3.0);

  var allFrozen = true;
  var inp: array<f32, ${N_IN}>;
  var outp: array<f32, ${N_OUT}>;

  for (var i = 0u; i < n; i = i + 1u) {
    let gi = cb + i;
    if (cells[gi].frozen != 0u) { continue; }
    allFrozen = false;

    var ageNorm = 1.0;
    var distNorm = 0.0;
    if (maxSteps > 0) {
      ageNorm = cells[gi].age / f32(maxSteps);
      distNorm = cells[gi].distSeed / f32(maxSteps);
    }
    // Lateral position relative to the body axis, in [-1,1]: which flank the
    // cell is on. This is what lets one genome build a left side and a right
    // side that differ.
    let rx = cells[gi].x - seedX;
    let ry = cells[gi].y - seedY;

    inp[0] = cells[gi].chemA;
    inp[1] = cells[gi].chemB;
    inp[2] = cells[gi].chemC;
    inp[3] = ageNorm;
    inp[4] = f32(cells[gi].deg) / 6.0;
    inp[5] = distNorm;
    inp[6] = clamp((-rx * axSin + ry * axCos) * lateralScale, -1.0, 1.0);
    inp[7] = stepNorm;

    grnForward(s, &inp, &outp);

    // Cell type is plastic while the cell is unfrozen: re-decided every step and
    // only locked when the body matures.
    cells[gi].ty = argmaxType(&outp);

    // Canalised prior, deliberately outside the GRN. Cells divide when they are
    // young and development is early, and settle down as both clocks run out.
    let gate = tanh(
      outp[O_DIVIDE] + cfg.divideBias
        - cfg.divideAgeWeight * ageNorm
        - cfg.divideStepWeight * stepNorm,
    );
    if (gate <= 0.0) { continue; }
    if (creatures[s].cellCount >= MAX_CELLS) { continue; }

    let angle = cells[gi].dir + atan2(outp[O_DIR_Y], outp[O_DIR_X]);
    if (tryDivide(s, gi, angle, &outp)) {
      cells[gi].fails = 0u;
    } else {
      cells[gi].fails = cells[gi].fails + 1u;
      if (cells[gi].fails >= cfg.freezeAfterFailures) { cells[gi].frozen = 1u; }
    }
  }

  for (var i = 0u; i < n; i = i + 1u) { cells[cb + i].age = cells[cb + i].age + 1.0; }
  creatures[s].growStep = step + 1;

  // Dividing is over, but the body is not finished: it goes limp for a moment
  // and lets its springs push it into shape before that shape becomes its
  // resting form. See finishGrowth.
  let done = allFrozen
    || creatures[s].growStep > maxSteps
    || creatures[s].cellCount >= MAX_CELLS;
  if (done) { creatures[s].settleLeft = cfg.settleTicks; }
}

/// Advance one creature's development by one tick.
///
/// settleLeft carries three states and this is the only place that reads all
/// of them: -1 while cells are still dividing, a positive countdown of limp
/// relaxation ticks once they have stopped, and 0 once the shape is frozen.
///
/// # Why growth steps run on a global phase
///
/// The CPU gives each creature its own growTimer, so growth steps land on
/// whatever tick its birth happened to offset them to. Here they all land on
/// multiples of ticksPerGrowthStep instead, and the reason is that a dispatch
/// costs whatever its slowest thread costs. One growth step is a few tens of
/// thousands of dependent memory operations in a single thread; with staggered
/// timers roughly one grower fires on every tick, so every tick paid the full
/// price of a growth step. Batched, seven ticks in eight are a load and a
/// compare. Measured at 600 creatures with 17 of them growing: 164us per tick
/// became 26us, and it is the largest single win in the port.
///
/// The bodies this builds are the same bodies. Between any two consecutive
/// growth steps there are still exactly ticksPerGrowthStep ticks of physics; the
/// only interval that changes is the one from seeding to the first step, and a
/// newly seeded creature is a single cell with no springs, so no amount of
/// physics changes its shape -- and every GRN input is measured relative to the
/// seed, so its absolute position does not matter either. What shifts is when a
/// body finishes, by up to seven ticks.
fn growTick(s: u32) {
  if (creatures[s].stage == STAGE_MATURE) { return; }

  if (creatures[s].settleLeft >= 0) {
    creatures[s].settleLeft = creatures[s].settleLeft - 1;
    if (creatures[s].settleLeft <= 0) {
      creatures[s].settleLeft = 0;
      finishGrowth(s);
    }
    return;
  }

  if (simTick() % cfg.ticksPerGrowthStep != 0u) { return; }
  growthStep(s);
}

/// Contact resolved a dispatch ago and parked each body's displacement; this is
/// where the body actually moves.
///
/// It is its own dispatch rather than the first two lines of developTick, and
/// the reason is occupancy rather than order. A growth step is a large, branchy,
/// register-hungry piece of code, and a kernel's register footprint is set by
/// its worst path and charged to every invocation in it -- so fusing this loop
/// with growth cost it most of the resident warps it could otherwise have had.
/// Measured at 600 creatures: fused, the pair cost 203us per tick; split, 18us
/// and 74us, for the price of one more dispatch. Almost every creature is mature
/// and does no growth at all, which is exactly why paying growth's register bill
/// on all of them hurt.
@compute @workgroup_size(FLAT)
fn pushTick(@builtin(global_invocation_id) gid: vec3<u32>) {
  let s = gid.x;
  if (s >= cfg.maxCreatures) { return; }
  if (creatures[s].alive == 0u) { return; }
  applyContactPush(s);
}

@compute @workgroup_size(FLAT)
fn developTick(@builtin(global_invocation_id) gid: vec3<u32>) {
  let s = gid.x;
  if (s >= cfg.maxCreatures) { return; }
  if (creatures[s].alive == 0u) { return; }
  growTick(s);
}
`;

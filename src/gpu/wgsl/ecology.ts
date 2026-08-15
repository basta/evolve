/**
 * Everything a creature does between two physics passes: the spatial indexes,
 * contact, sensing, eating and metabolism.
 *
 * Four kernels, all of them flat -- one invocation per item, no workgroup
 * memory, no barriers. That is the opposite of `physics.ts`, and deliberately:
 * these passes touch scattered global state (the food hash, other creatures'
 * centroids, the free lists) rather than one body's private block, so there is
 * nothing to keep resident and nothing to synchronise inside a workgroup. What
 * they do need is *ordering between* passes, which is what separate dispatches
 * buy -- WebGPU orders dispatches within a compute pass and inserts the memory
 * barriers implied.
 *
 * Three departures from `src/sim`, each forced and each worth naming:
 *
 * 1. **The indexes are fixed-capacity buckets, not counting sorts.** A counting
 *    sort needs a prefix sum; see the note on `BUCKET_CAP` in `layout.ts`.
 *
 * 2. **Contact gathers instead of scattering.** The CPU visits each overlapping
 *    pair once and writes a displacement into *both* bodies. Doing that here
 *    would need atomic floats. So every body instead sums its own share from all
 *    its neighbours -- each pair is examined twice and each examination writes
 *    only to the creature doing it. The arithmetic is identical (the CPU's
 *    `shareT` for `t` is exactly what `t` computes for itself), so this is a
 *    change of who does the addition, not of what is added.
 *
 * 3. **Eating claims a particle atomically.** Two mouths can reach the same
 *    crumb in the same dispatch; `claimFood` makes exactly one of them the
 *    eater. The loser goes hungry for a tick rather than looking again, which is
 *    the one behavioural difference and it is bounded by how often two creatures
 *    are within `eatRadius` of one crumb at the same instant.
 */

export const ECOLOGY_WGSL = `
// ---------------------------------------------------------------------------
// Prologue: clear the per-tick indexes and advance the clock.
//
// One invocation per bucket, over whichever index has more of them. It is the
// first dispatch of a tick and the only one allowed to touch the clock, exactly
// as CpuEngine.step is on the CPU: everything downstream reads the incremented
// value, so there must be precisely one writer and it must run before all of
// them.
// ---------------------------------------------------------------------------
@compute @workgroup_size(FLAT)
fn prologue(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x;
  if (i < cfg.foodBuckets) { atomicStore(&atomics[cfg.atomFoodBucket + i], 0u); }
  if (i < cfg.contactBuckets) { atomicStore(&atomics[cfg.atomContactBucket + i], 0u); }
  if (i == 0u) {
    atomicAdd(&atomics[GL_TICK], 1u);
    atomicStore(&atomics[GL_MAX_RADIUS], 0u);
    // The census cannot be read in the dispatch that writes it, so last tick's
    // running count becomes this tick's published population. It is always one
    // tick old; nothing in the simulation depends on the difference.
    atomicStore(&atomics[GL_POPULATION], atomicExchange(&atomics[GL_POP_SCRATCH], 0u));
  }
}

// ---------------------------------------------------------------------------
// Spatial indexes: one invocation per food particle, then one per creature slot.
//
// Both indexes in one dispatch because they are the same shape of work and a
// dispatch has a fixed cost; the food range comes first and the creature range
// follows it, so a thread's identity decides which index it is filling.
// ---------------------------------------------------------------------------
@compute @workgroup_size(FLAT)
fn buildGrids(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x;

  if (i < cfg.foodCap) {
    if (!foodAlive(i)) { return; }
    let b = foodBucketOf(food[i].x, food[i].y);
    let at = atomicAdd(&atomics[cfg.atomFoodBucket + b], 1u);
    if (at < BUCKET_CAP) { items[b * BUCKET_CAP + at] = i; }
    else { atomicAdd(&atomics[GL_OVERFLOW], 1u); }
    return;
  }

  let s = i - cfg.foodCap;
  if (s >= cfg.maxCreatures) { return; }
  if (creatures[s].alive == 0u || creatures[s].stage != STAGE_MATURE) { return; }
  // The widest body decides how far the contact scan has to reach. The CPU takes
  // this maximum while it builds the grid; so do we, one atomic per body.
  atomicMax(&atomics[GL_MAX_RADIUS], bitcast<u32>(creatures[s].radius));
  if (!contactTick()) { return; }
  let b = contactBucketOf(creatures[s].cx, creatures[s].cy);
  let at = atomicAdd(&atomics[cfg.atomContactBucket + b], 1u);
  if (at < CONTACT_CAP) { items[cfg.itemContact + b * CONTACT_CAP + at] = s; }
  else { atomicAdd(&atomics[GL_OVERFLOW], 1u); }
}

// ---------------------------------------------------------------------------
// Contact: accumulate, do not apply.
//
// The displacement is parked in pushX/pushY and applied at the top of the next
// per-creature dispatch. It has to be: this pass reads every neighbour's
// centroid, so a body that moved itself here would be read at its new position
// by a neighbour that had not yet run, and the pass would stop being Jacobi.
// ---------------------------------------------------------------------------
@compute @workgroup_size(FLAT)
fn contact(@builtin(global_invocation_id) gid: vec3<u32>) {
  let s = gid.x;
  if (s >= cfg.maxCreatures) { return; }

  // Written unconditionally, so a tick on which contact does not run leaves a
  // zero here rather than the displacement from four ticks ago.
  creatures[s].pushX = 0.0;
  creatures[s].pushY = 0.0;

  if (creatures[s].alive == 0u || creatures[s].stage != STAGE_MATURE) { return; }
  if (!contactTick()) { return; }
  let maxR = bitcast<f32>(atomicLoad(&atomics[GL_MAX_RADIUS]));
  if (maxR <= 0.0) { return; }

  let bs = cfg.contactBucket;
  let sx = creatures[s].cx;
  let sy = creatures[s].cy;
  let sr = creatures[s].radius;
  let sm = f32(creatures[s].cellCount);

  // As wide as the biggest body needs, capped at the grid's own extent so a
  // small world cannot visit the same bucket twice and count a pair twice.
  let ring = max(1, i32(ceil((2.0 * maxR + cfg.contactPad) / bs)));
  let spanX = min(2 * ring + 1, i32(cfg.contactCols));
  let spanY = min(2 * ring + 1, i32(cfg.contactRows));
  let bx0 = i32(floor(sx / bs)) - ring;
  let by0 = i32(floor(sy / bs)) - ring;

  var acc = vec2<f32>(0.0, 0.0);
  for (var oy = 0; oy < spanY; oy = oy + 1) {
    let by = wrapIndex(by0 + oy, cfg.contactRows);
    for (var ox = 0; ox < spanX; ox = ox + 1) {
      let bx = wrapIndex(bx0 + ox, cfg.contactCols);
      let b = by * cfg.contactCols + bx;
      let n = bucketFill(cfg.atomContactBucket + b, CONTACT_CAP);
      for (var p = 0u; p < n; p = p + 1u) {
        let t = items[cfg.itemContact + b * CONTACT_CAP + p];
        if (t == s) { continue; }

        let dx = wrapDelta(creatures[t].cx - sx, cfg.width);
        let dy = wrapDelta(creatures[t].cy - sy, cfg.height);
        let reach = sr + creatures[t].radius + cfg.contactPad;
        let d2 = dx * dx + dy * dy;
        if (d2 >= reach * reach) { continue; }

        // Two bodies at the same point have no direction to separate along.
        // Slot order breaks the tie so the two halves of the pair still push
        // *apart*; picking +x for both would make them travel together.
        var nx = select(-1.0, 1.0, t > s);
        var ny = 0.0;
        var d = 0.0;
        if (d2 > 1e-8) {
          d = sqrt(d2);
          nx = dx / d;
          ny = dy / d;
        }

        // Split by cell count: a small creature bounces off a large one rather
        // than shoving it aside. This is the CPU's shareS seen from s -- and
        // when t runs this loop it computes the CPU's shareT for itself.
        let tm = f32(creatures[t].cellCount);
        let total = sm + tm;
        var share = 0.5;
        if (total > 0.0) { share = tm / total; }
        acc = acc - vec2<f32>(nx, ny) * ((reach - d) * cfg.contactStrength * share);
      }
    }
  }
  creatures[s].pushX = acc.x;
  creatures[s].pushY = acc.y;
}

/// Translate a body by what contact accumulated, clamped. Position and previous
/// position move together, so a separated body keeps the velocity it had.
///
/// Called from the top of the development kernel rather than getting a dispatch
/// of its own: it is the first per-creature pass after contact, which is the
/// only ordering this needs, and an extra dispatch for twenty adds is not worth
/// its own launch.
fn applyContactPush(s: u32) {
  var dx = creatures[s].pushX;
  var dy = creatures[s].pushY;
  if (dx == 0.0 && dy == 0.0) { return; }
  let m2 = dx * dx + dy * dy;
  let lim = cfg.contactMaxPush;
  if (m2 > lim * lim) {
    let k = lim / sqrt(m2);
    dx = dx * k;
    dy = dy * k;
  }
  let cb = s * MAX_CELLS;
  let n = creatures[s].cellCount;
  for (var i = 0u; i < n; i = i + 1u) {
    let gi = cb + i;
    cells[gi].x = cells[gi].x + dx;
    cells[gi].y = cells[gi].y + dy;
    cells[gi].px = cells[gi].px + dx;
    cells[gi].py = cells[gi].py + dy;
  }
  creatures[s].cx = creatures[s].cx + dx;
  creatures[s].cy = creatures[s].cy + dy;
}

// ---------------------------------------------------------------------------
// Food queries.
// ---------------------------------------------------------------------------

/// Nearest particle to a point within maxDist, or -1.
///
/// Rings outward from the centre bucket and stops as soon as the next ring
/// cannot hold anything closer than the best hit so far. On the CPU this was the
/// single hottest thing in the tick, and the reason is the same here: sight
/// range grows with sensor count, so a well-sensored creature would otherwise
/// scan hundreds of buckets to find a crumb ten pixels away.
fn nearestFood(x: f32, y: f32, maxDist: f32) -> i32 {
  let bs = cfg.foodBucket;
  let cx = i32(floor(x / bs));
  let cy = i32(floor(y / bs));
  let maxRing = min(i32(ceil(maxDist / bs)), i32(max(cfg.foodCols, cfg.foodRows) >> 1u));

  var best: i32 = -1;
  var best2 = maxDist * maxDist;

  for (var ring = 0; ring <= maxRing; ring = ring + 1) {
    if (best >= 0) {
      let floorDist = f32(ring - 1) * bs;
      if (floorDist > 0.0 && floorDist * floorDist > best2) { break; }
    }
    if (ring == 0) {
      scanFoodBucket(cx, cy, x, y, &best, &best2);
      continue;
    }
    // Perimeter only. Walking the full (2r+1)^2 square and skipping the interior
    // is equivalent and quadratic in the ring index.
    for (var dx = -ring; dx <= ring; dx = dx + 1) {
      scanFoodBucket(cx + dx, cy - ring, x, y, &best, &best2);
      scanFoodBucket(cx + dx, cy + ring, x, y, &best, &best2);
    }
    for (var dy = -ring + 1; dy <= ring - 1; dy = dy + 1) {
      scanFoodBucket(cx - ring, cy + dy, x, y, &best, &best2);
      scanFoodBucket(cx + ring, cy + dy, x, y, &best, &best2);
    }
  }
  return best;
}

fn scanFoodBucket(
  bxRaw: i32,
  byRaw: i32,
  x: f32,
  y: f32,
  best: ptr<function, i32>,
  best2: ptr<function, f32>,
) {
  let b = wrapIndex(byRaw, cfg.foodRows) * cfg.foodCols + wrapIndex(bxRaw, cfg.foodCols);
  let n = bucketFill(cfg.atomFoodBucket + b, BUCKET_CAP);
  for (var p = 0u; p < n; p = p + 1u) {
    let i = items[b * BUCKET_CAP + p];
    let dx = wrapDelta(food[i].x - x, cfg.width);
    let dy = wrapDelta(food[i].y - y, cfg.height);
    let d2 = dx * dx + dy * dy;
    if (d2 < *best2) {
      *best2 = d2;
      *best = i32(i);
    }
  }
}

/// One particle this creature can actually eat, or -1.
///
/// The CPU asks the grid once for the whole body -- one scan of the ring around
/// the centroid, every candidate then tested against every cell -- because there
/// a spatial query has fixed overhead worth amortising. Here the trade runs the
/// other way, and measurably: eatRadius is 9px against a 40px bucket, so a
/// single mouth's ring is one bucket most of the time and four at worst, while
/// the body-wide ring is nine buckets whose every candidate is then re-tested
/// against all 22 cell slots -- re-reading each cell's type and position from
/// global memory once per particle. Asking per mouth instead does about a
/// quarter of the distance tests and touches each cell once. Measured at 600
/// creatures with an isolated probe kernel: 129us became 58us, and the whole
/// creatureTick dispatch went from 140us to 66us.
///
/// The predicate is unchanged -- some mouth within eatRadius of some particle.
/// Which particle is returned when several qualify differs (mouth-major rather
/// than bucket-major order), and that is inside the tolerance this engine
/// already carries.
fn findEdibleFood(s: u32) -> i32 {
  let bs = cfg.foodBucket;
  let eatR = cfg.eatRadius;
  let eatR2 = eatR * eatR;
  let cb = s * MAX_CELLS;
  let n = creatures[s].cellCount;

  for (var i = 0u; i < n; i = i + 1u) {
    let gi = cb + i;
    if (cells[gi].ty != CT_MOUTH) { continue; }
    let mx = wrapCoord(cells[gi].x, cfg.width);
    let my = wrapCoord(cells[gi].y, cfg.height);
    let b0x = i32(floor((mx - eatR) / bs));
    let b1x = i32(floor((mx + eatR) / bs));
    let b0y = i32(floor((my - eatR) / bs));
    let b1y = i32(floor((my + eatR) / bs));

    for (var by = b0y; by <= b1y; by = by + 1) {
      let wy = wrapIndex(by, cfg.foodRows);
      for (var bx = b0x; bx <= b1x; bx = bx + 1) {
        let b = wy * cfg.foodCols + wrapIndex(bx, cfg.foodCols);
        let cnt = bucketFill(cfg.atomFoodBucket + b, BUCKET_CAP);
        for (var p = 0u; p < cnt; p = p + 1u) {
          let fi = items[b * BUCKET_CAP + p];
          let dx = wrapDelta(food[fi].x - mx, cfg.width);
          let dy = wrapDelta(food[fi].y - my, cfg.height);
          if (dx * dx + dy * dy <= eatR2) { return i32(fi); }
        }
      }
    }
  }
  return -1;
}

// ---------------------------------------------------------------------------
// Sensing and steering. Still the v0 hack it is on the CPU: a global rule finds
// the nearest food and biases muscle curvature through the evolved steer gene.
// Only the gain is evolved, including its sign.
// ---------------------------------------------------------------------------
fn senseOne(s: u32) {
  let interval = max(cfg.senseInterval, 1u);
  // Staggered by id so the query load is spread evenly instead of spiking every
  // interval ticks.
  if (u32(creatures[s].id) % interval != simTick() % interval) { return; }

  let nSensors = creatures[s].nSensor;
  if (nSensors == 0u) {
    creatures[s].turn = 0.0;
    creatures[s].hasTarget = 0u;
    return;
  }

  // Sensors look from their own centroid, not the body's: a creature with all
  // its sensors on one stalk sees from the stalk.
  let cb = s * MAX_CELLS;
  let n = creatures[s].cellCount;
  var sum = vec2<f32>(0.0, 0.0);
  for (var i = 0u; i < n; i = i + 1u) {
    if (cells[cb + i].ty == CT_SENSOR) {
      sum = sum + vec2<f32>(cells[cb + i].x, cells[cb + i].y);
    }
  }
  let e = sum / f32(nSensors);

  let range = cfg.senseRangeBase + cfg.senseRangePerSensor * f32(nSensors);
  let f = nearestFood(e.x, e.y, range);
  if (f < 0) {
    creatures[s].turn = 0.0;
    creatures[s].hasTarget = 0u;
    return;
  }

  let tx = food[u32(f)].x;
  let ty = food[u32(f)].y;
  creatures[s].targetX = tx;
  creatures[s].targetY = ty;
  creatures[s].hasTarget = 1u;

  // Forward is seed-cell-to-centroid: the body points where its head is.
  let seed = u32(creatures[s].seedCell);
  var fwd = vec2<f32>(cells[seed].x - creatures[s].cx, cells[seed].y - creatures[s].cy);
  let fm = length(fwd);
  if (fm < 1e-4) {
    creatures[s].turn = 0.0;
    return;
  }
  fwd = fwd / fm;

  var dir = vec2<f32>(wrapDelta(tx - e.x, cfg.width), wrapDelta(ty - e.y, cfg.height));
  let dm = length(dir);
  if (dm < 1e-4) {
    creatures[s].turn = 0.0;
    return;
  }
  dir = dir / dm;

  let cross = fwd.x * dir.y - fwd.y * dir.x;
  creatures[s].turn = clamp(cross * genome[scalarBase(s) + G_STEER], -1.0, 1.0);
}

/// Speed and approach, exponentially smoothed. Both are *measurements of* the
/// population and nothing in the simulation reads them -- see stats.ts.
fn updateMotion(s: u32) {
  let px = creatures[s].pcx;
  let py = creatures[s].pcy;
  let mx = wrapDelta(creatures[s].cx - px, cfg.width);
  let my = wrapDelta(creatures[s].cy - py, cfg.height);
  creatures[s].speed = creatures[s].speed + (sqrt(mx * mx + my * my) - creatures[s].speed) * 0.01;

  if (creatures[s].hasTarget == 0u) { return; }
  let tx = creatures[s].targetX;
  let ty = creatures[s].targetY;
  let before = length(vec2<f32>(wrapDelta(tx - px, cfg.width), wrapDelta(ty - py, cfg.height)));
  let after = length(vec2<f32>(
    wrapDelta(tx - creatures[s].cx, cfg.width),
    wrapDelta(ty - creatures[s].cy, cfg.height),
  ));
  creatures[s].approach = creatures[s].approach + ((before - after) - creatures[s].approach) * 0.01;
}

/// Metabolic cost per tick. Organ terms are surcharges on top of the flat
/// per-cell cost, not replacements for it.
fn metabolism(s: u32) -> f32 {
  return cfg.metBase
    + cfg.metPerCell * f32(creatures[s].cellCount)
    + cfg.metPerMuscle * f32(creatures[s].nMuscle)
    + cfg.metPerMouth * f32(creatures[s].nMouth)
    + cfg.metPerSensor * f32(creatures[s].nSensor);
}

fn eatOne(s: u32) {
  // Mouths decide *where* food can be caught; the gut decides how fast it can be
  // processed. One meal per digestion period, however many mouths.
  if (creatures[s].nMouth == 0u) { return; }
  if (creatures[s].energy >= genome[scalarBase(s) + G_REP] * cfg.satiationMultiple) { return; }
  if (i32(simTick()) < creatures[s].nextEat) { return; }

  let f = findEdibleFood(s);
  if (f < 0) { return; }
  // Another mouth may have taken it since the index was built, or in this very
  // dispatch. Exactly one caller wins the exchange.
  if (!claimFood(u32(f))) { return; }

  pushList(listFoodFreeBase(), GL_FOOD_FREE_TOP, f);
  atomicSub(&atomics[GL_FOOD_COUNT], 1u);
  creatures[s].energy = creatures[s].energy + cfg.foodEnergy;
  creatures[s].eaten = creatures[s].eaten + 1;
  creatures[s].nextEat = i32(simTick()) + cfg.digestTicks;
}

// ---------------------------------------------------------------------------
// The creature pass: sense, eat, burn.
//
// Death is only *marked* here. Freeing a slot pushes it onto the free list and
// reproduction pops from the same list, and a stack cannot be pushed and popped
// in one dispatch without a lock -- so the decision is carried in pendingDeath
// and acted on two dispatches later.
// ---------------------------------------------------------------------------
@compute @workgroup_size(FLAT)
fn creatureTick(@builtin(global_invocation_id) gid: vec3<u32>) {
  let s = gid.x;
  if (s >= cfg.maxCreatures) { return; }
  if (creatures[s].alive == 0u) { return; }

  senseOne(s);
  if (creatures[s].stage == STAGE_MATURE) {
    eatOne(s);
    updateMotion(s);
  }
  creatures[s].energy = creatures[s].energy - metabolism(s);
  if (creatures[s].energy <= 0.0) { creatures[s].pendingDeath = 1u; }
}
`;

/**
 * The physics tick, as one dispatch.
 *
 * `CpuEngine.step` is seven passes over the pools -- integrate, muscles,
 * solverPasses x (spring, gather), drag, wrap. The obvious port is seven
 * dispatches, and it is the wrong one: every pass would write the whole cell
 * pool to VRAM and read it back, so a body 22 cells long would cross the memory
 * bus fourteen times to do about two hundred floating-point operations.
 *
 * Instead one workgroup takes one creature. A creature's cells and springs are a
 * private, contiguous block by construction (`slot * MAX_CELLS`, `slot *
 * SPRING_STRIDE`), so the whole body -- positions, adjacency, per-slot
 * correction and axis scratch -- fits in ~5.7KB of workgroup memory. It is
 * loaded once, all seven passes run against shared memory with a
 * `workgroupBarrier()` between them, and it is written back once. Global traffic
 * per tick is one read and one write of each body, not fourteen.
 *
 * That is only possible because the CPU solver is already Jacobi and already
 * gathers: springs deposit into per-endpoint slots and cells sum their own,
 * so there is no scatter and not one atomic in the whole kernel.
 *
 * Two rules this file obeys, both of them WGSL's:
 *
 * 1. **Never branch around a barrier.** Uniformity analysis treats a storage
 *    read as non-uniform, so `if (creature is dead) { return; }` before a barrier
 *    does not compile. Dead slots instead get `nc = 0`, every loop runs zero
 *    times, and the barriers still execute for every invocation. The only
 *    loop with a barrier inside it is the solver's, whose trip count comes from
 *    the uniform buffer.
 * 2. **Workgroup memory is uninitialised.** Anything read must have been written
 *    by this dispatch. `wcorr` and `waxis` are fully rewritten every pass for
 *    exactly the `deg` slots the gather reads back.
 */

import { MAX_CELLS, MAX_NEIGHBORS, SPRING_STRIDE } from '../../config.ts';
import { WG } from '../layout.ts';

const SLOTS = MAX_CELLS * MAX_NEIGHBORS;

export const PHYSICS_WGSL = `
// ---- workgroup residency: one creature's body ----------------------------
var<workgroup> wx: array<f32, ${MAX_CELLS}>;
var<workgroup> wy: array<f32, ${MAX_CELLS}>;
var<workgroup> wpx: array<f32, ${MAX_CELLS}>;
var<workgroup> wpy: array<f32, ${MAX_CELLS}>;
var<workgroup> wdeg: array<u32, ${MAX_CELLS}>;
/// Per adjacency slot, not per spring: the gather is then a contiguous sweep and
/// the "which end am I?" sign is baked in at deposit time. Same reason as the CPU.
var<workgroup> wcorr: array<vec2<f32>, ${SLOTS}>;
var<workgroup> waxis: array<vec2<f32>, ${SLOTS}>;
/// Is the spring in this slot on the body outline? Copied in per slot so the drag
/// pass never has to chase a spring index back out to global memory.
var<workgroup> wsurf: array<u32, ${SLOTS}>;
var<workgroup> wsa: array<u32, ${SPRING_STRIDE}>;
var<workgroup> wsb: array<u32, ${SPRING_STRIDE}>;
var<workgroup> wslotA: array<u32, ${SPRING_STRIDE}>;
var<workgroup> wslotB: array<u32, ${SPRING_STRIDE}>;
var<workgroup> wrest: array<f32, ${SPRING_STRIDE}>;
var<workgroup> whdr: vec2<u32>;
var<workgroup> wphase: f32;
var<workgroup> wshift: vec2<f32>;
var<workgroup> wcen: vec2<f32>;

/// A dispatch grid is capped at 65535 workgroups per dimension, so a world with
/// more creature slots than that wraps into y. Below the cap y is 1 and this is
/// just wid.x.
const DISPATCH_W: u32 = 65535u;

@compute @workgroup_size(${WG})
fn physicsTick(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_index) t: u32,
) {
  let s = wid.x + wid.y * DISPATCH_W;
  let cb = s * MAX_CELLS;
  let sb = s * SPRING_STRIDE;

  let live = s < cfg.maxCreatures && creatures[s].alive != 0u;

  if (t == 0u) {
    var nc = 0u;
    var ns = 0u;
    if (live) {
      nc = creatures[s].cellCount;
      ns = creatures[s].springCount;
      // The approach statistic is the distance a body closed on its target over
      // one tick, so it needs where the body was before physics moved it. The
      // CPU snapshots this in Sim.tick just above engine.step; here it is the
      // first thing the first dispatch that touches a creature does.
      creatures[s].pcx = creatures[s].cx;
      creatures[s].pcy = creatures[s].cy;
    }
    whdr = vec2<u32>(nc, ns);
    // Advance the muscle phase before anything reads it, mirroring the CPU's
    // tick++ at the top of step(). Kept as a fraction of a cycle; see
    // CREATURE_F.musclePhase in src/gpu/layout.ts for why it is not freq * tick.
    var p = 0.0;
    if (s < cfg.maxCreatures) {
      p = fract(creatures[s].musclePhase + genome[scalarBase(s) + G_FREQ] * (1.0 / TAU));
      creatures[s].musclePhase = p;
    }
    wphase = p;
  }
  workgroupBarrier();

  let nc = whdr.x;
  let ns = whdr.y;
  let wt = wphase * TAU;
  let isMature = live && creatures[s].stage == STAGE_MATURE;
  let gb = scalarBase(s);
  let amp = genome[gb + G_AMP];
  let phaseGene = genome[gb + G_PHASE];
  let turn = creatures[s].turn;

  // ---- load + Verlet integrate -------------------------------------------
  // x' = x + (x - px) * damping. No gravity; this is water seen from above.
  for (var i = t; i < nc; i = i + WG) {
    let gi = cb + i;
    let x = cells[gi].x;
    let y = cells[gi].y;
    let vx = (x - cells[gi].px) * cfg.damping;
    let vy = (y - cells[gi].py) * cfg.damping;
    wpx[i] = x;
    wpy[i] = y;
    wx[i] = x + vx;
    wy[i] = y + vy;
    let d = cells[gi].deg;
    wdeg[i] = d;
    let nb = i * MAX_NEIGHBORS;
    for (var k = 0u; k < d; k = k + 1u) {
      wsurf[nb + k] = springs[cells[gi].nbr[k]].surface;
    }
  }

  // ---- load springs + this tick's muscle rest lengths ---------------------
  // rest = rest0 * (1 + amp*sin(phase + distSeed*phaseGene) - steerCurve*bias).
  // The traveling wave comes from distSeed, the graph distance from the seed
  // cell: flanks at different graph distances oscillate out of phase and the
  // body bends, which is what the anisotropic drag turns into thrust.
  for (var k = t; k < ns; k = k + WG) {
    let gk = sb + k;
    var sp: Spring = springs[gk];
    wsa[k] = sp.a - cb;
    wsb[k] = sp.b - cb;
    wslotA[k] = sp.slotA;
    wslotB[k] = sp.slotB;
    var rest = sp.rest0;
    if (isMature && sp.muscle != 0u) {
      let bias = clamp(turn * f32(sp.side), -cfg.turnClamp, cfg.turnClamp);
      let wave = sin(wt + sp.distSeed * phaseGene);
      rest = sp.rest0 * (1.0 + amp * wave - cfg.steerCurve * bias);
    }
    wrest[k] = rest;
  }
  workgroupBarrier();

  // ---- Jacobi solver ------------------------------------------------------
  for (var p = 0u; p < cfg.solverPasses; p = p + 1u) {
    // Springs deposit; nobody scatters into a cell.
    for (var k = t; k < ns; k = k + WG) {
      let ia = wsa[k];
      let ib = wsb[k];
      var dx = wx[ib] - wx[ia];
      var dy = wy[ib] - wy[ia];
      var len2 = dx * dx + dy * dy;
      if (len2 < 1e-12) {
        // Degenerate overlap: nudge along a fixed axis rather than dividing by ~0.
        dx = 1e-3;
        dy = 0.0;
        len2 = 1e-6;
      }
      let len = sqrt(len2);
      let inv = 1.0 / len;
      let nx = dx * inv;
      let ny = dy * inv;
      let err = (len - wrest[k]) * 0.5;
      let e = vec2<f32>(err * nx, err * ny);
      let ax = vec2<f32>(nx, ny);
      let sa = ia * MAX_NEIGHBORS + wslotA[k];
      let sbb = ib * MAX_NEIGHBORS + wslotB[k];
      wcorr[sa] = e;
      wcorr[sbb] = -e;
      waxis[sa] = ax;
      waxis[sbb] = ax;
    }
    workgroupBarrier();

    // Cells gather. Mass splitting by degree: a cell shared by many springs must
    // not over-apply.
    for (var i = t; i < nc; i = i + WG) {
      let d = wdeg[i];
      if (d != 0u) {
        var acc = vec2<f32>(0.0, 0.0);
        let nb = i * MAX_NEIGHBORS;
        for (var k = 0u; k < d; k = k + 1u) {
          acc = acc + wcorr[nb + k];
        }
        let scale = cfg.stiffness / f32(d);
        wx[i] = wx[i] + acc.x * scale;
        wy[i] = wy[i] + acc.y * scale;
      }
    }
    workgroupBarrier();
  }

  // ---- anisotropic drag ---------------------------------------------------
  // Only the velocity component PERPENDICULAR to each surface spring is removed.
  // Buried springs never touch water. That asymmetry is the entire reason a
  // traveling bending wave produces thrust instead of just stirring water.
  for (var i = t; i < nc; i = i + WG) {
    let d = wdeg[i];
    if (d != 0u) {
      let v = vec2<f32>(wx[i] - wpx[i], wy[i] - wpy[i]);
      var dv = vec2<f32>(0.0, 0.0);
      var nSurf = 0.0;
      let nb = i * MAX_NEIGHBORS;
      for (var k = 0u; k < d; k = k + 1u) {
        if (wsurf[nb + k] != 0u) {
          nSurf = nSurf + 1.0;
          let ax = waxis[nb + k];
          dv = dv - cfg.perpDrag * (v - dot(v, ax) * ax);
        }
      }
      if (cfg.anisotropic == 0u) {
        // Control condition: identical total damping, no directional preference.
        dv = -cfg.perpDrag * nSurf * v;
      }
      let m2 = dot(dv, dv);
      let lim2 = cfg.maxDragFraction * cfg.maxDragFraction * dot(v, v);
      if (m2 > lim2 && m2 > 0.0) {
        dv = dv * sqrt(lim2 / m2);
      }
      wpx[i] = wx[i] - (v.x + dv.x);
      wpy[i] = wy[i] - (v.y + dv.y);
    }
  }
  workgroupBarrier();

  // ---- centroid and toroidal wrap ----------------------------------------
  // Whole bodies wrap, never individual cells: that is what lets every
  // intra-body computation above ignore the seam entirely. 22 adds on one
  // thread beats a tree reduction with its own barriers.
  if (t == 0u) {
    var sum = vec2<f32>(0.0, 0.0);
    for (var i = 0u; i < nc; i = i + 1u) {
      sum = sum + vec2<f32>(wx[i], wy[i]);
    }
    var c = vec2<f32>(0.0, 0.0);
    var sh = vec2<f32>(0.0, 0.0);
    if (nc > 0u) {
      c = sum / f32(nc);
      if (c.x < 0.0) { sh.x = cfg.width * ceil(-c.x / cfg.width); }
      else if (c.x >= cfg.width) { sh.x = -cfg.width * floor(c.x / cfg.width); }
      if (c.y < 0.0) { sh.y = cfg.height * ceil(-c.y / cfg.height); }
      else if (c.y >= cfg.height) { sh.y = -cfg.height * floor(c.y / cfg.height); }
      c = c + sh;
    }
    wshift = sh;
    wcen = c;
  }
  workgroupBarrier();

  // ---- write back ---------------------------------------------------------
  let sh = wshift;
  for (var i = t; i < nc; i = i + WG) {
    let gi = cb + i;
    cells[gi].x = wx[i] + sh.x;
    cells[gi].y = wy[i] + sh.y;
    cells[gi].px = wpx[i] + sh.x;
    cells[gi].py = wpy[i] + sh.y;
  }
  if (t == 0u && nc > 0u) {
    creatures[s].cx = wcen.x;
    creatures[s].cy = wcen.y;
  }
}
`;

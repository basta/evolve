/**
 * The GPU solver has to be the same solver.
 *
 * `tests/swim.test.ts` guards the one mechanism this whole simulation stands on:
 * anisotropic drag over *surface* springs only, which is what turns a muscle
 * oscillation into locomotion. Summed over every spring of a triangulated body
 * it degenerates into isotropic damping and propels nothing -- 227px travelled
 * against 0.2px, measured. The port carries that mechanism across a rewrite into
 * WGSL, a Jacobi gather over a fixed-degree adjacency table, and a different
 * `sin`. So it gets the same test.
 *
 * Which is possible here in a way it is not for the rest of the engine, because
 * the hand-built swimmer is not chaotic: one body, a clean gait, no neighbours,
 * no food. The two engines agree on where it ends up to four significant
 * figures over 900 ticks. Anywhere the sim *is* chaotic -- a crowded world --
 * only a short horizon is meaningful, so that is what the second test uses; over
 * a long one the engines separate for reasons that have nothing to do with
 * whether either is right. See the note in src/gpu/sim.ts.
 *
 * Skipped, not failed, without a GPU.
 */

import { describe, expect, it } from 'vitest';
import { configWith } from '../src/config.ts';
import { GpuSim } from '../src/gpu/sim.ts';
import { getGpu } from '../src/gpu/device.ts';
import { buildLabSwimmer } from '../src/sim/lab.ts';
import { CpuEngine } from '../src/sim/physics.ts';
import { createWorld } from '../src/sim/types.ts';
import type { World } from '../src/sim/types.ts';
import { Sim } from '../src/sim/world.ts';

const gpu = await getGpu();

const SETTLE = 120;
const TICKS = 900;

interface Swim {
  net: number;
  headingDeg: number;
}

/** Where the lab swimmer ends up after `SETTLE + TICKS` ticks of physics. */
function swimWorld(anisotropic: boolean): { w: World; s: number } {
  const cfg = configWith({
    world: { width: 8000, height: 8000, maxCreatures: 4 },
    physics: { anisotropic },
  });
  const w = createWorld(cfg);
  return { w, s: buildLabSwimmer(w, 4000, 4000) };
}

function displacement(w: World, s: number, x0: number, y0: number): Swim {
  const dx = w.cr.cx[s] - x0;
  const dy = w.cr.cy[s] - y0;
  return { net: Math.hypot(dx, dy), headingDeg: (Math.atan2(dy, dx) * 180) / Math.PI };
}

function swimCpu(anisotropic: boolean): Swim {
  const { w, s } = swimWorld(anisotropic);
  const eng = new CpuEngine();
  for (let i = 0; i < SETTLE; i++) eng.step(w);
  const x0 = w.cr.cx[s];
  const y0 = w.cr.cy[s];
  for (let i = 0; i < TICKS; i++) eng.step(w);
  return displacement(w, s, x0, y0);
}

async function swimGpu(anisotropic: boolean): Promise<Swim> {
  const { w, s } = swimWorld(anisotropic);
  const sim = await GpuSim.create(w.cfg, w.food.x.length);
  if (!sim) throw new Error('no GPU');
  sim.upload(w);
  sim.runPhysics(SETTLE);
  await sim.syncPhysics(w, SETTLE);
  const x0 = w.cr.cx[s];
  const y0 = w.cr.cy[s];
  sim.runPhysics(TICKS);
  await sim.syncPhysics(w, TICKS);
  sim.destroy();
  return displacement(w, s, x0, y0);
}

describe.skipIf(!gpu)('GPU physics agrees with the CPU solver', () => {
  it('swims the hand-built swimmer to the same place', async () => {
    const cpu = swimCpu(true);
    const dev = await swimGpu(true);

    // The bar tests/swim.test.ts sets, restated: whatever else is true, both
    // engines must actually swim. A GPU port that agreed with a broken CPU
    // would pass a ratio test and nothing else.
    expect(cpu.net).toBeGreaterThan(120);
    expect(dev.net).toBeGreaterThan(120);

    // Measured 227.03 (CPU) against 227.04 (GPU) over 900 ticks. 2% is loose
    // enough for a different `sin` and f32 accumulation on other hardware, and
    // nowhere near loose enough to hide a drag model that lost the surface test.
    expect(dev.net / cpu.net).toBeGreaterThan(0.98);
    expect(dev.net / cpu.net).toBeLessThan(1.02);

    // Direction as well as distance: a body that swims the right distance
    // sideways has a broken perpendicular component.
    const dh = Math.abs(((dev.headingDeg - cpu.headingDeg + 540) % 360) - 180);
    expect(dh, 'heading difference in degrees').toBeLessThan(3);
  });

  it('goes nowhere with isotropic drag, on the device too', async () => {
    // The negative control matters more than the positive one. Anisotropic drag
    // is a per-spring decision made at maturity and stored in the spring record;
    // a port that quietly dropped the surface classification would still swim
    // here, because it would still be applying *some* anisotropy.
    const dev = await swimGpu(false);
    expect(dev.net).toBeLessThan(5);
  });

  it('tracks a crowded world cell for cell over a short horizon', async () => {
    // 48 bodies with neighbours, contact and wrapping: everything the lab scene
    // leaves out. Two ticks, because this world is chaotic -- by tick 4 the
    // engines have separated by a pixel on their worst cell and that is
    // information about Lyapunov exponents, not about the port.
    const cfg = configWith({
      world: { width: 1600, height: 1600, maxCreatures: 48, minPopulation: 48, seed: 3 },
      food: { cap: 300, ratePerSecond: 2 },
    });
    const a = new Sim(cfg);
    a.bootstrap(48);
    a.run(1500);
    const b = new Sim(cfg);
    b.bootstrap(48);
    b.run(1500);

    const sim = await GpuSim.create(cfg, b.world.food.x.length);
    if (!sim) throw new Error('no GPU');
    sim.upload(b.world);
    const eng = new CpuEngine();
    for (let i = 0; i < 2; i++) eng.step(a.world);
    sim.runPhysics(2);
    await sim.syncPhysics(b.world, 2);
    sim.destroy();

    let worst = 0;
    let cells = 0;
    for (let i = 0; i < a.world.cellCap; i++) {
      if (a.world.cell.alive[i] === 0) continue;
      cells++;
      const d = Math.hypot(
        a.world.cell.x[i] - b.world.cell.x[i],
        a.world.cell.y[i] - b.world.cell.y[i],
      );
      if (d > worst) worst = d;
    }
    expect(cells, 'the comparison should have bodies in it').toBeGreaterThan(300);
    // Measured 1.7e-4 px on the worst of ~660 cells. The floor is not f32
    // rounding but the sine LUT: the CPU reads a 4096-entry table where the
    // shader calls the hardware instruction, a ~1e-3 difference in the muscle
    // signal that the solver then integrates. See the note in wgsl/common.ts.
    expect(worst, 'worst per-cell disagreement in px').toBeLessThan(0.01);
  });
});

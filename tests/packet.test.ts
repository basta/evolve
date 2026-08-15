/**
 * Render packets.
 *
 * The claim being tested is the one the whole worker design rests on: that a
 * shadow world filled from a packet is indistinguishable, to everything on the
 * drawing side, from the world the worker actually owns. So the check is not
 * field-by-field equality of the packet -- it is that `render` issues the very
 * same sequence of canvas calls against both worlds, and that `snapshot` and
 * picking agree.
 *
 * The messaging layer around this is not covered here; a worker needs a
 * browser. This is the part where a mistake would be silent.
 */

import { describe, expect, it } from 'vitest';
import { configWith } from '../src/config.ts';
import { Sim } from '../src/sim/world.ts';
import { createWorld, scalarBase, weightBase } from '../src/sim/types.ts';
import { N_SCALARS, N_WEIGHTS } from '../src/config.ts';
import { pickCreature } from '../src/sim/query.ts';
import { snapshot } from '../src/sim/stats.ts';
import { allocPacket, applyPacket, planPacket, writePacket } from '../src/worker/packet.ts';
import { buildFoodHash } from '../src/sim/food.ts';
import { fitView, render } from '../src/render/renderer.ts';
import { SKIN_KEYS, WIRE, setSkin } from '../src/render/skins/index.ts';

function stubContext() {
  const calls: string[] = [];
  const rec =
    (name: string) =>
    (...args: unknown[]) => {
      calls.push(`${name}(${args.map((a) => (typeof a === 'number' ? a.toFixed(4) : a)).join(',')})`);
    };
  // Styles are recorded too, not just geometry: a skin's colour is where the
  // morphogens end up, so a field that failed to cross the worker boundary
  // might change nothing but a hue.
  const style = (name: string) => ({
    get: () => '',
    set: (v: unknown) => calls.push(`${name}=${String(v)}`),
  });
  const ctx = {
    calls,
    lineWidth: 0,
    lineCap: '',
    lineJoin: '',
    globalAlpha: 1,
    globalCompositeOperation: '',
    font: '',
    textAlign: '',
    fillRect: rec('fillRect'),
    beginPath: rec('beginPath'),
    closePath: rec('closePath'),
    arc: rec('arc'),
    ellipse: rec('ellipse'),
    rect: rec('rect'),
    moveTo: rec('moveTo'),
    lineTo: rec('lineTo'),
    quadraticCurveTo: rec('quadraticCurveTo'),
    fill: rec('fill'),
    stroke: rec('stroke'),
    clip: rec('clip'),
    fillText: rec('fillText'),
    drawImage: rec('drawImage'),
    save: rec('save'),
    restore: rec('restore'),
    translate: rec('translate'),
    scale: rec('scale'),
    setLineDash: rec('setLineDash'),
  };
  Object.defineProperty(ctx, 'fillStyle', style('fillStyle'));
  Object.defineProperty(ctx, 'strokeStyle', style('strokeStyle'));
  return ctx as unknown as CanvasRenderingContext2D & { calls: string[] };
}

function mirrored(ticks: number) {
  const cfg = configWith({
    world: { width: 1200, height: 800, maxCreatures: 24, minPopulation: 8, seed: 31 },
    food: { cap: 400, ratePerSecond: 14, energy: 300 },
  });
  const sim = new Sim(cfg);
  sim.bootstrap();
  sim.run(ticks);
  // `Sim.tick` builds the food hash at its *top*, so by the end of a tick the
  // live world's hash is missing whatever rained since. `applyPacket` rebuilds
  // the shadow's hash from scratch, so rebuild this one too -- otherwise the
  // comparison below is between a stale index and a fresh one, which says
  // nothing about whether the packet carried the right data.
  buildFoodHash(sim.world);

  const shadow = createWorld(cfg);
  const plan = planPacket(sim.world);
  const buf = allocPacket(plan);
  writePacket(sim.world, plan, buf, {
    ticksPerSec: 123,
    seeking: false,
    replaying: true,
    liveTick: 9999,
    historyStart: 4321,
  });
  const meta = applyPacket(shadow, plan, buf);
  return { sim, shadow, meta };
}

describe('render packets', () => {
  it('draws identically from the shadow world', () => {
    for (const ticks of [40, 1500]) {
      const { sim, shadow } = mirrored(ticks);
      const real = stubContext();
      const copy = stubContext();
      const view = fitView(sim.world, 1200, 800);
      render(real, sim.world, view, -1, 1200, 800);
      render(copy, shadow, view, -1, 1200, 800);
      expect(copy.calls.length, `at ${ticks} ticks`).toBeGreaterThan(50);
      expect(copy.calls).toEqual(real.calls);
    }
  });

  /**
   * The same claim, for the skins -- and a much sharper instrument.
   *
   * The wire renderer reads six arrays. A skin reads the morphogens, the cell
   * headings, the graph distance from the seed, the surface flags and both
   * spring lengths, and turns them into colours, angles and radii. So a field
   * missing from the packet does not crash: it draws a body whose muscles are
   * all at rest, whose plates are all aligned and whose skin has no pigment,
   * which looks entirely plausible until you compare it with the real thing.
   *
   * That is not hypothetical. Every one of those fields was missing when the
   * skins were written, and the live app quietly drew from zeros while the
   * gallery -- which owns its worlds -- looked right.
   */
  it('draws identically through every skin, so no field is silently zero', () => {
    const { sim, shadow } = mirrored(1500);
    // The near tier, where a skin reads everything it has: centred on a
    // creature so the view is not empty at this zoom.
    const s0 = sim.world.active[0];
    const scale = 6;
    const view = {
      scale,
      offsetX: 600 - sim.world.cr.cx[s0] * scale,
      offsetY: 400 - sim.world.cr.cy[s0] * scale,
    };
    try {
      for (const key of SKIN_KEYS) {
        setSkin(key);
        for (const v of [view, fitView(sim.world, 1200, 800)]) {
          const real = stubContext();
          const copy = stubContext();
          render(real, sim.world, v, -1, 1200, 800);
          render(copy, shadow, v, -1, 1200, 800);
          expect(real.calls.length, key).toBeGreaterThan(50);
          expect(copy.calls, key).toEqual(real.calls);
        }
      }
    } finally {
      setSkin(WIRE);
    }
  });

  it('reports the same measurements', () => {
    const { sim, shadow } = mirrored(1500);
    expect(snapshot(shadow)).toEqual(snapshot(sim.world));
    expect(shadow.population).toBe(sim.world.population);
    expect(shadow.tick).toBe(sim.world.tick);
    expect(shadow.food.count).toBe(sim.world.food.count);
  });

  /**
   * Genomes are the one thing in the packet that nothing on the drawing side
   * reads, so the tests above would all pass with the weights left at zero --
   * and a zeroed genome does not throw, it grows a plausible-looking wrong
   * animal. The gallery regrows its exhibits from these floats, so assert them
   * directly.
   */
  it('carries the genome, which nothing it draws would reveal', () => {
    const { sim, shadow } = mirrored(1500);
    expect(sim.world.activeCount).toBeGreaterThan(0);
    let nonZero = 0;
    for (let i = 0; i < sim.world.activeCount; i++) {
      const s = sim.world.active[i];
      const from = weightBase(s);
      for (let k = 0; k < N_WEIGHTS; k++) {
        if (sim.world.weights[from + k] !== 0) nonZero++;
      }
      expect(shadow.weights.subarray(from, from + N_WEIGHTS)).toEqual(
        sim.world.weights.subarray(from, from + N_WEIGHTS),
      );
      const sb = scalarBase(s);
      expect(shadow.scalars.subarray(sb, sb + N_SCALARS)).toEqual(
        sim.world.scalars.subarray(sb, sb + N_SCALARS),
      );
    }
    // Guard against the assertion above passing because both sides are empty.
    expect(nonZero).toBeGreaterThan(0);
  });

  it('picks the same creature, so selection needs no round trip', () => {
    const { sim, shadow } = mirrored(1500);
    for (let i = 0; i < sim.world.activeCount; i++) {
      const s = sim.world.active[i];
      const x = sim.world.cr.cx[s];
      const y = sim.world.cr.cy[s];
      expect(pickCreature(shadow, x, y, 60)).toBe(pickCreature(sim.world, x, y, 60));
    }
  });

  it('rebuilds the food hash, so culled drawing sees every particle', () => {
    const { sim, shadow } = mirrored(1500);
    const buckets = shadow.food.cols * shadow.food.rows;
    // Every live particle is indexed, and every indexed entry is live -- which
    // is what lets the renderer walk buckets instead of the whole pool.
    expect(shadow.food.bucketStart[buckets]).toBe(shadow.food.count);
    let alive = 0;
    for (let p = 0; p < shadow.food.bucketStart[buckets]; p++) {
      if (shadow.food.alive[shadow.food.items[p]]) alive++;
    }
    expect(alive).toBe(shadow.food.count);
    expect(shadow.food.count).toBe(sim.world.food.count);
  });

  it('carries the pacing the worker measured back with the frame', () => {
    const { meta } = mirrored(200);
    expect(meta.ticksPerSec).toBe(123);
    expect(meta.seeking).toBe(false);
    // Where in the recording this frame came from. The rewind buffer lives in
    // the worker, so the header is the only way the page can label it.
    expect(meta.replaying).toBe(true);
    expect(meta.liveTick).toBe(9999);
    expect(meta.historyStart).toBe(4321);
  });

  it('reuses one buffer across frames without drift', () => {
    const cfg = configWith({
      world: { width: 900, height: 600, maxCreatures: 16, minPopulation: 6, seed: 8 },
      food: { cap: 300, ratePerSecond: 20, energy: 300 },
    });
    const sim = new Sim(cfg);
    sim.bootstrap();
    const shadow = createWorld(cfg);
    const plan = planPacket(sim.world);
    const buf = allocPacket(plan);

    for (let i = 0; i < 12; i++) {
      sim.run(120);
      writePacket(sim.world, plan, buf, {
        ticksPerSec: 0,
        seeking: false,
        replaying: false,
        liveTick: sim.world.tick,
        historyStart: 0,
      });
      applyPacket(shadow, plan, buf);
      expect(snapshot(shadow), `frame ${i}`).toEqual(snapshot(sim.world));
    }
  });
});

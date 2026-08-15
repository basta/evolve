/**
 * The skins, against a stub 2D context.
 *
 * A stub cannot tell us a body looks good -- that is what the browser is for --
 * but it can hold the two properties that would otherwise only show up as a
 * blank canvas or a stuttering one:
 *
 * 1. **Nothing a skin draws touches the world.** They read a dozen arrays each,
 *    including some (`chemA`, `dir`, `nextEat`) nothing else in the renderer
 *    has ever read, and a stray write into a typed array would silently change
 *    the simulation.
 * 2. **The cost stays bounded where it has to be.** Skins draw per body and per
 *    cell, and the zoomed-out view is exactly where the whole population is on
 *    screen and culling saves nothing. So the far tier gets a submission budget
 *    measured against the wire renderer it replaces.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { Stage, configWith } from '../src/config.ts';
import { Sim } from '../src/sim/world.ts';
import { fitView, render } from '../src/render/renderer.ts';
import type { View } from '../src/render/renderer.ts';
import { SKIN_KEYS, WIRE, setSkin } from '../src/render/skins/index.ts';
import { MID, NEAR } from '../src/render/skins/shared.ts';

/**
 * Everything a skin may call. Wider than `render.test.ts`'s stub, because the
 * skins reach for clipping, ellipses, curves, sprites and text -- and a missing
 * method here is a real crash in the browser, so the list is the contract.
 */
function stubContext() {
  const calls: string[] = [];
  const rec =
    (name: string) =>
    (...args: unknown[]) => {
      for (const a of args) {
        if (typeof a === 'number' && !Number.isFinite(a)) {
          throw new Error(`${name} received a non-finite coordinate: ${a}`);
        }
      }
      calls.push(name);
    };
  const ctx = {
    calls,
    fillStyle: '',
    strokeStyle: '',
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
  return ctx as unknown as CanvasRenderingContext2D & { calls: string[] };
}

/** What actually costs: a path submitted to the rasteriser. Everything else is
 *  bookkeeping the browser does in the recording layer. */
const SUBMIT = new Set(['fill', 'stroke', 'fillRect', 'drawImage', 'clip', 'fillText']);
const submissions = (ctx: { calls: string[] }): number =>
  ctx.calls.filter((c) => SUBMIT.has(c)).length;

function liveWorld(ticks: number, seed = 21): Sim {
  const sim = new Sim(
    configWith({
      world: { width: 1200, height: 800, maxCreatures: 40, minPopulation: 12, seed },
      food: { cap: 500, ratePerSecond: 20, energy: 250 },
    }),
  );
  sim.bootstrap();
  sim.run(ticks);
  return sim;
}

/** A view centred on the world at a chosen scale, so a tier can be asked for
 *  directly rather than reached by zooming. */
function viewAt(sim: Sim, scale: number, cw: number, ch: number): View {
  return {
    scale,
    offsetX: cw / 2 - (sim.world.cfg.world.width / 2) * scale,
    offsetY: ch / 2 - (sim.world.cfg.world.height / 2) * scale,
  };
}

afterEach(() => setSkin(WIRE));

describe('skins', () => {
  it('every skin draws a settled world at every tier', () => {
    const sim = liveWorld(3000);
    for (const key of SKIN_KEYS) {
      setSkin(key);
      for (const scale of [0.2, MID / 2, MID, NEAR, NEAR * 2]) {
        const ctx = stubContext();
        render(ctx, sim.world, viewAt(sim, scale, 1200, 800), -1, 1200, 800);
        expect(ctx.calls.length, `${key} at ${scale}`).toBeGreaterThan(0);
      }
    }
  });

  it('every skin draws bodies that are still growing', () => {
    // Young enough that most bodies have not matured, so `surface` and `side`
    // hold their pre-maturity values and `cr.radius` is stale.
    const sim = liveWorld(25);
    let growing = 0;
    for (let a = 0; a < sim.world.activeCount; a++) {
      if (sim.world.cr.stage[sim.world.active[a]] !== Stage.Mature) growing++;
    }
    expect(growing).toBeGreaterThan(0);

    for (const key of SKIN_KEYS) {
      setSkin(key);
      const ctx = stubContext();
      render(ctx, sim.world, viewAt(sim, NEAR, 1200, 800), -1, 1200, 800);
      expect(ctx.calls.length, key).toBeGreaterThan(0);
    }
  });

  it('no skin writes to the world it draws', () => {
    const sim = liveWorld(2000);
    const w = sim.world;
    const before = {
      x: Float32Array.from(w.cell.x),
      chemA: Float32Array.from(w.cell.chemA),
      dir: Float32Array.from(w.cell.dir),
      rest: Float32Array.from(w.spring.rest),
      surface: Uint8Array.from(w.spring.surface),
      energy: Float32Array.from(w.cr.energy),
      turn: Float32Array.from(w.cr.turn),
      tick: w.tick,
      food: w.food.count,
    };
    for (const key of SKIN_KEYS) {
      setSkin(key);
      render(stubContext(), w, viewAt(sim, NEAR, 1200, 800), -1, 1200, 800);
      render(stubContext(), w, fitView(w, 1200, 800), -1, 1200, 800);
    }
    expect([...w.cell.x]).toEqual([...before.x]);
    expect([...w.cell.chemA]).toEqual([...before.chemA]);
    expect([...w.cell.dir]).toEqual([...before.dir]);
    expect([...w.spring.rest]).toEqual([...before.rest]);
    expect([...w.spring.surface]).toEqual([...before.surface]);
    expect([...w.cr.energy]).toEqual([...before.energy]);
    expect([...w.cr.turn]).toEqual([...before.turn]);
    expect(w.tick).toBe(before.tick);
    expect(w.food.count).toBe(before.food);
  });

  /**
   * The budget that keeps a skin from being a performance decision.
   *
   * Measured with every creature on screen and nothing culled -- the worst
   * case, and the view people actually sit at. The wire renderer submits about
   * two strokes per body plus four batched fills for the whole population; a
   * skin gives up that batching, so it can only stay affordable by drawing very
   * little per body out here.
   *
   * Six submissions per body over the wire baseline is what these two tiers are
   * designed around: three or four silhouette strokes, one banded pass over the
   * muscles, and one path per organ kind. It is deliberately a per-body budget
   * rather than a wall-clock number, so that it means the same thing on a
   * machine this was never run on -- and it is the assertion that broke, at 30
   * to 60 submissions a body, when the mid tier was first written per-cell.
   */
  it('costs a bounded number of submissions per body when the world is on screen', () => {
    const sim = liveWorld(3000);
    const w = sim.world;
    expect(w.population).toBeGreaterThan(10);

    const fitted = fitView(w, 1200, 800);
    expect(fitted.scale).toBeLessThan(MID);
    // Just inside the mid tier, where a body earns organs and muscle shading
    // while the whole population is still in frame. Nothing is culled at this
    // scale either: 1200x800 device pixels over a 1200x800 world.
    const mid = viewAt(sim, MID, 1200 * MID, 800 * MID);

    for (const [label, view, cw, ch] of [
      ['fitted', fitted, 1200, 800],
      ['mid', mid, 1200 * MID, 800 * MID],
    ] as const) {
      setSkin(WIRE);
      const wire = stubContext();
      render(wire, w, view, -1, cw, ch);

      for (const key of SKIN_KEYS) {
        if (key === WIRE) continue;
        setSkin(key);
        const ctx = stubContext();
        render(ctx, w, view, -1, cw, ch);
        const perBody = (submissions(ctx) - submissions(wire)) / w.population;
        expect(
          perBody,
          `${key} at ${label}: ${submissions(ctx)} submissions against wire's ` +
            `${submissions(wire)}, for ${w.population} bodies`,
        ).toBeLessThanOrEqual(6);
      }
    }
  });
});

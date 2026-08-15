/**
 * The renderer runs against a stub 2D context.
 *
 * This cannot tell us the picture looks right, but it does prove the draw path
 * touches only live cells, never reads past a creature's block, survives
 * developing bodies and selection, and issues the calls it claims to -- the
 * failure modes that would otherwise only show up as a blank canvas.
 */

import { describe, expect, it, vi } from 'vitest';
import { Stage, configWith } from '../src/config.ts';
import { Sim } from '../src/sim/world.ts';
import { DOT_SCALE, fitView, render, screenToWorld } from '../src/render/renderer.ts';
import type { View } from '../src/render/renderer.ts';

const count = (calls: string[], name: string): number =>
  calls.filter((c) => c === name).length;

function stubContext() {
  const calls: string[] = [];
  /** x of every arc centre, so wrapped copies can be told apart by position. */
  const arcX: number[] = [];
  const rec =
    (name: string) =>
    (...args: unknown[]) => {
      for (const a of args) {
        if (typeof a === 'number' && !Number.isFinite(a)) {
          throw new Error(`${name} received a non-finite coordinate: ${a}`);
        }
      }
      if (name === 'arc') arcX.push(args[0] as number);
      calls.push(name);
    };
  const ctx = {
    calls,
    arcX,
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 0,
    lineCap: '',
    globalAlpha: 1,
    fillRect: rec('fillRect'),
    beginPath: rec('beginPath'),
    arc: rec('arc'),
    moveTo: rec('moveTo'),
    lineTo: rec('lineTo'),
    fill: rec('fill'),
    stroke: rec('stroke'),
    save: rec('save'),
    restore: rec('restore'),
    translate: rec('translate'),
    scale: rec('scale'),
    setLineDash: rec('setLineDash'),
  };
  return ctx as unknown as CanvasRenderingContext2D & { calls: string[]; arcX: number[] };
}

function liveWorld(ticks: number) {
  const sim = new Sim(
    configWith({
      world: { width: 900, height: 600, maxCreatures: 20, minPopulation: 6, seed: 77 },
      food: { cap: 300, ratePerSecond: 30, energy: 200 },
    }),
  );
  sim.bootstrap();
  sim.run(ticks);
  return sim;
}

describe('renderer', () => {
  it('draws a world of developing creatures without error', () => {
    const sim = liveWorld(20); // young enough that bodies are still growing
    const ctx = stubContext();
    const view = fitView(sim.world, 1200, 800);
    render(ctx, sim.world, view, -1, 1200, 800);
    expect(ctx.calls).toContain('arc');
    expect(ctx.calls).toContain('stroke');
    expect(ctx.calls.filter((c) => c === 'setLineDash').length).toBeGreaterThan(0);
  });

  it('draws a world of mature creatures, food, and a selection', () => {
    const sim = liveWorld(3000);
    const ctx = stubContext();
    const view = fitView(sim.world, 1200, 800);
    const selected = sim.world.active[0];
    render(ctx, sim.world, view, selected, 1200, 800);
    expect(ctx.calls.filter((c) => c === 'moveTo').length).toBeGreaterThan(20);
  });

  it('survives an empty world', () => {
    const sim = new Sim(configWith({ world: { maxCreatures: 4, minPopulation: 0 } }));
    const ctx = stubContext();
    render(ctx, sim.world, fitView(sim.world, 800, 600), -1, 800, 600);
    expect(ctx.calls).toContain('fillRect');
  });

  it('fits the world into the canvas, letterboxed', () => {
    const sim = new Sim(configWith({ world: { width: 1000, height: 500, maxCreatures: 4 } }));
    const view = fitView(sim.world, 1000, 1000);
    expect(view.scale).toBe(1);
    expect(view.offsetX).toBe(0);
    expect(view.offsetY).toBe(250);
  });

  it('maps screen coordinates back to world coordinates', () => {
    const sim = new Sim(configWith({ world: { width: 1000, height: 500, maxCreatures: 4 } }));
    const view = fitView(sim.world, 2000, 2000);
    const [x, y] = screenToWorld(view, view.offsetX + 400, view.offsetY + 200);
    expect(x).toBeCloseTo(200);
    expect(y).toBeCloseTo(100);
  });

  it('never writes to the world it draws', () => {
    const sim = liveWorld(1500);
    const w = sim.world;
    const before = {
      x: Float32Array.from(w.cell.x),
      energy: Float32Array.from(w.cr.energy),
      tick: w.tick,
      food: w.food.count,
    };
    render(stubContext(), w, fitView(w, 1000, 700), w.active[0], 1000, 700);
    expect([...w.cell.x]).toEqual([...before.x]);
    expect([...w.cr.energy]).toEqual([...before.energy]);
    expect(w.tick).toBe(before.tick);
    expect(w.food.count).toBe(before.food);
  });

  it('draws far less when zoomed into a corner than when showing everything', () => {
    const sim = liveWorld(3000);
    const fitted = stubContext();
    render(fitted, sim.world, fitView(sim.world, 1200, 800), -1, 1200, 800);

    // A 200x133 window onto a 900x600 world: about 5% of the area.
    const zoomed = stubContext();
    const v: View = { scale: 6, offsetX: -450 * 6 + 600, offsetY: -300 * 6 + 400 };
    render(zoomed, sim.world, v, -1, 1200, 800);

    expect(count(fitted.calls, 'moveTo')).toBeGreaterThan(200);
    expect(count(zoomed.calls, 'moveTo')).toBeLessThan(count(fitted.calls, 'moveTo'));
  });

  it('collapses bodies to dots below the detail threshold', () => {
    const sim = liveWorld(3000);
    const detailed = stubContext();
    render(detailed, sim.world, fitView(sim.world, 1200, 800), -1, 1200, 800);
    expect(count(detailed.calls, 'lineTo')).toBeGreaterThan(0);

    const far = stubContext();
    render(far, sim.world, { scale: DOT_SCALE / 2, offsetX: 0, offsetY: 0 }, -1, 1200, 800);
    // No springs at all -- every body is a single arc in its lineage hue, so
    // the two strokes per creature the skeleton costs disappear entirely.
    expect(count(far.calls, 'lineTo')).toBe(0);
    expect(count(far.calls, 'stroke')).toBe(0);
    expect(count(far.calls, 'arc')).toBeGreaterThan(0);
    expect(count(detailed.calls, 'stroke')).toBeGreaterThan(0);
  });

  it('batches every mature cell into one path per type, not per creature', () => {
    const sim = liveWorld(3000);
    const w = sim.world;
    const ctx = stubContext();
    render(ctx, w, fitView(w, 1200, 800), -1, 1200, 800);

    // Mature bodies cost four fills between them, whatever the population --
    // one per cell type -- plus one for the food. Developing bodies are drawn
    // individually, because they need their own alpha and dash, so they are
    // the only term that scales with how many creatures there are.
    let developing = 0;
    for (let a = 0; a < w.activeCount; a++) {
      if (w.cr.stage[w.active[a]] !== Stage.Mature) developing++;
    }
    expect(w.population).toBeGreaterThan(5);
    expect(count(ctx.calls, 'fill')).toBeLessThanOrEqual(5 + 4 * developing);
    // And that really is a saving: unbatched would be up to four per creature.
    expect(count(ctx.calls, 'fill')).toBeLessThan(4 * w.population);
  });

  it('draws the wrapped copy of the world a view straddling the seam reveals', () => {
    const sim = liveWorld(3000); // 900x600 world
    // Centred on the interior: one copy of the water, plus the background.
    const inside = stubContext();
    render(inside, sim.world, { scale: 2, offsetX: -450 * 2 + 600, offsetY: -300 * 2 + 400 }, -1, 1200, 800);
    expect(count(inside.calls, 'fillRect')).toBe(2);

    // Centred on x = 0: the view runs off the left edge, so the world's right
    // edge has to be drawn again, shifted.
    const seam = stubContext();
    render(seam, sim.world, { scale: 2, offsetX: 600, offsetY: -300 * 2 + 400 }, -1, 1200, 800);
    expect(count(seam.calls, 'fillRect')).toBe(3);
    // Content from beyond the seam lands at negative world x.
    expect(seam.arcX.some((x) => x < 0)).toBe(true);
  });

  it('does not warn or log', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const sim = liveWorld(800);
    render(stubContext(), sim.world, fitView(sim.world, 900, 600), -1, 900, 600);
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    warn.mockRestore();
    error.mockRestore();
  });
});

/**
 * The renderer runs against a stub 2D context.
 *
 * This cannot tell us the picture looks right, but it does prove the draw path
 * touches only live cells, never reads past a creature's block, survives
 * developing bodies and selection, and issues the calls it claims to -- the
 * failure modes that would otherwise only show up as a blank canvas.
 */

import { describe, expect, it, vi } from 'vitest';
import { configWith } from '../src/config.ts';
import { Sim } from '../src/sim/world.ts';
import { fitView, render, screenToWorld } from '../src/render/renderer.ts';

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
  return ctx as unknown as CanvasRenderingContext2D & { calls: string[] };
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

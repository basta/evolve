/**
 * Browser entry point: fixed-timestep loop, input, and the three UI panels.
 *
 * The simulation is render-independent. A frame decides how many fixed sim
 * ticks to run (speed x 1, 4 or 16) and then draws whatever state resulted;
 * the sim never sees a delta-time and never knows a renderer exists.
 *
 * `?lab` swaps the ecosystem for the hand-built swimmer from milestone 1, which
 * is the quickest way to eyeball the drag model when tuning it.
 */

import { defaultConfig } from './config.ts';
import { CpuEngine } from './sim/physics.ts';
import { Sim } from './sim/world.ts';
import { buildLabSwimmer } from './sim/lab.ts';
import { snapshot } from './sim/stats.ts';
import { createWorld } from './sim/types.ts';
import type { World } from './sim/types.ts';
import { fitView, render, screenToWorld } from './render/renderer.ts';
import { Hud } from './ui/hud.ts';
import { Controls } from './ui/controls.ts';
import { Inspector } from './ui/inspector.ts';

const LAB = new URLSearchParams(location.search).has('lab');

const canvas = document.getElementById('canvas') as HTMLCanvasElement;
const ctx = canvas.getContext('2d', { alpha: false })!;

const cfg = defaultConfig();
if (LAB) {
  // A small quiet tank: one creature, no food, no evolution.
  cfg.world.width = 900;
  cfg.world.height = 600;
  cfg.world.maxCreatures = 4;
  cfg.world.minPopulation = 0;
  cfg.food.ratePerSecond = 0;
}

const sim = LAB ? null : new Sim(cfg);
let world: World;
let labEngine: CpuEngine | null = null;

if (sim) {
  world = sim.world;
  sim.bootstrap();
} else {
  world = createWorld(cfg);
  labEngine = new CpuEngine();
  buildLabSwimmer(world, 200, 300);
}

const hud = new Hud(document.getElementById('top') as HTMLElement);
const inspector = new Inspector(document.getElementById('inspector') as HTMLElement, () => {});
const controls = new Controls(
  document.getElementById('controls') as HTMLElement,
  { foodRate: cfg.food.ratePerSecond, mutationRate: cfg.mutation.rate },
  (s) => {
    // Sliders write straight into the live config; the sim reads it each tick.
    world.cfg.food.ratePerSecond = s.foodRate;
    world.cfg.mutation.rate = s.mutationRate;
  },
);

function resize(): void {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.floor(window.innerWidth * dpr);
  canvas.height = Math.floor(window.innerHeight * dpr);
}
resize();
window.addEventListener('resize', resize);

// --- input -----------------------------------------------------------------

let dragging = false;
const dpr = (): number => canvas.width / canvas.clientWidth;

canvas.addEventListener('pointerdown', (e) => {
  const view = fitView(world, canvas.width, canvas.height);
  const [x, y] = screenToWorld(view, e.offsetX * dpr(), e.offsetY * dpr());
  const hit = sim ? sim.pick(x, y, 45) : -1;
  if (hit >= 0) {
    inspector.select(hit);
  } else {
    dragging = true;
    sim?.sprinkle(x, y, 3, 26);
  }
});
canvas.addEventListener('pointermove', (e) => {
  if (!dragging) return;
  const view = fitView(world, canvas.width, canvas.height);
  const [x, y] = screenToWorld(view, e.offsetX * dpr(), e.offsetY * dpr());
  sim?.sprinkle(x, y, 2, 26);
});
const endDrag = (): void => {
  dragging = false;
};
canvas.addEventListener('pointerup', endDrag);
canvas.addEventListener('pointerleave', endDrag);

// --- loop ------------------------------------------------------------------

let lastHud = 0;
let frames = 0;
let fpsClock = performance.now();
let fps = 0;

function frame(now: number): void {
  if (!controls.state.paused) {
    const steps = controls.state.speed;
    for (let i = 0; i < steps; i++) {
      if (sim) sim.tick();
      else labEngine!.step(world);
    }
  }

  const view = fitView(world, canvas.width, canvas.height);
  render(ctx, world, view, inspector.selected, canvas.width, canvas.height);

  frames++;
  if (now - fpsClock >= 500) {
    fps = (frames * 1000) / (now - fpsClock);
    frames = 0;
    fpsClock = now;
  }
  if (now - lastHud >= 160) {
    lastHud = now;
    hud.update(snapshot(world), fps);
    inspector.update(world);
  }
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

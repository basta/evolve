/**
 * Browser entry point: the frame loop, input, the camera, and the UI panels.
 *
 * The simulation lives behind a `Source` -- normally a worker, so ticking never
 * competes with drawing for the frame. What this file holds is a *shadow*
 * world, a real `World` the worker's render packets are copied into, which is
 * why `render`, `snapshot`, the inspector and picking all still just read a
 * `World` and none of them know a worker exists.
 *
 * Four modes, chosen by query string:
 *
 *   (none)   a fresh ecosystem, sized by `?pop=`, `?world=WxH` and `?seed=`
 *   ?lab     the hand-built swimmer from milestone 1, the quickest way to
 *            eyeball the drag model when tuning it
 *   ?run=DIR a recorded headless run: the timeline spans the whole run, and
 *            dropping the playhead loads that world and carries on from it
 *   ?gpu     the same fresh ecosystem, simulated on the graphics card
 *
 * A live world keeps a rewind buffer (`app/history.ts`), so the last few
 * minutes can be played back after the fact -- the thing you noticed too late
 * is usually the thing worth watching. `?gpu` is the exception and says so on
 * screen: the device engine cannot replay a span, so it offers no playhead.
 * What it offers instead is population. A core runs ~700 ticks/s at 600
 * creatures and the card ~4100, and at 5000 creatures it is 83 against 2400 --
 * the card's rate is nearly flat in population where a core's is linear in it.
 */

import { defaultConfig, foodCapForWorld } from './config.ts';
import type { Config } from './config.ts';
import { autoFoodRate } from './headless/args.ts';
import { CpuEngine } from './sim/physics.ts';
import { buildLabSwimmer } from './sim/lab.ts';
import { pickCreature } from './sim/query.ts';
import { snapshot } from './sim/stats.ts';
import { createWorld } from './sim/types.ts';
import { readSaveHeader } from './sim/persist.ts';
import { render, screenToWorld } from './render/renderer.ts';
import { cameraView, clampCamera, createCamera, panBy, zoomAt } from './render/camera.ts';
import { checkpointFor, fetchCheckpoint, loadRun } from './app/bundle.ts';
import type { LoadedRun } from './app/bundle.ts';
import { LocalSource } from './app/source.ts';
import type { Source } from './app/source.ts';
import { WorkerSource } from './app/workerSource.ts';
import { Hud } from './ui/hud.ts';
import { Controls } from './ui/controls.ts';
import { Inspector } from './ui/inspector.ts';
import { Gallery } from './ui/gallery.ts';
import { Tabs } from './ui/tabs.ts';
import { Timeline } from './ui/timeline.ts';
import { LiveModel, RunModel } from './ui/series.ts';

const params = new URLSearchParams(location.search);
const LAB = params.has('lab');
const RUN = params.get('run');
const GPU = params.has('gpu');

const canvas = document.getElementById('canvas') as HTMLCanvasElement;
const ctx = canvas.getContext('2d', { alpha: false })!;

/**
 * Read the world's size and population off the query string.
 *
 * Food is *derived*, not configured: `foodCapForWorld` holds standing density
 * constant as the world grows and `autoFoodRate` holds supply at the measured
 * 1.4x of metabolic demand as the population grows. Setting either by hand is
 * how you accidentally select for sessile blobs (see README).
 */
function buildConfig(): Config {
  const cfg = defaultConfig();
  if (LAB) {
    // A small quiet tank: one creature, no food, no evolution.
    cfg.world.width = 900;
    cfg.world.height = 600;
    cfg.world.maxCreatures = 4;
    cfg.world.minPopulation = 0;
    cfg.food.ratePerSecond = 0;
    return cfg;
  }

  const size = params.get('world');
  if (size) {
    const m = /^(\d+)(?:x(\d+))?$/.exec(size);
    if (m) {
      cfg.world.width = Number(m[1]);
      cfg.world.height = Number(m[2] ?? m[1]);
    }
  }
  const pop = Number(params.get('pop'));
  if (Number.isFinite(pop) && pop >= 1) {
    cfg.world.maxCreatures = Math.floor(pop);
    cfg.world.minPopulation = Math.max(1, Math.floor(pop / 9));
  }
  const seed = Number(params.get('seed'));
  if (params.has('seed') && Number.isFinite(seed)) cfg.world.seed = Math.floor(seed);

  cfg.food.cap = foodCapForWorld(cfg);
  cfg.food.ratePerSecond = autoFoodRate(cfg, cfg.world.maxCreatures);
  return cfg;
}

// --- the world -------------------------------------------------------------

let run: LoadedRun | null = null;
let firstCheckpoint: ArrayBuffer | null = null;
let source: Source;

if (LAB) {
  // The lab tank has no `Sim` at all, so there is nothing for a worker to own.
  const world = createWorld(buildConfig());
  buildLabSwimmer(world, 200, 300);
  source = new LocalSource(null, world, new CpuEngine());
} else if (RUN) {
  // Open on the end of the run: it is the state most worth looking at, and the
  // rightmost checkpoint holds it.
  try {
    run = await loadRun(RUN);
    const last = run.manifest.checkpoints[run.manifest.checkpoints.length - 1];
    if (!last) throw new Error(`run bundle ${RUN} has no checkpoints`);
    firstCheckpoint = await fetchCheckpoint(run, last);
    source = await startSim(readSaveHeader(firstCheckpoint).cfg, {
      bootstrap: false,
      save: firstCheckpoint,
    });
  } catch (err) {
    // A bad `?run=` would otherwise be a blank page with a stack trace in the
    // console, which is a bad way to find out you mistyped a path.
    fail(`could not open run ${RUN}`, err);
    throw err;
  }
} else {
  source = await startSim(buildConfig(), { bootstrap: true });
}

function fail(what: string, err: unknown): void {
  const detail = err instanceof Error ? err.message : String(err);
  const box = document.createElement('div');
  box.className = 'panel error';
  box.textContent = `${what} — ${detail}`;
  document.body.append(box);
  console.error(what, err);
}

const world = source.world;

/**
 * A worker if we can have one, this thread if we cannot.
 *
 * The fallback matters because a failed worker would otherwise be a blank page,
 * and a main-thread simulation is merely slower, not wrong.
 */
async function startSim(
  cfg: Config,
  opts: { bootstrap: boolean; save?: ArrayBuffer },
): Promise<Source> {
  if (GPU) {
    // Imported here rather than at the top so the shader stack -- 84 KB of WGSL
    // source, a third of the bundle -- is fetched by the pages that asked for it
    // and nobody else.
    const { GpuSource } = await import('./app/gpuSource.ts');
    // Not a fallback chain like the worker's: `?gpu` was asked for explicitly,
    // so a machine without WebGPU should be told why it did not get it rather
    // than quietly handed a CPU world that cannot hold the population the URL
    // asked for.
    const gpu = await GpuSource.start(cfg, opts);
    if (gpu) return gpu;
    const { GpuSim } = await import('./gpu/sim.ts');
    fail('?gpu asked for, but no device is available', new Error(GpuSim.unavailable()));
  }
  try {
    return await WorkerSource.start(cfg, opts);
  } catch (err) {
    console.warn('simulation worker unavailable, running on the main thread:', err);
    const { Sim } = await import('./sim/world.ts');
    const sim = new Sim(cfg);
    if (opts.save) {
      const { loadIntoWorld } = await import('./sim/persist.ts');
      loadIntoWorld(opts.save, sim.world);
    } else if (opts.bootstrap) {
      sim.bootstrap();
    }
    return new LocalSource(sim, sim.world);
  }
}

// --- panels ----------------------------------------------------------------

const hud = new Hud(document.getElementById('top') as HTMLElement);
const inspectorEl = document.getElementById('inspector') as HTMLElement;
const galleryEl = document.getElementById('gallery') as HTMLElement;

const inspector = new Inspector(inspectorEl, () => {
  // The selected creature died and the panel has said so; close the dock only
  // if that is still what is on screen.
  if (tabs.active === 'inspect') tabs.show('');
});
const gallery = new Gallery(galleryEl, world.cfg);
const tabs = new Tabs(
  document.getElementById('tabs') as HTMLElement,
  document.getElementById('dock') as HTMLElement,
  { inspect: inspectorEl, gallery: galleryEl },
  (key) => gallery.setActive(key === 'gallery'),
);
// Pause, speed and the sliders all become messages to the source; nothing on
// this side of the seam decides how many ticks happen.
const controls = new Controls(
  document.getElementById('controls') as HTMLElement,
  {
    foodRate: world.cfg.food.ratePerSecond,
    mutationRate: world.cfg.mutation.rate,
    decomposeProb: world.cfg.energy.decomposeProb,
    cellCost: world.cfg.energy.metabolismPerCell,
    muscleCost: world.cfg.energy.metabolismPerMuscle,
    mouthCost: world.cfg.energy.metabolismPerMouth,
    sensorCost: world.cfg.energy.metabolismPerSensor,
  },
  (s) => {
    source.setPaused(s.paused);
    source.setSpeed(s.speed);
    source.setConfig(s);
  },
);

/**
 * One timeline, two spans.
 *
 * A recorded run has its whole trajectory on disk and seeks by fetching a
 * checkpoint; a live world has its last few minutes in the worker's rewind
 * buffer and seeks without leaving the machine. Same graph, same drag, and in
 * both cases dropping the playhead resumes the *actual* ticks from there rather
 * than playing a recording of them.
 */
const timelineEl = document.getElementById('timeline') as HTMLElement;
let timeline: Timeline | null = null;
let liveModel: LiveModel | null = null;
/** The tick a drag has asked for, flushed once per frame. */
let pendingSeek = -1;
if (run) {
  timelineEl.classList.add('open');
  timeline = new Timeline(timelineEl, new RunModel(run.manifest), (tick) => void seek(tick));
} else if (!LAB) {
  timelineEl.classList.add('open');
  liveModel = new LiveModel();
  // A source that cannot replay a span gets the graph without the playhead.
  // The samples on it were taken from the world as it went past, so the graph
  // is as true as anyone else's; what is missing is only the ability to go and
  // stand on one of them. See `Source.canSeek`.
  timeline = new Timeline(
    timelineEl,
    liveModel,
    source.canSeek
      ? (tick) => {
          // A drag fires on every pointer event; only the last one per frame
          // can possibly be seen, and each of the others would cost the worker
          // a checkpoint load it is about to throw away.
          pendingSeek = tick;
        }
      : null,
    source.canSeek ? { tickRate: world.cfg.tickRate, onLive: () => source.goLive() } : null,
  );
}

/** Jump back `REWIND_SECONDS` from the present -- the keyboard shortcut for
 *  dragging the playhead left, which is what you want when the thing worth
 *  looking at has already happened. */
const REWIND_SECONDS = 30;

function rewind(): void {
  if (!liveModel || !source.canSeek) return;
  pendingSeek = Math.max(0, source.liveTick - Math.round(REWIND_SECONDS * world.cfg.tickRate));
}

// --- seeking ---------------------------------------------------------------

/**
 * Land on a tick.
 *
 * Checkpoints are the only instant landing points; anything between them is
 * reached by simulating forward from the one before. Because the simulation is
 * deterministic and the event RNG's counter is part of a save, the ticks it
 * replays are the ticks the headless run actually produced -- so a frame does
 * not have to have been stored to be shown.
 *
 * The catching-up happens in the worker, which is why the graph stays draggable
 * through a seek that takes several seconds.
 */
let checkpointIndex = run ? run.manifest.checkpoints.length - 1 : -1;
let checkpointBuf: ArrayBuffer | null = firstCheckpoint;
let seekToken = 0;

async function seek(tick: number): Promise<void> {
  if (!run) return;
  const token = ++seekToken;
  const want = checkpointFor(run.manifest, tick);

  // Going backwards inside one checkpoint's span means reloading it: the
  // simulation only runs forwards.
  if (want !== checkpointIndex || world.tick > tick) {
    if (want !== checkpointIndex || !checkpointBuf) {
      const buf = await fetchCheckpoint(run, run.manifest.checkpoints[want]);
      if (token !== seekToken) return; // a later drag already won
      checkpointBuf = buf;
      checkpointIndex = want;
    }
    source.load(checkpointBuf);
    inspector.clear();
    // A restore puts the saved `nextId` back, so seeking backwards makes the
    // simulation reissue ids the roster is still holding from a future that no
    // longer happened. Keying by id is only safe while ids are unique.
    gallery.reset();
  }
  source.runTo(tick);
}

// --- camera and input ------------------------------------------------------

let dpr = 1;
const cam = createCamera(world, window.innerWidth, window.innerHeight);

function resize(): void {
  dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.floor(window.innerWidth * dpr);
  canvas.height = Math.floor(window.innerHeight * dpr);
  clampCamera(cam, world, canvas.width, canvas.height);
}
resize();
window.addEventListener('resize', resize);

/**
 * Left-drag pans and shift-drag feeds.
 *
 * A press is resolved on release: under the click threshold it was a selection,
 * over it the drag already happened. One button does "look at this" and "go
 * there" without a modal tool state.
 */
const CLICK_SLOP = 4;
let mode: 'none' | 'pan' | 'feed' = 'none';
let lastX = 0;
let lastY = 0;
let travelled = 0;

canvas.addEventListener('pointerdown', (e) => {
  canvas.setPointerCapture(e.pointerId);
  lastX = e.offsetX;
  lastY = e.offsetY;
  travelled = 0;
  mode = e.shiftKey ? 'feed' : 'pan';
  if (mode === 'feed') sprinkleAt(e.offsetX, e.offsetY, 3);
});

canvas.addEventListener('pointermove', (e) => {
  if (mode === 'none') return;
  const dx = e.offsetX - lastX;
  const dy = e.offsetY - lastY;
  lastX = e.offsetX;
  lastY = e.offsetY;
  travelled += Math.abs(dx) + Math.abs(dy);
  if (mode === 'feed') {
    sprinkleAt(e.offsetX, e.offsetY, 2);
  } else {
    panBy(cam, dx * dpr, dy * dpr);
    clampCamera(cam, world, canvas.width, canvas.height);
  }
});

const endDrag = (e: PointerEvent): void => {
  if (mode === 'pan' && travelled < CLICK_SLOP) {
    const [x, y] = worldAt(e.offsetX, e.offsetY);
    // Picking runs against the shadow world, so it costs nothing and needs no
    // round trip: a 45px grab radius in screen space, whatever the zoom.
    const hit = pickCreature(world, x, y, 45 / cam.scale);
    if (hit >= 0) {
      inspector.select(hit, world.cr.id[hit]);
      tabs.show('inspect');
    }
  }
  mode = 'none';
  if (canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
};
canvas.addEventListener('pointerup', endDrag);
canvas.addEventListener('pointercancel', endDrag);

canvas.addEventListener(
  'wheel',
  (e) => {
    e.preventDefault();
    // Exponential in the wheel delta so a trackpad and a notched mouse wheel
    // both feel proportional rather than one of them being unusable.
    zoomAt(cam, e.offsetX * dpr, e.offsetY * dpr, Math.exp(-e.deltaY * 0.0015), canvas.width, canvas.height);
    clampCamera(cam, world, canvas.width, canvas.height);
  },
  { passive: false },
);

document.addEventListener('keydown', (e) => {
  if (e.key === 'r' || e.key === 'R') return rewind();
  if (e.key === 'l' || e.key === 'L') return source.goLive();
  if (e.key === '+' || e.key === '=') zoomCentre(1.25);
  else if (e.key === '-' || e.key === '_') zoomCentre(1 / 1.25);
  else if (e.key === '0') {
    const fresh = createCamera(world, canvas.width, canvas.height);
    cam.x = fresh.x;
    cam.y = fresh.y;
    cam.scale = fresh.scale;
  } else return;
  clampCamera(cam, world, canvas.width, canvas.height);
});

function zoomCentre(factor: number): void {
  zoomAt(cam, canvas.width / 2, canvas.height / 2, factor, canvas.width, canvas.height);
}

function worldAt(offsetX: number, offsetY: number): [number, number] {
  return screenToWorld(cameraView(cam, canvas.width, canvas.height), offsetX * dpr, offsetY * dpr);
}

function sprinkleAt(offsetX: number, offsetY: number, n: number): void {
  const [x, y] = worldAt(offsetX, offsetY);
  source.sprinkle(x, y, n, 26);
}

// --- loop ------------------------------------------------------------------

let lastHud = 0;
let lastLiveTick = 0;
let frames = 0;
let fpsClock = performance.now();
let fps = 0;

let lastFrame = performance.now();

function frame(now: number): void {
  if (pendingSeek >= 0) {
    source.seek(pendingSeek);
    pendingSeek = -1;
  }
  source.frame();

  const view = cameraView(cam, canvas.width, canvas.height);
  render(ctx, world, view, tabs.active === 'inspect' ? inspector.selected : -1, canvas.width, canvas.height);

  // The gallery's tanks run on wall-clock time, not on frames, so they swim at
  // the same speed whatever this display's refresh rate is.
  const elapsed = Math.min(now - lastFrame, 250);
  lastFrame = now;
  gallery.frame(elapsed);

  frames++;
  if (now - fpsClock >= 500) {
    fps = (frames * 1000) / (now - fpsClock);
    frames = 0;
    fpsClock = now;
  }
  if (now - lastHud >= 160) {
    lastHud = now;
    const snap = snapshot(world);
    hud.update(snap, fps);
    controls.setRate(source.ticksPerSec, world.cfg.tickRate);
    // The present moving *backwards* is a fork: something was done during a
    // replay, so the future that had been recorded no longer happens and the
    // ids the roster is holding are about to be issued again to other animals.
    if (source.liveTick < lastLiveTick) {
      inspector.clear();
      gallery.reset();
    }
    lastLiveTick = source.liveTick;
    // Rebuilding a hidden panel's DOM six times a second is pure waste.
    if (tabs.active === 'inspect') inspector.update(world);
    gallery.sample(world);
    liveModel?.sample(snap, source.historyStart, source.liveTick);
    timeline?.refresh();
    timeline?.setPlayhead(world.tick);
    if (timeline && source.seeking) {
      timeline.setStatus(`seeking… ${world.tick.toLocaleString()}`);
    }
  }
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

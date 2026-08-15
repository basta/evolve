/**
 * The simulation, off the main thread.
 *
 * This is where the wall clock lives. `src/sim` has no notion of elapsed time --
 * it takes fixed steps and nothing else -- so the job of deciding *how many*
 * steps a display frame is worth belongs out here, on the far side of the port
 * seam that `tests/purity.test.ts` enforces.
 *
 * The immediate payoff is that a slow tick is no longer a dropped frame. A
 * die-off can send `injectImmigrant` through up to `immigrantTries` full
 * developmental auditions in a single tick -- tens of milliseconds -- and
 * seeking a recorded run replays thousands of ticks at once. On the main thread
 * both of those freeze the page; here neither is visible except as one late
 * packet.
 */

import type { Config } from '../config.ts';
import { Sim } from '../sim/world.ts';
import { loadIntoWorld, readSaveHeader } from '../sim/persist.ts';
import { Rewind } from '../app/history.ts';
import { planPacket, writePacket } from './packet.ts';
import type { PacketPlan } from './packet.ts';
import type { FromWorker, ToWorker } from './protocol.ts';

// `self` is typed as a Window under the DOM lib. One cast here is cheaper than
// a second tsconfig just for the worker.
const scope = self as unknown as {
  postMessage(msg: unknown, transfer?: Transferable[]): void;
  onmessage: ((e: MessageEvent<ToWorker>) => void) | null;
};

let sim: Sim | null = null;
let plan: PacketPlan | null = null;
/** The recent past, kept here rather than on the page: the ticks it is made of
 *  are recomputed, and recomputing them on the main thread would be a freeze. */
const rewind = new Rewind();
let paused = false;
let speed = 1;
let runToTick = -1;
let ticksPerSec = 0;

/**
 * Ticks owed to the display, carried between frames.
 *
 * Kept as a debt rather than "run `speed` ticks per message" so that a world
 * too heavy to keep up degrades by falling behind smoothly instead of by
 * stuttering. The debt is capped: after a long stall the right thing is to
 * carry on from now, not to sprint through the minute that was missed.
 */
let backlog = 0;
const BUDGET_MS = 12;

function post(msg: FromWorker, transfer: Transferable[] = []): void {
  scope.postMessage(msg, transfer);
}

function init(cfg: Config, bootstrap: boolean, save: ArrayBuffer | null): void {
  sim = new Sim(cfg);
  if (save) loadIntoWorld(save, sim.world);
  else if (bootstrap) sim.bootstrap();
  rewind.reset(sim.world);
  plan = planPacket(sim.world);
  post({ t: 'ready', cfg });
}

/** Run whatever this frame is owed, bounded by wall time rather than by count. */
function pump(): void {
  if (!sim) return;
  const start = performance.now();
  let ran = 0;

  if (runToTick >= 0) {
    // A seek is not paced by the display; it goes as fast as it can and simply
    // takes as many frames as it takes.
    while (sim.world.tick < runToTick && performance.now() - start < BUDGET_MS) {
      rewind.step(sim);
      ran++;
    }
    if (sim.world.tick >= runToTick) runToTick = -1;
  } else if (!paused) {
    backlog = Math.min(backlog + speed, speed * 4);
    while (backlog >= 1 && performance.now() - start < BUDGET_MS) {
      rewind.step(sim);
      backlog--;
      ran++;
    }
  }

  const elapsed = performance.now() - start;
  if (ran > 0 && elapsed > 0) {
    const instant = (ran * 1000) / elapsed;
    ticksPerSec = ticksPerSec === 0 ? instant : ticksPerSec + (instant - ticksPerSec) * 0.1;
  }
}

scope.onmessage = (e: MessageEvent<ToWorker>): void => {
  const msg = e.data;
  try {
    switch (msg.t) {
      case 'init':
        init(msg.cfg, msg.bootstrap, msg.save);
        return;
      case 'frame': {
        if (!sim || !plan) return;
        pump();
        writePacket(sim.world, plan, msg.buf, {
          ticksPerSec,
          seeking: runToTick >= 0,
          replaying: rewind.replaying,
          liveTick: rewind.liveTick,
          historyStart: rewind.startTick,
        });
        post({ t: 'frame', buf: msg.buf }, [msg.buf]);
        return;
      }
      case 'paused':
        paused = msg.paused;
        backlog = 0;
        return;
      case 'speed':
        speed = msg.speed;
        backlog = 0;
        return;
      // Feeding and the sliders are the only inputs the world cannot re-derive,
      // so they go through the rewind buffer: it applies them and records the
      // tick they landed on, which is what a replay needs to reproduce a span
      // you were interfering with rather than a span you merely watched.
      case 'config':
        if (sim) rewind.act(sim, { t: 'config', live: msg.live });
        return;
      case 'sprinkle':
        if (sim) {
          rewind.act(sim, { t: 'sprinkle', x: msg.x, y: msg.y, n: msg.n, spread: msg.spread });
        }
        return;
      case 'load':
        if (!sim) {
          init(readSaveHeader(msg.save).cfg, false, msg.save);
        } else {
          loadIntoWorld(msg.save, sim.world);
          // Nothing in the buffer led to this world; keeping it would let a
          // rewind land in a run that never happened.
          rewind.reset(sim.world);
          runToTick = -1;
          backlog = 0;
        }
        return;
      case 'runTo':
        runToTick = msg.tick;
        return;
      // Both land on a checkpoint here and then catch up through `pump`, on the
      // same time budget a recorded run's seek uses. Doing the catch-up inside
      // the message would hold the next frame for as long as it took, which on
      // a drag is the difference between a scrub and a series of lurches.
      case 'seek':
        if (sim) {
          runToTick = rewind.seek(sim, msg.tick);
          backlog = 0;
        }
        return;
      case 'live':
        if (sim) {
          runToTick = rewind.goLive(sim);
          backlog = 0;
        }
        return;
    }
  } catch (err) {
    post({ t: 'error', message: err instanceof Error ? err.message : String(err) });
  }
};

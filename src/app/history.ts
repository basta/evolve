/**
 * The rewind buffer: enough of the recent past to watch it happen again.
 *
 * No frames are stored. A checkpoint is a whole world (`saveWorld`), and every
 * tick between two checkpoints is *recomputed* -- the simulation is
 * deterministic and the event rng's counter is part of a save, so replaying a
 * span produces the ticks that actually happened rather than an approximation
 * of them. That is the same trick `?run=` uses on a recorded headless run; this
 * is it applied to the world in front of you, which is the only way "wait, what
 * just happened" can be answered after the fact.
 *
 * The one input determinism does not cover is *you*. Feeding the water and
 * moving a slider come from outside the world, so they are recorded next to the
 * checkpoints and re-applied on the tick they landed on. Without that log a
 * replay diverges from the run it is supposed to be showing the moment you have
 * touched anything -- and it diverges silently, which is worse than not having
 * the feature.
 *
 * Doing something *during* a replay forks: the recorded future stops being what
 * happens, so it is dropped rather than left around to be replayed later as if
 * it were still true.
 */

import { loadIntoWorld, saveWorld } from '../sim/persist.ts';
import type { Sim } from '../sim/world.ts';
import type { World } from '../sim/types.ts';
import { applyLive, liveOf } from './live.ts';
import type { LiveConfig } from './live.ts';

/**
 * Ticks between checkpoints: ten simulated seconds.
 *
 * This is what a rewind costs before it can show anything, because landing
 * anywhere means replaying from the checkpoint before it -- ~35 ms at the
 * ~17k ticks/s a default world manages on one core, so a jump inside the buffer
 * is effectively instant.
 */
const EVERY_TICKS = 600;

/**
 * Budget for the whole buffer, in bytes rather than in checkpoints so that a
 * big world costs the same memory as a small one instead of three times as
 * much. What varies with the world is how far back you can go, since a
 * checkpoint is a whole world and there is a fixed budget of them:
 *
 *   default 1600x1000 pop 90    440 KB   2,387 checkpoints   6.6 sim hours
 *   ?pop=200                    948 KB   1,106               3.1
 *   ?pop=300&world=2500x1600    1.4 MB     731               2.0
 *   ?pop=600&world=3200x2000    2.8 MB     368               1.0
 *
 * That is simulated time: at 16x it is consumed sixteen times faster in real
 * seconds, and fast-forwarding fills the whole budget in a minute or two.
 *
 * A gigabyte is a deliberate choice rather than a safe default -- it is the
 * worker's resident memory, and the buffer will use all of it on a long run.
 * Lowering it costs nothing but reach; the cheap-looking alternative, raising
 * `EVERY_TICKS` to cover the same span in less memory, is not free at all
 * because that interval is what a seek has to replay.
 */
const MAX_BYTES = 1024 * 1024 * 1024;

/** Something you did to the world, which the world cannot re-derive. */
export type LiveEvent =
  | { t: 'sprinkle'; x: number; y: number; n: number; spread: number }
  | { t: 'config'; live: LiveConfig };

interface Recorded {
  /** The world's tick when it was applied. Events land *between* ticks. */
  tick: number;
  ev: LiveEvent;
}

interface Checkpoint {
  tick: number;
  /**
   * How many recorded events had already been applied when this was taken.
   *
   * The tick alone cannot say that. An event applied at tick T may be either
   * side of a checkpoint taken at tick T, and replaying one twice would draw
   * from the rng twice -- which is not a cosmetic error, it is a different run.
   */
  events: number;
  /** The live tunables as they stood, so a rewind puts the sliders back too. */
  live: LiveConfig;
  buf: ArrayBuffer;
}

export class Rewind {
  private checkpoints: Checkpoint[] = [];
  private events: Recorded[] = [];
  /** The next event to apply. Equal to `events.length` whenever we are live. */
  private cursor = 0;
  private bytes = 0;
  /** The tick a replay is catching up to, or -1 when this *is* the present. */
  private until = -1;
  /** Furthest tick simulated; ahead of `world.tick` during a replay. */
  private furthest = 0;

  get replaying(): boolean {
    return this.until >= 0;
  }

  /** The present, which a replay is behind. */
  get liveTick(): number {
    return this.furthest;
  }

  /** The oldest tick the buffer can still reach. */
  get startTick(): number {
    return this.checkpoints.length > 0 ? this.checkpoints[0].tick : this.furthest;
  }

  get byteLength(): number {
    return this.bytes;
  }

  /** One tick, carrying whatever you did at this moment the first time round. */
  step(sim: Sim): void {
    this.drain(sim);
    sim.tick();
    if (this.until >= 0) {
      // Caught up with the present; from here the ticks are new again.
      if (sim.world.tick >= this.until) this.until = -1;
      return;
    }
    this.furthest = sim.world.tick;
    this.capture(sim.world);
  }

  /** Apply something you did, and remember when you did it. */
  act(sim: Sim, ev: LiveEvent): void {
    if (this.until >= 0) this.fork(sim);
    else this.drain(sim);
    this.events.push({ tick: sim.world.tick, ev: keep(ev) });
    this.cursor = this.events.length;
    apply(sim, ev);
  }

  /**
   * Stand at `tick`. The ticks after it are still the ones that happened, and
   * play forward from there.
   *
   * A tick outside the buffer clamps into it rather than failing: dragging a
   * playhead past the end of what is kept should land on the oldest thing kept,
   * which is the useful reading of "as far back as you can go".
   *
   * Returns the tick to run forward to, or -1 when there is nothing to do. The
   * *caller* does that running, a frame's worth at a time, because landing
   * between checkpoints means replaying up to ten simulated seconds -- 35 ms in
   * a default world but well over half a second at 300 creatures, which is a
   * visible lurch in the middle of a drag rather than a seek.
   *
   * Seeking forward from where we already stand needs no checkpoint reloaded at
   * all: the simulation only runs forwards, so that direction is just ticks.
   */
  seek(sim: Sim, tick: number): number {
    if (this.checkpoints.length === 0) return -1;
    const target = Math.min(Math.max(tick, this.startTick), this.furthest);
    if (target >= this.furthest) return this.goLive(sim);
    const c = this.checkpointAt(target);
    if (!c) return -1;
    this.until = this.furthest;
    if (sim.world.tick > target || sim.world.tick < c.tick) this.restore(sim, c);
    return target;
  }

  /**
   * Abandon a replay and head back to the present. Returns the tick to run
   * forward to, on the same terms as `seek`, or -1 if this already is the
   * present. `step` ends the replay when it arrives.
   */
  goLive(sim: Sim): number {
    if (this.until < 0) return -1;
    const target = this.until;
    const c = this.checkpointAt(target);
    if (!c) {
      this.until = -1;
      return -1;
    }
    // Forward from here is cheaper than reloading, whenever we are not already
    // past the last checkpoint.
    if (sim.world.tick < c.tick) this.restore(sim, c);
    return target;
  }

  /** Forget everything: this is a different world now. */
  reset(w: World): void {
    this.checkpoints = [];
    this.events = [];
    this.cursor = 0;
    this.bytes = 0;
    this.until = -1;
    this.furthest = w.tick;
  }

  private capture(w: World): void {
    const last = this.checkpoints[this.checkpoints.length - 1];
    if (last && w.tick - last.tick < EVERY_TICKS) return;

    let buf: ArrayBuffer;
    try {
      buf = saveWorld(w);
    } catch {
      // No room for one more world. Giving up the oldest slice of the past is
      // survivable; letting the failure escape is not -- it would come out of
      // the middle of a tick and take the simulation with it, and a rewind
      // buffer is not worth a stopped world. The next attempt is 600 ticks
      // away, which is throttle enough.
      if (this.checkpoints.length > 1) this.bytes -= this.checkpoints.shift()!.buf.byteLength;
      return;
    }
    this.checkpoints.push({ tick: w.tick, events: this.events.length, live: liveOf(w.cfg), buf });
    this.bytes += buf.byteLength;
    this.prune();
  }

  private restore(sim: Sim, c: Checkpoint): void {
    loadIntoWorld(c.buf, sim.world);
    applyLive(sim.world.cfg, c.live);
    this.cursor = c.events;
  }

  /** Everything you did that this moment has now reached. */
  private drain(sim: Sim): void {
    const tick = sim.world.tick;
    while (this.cursor < this.events.length && this.events[this.cursor].tick <= tick) {
      apply(sim, this.events[this.cursor++].ev);
    }
  }

  /** The last checkpoint at or before `tick`; the oldest if none is. */
  private checkpointAt(tick: number): Checkpoint | null {
    if (this.checkpoints.length === 0) return null;
    let best = this.checkpoints[0];
    for (const c of this.checkpoints) if (c.tick <= tick) best = c;
    return best;
  }

  /**
   * You acted in the middle of a replay, so the recorded future is not the
   * future any more. Drop it -- both the ticks that were checkpointed and the
   * events that had not been reached yet.
   */
  private fork(sim: Sim): void {
    const now = sim.world.tick;
    this.until = -1;
    this.furthest = now;
    this.events.length = this.cursor;
    while (this.checkpoints.length > 0 && this.checkpoints[this.checkpoints.length - 1].tick > now) {
      this.bytes -= this.checkpoints.pop()!.buf.byteLength;
    }
  }

  private prune(): void {
    while (this.bytes > MAX_BYTES && this.checkpoints.length > 1) {
      this.bytes -= this.checkpoints.shift()!.buf.byteLength;
    }
    // An event older than the oldest checkpoint can never be replayed again,
    // and keeping it would grow the log without bound over a long session.
    const gone = this.checkpoints.length > 0 ? this.checkpoints[0].events : 0;
    if (gone <= 0) return;
    this.events.splice(0, gone);
    this.cursor = Math.max(0, this.cursor - gone);
    for (const c of this.checkpoints) c.events -= gone;
  }
}

function apply(sim: Sim, ev: LiveEvent): void {
  if (ev.t === 'sprinkle') sim.sprinkle(ev.x, ev.y, ev.n, ev.spread);
  else applyLive(sim.world.cfg, ev.live);
}

/**
 * The copy that goes in the log.
 *
 * A slider hands over the control panel's own state object, which it then keeps
 * mutating; storing that reference would give every recorded config change the
 * values of the most recent one, and a replay would run under settings that had
 * not been chosen yet.
 */
function keep(ev: LiveEvent): LiveEvent {
  return ev.t === 'config' ? { t: 'config', live: { ...ev.live } } : ev;
}

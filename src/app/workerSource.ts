/**
 * A world simulated in a worker, mirrored into a shadow `World` here.
 *
 * Buffers ping-pong: the page owns a small pool, hands one to the worker with
 * each frame request, and gets it back filled. Nothing allocates after startup,
 * and if the page is busy it simply has not returned a buffer, so the worker
 * carries on simulating rather than piling up frames nobody will draw.
 */

import type { Config } from '../config.ts';
import { createWorld } from '../sim/types.ts';
import type { World } from '../sim/types.ts';
import { allocPacket, applyPacket, planPacket } from '../worker/packet.ts';
import type { PacketPlan } from '../worker/packet.ts';
import type { FromWorker, ToWorker } from '../worker/protocol.ts';
import { applyLive } from './live.ts';
import type { LiveConfig } from './live.ts';
import type { Source } from './source.ts';

/** Two in flight and one being drawn is enough to never wait on the worker. */
const POOL = 3;

export class WorkerSource implements Source {
  readonly world: World;
  readonly canSeek = true;
  private readonly plan: PacketPlan;
  private readonly free: ArrayBuffer[] = [];
  private rate = 0;
  private busy = false;
  private past = false;
  private live = 0;
  private start = 0;

  private constructor(
    private readonly worker: Worker,
    cfg: Config,
  ) {
    this.world = createWorld(cfg);
    this.plan = planPacket(this.world);
    for (let i = 0; i < POOL; i++) this.free.push(allocPacket(this.plan));

    this.worker.onmessage = (e: MessageEvent<FromWorker>) => {
      const msg = e.data;
      if (msg.t === 'frame') {
        const meta = applyPacket(this.world, this.plan, msg.buf);
        this.rate = meta.ticksPerSec;
        this.busy = meta.seeking;
        this.past = meta.replaying;
        this.live = meta.liveTick;
        this.start = meta.historyStart;
        this.free.push(msg.buf);
      } else if (msg.t === 'error') {
        console.error(`simulation worker: ${msg.message}`);
      }
    };
  }

  /**
   * Start a worker and wait for it to have a world.
   *
   * The shadow world cannot be built until the config is settled, because pool
   * geometry derives from it -- so the page waits for `ready` rather than
   * guessing.
   */
  static async start(cfg: Config, opts: { bootstrap: boolean; save?: ArrayBuffer }): Promise<WorkerSource> {
    const worker = new Worker(new URL('../worker/sim.worker.ts', import.meta.url), {
      type: 'module',
    });
    const ready = new Promise<Config>((resolve, reject) => {
      worker.onmessage = (e: MessageEvent<FromWorker>) => {
        if (e.data.t === 'ready') resolve(e.data.cfg);
        else if (e.data.t === 'error') reject(new Error(e.data.message));
      };
      worker.onerror = (e) => reject(new Error(e.message || 'worker failed to start'));
    });
    // Not transferred: the page keeps its copy of a checkpoint so that
    // scrubbing backwards inside one does not have to re-fetch it.
    worker.postMessage({ t: 'init', cfg, bootstrap: opts.bootstrap, save: opts.save ?? null } satisfies ToWorker);
    return new WorkerSource(worker, await ready);
  }

  get seeking(): boolean {
    return this.busy;
  }

  get ticksPerSec(): number {
    return this.rate;
  }

  // The rewind buffer lives in the worker, so these are last frame's answers.
  // A frame of lag on a label is not worth a request/response protocol.
  get replaying(): boolean {
    return this.past;
  }

  get liveTick(): number {
    return this.live;
  }

  get historyStart(): number {
    return this.start;
  }

  frame(): void {
    const buf = this.free.pop();
    if (!buf) return; // still waiting on the worker; draw the state we have
    this.send({ t: 'frame', buf }, [buf]);
  }

  setPaused(paused: boolean): void {
    this.send({ t: 'paused', paused });
  }

  setSpeed(speed: number): void {
    this.send({ t: 'speed', speed });
  }

  setConfig(live: LiveConfig): void {
    // Applied here too, so anything on this side reading `cfg` sees the value
    // the slider shows rather than the value from a frame ago.
    applyLive(this.world.cfg, live);
    this.send({ t: 'config', live });
  }

  sprinkle(x: number, y: number, n: number, spread: number): void {
    // Has to round-trip: spawning food draws from the world's event RNG, and
    // there is exactly one of those.
    this.send({ t: 'sprinkle', x, y, n, spread });
  }

  load(save: ArrayBuffer): void {
    this.busy = true;
    this.send({ t: 'load', save });
  }

  runTo(tick: number): void {
    this.busy = true;
    this.send({ t: 'runTo', tick });
  }

  seek(tick: number): void {
    // Optimistic: dragging the playhead should look like it took immediately,
    // not one frame later. The worker's answer overwrites this either way.
    this.past = tick < this.live;
    this.send({ t: 'seek', tick });
  }

  goLive(): void {
    this.past = false;
    this.send({ t: 'live' });
  }

  private send(msg: ToWorker, transfer: Transferable[] = []): void {
    this.worker.postMessage(msg, transfer);
  }
}

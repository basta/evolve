/**
 * The worker's message handling, driven the way the page drives it.
 *
 * `sim.worker.ts` is the one file the unit tests otherwise cannot reach: it
 * only ever runs inside a `Worker`, so the wiring between a button on the page
 * and the rewind buffer in the worker is exactly the sort of thing that gets
 * refactored into a no-op without a single test going red. Standing in a fake
 * `self` and posting real messages at it costs about a second and covers that.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { configWith } from '../src/config.ts';
import type { Config } from '../src/config.ts';
import { createWorld } from '../src/sim/types.ts';
import type { World } from '../src/sim/types.ts';
import { allocPacket, applyPacket, planPacket } from '../src/worker/packet.ts';
import type { PacketMeta, PacketPlan } from '../src/worker/packet.ts';
import type { FromWorker, ToWorker } from '../src/worker/protocol.ts';

interface FakeScope {
  postMessage(msg: unknown, transfer?: unknown[]): void;
  onmessage: ((e: { data: ToWorker }) => void) | null;
}

const cfg = (): Config =>
  configWith({
    world: { width: 1200, height: 800, maxCreatures: 24, minPopulation: 8, seed: 77 },
    food: { cap: 400, ratePerSecond: 12 },
  });

const sent: FromWorker[] = [];
let scope: FakeScope;

beforeAll(async () => {
  scope = {
    postMessage: (msg) => void sent.push(msg as FromWorker),
    onmessage: null,
  };
  // The module reads `self` as it loads, so it has to exist first -- and the
  // import has to be dynamic for that ordering to be possible at all.
  (globalThis as unknown as { self: FakeScope }).self = scope;
  await import('../src/worker/sim.worker.ts');
});

function send(msg: ToWorker, transfer: unknown[] = []): void {
  void transfer;
  scope.onmessage!({ data: msg });
}

/** One display frame: hand the worker a buffer, get the world back in it. */
function frame(shadow: World, plan: PacketPlan, buf: ArrayBuffer): PacketMeta {
  sent.length = 0;
  send({ t: 'frame', buf });
  const reply = sent.find((m) => m.t === 'frame');
  expect(reply, 'worker answered the frame').toBeDefined();
  return applyPacket(shadow, plan, buf);
}

describe('simulation worker', () => {
  it('boots, runs, rewinds and comes back', () => {
    const shadow = createWorld(cfg());
    const plan = planPacket(shadow);
    const buf = allocPacket(plan);

    sent.length = 0;
    send({ t: 'init', cfg: cfg(), bootstrap: true, save: null });
    expect(sent.some((m) => m.t === 'ready')).toBe(true);
    expect(sent.some((m) => m.t === 'error')).toBe(false);

    // Fast-forward to a world with a past. Each frame runs whatever fits in the
    // worker's own time budget, which is the same thing that happens in the
    // browser when the speed buttons are pushed up.
    send({ t: 'speed', speed: 4000 });
    let meta = frame(shadow, plan, buf);
    for (let i = 0; i < 200 && meta.liveTick < 2000; i++) meta = frame(shadow, plan, buf);
    expect(meta.liveTick).toBeGreaterThan(1200);
    expect(meta.replaying).toBe(false);
    expect(shadow.tick).toBe(meta.liveTick);

    const present = meta.liveTick;
    send({ t: 'seek', tick: present - 900 });
    meta = frame(shadow, plan, buf);
    expect(meta.replaying).toBe(true);
    // Behind the present, not before the buffer starts, and still moving.
    expect(shadow.tick).toBeLessThan(present);
    expect(shadow.tick).toBeGreaterThanOrEqual(meta.historyStart);
    expect(meta.liveTick).toBe(present);

    // Catching up is spread over frames rather than done inside the message,
    // so returning to the present takes a few of them.
    send({ t: 'live' });
    for (let i = 0; i < 200 && meta.replaying; i++) meta = frame(shadow, plan, buf);
    expect(meta.replaying).toBe(false);
    expect(shadow.tick).toBeGreaterThanOrEqual(present);
  });

  it('reports a bad message instead of dying on it', () => {
    sent.length = 0;
    // A save file this is not; the worker has to survive being handed one.
    send({ t: 'load', save: new ArrayBuffer(8) });
    expect(sent.some((m) => m.t === 'error')).toBe(true);
  });
});

/**
 * Messages between the page and the simulation worker.
 *
 * Frames are *pulled*, not pushed: the page sends an empty buffer back with
 * each request and the worker fills it. That gives backpressure for free -- if
 * the page falls behind it simply has not returned a buffer, so the worker
 * keeps simulating and skips emitting rather than queueing frames the page will
 * never draw.
 */

import type { Config } from '../config.ts';
import type { LiveConfig } from '../app/live.ts';

export type ToWorker =
  | { t: 'init'; cfg: Config; bootstrap: boolean; save: ArrayBuffer | null }
  /** Hand back a buffer to fill; the worker replies with a `frame`. */
  | { t: 'frame'; buf: ArrayBuffer }
  | { t: 'paused'; paused: boolean }
  | { t: 'speed'; speed: number }
  | { t: 'config'; live: LiveConfig }
  | { t: 'sprinkle'; x: number; y: number; n: number; spread: number }
  | { t: 'load'; save: ArrayBuffer }
  /** Simulate forward to this tick as fast as possible. */
  | { t: 'runTo'; tick: number }
  /** Stand at this tick in the rewind buffer; the past plays on from there. */
  | { t: 'seek'; tick: number }
  /** Abandon a replay; stand in the present. */
  | { t: 'live' };

export type FromWorker =
  | { t: 'ready'; cfg: Config }
  | { t: 'frame'; buf: ArrayBuffer }
  | { t: 'error'; message: string };

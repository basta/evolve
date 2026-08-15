/**
 * What a timeline plots.
 *
 * Two things want the same graph. A finished headless run has its whole
 * trajectory on disk in a manifest; the world in front of you has its recent
 * past in the rewind buffer, still being written, sliding forward as the buffer
 * drops what it can no longer reach. Both are a window of ticks with a few
 * series measured over it, so both go behind one interface and there is one
 * timeline rather than two that drift apart.
 *
 * Everything here is a *measurement of* the population and never an input to
 * it. Nothing in `src/sim` can see any of it.
 */

import type { RunManifest } from '../headless/manifest.ts';
import type { Snapshot } from '../sim/stats.ts';

export interface TimelineModel {
  /** The window: leftmost and rightmost tick the graph covers. */
  readonly start: number;
  readonly end: number;
  /** Sample ticks, ascending, and one array per series in step with them. */
  readonly ticks: number[];
  readonly series: Record<string, number[]>;
  /** Ticks that land without replaying anything, drawn along the bottom. */
  readonly checkpoints: number[];
  /** Bumped whenever the data changes, so the graph recomputes only then. */
  readonly version: number;
}

/** A recorded run: fixed, complete, and read straight out of the manifest. */
export class RunModel implements TimelineModel {
  readonly start = 0;
  readonly version = 0;
  readonly ticks: number[];
  readonly series: Record<string, number[]>;
  readonly checkpoints: number[];
  readonly end: number;

  constructor(manifest: RunManifest) {
    this.end = manifest.ticks;
    this.ticks = manifest.series.tick ?? [];
    this.series = manifest.series;
    this.checkpoints = manifest.checkpoints.map((c) => c.tick);
  }
}

/** The series a live world plots. A manifest names its own; this one has to
 *  choose, and these are the six the run timeline offers. */
const KEYS = ['pop', 'meanSpeed', 'meanApproach', 'maxGen', 'meanCells', 'fracSensing'] as const;

/**
 * Above this many samples the oldest half are thinned rather than dropped.
 *
 * The window can be eighteen simulated minutes wide, which at one sample every
 * 160 ms of wall clock is thousands of points per series -- more than a graph
 * a few hundred pixels wide can show, and enough to make redrawing it cost
 * something. Thinning keeps the whole span visible at half the resolution,
 * which is the right trade for a shape you are reading rather than measuring.
 */
const MAX_SAMPLES = 3000;

/** The world in front of you, sampled as it runs. */
export class LiveModel implements TimelineModel {
  ticks: number[] = [];
  series: Record<string, number[]> = {};
  /** Always empty: everything inside the rewind buffer lands in a few tens of
   *  milliseconds, so there is no such thing as a cheaper tick to mark. */
  readonly checkpoints: number[] = [];
  version = 0;
  private lo = 0;
  private hi = 0;

  constructor() {
    for (const k of KEYS) this.series[k] = [];
  }

  get start(): number {
    return this.lo;
  }

  get end(): number {
    return this.hi;
  }

  /**
   * Take a reading, and reconcile the graph with what the buffer still holds.
   *
   * `start` is the oldest tick the rewind buffer can reach and `live` is the
   * present. Both move: the first forward as old checkpoints are dropped, the
   * second *backward* when acting during a replay forks the run, which is when
   * a plotted future stops having happened and has to come off the graph.
   */
  sample(snap: Snapshot, start: number, live: number): void {
    this.trim(start, live);
    const last = this.ticks[this.ticks.length - 1];
    // Watching the past: these ticks are already on the graph, and plotting
    // them again would draw the same run twice.
    if (last === undefined || snap.tick > last) {
      this.ticks.push(snap.tick);
      for (const k of KEYS) this.series[k].push(snap[k]);
      if (this.ticks.length > MAX_SAMPLES) this.thin();
    }
    this.lo = start;
    this.hi = Math.max(live, snap.tick);
    this.version++;
  }

  private trim(start: number, live: number): void {
    let drop = 0;
    while (drop < this.ticks.length && this.ticks[drop] < start) drop++;
    if (drop > 0) this.cut((a) => a.splice(0, drop));

    let keep = this.ticks.length;
    while (keep > 0 && this.ticks[keep - 1] > live) keep--;
    if (keep < this.ticks.length) this.cut((a) => (a.length = keep));
  }

  /** Every other sample, so the span survives and the point count halves. */
  private thin(): void {
    const half = (a: number[]): number[] => a.filter((_, i) => i % 2 === 0);
    this.ticks = half(this.ticks);
    for (const k of KEYS) this.series[k] = half(this.series[k]);
  }

  private cut(op: (a: number[]) => void): void {
    op(this.ticks);
    for (const k of KEYS) op(this.series[k]);
  }
}

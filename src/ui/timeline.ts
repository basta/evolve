/**
 * The run timeline: a graph of the whole recorded run, and a playhead you can
 * drag along it.
 *
 * Everything plotted here is a *measurement of* the population, never an input
 * to it. In particular the shaded change band is not a fitness score and
 * nothing in `src/sim` can see it -- it exists so a human can find the ticks
 * where something was happening, in a run too long to watch. It is the mean
 * absolute z-scored first difference across the selected series: high where
 * several measures are moving at once, flat where the world has settled.
 *
 * Series are each normalised to their own range over the run, so their shapes
 * can be compared at all; the hover readout gives the real numbers back.
 */

import type { RunManifest } from '../headless/manifest.ts';

interface SeriesSpec {
  key: string;
  label: string;
  color: string;
  on: boolean;
}

const SERIES: SeriesSpec[] = [
  { key: 'pop', label: 'pop', color: '#56d8e0', on: true },
  { key: 'meanSpeed', label: 'speed', color: '#f2789f', on: true },
  { key: 'meanApproach', label: 'approach', color: '#ffb454', on: true },
  { key: 'maxGen', label: 'gen', color: '#9fb3c8', on: false },
  { key: 'meanCells', label: 'cells', color: '#7ee787', on: false },
  { key: 'fracSensing', label: 'sensing', color: '#b392f0', on: false },
];

const HEIGHT = 86;

export class Timeline {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly readout: HTMLElement;
  private readonly series: SeriesSpec[];
  private readonly ticks: number[];
  private band: number[] = [];
  private playhead = 0;
  private dragging = false;

  constructor(
    root: HTMLElement,
    private readonly manifest: RunManifest,
    private readonly onSeek: (tick: number) => void,
  ) {
    this.series = SERIES.filter((s) => manifest.series[s.key]?.length).map((s) => ({ ...s }));
    this.ticks = manifest.series.tick ?? [];

    root.replaceChildren();
    const bar = document.createElement('div');
    bar.className = 'row';
    for (const s of this.series) {
      const b = document.createElement('button');
      b.textContent = s.label;
      b.style.color = s.color;
      b.classList.toggle('on', s.on);
      b.addEventListener('click', () => {
        s.on = !s.on;
        b.classList.toggle('on', s.on);
        this.recomputeBand();
        this.draw();
      });
      bar.append(b);
    }
    this.readout = document.createElement('span');
    this.readout.className = 'readout';
    bar.append(this.readout);
    root.append(bar);

    this.canvas = document.createElement('canvas');
    this.canvas.className = 'graph';
    this.ctx = this.canvas.getContext('2d')!;
    root.append(this.canvas);

    this.canvas.addEventListener('pointerdown', (e) => {
      this.dragging = true;
      this.canvas.setPointerCapture(e.pointerId);
      this.seekTo(e.offsetX);
    });
    this.canvas.addEventListener('pointermove', (e) => {
      this.hover(e.offsetX);
      if (this.dragging) this.seekTo(e.offsetX);
    });
    const end = (e: PointerEvent): void => {
      this.dragging = false;
      if (this.canvas.hasPointerCapture(e.pointerId)) this.canvas.releasePointerCapture(e.pointerId);
    };
    this.canvas.addEventListener('pointerup', end);
    this.canvas.addEventListener('pointercancel', end);

    window.addEventListener('resize', () => this.resize());
    this.recomputeBand();
    this.resize();
  }

  /** Move the marker without seeking -- the sim calls this as it runs. */
  setPlayhead(tick: number): void {
    if (tick === this.playhead) return;
    this.playhead = tick;
    this.draw();
  }

  setStatus(text: string): void {
    this.readout.textContent = text;
  }

  private resize(): void {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const cssWidth = this.canvas.parentElement!.clientWidth;
    this.canvas.style.height = `${HEIGHT}px`;
    this.canvas.width = Math.max(1, Math.floor(cssWidth * dpr));
    this.canvas.height = Math.floor(HEIGHT * dpr);
    this.draw();
  }

  private xOf(tick: number): number {
    const span = this.manifest.ticks || 1;
    return (tick / span) * this.canvas.width;
  }

  private tickAt(offsetX: number): number {
    const dpr = this.canvas.width / this.canvas.clientWidth;
    const f = Math.min(1, Math.max(0, (offsetX * dpr) / this.canvas.width));
    return Math.round(f * this.manifest.ticks);
  }

  private seekTo(offsetX: number): void {
    this.onSeek(this.tickAt(offsetX));
  }

  private hover(offsetX: number): void {
    const tick = this.tickAt(offsetX);
    const i = nearestIndex(this.ticks, tick);
    if (i < 0) return;
    const parts = this.series
      .filter((s) => s.on)
      .map((s) => `${s.label} ${fmt(this.manifest.series[s.key][i])}`);
    this.setStatus(`t=${this.ticks[i].toLocaleString()}  ${parts.join('  ')}`);
  }

  /**
   * How much is changing here, across the selected measures.
   *
   * Z-scoring each series before differencing is what makes them commensurable:
   * population moves in tens and `meanApproach` in thousandths, so a raw
   * derivative would be a graph of population alone.
   */
  private recomputeBand(): void {
    const on = this.series.filter((s) => s.on);
    const n = this.ticks.length;
    this.band = new Array(n).fill(0);
    if (n < 3 || on.length === 0) return;

    for (const s of on) {
      const v = this.manifest.series[s.key];
      const sd = stddev(v);
      if (sd === 0) continue;
      for (let i = 1; i < n; i++) this.band[i] += Math.abs(v[i] - v[i - 1]) / sd;
    }
    this.band[0] = this.band[1] ?? 0;
    for (let i = 0; i < n; i++) this.band[i] /= on.length;

    // A single sample's derivative is mostly sampling noise; a short box filter
    // leaves the shape of the run without the hair.
    this.band = smooth(this.band, Math.max(1, Math.round(n / 160)));
    const peak = Math.max(...this.band, 1e-9);
    for (let i = 0; i < n; i++) this.band[i] /= peak;
  }

  private draw(): void {
    const ctx = this.ctx;
    const w = this.canvas.width;
    const h = this.canvas.height;
    ctx.clearRect(0, 0, w, h);
    if (this.ticks.length < 2) return;

    const dpr = h / HEIGHT;
    const pad = 4 * dpr;
    const plotH = h - pad * 2 - 6 * dpr;

    // The change band, behind everything.
    ctx.fillStyle = 'rgba(120, 160, 200, 0.16)';
    ctx.beginPath();
    ctx.moveTo(this.xOf(this.ticks[0]), h - 6 * dpr);
    for (let i = 0; i < this.ticks.length; i++) {
      ctx.lineTo(this.xOf(this.ticks[i]), h - 6 * dpr - this.band[i] * plotH);
    }
    ctx.lineTo(this.xOf(this.ticks[this.ticks.length - 1]), h - 6 * dpr);
    ctx.closePath();
    ctx.fill();

    for (const s of this.series) {
      if (!s.on) continue;
      const v = this.manifest.series[s.key];
      let lo = Infinity;
      let hi = -Infinity;
      for (const x of v) {
        if (x < lo) lo = x;
        if (x > hi) hi = x;
      }
      const span = hi - lo || 1;
      ctx.strokeStyle = s.color;
      ctx.lineWidth = 1.25 * dpr;
      ctx.beginPath();
      for (let i = 0; i < this.ticks.length; i++) {
        const y = h - 6 * dpr - ((v[i] - lo) / span) * plotH;
        if (i === 0) ctx.moveTo(this.xOf(this.ticks[i]), y);
        else ctx.lineTo(this.xOf(this.ticks[i]), y);
      }
      ctx.stroke();
    }

    // Checkpoints: the ticks that load instantly.
    ctx.fillStyle = 'rgba(86, 216, 224, 0.55)';
    for (const c of this.manifest.checkpoints) {
      ctx.fillRect(this.xOf(c.tick) - dpr, h - 5 * dpr, 2 * dpr, 5 * dpr);
    }

    const px = this.xOf(this.playhead);
    ctx.strokeStyle = '#e8f1ff';
    ctx.lineWidth = dpr;
    ctx.beginPath();
    ctx.moveTo(px, 0);
    ctx.lineTo(px, h);
    ctx.stroke();
  }
}

function stddev(v: number[]): number {
  let mean = 0;
  for (const x of v) mean += x;
  mean /= v.length || 1;
  let acc = 0;
  for (const x of v) acc += (x - mean) * (x - mean);
  return Math.sqrt(acc / (v.length || 1));
}

function smooth(v: number[], radius: number): number[] {
  if (radius < 1) return v;
  const out = new Array<number>(v.length);
  for (let i = 0; i < v.length; i++) {
    let acc = 0;
    let n = 0;
    for (let k = -radius; k <= radius; k++) {
      const j = i + k;
      if (j < 0 || j >= v.length) continue;
      acc += v[j];
      n++;
    }
    out[i] = acc / n;
  }
  return out;
}

function nearestIndex(ticks: number[], tick: number): number {
  if (ticks.length === 0) return -1;
  let lo = 0;
  let hi = ticks.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (ticks[mid] < tick) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0 && Math.abs(ticks[lo - 1] - tick) < Math.abs(ticks[lo] - tick)) return lo - 1;
  return lo;
}

function fmt(v: number): string {
  if (v === undefined) return '-';
  if (Math.abs(v) >= 100) return v.toFixed(0);
  if (Math.abs(v) >= 1) return v.toFixed(2);
  return v.toFixed(4);
}

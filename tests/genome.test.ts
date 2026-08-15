import { describe, expect, it } from 'vitest';
import { N_IN, N_OUT, N_WEIGHTS, configWith } from '../src/config.ts';
import { Rng } from '../src/core/rng.ts';
import { forward, mutateInto, randomGenome } from '../src/sim/genome.ts';
import { G, createWorld, scalarBase, weightBase } from '../src/sim/types.ts';
import type { World } from '../src/sim/types.ts';

function world(): World {
  return createWorld(configWith({ world: { maxCreatures: 8 } }));
}

const SCALARS: [keyof typeof G, 'freq' | 'amp' | 'phase' | 'steer' | 'repThreshold'][] = [
  ['freq', 'freq'],
  ['amp', 'amp'],
  ['phase', 'phase'],
  ['steer', 'steer'],
  ['repThreshold', 'repThreshold'],
];

describe('genome', () => {
  it('has the shape the brief specifies', () => {
    expect(N_IN).toBe(8);
    expect(N_OUT).toBe(10);
    expect(N_WEIGHTS).toBe(238);
  });

  it('evaluates without allocating a fresh output each call', () => {
    const w = world();
    randomGenome(w, 0, new Rng(1, 1));
    const input = new Float32Array(N_IN);
    const out1 = new Float32Array(N_OUT);
    const out2 = new Float32Array(N_OUT);
    input[0] = 0.5;
    forward(w, 0, input, out1);
    forward(w, 0, input, out2);
    expect([...out1]).toEqual([...out2]);
  });

  it('produces different outputs for different inputs', () => {
    const w = world();
    randomGenome(w, 0, new Rng(9, 1));
    const a = new Float32Array(N_IN);
    const b = new Float32Array(N_IN);
    b[3] = 1;
    b[5] = 0.8;
    const oa = new Float32Array(N_OUT);
    const ob = new Float32Array(N_OUT);
    forward(w, 0, a, oa);
    forward(w, 0, b, ob);
    expect([...oa]).not.toEqual([...ob]);
  });

  it('keeps every scalar gene inside its configured range, over 400 mutations', () => {
    const w = world();
    const cfg = w.cfg;
    const rng = new Rng(4242, 2);
    randomGenome(w, 0, rng);
    for (let i = 0; i < 400; i++) {
      mutateInto(w, i % 2, (i + 1) % 2, rng);
      const sb = scalarBase((i + 1) % 2);
      for (const [key, cfgKey] of SCALARS) {
        const [lo, hi] = cfg.genome[cfgKey];
        // Genes are clamped as doubles and stored as float32, so a value
        // clamped exactly to a bound can land an ulp outside it.
        const eps = Math.max(Math.abs(lo), Math.abs(hi)) * 1e-6;
        expect(w.scalars[sb + G[key]]).toBeGreaterThanOrEqual(lo - eps);
        expect(w.scalars[sb + G[key]]).toBeLessThanOrEqual(hi + eps);
      }
      const steps = w.scalars[sb + G.maxSteps];
      expect(Number.isInteger(steps)).toBe(true);
      expect(steps).toBeGreaterThanOrEqual(cfg.genome.maxSteps[0]);
      expect(steps).toBeLessThanOrEqual(cfg.genome.maxSteps[1]);
      const hue = w.scalars[sb + G.hue];
      expect(hue).toBeGreaterThanOrEqual(0);
      expect(hue).toBeLessThan(360);
    }
  });

  it('drifts hue gently, so clades stay recognisable across generations', () => {
    const w = world();
    const rng = new Rng(11, 4);
    randomGenome(w, 0, rng);
    let prev = w.scalars[scalarBase(0) + G.hue];
    let maxStep = 0;
    for (let i = 0; i < 200; i++) {
      mutateInto(w, i % 2, (i + 1) % 2, rng);
      const hue = w.scalars[scalarBase((i + 1) % 2) + G.hue];
      let d = Math.abs(hue - prev);
      if (d > 180) d = 360 - d;
      maxStep = Math.max(maxStep, d);
      prev = hue;
    }
    // A few sigma of the 7-degree drift, not a jump to an unrelated colour.
    expect(maxStep).toBeLessThan(35);
  });

  it('changes more weights at a higher mutation rate', () => {
    const count = (rate: number): number => {
      const w = createWorld(configWith({ world: { maxCreatures: 4 }, mutation: { rate } }));
      randomGenome(w, 0, new Rng(5, 5));
      mutateInto(w, 0, 1, new Rng(6, 6));
      let n = 0;
      for (let i = 0; i < N_WEIGHTS; i++) {
        if (w.weights[weightBase(0) + i] !== w.weights[weightBase(1) + i]) n++;
      }
      return n;
    };
    expect(count(0.2)).toBeLessThan(count(1));
    expect(count(1)).toBeLessThan(count(3));
  });

  it('mutates a copy without touching the parent', () => {
    const w = world();
    randomGenome(w, 0, new Rng(3, 3));
    const before = w.weights.slice(weightBase(0), weightBase(0) + N_WEIGHTS);
    mutateInto(w, 0, 1, new Rng(4, 4));
    const after = w.weights.slice(weightBase(0), weightBase(0) + N_WEIGHTS);
    expect([...after]).toEqual([...before]);
  });
});

describe('rng', () => {
  it('is a pure function of its coordinates, not a mutable stream', () => {
    const a = new Rng(7, 1);
    const b = new Rng(7, 1);
    const first = Array.from({ length: 20 }, () => a.next());
    const second = Array.from({ length: 20 }, () => b.next());
    expect(first).toEqual(second);
  });

  it('gives independent streams from the same seed', () => {
    const a = new Rng(7, 1);
    const b = new Rng(7, 2);
    expect(a.next()).not.toBe(b.next());
  });

  it('produces uniform values in [0,1) and a plausible normal', () => {
    const rng = new Rng(99, 0);
    let min = 1;
    let max = 0;
    let sum = 0;
    const N = 20000;
    for (let i = 0; i < N; i++) {
      const v = rng.next();
      min = Math.min(min, v);
      max = Math.max(max, v);
      sum += v;
    }
    expect(min).toBeGreaterThanOrEqual(0);
    expect(max).toBeLessThan(1);
    expect(sum / N).toBeCloseTo(0.5, 1);

    let gsum = 0;
    let gsq = 0;
    for (let i = 0; i < N; i++) {
      const g = rng.gauss();
      gsum += g;
      gsq += g * g;
    }
    expect(gsum / N).toBeCloseTo(0, 1);
    expect(gsq / N).toBeCloseTo(1, 1);
  });
});

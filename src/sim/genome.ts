/**
 * The genome: an 8 -> 12 (tanh) -> 10 MLP plus seven scalar genes.
 *
 * The network is not a controller. It is a *gene regulatory network*: the same
 * 238 numbers run inside every cell during development and decide whether that
 * cell divides, in which direction, what it becomes, and what chemical signal
 * it hands its daughter. A body is whatever fixed point that recursion reaches.
 *
 * That indirection is the point. A single weight change is re-executed by every
 * cell at every growth step, so it can add an entire limb -- muscles, springs
 * and all -- rather than nudging one coordinate.
 */

import type { Config } from '../config.ts';
import { N_HID, N_IN, N_OUT, N_WEIGHTS } from '../config.ts';
import type { Rng } from '../core/rng.ts';
import { G, scalarBase, weightBase } from './types.ts';
import type { World } from './types.ts';

/** Offsets within a genome's weight block. */
const W1 = 0; // [N_HID][N_IN]
const B1 = W1 + N_HID * N_IN;
const W2 = B1 + N_HID; // [N_OUT][N_HID]
const B2 = W2 + N_OUT * N_HID;

/** Output slots, in the order the brief defines them. */
export const OUT = {
  divide: 0,
  dirX: 1,
  dirY: 2,
  typeStructure: 3,
  typeMuscle: 4,
  typeMouth: 5,
  typeSensor: 6,
  chemA: 7,
  chemB: 8,
  chemC: 9,
} as const;

/** Reused across every GRN evaluation; development is single-threaded per world. */
const hidden = new Float32Array(N_HID);

/**
 * Evaluate the GRN. `input` must have N_IN entries, `output` N_OUT; neither is
 * allocated here.
 */
export function forward(
  w: World,
  slot: number,
  input: Float32Array,
  output: Float32Array,
): void {
  const wt = w.weights;
  const base = weightBase(slot);

  for (let j = 0; j < N_HID; j++) {
    let sum = wt[base + B1 + j];
    const row = base + W1 + j * N_IN;
    for (let i = 0; i < N_IN; i++) sum += wt[row + i] * input[i];
    hidden[j] = Math.tanh(sum);
  }
  for (let k = 0; k < N_OUT; k++) {
    let sum = wt[base + B2 + k];
    const row = base + W2 + k * N_HID;
    for (let j = 0; j < N_HID; j++) sum += wt[row + j] * hidden[j];
    output[k] = sum; // raw; the caller applies its own priors
  }
}

/**
 * Write a genome into a slot verbatim.
 *
 * The third and last way a genome may be written -- alongside a fresh draw and
 * a mutation -- and the one that copies rather than invents. Keeping all three
 * in this file is what stops a fourth from appearing somewhere else and
 * drifting.
 */
export function setGenome(
  w: World,
  slot: number,
  weights: Float32Array,
  scalars: Float32Array,
): void {
  w.weights.set(weights, weightBase(slot));
  w.scalars.set(scalars, scalarBase(slot));
}

export function randomGenome(w: World, slot: number, rng: Rng): void {
  const cfg = w.cfg;
  const wt = w.weights;
  const base = weightBase(slot);
  const scale = cfg.genome.weightScale;
  for (let i = 0; i < N_WEIGHTS; i++) wt[base + i] = rng.gauss() * scale;

  const g = cfg.genome;
  const sb = scalarBase(slot);
  const s = w.scalars;
  s[sb + G.freq] = rng.range(g.freq[0], g.freq[1]);
  s[sb + G.amp] = rng.range(g.amp[0], g.amp[1]);
  s[sb + G.phase] = rng.range(g.phase[0], g.phase[1]);
  s[sb + G.steer] = rng.range(g.steer[0], g.steer[1]);
  s[sb + G.repThreshold] = rng.range(g.repThreshold[0], g.repThreshold[1]);
  s[sb + G.maxSteps] = Math.round(rng.range(g.maxSteps[0], g.maxSteps[1]));
  s[sb + G.hue] = rng.range(0, 360);
}

/**
 * Copy a genome from one slot to another with mutation.
 *
 * Most mutations are small nudges. A small fraction are "homeotic jolts" at
 * triple sigma -- the kind of change that reorganises a body plan rather than
 * refining it. Both rates scale with the global mutation slider.
 */
export function mutateInto(
  w: World,
  src: number,
  dst: number,
  rng: Rng,
  cfg: Config = w.cfg,
): void {
  const m = cfg.mutation;
  const rate = m.rate;
  const wt = w.weights;
  const sb = weightBase(src);
  const db = weightBase(dst);
  const pJolt = m.joltProb * rate;
  const pWeight = pJolt + m.weightProb * rate;

  for (let i = 0; i < N_WEIGHTS; i++) {
    let v = wt[sb + i];
    const r = rng.next();
    if (r < pJolt) v += rng.gauss() * m.weightSigma * m.joltSigma;
    else if (r < pWeight) v += rng.gauss() * m.weightSigma;
    wt[db + i] = v;
  }

  const g = cfg.genome;
  const s = w.scalars;
  const ss = scalarBase(src);
  const ds = scalarBase(dst);
  const nudge = (idx: number, range: [number, number]) => {
    const span = range[1] - range[0];
    const v = s[ss + idx] + rng.gauss() * m.scalarSigma * rate * span;
    s[ds + idx] = clamp(v, range[0], range[1]);
  };
  nudge(G.freq, g.freq);
  nudge(G.amp, g.amp);
  nudge(G.phase, g.phase);
  nudge(G.steer, g.steer);
  nudge(G.repThreshold, g.repThreshold);

  // maxSteps is an integer count of growth iterations: nudging it continuously
  // would mostly do nothing, so it steps.
  let steps = s[ss + G.maxSteps];
  if (rng.next() < m.maxStepsProb * rate) steps += rng.next() < 0.5 ? -1 : 1;
  s[ds + G.maxSteps] = clamp(Math.round(steps), g.maxSteps[0], g.maxSteps[1]);

  // Hue is inert -- nothing reads it but the renderer. It drifts so that clades
  // become visible as colour families on screen.
  let hue = s[ss + G.hue] + rng.gauss() * m.hueDrift * rate;
  hue %= 360;
  if (hue < 0) hue += 360;
  s[ds + G.hue] = hue;
}

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** Squash a raw output into 0..1 for use as a chemical concentration. */
export function squash01(v: number): number {
  return 0.5 * (Math.tanh(v) + 1);
}

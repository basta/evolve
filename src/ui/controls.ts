/**
 * Pause, speed, and the live sliders.
 *
 * Speed multiplies *sim ticks per frame*, not the timestep: at 16x the world
 * takes 16 identical fixed-size steps between frames, so physics is bit-for-bit
 * the same as at 1x and only the wall-clock pacing differs. Anything else would
 * make the fast-forward button quietly a different simulation.
 *
 * Which is why the achieved rate is displayed next to the buttons. Asking for
 * 64x and getting 5.3x is not a slower simulation, it is the same simulation
 * arriving later -- but there is no way to tell by looking at the world, and
 * without a readout you cannot know whether a number you picked did anything.
 *
 * The second row is the cost of being alive, per cell per tick. It sits here
 * rather than in a config file because the balance between what a muscle costs
 * and what a mouth costs is what decides whether a world evolves swimmers or
 * sessile blobs, and that is worth being able to move while watching.
 *
 * The third row picks the skin, and is the one control here that changes
 * nothing in the world -- it never reaches the source, and the simulation runs
 * identically whichever is chosen. It sits with the others because it is a knob
 * you turn while watching.
 */

import { SKIN_BLURBS, SKIN_KEYS, SKIN_LABELS } from '../render/skins/index.ts';

export interface ControlState {
  paused: boolean;
  speed: number;
  foodRate: number;
  mutationRate: number;
  /** Per cell of a dead creature. 0 by default -- see config.ts for why. */
  decomposeProb: number;
  /** Per-tick running cost of any cell, and the organ surcharges on top. */
  cellCost: number;
  muscleCost: number;
  mouthCost: number;
  sensorCost: number;
}

const SPEEDS = [1, 4, 16, 32, 64, 10000];

/** Below this fraction of the requested speed, the readout says so. */
const LAGGING = 0.9;

export interface ControlInitial {
  foodRate: number;
  mutationRate: number;
  decomposeProb: number;
  cellCost: number;
  muscleCost: number;
  mouthCost: number;
  sensorCost: number;
}

export class Controls {
  readonly state: ControlState;
  private readonly rate: HTMLElement;
  private readonly skinRow: HTMLElement;

  constructor(
    root: HTMLElement,
    initial: ControlInitial,
    private readonly onChange: (s: ControlState) => void,
    skin?: { initial: string; onPick: (key: string) => void },
  ) {
    this.state = { paused: false, speed: 1, ...initial };
    root.replaceChildren();

    const top = row(root);
    const bottom = row(root);
    this.skinRow = row(root);
    this.skinRow.classList.add('skins');

    const pause = button(top, 'pause', () => {
      this.state.paused = !this.state.paused;
      pause.textContent = this.state.paused ? 'run' : 'pause';
      pause.classList.toggle('on', this.state.paused);
      this.emit();
    });

    const speedBtns = SPEEDS.map((n) =>
      button(top, `${n}x`, () => {
        this.state.speed = n;
        for (let i = 0; i < SPEEDS.length; i++) {
          speedBtns[i].classList.toggle('on', SPEEDS[i] === n);
        }
        this.emit();
      }),
    );
    speedBtns[0].classList.add('on');

    this.rate = document.createElement('span');
    this.rate.className = 'rate';
    this.rate.textContent = '—';
    this.rate.title = 'speed actually achieved';
    top.append(this.rate);

    slider(top, 'food/s', 0, 80, 0.5, this.state.foodRate, (v) => v.toFixed(1), (v) => {
      this.state.foodRate = v;
      this.emit();
    });
    slider(top, 'mutation', 0.2, 3, 0.05, this.state.mutationRate, (v) => `${v.toFixed(2)}x`, (v) => {
      this.state.mutationRate = v;
      this.emit();
    });
    // Corpses. Off by default because it is what produces the sessile
    // mouth-covered blob; on a live slider because watching it do that is the
    // most direct way to see the food economy decide the body plan.
    slider(top, 'decompose', 0, 1, 0.05, this.state.decomposeProb, (v) => v.toFixed(2), (v) => {
      this.state.decomposeProb = v;
      this.emit();
    });

    const label = document.createElement('span');
    label.className = 'k';
    label.textContent = 'cost/tick';
    label.title = 'what one cell of each kind costs to keep running';
    bottom.append(label);

    const cost = (
      name: string,
      max: number,
      get: () => number,
      set: (v: number) => void,
    ): void => {
      slider(bottom, name, 0, max, 0.001, get(), (v) => v.toFixed(3), (v) => {
        set(v);
        this.emit();
      });
    };
    cost('cell', 0.02, () => this.state.cellCost, (v) => (this.state.cellCost = v));
    // A muscle costs cell+muscle to run. At the defaults that is 4x a plain
    // cell, which is why motion is rare; drop this toward 0 to make swimming
    // affordable.
    cost('+muscle', 0.05, () => this.state.muscleCost, (v) => (this.state.muscleCost = v));
    // Free by default, which is what makes covering yourself in mouths and
    // sitting still such a good living. Raising it is the other way to get
    // swimmers.
    cost('+mouth', 0.05, () => this.state.mouthCost, (v) => (this.state.mouthCost = v));
    cost('+sensor', 0.05, () => this.state.sensorCost, (v) => (this.state.sensorCost = v));

    if (skin) this.buildSkins(skin.initial, skin.onPick);

    document.addEventListener('keydown', (e) => {
      if (e.code === 'Space') {
        e.preventDefault();
        pause.click();
      }
    });
  }

  /** The skin row, plus `[` and `]` to walk it -- flipping between two of them
   *  on the same animal is the only way to compare them, and reaching for the
   *  mouse loses the animal. */
  private buildSkins(initial: string, onPick: (key: string) => void): void {
    const label = document.createElement('span');
    label.className = 'k';
    label.textContent = 'skin';
    label.title = 'how the world is drawn — the simulation is identical either way';
    this.skinRow.append(label);

    let current = SKIN_KEYS.includes(initial) ? initial : SKIN_KEYS[0];
    const btns = SKIN_KEYS.map((key) => {
      const b = button(this.skinRow, SKIN_LABELS.get(key) ?? key, () => choose(key));
      b.title = SKIN_BLURBS.get(key) ?? '';
      b.classList.toggle('on', key === current);
      return b;
    });

    const choose = (key: string): void => {
      current = key;
      for (let i = 0; i < SKIN_KEYS.length; i++) btns[i].classList.toggle('on', SKIN_KEYS[i] === key);
      onPick(key);
    };
    choose(current);

    document.addEventListener('keydown', (e) => {
      if (e.key !== '[' && e.key !== ']') return;
      const i = SKIN_KEYS.indexOf(current);
      const n = SKIN_KEYS.length;
      choose(SKIN_KEYS[(i + (e.key === ']' ? 1 : n - 1)) % n]);
    });
  }

  /**
   * Show the speed the machine is actually managing.
   *
   * `ticksPerSec` is measured where the ticks happen -- in the worker, or on
   * this thread when there is no worker -- so it reports the simulation's real
   * throughput and not how often the page painted.
   */
  setRate(ticksPerSec: number, tickRate: number): void {
    if (this.state.paused) {
      this.rate.textContent = 'paused';
      this.rate.classList.remove('lagging');
      return;
    }
    const achieved = ticksPerSec / tickRate;
    this.rate.textContent = `${achieved < 9.95 ? achieved.toFixed(1) : achieved.toFixed(0)}x`;
    this.rate.classList.toggle('lagging', achieved < this.state.speed * LAGGING);
  }

  private emit(): void {
    this.onChange(this.state);
  }
}

function row(root: HTMLElement): HTMLElement {
  const d = document.createElement('div');
  d.className = 'row';
  root.append(d);
  return d;
}

function button(root: HTMLElement, label: string, onClick: () => void): HTMLButtonElement {
  const b = document.createElement('button');
  b.textContent = label;
  b.addEventListener('click', onClick);
  root.append(b);
  return b;
}

function slider(
  root: HTMLElement,
  label: string,
  min: number,
  max: number,
  step: number,
  value: number,
  format: (v: number) => string,
  onInput: (v: number) => void,
): void {
  const wrap = document.createElement('label');
  wrap.append(label);
  const input = document.createElement('input');
  input.type = 'range';
  input.min = String(min);
  input.max = String(max);
  input.step = String(step);
  input.value = String(value);
  const out = document.createElement('span');
  out.className = 'val';
  out.textContent = format(value);
  input.addEventListener('input', () => {
    const v = Number(input.value);
    out.textContent = format(v);
    onInput(v);
  });
  wrap.append(input, out);
  root.append(wrap);
}

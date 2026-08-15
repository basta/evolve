/**
 * Pause, speed, and the two live sliders.
 *
 * Speed multiplies *sim ticks per frame*, not the timestep: at 16x the world
 * takes 16 identical fixed-size steps between frames, so physics is bit-for-bit
 * the same as at 1x and only the wall-clock pacing differs. Anything else would
 * make the fast-forward button quietly a different simulation.
 */

export interface ControlState {
  paused: boolean;
  speed: number;
  foodRate: number;
  mutationRate: number;
  /** Per cell of a dead creature. 0 by default -- see config.ts for why. */
  decomposeProb: number;
}

const SPEEDS = [1, 4, 16, 32, 64, 10000];

export class Controls {
  readonly state: ControlState;

  constructor(
    root: HTMLElement,
    initial: { foodRate: number; mutationRate: number; decomposeProb: number },
    private readonly onChange: (s: ControlState) => void,
  ) {
    this.state = {
      paused: false,
      speed: 1,
      foodRate: initial.foodRate,
      mutationRate: initial.mutationRate,
      decomposeProb: initial.decomposeProb,
    };
    root.replaceChildren();

    const pause = button(root, 'pause', () => {
      this.state.paused = !this.state.paused;
      pause.textContent = this.state.paused ? 'run' : 'pause';
      pause.classList.toggle('on', this.state.paused);
      this.emit();
    });

    const speedBtns = SPEEDS.map((n) =>
      button(root, `${n}x`, () => {
        this.state.speed = n;
        for (let i = 0; i < SPEEDS.length; i++) {
          speedBtns[i].classList.toggle('on', SPEEDS[i] === n);
        }
        this.emit();
      }),
    );
    speedBtns[0].classList.add('on');

    slider(root, 'food/s', 0, 80, 0.5, this.state.foodRate, (v) => v.toFixed(1), (v) => {
      this.state.foodRate = v;
      this.emit();
    });
    slider(root, 'mutation', 0.2, 3, 0.05, this.state.mutationRate, (v) => `${v.toFixed(2)}x`, (v) => {
      this.state.mutationRate = v;
      this.emit();
    });
    // Corpses. Off by default because it is what produces the sessile
    // mouth-covered blob; on a live slider because watching it do that is the
    // most direct way to see the food economy decide the body plan.
    slider(root, 'decompose', 0, 1, 0.05, this.state.decomposeProb, (v) => v.toFixed(2), (v) => {
      this.state.decomposeProb = v;
      this.emit();
    });

    document.addEventListener('keydown', (e) => {
      if (e.code === 'Space') {
        e.preventDefault();
        pause.click();
      }
    });
  }

  private emit(): void {
    this.onChange(this.state);
  }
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

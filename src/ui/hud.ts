/**
 * Top bar. Updated a few times a second rather than every frame -- the numbers
 * are unreadable at 60Hz anyway, and DOM writes are the one thing in the render
 * path that can actually cost a frame.
 */

import type { Snapshot } from '../sim/stats.ts';

const FIELDS: [string, (s: Snapshot) => string][] = [
  ['pop', (s) => String(s.pop)],
  ['food', (s) => String(s.food)],
  ['gen', (s) => String(s.maxGen)],
  ['births', (s) => String(s.births)],
  ['deaths', (s) => String(s.deaths)],
  ['cells', (s) => s.meanCells.toFixed(1)],
  ['speed', (s) => `${s.meanSpeed.toFixed(1)}px/s`],
  ['approach', (s) => s.meanApproach.toFixed(4)],
];

export class Hud {
  private readonly values: HTMLElement[] = [];
  private readonly fps: HTMLElement;

  constructor(root: HTMLElement) {
    root.replaceChildren();
    for (const [name] of FIELDS) {
      const stat = document.createElement('div');
      stat.className = 'stat';
      const k = document.createElement('span');
      k.className = 'k';
      k.textContent = name;
      const v = document.createElement('span');
      v.className = 'v';
      v.textContent = '-';
      stat.append(k, v);
      root.append(stat);
      this.values.push(v);
    }
    const stat = document.createElement('div');
    stat.className = 'stat';
    const k = document.createElement('span');
    k.className = 'k';
    k.textContent = 'fps';
    this.fps = document.createElement('span');
    this.fps.className = 'v';
    this.fps.textContent = '-';
    stat.append(k, this.fps);
    root.append(stat);
  }

  update(s: Snapshot, fps: number): void {
    for (let i = 0; i < FIELDS.length; i++) this.values[i].textContent = FIELDS[i][1](s);
    this.fps.textContent = fps.toFixed(0);
  }
}

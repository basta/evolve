/**
 * Click-to-inspect panel.
 *
 * Reads straight out of the pools for the selected slot. It shows the genome's
 * scalar genes alongside what the body actually became, which is the most
 * direct way to see the indirection at work: the same few numbers produce very
 * different animals.
 */

import { CELL_TYPE_NAMES, Stage } from '../config.ts';
import { CellType } from '../config.ts';
import { TYPE_COLORS } from '../render/renderer.ts';
import { slotOfId } from '../sim/query.ts';
import { G, cellBase, scalarBase } from '../sim/types.ts';
import type { World } from '../sim/types.ts';

export class Inspector {
  private slot = -1;
  /**
   * The selection is really an *id*, not a slot.
   *
   * A slot freed by a death is reused by the next birth, potentially in the
   * same tick, so holding a slot across frames means the panel can silently
   * start describing a different animal under the old header. Holding the id
   * and re-resolving the slot each update makes that impossible, and matters
   * more now that the state being read is a frame behind the simulation.
   */
  private id = -1;

  constructor(
    private readonly root: HTMLElement,
    private readonly onClose: () => void,
  ) {}

  select(slot: number, id: number): void {
    this.slot = slot;
    this.id = id;
  }

  clear(): void {
    this.slot = -1;
    this.id = -1;
  }

  get selected(): number {
    return this.slot;
  }

  /** Whether there is anything to show. Whether it is *shown* is the dock's
   *  decision, not this panel's -- otherwise clicking a creature would yank the
   *  gallery out from under someone reading it. */
  get hasSelection(): boolean {
    return this.id >= 0;
  }

  update(w: World): void {
    if (this.id < 0) return;
    // Re-resolve every frame: the slot may have moved, or been taken over.
    if (this.slot < 0 || !w.cr.alive[this.slot] || w.cr.id[this.slot] !== this.id) {
      this.slot = slotOfId(w, this.id);
    }
    const s = this.slot;
    if (s < 0) {
      // The creature died while selected. Say so rather than silently showing
      // whatever moved into its slot.
      this.root.replaceChildren(el('h2', 'creature — died'));
      this.id = -1;
      setTimeout(() => this.onClose(), 1200);
      return;
    }

    const cr = w.cr;
    const gb = scalarBase(s);
    const g = w.scalars;
    const rep = g[gb + G.repThreshold];
    const energy = cr.energy[s];

    const head = el('h2', `#${cr.id[s]}`);
    const close = el('span', '×');
    close.className = 'close';
    close.addEventListener('click', () => {
      this.clear();
      this.onClose();
    });
    head.append(close);

    const counts = typeCounts(w, s);
    const frag: HTMLElement[] = [
      head,
      row('generation', String(cr.gen[s])),
      row('parent', cr.parent[s] < 0 ? 'immigrant' : `#${cr.parent[s]}`),
      row('offspring', String(cr.offspring[s])),
      row('age', `${(((w.tick - cr.birthTick[s]) / w.cfg.tickRate) | 0)}s`),
      row('stage', cr.stage[s] === Stage.Mature ? 'mature' : `developing ${cr.growStep[s]}`),
      sep(),
      row('energy', `${energy.toFixed(0)} / ${rep.toFixed(0)}`),
      bar(Math.max(0, Math.min(1, energy / Math.max(rep, 1)))),
      row('meals', String(cr.eaten[s])),
      row('speed', `${(cr.speed[s] * w.cfg.tickRate).toFixed(1)} px/s`),
      row('approach', cr.approach[s].toFixed(4)),
      sep(),
      row('cells', String(cr.cellCount[s])),
    ];
    for (let t = 0; t < CELL_TYPE_NAMES.length; t++) {
      frag.push(typeRow(t, counts[t]));
    }
    frag.push(
      sep(),
      row('freq', g[gb + G.freq].toFixed(3)),
      row('amp', g[gb + G.amp].toFixed(3)),
      row('phase', g[gb + G.phase].toFixed(2)),
      row('steer', g[gb + G.steer].toFixed(2)),
      row('maxSteps', String(Math.round(g[gb + G.maxSteps]))),
      row('hue', `${g[gb + G.hue].toFixed(0)}°`),
    );
    this.root.replaceChildren(...frag);
  }
}

function typeCounts(w: World, s: number): number[] {
  const counts = [0, 0, 0, 0];
  const base = cellBase(s);
  for (let i = base; i < base + w.cr.cellCount[s]; i++) counts[w.cell.type[i]]++;
  return counts;
}

function el(tag: string, text: string): HTMLElement {
  const e = document.createElement(tag);
  e.textContent = text;
  return e;
}

function row(k: string, v: string): HTMLElement {
  const d = document.createElement('div');
  d.className = 'row';
  const ke = el('span', k);
  ke.className = 'k';
  d.append(ke, el('span', v));
  return d;
}

function typeRow(type: number, n: number): HTMLElement {
  const d = document.createElement('div');
  d.className = 'row';
  const ke = document.createElement('span');
  ke.className = 'k';
  const sw = document.createElement('span');
  sw.className = 'swatch';
  sw.style.background = TYPE_COLORS[type];
  ke.append(sw, CELL_TYPE_NAMES[type]);
  d.append(ke, el('span', String(n)));
  return d;
}

function bar(frac: number): HTMLElement {
  const outer = document.createElement('div');
  outer.className = 'bar';
  const inner = document.createElement('div');
  inner.style.width = `${(frac * 100).toFixed(1)}%`;
  if (frac >= 1) inner.style.background = TYPE_COLORS[CellType.Mouth];
  outer.append(inner);
  return outer;
}

function sep(): HTMLElement {
  const d = document.createElement('div');
  d.className = 'sep';
  return d;
}

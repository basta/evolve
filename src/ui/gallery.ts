/**
 * The gallery: a scrolling grid of organisms, each one alive in its own tank.
 *
 * A card is not a picture. It is a genome growing from a single seed cell into
 * a body and then swimming, on repeat if you ask it to -- which is the only way
 * to actually see the thing this simulation is built around, that a body is not
 * encoded anywhere and is whatever the development process converges to.
 *
 * The roster is unbounded and so are the tanks, but only cards on screen cost
 * anything: an `IntersectionObserver` decides which ones are stepped and drawn,
 * and a card that has scrolled away simply keeps the last frame it painted.
 * That is why the tanks are not pooled -- a card that owns its world forever
 * never has to replay its growth just because you scrolled past it.
 */

import type { Config } from '../config.ts';
import { render } from '../render/renderer.ts';
import type { World } from '../sim/types.ts';
import { LENSES, Roster } from './roster.ts';
import type { Entry, Lens, Mode } from './roster.ts';
import { Tank } from './tank.ts';

/** Cards live below this in the scroller before they are stepped and drawn, so
 *  a card is already running by the time it scrolls into sight. */
const MARGIN = '240px';

interface Card {
  entry: Entry;
  root: HTMLElement;
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  reading: HTMLElement;
  detail: HTMLElement;
  /** Built on first sight; a card that is never scrolled to costs no world. */
  tank: Tank | null;
  onScreen: boolean;
}

export class Gallery {
  private readonly roster = new Roster();
  private readonly grid: HTMLElement;
  private readonly note: HTMLElement;
  private readonly cards = new Map<number, Card>();
  private readonly observer: IntersectionObserver;
  private lens: Lens = LENSES[0];
  private active = false;
  private dpr = 1;
  /** Card ids in the order the grid currently holds them. */
  private order: number[] = [];

  constructor(
    private readonly root: HTMLElement,
    private readonly cfg: Config,
  ) {
    root.replaceChildren();

    const lensBar = document.createElement('div');
    lensBar.className = 'row lenses';
    const lensBtns = LENSES.map((l) => {
      const b = document.createElement('button');
      b.textContent = l.label;
      b.classList.toggle('on', l === this.lens);
      b.addEventListener('click', () => {
        this.lens = l;
        for (let i = 0; i < LENSES.length; i++) lensBtns[i].classList.toggle('on', LENSES[i] === l);
        this.relayout();
      });
      lensBar.append(b);
      return b;
    });

    const modeBar = document.createElement('div');
    modeBar.className = 'row';
    const modes: [Mode, string][] = [
      ['fame', 'hall of fame'],
      ['now', 'alive now'],
    ];
    const modeBtns = modes.map(([m, label]) => {
      const b = document.createElement('button');
      b.textContent = label;
      b.classList.toggle('on', m === this.roster.mode);
      b.addEventListener('click', () => {
        this.roster.mode = m;
        for (let i = 0; i < modes.length; i++) modeBtns[i].classList.toggle('on', modes[i][0] === m);
        this.updateNote();
      });
      modeBar.append(b);
      return b;
    });

    this.note = document.createElement('div');
    this.note.className = 'note';

    // The header stays put and only the cards scroll, so the scroller -- not
    // the panel -- is what the observer measures against.
    const scroller = document.createElement('div');
    scroller.className = 'scroll';
    this.grid = document.createElement('div');
    this.grid.className = 'grid';
    scroller.append(this.grid);

    root.append(lensBar, modeBar, this.note, scroller);
    this.updateNote();

    this.observer = new IntersectionObserver(
      (records) => {
        for (const r of records) {
          const card = this.cards.get(Number((r.target as HTMLElement).dataset.id));
          if (card) card.onScreen = r.isIntersecting;
        }
      },
      { root: scroller, rootMargin: MARGIN },
    );
  }

  /** Whether the gallery tab is the one showing. Cards do no work when it is
   *  not: there is nothing to see and the frame belongs to the main view. */
  setActive(on: boolean): void {
    this.active = on;
    this.root.classList.toggle('open', on);
    if (on) this.relayout();
  }

  get isActive(): boolean {
    return this.active;
  }

  /** Forget every creature. Called when a checkpoint load makes ids ambiguous. */
  reset(): void {
    this.roster.clear();
    for (const card of this.cards.values()) this.observer.unobserve(card.root);
    this.cards.clear();
    this.order = [];
    this.grid.replaceChildren();
  }

  /** Read the population. Called a few times a second, never per frame. */
  sample(w: World): void {
    this.roster.sample(w);
    if (this.active) this.relayout();
  }

  /** Step and draw the cards that are on screen. Called every frame. */
  frame(elapsedMs: number): void {
    if (!this.active) return;
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    for (const card of this.cards.values()) {
      if (!card.onScreen) continue;
      if (!card.tank) {
        card.tank = new Tank(this.cfg);
        card.tank.build(card.entry.weights, card.entry.scalars);
      }
      card.tank.step(elapsedMs);
      this.paint(card);
    }
  }

  private updateNote(): void {
    this.note.textContent =
      this.roster.mode === 'fame'
        ? 'best of what you watched — sampled a few times a second, so creatures that lived and died during a fast-forward were never seen'
        : 'the population as it stands, at the tick on screen';
  }

  /** Rebuild the card order for the current lens, reusing the cards -- and so
   *  the tanks -- of creatures that are still on the list. */
  private relayout(): void {
    const rows = this.roster.rank(this.lens);
    const keep = new Set<number>();
    const order: number[] = [];
    let fresh = false;

    for (const row of rows) {
      keep.add(row.entry.id);
      order.push(row.entry.id);
      let card = this.cards.get(row.entry.id);
      if (!card) {
        card = this.makeCard(row.entry);
        this.cards.set(row.entry.id, card);
        this.observer.observe(card.root);
        fresh = true;
      }
      card.entry = row.entry;
      card.reading.textContent = row.reading;
      card.detail.textContent = describe(row.entry);
      card.root.classList.toggle('dead', !row.entry.alive);
    }

    // Reordering means an `append` per card, which at a few times a second over
    // a long roster is real work -- and the order is usually unchanged between
    // two samples. So only touch the DOM when it actually moved.
    if (fresh || !sameOrder(order, this.order)) {
      for (const id of order) this.grid.append(this.cards.get(id)!.root);
      this.order = order;
    }

    for (const [id, card] of this.cards) {
      if (keep.has(id)) continue;
      this.observer.unobserve(card.root);
      card.root.remove();
      this.cards.delete(id);
    }
  }

  private makeCard(entry: Entry): Card {
    const root = document.createElement('div');
    root.className = 'card';
    root.dataset.id = String(entry.id);

    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d')!;
    root.append(canvas);

    const head = document.createElement('div');
    head.className = 'row';
    const reading = document.createElement('span');
    reading.className = 'reading';
    const replay = document.createElement('button');
    replay.textContent = '↻';
    replay.title = 'grow it again';
    replay.addEventListener('click', () => {
      card.tank?.build(card.entry.weights, card.entry.scalars);
    });
    head.append(reading, replay);

    const detail = document.createElement('div');
    detail.className = 'detail';

    const swatch = document.createElement('span');
    swatch.className = 'swatch';
    swatch.style.background = `hsl(${entry.hue}, 60%, 55%)`;
    swatch.title = `lineage #${entry.clade}`;

    root.append(head, detail, swatch);

    const card: Card = { entry, root, canvas, ctx, reading, detail, tank: null, onScreen: false };
    return card;
  }

  private paint(card: Card): void {
    const tank = card.tank;
    if (!tank) return;
    const cssW = card.canvas.clientWidth;
    const cssH = card.canvas.clientHeight;
    if (cssW === 0 || cssH === 0) return; // laid out but not measured yet
    const w = Math.floor(cssW * this.dpr);
    const h = Math.floor(cssH * this.dpr);
    if (card.canvas.width !== w || card.canvas.height !== h) {
      card.canvas.width = w;
      card.canvas.height = h;
    }
    // A card is a close-up by construction -- one animal, filling the frame --
    // so it wears the skin whatever its camera scale works out to.
    render(card.ctx, tank.world, tank.view(w, h), -1, w, h, { closeup: true });
  }
}

/** The line every card carries whatever the lens is set to.
 *
 * Age is on it always and on purpose: meals and offspring both climb with age,
 * so ranking by either is partly ranking by survival, and a reader should be
 * able to see that rather than have it quietly folded in. */
function sameOrder(a: number[], b: number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function describe(e: Entry): string {
  return `gen ${e.gen} · ${e.age.toFixed(0)}s · ${e.cells}c ${e.muscles}m ${e.mouths}o`;
}

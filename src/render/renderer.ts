/**
 * Canvas 2D renderer.
 *
 * Reads the simulation's typed arrays directly -- there is no scene graph and
 * nothing is mirrored into objects for drawing. The renderer is a pure observer:
 * it never writes to the world, and the simulation runs identically without it.
 *
 * Colour carries two independent channels: cell fill is *type* (what an organ
 * does) and the springs and glow are *lineage hue* (who it is related to), so
 * clades read as colour families and body plans read as arrangements.
 *
 * Three things keep the cost bounded once the world is bigger than the screen:
 *
 * 1. **Culling.** Creatures are rejected by a centroid-and-radius test against
 *    the view rectangle before any path is opened, and food is walked through
 *    the simulation's own bucket hash so off-screen particles are never visited.
 * 2. **Level of detail.** Zoomed out, culling saves nothing -- everything is on
 *    screen. So detail is dropped instead: springs first, then whole bodies,
 *    which collapse to one dot each batched into a handful of fills.
 * 3. **Wrapped copies.** The world is a torus, so a view straddling the seam
 *    draws the shifted copies that makes visible. Each copy is culled
 *    separately, so the ones that miss cost nothing.
 */

import { CellType, MAX_CELLS, Stage } from '../config.ts';
import { cellBase, refreshActive, springBase } from '../sim/types.ts';
import type { World } from '../sim/types.ts';
import { viewBounds, wrapOffsets } from './camera.ts';
import type { Bounds } from './camera.ts';
import { currentSkin } from './skins/index.ts';
import type { Skin } from './skins/index.ts';
import { NEAR } from './skins/shared.ts';

export const TYPE_COLORS = ['#9fb3c8', '#f2789f', '#ffb454', '#56d8e0'] as const;

const TAU = Math.PI * 2;

/** Below this scale, bodies collapse to a single dot each. */
export const DOT_SCALE = 0.25;
/** Below this scale, cells are dropped and only the spring skeleton is drawn. */
export const SKELETON_SCALE = 0.5;
/** The scale a gallery card is treated as, so a card gets a skin's full detail
 *  whatever its camera works out to. See `RenderOptions.closeup`. */
export const CLOSEUP_SCALE = NEAR;
/** Lineage hues are quantised this coarsely at dot LOD so the whole population
 *  costs a fixed handful of fills instead of one per creature. */
const HUE_BUCKETS = 12;

/**
 * A creature that is still developing has no trustworthy `cr.radius`: it is
 * written only at maturity and is *not* cleared by `allocCreature`, so it holds
 * whatever the slot's previous occupant left behind. Cull those against a bound
 * no body can exceed instead of against a stale number.
 */
function cullRadius(w: World, s: number): number {
  if (w.cr.stage[s] === Stage.Mature) return w.cr.radius[s];
  return MAX_CELLS * w.cfg.physics.spacing;
}

export interface View {
  scale: number;
  offsetX: number;
  offsetY: number;
}

/** Fit the whole world into the canvas, letterboxed, preserving aspect. */
export function fitView(w: World, canvasW: number, canvasH: number): View {
  const scale = Math.min(canvasW / w.cfg.world.width, canvasH / w.cfg.world.height);
  return {
    scale,
    offsetX: (canvasW - w.cfg.world.width * scale) / 2,
    offsetY: (canvasH - w.cfg.world.height * scale) / 2,
  };
}

export function screenToWorld(v: View, sx: number, sy: number): [number, number] {
  return [(sx - v.offsetX) / v.scale, (sy - v.offsetY) / v.scale];
}

export interface RenderOptions {
  /**
   * Draw at the skin's full detail regardless of scale.
   *
   * For the gallery, whose cards are one-creature aquariums: a card is a
   * close-up by construction, whatever number its camera happens to use, and it
   * can never show more than one animal so the cost is bounded by definition.
   */
  closeup?: boolean;
}

export function render(
  ctx: CanvasRenderingContext2D,
  w: World,
  v: View,
  selected: number,
  canvasW: number,
  canvasH: number,
  opts?: RenderOptions,
): void {
  // A skin owns the whole picture, not just the bodies: the water it swims in,
  // the food in it and the colour an overlay has to be to show up on top.
  const skin = currentSkin();

  ctx.fillStyle = skin?.surround ?? '#05080f';
  ctx.fillRect(0, 0, canvasW, canvasH);

  ctx.save();
  ctx.translate(v.offsetX, v.offsetY);
  ctx.scale(v.scale, v.scale);

  const width = w.cfg.world.width;
  const height = w.cfg.world.height;
  const b = viewBounds(v, canvasW, canvasH);
  const offsets = wrapOffsets(b, width, height);

  // The water itself, so the wrap boundary is legible.
  ctx.fillStyle = skin?.water ?? '#0a1220';
  for (let o = 0; o < offsets.length; o++) {
    ctx.fillRect(offsets[o][0], offsets[o][1], width, height);
  }

  drawFood(ctx, w, b, offsets, v.scale, skin?.food ?? '#2f6b53');

  refreshActive(w);
  // A card is a close-up by construction, so it gets the top tier whatever its
  // camera scale is; everywhere else the scale decides how much a skin draws.
  const detail = opts?.closeup ? Math.max(v.scale, NEAR) : v.scale;
  if (v.scale < DOT_SCALE) drawCreatureDots(ctx, w, b, offsets, v.scale, skin);
  else if (skin) drawSkinned(ctx, w, skin, b, offsets, detail);
  else drawCreatures(ctx, w, b, offsets, v.scale);

  if (selected >= 0 && w.cr.alive[selected]) {
    drawSelection(ctx, w, selected, offsets, v.scale, skin?.mark ?? '#e8f1ff');
  }

  ctx.restore();
}

/**
 * Food, through the simulation's bucket hash.
 *
 * Two things about that hash matter here, and both are easy to get wrong.
 *
 * It is rebuilt at the *top* of `Sim.tick`, and `rainFood` and decomposition
 * spawn after it, so by the time anything draws, a particle or two exist that
 * the hash has never heard of. Its final prefix-sum entry is how many entries
 * it holds, so disagreeing with `food.count` means "particles are missing from
 * me" -- fall back to the linear scan then, which also covers the lab scene
 * (no `Sim`, so the hash was never built at all) and food sprinkled while
 * paused. The worker path never takes that branch: `applyPacket` rebuilds the
 * hash on the shadow world every frame, so it is always exact there.
 *
 * And entries are not necessarily alive. Eating removes a particle without
 * touching the hash, so a bucket can still list something that was swallowed
 * earlier this tick. Every walk has to check.
 */
function drawFood(
  ctx: CanvasRenderingContext2D,
  w: World,
  b: Bounds,
  offsets: number[][],
  scale: number,
  colour: string,
): void {
  const f = w.food;
  if (f.count === 0) return;

  // Food has a real size, but keep it from vanishing when zoomed right out.
  const r = Math.max(1.7, 0.8 / scale);
  const bs = w.cfg.food.bucketSize;
  const width = w.cfg.world.width;
  const height = w.cfg.world.height;
  const indexed = f.bucketStart[f.cols * f.rows] === f.count;

  ctx.fillStyle = colour;
  ctx.beginPath();

  for (let o = 0; o < offsets.length; o++) {
    const ox = offsets[o][0];
    const oy = offsets[o][1];
    // The slice of the view that this copy of the world actually covers.
    const x0 = Math.max(0, b.x0 - ox);
    const x1 = Math.min(width, b.x1 - ox);
    const y0 = Math.max(0, b.y0 - oy);
    const y1 = Math.min(height, b.y1 - oy);
    if (x0 >= x1 || y0 >= y1) continue;

    if (!indexed) {
      for (let i = 0; i < f.alive.length; i++) {
        if (!f.alive[i]) continue;
        const x = f.x[i];
        const y = f.y[i];
        if (x < x0 || x > x1 || y < y0 || y > y1) continue;
        ctx.moveTo(x + ox + r, y + oy);
        ctx.arc(x + ox, y + oy, r, 0, TAU);
      }
      continue;
    }

    const bx0 = Math.max(0, Math.floor(x0 / bs));
    const bx1 = Math.min(f.cols - 1, Math.floor(x1 / bs));
    const by0 = Math.max(0, Math.floor(y0 / bs));
    const by1 = Math.min(f.rows - 1, Math.floor(y1 / bs));
    for (let by = by0; by <= by1; by++) {
      const row = by * f.cols;
      for (let bx = bx0; bx <= bx1; bx++) {
        const bi = row + bx;
        const stop = f.bucketStart[bi + 1];
        for (let p = f.bucketStart[bi]; p < stop; p++) {
          const i = f.items[p];
          if (!f.alive[i]) continue; // eaten since the hash was built
          ctx.moveTo(f.x[i] + ox + r, f.y[i] + oy);
          ctx.arc(f.x[i] + ox, f.y[i] + oy, r, 0, TAU);
        }
      }
    }
  }
  ctx.fill();
}

/** True if creature `s`, shifted by (ox, oy), can touch the view rectangle. */
function inView(w: World, s: number, b: Bounds, ox: number, oy: number): boolean {
  const r = cullRadius(w, s);
  const x = w.cr.cx[s] + ox;
  const y = w.cr.cy[s] + oy;
  return x + r >= b.x0 && x - r <= b.x1 && y + r >= b.y0 && y - r <= b.y1;
}

/**
 * The visible set: creature slots paired with the toroidal shift they are drawn
 * at, so one creature straddling the seam appears twice with different offsets.
 *
 * Module-level and grown in place. The renderer may allocate -- it is not the
 * tick loop -- but doing it once per frame per creature would be the largest
 * allocation in the whole program.
 */
let visSlot = new Int32Array(0);
let visOx = new Float32Array(0);
let visOy = new Float32Array(0);
let visN = 0;

function collectVisible(w: World, b: Bounds, offsets: number[][]): void {
  const need = w.maxCreatures * offsets.length;
  if (visSlot.length < need) {
    visSlot = new Int32Array(need);
    visOx = new Float32Array(need);
    visOy = new Float32Array(need);
  }
  visN = 0;
  for (let o = 0; o < offsets.length; o++) {
    const ox = offsets[o][0];
    const oy = offsets[o][1];
    for (let a = 0; a < w.activeCount; a++) {
      const s = w.active[a];
      if (!inView(w, s, b, ox, oy)) continue;
      visSlot[visN] = s;
      visOx[visN] = ox;
      visOy[visN] = oy;
      visN++;
    }
  }
}

/**
 * Bodies at full detail.
 *
 * Springs are stroked per creature because their colour is the lineage hue and
 * quantising that would merge sibling clades -- the one thing the colour scheme
 * exists to keep apart. Cells are not: they are coloured by *type*, four
 * colours for the whole world, so every cell of every visible body goes into
 * one path per type. That turns the per-creature submission count from about
 * six into two, losslessly, which matters at the default view where everything
 * is on screen and culling can save nothing.
 */
function drawCreatures(
  ctx: CanvasRenderingContext2D,
  w: World,
  b: Bounds,
  offsets: number[][],
  scale: number,
): void {
  collectVisible(w, b, offsets);
  const cr = w.cr;
  const withCells = scale >= SKELETON_SCALE;

  ctx.lineCap = 'round';
  for (let i = 0; i < visN; i++) {
    const s = visSlot[i];
    if (cr.stage[s] === Stage.Mature) strokeSprings(ctx, w, s, visOx[i], visOy[i], scale);
    else drawDeveloping(ctx, w, s, visOx[i], visOy[i], scale, withCells);
  }

  if (withCells) drawMatureCells(ctx, w);
}

/**
 * Near LOD: hand every visible body to the chosen skin.
 *
 * Two passes, because a skin's backdrop -- a glow, a sheet of plate paper --
 * belongs behind *all* the bodies rather than behind one of them; drawn in a
 * single pass, each animal's halo would wash over the neighbour drawn before
 * it.
 *
 * Every body is wrapped in save/restore. A skin is free to leave a clip, a
 * composite mode or a dash pattern behind, and nothing downstream -- including
 * the next creature -- should have to know which.
 */
function drawSkinned(
  ctx: CanvasRenderingContext2D,
  w: World,
  skin: Skin,
  b: Bounds,
  offsets: number[][],
  scale: number,
): void {
  collectVisible(w, b, offsets);
  if (skin.backdrop) {
    for (let i = 0; i < visN; i++) {
      ctx.save();
      skin.backdrop(ctx, w, visSlot[i], visOx[i], visOy[i], scale);
      ctx.restore();
    }
  }
  for (let i = 0; i < visN; i++) {
    ctx.save();
    skin.body(ctx, w, visSlot[i], visOx[i], visOy[i], scale);
    ctx.restore();
  }
}

/**
 * Far LOD: one dot per creature, batched by quantised lineage hue.
 *
 * Culling cannot help here -- zoomed out, everything is on screen -- so the
 * saving has to come from the draw calls themselves. Twelve fills for the whole
 * population, against roughly six path submissions per creature at full detail.
 */
function drawCreatureDots(
  ctx: CanvasRenderingContext2D,
  w: World,
  b: Bounds,
  offsets: number[][],
  scale: number,
  skin: Skin | null,
): void {
  collectVisible(w, b, offsets);
  const cr = w.cr;
  const r = 2.5 / scale;
  const span = 360 / HUE_BUCKETS;
  for (let bucket = 0; bucket < HUE_BUCKETS; bucket++) {
    let any = false;
    ctx.beginPath();
    for (let v = 0; v < visN; v++) {
      const s = visSlot[v];
      const h = cr.hue[s];
      if (Math.floor(((((h % 360) + 360) % 360) / span)) !== bucket) continue;
      any = true;
      ctx.moveTo(cr.cx[s] + visOx[v] + r, cr.cy[s] + visOy[v]);
      ctx.arc(cr.cx[s] + visOx[v], cr.cy[s] + visOy[v], r, 0, TAU);
    }
    if (any) {
      const hue = (bucket + 0.5) * span;
      // A skin still gets to say what a body looks like out here, but only as a
      // colour: the batching is what makes this tier affordable at all.
      ctx.fillStyle = skin?.dot?.(hue) ?? `hsl(${hue}, 60%, 62%)`;
      ctx.fill();
    }
  }
}

/**
 * A mature body's skeleton, in its lineage hue. Muscle springs are brighter, so
 * a creature's gait is visible as a wave travelling along its body.
 *
 * Widths and dash lengths are divided by the scale so they stay constant on
 * screen; left in world units they turn into slabs when zoomed in and vanish
 * when zoomed out.
 */
function strokeSprings(
  ctx: CanvasRenderingContext2D,
  w: World,
  s: number,
  ox: number,
  oy: number,
  scale: number,
): void {
  const c = w.cell;
  const sp = w.spring;
  const hue = w.cr.hue[s];
  const sb = springBase(s);
  const se = sb + w.cr.springCount[s];

  ctx.strokeStyle = `hsla(${hue}, 40%, 45%, 0.5)`;
  ctx.lineWidth = 1.4 / scale;
  ctx.beginPath();
  for (let k = sb; k < se; k++) {
    if (sp.muscle[k]) continue;
    ctx.moveTo(c.x[sp.a[k]] + ox, c.y[sp.a[k]] + oy);
    ctx.lineTo(c.x[sp.b[k]] + ox, c.y[sp.b[k]] + oy);
  }
  ctx.stroke();

  ctx.strokeStyle = `hsla(${hue}, 70%, 62%, 0.85)`;
  ctx.lineWidth = 2 / scale;
  ctx.beginPath();
  for (let k = sb; k < se; k++) {
    if (!sp.muscle[k]) continue;
    ctx.moveTo(c.x[sp.a[k]] + ox, c.y[sp.a[k]] + oy);
    ctx.lineTo(c.x[sp.b[k]] + ox, c.y[sp.b[k]] + oy);
  }
  ctx.stroke();
}

/**
 * A body still unfolding: faint and dashed, so you can watch cells arrive and
 * get pushed out to full spacing. Kept off the batched path because it needs a
 * different alpha and a dash pattern, and because it is a few percent of a
 * settled population.
 */
function drawDeveloping(
  ctx: CanvasRenderingContext2D,
  w: World,
  s: number,
  ox: number,
  oy: number,
  scale: number,
  withCells: boolean,
): void {
  const c = w.cell;
  const sp = w.spring;
  const sb = springBase(s);
  const se = sb + w.cr.springCount[s];

  ctx.setLineDash([2 / scale, 3 / scale]);
  ctx.strokeStyle = `hsla(${w.cr.hue[s]}, 45%, 62%, 0.35)`;
  ctx.lineWidth = 1.2 / scale;
  ctx.beginPath();
  for (let k = sb; k < se; k++) {
    ctx.moveTo(c.x[sp.a[k]] + ox, c.y[sp.a[k]] + oy);
    ctx.lineTo(c.x[sp.b[k]] + ox, c.y[sp.b[k]] + oy);
  }
  ctx.stroke();
  ctx.setLineDash([]);

  if (!withCells) return;
  const base = cellBase(s);
  const end = base + w.cr.cellCount[s];
  ctx.globalAlpha = 0.55;
  for (let t = 0; t < TYPE_COLORS.length; t++) {
    let any = false;
    ctx.beginPath();
    for (let i = base; i < end; i++) {
      if (c.type[i] !== t) continue;
      any = true;
      const r = t === CellType.Structure ? 2.6 : 3.1;
      ctx.moveTo(c.x[i] + ox + r, c.y[i] + oy);
      ctx.arc(c.x[i] + ox, c.y[i] + oy, r, 0, TAU);
    }
    if (any) {
      ctx.fillStyle = TYPE_COLORS[t];
      ctx.fill();
    }
  }
  ctx.globalAlpha = 1;
}

/** Every mature cell in the visible set, four paths for the whole world. */
function drawMatureCells(ctx: CanvasRenderingContext2D, w: World): void {
  const c = w.cell;
  const cr = w.cr;
  for (let t = 0; t < TYPE_COLORS.length; t++) {
    const r = t === CellType.Structure ? 2.6 : 3.1;
    let any = false;
    ctx.beginPath();
    for (let v = 0; v < visN; v++) {
      const s = visSlot[v];
      if (cr.stage[s] !== Stage.Mature) continue;
      const ox = visOx[v];
      const oy = visOy[v];
      const base = cellBase(s);
      const end = base + cr.cellCount[s];
      for (let i = base; i < end; i++) {
        if (c.type[i] !== t) continue;
        any = true;
        ctx.moveTo(c.x[i] + ox + r, c.y[i] + oy);
        ctx.arc(c.x[i] + ox, c.y[i] + oy, r, 0, TAU);
      }
    }
    if (any) {
      ctx.fillStyle = TYPE_COLORS[t];
      ctx.fill();
    }
  }
}

function drawSelection(
  ctx: CanvasRenderingContext2D,
  w: World,
  s: number,
  offsets: number[][],
  scale: number,
  mark: string,
): void {
  const cr = w.cr;
  const c = w.cell;
  const base = cellBase(s);
  const end = base + cr.cellCount[s];
  let r = 12;
  for (let i = base; i < end; i++) {
    const d = Math.hypot(c.x[i] - cr.cx[s], c.y[i] - cr.cy[s]);
    if (d > r) r = d;
  }

  for (let o = 0; o < offsets.length; o++) {
    const ox = offsets[o][0];
    const oy = offsets[o][1];
    ctx.strokeStyle = mark;
    ctx.lineWidth = 1 / scale;
    ctx.setLineDash([3 / scale, 4 / scale]);
    ctx.beginPath();
    ctx.arc(cr.cx[s] + ox, cr.cy[s] + oy, r + 7 / scale, 0, TAU);
    ctx.stroke();
    ctx.setLineDash([]);

    // Show what it is steering toward, if anything.
    if (cr.hasTarget[s]) {
      ctx.globalAlpha = 0.25;
      ctx.beginPath();
      ctx.moveTo(cr.cx[s] + ox, cr.cy[s] + oy);
      ctx.lineTo(cr.targetX[s] + ox, cr.targetY[s] + oy);
      ctx.stroke();
      ctx.globalAlpha = 1;
    }
  }
}

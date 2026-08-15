/**
 * The kit every close-up skin is built from.
 *
 * A skin only ever runs when a body is large on screen -- zoomed in, or on a
 * gallery card, where one animal fills the frame. That is the whole reason it
 * can afford to be extravagant: at the default view the renderer's batched
 * path still draws the entire population in a handful of fills and none of this
 * code is reached.
 *
 * Two conventions hold across all of them.
 *
 * **World units, not screen units.** The rest of the renderer divides widths by
 * the scale so a line stays 1.4px on screen however far you zoom. A skin does
 * the opposite: everything is sized in world units, so an organism behaves like
 * an object with a real size -- zooming in reveals its plating and its pigment
 * rather than magnifying a diagram of it.
 *
 * **Every number comes from the simulation.** Nothing here invents motion.
 * Pigment expands on the same travelling wave that drives the muscles, plates
 * are oriented by `cell.dir`, colour patterns are the morphogen concentrations
 * development left behind, and a pupil looks at the food the creature is
 * actually steering toward. A skin is a reading of the state, not a decoration
 * laid over it -- which is why it is worth looking at closely.
 */

import { CellType, MAX_CELLS } from '../../config.ts';
import { G, cellBase, scalarBase, springBase } from '../../sim/types.ts';
import type { World } from '../../sim/types.ts';

export const TAU = Math.PI * 2;

/**
 * Detail tiers, in device pixels per world unit -- the same currency as every
 * other threshold in the renderer.
 *
 * A skin has to be the whole look, not a mode that snaps on when you get close:
 * a body that is a plated animal at one zoom and a wire diagram at the next is
 * jarring, and the seam is all you can see once you have noticed it. So every
 * skin draws at every zoom, and what changes across these thresholds is only
 * how much of itself it draws.
 *
 *   >= FINE   micro-detail: grain, pores, caustics, per-cell specular
 *   >= NEAR   ornament, per-cell work, text
 *   >= MID    organs and muscle shading, no ornament
 *   below     silhouette and gross colour, a couple of submissions per body
 *
 * The bottom tier is the one that has to be cheap, because it is the one where
 * the whole population is on screen and culling saves nothing. The top one can
 * afford almost anything, and is sized so that it means it: at `FINE` a
 * twenty-cell body is about 700 device pixels across, so at most a couple of
 * animals are in frame and everything else has been culled before a path is
 * opened. Detail that costs a hundred submissions a body is free there and
 * would be ruinous two tiers down -- which is the whole reason the tier exists
 * rather than one flag for "close".
 */
export const FINE = 8;
export const NEAR = 4;
export const MID = 1.1;

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * A stable pseudo-random number in [0,1) from an integer.
 *
 * Not the simulation's RNG and deliberately not connected to it: this decides
 * where a bristle sits on a shell, and it has to give the same answer every
 * frame or the animal would shimmer. Hashing the cell index means a body's
 * freckles are as heritable as its shape, because the index is.
 */
export function hash01(a: number): number {
  let x = Math.imul(a | 0, 0x9e3779b1);
  x ^= x >>> 15;
  x = Math.imul(x, 0x85ebca6b);
  x ^= x >>> 13;
  return (x >>> 0) / 4294967296;
}

export function hash2(a: number, b: number): number {
  return hash01(Math.imul(a | 0, 0x27d4eb2f) ^ Math.imul(b | 0, 0x165667b1));
}

/**
 * How hard a muscle spring is pulling, in [-1,1]: negative contracting,
 * positive extending.
 *
 * `rest` is rewritten every tick by `updateMuscles` and `rest0` is the length it
 * oscillates about, so their ratio is the muscle's drive signal exactly as the
 * physics sees it. The x4 is because the amplitude gene tops out at 0.45; it
 * spreads the usual range over the full [-1,1] instead of leaving most of it
 * unused.
 */
export function activation(w: World, k: number): number {
  const r0 = w.spring.rest0[k];
  if (!(r0 > 0)) return 0;
  return clamp((w.spring.rest[k] / r0 - 1) * 4, -1, 1);
}

/** The gait wave at a given graph distance from the seed cell -- the same
 *  argument `updateMuscles` gives `fastSin`, so anything drawn on it moves in
 *  lockstep with the body rather than to its own clock. */
export function gait(w: World, s: number, distSeed: number, offset = 0): number {
  const gb = scalarBase(s);
  return Math.sin(w.scalars[gb + G.freq] * w.tick + distSeed * w.scalars[gb + G.phase] + offset);
}

/** Distance from the centroid to the furthest cell. Computed rather than read
 *  from `cr.radius`, which is only written at maturity and holds whatever the
 *  slot's previous occupant left while a body is still growing. */
export function bodyRadius(w: World, s: number): number {
  const c = w.cell;
  const cx = w.cr.cx[s];
  const cy = w.cr.cy[s];
  const base = cellBase(s);
  const end = base + w.cr.cellCount[s];
  let r = 6;
  for (let i = base; i < end; i++) {
    const dx = c.x[i] - cx;
    const dy = c.y[i] - cy;
    const d = Math.sqrt(dx * dx + dy * dy);
    if (d > r) r = d;
  }
  return r;
}

/**
 * The body's silhouette, as one wide round stroke.
 *
 * A round-capped, round-joined stroke of width 2r over the spring graph *is*
 * the union of discs and capsules -- and because a stroke is a single paint
 * operation, overlapping segments composite once, so it works with alpha where
 * a pile of separate fills would darken at every crossing.
 *
 * This is the cheap silhouette: one path submission per body whatever the
 * shape, which is what makes a skin affordable at the zoom where the whole
 * population is on screen. Layers are built by stroking it twice, wide in the
 * rim colour and narrow in the body colour.
 *
 * The degenerate segment per cell is not redundant: a body of one cell has no
 * springs at all, and a round cap on a zero-length segment is exactly a disc.
 */
export function blobStroke(
  ctx: CanvasRenderingContext2D,
  w: World,
  s: number,
  ox: number,
  oy: number,
  r: number,
): void {
  const c = w.cell;
  const sp = w.spring;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.lineWidth = r * 2;
  ctx.beginPath();
  const cb = cellBase(s);
  const ce = cb + w.cr.cellCount[s];
  for (let i = cb; i < ce; i++) {
    ctx.moveTo(c.x[i] + ox, c.y[i] + oy);
    ctx.lineTo(c.x[i] + ox, c.y[i] + oy);
  }
  const sb = springBase(s);
  const se = sb + w.cr.springCount[s];
  for (let k = sb; k < se; k++) {
    ctx.moveTo(c.x[sp.a[k]] + ox, c.y[sp.a[k]] + oy);
    ctx.lineTo(c.x[sp.b[k]] + ox, c.y[sp.b[k]] + oy);
  }
  ctx.stroke();
}

/**
 * The same silhouette as a fillable path: a disc on every cell and a slab along
 * every spring.
 *
 * Filling that path with the nonzero rule gives their union -- provided every
 * subpath winds the same way, which is why the slab corners are emitted in the
 * order they are. Wind one of them backwards and the overlap between a slab and
 * its endpoint disc cancels to zero, punching a hole through the animal.
 *
 * The slabs are not redundant with the discs. Diagonal struts reach
 * `springRadiusFactor` x spacing (21.5px at the defaults), further than two
 * discs of a sensible radius overlap, so without them a body pinches apart at
 * exactly the joints that hold it together.
 *
 * `blobStroke` is cheaper and produces the same shape, so this exists for the
 * one thing a stroke cannot do: `clip`, which takes the *fill* of the current
 * path. Skins use it to keep pigment, hatching and organs inside the membrane,
 * and only at the near tier, where a handful of bodies are on screen.
 */
export function blobPath(
  ctx: CanvasRenderingContext2D,
  w: World,
  s: number,
  ox: number,
  oy: number,
  r: number,
): void {
  const c = w.cell;
  const sp = w.spring;
  const cb = cellBase(s);
  const ce = cb + w.cr.cellCount[s];
  ctx.beginPath();
  for (let i = cb; i < ce; i++) {
    const x = c.x[i] + ox;
    const y = c.y[i] + oy;
    ctx.moveTo(x + r, y);
    ctx.arc(x, y, r, 0, TAU);
  }

  const hw = r * 0.94;
  const sb = springBase(s);
  const se = sb + w.cr.springCount[s];
  for (let k = sb; k < se; k++) {
    const ia = sp.a[k];
    const ib = sp.b[k];
    const ax = c.x[ia] + ox;
    const ay = c.y[ia] + oy;
    const bx = c.x[ib] + ox;
    const by = c.y[ib] + oy;
    const dx = bx - ax;
    const dy = by - ay;
    const len = Math.sqrt(dx * dx + dy * dy);
    if (len < 1e-4) continue;
    const nx = (-dy / len) * hw;
    const ny = (dx / len) * hw;
    // Clockwise in canvas coordinates, matching the discs above.
    ctx.moveTo(ax + nx, ay + ny);
    ctx.lineTo(ax - nx, ay - ny);
    ctx.lineTo(bx - nx, by - ny);
    ctx.lineTo(bx + nx, by + ny);
    ctx.closePath();
  }
}

/**
 * Which of a creature's cells sit on the body outline, indexed by local cell
 * number (`i - cellBase(s)`).
 *
 * A surface spring has a triangle on at most one side, so both its endpoints
 * face the water -- which means the outline cells fall out of the springs a
 * body already has, and the incident-spring table does not have to cross the
 * worker boundary to answer this. It is 63 KB a frame of `cell.nbr` and
 * `cell.deg` that the render packet therefore never carries.
 *
 * One shared scratch buffer: this is called at most once per body per frame,
 * and the result is consumed before the next call.
 */
const surfaceScratch = new Uint8Array(MAX_CELLS);

export function surfaceCells(w: World, s: number): Uint8Array {
  surfaceScratch.fill(0);
  const sp = w.spring;
  const base = cellBase(s);
  const sb = springBase(s);
  const se = sb + w.cr.springCount[s];
  for (let k = sb; k < se; k++) {
    if (!sp.surface[k]) continue;
    const a = sp.a[k] - base;
    const b = sp.b[k] - base;
    if (a >= 0 && a < MAX_CELLS) surfaceScratch[a] = 1;
    if (b >= 0 && b < MAX_CELLS) surfaceScratch[b] = 1;
  }
  return surfaceScratch;
}

/** Outward normal at a cell: away from the centroid. Crude next to a real
 *  polygon normal, and for the convex-ish bodies development produces, correct
 *  often enough that bristles and papillae point out rather than in. */
export function outward(w: World, s: number, i: number): [number, number] {
  const dx = w.cell.x[i] - w.cr.cx[s];
  const dy = w.cell.y[i] - w.cr.cy[s];
  const d = Math.sqrt(dx * dx + dy * dy);
  if (d < 1e-3) return [0, -1];
  return [dx / d, dy / d];
}

/** Structural cells are drawn slightly smaller than organs everywhere, so the
 *  working parts of a body read at a glance whatever the skin. */
export function organRadius(type: number): number {
  return type === CellType.Structure ? 2.9 : 3.7;
}

/**
 * A cached radial-glow sprite.
 *
 * Additive glow wants a soft falloff, and a gradient is defined in user space,
 * so drawing one per cell means building a new gradient object per cell per
 * frame. A sprite is built once and blitted, which is both faster and the only
 * version that stays cheap when a screenful of animals is glowing.
 *
 * Returns null where there is no DOM -- the renderer runs against a stub
 * context in the tests -- and every caller falls back to a plain disc.
 */
const spriteCache = new Map<string, CanvasImageSource>();
const SPRITE_PX = 64;

export function glowSprite(inner: string, outer: string): CanvasImageSource | null {
  if (typeof document === 'undefined') return null;
  const key = `${inner}|${outer}`;
  const hit = spriteCache.get(key);
  if (hit) return hit;
  // Hues are quantised by every caller, so this stays in the low tens; the cap
  // is a guard against a caller that forgets, not an expected path.
  if (spriteCache.size > 96) spriteCache.clear();

  const cv = document.createElement('canvas');
  cv.width = SPRITE_PX;
  cv.height = SPRITE_PX;
  const g = cv.getContext('2d');
  if (!g) return null;
  const h = SPRITE_PX / 2;
  const grad = g.createRadialGradient(h, h, 0, h, h, h);
  grad.addColorStop(0, inner);
  grad.addColorStop(0.35, inner);
  grad.addColorStop(1, outer);
  g.fillStyle = grad;
  g.fillRect(0, 0, SPRITE_PX, SPRITE_PX);
  spriteCache.set(key, cv);
  return cv;
}

/** Draw a glow of world-radius `r`, or a plain disc where sprites are
 *  unavailable. */
export function glow(
  ctx: CanvasRenderingContext2D,
  sprite: CanvasImageSource | null,
  x: number,
  y: number,
  r: number,
  fallback: string,
): void {
  if (sprite && ctx.drawImage) {
    ctx.drawImage(sprite, x - r, y - r, r * 2, r * 2);
    return;
  }
  ctx.fillStyle = fallback;
  ctx.beginPath();
  ctx.arc(x, y, r * 0.5, 0, TAU);
  ctx.fill();
}

/** Hue quantised to 15 degrees, which is what keeps the sprite cache small
 *  without any two lineages on screen sharing a colour you would notice. */
export function hueBucket(h: number): number {
  return Math.round((((h % 360) + 360) % 360) / 15) * 15;
}

/** A regular polygon, for plates and lenses. */
export function polygon(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  r: number,
  n: number,
  rot: number,
): void {
  ctx.beginPath();
  for (let v = 0; v < n; v++) {
    const a = rot + (v / n) * TAU;
    const px = x + Math.cos(a) * r;
    const py = y + Math.sin(a) * r;
    if (v === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
}
